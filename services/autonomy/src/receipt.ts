// Inference receipts (docs/INFERENCE-RECEIPTS.md): a small record of one model call that anyone
// holding the prompt, the output and the parameters can check by hashing them again.
//
//   receipt = { v: 1, model, provider, promptHash, outputHash, paramsHash, at, requestId }
//   digest  = "sha256:" ‖ hex( SHA-256( "blockula inference receipt v1\n" ‖ canonical(receipt) ) )
//
// Hashes are `sha256:<64 lowercase hex>` over the exact UTF-8 bytes of the text. `canonical` is the
// JSON `services/autonomy/src/audit.ts` hashes: keys sorted, no spaces, whole numbers only. A value
// with a fraction (a temperature) is written as decimal text (`decimalText`), so two
// implementations can't disagree on how a float prints.
//
// A receipt says what the caller sent and got back, and who the answer claims to come from. It does
// not prove the provider ran that model. Nothing here signs: `sig` is the planned hook.
//
// This file imports node:crypto and nothing else, so another package can copy it as it is.
import { createHash } from "node:crypto";

/** What `canonical` encodes: text, a whole number, a boolean, `null`, or a list or object of those. */
export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** JSON with every object's keys sorted and no spaces: one text per value (as audit.ts's `canonical`). */
export function canonical(v: Json): string {
  if (v === null || typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error("a canonical number is a whole number: write a fraction as decimal text");
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object") {
    const o = v as { readonly [key: string]: Json };
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  throw new Error("a canonical value is text, a whole number, a boolean, null, a list or an object");
}

/**
 * A number as the decimal text a receipt's params hold: digits, at most six decimals, no trailing
 * zeros, no exponent, no sign ("0.7", "1", "0"). For numbers from 0 to 1,000,000.
 */
export function decimalText(n: number): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1_000_000) throw new Error("decimal text is for a number from 0 to 1000000");
  return n.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

/** A lone surrogate has no UTF-8 encoding: text holding one has no exact bytes to hash. */
const LONE_SURROGATE = /\p{Cs}/u;

/** `sha256:<hex>` of a text's exact UTF-8 bytes. */
export function sha256Text(text: string): string {
  if (typeof text !== "string") throw new Error("only text is hashed");
  if (LONE_SURROGATE.test(text)) throw new Error("the text isn't well-formed Unicode (a lone surrogate), so it has no exact UTF-8 bytes to hash");
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/** `sha256:<hex>` of a value's canonical JSON. */
export const sha256Json = (v: Json) => sha256Text(canonical(v));

/** The first bytes of what `receiptDigest` hashes: a receipt's digest can't be taken for a hash of anything else. */
export const RECEIPT_DOMAIN = "blockula inference receipt v1\n";

/**
 * PLANNED, not built: a signature over the receipt's digest (ML-DSA-65). Nothing in this file makes
 * or checks one, and the digest never covers it.
 */
export interface ReceiptSignature {
  alg: "ml-dsa-65";
  /** The signer's key id. */
  keyId: string;
  /** The signature over the digest's text, hex. */
  sig: string;
}

export interface InferenceReceipt {
  v: 1;
  /** The model id the caller asked for. */
  model: string;
  /** Who answered, as the caller's client names it (the provider's own word). */
  provider: string;
  /** `sha256:` of the prompt's UTF-8 bytes. */
  promptHash: string;
  /** `sha256:` of the output's UTF-8 bytes. */
  outputHash: string;
  /** `sha256:` of the request parameters' canonical JSON. */
  paramsHash: string;
  /** When the answer arrived: milliseconds since 1970, a whole number. */
  at: number;
  /** The provider's id for the request, or `null` when it gave none. */
  requestId: string | null;
  /** PLANNED. Not part of the digest. */
  sig?: ReceiptSignature;
}

const HASH = /^sha256:[0-9a-f]{64}$/;
const FIELDS = ["v", "model", "provider", "promptHash", "outputHash", "paramsHash", "at", "requestId"] as const;

/** A value as a v1 receipt, or throws saying which field isn't one. */
export function checkReceipt(r: unknown): InferenceReceipt {
  if (r === null || typeof r !== "object" || Array.isArray(r)) throw new Error("a receipt is an object");
  const o = r as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "sig" && !(FIELDS as readonly string[]).includes(k)) throw new Error(`a v1 receipt has no field ${JSON.stringify(k.slice(0, 40))}`);
  if (o.v !== 1) throw new Error("this isn't a v1 receipt (v must be 1)");
  for (const k of ["model", "provider"] as const) if (typeof o[k] !== "string" || o[k] === "" || LONE_SURROGATE.test(o[k] as string)) throw new Error(`a receipt's ${k} is text`);
  for (const k of ["promptHash", "outputHash", "paramsHash"] as const) if (typeof o[k] !== "string" || !HASH.test(o[k] as string)) throw new Error(`a receipt's ${k} is "sha256:" and 64 lowercase hex characters`);
  if (!Number.isSafeInteger(o.at) || (o.at as number) < 0) throw new Error("a receipt's at is a whole number of milliseconds since 1970");
  if (o.requestId !== null && (typeof o.requestId !== "string" || LONE_SURROGATE.test(o.requestId))) throw new Error("a receipt's requestId is text or null");
  return o as unknown as InferenceReceipt;
}

