import "@fontsource-variable/bricolage-grotesque";
// Skim analytics: everything that has moved through the bridge, built from the chain.
//
// Mezo: every deposit, payout, refill, swap and admin event is read from its RPC (10,000-block windows), cached in
// localStorage, and topped up incrementally. Base: its public RPC serves no old logs, so Base is read as current
// state (payout status per deposit, float, limits, treasury, deposit counts). The relayer's ledger, when reachable,
// fills in exact fees, Base-to-Mezo deposit amounts and Base payout transactions. Anything worked out from the fee rule
// instead is marked as an estimate.
import { decodeEventLog, encodeAbiParameters, formatUnits, keccak256, pad, parseAbi } from "viem";
import type { Address, Hex } from "viem";
import { API, BASE_EXPLORER, BASE_USDC, MEZO_EXPLORER, MUSDC_ADDR, MUSD_ADDR, baseRead, mezoRead } from "./constants.ts";
import { BASE, MEZO, emptyCache, isCache, retry, syncMezo } from "./mezoHistory.ts";
import type { Cache } from "./mezoHistory.ts";

const BASE_CHAIN_ID = 8453n;
const MUSDT_ADDR = "0xeB5a5d39dE4Ea42C2Aa6A57EcA2894376683bB8E";
const BTC_ADDR = "0x7b7C000000000000000000000000000000000000";

const MEZO_NAMES: Record<string, string> = {
  [MEZO.oldDeposit.toLowerCase()]: "Mezo deposit (v1)",
  [MEZO.deposit.toLowerCase()]: "Mezo deposit",
  [MEZO.musdcFloat.toLowerCase()]: "mUSDC float",
  [MEZO.musdFloat.toLowerCase()]: "MUSD float",
  [MEZO.refiller.toLowerCase()]: "Refiller",
  [MEZO.rebalancer.toLowerCase()]: "Rebalancer",
  [MEZO.guard.toLowerCase()]: "Peg guard",
  [MEZO.treasury.toLowerCase()]: "Treasury",
};

const TOKENS: Record<string, { sym: string; dec: number }> = {
  [MUSD_ADDR.toLowerCase()]: { sym: "MUSD", dec: 18 },
  [MUSDC_ADDR.toLowerCase()]: { sym: "mUSDC", dec: 6 },
  [MUSDT_ADDR.toLowerCase()]: { sym: "mUSDT", dec: 6 },
  [BTC_ADDR.toLowerCase()]: { sym: "BTC", dec: 18 },
  "0x0000000000000000000000000000000000000000": { sym: "BTC", dec: 18 },
};
const tokenOf = (a: string) => TOKENS[a.toLowerCase()] ?? { sym: short(a), dec: 18 };

/** MezoRebalancer.Route, in order. */
const ROUTES = [
  { name: "MUSD to mUSDC", inSym: "MUSD", inDec: 18, outSym: "mUSDC", outDec: 6 },
  { name: "BTC to MUSD", inSym: "BTC", inDec: 18, outSym: "MUSD", outDec: 18 },
  { name: "mUSDT to MUSD", inSym: "mUSDT", inDec: 6, outSym: "MUSD", outDec: 18 },
  { name: "mUSDC to MUSD", inSym: "mUSDC", inDec: 6, outSym: "MUSD", outDec: 18 },
  { name: "MUSD to BTC", inSym: "MUSD", inDec: 18, outSym: "BTC", outDec: 18 },
];

const ROLES: Record<string, string> = {
  [pad("0x00")]: "admin",
  [keccak256(new TextEncoder().encode("RELAYER_ROLE"))]: "relayer",
  [keccak256(new TextEncoder().encode("GUARDIAN_ROLE"))]: "guardian",
  [keccak256(new TextEncoder().encode("KEEPER_ROLE"))]: "keeper",
};

type LaneId = "exit" | "enter" | "musd";
const LANES: { id: LaneId; name: string; arrow: string; sub: string }[] = [
  { id: "exit", name: "Mezo to Base", arrow: "Mezo → Base", sub: "MUSD, mUSDC or BTC in, USDC out" },
  { id: "enter", name: "Base to Mezo (mUSDC)", arrow: "Base → Mezo", sub: "USDC in, mUSDC out" },
  { id: "musd", name: "Base to Mezo (MUSD)", arrow: "Base → Mezo", sub: "USDC in, MUSD out" },
];
const laneName = (id: LaneId) => LANES.find((l) => l.id === id)!.name;

// ---------- ABIs ----------

const EVENTS = parseAbi([
  "event Deposit(uint256 indexed nonce, bytes32 indexed id, address indexed sender, address token, uint256 amount, address recipient)",
  "event Released(bytes32 indexed ref, address indexed recipient, uint256 amount)",
  "event Withdrawn(address indexed to, uint256 amount)",
  "event Refilled(address indexed keeper, address indexed float, address indexed token, uint256 amount)",
  "event Rebalanced(address indexed keeper, uint8 indexed route, uint256 amountIn, uint256 amountOut)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Paused(address account)",
  "event Unpaused(address account)",
  "event LimitsUpdated(uint256 maxPerTx, uint256 maxPerAddressPerDay, uint256 maxGlobalPerDay)",
  "event TokenConfigured(address indexed token, bool enabled, uint256 minAmount, uint256 maxAmount)",
  "event TreasuryUpdated(address indexed oldTreasury, address indexed newTreasury)",
  "event PegGuardUpdated(address indexed oldGuard, address indexed newGuard)",
  "event FloatListed(address indexed float, address indexed token, uint256 maxPerCall)",
  "event FloatRemoved(address indexed float)",
  "event RouteLimitsUpdated(uint8 indexed route, uint256 maxIn, uint256 maxSlippageBps)",
  "event DeviationsUpdated(uint256 maxStableDeviationBps, uint256 maxBtcDeviationBps)",
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
  "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)",
]);

const erc20Abi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const floatAbi = parseAbi([
  "function paused() view returns (bool)",
  "function maxPerTx() view returns (uint256)",
  "function maxPerAddressPerDay() view returns (uint256)",
  "function maxGlobalPerDay() view returns (uint256)",
  "function globalSpentToday() view returns (uint256)",
  "function refUsed(bytes32 ref) view returns (bool)",
]);
const nonceAbi = parseAbi(["function nextNonce() view returns (uint256)"]);
const guardAbi = parseAbi(["function status() view returns (bool healthy, uint256 stableBps, uint256 usdtBps, uint256 btcBps)"]);
const oracleAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

