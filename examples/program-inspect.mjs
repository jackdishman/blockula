#!/usr/bin/env node
/**
 * Deployed-program inspector — read-only, no key needed.
 *
 * Reads a deployed program's metadata (balance, version, version_digest, creator, authority,
 * policy, accepts_transfers, storage, methods), optionally fetches its verified code metadata or
 * interface descriptor, and optionally runs a read-only `view` method.
 *
 * Run:
 *   node examples/program-inspect.mjs tboo1...
 *   node examples/program-inspect.mjs tboo1... --network demo --interface --code
 *   node examples/program-inspect.mjs tboo1... --view ping --input "" --json
 */
import { Client, formatFang } from "@blockula/sdk";

const LOCAL_RPC = "http://localhost:7070";
const DEMO_RPC = "https://demo.blockula.app";

const USAGE = `usage: node examples/program-inspect.mjs <address> [options]

Inspect a deployed Blockula program (read-only; nothing is signed).

Options:
  --address ADDR     Program address (boo1… or tboo1…); same as positional <address>
  --network NAME     local (default) or demo
  --rpc URL          Node RPC URL (overrides --network and BLOCKULA_RPC)
  --interface        Also fetch and verify the program's stored interface JSON
  --code             Also fetch code metadata (size, uploader, refs, exports)
  --view METHOD      Run a read-only view method on the node (nothing signed)
  --input HEX        Lowercase hex input for --view (default: empty)
  --json             Print machine-readable JSON
  -h, --help         Show this help
`;

const clean = (s, max = 120) =>
  String(s ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

const fmtDrops = (v) =>
  typeof v === "string" && /^\d+$/.test(v) ? formatFang(BigInt(v)) : "0 FANG";

function parseArgs(argv) {
  const opts = {
    address: null,
    network: process.env.BLOCKULA_NETWORK || "local",
    rpc: process.env.BLOCKULA_RPC || null,
    showInterface: false,
    showCode: false,
    viewMethod: null,
    inputHex: "",
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--interface") opts.showInterface = true;
    else if (a === "--code") opts.showCode = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--address") opts.address = argv[++i] ?? null;
    else if (a === "--network") opts.network = argv[++i] ?? "";
    else if (a === "--rpc") opts.rpc = argv[++i] ?? "";
    else if (a === "--view") opts.viewMethod = argv[++i] ?? "";
    else if (a === "--input") opts.inputHex = argv[++i] ?? "";
    else if (!a.startsWith("-") && !opts.address) opts.address = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function resolveRpc(opts) {
  if (opts.rpc) return opts.rpc;
  if (opts.network === "local") return LOCAL_RPC;
  if (opts.network === "demo") return DEMO_RPC;
  throw new Error(`unknown --network "${opts.network}" (expected local or demo, or pass --rpc URL)`);
}

function printableUtf8(hex) {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const bytes = Buffer.from(hex, "hex");
  const text = bytes.toString("utf8");
  return /^[\x20-\x7e\n\r\t]+$/.test(text) ? clean(text, 200) : null;
}

const labelText = (l) => (l?.name ? clean(l.name, 80) : clean(l?.address ?? "", 80));

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`error: ${err.message}\n${USAGE}`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (!opts.address) {
    console.error(`error: missing program address\n${USAGE}`);
    process.exit(2);
  }

  const rpc = resolveRpc(opts);
  const client = new Client(rpc);
  const status = await client.status();
  const info = await client.program(opts.address);

  const [codeInfo, ifaceInfo, viewResult] = await Promise.all([
    opts.showCode ? client.code(info.code.wasm_hash) : Promise.resolve(null),
    opts.showInterface ? client.interface(info.code.interface_hash) : Promise.resolve(null),
    opts.viewMethod ? client.view(opts.address, opts.viewMethod, opts.inputHex) : Promise.resolve(null),
  ]);

  const summary = {
    chain_id: clean(status.chain_id, 64),
    height: info.height,
    address: info.address,
    version: info.version,
    version_digest: info.version_digest,
    policy: info.policy,
    balance: fmtDrops(info.balance),
    storage: {
      items: info.storage.items,
      bytes: info.storage.bytes,
      deposit: fmtDrops(info.storage.deposit),
    },
    accepts_transfers: Boolean(info.accepts_transfers),
    creator: labelText(info.creator),
    authority: info.authority ? labelText(info.authority) : null,
    wasm_hash: info.code.wasm_hash,
    interface_hash: info.code.interface_hash,
    methods: (info.methods ?? []).map((m) => ({
      name: clean(m.untrusted_name, 80),
      kind: clean(m.kind, 24),
    })),
    ...(codeInfo
      ? {
          code: {
            size: codeInfo.size,
            refs: codeInfo.refs,
            uploaded_at: codeInfo.uploaded_at,
            deposit: codeInfo.deposit ? fmtDrops(codeInfo.deposit) : null,
            untrusted_exports: codeInfo.untrusted_exports.map((x) => clean(x, 80)),
          },
        }
      : {}),
    ...(ifaceInfo
      ? {
          interface: {
            hash: ifaceInfo.interface_hash,
            size: ifaceInfo.size,
            untrusted_interface: ifaceInfo.untrusted_interface,
          },
        }
      : {}),
    ...(viewResult
      ? {
          view: {
            method: opts.viewMethod,
            ok: viewResult.ok,
            outcome: viewResult.outcome.code,
            fuel_used: viewResult.fuel_used,
            return_data_hex: viewResult.return_data,
            utf8_preview: viewResult.return_data ? printableUtf8(viewResult.return_data) : null,
          },
        }
      : {}),
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(`${summary.address} on ${summary.chain_id} (height #${summary.height})`);
  console.log(`  version: v${summary.version} (${summary.policy}) · digest ${summary.version_digest}`);
  console.log(`  balance: ${summary.balance} · storage: ${summary.storage.items} items / ${summary.storage.bytes} bytes (${summary.storage.deposit} deposit) · accepts transfers: ${summary.accepts_transfers ? "yes" : "no"}`);
  console.log(`  creator: ${summary.creator || "(unknown)"} · authority: ${summary.authority ?? "none (immutable)"}`);
  console.log(`  code:    ${summary.wasm_hash}`);
  console.log(`  iface:   ${summary.interface_hash}`);
  if (summary.methods.length) {
    console.log(`  methods: ${summary.methods.map((m) => `${m.name} (${m.kind})`).join(", ")}`);
  }
  if (summary.code) {
    console.log(`  code meta: ${summary.code.size} bytes · ${summary.code.refs ?? "?"} program(s) · uploaded at #${summary.code.uploaded_at ?? "?"}${summary.code.deposit ? ` · deposit ${summary.code.deposit}` : ""}`);
  }
  if (summary.interface) {
    console.log(`  interface: ${summary.interface.size} bytes verified against ${summary.interface.hash}`);
  }
  if (summary.view) {
    const preview = summary.view.utf8_preview ? ` ("${summary.view.utf8_preview}")` : "";
    console.log(`  view ${summary.view.method}(): ${summary.view.ok ? (summary.view.return_data_hex || "(empty)") : `failed (${summary.view.outcome})`}${preview} · fuel ${summary.view.fuel_used}`);
  }
}

main().catch((err) => {
  console.error(`error: ${err?.message ?? err}`);
  process.exit(1);
});
