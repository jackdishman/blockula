/**
 * The service's log: one JSON object a line (time, level, action, fields). Nothing secret is
 * passed to it. A Base RPC URL can hold an API key, so URLs are logged by host only (`host`).
 */
export type LogFields = { readonly [key: string]: unknown };

export interface Logger {
  info(action: string, fields?: LogFields): void;
  warn(action: string, fields?: LogFields): void;
  error(action: string, fields?: LogFields): void;
}

/** What an error says, kept short, with anything that looks like a URL's query or path cut off. */
export function errorText(e: unknown): string {
  const text = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return text.replace(/(https?:\/\/[^/\s"']+)[^\s"']*/g, "$1/…").slice(0, 400);
}

/** A URL's host, for a log line or the status page: never its path or query. */
export function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
}

const clean = (v: unknown): unknown => (typeof v === "bigint" ? v.toString() : v === undefined ? null : Array.isArray(v) ? v.map(clean) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) : v);

/** A logger that writes JSON lines with `write` (standard output by default). */
export function jsonLogger(write: (line: string) => void = (line) => void process.stdout.write(line + "\n")): Logger {
  const at = (level: "info" | "warn" | "error") => (action: string, fields: LogFields = {}) => write(JSON.stringify({ time: new Date().toISOString(), level, action, ...(clean(fields) as object) }));
  return { info: at("info"), warn: at("warn"), error: at("error") };
}

/** A logger that keeps nothing (tests). */
export const quietLogger: Logger = { info() {}, warn() {}, error() {} };