// ---------- small helpers ----------

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing #${id}`);
  return e as T;
};
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string | null | undefined)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const k of kids) if (k !== null && k !== undefined) el.append(k);
  return el;
}
const SVG = "http://www.w3.org/2000/svg";
function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}
function short(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}
const num = (v: bigint, dec: number) => Number(formatUnits(v, dec));
function usd(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "–";
  if (n > 0 && n < 0.01) return "<$0.01";
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function usdAxis(n: number): string {
  if (n >= 1000) return `$${(n / 1000).toLocaleString("en-US", { maximumFractionDigits: 1 })}k`;
  return `$${n.toLocaleString("en-US", { maximumFractionDigits: n < 10 ? 2 : 0 })}`;
}
function tok(n: number | undefined, sym: string): string {
  if (n === undefined || !Number.isFinite(n)) return "–";
  const digits = sym === "BTC" ? 8 : n >= 100 ? 2 : 4;
  return `${n.toLocaleString("en-US", { maximumFractionDigits: digits })} ${sym}`;
}
function when(ms: number | undefined): string {
  if (!ms) return "–";
  return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
function ago(ms: number | undefined): string {
  if (!ms) return "";
  const d = (Date.now() - ms) / 1000;
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
}
const txLink = (chain: "mezo" | "base", hash: string, label?: string) =>
  h("a", { href: `${chain === "mezo" ? MEZO_EXPLORER : BASE_EXPLORER}/tx/${hash}`, target: "_blank", rel: "noopener" }, label ?? short(hash));
const addrLink = (chain: "mezo" | "base", a: string) =>
  h("a", { href: `${chain === "mezo" ? MEZO_EXPLORER : BASE_EXPLORER}/address/${a}`, target: "_blank", rel: "noopener", class: "mono" }, short(a));
const est = (on: boolean) => (on ? h("span", { class: "est", title: "Estimated from the fee rule" }, "≈ ") : null);
function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ---------- Mezo history: cache and decode ----------

const CACHE_KEY = "skim-analytics-mezo-v1";

function loadCache(): Cache {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null") as unknown;
    if (isCache(c)) return c;
  } catch {
    /* start over */
  }
  return emptyCache();
}
function saveCache(c: Cache): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(c));
  } catch {
    /* storage full or disabled: the page still works, it just rescans next time */
  }
}

/** History shipped with the site (scripts/analytics-snapshot.ts), so a first visit only scans what came after it. */
async function seedFromSnapshot(c: Cache): Promise<Cache> {
  try {
    const r = await fetch("/analytics-snapshot.json", { signal: AbortSignal.timeout(15_000) });
    const snap = r.ok ? ((await r.json()) as unknown) : null;
    return isCache(snap) && snap.last > c.last ? snap : c;
  } catch {
    return c;
  }
}

interface Ev { name: string; args: Record<string, unknown>; address: string; block: number; time: number; tx: string; index: number }
function decode(c: Cache): Ev[] {
  const out: Ev[] = [];
  for (const l of c.logs) {
    try {
      const d = decodeEventLog({ abi: EVENTS, topics: l.t as [Hex, ...Hex[]], data: l.d as Hex });
      out.push({ name: d.eventName, args: (d.args ?? {}) as Record<string, unknown>, address: l.a, block: l.b, time: c.times[l.b] ?? 0, tx: l.h, index: l.i });
    } catch {
      /* an event this page doesn't know */
    }
  }
  return out;
}

// ---------- live state ----------

interface FloatState { balance: number; perTx: number; perAddress: number; global: number; spent: number; paused: boolean; sym: string }
interface Live {
  baseFloat: FloatState;
  musdcFloat: FloatState;
  musdFloat: FloatState;
  treasury: { musd: number; musdc: number; btc: number; baseUsdc: number };
  peg: { healthy: boolean; stable: number; usdt: number; btc: number } | null;
  btcUsd: number | null;
  nonces: { enter: number; musd: number };
}

async function readMezoFloat(addr: Address, token: Address, sym: string, dec: number): Promise<FloatState> {
  const call = <T>(functionName: "paused" | "maxPerTx" | "maxPerAddressPerDay" | "maxGlobalPerDay" | "globalSpentToday") =>
    retry(() => mezoRead.readContract({ address: addr, abi: floatAbi, functionName }) as Promise<T>);
  const [bal, paused, perTx, perAddress, global, spent] = await Promise.all([
    retry(() => mezoRead.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [addr] })),
    call<boolean>("paused"),
    call<bigint>("maxPerTx"),
    call<bigint>("maxPerAddressPerDay"),
    call<bigint>("maxGlobalPerDay"),
    call<bigint>("globalSpentToday"),
  ]);
  return { balance: num(bal, dec), paused, perTx: num(perTx, dec), perAddress: num(perAddress, dec), global: num(global, dec), spent: num(spent, dec), sym };
}

async function readLive(): Promise<Live> {
  const baseP = retry(() =>
    baseRead.multicall({
      allowFailure: false,
      contracts: [
        { address: BASE_USDC, abi: erc20Abi, functionName: "balanceOf", args: [BASE.float] },
        { address: BASE.float, abi: floatAbi, functionName: "paused" },
        { address: BASE.float, abi: floatAbi, functionName: "maxPerTx" },
        { address: BASE.float, abi: floatAbi, functionName: "maxPerAddressPerDay" },
        { address: BASE.float, abi: floatAbi, functionName: "maxGlobalPerDay" },
        { address: BASE.float, abi: floatAbi, functionName: "globalSpentToday" },
        { address: BASE_USDC, abi: erc20Abi, functionName: "balanceOf", args: [BASE.treasury] },
        { address: BASE.enterDeposit, abi: nonceAbi, functionName: "nextNonce" },
        { address: BASE.musdDeposit, abi: nonceAbi, functionName: "nextNonce" },
      ],
    }),
  );
  const pegP = retry(() => mezoRead.readContract({ address: MEZO.guard, abi: guardAbi, functionName: "status" })).catch(() => null);
  const btcP = (async () => {
    try {
      const [d, round] = await Promise.all([
        mezoRead.readContract({ address: MEZO.oracle, abi: oracleAbi, functionName: "decimals" }),
        mezoRead.readContract({ address: MEZO.oracle, abi: oracleAbi, functionName: "latestRoundData" }),
      ]);
      return Number(round[1]) / 10 ** d;
    } catch {
      return null;
    }
  })();
  const [b, musdcFloat, musdFloat, tMusd, tMusdc, tBtc, peg, btcUsd] = await Promise.all([
    baseP,
    readMezoFloat(MEZO.musdcFloat, MUSDC_ADDR, "mUSDC", 6),
    readMezoFloat(MEZO.musdFloat, MUSD_ADDR, "MUSD", 18),
    retry(() => mezoRead.readContract({ address: MUSD_ADDR, abi: erc20Abi, functionName: "balanceOf", args: [MEZO.treasury] })),
    retry(() => mezoRead.readContract({ address: MUSDC_ADDR, abi: erc20Abi, functionName: "balanceOf", args: [MEZO.treasury] })),
    retry(() => mezoRead.getBalance({ address: MEZO.treasury })),
    pegP,
    btcP,
  ]);
  const [fBal, fPaused, fPerTx, fPerAddr, fGlobal, fSpent, tUsdc, nEnter, nMusd] = b;
  return {
    baseFloat: { balance: num(fBal, 6), paused: fPaused, perTx: num(fPerTx, 6), perAddress: num(fPerAddr, 6), global: num(fGlobal, 6), spent: num(fSpent, 6), sym: "USDC" },
    musdcFloat,
    musdFloat,
    treasury: { musd: num(tMusd, 18), musdc: num(tMusdc, 6), btc: num(tBtc, 18), baseUsdc: num(tUsdc, 6) },
    peg: peg ? { healthy: peg[0], stable: Number(peg[1]) / 1e4, usdt: Number(peg[2]) / 1e4, btc: Number(peg[3]) / 1e4 } : null,
    btcUsd,
    nonces: { enter: Number(nEnter), musd: Number(nMusd) },
  };
}

