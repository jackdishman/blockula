// Security headers for every response (WAL-3). The wallet derives keys in page JS, so whoever
// can run script on this origin can take them: the CSP admits only this origin's nonce'd scripts
// and lets the page talk only to the nodes it knows.
import { DEMO_NODE, DONATIONS_API, NETWORKS, SITE, SITE_CHAINS } from "./config";
import { policyDirectives, siteOrigins } from "./csp-policy";

export { FRAME_HEADER, STATIC_HEADERS } from "./csp-policy";

/**
 * Origins the page may fetch from: every configured node, a local one on 127.0.0.1 too, and the
 * donation service when one is configured (NEXT_PUBLIC_DONATIONS_API). The
 * project site (SITE) reads its demo chain's node and the listed chains' nodes (known when it's
 * built: chains/*.json), and nothing else.
 */
export function nodeOrigins(): string[] {
  if (SITE) return siteOrigins(DEMO_NODE, SITE_CHAINS);
  const out = new Set<string>(["http://localhost:7070", "http://127.0.0.1:7070"]);
  for (const n of Object.values(NETWORKS)) if (n) for (const u of [n.rpc, ...(n.witnesses ?? [])]) out.add(new URL(u).origin);
  // The donation service (app/donate, app/donations), when this build names one.
  if (DONATIONS_API) out.add(DONATIONS_API);
  return [...out];
}

/** A custom node's origin from the `blockula_rpc` cookie, if it's a plain http(s) origin. */
export function customOrigin(cookie: string | undefined): string | null {
  if (!cookie) return null;
  try {
    const u = new URL(decodeURIComponent(cookie));
    // Only scheme://host[:port], and nothing that could smuggle another CSP token in.
    if (!/^https?:$/.test(u.protocol) || u.origin !== decodeURIComponent(cookie) || !/^https?:\/\/[a-z0-9.\-[\]:]+$/i.test(u.origin)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * The one route that may be framed: the blackjack table's spectator view (app/blackjack/embed), a
 * read-only page with no wallet, shown as a player card on X. Only X's own pages (and this
 * origin) may frame it; every other route is never framed.
 */
export const EMBED_PATH = "/blackjack/embed";
export const EMBED_ANCESTORS = ["'self'", "https://x.com", "https://twitter.com"];
export const isEmbedPath = (pathname: string) => pathname === EMBED_PATH || pathname === `${EMBED_PATH}/`;
/** Every path but the embed's, as a next.config.ts `headers()` source. */
export const EMBED_SOURCE_EXCEPT = "/((?!blackjack/embed/?$).*)";

/** The Content-Security-Policy for one response. `dev` relaxes what `next dev` needs (eval, HMR styles); `embed` is for `EMBED_PATH` only. */
export function contentSecurityPolicy(nonce: string, opts: { custom?: string | null; dev?: boolean; embed?: boolean } = {}) {
  return policyDirectives({
    script: [`'nonce-${nonce}'`, "'strict-dynamic'", "'wasm-unsafe-eval'", ...(opts.dev ? ["'unsafe-eval'"] : [])],
    style: [opts.dev ? "'unsafe-inline'" : `'nonce-${nonce}'`],
    connect: [...nodeOrigins(), ...(opts.custom ? [opts.custom] : [])],
    frameAncestors: opts.embed ? EMBED_ANCESTORS : ["'none'"],
  }).join("; ");
}
