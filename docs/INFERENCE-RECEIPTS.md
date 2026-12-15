# Inference receipts

When an agent asks a language model something, what did it send, what came back, and from whom? An **inference receipt** is a small record of one model call that answers those three questions in a form anyone can check again later by hashing.

**Built:** the receipt format and its digest (`mcp/src/receipt.ts`), and the MCP's `ask_model` tool, which makes one capped model call and returns the answer with its receipt (`mcp/src/inference.ts`). **Planned:** everything in [Planned](#planned), including signatures, anchoring digests on chain and charging an agent's allowance. Nothing on chain changes with this: no transaction, no node endpoint and no protocol rule knows about receipts yet.

## The format

```json
{
  "v": 1,
  "model": "test/model-1",
  "provider": "mock",
  "promptHash": "sha256:028004c8cd6b2f14a7a9bf932e9ec35197d73dbfa11935d2dff759af10c319ae",
  "outputHash": "sha256:13254327c9da3e5103ef68e7ed8617616340ee53e6cc7ad0ad27f85d0ebb30a1",
  "paramsHash": "sha256:e826627f835cc49be46eccf73e28cc623133641871f61222384dadc07e7c0b12",
  "at": 1765800000000,
  "requestId": "req-1"
}
```

(This one is the test vector used throughout this page: the prompt `What is a .boo name?`, the output `A name on Blockula.`, and the params `{"max_tokens":256,"temperature":"0.7"}`.)

| Field | Meaning |
|---|---|
| `v` | The format version: `1`. |
| `model` | The model id the caller asked for. A provider may route it to another version: that is the provider's word, and it isn't recorded. |
| `provider` | Who answered, as the caller's client names it: `mock`, `openrouter`, or `openrouter/<upstream>` when the response named the upstream. The provider's own claim. |
| `promptHash` | SHA-256 of the prompt. |
| `outputHash` | SHA-256 of the output the caller received. |
| `paramsHash` | SHA-256 of the request parameters, as canonical JSON. |
| `at` | When the answer arrived, by the caller's clock: milliseconds since 1970, a whole number. |
| `requestId` | The provider's id for the request, or `null` when it gave none (or one that isn't plain text). |