/** Which Mezo-to-Base deposits the Base float has paid. One multicall, in batches. */
async function readPaid(ids: Hex[]): Promise<Set<string>> {
  const paid = new Set<string>();
  for (let i = 0; i < ids.length; i += 200) {
    const batch = ids.slice(i, i + 200);
    const res = await retry(() =>
      baseRead.multicall({ allowFailure: true, contracts: batch.map((id) => ({ address: BASE.float, abi: floatAbi, functionName: "refUsed" as const, args: [id] as const })) }),
    );
    res.forEach((r, j) => {
      if (r.status === "success" && r.result) paid.add(batch[j].toLowerCase());
    });
  }
  return paid;
}

/** The id a MezoDeposit gives deposit `nonce`: keccak256(abi.encode(chainid, address(this), nonce)). */
const depositId = (chainId: bigint, deposit: Address, nonce: number): Hex =>
  keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "uint256" }], [chainId, deposit, BigInt(nonce)]));

// ---------- relayer ledger (optional) ----------

interface LedgerRow {
  id: string; lane: string; asset: string; amount: string; recipient: string; status: string;
  payoutUsdc: string | null; feeUsdc: string | null; grossUsdc: string | null; releaseTx: string | null;
  note: string | null; txHash: string; sender: string; createdAt: number; updatedAt: number;
}
interface Fee { pct: number; floor: number }

