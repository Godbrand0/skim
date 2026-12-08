// Sign-in through Privy, using the same Privy app as Taskify. A Taskify user who signs in here with the same email
// or Google account gets the same embedded wallet, and so the same MUSD. Browser wallets (MetaMask, Rabby,
// WalletConnect) are offered in the same window.
//
// This file is loaded on demand (see wallet.ts) so the rest of the site stays small and works without React. It
// renders nothing visible itself: Privy draws its own login and confirmation windows.
import { useEffect, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { PrivyProvider, usePrivy, useWallets } from "@privy-io/react-auth";
import { getAddress } from "viem";
import { baseChain, mezo } from "./constants.ts";
import type { Eip1193 } from "./types.ts";

export interface PrivySession {
  address: `0x${string}`;
  chainId: number;
  /** True for a Privy embedded wallet (an email or Google sign-in), false for a browser wallet. */
  embedded: boolean;
  provider: Eip1193;
  /** Switches the wallet's network and returns a provider for the new network. */
  switchChain: (chainId: number) => Promise<{ provider: Eip1193; chainId: number }>;
}

export interface PrivyControls {
  login: () => void;
  logout: () => Promise<void>;
}

const chainOf = (caip: string): number => Number(caip.split(":")[1] ?? caip);

function Bridge({ controls, onSession }: { controls: PrivyControls; onSession: (s: PrivySession | undefined) => void }) {
  const { ready, authenticated, login, logout, user } = usePrivy();
  const { wallets, ready: walletsReady } = useWallets();
  controls.login = login;
  controls.logout = logout;

  // The account's own wallet first (the one Taskify uses), then its embedded wallet, then anything connected.
  const wallet = useMemo(() => {
    if (!authenticated) return undefined;
    const own = user?.wallet?.address?.toLowerCase();
    return wallets.find((w) => w.address.toLowerCase() === own) ?? wallets.find((w) => w.walletClientType === "privy") ?? wallets[0];
  }, [authenticated, wallets, user]);

  useEffect(() => {
    if (!ready || !walletsReady) return;
    if (!wallet) return void onSession(undefined);
    let live = true;
    void wallet.getEthereumProvider().then((provider) => {
      if (!live) return;
      onSession({
        address: getAddress(wallet.address),
        chainId: chainOf(wallet.chainId),
        embedded: wallet.walletClientType === "privy",
        provider: provider as Eip1193,
        switchChain: async (chainId) => {
          await wallet.switchChain(chainId);
          // Privy's note: an existing provider keeps its old network, so ask for a new one.
          return { provider: (await wallet.getEthereumProvider()) as Eip1193, chainId };
        },
      });
    });
    return () => {
      live = false;
    };
  }, [ready, walletsReady, wallet, wallet?.chainId, onSession]);

  return null;
}

/** Mounts Privy into a hidden node and reports the signed-in wallet through `onSession`. */
export function mountPrivy(appId: string, onSession: (s: PrivySession | undefined) => void): PrivyControls {
  const controls: PrivyControls = { login: () => undefined, logout: async () => undefined };
  const host = document.createElement("div");
  host.id = "privy-root";
  document.body.appendChild(host);
  const dark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  createRoot(host).render(
    <PrivyProvider
      appId={appId}
      config={{
        // The same sign-in options as Taskify, so an account made there works here unchanged.
        loginMethods: ["email", "google", "wallet"],
        appearance: {
          theme: dark ? "dark" : "light",
          landingHeader: "Sign in to Skim",
          loginMessage: "Use the email or Google account you use on Taskify to reach the same wallet.",
          showWalletLoginFirst: false,
          walletChainType: "ethereum-only",
          walletList: ["detected_ethereum_wallets", "metamask", "wallet_connect_qr"],
        },
        embeddedWallets: { ethereum: { createOnLogin: "users-without-wallets" } },
        defaultChain: mezo,
        supportedChains: [mezo, baseChain],
      }}
    >
      <Bridge controls={controls} onSession={onSession} />
    </PrivyProvider>,
  );
  return controls;
}
