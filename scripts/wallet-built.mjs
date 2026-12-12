#!/usr/bin/env node
// The last step of `npm run build:wallet`: checks the export node/build.rs embeds (web/out) and
// touches node/build.rs, so the next cargo build embeds it even if the binary was built before
// any export existed (build.rs watches web/out only once it exists).
import { existsSync, readdirSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const out = join(root, "web/out");
if (!existsSync(join(out, "index.html"))) {
  console.error("web/out/index.html is missing: the served build (BLOCKULA_SERVED=1) didn't export the wallet.");
  process.exit(1);
}
for (const route of ["tx", "account", "block", "name", "boo", "program", "programs", "hunt", "claim", "seance", "trace"]) {
  if (!existsSync(join(out, route, "_", "index.html"))) {
    console.error(`web/out/${route}/_/index.html is missing: every dynamic route needs its placeholder page (web/lib/route-params.ts).`);
    process.exit(1);
  }
}
// Add to Home Screen: the manifest (app/manifest.ts; the node renames it for its chain) and its icons.
for (const file of ["boos/index.html", "guestbook/index.html", "leaderboard/index.html", "x/index.html", "donate/index.html", "donations/index.html", "shared/index.html", "shared/review/index.html", "blackjack/index.html", "blackjack/embed/index.html", "blackjack/share/index.html", "blackjack/poster.png", "private/index.html", "ghost/index.html", "terms/index.html", "privacy/index.html", "manifest.webmanifest", "apple-icon.png", "icon-192.png", "icon-512.png"]) {
  if (!existsSync(join(out, file))) {
    console.error(`web/out/${file} is missing from the export.`);
    process.exit(1);
  }
}
// 👻 Ghost Mode (web/lib/ghost): the page's worker loads the prover as a file of this origin, so
// the export must carry the committed .wasm (sdk-ts/src/ghost-wasm) and the worker's own script.
const media = join(out, "_next/static/media");
if (!existsSync(media) || !readdirSync(media).some((f) => /^blockula_ghost_wasm_bg\..*\.wasm$/.test(f))) {
  console.error("web/out has no Ghost Mode prover (.wasm): the wallet's worker (web/lib/ghost/worker.ts) wasn't bundled with @blockula/sdk/ghost.");
  process.exit(1);
}
let files = 0;
let bytes = 0;
const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) walk(p);
    else (files++, (bytes += statSync(p).size));
  }
};
walk(out);
const now = new Date();
utimesSync(join(root, "node/build.rs"), now, now);
console.log(`Wallet exported to web/out (${files} files, ${(bytes / 1048576).toFixed(1)} MiB). The next cargo build of node/ serves it at /wallet/.`);