async function fetchJson<T>(path: string, timeoutMs: number): Promise<T | null> {
  try {
    const r = await fetch(`${API}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

// ---------- the model ----------

type Status = "paid" | "pending" | "review";
interface Transfer {
  id: string; lane: LaneId; status: Status; note?: string;
  time?: number; srcChain: "mezo" | "base"; srcTx?: string; payTx?: string;
  sender?: string; recipient?: string;
  assetIn: string; amountIn?: number; assetOut: string; amountOut?: number;
  grossUsd?: number; feeUsd?: number; est: boolean;
}
interface Op { time: number; kind: "money" | "admin"; title: string; detail: string; tx: string }

interface Model {
  transfers: Transfer[];
  ops: Op[];
  live: Live;
  ledgerRows: number;
  ledgerOldest?: number;
}

function grossFromPayout(payoutUsd: number, fee: Fee): number {
  const p = fee.pct / 100;
  const viaFloor = payoutUsd + fee.floor;
  return viaFloor * p <= fee.floor ? viaFloor : payoutUsd / (1 - p);
}
const feeFor = (gross: number, fee: Fee) => Math.max((gross * fee.pct) / 100, fee.floor);
const statusOf = (s: string | undefined): Status => (s === "paid" ? "paid" : s === "manual_review" ? "review" : "pending");

function buildModel(evs: Ev[], live: Live, paidExit: Set<string>, ledger: LedgerRow[], fee: Fee, prices: Record<string, number>): Model {
  const byId = new Map(ledger.map((r) => [r.id.toLowerCase(), r]));
  const musdPrice = live.peg?.stable || 1;
  /** MUSD in dollars at the time of a block (what the relayer used), else today's price. */
  const musdAt = (block: number) => (prices[block] ? prices[block] / 1e4 : musdPrice);
  const transfers: Transfer[] = [];

  // Mezo to Base: Deposit events on either Mezo deposit contract.
  for (const e of evs) {
    if (e.name !== "Deposit" || (e.address !== MEZO.deposit.toLowerCase() && e.address !== MEZO.oldDeposit.toLowerCase())) continue;
    const id = String(e.args.id).toLowerCase();
    const t = tokenOf(String(e.args.token));
    const amountIn = num(e.args.amount as bigint, t.dec);
    const price = t.sym === "mUSDC" ? 1 : t.sym === "MUSD" ? Math.min(0.99, musdAt(e.block)) : (live.btcUsd ?? 0) * 0.995;
    const row = byId.get(id);
    const grossEst = amountIn * price;
    const gross = row?.grossUsdc ? Number(row.grossUsdc) : grossEst;
    const feeUsd = row?.feeUsdc ? Number(row.feeUsdc) : Math.min(feeFor(grossEst, fee), grossEst);
    const payout = row?.payoutUsdc ? Number(row.payoutUsdc) : Math.max(gross - feeUsd, 0);
    transfers.push({
      id, lane: "exit",
      status: paidExit.has(id) ? "paid" : statusOf(row?.status),
      note: row?.note ?? undefined,
      time: e.time, srcChain: "mezo", srcTx: e.tx, payTx: row?.releaseTx ?? undefined,
      sender: String(e.args.sender), recipient: String(e.args.recipient),
      assetIn: t.sym, amountIn, assetOut: "USDC", amountOut: payout,
      grossUsd: gross, feeUsd, est: !row?.grossUsdc,
    });
  }

  // Base to Mezo: payouts are Released events on the Mezo floats; their ref is the Base deposit id.
  const baseIds = new Map<string, { lane: LaneId; nonce: number }>();
  for (let n = 0; n < live.nonces.enter; n++) baseIds.set(depositId(BASE_CHAIN_ID, BASE.enterDeposit, n).toLowerCase(), { lane: "enter", nonce: n });
  for (let n = 0; n < live.nonces.musd; n++) baseIds.set(depositId(BASE_CHAIN_ID, BASE.musdDeposit, n).toLowerCase(), { lane: "musd", nonce: n });

  const paidEnter = new Set<string>();
  for (const e of evs) {
    if (e.name !== "Released") continue;
    const lane: LaneId | undefined = e.address === MEZO.musdcFloat.toLowerCase() ? "enter" : e.address === MEZO.musdFloat.toLowerCase() ? "musd" : undefined;
    if (!lane) continue;
    const id = String(e.args.ref).toLowerCase();
    paidEnter.add(id);
    const row = byId.get(id);
    const amountOut = num(e.args.amount as bigint, lane === "musd" ? 18 : 6);
    const payoutUsd = lane === "musd" ? amountOut * musdAt(e.block) : amountOut;
    const gross = row?.grossUsdc ? Number(row.grossUsdc) : grossFromPayout(payoutUsd, fee);
    transfers.push({
      id, lane, status: "paid",
      time: e.time, srcChain: "base", srcTx: row?.txHash, payTx: e.tx,
      sender: row?.sender, recipient: String(e.args.recipient),
      assetIn: "USDC", amountIn: row ? num(BigInt(row.amount), 6) : gross,
      assetOut: lane === "musd" ? "MUSD" : "mUSDC", amountOut,
      grossUsd: gross, feeUsd: row?.feeUsdc ? Number(row.feeUsdc) : Math.max(gross - payoutUsd, 0), est: !row?.grossUsdc,
    });
  }
  // Base deposits that have no payout yet.
  for (const [id, { lane }] of baseIds) {
    if (paidEnter.has(id)) continue;
    const row = byId.get(id);
    transfers.push({
      id, lane, status: statusOf(row?.status), note: row?.note ?? undefined,
      time: row?.createdAt, srcChain: "base", srcTx: row?.txHash,
      sender: row?.sender, recipient: row?.recipient,
      assetIn: "USDC", amountIn: row ? num(BigInt(row.amount), 6) : undefined,
      assetOut: lane === "musd" ? "MUSD" : "mUSDC",
      grossUsd: row?.grossUsdc ? Number(row.grossUsdc) : row ? num(BigInt(row.amount), 6) : undefined,
      est: !row?.grossUsdc,
    });
  }
  transfers.sort((a, b) => (b.time ?? Infinity) - (a.time ?? Infinity));

  // Operations.
  const refillTxs = new Set(evs.filter((e) => e.name === "Refilled").map((e) => e.tx));
  const ops: Op[] = [];
  const name = (a: string) => MEZO_NAMES[a.toLowerCase()] ?? short(a);
  const floatUnits = (a: string) => (a === MEZO.musdFloat.toLowerCase() ? { dec: 18, sym: "MUSD" } : { dec: 6, sym: "mUSDC" });
  for (const e of evs) {
    const a = e.args;
    const push = (kind: Op["kind"], title: string, detail: string) => ops.push({ time: e.time, kind, title, detail, tx: e.tx });
    switch (e.name) {
      case "Refilled": {
        const t = tokenOf(String(a.token));
        push("money", "Float refilled", `${tok(num(a.amount as bigint, t.dec), t.sym)} from the treasury into the ${name(String(a.float))}`);
        break;
      }
      case "Rebalanced": {
        const r = ROUTES[Number(a.route)];
        if (r) push("money", "Treasury swap", `${tok(num(a.amountIn as bigint, r.inDec), r.inSym)} → ${tok(num(a.amountOut as bigint, r.outDec), r.outSym)} (${r.name})`);
        break;
      }
      case "Transfer": {
        if (refillTxs.has(e.tx)) break;
        const t = tokenOf(e.address);
        push("money", "Float funded", `${tok(num(a.value as bigint, t.dec), t.sym)} into the ${name(String(a.to))} from ${short(String(a.from))}`);
        break;
      }
      case "Withdrawn": {
        const u = floatUnits(e.address);
        push("money", "Float withdrawal", `${tok(num(a.amount as bigint, u.dec), u.sym)} from the ${name(e.address)} to ${short(String(a.to))}`);
        break;
      }
      case "Paused":
        push("admin", "Paused", `${name(e.address)} paused by ${short(String(a.account))}`);
        break;
      case "Unpaused":
        push("admin", "Resumed", `${name(e.address)} resumed by ${short(String(a.account))}`);
        break;
      case "LimitsUpdated": {
        const u = floatUnits(e.address);
        const f = (v: unknown) => tok(num(v as bigint, u.dec), u.sym);
        push("admin", "Limits changed", `${name(e.address)}: ${f(a.maxPerTx)} per transfer, ${f(a.maxPerAddressPerDay)} per wallet a day, ${f(a.maxGlobalPerDay)} a day in total`);
        break;
      }
      case "TokenConfigured": {
        const t = tokenOf(String(a.token));
        push("admin", a.enabled ? "Token enabled" : "Token disabled", `${t.sym} on the ${name(e.address)}: ${tok(num(a.minAmount as bigint, t.dec), "")}to ${tok(num(a.maxAmount as bigint, t.dec), t.sym)} per deposit`);
        break;
      }
      case "TreasuryUpdated":
        push("admin", "Treasury set", `${name(e.address)} now sends to ${short(String(a.newTreasury))}`);
        break;
      case "PegGuardUpdated":
        push("admin", "Peg guard set", `${name(e.address)} uses ${short(String(a.newGuard))}`);
        break;
      case "FloatListed": {
        const t = tokenOf(String(a.token));
        push("admin", "Float listed", `${name(String(a.float))} on the refiller, up to ${tok(num(a.maxPerCall as bigint, t.dec), t.sym)} per refill`);
        break;
      }
      case "FloatRemoved":
        push("admin", "Float removed", `${name(String(a.float))} taken off the refiller`);
        break;
      case "RouteLimitsUpdated": {
        const r = ROUTES[Number(a.route)];
        if (r) push("admin", "Swap limits changed", `${r.name}: up to ${tok(num(a.maxIn as bigint, r.inDec), r.inSym)} per swap, ${Number(a.maxSlippageBps) / 100}% slippage`);
        break;
      }
      case "DeviationsUpdated":
        push("admin", "Peg thresholds changed", `Stable pools ${Number(a.maxStableDeviationBps) / 100}%, BTC pool ${Number(a.maxBtcDeviationBps) / 100}%`);
        break;
      case "RoleGranted":
        push("admin", "Role granted", `${ROLES[String(a.role)] ?? "role"} on the ${name(e.address)} to ${short(String(a.account))}`);
        break;
      case "RoleRevoked":
        push("admin", "Role revoked", `${ROLES[String(a.role)] ?? "role"} on the ${name(e.address)} from ${short(String(a.account))}`);
        break;
      case "OwnershipTransferred":
        push("admin", "Owner set", `${name(e.address)} owned by ${short(String(a.newOwner))}`);
        break;
    }
  }
  ops.sort((x, y) => y.time - x.time);

  const oldest = ledger.length ? Math.min(...ledger.map((r) => r.createdAt)) : undefined;
  return { transfers, ops, live, ledgerRows: ledger.length, ledgerOldest: oldest };
}

// ---------- rendering ----------

const state = {
  model: null as Model | null,
  range: "all" as "7" | "30" | "all",
  showTable: false,
  shown: 50,
};

function kpi(label: string, value: string, sub: string, estimated = false): HTMLElement {
  return h("div", { class: "kpi" }, h("dt", {}, label), h("dd", {}, est(estimated), value), h("p", { class: "kpi-sub" }, sub));
}

function renderKpis(m: Model): void {
  const paid = m.transfers.filter((t) => t.status === "paid");
  const vol = paid.reduce((a, t) => a + (t.grossUsd ?? 0), 0);
  const fees = paid.reduce((a, t) => a + (t.feeUsd ?? 0), 0);
  const waiting = m.transfers.filter((t) => t.status === "pending").length;
  const review = m.transfers.filter((t) => t.status === "review").length;
  const wallets = new Set<string>();
  for (const t of m.transfers) for (const a of [t.sender, t.recipient]) if (a) wallets.add(a.toLowerCase());
  const week = Date.now() - 7 * 86400_000;
  const activeWeek = new Set<string>();
  for (const t of m.transfers) if ((t.time ?? 0) >= week) for (const a of [t.sender, t.recipient]) if (a) activeWeek.add(a.toLowerCase());
  const L = m.live;
  const musdPrice = L.peg?.stable || 1;
  const floats = L.baseFloat.balance + L.musdcFloat.balance + L.musdFloat.balance * musdPrice;
  const mezoT = L.treasury.musd * musdPrice + L.treasury.musdc + L.treasury.btc * (L.btcUsd ?? 0);
  const anyEst = paid.some((t) => t.est);

  $("kpis").replaceChildren(
    kpi("Volume moved", usd(vol), paid.length ? `avg ${usd(vol / paid.length)} per transfer` : "nothing paid yet", anyEst),
    kpi("Transfers paid", paid.length.toLocaleString(), `${waiting} waiting · ${review} need review`),
    kpi("Wallets", wallets.size.toLocaleString(), `${activeWeek.size} active in the last 7 days`),
    kpi("Fees earned", usd(fees), vol ? `${((fees / vol) * 100).toFixed(1)}% of volume` : "–", anyEst),
    kpi("In the floats", usd(floats), "ready to pay, on both chains"),
    kpi("In the treasuries", usd(mezoT + L.treasury.baseUsdc), `Mezo ${usd(mezoT)} · Base ${usd(L.treasury.baseUsdc)}`),
  );
}

function legend(el: HTMLElement): void {
  el.replaceChildren(...LANES.map((l) => h("li", {}, h("span", { class: `sw s-${l.id}`, "aria-hidden": "true" }), l.name)));
}

interface Day { key: string; start: number; v: Record<LaneId, number>; n: number }
function dailyVolume(m: Model): Day[] {
  const paid = m.transfers.filter((t) => t.status === "paid" && t.time);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const firstTime = paid.length ? Math.min(...paid.map((t) => t.time!)) : Date.now();
  const first = new Date(firstTime);
  first.setHours(0, 0, 0, 0);
  let start = first.getTime();
  if (state.range !== "all") start = today.getTime() - (Number(state.range) - 1) * 86400_000;
  const days: Day[] = [];
  for (let d = new Date(start); d.getTime() <= today.getTime(); d.setDate(d.getDate() + 1)) {
    days.push({ key: dayKey(d.getTime()), start: d.getTime(), v: { exit: 0, enter: 0, musd: 0 }, n: 0 });
  }
  const idx = new Map(days.map((d, i) => [d.key, i]));
  for (const t of paid) {
    const i = idx.get(dayKey(t.time!));
    if (i === undefined) continue;
    days[i].v[t.lane] += t.grossUsd ?? 0;
    days[i].n++;
  }
  return days;
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

function showTip(html: Node[], x: number, y: number): void {
  const tip = $("tip");
  tip.replaceChildren(...html);
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  const left = Math.min(window.innerWidth - r.width - 8, x + 14);
  const top = y - r.height - 12 < 8 ? y + 16 : y - r.height - 12;
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${top}px`;
}
const hideTip = () => ($("tip").hidden = true);

function renderVolume(m: Model): void {
  const days = dailyVolume(m);
  const host = $("vol-chart");
  const W = Math.max(320, host.clientWidth || 800);
  const H = 240;
  const pad = { l: 52, r: 8, t: 24, b: 28 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const totals = days.map((d) => d.v.exit + d.v.enter + d.v.musd);
  const max = niceMax(Math.max(0, ...totals));
  const y = (v: number) => pad.t + plotH - (v / max) * plotH;
  const slot = plotW / Math.max(days.length, 1);
  const barW = Math.max(2, Math.min(40, slot * 0.68));

  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img", "aria-label": "Daily volume by direction" });
  for (const f of [0, 0.5, 1]) {
    const gy = y(max * f);
    svg.append(s("line", { x1: pad.l, x2: W - pad.r, y1: gy, y2: gy, class: f === 0 ? "axis" : "grid" }));
    const lbl = s("text", { x: pad.l - 8, y: gy + 4, "text-anchor": "end", class: "tick" });
    lbl.textContent = usdAxis(max * f);
    svg.append(lbl);
  }
  const every = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor(plotW / 80))));
  days.forEach((d, i) => {
    if (i % every !== 0 && i !== days.length - 1) return;
    if (i !== days.length - 1 && days.length - 1 - i < every / 2 && i % every === 0 && i !== 0) return;
    const t = s("text", { x: pad.l + slot * i + slot / 2, y: H - 8, "text-anchor": "middle", class: "tick" });
    t.textContent = new Date(d.start).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    svg.append(t);
  });

  let peak = -1;
  totals.forEach((t, i) => {
    if (t > 0 && (peak < 0 || t > totals[peak])) peak = i;
  });

  days.forEach((d, i) => {
    const x = pad.l + slot * i + (slot - barW) / 2;
    let base = 0;
    const segs = LANES.filter((l) => d.v[l.id] > 0);
    segs.forEach((l, k) => {
      const v = d.v[l.id];
      const y0 = y(base);
      const y1 = y(base + v);
      base += v;
      const top = k === segs.length - 1;
      const hgt = Math.max(1, y0 - y1 - (k > 0 ? 2 : 0)); // 2px surface gap between stacked segments
      const yTop = y0 - (k > 0 ? 2 : 0) - hgt;
      const r = top ? Math.min(4, barW / 2, hgt) : 0;
      const path = `M${x},${yTop + hgt} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + barW - r} Q${x + barW},${yTop} ${x + barW},${yTop + r} V${yTop + hgt} Z`;
      svg.append(s("path", { d: path, class: `s-${l.id}` }));
    });
    if (i === peak) {
      const t = s("text", { x: x + barW / 2, y: y(totals[i]) - 6, "text-anchor": "middle", class: "peak" });
      t.textContent = usdAxis(totals[i]);
      svg.append(t);
    }
    const hit = s("rect", { x: pad.l + slot * i, y: pad.t, width: slot, height: plotH, class: "hit" });
    hit.addEventListener("mousemove", (ev) => {
      const rows: Node[] = [h("strong", {}, new Date(d.start).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }))];
      for (const l of LANES) rows.push(h("div", { class: "tip-row" }, h("span", { class: `sw s-${l.id}` }), h("span", {}, l.name), h("b", {}, usd(d.v[l.id]))));
      rows.push(h("div", { class: "tip-row total" }, h("span", {}), h("span", {}, `Total · ${d.n} transfer${d.n === 1 ? "" : "s"}`), h("b", {}, usd(totals[i]))));
      showTip(rows, ev.clientX, ev.clientY);
    });
    hit.addEventListener("mouseleave", hideTip);
    svg.append(hit);
  });
  host.replaceChildren(svg);

  // Table view of the same numbers.
  const tbl = h("table", { class: "grid" });
  tbl.append(h("thead", {}, h("tr", {}, h("th", {}, "Day"), ...LANES.map((l) => h("th", { class: "num" }, l.name)), h("th", { class: "num" }, "Total"), h("th", { class: "num" }, "Transfers"))));
  const tb = h("tbody");
  [...days].reverse().forEach((d, j) => {
    const i = days.length - 1 - j;
    if (!totals[i] && state.range === "all") return;
    tb.append(h("tr", {}, h("td", {}, new Date(d.start).toLocaleDateString()), ...LANES.map((l) => h("td", { class: "num" }, usd(d.v[l.id]))), h("td", { class: "num" }, usd(totals[i])), h("td", { class: "num" }, String(d.n))));
  });
  tbl.append(tb);
  $("vol-table").replaceChildren(h("div", { class: "table-wrap" }, tbl));
}

