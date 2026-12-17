/**
 * Model drafting hook with v1 inference receipts (docs/AUTONOMY.md "Posting pipeline",
 * docs/INFERENCE-RECEIPTS.md).
 *
 * The model sees ONLY the structured `FactPack` (counts, versions, doc paths), never replies,
 * mentions, DMs, issue bodies, Hunt titles, memos or labels. Every model call builds a v1
 * inference receipt and logs the receipt + digest into the hash-chained `AuditLog` before its
 * output is parsed, linted, or fact-checked. A draft that fails any check is discarded, never
 * repaired.
 */
import type { AuditData, AuditLog } from "./audit.js";
import type { Claim, Draft } from "./drafts.js";
import type { FactChecker, FactCheckResult } from "./factcheck.js";
import { DOC_PATHS, READ_ENDPOINTS, type FactPack, type ReadEndpoint } from "./facts.js";
import { isRecord } from "./files.js";
import { lint, type LintOptions, type Violation } from "./linter.js";
import { makeReceipt, receiptDigest, type InferenceReceipt, type Json } from "./receipt.js";

export interface ModelCallResult {
  model: string;
  provider: string;
  output: string;
  params: Json;
  requestId: string | null;
}

export type ModelCaller = (prompt: string) => Promise<ModelCallResult>;

export interface ModelDraftOutcome {
  accepted: boolean;
  receipt: InferenceReceipt;
  receiptDigest: string;
  draft: Draft | null;
  parseError: string | null;
  lint: Violation[];
  factCheck: FactCheckResult | null;
}

/**
 * Deterministic prompt built strictly from typed FactPack fields (zero untrusted text).
 * The exact UTF-8 string returned here is what `receipt.promptHash` covers.
 */
export function buildDraftPrompt(pack: FactPack, topic: string): string {
  const safePack = {
    topic,
    latestVersion: pack.repo.latestVersion,
    docs: pack.repo.docs,
    chain:
      pack.chain === null
        ? null
        : {
            chainId: pack.chain.chainId,
            height: pack.chain.height,
            facts: pack.chain.facts,
          },
  };
  return [
    "Write one Blockula status post as JSON: {\"id\":string,\"text\":string,\"claims\":[...]}.",
    "Use ONLY the facts below. Every number, version, and doc path in text must appear in claims.",
    "Never mention coin value, investors, or marketing adjectives. FANG has no value.",
    "",
    JSON.stringify(safePack, null, 2),
  ].join("\n");
}

function parseClaim(raw: unknown): Claim {
  if (!isRecord(raw) || typeof raw.id !== "string" || raw.id === "" || typeof raw.span !== "string" || raw.span === "") {
    throw new Error("claim must have non-empty id and span");
  }
  if (typeof raw.value !== "string" && (typeof raw.value !== "number" || !Number.isSafeInteger(raw.value))) {
    throw new Error("claim value must be text or a whole number");
  }
  if (!isRecord(raw.source)) throw new Error("claim needs a source object");
  if (raw.source.kind === "chain") {
    if (typeof raw.source.endpoint !== "string" || !(READ_ENDPOINTS as readonly string[]).includes(raw.source.endpoint)) {
      throw new Error("chain claim endpoint is not allowlisted");
    }
    if (typeof raw.source.path !== "string" || raw.source.path === "") throw new Error("chain claim needs path");
    return {
      id: raw.id,
      span: raw.span,
      value: raw.value,
      source: { kind: "chain", endpoint: raw.source.endpoint as ReadEndpoint, path: raw.source.path },
    };
  }
  if (raw.source.kind === "repo") {
    if (typeof raw.source.file !== "string" || !(DOC_PATHS as readonly string[]).includes(raw.source.file)) {
      throw new Error("repo claim file is not on DOC_PATHS");
    }
    if (raw.source.what !== "latest_version" && raw.source.what !== "path_exists") {
      throw new Error("repo claim what must be latest_version or path_exists");
    }
    return {
      id: raw.id,
      span: raw.span,
      value: raw.value,
      source: { kind: "repo", file: raw.source.file, what: raw.source.what },
    };
  }
  throw new Error("claim source kind must be chain or repo");
}

/** Strictly parses a model's JSON draft. Refuses anything outside the fixed schema. */
export function parseModelDraft(output: string): Draft {
  let raw: unknown;
  try {
    raw = JSON.parse(output);
  } catch {
    throw new Error("model output is not valid JSON");
  }
  if (!isRecord(raw) || typeof raw.id !== "string" || !/^[a-z0-9-]{1,40}$/.test(raw.id)) {
    throw new Error("draft id must be 1 to 40 lowercase letters, digits or dashes");
  }
  if (typeof raw.text !== "string" || raw.text.trim() === "") throw new Error("draft text must be non-empty");
  if (!Array.isArray(raw.claims) || raw.claims.length === 0) throw new Error("draft must include at least one claim");
  return {
    id: raw.id,
    template: "model",
    text: raw.text,
    claims: raw.claims.map(parseClaim),
  };
}

/**
 * Calls the model with a fact-pack-only prompt, logs its v1 inference receipt into the
 * hash-chained audit log, then parses, lints, and two-node fact-checks the draft.
 * Any failure discards the draft (never repaired).
 */
export async function draftWithReceipt(opts: {
  pack: FactPack;
  topic: string;
  callModel: ModelCaller;
  auditLog: AuditLog;
  checker: FactChecker;
  lintOptions?: LintOptions;
  now?: () => number;
}): Promise<ModelDraftOutcome> {
  const prompt = buildDraftPrompt(opts.pack, opts.topic);
  const res = await opts.callModel(prompt);
  const at = (opts.now ?? Date.now)();
  const receipt = makeReceipt({
    model: res.model,
    provider: res.provider,
    prompt,
    output: res.output,
    params: res.params,
    at,
    requestId: res.requestId,
  });
  const digest = receiptDigest(receipt);

  // Always log the inference receipt into the hash chain before acting on output.
  opts.auditLog.append("inference_receipt", {
    topic: opts.topic,
    digest,
    receipt: {
      v: receipt.v,
      model: receipt.model,
      provider: receipt.provider,
      promptHash: receipt.promptHash,
      outputHash: receipt.outputHash,
      paramsHash: receipt.paramsHash,
      at: receipt.at,
      requestId: receipt.requestId,
    },
  } as AuditData);

  let draft: Draft;
  try {
    draft = parseModelDraft(res.output);
  } catch (e) {
    return { accepted: false, receipt, receiptDigest: digest, draft: null, parseError: (e as Error).message, lint: [], factCheck: null };
  }

  const violations = lint(draft, opts.lintOptions);
  const factCheck = await opts.checker.check(draft);
  const accepted = violations.length === 0 && factCheck.ok;
  return { accepted, receipt, receiptDigest: digest, draft, parseError: null, lint: violations, factCheck };
}
