// Skim's history on Mezo, read straight from the chain. Shared by the analytics page (in the browser) and
// scripts/analytics-snapshot.ts (in Node), so it must not touch the DOM or import.meta.env.
import { pad, toEventSelector, toFunctionSelector } from "viem";
import type { Address, Hex } from "viem";

export const MEZO_RPC = "https://mainnet.mezo.public.validationcloud.io";
export const MUSD_ADDR: Address = "0xdD468A1DDc392dcdbEf6db6e34E89AA338F9F186";
export const MUSDC_ADDR: Address = "0x04671C72Aab5AC02A03c1098314b1BB6B560c197";

// ---------- deployments (mainnet) ----------
// Update these when contracts are redeployed, then run `npm run snapshot`. Docs: docs/PILOT_RESULT.md.

export const MEZO = {
  oldDeposit: "0x7C7ad1bEa23Eea0189e94Ec42D20d3DA604DaDE6",
  deposit: "0xBc627912d5bed789052F81Cbe626b683905feC36",
  musdcFloat: "0x4c28bCd5DCaDc47263354b2f37A8aA2f7E57Bc4B",
  musdFloat: "0xb8558A04475e87057e5F8B596A1b4c076a8B6614",
  refiller: "0x7B0118a6cc78512B210dBC4d7eA86a84857f140C",
  rebalancer: "0x693c0afE4f72F628C904E67eF0c3531FeAa0f4fb",
  guard: "0x4891b3f06C3b9AA33C6DBFa45CacD3C5922Ef17A",
  treasury: "0x25837EE4525C52BAf917e7DA84eDeE238D14F6c9",
  oracle: "0x7b7c000000000000000000000000000000000015",
} as const satisfies Record<string, Address>;

export const BASE = {
  float: "0x4891b3f06C3b9AA33C6DBFa45CacD3C5922Ef17A",
  enterDeposit: "0xF49aFA56d6A31420856946B763b5FB8428483467",
  musdDeposit: "0x4c28bCd5DCaDc47263354b2f37A8aA2f7E57Bc4B",
  treasury: "0x25837EE4525C52BAf917e7DA84eDeE238D14F6c9",
} as const satisfies Record<string, Address>;

/** Mezo block of the first deployment (the original MezoDeposit). */
export const MEZO_START = 12_613_337;
/** Mezo block of the first Mezo-side float; float funding transfers can't be older. */
const MEZO_FLOATS_START = 12_920_910;
/** Mezo RPC's maximum log window. */
const CHUNK = 10_000;

const CONTRACTS = [MEZO.oldDeposit, MEZO.deposit, MEZO.musdcFloat, MEZO.musdFloat, MEZO.refiller, MEZO.rebalancer, MEZO.guard];
const TRANSFER_TOPIC = toEventSelector("event Transfer(address indexed from, address indexed to, uint256 value)");
const DEPOSIT_TOPIC = toEventSelector("event Deposit(uint256 indexed nonce, bytes32 indexed id, address indexed sender, address token, uint256 amount, address recipient)");
const RELEASED_TOPIC = toEventSelector("event Released(bytes32 indexed ref, address indexed recipient, uint256 amount)");
const STATUS_SELECTOR = toFunctionSelector("function status()");
/** Mezo block the peg guard was deployed at; there's no price to read before it. */
const GUARD_START = 12_919_000;
const FLOAT_TOPICS = [pad(MEZO.musdcFloat.toLowerCase() as Hex), pad(MEZO.musdFloat.toLowerCase() as Hex)];

// ---------- the cache format (also the snapshot file's format) ----------

export interface RawLog { a: string; t: string[]; d: string; b: number; h: string; i: number }
/**
 * `prices`: what the MUSD peg guard read for MUSD (bps of $1, MUSD/mUSDC pool) in the block before each MUSD-priced event,
 * which is what the relayer priced it at. Missing for blocks before the guard existed.
 */
export interface Cache { v: 1; last: number; logs: RawLog[]; times: Record<string, number>; prices?: Record<string, number> }
export const emptyCache = (): Cache => ({ v: 1, last: 0, logs: [], times: {}, prices: {} });
export const isCache = (c: unknown): c is Cache =>
  !!c && typeof c === "object" && (c as Cache).v === 1 && typeof (c as Cache).last === "number" && Array.isArray((c as Cache).logs);

