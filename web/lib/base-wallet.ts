// A Base wallet in this browser, for the one thing the Donate page asks of it: its address and a
// signature over the link message (docs/DONATIONS.md). Wallets are found by EIP-6963 (each
// announces itself) with `window.ethereum` as the fallback, and spoken to over EIP-1193. A smart
// wallet answers through the same provider; the donation service checks its signature on Base
// (ERC-1271, ERC-6492). Nothing here sends a transaction or asks for one.
import { isBaseAddress, isSignature, messageHex } from "./donations.ts";
import { inertText } from "./explorer/inert.ts";

/** An EIP-1193 provider: the one method used. */
export interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export interface BaseWallet {
  id: string;
  /** The wallet's own name for itself, as inert text: it's shown, never trusted. */
  name: string;
  provider: Eip1193;
}

/** Base's chain id as wallets take it. */
const BASE_HEX = "0x2105";

const isProvider = (p: unknown): p is Eip1193 => p !== null && typeof p === "object" && typeof (p as Eip1193).request === "function";

/**
 * Finds the Base wallets this browser has and calls `found` with the list each time it grows.
 * Returns the function that stops listening.
 */
export function discoverWallets(found: (wallets: BaseWallet[]) => void): () => void {
  const wallets = new Map<string, BaseWallet>();
  const add = (id: string, name: string, provider: unknown) => {
    if (!isProvider(provider) || wallets.has(id) || [...wallets.values()].some((w) => w.provider === provider)) return;
    wallets.set(id, { id, name: inertText(name, 40) || "Base wallet", provider });
    found([...wallets.values()]);
  };
  const announced = (e: Event) => {
    const d = (e as CustomEvent<{ info?: { uuid?: unknown; name?: unknown }; provider?: unknown }>).detail;
    if (typeof d?.info?.uuid === "string" && d.info.uuid.length <= 64) add(d.info.uuid, String(d.info.name ?? ""), d.provider);
  };
  window.addEventListener("eip6963:announceProvider", announced);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  // A wallet that doesn't announce itself: the one at window.ethereum, if nothing else showed up.
  const fallback = setTimeout(() => {
    if (!wallets.size) add("injected", "Browser wallet", (window as unknown as { ethereum?: unknown }).ethereum);
  }, 400);
  return () => {
    clearTimeout(fallback);
    window.removeEventListener("eip6963:announceProvider", announced);
  };
}

/** A wallet's refusal in words. 4001 is "the person said no" (EIP-1193). */
function walletError(e: unknown, doing: string): Error {
  const code = (e as { code?: unknown } | null)?.code;
  if (code === 4001 || code === "ACTION_REJECTED") return new Error("Cancelled in your Base wallet. Nothing was signed.");
  if (code === -32002) return new Error("Your Base wallet is already waiting for you. Open it to go on.");
  return new Error(`Your Base wallet couldn't ${doing}. Open it and try again.`);
}

/** Asks the wallet for its address (the first account it shares), and for Base if it's elsewhere. */
export async function connect(wallet: BaseWallet): Promise<string> {
  let accounts: unknown;
  try {
    accounts = await wallet.provider.request({ method: "eth_requestAccounts" });
  } catch (e) {
    throw walletError(e, "connect");
  }
  const address = Array.isArray(accounts) ? accounts[0] : null;
  if (!isBaseAddress(address)) throw new Error("Your Base wallet shared no address.");
  // The signature doesn't depend on the wallet's network, but the donation does: ask for Base now. A wallet that can't switch still signs.
  try {
    if ((await wallet.provider.request({ method: "eth_chainId" })) !== BASE_HEX) await wallet.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BASE_HEX }] });
  } catch {
    // Said on the page: donate on Base.
  }
  return address;
}

/** The wallet's signature over `message` (`personal_sign`, EIP-191), as 0x hex. */
export async function signMessage(wallet: BaseWallet, address: string, message: string): Promise<string> {
  let signature: unknown;
  try {
    signature = await wallet.provider.request({ method: "personal_sign", params: [messageHex(message), address] });
  } catch (e) {
    throw walletError(e, "sign the message");
  }
  if (!isSignature(signature)) throw new Error("Your Base wallet's answer wasn't a signature.");
  return signature;
}
