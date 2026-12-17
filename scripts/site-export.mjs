#!/usr/bin/env node
// The second step of `npm run build:site -w @blockula/web`: makes Next's static export of the
// project site (web/out-site, built with NEXT_PUBLIC_SITE=project BLOCKULA_SITE_EXPORT=1) ready for
// a host that only serves files, with no proxy.ts in front of it and maybe no headers of its own.
//
//   node scripts/site-export.mjs [dir]     (default: web/out-site)
//
// - Each page gets `<meta http-equiv="Content-Security-Policy">`: web/lib/csp-policy.ts's
//   directives (the ones proxy.ts sends), with the page's inline scripts allowed by sha256 hash
//   instead of a nonce, as node/src/wallet.rs does for the wallet a node serves. `connect-src` is
//   the demo node (NEXT_PUBLIC_DEMO_NODE, as the build read it) and the listed chains' nodes.
//   A browser ignores `frame-ancestors` (and `sandbox`, `report-uri`) in a meta tag, and no meta
//   tag sets HSTS, nosniff, Referrer-Policy, Permissions-Policy or the cross-origin policies:
//   those need a host that sends headers.
// - For such hosts it writes `_headers` (Netlify, Cloudflare Pages) into the export and
//   `out-site.Caddyfile` beside it: the full policy, `frame-ancestors` included, and
//   STATIC_HEADERS. They are generated here, never written by hand.
// - `404.html` sends every other path to `/` (proxy.ts redirects them; a file host can't).
// - What isn't the site's is dropped: Next's own not-found page and the wallet's public files.
//
// It runs again on its own output without changing it. web/lib/site-export.test.mjs tests it.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// web/ has no "type" in its package.json, so Node says it reparses the .ts files as modules: it's meant to.
const quiet = (w) => w.name === "Warning" && /MODULE_TYPELESS_PACKAGE_JSON/.test(`${w.code} ${w.message}`);
const warn = process.listeners("warning");
process.removeAllListeners("warning").on("warning", (w) => quiet(w) || warn.forEach((f) => f(w)));
const { FRAME_HEADER, HEADER_ONLY_DIRECTIVES, STATIC_HEADERS, policyDirectives, siteOrigins } = await import("../web/lib/csp-policy.ts");
const { checkChains } = await import("../web/lib/chains.ts");
const { demoNode } = await import("../web/lib/site.ts");

/** The site's pages (web/proxy.ts SITE_PATHS), as the export's files. */
export const SITE_PAGES = ["index.html", "terms/index.html", "privacy/index.html", "x/index.html", "chains/index.html"];
/** What the export holds that isn't the site's: Next's not-found page (ours is 404.html) and the wallet's public files. */
export const NOT_THE_SITES = ["_not-found", "404", "blackjack"];

/**
 * The text of every inline `<tag>` (a script without `src`), as a CSP hashes it: the bytes between
 * the start tag's `>` and its end tag. The same reading as node/src/wallet.rs `inline_scripts`.
 */
export function inlineBlocks(html, tag = "script") {
  const out = [];
  const close = `</${tag}>`;
  let rest = html;
  for (;;) {
    const i = rest.search(new RegExp(`<${tag}[\\s>]`));
    if (i < 0) break;
    const end = rest.indexOf(">", i);
    if (end < 0) break;
    const startTag = rest.slice(i, end);
    const body = rest.slice(end + 1);
    const c = body.indexOf(close);
    if (c < 0) break;
    if (!/\ssrc=/.test(startTag)) out.push(body.slice(0, c));
    rest = body.slice(c + close.length);
  }
  return out;
}

/** `'sha256-…'` for each text, in order, once each. */
export function hashSources(texts) {
  return [...new Set(texts.map((t) => `'sha256-${createHash("sha256").update(t, "utf8").digest("base64")}'`))];
}

/** A page's own hash sources: its inline scripts, and its inline `<style>`s if it has any. */
export function pageHashes(html) {
  return { script: hashSources(inlineBlocks(html, "script")), style: hashSources(inlineBlocks(html, "style")) };
}