// ---------- helpers ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function retry<T>(fn: () => Promise<T>, tries = 4, wait = 1200): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      await sleep(wait * i);
    }
  }
}
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const r = await fetch(MEZO_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (!r.ok) throw new Error(`Mezo RPC ${r.status}`);
  const body = (await r.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result as T;
}

interface RpcLog { address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string; removed?: boolean }
const toRaw = (l: RpcLog): RawLog => ({ a: l.address.toLowerCase(), t: l.topics, d: l.data, b: Number(l.blockNumber), h: l.transactionHash, i: Number(l.logIndex) });
const hex = (n: number) => `0x${n.toString(16)}`;

/**
 * Reads every Skim event on Mezo after `cache.last` (from the first deployment when the cache is empty), plus tokens sent
 * straight into a float, and the time of each block involved. Returns a new cache; the old one is left untouched.
 */
export async function syncMezo(cache: Cache, onProgress: (done: number, total: number) => void = () => {}): Promise<Cache> {
  const head = Number(await retry(() => rpc<string>("eth_blockNumber", []))) - 3;
  const from = cache.last ? cache.last + 1 : MEZO_START;
  const windows: [number, number][] = [];
  for (let f = from; f <= head; f += CHUNK) windows.push([f, Math.min(f + CHUNK - 1, head)]);

  const found: RawLog[] = [];
  let done = 0;
  onProgress(0, windows.length);
  await pool(windows, 6, async ([a, b]) => {
    const range = { fromBlock: hex(a), toBlock: hex(b) };
    const own = await retry(() => rpc<RpcLog[]>("eth_getLogs", [{ ...range, address: CONTRACTS }]));
    // Tokens sent straight into a float: the operator topping it up by hand (refills show up here too, and are matched later).
    const funding =
      b >= MEZO_FLOATS_START ? await retry(() => rpc<RpcLog[]>("eth_getLogs", [{ ...range, address: [MUSD_ADDR, MUSDC_ADDR], topics: [TRANSFER_TOPIC, null, FLOAT_TOPICS] }])) : [];
    for (const l of [...own, ...funding]) if (!l.removed) found.push(toRaw(l));
    onProgress(++done, windows.length);
  });

  const seen = new Set(cache.logs.map((l) => `${l.h}:${l.i}`));
  const logs = [...cache.logs, ...found.filter((l) => !seen.has(`${l.h}:${l.i}`))].sort((x, y) => x.b - y.b || x.i - y.i);

  // Mezo's RPC doesn't fill in log timestamps, so read each block once.
  const times = { ...cache.times };
  const missing = [...new Set(logs.map((l) => l.b))].filter((b) => times[b] === undefined);
  await pool(missing, 6, async (b) => {
    const blk = await retry(() => rpc<{ timestamp: string }>("eth_getBlockByNumber", [hex(b), false]));
    times[b] = Number(blk.timestamp) * 1000;
  });

  // MUSD's price where it mattered: MUSD deposits on the Mezo deposit contracts and MUSD float payouts.
  const prices = { ...(cache.prices ?? {}) };
  const deposits = [MEZO.deposit.toLowerCase(), MEZO.oldDeposit.toLowerCase()];
  const musdWord = MUSD_ADDR.slice(2).toLowerCase();
  const priced = logs.filter(
    (l) =>
      l.b > GUARD_START &&
      ((l.a === MEZO.musdFloat.toLowerCase() && l.t[0] === RELEASED_TOPIC) || (deposits.includes(l.a) && l.t[0] === DEPOSIT_TOPIC && l.d.slice(2, 66).toLowerCase().endsWith(musdWord))),
  );
  const unpriced = [...new Set(priced.map((l) => l.b))].filter((b) => prices[b] === undefined);
  await pool(unpriced, 6, async (b) => {
    try {
      const res = await retry(() => rpc<string>("eth_call", [{ to: MEZO.guard, data: STATUS_SELECTOR }, hex(b - 1)]), 3);
      prices[b] = Number(BigInt(`0x${res.slice(66, 130)}`));
    } catch {
      /* no reading for this block; the page falls back to today's price */
    }
  });

  return { v: 1, last: head, logs, times, prices };
}