function renderLanes(m: Model): void {
  const paid = m.transfers.filter((t) => t.status === "paid");
  const total = paid.reduce((a, t) => a + (t.grossUsd ?? 0), 0);
  $("lanes").replaceChildren(
    ...LANES.map((l) => {
      const all = m.transfers.filter((t) => t.lane === l.id);
      const p = all.filter((t) => t.status === "paid");
      const vol = p.reduce((a, t) => a + (t.grossUsd ?? 0), 0);
      const fees = p.reduce((a, t) => a + (t.feeUsd ?? 0), 0);
      const largest = p.reduce((a, t) => Math.max(a, t.grossUsd ?? 0), 0);
      const share = total ? vol / total : 0;
      const last = p.find((t) => t.time)?.time;
      const anyEst = p.some((t) => t.est);
      const mix = new Map<string, number>();
      for (const t of p) mix.set(t.assetIn, (mix.get(t.assetIn) ?? 0) + (t.amountIn ?? 0));
      const stat = (k: string, v: Node | string) => h("div", {}, h("dt", {}, k), h("dd", {}, v));
      return h(
        "article",
        { class: "lane card-plain" },
        h("header", {}, h("span", { class: `sw big s-${l.id}`, "aria-hidden": "true" }), h("div", {}, h("h3", {}, l.name), h("p", { class: "muted small" }, l.sub))),
        h("p", { class: "lane-vol" }, est(anyEst), usd(vol)),
        h("div", { class: "share", title: `${(share * 100).toFixed(0)}% of all volume` }, h("span", { class: `s-${l.id}`, style: `width:${(share * 100).toFixed(1)}%` })),
        h("p", { class: "muted small" }, `${(share * 100).toFixed(0)}% of all volume`),
        h(
          "dl",
          { class: "stats" },
          stat("Paid", String(p.length)),
          stat("Waiting", String(all.filter((t) => t.status !== "paid").length)),
          stat("Average", p.length ? usd(vol / p.length) : "–"),
          stat("Largest", largest ? usd(largest) : "–"),
          stat("Fees", usd(fees)),
          stat("Last payout", last ? ago(last) : "–"),
        ),
        mix.size ? h("p", { class: "muted small mix" }, "In: ", [...mix].map(([k, v]) => tok(v, k)).join(" · ")) : null,
      );
    }),
  );
}