/**
 * The policy for pages whose inline scripts hash to `script`: lib/csp-policy.ts's directives with
 * hashes where proxy.ts has a nonce. No 'strict-dynamic' (it would turn 'self' off, and the
 * page's script files are this origin's), as in the served wallet's policy.
 */
export function sitePolicy({ script, style = [], connect }) {
  return policyDirectives({ script: [...script, "'wasm-unsafe-eval'"], style, connect, frameAncestors: ["'none'"] });
}

/** The policy as a meta tag can carry it: without the directives browsers ignore there. */
export function metaPolicy(directives) {
  return directives.filter((d) => !HEADER_ONLY_DIRECTIVES.includes(d.split(" ")[0])).join("; ");
}

const META = /<meta http-equiv="Content-Security-Policy" content="[^"]*"\/>/g;
const attr = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * The page with its policy as the first thing in `<head>` after the charset (which must stay in
 * the document's first 1024 bytes): a meta policy governs only what comes after it. Any policy
 * tag this put there before is replaced.
 */
export function withMetaCsp(html, connect) {
  const bare = html.replace(META, "");
  const tag = `<meta http-equiv="Content-Security-Policy" content="${attr(metaPolicy(sitePolicy({ ...pageHashes(bare), connect })))}"/>`;
  const head = /<head[^>]*>(\s*<meta charset="[^"]*"\s*\/?>)?/i.exec(bare);
  if (!head) throw new Error("a page with no <head>");
  // Anything a policy would have to allow that comes before it isn't covered: there must be none.
  if (/<script[\s>]/.test(bare.slice(0, head.index))) throw new Error("a script before <head>");
  const at = head.index + head[0].length;
  return bare.slice(0, at) + tag + bare.slice(at);
}

/** Things no hash can allow, which the page must not have: its policy would block them. */
export function unhashable(html) {
  const out = [];
  if (/<[^>]+\son[a-z]+="/i.test(html)) out.push("an inline event handler");
  if (/<[^>]+\sstyle="/i.test(html)) out.push("a style attribute");
  if (/<[^>]+\s(?:href|src|action)="\s*javascript:/i.test(html)) out.push("a javascript: URL");
  return out;
}

/** The headers a host should send with every response: the whole policy (for every page's scripts) and STATIC_HEADERS. */
export function siteHeaders(pages, connect) {
  const all = { script: [...new Set(pages.flatMap((p) => p.script))], style: [...new Set(pages.flatMap((p) => p.style))] };
  return [{ key: "Content-Security-Policy", value: sitePolicy({ ...all, connect }).join("; ") }, ...STATIC_HEADERS, FRAME_HEADER];
}

const GENERATED = "Generated by scripts/site-export.mjs (npm run build:site -w @blockula/web). Don't edit: build again.";

/** A `_headers` file (Netlify, Cloudflare Pages): the headers on every path. */
export function headersFile(headers) {
  return `# ${GENERATED}\n/*\n${headers.map((h) => `  ${h.key}: ${h.value}`).join("\n")}\n`;
}

/** A Caddyfile snippet: `import` it in the site's block, which serves the export with `file_server`. */
export function caddySnippet(headers) {
  const q = (s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return [
    `# ${GENERATED}`,
    "#",
    "#   blockula.app {",
    "#     root * /srv/blockula-site",
    "#     import out-site.Caddyfile",
    "#   }",
    "header {",
    ...headers.map((h) => `\t${h.key} ${q(h.value)}`),
    "}",
    "# Paths that aren't the site's go home, as proxy.ts sends them.",
    "@missing not file {path} {path}/index.html",
    "redir @missing / 307",
    "file_server",
    "",
  ].join("\n");
}

/**
 * `404.html`: what a file host serves for a path it has no file for. The site's proxy redirects
 * those to `/`; this page does it with a meta refresh and a link, and runs no script at all.
 */
export function notFoundPage() {
  const csp = "default-src 'none'; style-src 'sha256-STYLE'; base-uri 'none'; form-action 'none'";
  const style = "body{font:1.1rem/1.5 Georgia,serif;margin:20vh auto;max-width:30rem;padding:0 1rem;text-align:center;color-scheme:light dark}";
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8"/>',
    `<meta http-equiv="Content-Security-Policy" content="${csp.replace("'sha256-STYLE'", hashSources([style])[0])}"/>`,
    '<meta http-equiv="refresh" content="0; url=/"/>',
    '<meta name="robots" content="noindex"/>',
    '<meta name="viewport" content="width=device-width, initial-scale=1"/>',
    "<title>Blockula</title>",
    `<style>${style}</style>`,
    "</head>",
    "<body>",
    '<p>There&#39;s no page here. <a href="/">Go to blockula.app&#39;s front page</a>.</p>',
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/** Every file under `dir`, as paths relative to it with `/`, sorted. */
export function walk(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name), base) : [relative(base, join(dir, e.name)).split("\\").join("/")]))
    .sort();
}

/** The origins the build let the page read: the demo node and the listed chains' nodes (next.config.ts `siteChains`). */
function connectOrigins(root) {
  const dir = resolve(join(root, "web"), process.env.BLOCKULA_CHAINS_DIR || "../chains");
  const files = readdirSync(dir)
    .filter((name) => !statSync(join(dir, name)).isDirectory())
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
  const { chains, errors } = checkChains(files);
  if (errors.length) throw new Error(`The chain directory (${dir}) has listings the site can't take:\n  ${errors.join("\n  ")}`);
  return siteOrigins(demoNode(process.env.NEXT_PUBLIC_DEMO_NODE), chains);
}

function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const out = resolve(process.argv[2] ?? join(root, "web/out-site"));
  const die = (msg) => {
    console.error(`✗ ${msg}`);
    process.exit(1);
  };
  for (const page of SITE_PAGES) if (!existsSync(join(out, page))) die(`${join(out, page)} is missing: the site build (NEXT_PUBLIC_SITE=project BLOCKULA_SITE_EXPORT=1 next build) didn't export it.`);
  for (const name of NOT_THE_SITES) rmSync(join(out, name), { recursive: true, force: true });

  const connect = connectOrigins(root);
  const pages = [];
  // Every page left is one of the site's: a page of any other route means the build wasn't the site's.
  for (const file of walk(out).filter((f) => f.endsWith(".html") && f !== "404.html")) {
    if (!SITE_PAGES.includes(file)) die(`${file} isn't one of the site's pages (${SITE_PAGES.join(", ")}): add it to SITE_PAGES here and to proxy.ts, or leave it out of the export.`);
    const html = withMetaCsp(readFileSync(join(out, file), "utf8"), connect);
    const bad = unhashable(html);
    if (bad.length) die(`${file} has ${bad.join(" and ")}, which its policy would block.`);
    writeFileSync(join(out, file), html);
    pages.push(pageHashes(html));
  }
  const home = readFileSync(join(out, "index.html"), "utf8");
  if (!home.includes('data-site="project"')) die("index.html isn't the project site's page.");

  writeFileSync(join(out, "404.html"), notFoundPage());
  const headers = siteHeaders(pages, connect);
  writeFileSync(join(out, "_headers"), headersFile(headers));
  writeFileSync(`${out}.Caddyfile`, caddySnippet(headers));

  const files = walk(out);
  const bytes = files.reduce((n, f) => n + statSync(join(out, f)).size, 0);
  console.log(`Site exported to ${relative(process.cwd(), out) || "."} (${files.length} files, ${(bytes / 1048576).toFixed(1)} MiB).`);
  console.log(`  pages: ${SITE_PAGES.map((p) => `/${p.replace(/index\.html$/, "")}`).join(" ")}, and 404.html for every other path`);
  console.log(`  connect-src: 'self' ${connect.join(" ") || "(no node: NEXT_PUBLIC_DEMO_NODE is unset and no chain is listed)"}`);
  console.log(`  headers for hosts that send them: ${relative(process.cwd(), join(out, "_headers"))}, ${relative(process.cwd(), `${out}.Caddyfile`)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
