/**
 * The Base half of a wallet link: a Sign-In with Ethereum (EIP-4361) message that the Base
 * wallet signs, naming the Blockula account, and the memo of the record the account makes in
 * return (links.ts checks that half).
 *
 * The message is fixed text around a few fields, built by `linkMessage`. The service accepts a
 * message only if building it again from its own fields gives the same text, byte for byte, so
 * nothing can ride along in it:
 *
 *   <domain> wants you to sign in with your Ethereum account:
 *   <0x address, EIP-55>
 *
 *   Link this Base wallet to Blockula account <boo1…> for FANG thank-you sends. FANG has no value.
 *
 *   URI: https://<domain>…
 *   Version: 1
 *   Chain ID: 8453
 *   Nonce: <from POST /link/nonce>
 *   Issued At: <ISO 8601>
 *   Expiration Time: <ISO 8601>            (optional)
 *   Resources:
 *   - urn:blockula:chain:<chain id>:genesis:<genesis hash>
 *   - urn:blockula:account:<boo1…>
 *
 * The signature is checked three ways: by key recovery for an ordinary account, by the wallet's
 * own `isValidSignature` (ERC-1271) for a smart wallet, and through ERC-6492 for a smart wallet
 * that isn't deployed yet. The last two are one read-only `eth_call` on Base.
 */
import { getAddress, isAddressEqual, isErc6492Signature, isHex, keccak256, recoverMessageAddress, size, stringToBytes, type Address, type Hex } from "viem";
import { createSiweMessage, parseSiweMessage } from "viem/siwe";

/** Base. */
export const BASE_CHAIN_ID = 8453;

/** The Blockula chain a link is for: what the node's `/api/status` reports. */
export interface LinkChainId {
  chainId: string;
  genesisHash: string;
}

/** The fields of a link message. */
export interface LinkTerms {
  /** The site asking, as the wallet shows it: `blockula.app`. */
  domain: string;
  /** A page on that site. */
  uri: string;
  /** The Base wallet, any case. */
  address: string;
  /** The Blockula account: an address, never a name. */
  account: string;
  chain: LinkChainId;
  nonce: string;
  issuedAt: Date;
  expirationTime?: Date;
}

/** A request the service refuses, with the HTTP status that says why. */
export class LinkError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 429 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "LinkError";
  }
}

export const linkStatement = (account: string) => `Link this Base wallet to Blockula account ${account} for FANG thank-you sends. FANG has no value.`;

export const linkResources = (chain: LinkChainId, account: string): [string, string] => [`urn:blockula:chain:${chain.chainId}:genesis:${chain.genesisHash}`, `urn:blockula:account:${account}`];

/** The message a Base wallet signs to link itself to `account`. */
export function linkMessage(t: LinkTerms): string {
  return createSiweMessage({
    domain: t.domain,
    address: getAddress(t.address),
    statement: linkStatement(t.account),
    uri: t.uri,
    version: "1",
    chainId: BASE_CHAIN_ID,
    nonce: t.nonce,
    issuedAt: t.issuedAt,
    expirationTime: t.expirationTime,
    resources: linkResources(t.chain, t.account),
  });
}

/** What a message's record carries of it: the first 16 bytes of its Keccak-256, as hex. */
export const messageDigest = (message: string): string => keccak256(stringToBytes(message)).slice(2, 34);

/** The memo of the account's record for a link: `base-link:v1:<0x address, lowercase>:<digest>`. */
export const linkMemo = (address: string, message: string): string => `base-link:v1:${getAddress(address).toLowerCase()}:${messageDigest(message)}`;

/** The memo of the account's record that ends a link: `base-unlink:v1:<0x address, lowercase>`. */
export const unlinkMemo = (address: string): string => `base-unlink:v1:${getAddress(address).toLowerCase()}`;

const LINK_MEMO = /^base-link:v1:(0x[0-9a-fA-F]{40}):([0-9a-f]{32})$/;
const UNLINK_MEMO = /^base-unlink:v1:(0x[0-9a-fA-F]{40})$/;

/** What a memo records, if it is exactly a link or an unlink; `null` for any other text. Addresses come back lowercase. */
export function parseBaseMemo(memo: unknown): { type: "link"; address: string; digest: string } | { type: "unlink"; address: string } | null {
  if (typeof memo !== "string") return null;
  const l = memo.match(LINK_MEMO);
  if (l) return { type: "link", address: l[1].toLowerCase(), digest: l[2] };
  const u = memo.match(UNLINK_MEMO);
  return u ? { type: "unlink", address: u[1].toLowerCase() } : null;
}

/** A link message the service read and found well formed. Its nonce and signature are checked by the caller. */
export interface ReadLink {
  /** The Base wallet, lowercase. */
  address: string;
  /** The Blockula account it names. */
  account: string;
  nonce: string;
  digest: string;
}