function pill(kind: "ok" | "low" | "bad", text: string): HTMLElement {
  const icon = kind === "ok" ? "✓" : kind === "low" ? "!" : "×";
  return h("span", { class: `pill ${kind}` }, h("span", { "aria-hidden": "true" }, icon), text);
}

function renderFloats(m: Model): void {
  const L = m.live;
  const card = (title: string, chain: "Mezo" | "Base", lane: LaneId, f: FloatState, addr: string) => {
    const canPay = !f.paused && f.balance >= f.perTx;
    const left = Math.max(f.global - f.spent, 0);
    const used = f.global ? Math.min(f.spent / f.global, 1) : 0;
    const status = f.paused ? pill("bad", "Paused") : canPay ? pill("ok", "Can pay a full transfer") : f.balance > 0 ? pill("low", "Too low for a full transfer") : pill("bad", "Empty");
    const row = (k: string, v: string) => h("div", {}, h("dt", {}, k), h("dd", {}, v));
    return h(
      "article",
      { class: "float card-plain" },
      h("header", {}, h("span", { class: `sw s-${lane}`, "aria-hidden": "true" }), h("div", {}, h("h3", {}, title), h("p", { class: "muted small" }, `${chain} · `, addrLink(chain === "Mezo" ? "mezo" : "base", addr)))),
      h("p", { class: "float-bal" }, tok(f.balance, f.sym)),
      status,
      h("p", { class: "small meter-label" }, h("span", {}, "Paid out today"), h("span", {}, `${tok(f.spent, f.sym)} of ${tok(f.global, "")}`)),
      h("div", { class: "meter", role: "meter", "aria-valuemin": "0", "aria-valuemax": String(f.global), "aria-valuenow": String(f.spent), "aria-label": `${title}: paid out today` }, h("span", { style: `width:${(used * 100).toFixed(1)}%` })),
      h("dl", { class: "stats" }, row("Per transfer", tok(f.perTx, f.sym)), row("Per wallet a day", tok(f.perAddress, f.sym)), row("Left today", tok(left, f.sym)), row("Transfers it covers", String(f.perTx ? Math.floor(Math.min(f.balance, left) / f.perTx) : 0))),
    );
  };
  $("floats").replaceChildren(
    card("USDC float", "Base", "exit", L.baseFloat, BASE.float),
    card("mUSDC float", "Mezo", "enter", L.musdcFloat, MEZO.musdcFloat),
    card("MUSD float", "Mezo", "musd", L.musdFloat, MEZO.musdFloat),
  );

  const musdPrice = L.peg?.stable || 1;
  const row = (k: string, v: string, sub?: string) => h("div", {}, h("dt", {}, k), h("dd", {}, v, sub ? h("span", { class: "muted small" }, ` ${sub}`) : null));
  $("treasury").replaceChildren(
    h("h3", {}, "Treasuries"),
    h("p", { class: "muted small" }, "Where deposits collect until they refill a float. ", addrLink("mezo", MEZO.treasury)),
    h(
      "dl",
      { class: "facts-list" },
      row("Mezo · MUSD", tok(L.treasury.musd, "MUSD"), usd(L.treasury.musd * musdPrice)),
      row("Mezo · mUSDC", tok(L.treasury.musdc, "mUSDC")),
      row("Mezo · BTC", tok(L.treasury.btc, "BTC"), L.btcUsd ? usd(L.treasury.btc * L.btcUsd) : undefined),
      row("Base · USDC", tok(L.treasury.baseUsdc, "USDC")),
    ),
  );

  const p = L.peg;
  $("peg").replaceChildren(
    h("h3", {}, "MUSD peg"),
    h("p", { class: "muted small" }, "MUSD deposits and payouts pause automatically when it slips. ", addrLink("mezo", MEZO.guard)),
    p ? (p.healthy ? pill("ok", "Healthy") : pill("bad", "Below peg, MUSD paused")) : pill("low", "Could not read the guard"),
    h(
      "dl",
      { class: "facts-list" },
      row("MUSD/mUSDC pool", p ? `$${p.stable.toFixed(4)}` : "–"),
      row("MUSD/mUSDT pool", p ? `$${p.usdt.toFixed(4)}` : "–"),
      row("Implied by BTC pool", p && p.btc ? `$${p.btc.toFixed(4)}` : "–"),
      row("BTC price (Mezo oracle)", L.btcUsd ? usd(L.btcUsd) : "–"),
    ),
  );
}

