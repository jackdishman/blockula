/**
 * The donation service's origin (services/donations, docs/DONATIONS.md): the build's
 * NEXT_PUBLIC_DONATIONS_API, or in the wallet a node serves, what that node's `/api/status` says
 * (`donations`: its `--donations` setting). No imports, so next.config.ts and
 * lib/donations.test.mjs load it as it is.
 */

/**
 * The service's origin from the variable's value: `https://host[:port]` and nothing else. Unset
 * gives `undefined` (the pages then say donations aren't set up). Anything else throws, which
 * fails the build: the origin goes into the CSP's `connect-src`.
 */
export function donationsApi(v: string | undefined): string | undefined {
  const s = v?.trim().replace(/\/+$/, "");
  if (!s) return undefined;
  const bad = (why: string) => new Error(`NEXT_PUBLIC_DONATIONS_API is ${JSON.stringify(s)}; ${why}.`);
  if (!/^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(s)) throw bad("it must be an https origin, like https://donations.blockula.app (no path, no http)");
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw bad("it isn't a web address");
  }
  if (u.username || u.password || !u.hostname.includes(".") || u.hostname.startsWith(".") || u.hostname.endsWith(".")) throw bad("it must be an https origin with a full host name");
  return u.origin;
}

/** A node of the page's own machine: `localhost` or `127.0.0.1`. */
const LOCAL = /^(localhost|127\.0\.0\.1)$/;

/**
 * The service's origin as the served wallet's own node names it (`/api/status` `donations`), or
 * `undefined` for a wallet without donations: a missing or null value, and anything that isn't
 * `https://host[:port]` with nothing after it. The node checked its setting when it started
 * (node/src/wallet.rs `Donations::parse`) and its CSP lets the page reach that origin only; this
 * is the page's own check of a value it is about to fetch from and link to. A wallet opened on
 * `localhost` (a dev chain) may be given an `http://localhost[:port]` service too. Never throws.
 */
export function servedDonationsApi(value: unknown, pageHost: string): string | undefined {
  if (typeof value !== "string" || value.length > 300 || value !== value.trim()) return undefined;
  const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:[1-9]\d{0,4})?$/.exec(value);
  if (local) return LOCAL.test(pageHost) ? value : undefined;
  const m = /^https:\/\/([a-z0-9.-]+)(:[1-9]\d{0,4})?$/.exec(value);
  // Each label of the host as the node holds it: not empty, no hyphen at either end.
  if (!m || m[1].split(".").some((l) => !l || l.startsWith("-") || l.endsWith("-"))) return undefined;
  try {
    return donationsApi(value) === value ? value : undefined;
  } catch {
    return undefined;
  }
}
