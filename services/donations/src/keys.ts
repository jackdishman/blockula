/**
 * The service's private files: its session key, and (when the Base endpoints carry API keys)
 * the list of their URLs. Both are read only from files that nobody but their owner can open,
 * and neither's contents ever appear in an error message or a log line.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/** Throws unless `path` is a regular file only its owner can read or write (mode 0600 or tighter). */
export function checkPrivate(path: string, what: string): void {
  let st;
  try {
    st = statSync(path);
  } catch {
    throw new Error(`${what} (${path}) is missing`);
  }
  if (!st.isFile()) throw new Error(`${what} (${path}) isn't a file`);
  if ((st.mode & 0o077) !== 0) throw new Error(`${what} (${path}) can be read by other users (mode ${(st.mode & 0o777).toString(8)}): run \`chmod 600 ${path}\`, and treat what it holds as seen by others`);
}

/** Writes a new private file (mode 0600), durably. Never overwrites: throws if `path` exists. */
export function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const HEX32 = /^[0-9a-f]{64}$/;

/** The session key's seed (hex) from its key file: `{"v":1,"seed":"…"}`, as `blockula-donations key` writes. */
export function readSeed(path: string): string {
  checkPrivate(path, "the session key file");
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // Said below, without the file's text.
  }
  const seed = v !== null && typeof v === "object" ? (v as { seed?: unknown }).seed : undefined;
  if (typeof seed !== "string" || !HEX32.test(seed)) throw new Error(`the session key file (${path}) isn't the JSON \`blockula-donations key\` writes`);
  return seed;
}

/** Makes the key file with a new random seed, unless it's there. Returns whether it made it. */
export function createKey(path: string): boolean {
  if (existsSync(path)) return false;
  writePrivate(path, JSON.stringify({ v: 1, seed: randomBytes(32).toString("hex") }) + "\n");
  return true;
}

/** Base endpoint URLs from a private file: a JSON list, or one URL a line. */
export function readRpcFile(path: string): string[] {
  checkPrivate(path, "the Base endpoints file");
  const text = readFileSync(path, "utf8").trim();
  let urls: unknown;
  try {
    urls = text.startsWith("[") ? JSON.parse(text) : text.split("\n");
  } catch {
    urls = undefined;
  }
  if (!Array.isArray(urls) || !urls.every((u) => typeof u === "string")) throw new Error(`the Base endpoints file (${path}) must hold a JSON list of URLs, or one URL a line`);
  return (urls as string[]).map((u) => u.trim()).filter((u) => u !== "");
}