function renderOps(m: Model): void {
  const kind = $<HTMLSelectElement>("ops-kind").value;
  const ops = m.ops.filter((o) => kind === "all" || o.kind === kind);
  const tbl = $("ops");
  tbl.replaceChildren(h("thead", {}, h("tr", {}, h("th", {}, "When"), h("th", {}, "Event"), h("th", {}, "Details"), h("th", {}, "Tx"))));
  const tb = h("tbody");
  if (!ops.length) tb.append(h("tr", {}, h("td", { colspan: "4", class: "muted" }, "Nothing yet.")));
  for (const o of ops.slice(0, 200)) {
    tb.append(
      h(
        "tr",
        {},
        h("td", { title: new Date(o.time).toLocaleString() }, when(o.time), h("span", { class: "muted small block" }, ago(o.time))),
        h("td", {}, h("span", { class: `tag ${o.kind}` }, o.title)),
        h("td", {}, o.detail),
        h("td", {}, txLink("mezo", o.tx)),
      ),
    );
  }
  tbl.append(tb);
}

function filtered(m: Model): Transfer[] {
  const lane = $<HTMLSelectElement>("f-lane").value;
  const status = $<HTMLSelectElement>("f-status").value;
  const q = $<HTMLInputElement>("f-q").value.trim().toLowerCase();
  return m.transfers.filter(
    (t) =>
      (lane === "all" || t.lane === lane) &&
      (status === "all" || t.status === status) &&
      (!q || [t.sender, t.recipient, t.srcTx, t.payTx, t.id].some((v) => v?.toLowerCase().includes(q))),
  );
}

function renderActivity(m: Model): void {
  const rows = filtered(m);
  const tbl = $("activity");
  tbl.replaceChildren(
    h(
      "thead",
      {},
      h("tr", {}, h("th", {}, "When"), h("th", {}, "Direction"), h("th", { class: "num" }, "Sent"), h("th", { class: "num" }, "Received"), h("th", { class: "num" }, "Fee"), h("th", {}, "Status"), h("th", {}, "Wallet"), h("th", {}, "Transactions")),
    ),
  );
  const tb = h("tbody");
  if (!rows.length) tb.append(h("tr", {}, h("td", { colspan: "8", class: "muted" }, "No transfers match.")));
  for (const t of rows.slice(0, state.shown)) {
    const dst = t.srcChain === "mezo" ? "base" : "mezo";
    const st =
      t.status === "paid" ? pill("ok", "Paid") : t.status === "review" ? pill("bad", "Needs review") : pill("low", "Waiting");
    const wallet = t.sender ?? t.recipient;
    tb.append(
      h(
        "tr",
        {},
        h("td", { title: t.time ? new Date(t.time).toLocaleString() : "" }, when(t.time), h("span", { class: "muted small block" }, ago(t.time))),
        h("td", {}, h("span", { class: "dir" }, h("span", { class: `sw s-${t.lane}`, "aria-hidden": "true" }), laneName(t.lane))),
        h("td", { class: "num" }, est(t.est && t.srcChain === "base" && t.amountIn !== undefined), t.amountIn !== undefined ? tok(t.amountIn, t.assetIn) : `– ${t.assetIn}`),
        h("td", { class: "num" }, est(t.est && t.srcChain === "mezo" && t.amountOut !== undefined), t.amountOut !== undefined ? tok(t.amountOut, t.assetOut) : `– ${t.assetOut}`),
        h("td", { class: "num" }, est(t.est && t.feeUsd !== undefined), usd(t.feeUsd)),
        h("td", {}, st, t.note && t.status !== "paid" ? h("span", { class: "muted small block" }, t.note) : null),
        h("td", {}, wallet ? addrLink(t.srcChain, wallet) : "–", t.recipient && t.sender && t.recipient.toLowerCase() !== t.sender.toLowerCase() ? h("span", { class: "muted small block" }, "to ", addrLink(dst, t.recipient)) : null),
        h(
          "td",
          { class: "txs" },
          t.srcTx ? txLink(t.srcChain, t.srcTx, `${t.srcChain === "mezo" ? "Mezo" : "Base"} deposit`) : h("span", { class: "muted" }, "deposit –"),
          t.payTx ? txLink(dst, t.payTx, `${dst === "mezo" ? "Mezo" : "Base"} payout`) : null,
        ),
      ),
    );
  }
  tbl.append(tb);
  const more = $("more");
  more.hidden = rows.length <= state.shown;
  more.textContent = `Show more (${rows.length - state.shown} left)`;
  const ledgerNote = m.ledgerRows
    ? ` Exact fees from the relayer ledger for ${m.ledgerRows} transfer${m.ledgerRows === 1 ? "" : "s"}${m.ledgerOldest ? ` since ${when(m.ledgerOldest)}` : ""}.`
    : " The relayer ledger isn't reachable, so fees and Base-side amounts are estimates.";
  $("act-hint").textContent = `${rows.length} of ${m.transfers.length} transfers, newest first.${ledgerNote}`;
}