/** The receipt for one call. `params` is what was sent besides the model and the prompt, fractions as decimal text. */
export function makeReceipt(c: { model: string; provider: string; prompt: string; output: string; params: Json; at: number; requestId: string | null }): InferenceReceipt {
  return checkReceipt({ v: 1, model: c.model, provider: c.provider, promptHash: sha256Text(c.prompt), outputHash: sha256Text(c.output), paramsHash: sha256Json(c.params), at: c.at, requestId: c.requestId });
}

/** What the digest hashes: the domain line, then the canonical JSON of the eight v1 fields (never `sig`). */
export function receiptPreimage(r: InferenceReceipt): string {
  const c = checkReceipt(r);
  return RECEIPT_DOMAIN + canonical({ v: 1, model: c.model, provider: c.provider, promptHash: c.promptHash, outputHash: c.outputHash, paramsHash: c.paramsHash, at: c.at, requestId: c.requestId });
}

/** A receipt's digest, `sha256:<hex>`: the one text that stands for the whole receipt. */
export const receiptDigest = (r: InferenceReceipt) => sha256Text(receiptPreimage(r));

export type ReceiptMismatch = "receipt" | "promptHash" | "outputHash" | "paramsHash" | "digest";

export interface ReceiptCheck {
  ok: boolean;
  /** What didn't match, in the order checked. `receipt` means it isn't a v1 receipt at all. */
  mismatched: ReceiptMismatch[];
  /** What was compared: a part that wasn't given wasn't checked. */
  checked: ReceiptMismatch[];
  /** The digest recomputed from the receipt (absent when it isn't a receipt). */
  digest?: string;
  /** Never "verified": no signature is checked yet (planned). */
  signature: "absent" | "unchecked";
}

/**
 * Hashes again what the caller holds and says which of the receipt's fields disagree. `prompt`,
 * `output` and `params` are each compared when given. `digest` is the digest recorded when the
 * receipt was made (in a log, a tool result): it catches a change to any other field (`model`,
 * `provider`, `at`, `requestId`), which nothing else here could notice.
 */
export function verifyReceipt(receipt: unknown, expect: { prompt?: string; output?: string; params?: Json; digest?: string }): ReceiptCheck {
  let r: InferenceReceipt;
  try {
    r = checkReceipt(receipt);
  } catch {
    return { ok: false, mismatched: ["receipt"], checked: ["receipt"], signature: "absent" };
  }
  const digest = receiptDigest(r);
  const checked: ReceiptMismatch[] = ["receipt"];
  const mismatched: ReceiptMismatch[] = [];
  const compare = (what: ReceiptMismatch, given: boolean, hash: () => string, held: string) => {
    if (!given) return;
    checked.push(what);
    let h: string | undefined;
    try {
      h = hash();
    } catch {
      /* what can't be hashed doesn't match */
    }
    if (h !== held) mismatched.push(what);
  };
  compare("promptHash", expect.prompt !== undefined, () => sha256Text(expect.prompt as string), r.promptHash);
  compare("outputHash", expect.output !== undefined, () => sha256Text(expect.output as string), r.outputHash);
  compare("paramsHash", expect.params !== undefined, () => sha256Json(expect.params as Json), r.paramsHash);
  compare("digest", expect.digest !== undefined, () => expect.digest as string, digest);
  return { ok: mismatched.length === 0, mismatched, checked, digest, signature: r.sig === undefined ? "absent" : "unchecked" };
}
