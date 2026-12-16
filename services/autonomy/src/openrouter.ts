/**
 * OpenRouter-compatible ModelCaller for @blockula/autonomy (docs/AUTONOMY.md,
 * docs/INFERENCE-RECEIPTS.md).
 *
 * - Accepts only HTTPS URLs (or HTTP strictly for localhost / loopback).
 * - Refuses any model not on `allowedModels`.
 * - Enforces the budget engine's OpenRouter daily budget A(t)/30 (returns immediately when 0).
 * - Reads the API key via callback per call and never includes it in errors, logs, or receipts.
 * - Cleans invisible, bidirectional, private-use, and control characters from the output so
 *   receipt hashes match the exact text returned.
 */
import type { ModelCallResult, ModelCaller } from "./drafter.js";
import { decimalText, type Json } from "./receipt.js";

export const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api/v1";
export const MAX_PROMPT_BYTES = 32_768;

/** Strips control, bidi, invisible format, and private-use characters (keeps \n and \t). */
export function cleanModelText(text: string): { text: string; removed: number } {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let removed = 0;
  const cleaned = normalized.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uE000-\uF8FF]/g, () => {
    removed++;
    return "";
  });
  return { text: cleaned, removed };
}

/** Validates an inference endpoint URL: HTTPS anywhere, or HTTP strictly on loopback. */
export function checkInferenceUrl(rawUrl: string): string {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error("inference endpoint URL is invalid");
  }
  const host = u.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new Error("inference endpoint must use https (or http on localhost only)");
  }
  if (u.username || u.password) throw new Error("inference endpoint URL must not carry credentials");
  return rawUrl.replace(/\/+$/, "");
}

export interface OpenRouterOptions {
  model: string;
  allowedModels: readonly string[];
  getApiKey: () => string;
  /** Daily OpenRouter budget in micro-USD from the budget engine (`budget.openrouter.dailyMicro`). */
  getDailyBudgetMicro: () => bigint;
  /** Conservative estimated micro-USD per call, tracked against the daily budget. */
  estimatedCallMicro: bigint;
  url?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * Builds a capped OpenRouter-compatible `ModelCaller`. Tracks daily estimated spend in memory
 * (per UTC day) and fails closed whenever the budget engine allocates 0 (RED / ZERO modes).
 */
export function createOpenRouterCaller(opts: OpenRouterOptions): ModelCaller {
  const baseUrl = checkInferenceUrl(opts.url ?? DEFAULT_OPENROUTER_URL);
  if (!opts.allowedModels.includes(opts.model)) {
    throw new Error(`model ${JSON.stringify(opts.model)} is not on the allowlist`);
  }
  const maxTokens = opts.maxTokens ?? 1024;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 8192) {
    throw new Error("maxTokens must be between 1 and 8192");
  }
  if (opts.temperature !== undefined && (!Number.isFinite(opts.temperature) || opts.temperature < 0 || opts.temperature > 2)) {
    throw new Error("temperature must be between 0 and 2");
  }
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 60_000;

  let spendDay = "";
  let spentTodayMicro = 0n;

  return async (prompt: string): Promise<ModelCallResult> => {
    const promptBytes = Buffer.byteLength(prompt, "utf8");
    if (promptBytes > MAX_PROMPT_BYTES) {
      throw new Error(`prompt size (${promptBytes} bytes) exceeds limit (${MAX_PROMPT_BYTES})`);
    }
    const day = new Date().toISOString().slice(0, 10);
    if (day !== spendDay) {
      spendDay = day;
      spentTodayMicro = 0n;
    }
    const dailyCap = opts.getDailyBudgetMicro();
    if (dailyCap <= 0n) {
      throw new Error("OpenRouter budget is 0 in current runway mode: call refused");
    }
    if (spentTodayMicro + opts.estimatedCallMicro > dailyCap) {
      throw new Error("OpenRouter daily budget cap reached: call refused");
    }
    const apiKey = opts.getApiKey();
    if (!apiKey) throw new Error("OpenRouter API key is missing");

    // Count before sending: a timed-out or failed call may still be billed.
    spentTodayMicro += opts.estimatedCallMicro;

    const params: { [key: string]: Json } = { max_tokens: maxTokens };
    const body: Record<string, unknown> = {
      model: opts.model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: maxTokens,
    };
    if (opts.temperature !== undefined) {
      params.temperature = decimalText(opts.temperature);
      body.temperature = opts.temperature;
    }

    let res: Response;
    try {
      res = await doFetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new Error(`OpenRouter request failed (${(e as Error).name})`);
    }
    if (!res.ok) throw new Error(`OpenRouter answered HTTP ${res.status}`);

    let json: { id?: unknown; provider?: unknown; choices?: { message?: { content?: unknown } }[] };
    try {
      json = (await res.json()) as typeof json;
    } catch {
      throw new Error("OpenRouter returned non-JSON response");
    }

    const rawText = json.choices?.[0]?.message?.content;
    if (typeof rawText !== "string") throw new Error("OpenRouter response held no message text");
    const cleaned = cleanModelText(rawText).text;
    const upstream = typeof json.provider === "string" && /^[a-zA-Z0-9._-]{1,40}$/.test(json.provider) ? `openrouter/${json.provider}` : "openrouter";
    const requestId = typeof json.id === "string" && json.id.length > 0 && json.id.length <= 128 ? json.id : null;

    return {
      model: opts.model,
      provider: upstream,
      output: cleaned,
      params,
      requestId,
    };
  };
}