function csv(m: Model): void {
  const rows = filtered(m);
  const head = ["time", "direction", "status", "asset_in", "amount_in", "asset_out", "amount_out", "gross_usd", "fee_usd", "estimated", "sender", "recipient", "source_tx", "payout_tx", "id"];
  const esc = (v: unknown) => {
    const t = v === undefined || v === null ? "" : String(v);
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const lines = [head.join(",")];
  for (const t of rows) {
    lines.push(
      [t.time ? new Date(t.time).toISOString() : "", laneName(t.lane), t.status, t.assetIn, t.amountIn, t.assetOut, t.amountOut, t.grossUsd?.toFixed(6), t.feeUsd?.toFixed(6), t.est, t.sender, t.recipient, t.srcTx, t.payTx, t.id]
        .map(esc)
        .join(","),
    );
  }
  const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
  const a = h("a", { href: url, download: `skim-activity-${dayKey(Date.now())}.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderAll(): void {
  const m = state.model;
  if (!m) return;
  renderKpis(m);
  legend($("vol-legend"));
  renderVolume(m);
  renderLanes(m);
  renderFloats(m);
  renderOps(m);
  renderActivity(m);
}

// ---------- load ----------

let cache = loadCache();
let ledger: LedgerRow[] = [];
let fee: Fee = { pct: 2, floor: 0.05 };
let loading = false;

const setStatus = (t: string) => ($("sync-status").textContent = t);

async function load(): Promise<void> {
  if (loading) return;
  loading = true;
  const btn = $<HTMLButtonElement>("refresh");
  btn.disabled = true;
  const bar = $("sync-bar");
  try {
    if (!cache.last) cache = await seedFromSnapshot(cache);
    // Draw what's already known (the shipped snapshot or this browser's cache) before asking Mezo for anything newer,
    // so a slow or failing Mezo RPC never leaves the page empty.
    if (cache.last && !lastBuild) {
      setStatus("Reading balances on Mezo and Base…");
      await build().catch(() => undefined);
    }
    setStatus(cache.last ? "Checking for new activity…" : "Reading Skim's history from Mezo…");
    cache = await syncMezo(cache, (done, total) => {
      if (total > 3) {
        bar.hidden = false;
        $("sync-fill").style.width = `${Math.round((done / total) * 100)}%`;
        setStatus(`Reading Skim's history from Mezo… ${Math.round((done / total) * 100)}%`);
      }
    });
    saveCache(cache);
    bar.hidden = true;
    setStatus("Reading balances on Mezo and Base…");
    await build();
    setStatus(`Updated ${new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} · Mezo block ${cache.last.toLocaleString()}`);
  } catch (e) {
    bar.hidden = true;
    const upTo = lastBuild ? ` Showing activity up to Mezo block ${cache.last.toLocaleString()}.` : "";
    setStatus(`Couldn't check for new activity: ${(e as Error).message.split("\n")[0]}.${upTo} Try Refresh in a minute.`);
  } finally {
    loading = false;
    btn.disabled = false;
  }
}

let lastBuild: { evs: Ev[]; live: Live; paidExit: Set<string> } | null = null;

/** Builds the model from the cached events plus live balances, and draws it. */
async function build(): Promise<void> {
  const evs = decode(cache);
  const exitIds = evs.filter((e) => e.name === "Deposit").map((e) => String(e.args.id) as Hex);
  const [live, paidExit] = await Promise.all([readLive(), readPaid(exitIds)]);
  state.model = buildModel(evs, live, paidExit, ledger, fee, cache.prices ?? {});
  renderAll();
  lastBuild = { evs, live, paidExit };
}

// The relayer can be asleep on a free host; don't hold the page for it, fold it in when it answers.
async function loadLedger(): Promise<void> {
  const [act, cfg] = await Promise.all([
    fetchJson<{ rows: LedgerRow[] }>("/api/activity?limit=2000", 90_000),
    fetchJson<{ fee?: { percent: number; floorUsdc: string } }>("/api/config", 90_000),
  ]);
  if (cfg?.fee) fee = { pct: cfg.fee.percent, floor: Number(cfg.fee.floorUsdc) };
  if (act?.rows) ledger = act.rows;
  if (lastBuild && (act || cfg)) {
    state.model = buildModel(lastBuild.evs, lastBuild.live, lastBuild.paidExit, ledger, fee, cache.prices ?? {});
    renderAll();
  }
}

// ---------- wiring ----------

$("refresh").addEventListener("click", () => void load().then(loadLedger));
for (const b of document.querySelectorAll<HTMLButtonElement>("#range button")) {
  b.addEventListener("click", () => {
    state.range = b.dataset.range as typeof state.range;
    for (const o of document.querySelectorAll<HTMLButtonElement>("#range button")) o.setAttribute("aria-pressed", String(o === b));
    if (state.model) renderVolume(state.model);
  });
}
$("vol-toggle").addEventListener("click", () => {
  state.showTable = !state.showTable;
  $("vol-table").hidden = !state.showTable;
  $("vol-toggle").setAttribute("aria-expanded", String(state.showTable));
  $("vol-toggle").textContent = state.showTable ? "Hide table" : "Show as table";
});
$("ops-kind").addEventListener("change", () => state.model && renderOps(state.model));
for (const id of ["f-lane", "f-status", "f-q"]) {
  $(id).addEventListener("input", () => {
    state.shown = 50;
    if (state.model) renderActivity(state.model);
  });
}
$("more").addEventListener("click", () => {
  state.shown += 50;
  if (state.model) renderActivity(state.model);
});
$("csv").addEventListener("click", () => state.model && csv(state.model));
let resizeTimer: number | undefined;
window.addEventListener("resize", () => {
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => state.model && renderVolume(state.model), 150);
});

void loadLedger();
void load();
setInterval(() => {
  if (!document.hidden) void load();
}, 60_000);