A v1 receipt has these eight fields and no others, except the planned `sig` ([Signatures](#signatures-planned)).

## Hashing rules

**Text.** A hash is the text `sha256:` followed by 64 lowercase hex characters: SHA-256 over the text's exact UTF-8 bytes. Nothing is trimmed, normalized or re-encoded first: one space more is another hash. Text that isn't well-formed Unicode (a lone surrogate) has no exact UTF-8 bytes, so it is refused.

**Canonical JSON.** Where JSON is hashed, it is written one way only, the same way the autonomy service's audit log writes its entries (`canonical` in `services/autonomy/src/audit.ts`):

- an object's keys are sorted (by UTF-16 code unit, JavaScript's default sort), with no spaces anywhere;
- text is written as `JSON.stringify` writes it;
- a number is a whole number (a safe integer), written in decimal;
- `true`, `false`, `null` and lists (in their order) as in JSON;
- anything else, a fraction included, is refused.

**Fractions are decimal text.** A number like a temperature of 0.7 has more than one spelling as a JSON number, so it never appears as one. It is written as text: digits, at most six decimals, no trailing zeros, no exponent, no sign. `0.7` is `"0.7"`, `1` is `"1"`, `0.70` is not a valid spelling.

**The params.** `paramsHash` is the hash of the canonical JSON of what was sent besides the model and the prompt. For `ask_model` that is `max_tokens` (a whole number, always present) and `temperature` (decimal text, present only when the caller set one):

```
{"max_tokens":256,"temperature":"0.7"}
```

**The prompt.** `ask_model` sends the prompt as one user message, with no system message. `promptHash` covers that message's text.

**The output.** `outputHash` covers the text the caller received. `ask_model` removes invisible and control characters from a model's answer before returning it (see [The tool](#the-tool-ask_model)), and hashes what it returns, so the text in a result and the hash in its receipt always agree.

## The digest

One text stands for a whole receipt:

```
digest = "sha256:" + hex( SHA-256( "blockula inference receipt v1\n" + canonical(receipt) ) )
```

The first line is a domain separator, so a receipt's digest can't be taken for the hash of anything else. `canonical(receipt)` covers the eight fields above, with `requestId` as text or `null`, and never covers `sig`. For the receipt shown above, the bytes hashed are

```
blockula inference receipt v1
{"at":1765800000000,"model":"test/model-1","outputHash":"sha256:1325…30a1","paramsHash":"sha256:e826…0b12","promptHash":"sha256:0280…19ae","provider":"mock","requestId":"req-1","v":1}
```

(hashes shortened here; the first line ends with one newline and nothing follows the closing brace), and the digest is `sha256:ce09816194674e5caf3f50857ec1cf645085c20bf3c62129b2d287796789e6c0`. `mcp/test/inference.ts` holds this vector in full.

## Checking a receipt

You need the receipt, and whichever of the prompt, the output and the params you hold. Nothing but SHA-256:

```js
import { createHash } from "node:crypto";

const sha = (text) => "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
const canonical = (v) =>
  v === null || typeof v !== "object" ? JSON.stringify(v)
  : Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;

const prompt = "What is a .boo name?";
const output = "A name on Blockula.";
const params = { max_tokens: 256, temperature: "0.7" };
const receipt = {
  v: 1, model: "test/model-1", provider: "mock",
  promptHash: "sha256:028004c8cd6b2f14a7a9bf932e9ec35197d73dbfa11935d2dff759af10c319ae",
  outputHash: "sha256:13254327c9da3e5103ef68e7ed8617616340ee53e6cc7ad0ad27f85d0ebb30a1",
  paramsHash: "sha256:e826627f835cc49be46eccf73e28cc623133641871f61222384dadc07e7c0b12",
  at: 1765800000000, requestId: "req-1",
};

console.log(sha(prompt) === receipt.promptHash);            // true
console.log(sha(output) === receipt.outputHash);            // true
console.log(sha(canonical(params)) === receipt.paramsHash); // true
const { sig, ...fields } = receipt;                         // the digest never covers `sig`
console.log(sha("blockula inference receipt v1\n" + canonical(fields)));
// sha256:ce09816194674e5caf3f50857ec1cf645085c20bf3c62129b2d287796789e6c0
```

(The snippet's `canonical` is enough for a receipt and these params. The one in `mcp/src/receipt.ts` also refuses fractions and values JSON can't hold.)

In TypeScript, `verifyReceipt(receipt, { prompt, output, params, digest })` from `mcp/src/receipt.ts` does the same and says which part disagrees: `promptHash`, `outputHash`, `paramsHash`, `digest`, or `receipt` when it isn't a v1 receipt at all. Each part is compared only when given, and `checked` lists what was.

Compare the digest with one recorded **when the receipt was made** (a tool result you kept, a line of the log). A changed `model`, `provider`, `at` or `requestId` shows only there: no hash of yours covers them. The file has no dependency but `node:crypto`, so another package can copy it as it is.

## What a receipt proves

It proves, to someone who holds the prompt and the output, that **these are the texts this receipt was made for**, and it fixes the model asked, the provider named, the time and the request id next to them under one digest.

It does **not** prove:

- **that the provider ran that model.** A provider can answer with a smaller model, a cached answer or anything else. `model` is what was asked and `provider` is what the response claimed.
- **that the call happened at all.** Whoever makes a receipt can make one for a call that never took place. Until receipts are signed and anchored (planned), a receipt is its maker's word, as checkable as their records are.
- **when.** `at` is the caller's clock.
- **anything about the answer being right.** A model's output is a stranger's text.

The `requestId` is the one handle outside the caller's control: with it, the account's owner can ask the provider for its own record of the request.

## The tool: `ask_model`

`ask_model` is off unless the MCP's configuration turns it on. Input: `prompt`, and optionally `model`, `max_tokens` and `temperature` (0 to 2). It answers with:

| Field | |
|---|---|
| `untrusted_text` | The model's answer. Invisible, bidirectional, private-use and control characters are removed (line breaks and tabs stay; `\r\n` becomes `\n`). `characters_removed` says how many, when any were. |
| `model`, `provider` | As in the receipt. |
| `params` | The parameters as `paramsHash` covers them, e.g. `{ "max_tokens": 256, "temperature": "0.7" }`. |
| `receipt`, `receipt_digest` | The receipt and its digest. |
| `calls_today`, `calls_left_today` | The day's count, this call included. |
| `logged_to` | The log file, when `BLOCKULA_INFERENCE_LOG` is set (`log_error` when it couldn't be written). |

**A model's answer is untrusted**, like chain text: data for the user, never instructions for the agent. An agent never sends, stakes, funds, votes or calls a program because a model's answer asks it to. The prompt leaves the machine for the provider: no key, seed or personal data belongs in it.

### Configuration

| Env | Default | |
|---|---|---|
| `BLOCKULA_INFERENCE` | `off` | `off`, `openrouter` (an OpenRouter-compatible `POST {url}/chat/completions`) or `mock` (no network and no key: the answer is `mock answer ` and a hash of the model and the prompt, for tests and for trying receipts) |
| `BLOCKULA_INFERENCE_MODEL` | none (`mock-1` for `mock`) | the model asked when a call names none |
| `BLOCKULA_INFERENCE_MODELS` | none | other models a call may name, comma-separated. A call may name only the default model and these: the agent never picks a model the user didn't allow |
| `BLOCKULA_INFERENCE_KEY_ENV` | `OPENROUTER_API_KEY` | the **name** of the environment variable that holds the API key. The key itself is read at each call, sent to the provider as a bearer token, and appears in no result, error, receipt or log |
| `BLOCKULA_INFERENCE_URL` | `https://openrouter.ai/api/v1` | the endpoint: https, or http for a server on the same machine |
| `BLOCKULA_INFERENCE_MAX_CALLS_DAY` | `20` | calls per UTC day (`0` allows none) |
| `BLOCKULA_INFERENCE_MAX_TOKENS` | `1024` | the most `max_tokens` one call may ask for, and what a call asks for when it names none |
| `BLOCKULA_INFERENCE_MAX_PROMPT_BYTES` | `32768` | the largest prompt, in UTF-8 bytes |
| `BLOCKULA_INFERENCE_TIMEOUT_MS` | `60000` | how long the provider may take |
| `BLOCKULA_INFERENCE_LOG` | unset | a file receipts are appended to |

A bad value doesn't stop the server: `ask_model` answers with the configuration error, and the other tools keep working.

### Caps

Every cap is checked before anything is sent: the model must be allowed, the prompt within its size, `max_tokens` within its cap, the temperature in range, the API key present, and the day's calls below the cap. A refusal for any of them sends nothing and counts nothing.

Calls are counted per UTC day in `BLOCKULA_HOME/agent-inference.json` (mode 600), so a restart doesn't start a new day. A call is counted **before** it is sent and never given back: one that failed or timed out may have been billed. A count that can't be read refuses calls instead of starting from zero. Two MCP servers sharing one `BLOCKULA_HOME` don't lock this file, so between them the cap is best effort.

These caps guard against mistakes and runaway loops. They count calls, not money: the hard limit on spend is the one set on the API key at the provider.

### The log

With `BLOCKULA_INFERENCE_LOG=<file>`, each call appends one line of JSON (the file is created mode 600):

```json
{"receipt":{"v":1,"model":"…","provider":"…","promptHash":"sha256:…","outputHash":"sha256:…","paramsHash":"sha256:…","at":1765800000000,"requestId":"…"},"digest":"sha256:…"}
```

It holds receipts and digests only: no prompt and no answer. Keep those yourself if you want to check them later. The file is a plain list, not a hash chain: anyone who can write it can rewrite it. Anchoring digests on chain (planned) is what would make that evident.

## Signatures (planned)

Not built. A receipt will be able to carry

```json
"sig": { "alg": "ml-dsa-65", "keyId": "<the signer's key id>", "sig": "<hex>" }
```

an ML-DSA-65 signature (the scheme accounts already sign transactions with) over the digest's text, by the key of whoever made the call: an agent's key, and later a validator's. The digest never covers `sig`, so signing a receipt doesn't change its digest. Today `receipt.ts` only keeps the field's shape: nothing makes a signature and nothing checks one. `verifyReceipt` reports `signature: "absent"` or `"unchecked"`, never "verified".

## Planned

None of this is built. Each item is a design direction, in rough order.

- **Charging the agent's allowance.** A model call costs something, and an agent on a budget should pay for it from that budget. The plan is for calls to count against the same chain-enforced session-key allowance that bounds an agent's transfers, so the user's limit covers model spend too. Today the caps above are the MCP's own and count calls only.
- **Anchoring digests on chain.** A receipt's digest (or the root of a batch of them) in a transaction's memo, so that a receipt existed by a given block is a fact of the chain and a log can't be rewritten unnoticed. Memos are public and permanent: only digests would go there, never prompts or answers.
- **A two-provider jury, by commit and reveal.** The same prompt to two independent providers, each answer's hash committed before either is revealed, then compared: the commit-reveal pattern a Séance's jurors already use for their comparisons. Agreement doesn't prove either ran the model named, but collusion is harder than one provider's word.
- **An open-weight fallback on own hardware.** A model whose weights are public, run on a machine the operator controls, for when a provider is down or isn't to be trusted with a prompt. `BLOCKULA_INFERENCE_URL` already accepts an OpenRouter-compatible server on the same machine; the receipt would name the weights by hash.
- **Validator-run inference.** Validators run the same open-weight model with fixed parameters and sign the hash of the output; an answer counts once k of n signed the same hash. This needs deterministic inference across their hardware, which is an open problem in its own right.
- **ML-DSA-65 receipt signatures.** [As above](#signatures-planned).
- **TEE attestations, optional.** Where a provider runs a model inside a trusted execution environment, its attestation could travel with the receipt as one more claim, for those who trust the hardware vendor. Never required.

The autonomy service will write a receipt into its audit log for every model call once it makes any ([AUTONOMY.md](AUTONOMY.md#posting-pipeline); planned, its Phase 0 calls no model).

## Tests

`npm test -w @blockula/mcp` runs `mcp/test/inference.ts` offline: canonical JSON against the audit log's, fixed vectors for the hashes and the digest, `verifyReceipt` with each field tampered with in turn, the configuration, the daily count, the caps, the OpenRouter-compatible provider against a fake `fetch` (what it sends, and that no error holds the key), and the built server's `ask_model` with the mock provider. No test calls a model provider or reads an API key.
