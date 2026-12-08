import { createPublicClient, createWalletClient, custom, getAddress } from "viem";
import type { Address, PublicClient, WalletClient } from "viem";
import { BASE_CHAIN_ID, BASE_EXPLORER, BASE_RPC, MEZO_CHAIN_ID, MEZO_EXPLORER, MEZO_RPC, baseChain, mezo } from "./constants.ts";
import type { Eip1193 } from "./types.ts";
import type { PrivyControls, PrivySession } from "./privy.tsx";

export type ChainKey = "mezo" | "base";

// ---------- Privy (email and Google sign-in, shared with Taskify) ----------
//
// With VITE_PRIVY_APP_ID set, every sign-in goes through Privy: email and Google get the account's embedded wallet,
// and browser wallets are offered in the same window. Without it the site talks to window.ethereum directly.

const PRIVY_APP_ID = (import.meta.env.VITE_PRIVY_APP_ID as string | undefined)?.trim() || undefined;
export const usesPrivy = (): boolean => !!PRIVY_APP_ID;

let privy: PrivyControls | undefined;
let privyLoading: Promise<PrivyControls> | undefined;
let session: PrivySession | undefined;
const listeners: ((s: PrivySession | undefined) => void)[] = [];

/** Loads Privy (a separate chunk) and restores a signed-in session. Safe to call more than once. */
export function initPrivy(): Promise<PrivyControls> | undefined {
  if (!PRIVY_APP_ID) return undefined;
  privyLoading ??= import("./privy.tsx").then(({ mountPrivy }) => {
    privy = mountPrivy(PRIVY_APP_ID, (s) => {
      session = s;
      for (const l of listeners) l(s);
    });
    return privy;
  });
  return privyLoading;
}

export async function privyLogin(): Promise<void> {
  (await initPrivy())?.login();
}
export async function privyLogout(): Promise<void> {
  await (await initPrivy())?.logout();
}
/** True when the signed-in wallet is a Privy embedded wallet (an email or Google account). */
export const isEmbeddedWallet = (): boolean => !!session?.embedded;

// ---------- the active provider ----------

const provider = (): Eip1193 | undefined => (PRIVY_APP_ID ? session?.provider : window.ethereum);
const NO_WALLET = "No wallet found. Install a wallet such as MetaMask or Rabby.";

export const hasWallet = (): boolean => typeof window !== "undefined" && (!!PRIVY_APP_ID || !!window.ethereum);

/** Public and wallet clients that talk through the user's wallet, for the given chain. */
export function walletClients(chain: ChainKey): { pub: PublicClient; wallet: WalletClient } {
  const p = provider();
  if (!p) throw new Error(PRIVY_APP_ID ? "Sign in first." : NO_WALLET);
  const transport = custom(p);
  const c = chain === "mezo" ? mezo : baseChain;
  return {
    pub: createPublicClient({ chain: c, transport }) as unknown as PublicClient,
    wallet: createWalletClient({ chain: c, transport }) as unknown as WalletClient,
  };
}

/** Browser-wallet connection (used when Privy is not configured). */
export async function requestAccount(): Promise<{ account: Address; chainId: number }> {
  if (!window.ethereum) throw new Error(NO_WALLET);
  const accounts = (await window.ethereum.request({ method: "eth_requestAccounts" })) as string[];
  const chainId = Number(BigInt((await window.ethereum.request({ method: "eth_chainId" })) as string));
  return { account: getAddress(accounts[0]), chainId };
}

const NETWORKS = {
  mezo: {
    id: MEZO_CHAIN_ID,
    params: { chainName: "Mezo", nativeCurrency: { name: "Bitcoin", symbol: "BTC", decimals: 18 }, rpcUrls: [MEZO_RPC], blockExplorerUrls: [MEZO_EXPLORER] },
  },
  base: {
    id: BASE_CHAIN_ID,
    params: { chainName: "Base", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [BASE_RPC], blockExplorerUrls: [BASE_EXPLORER] },
  },
} as const;

/** Ask the wallet to switch to a chain, adding it first if the wallet doesn't know it. */
export async function switchToChain(chain: ChainKey): Promise<void> {
  const n = NETWORKS[chain];
  if (PRIVY_APP_ID) {
    if (!session) throw new Error("Sign in first.");
    const next = await session.switchChain(n.id);
    session = { ...session, ...next };
    return;
  }
  if (!window.ethereum) return;
  const chainIdHex = `0x${n.id.toString(16)}`;
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainIdHex }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await window.ethereum.request({ method: "wallet_addEthereumChain", params: [{ chainId: chainIdHex, ...n.params }] });
  }
}

export function onWalletChange(handlers: { account: (a: Address | undefined) => void; chain: (id: number) => void }): void {
  if (PRIVY_APP_ID) {
    let last: { a?: string; c?: number } = {};
    listeners.push((s) => {
      if (s?.address !== last.a) handlers.account(s?.address);
      if (s && s.chainId !== last.c) handlers.chain(s.chainId);
      last = { a: s?.address, c: s?.chainId };
    });
    return;
  }
  const eth = window.ethereum;
  if (!eth?.on) return;
  eth.on("accountsChanged", (accs) => {
    const list = accs as string[];
    handlers.account(list[0] ? getAddress(list[0]) : undefined);
  });
  eth.on("chainChanged", (id) => handlers.chain(Number(BigInt(id as string))));
}