/** How far ahead of this machine's clock a message's `Issued At` may be. */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Reads a link message and checks everything in it but the nonce's record and the signature: it
 * is this service's text for the fields it carries, for one of `domains`, Base, this Blockula
 * chain, an account address with the chain's `prefix`, and it hasn't expired. Throws `LinkError`.
 */
export function readLinkMessage(message: unknown, expect: { domains: readonly string[]; chain: LinkChainId; prefix: string; now: number }): ReadLink {
  const bad = (why: string) => new LinkError(400, "bad_message", `the message ${why}`);
  if (typeof message !== "string" || message.length > 2_000) throw bad("isn't text of at most 2,000 characters");
  const f = parseSiweMessage(message);
  if (!f.address || !f.domain || !f.nonce || !f.uri || !f.issuedAt || f.chainId === undefined) throw bad("isn't a Sign-In with Ethereum message");
  if (!expect.domains.includes(f.domain)) throw bad(`is for ${f.domain.slice(0, 80)}, not this service`);
  if (f.chainId !== BASE_CHAIN_ID) throw bad(`is for chain ${f.chainId}, not Base (${BASE_CHAIN_ID})`);
  if (f.version !== "1") throw bad("isn't version 1");
  let uri: URL;
  try {
    uri = new URL(f.uri);
  } catch {
    throw bad("has no URI");
  }
  if (uri.host !== f.domain || (uri.protocol !== "https:" && !(uri.protocol === "http:" && ["localhost", "127.0.0.1"].includes(uri.hostname)))) throw bad("has a URI that isn't an https page of its domain");
  const [chainUrn, accountUrn, ...more] = f.resources ?? [];
  if (!chainUrn || !accountUrn || more.length) throw bad("must list two resources: the chain and the account");
  const account = accountUrn.match(/^urn:blockula:account:([a-z]+1[a-z0-9]{20,90})$/)?.[1];
  if (!account || !account.startsWith(`${expect.prefix}1`)) throw bad("doesn't name a Blockula account's address");
  if (chainUrn !== linkResources(expect.chain, account)[0]) throw bad(`isn't for this chain (${expect.chain.chainId}, genesis ${expect.chain.genesisHash.slice(0, 12)}…)`);
  if (f.issuedAt.getTime() > expect.now + CLOCK_SKEW_MS) throw bad("is dated in the future");
  if (f.expirationTime && f.expirationTime.getTime() <= expect.now) throw bad("has expired");
  if (f.notBefore || f.requestId !== undefined || f.scheme) throw bad("has fields this service doesn't use");
  // Everything above was read by a parser. The message must also be exactly the text those fields make.
  let rebuilt: string;
  try {
    rebuilt = linkMessage({ domain: f.domain, uri: f.uri, address: f.address, account, chain: expect.chain, nonce: f.nonce, issuedAt: f.issuedAt, expirationTime: f.expirationTime });
  } catch {
    throw bad("isn't a Sign-In with Ethereum message");
  }
  if (rebuilt !== message) throw bad("isn't the link message as this service writes it");
  return { address: f.address.toLowerCase(), account, nonce: f.nonce, digest: messageDigest(message) };
}

/** How a signature was found valid. */
export type SignatureKind = "eoa" | "erc1271" | "erc6492";

/** Checks a signature over a message for a Base address. */
export interface SignatureVerifier {
  /** How `signature` is `address`'s over `message`, or `null` when it isn't. Throws when Base can't be asked. */
  verify(address: string, message: string, signature: string): Promise<SignatureKind | null>;
}

/** The one thing the verifier needs of a viem public client (so a test can stand in for Base). */
export interface MessageVerifyingClient {
  verifyMessage(args: { address: Address; message: string; signature: Hex }): Promise<boolean>;
  getChainId(): Promise<number>;
}

/**
 * A verifier over a viem public client for Base. An ordinary account's signature is checked here
 * by key recovery, with no call. Anything else goes to the client's `verifyMessage`, which asks
 * the wallet on Base: ERC-1271 for a deployed smart wallet, ERC-6492 for one that isn't yet.
 */
export function viemVerifier(client: MessageVerifyingClient): SignatureVerifier {
  return {
    async verify(address, message, signature) {
      if (!isHex(signature, { strict: true }) || size(signature) === 0 || size(signature) > 8_192) return null;
      const wallet = getAddress(address);
      if (size(signature) === 65 || size(signature) === 64) {
        try {
          if (isAddressEqual(await recoverMessageAddress({ message, signature }), wallet)) return "eoa";
        } catch {
          // Not a recoverable signature: a smart wallet may still accept it.
        }
      }
      if (await client.verifyMessage({ address: wallet, message, signature })) return isErc6492Signature(signature) ? "erc6492" : "erc1271";
      // viem answers "not valid" when the call itself failed. Tell an endpoint that is down from a wallet that said no.
      if ((await client.getChainId()) !== BASE_CHAIN_ID) throw new Error("the endpoint isn't on Base");
      return null;
    },
  };
}
