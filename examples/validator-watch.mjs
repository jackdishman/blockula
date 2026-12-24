#!/usr/bin/env node
// Validator set & liveness monitor: inspect active validators, candidates, jailed and tombstoned
// validators, commission rates, stake, and missed-slot liveness on any Blockula chain. Reads only: no key,
// nothing is signed.
//
//   node examples/validator-watch.mjs [--network local|demo] [--rpc URL]
//     [--validator NAME_OR_ADDR] [--max-missed N] [--check] [--json] [--help]
//
// Amounts are bigint drops throughout (1 FANG = 10^9 drops), printed with formatFang, never floats.
import { Client, formatFang } from "@blockula/sdk";

const usage = [
  "usage: node examples/validator-watch.mjs [options]",
  "",
  "options:",
  "  --network local|demo       connect to a named Blockula network",
  "  --rpc URL                  node RPC URL (default: BLOCKULA_RPC or http://localhost:7070)",
  "  --validator NAME_OR_ADDR   watch one validator by .boo name or address",
  "  --max-missed N             flag a validator with >= N missed slots in its window (implies --check)",
  "  --check                    exit non-zero if a watched validator is jailed, tombstoned, or not active",
  "  --json                     print machine-readable JSON summary",
  "  --help                     show this message",
].join("\n");

const VALUE_FLAGS = new Set(["rpc", "network", "validator", "max-missed"]);
const BOOL_FLAGS = new Set(["check", "json", "help"]);

const { positional, flags, badFlag } = parseArgs(process.argv.slice(2));
if (flags.help) {
  console.log(usage);
  process.exit(0);
}
if (badFlag || positional.length > 0) {
  console.error(badFlag ? `error: ${badFlag}\n` : "");
  console.error(usage);
  process.exit(2);
}

let maxMissed = null;
if (flags["max-missed"] !== undefined) {
  if (!/^\d+$/.test(flags["max-missed"])) {
    console.error("error: --max-missed must be a non-negative integer");
    process.exit(2);
  }
  maxMissed = Number(flags["max-missed"]);
}
const doCheck = Boolean(flags.check || maxMissed !== null);

const rpc = flags.rpc ?? process.env.BLOCKULA_RPC;
const network = flags.network;
const client = network ? new Client(rpc, { network }) : new Client(rpc ?? "http://localhost:7070");

const [status, vals] = await Promise.all([client.status(), client.validators()]);

const active = Array.isArray(vals.active) ? vals.active : [];
const candidates = Array.isArray(vals.candidates) ? vals.candidates : [];
const jailed = Array.isArray(vals.jailed) ? vals.jailed : [];
const tombstoned = Array.isArray(vals.tombstoned) ? vals.tombstoned : [];
const activeSet = new Set(active.map((v) => v.validator?.address).filter(Boolean));

// Deduplicate across active, candidates, jailed, and tombstoned (active takes precedence).
const seen = new Set();
const all = [];
for (const list of [active, candidates, jailed, tombstoned]) {
  for (const v of list) {
    const addr = v.validator?.address;
    if (!addr || seen.has(addr)) continue;
    seen.add(addr);
    all.push(v);
  }
}

const targetQuery = flags.validator?.trim().toLowerCase() ?? null;
const watched = targetQuery
  ? all.filter((v) => {
      const addr = (v.validator?.address ?? "").toLowerCase();
      const name = (v.validator?.name ?? "").toLowerCase();
      return addr === targetQuery || name === targetQuery || name === `${targetQuery}.boo`;
    })
  : all;

const summarize = (v) => {
  const addr = inert(v.validator?.address ?? "");
  const name = v.validator?.name ? inert(v.validator.name) : null;
  const stake = safeDrops(v.stake ?? v.bond);
  const selfBond = safeDrops(v.self_bond);
  const bps = Number.isInteger(v.commission_bps) ? v.commission_bps : null;
  const liveness = v.liveness && typeof v.liveness === "object"
    ? {
        missed: Number(v.liveness.missed ?? 0),
        recorded: Number(v.liveness.recorded ?? 0),
        window: Number(v.liveness.window ?? 0),
        max_missed: v.liveness.max_missed !== undefined ? Number(v.liveness.max_missed) : null,
      }
    : null;
  return {
    address: addr,
    ...(name ? { name } : {}),
    in_active_set: activeSet.has(addr),
    status: inert(String(v.status ?? "unknown")),
    stake: formatFang(stake),
    self_bond: formatFang(selfBond),
    commission: bps !== null ? `${(bps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%` : null,
    jailed: v.jailed ? { until: v.jailed.until, reason: inert(String(v.jailed.reason ?? "")) } : null,
    tombstoned_at: v.tombstoned_at ?? null,
    liveness,
  };
};

const entries = watched.map(summarize);
const problems = [];
if (targetQuery && entries.length === 0) {
  problems.push(`validator ${JSON.stringify(flags.validator)} not found on ${status.chain_id}`);
}
for (const e of entries) {
  const label = e.name ?? e.address;
  if (e.tombstoned_at !== null || e.status === "tombstoned") {
    problems.push(e.tombstoned_at !== null ? `${label} is tombstoned (block #${e.tombstoned_at})` : `${label} is tombstoned`);
  }
  if (e.jailed) problems.push(`${label} is jailed until block #${e.jailed.until}${e.jailed.reason ? ` (${e.jailed.reason})` : ""}`);
  if (targetQuery && !e.in_active_set) problems.push(`${label} is not in the active set`);
  if (maxMissed !== null && e.liveness && e.liveness.missed >= maxMissed) {
    problems.push(`${label} missed ${e.liveness.missed}/${e.liveness.recorded} slots (threshold ${maxMissed})`);
  }
}

const report = {
  chain_id: status.chain_id,
  height: status.height,
  epoch: vals.epoch,
  blocks_until_next_epoch: vals.blocks_until_next_epoch,
  counts: { active: active.length, candidates: candidates.length, jailed: jailed.length, tombstoned: tombstoned.length },
  validators: entries,
  ...(doCheck ? { healthy: problems.length === 0, problems } : {}),
};

if (flags.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(
    `${status.chain_id} · block #${status.height} · epoch ${vals.epoch} (${vals.blocks_until_next_epoch} blocks until next epoch)`
  );
  console.log(`active: ${active.length} · candidates: ${candidates.length} · jailed: ${jailed.length} · tombstoned: ${tombstoned.length}`);
  if (!entries.length) {
    console.log(targetQuery ? `\nValidator ${JSON.stringify(flags.validator)} not found.` : "\nNo validators reported.");
  }
  for (const e of entries) {
    const tag = e.tombstoned_at !== null || e.status === "tombstoned" ? "tombstoned" : e.jailed ? "jailed" : e.in_active_set ? "active" : e.status;
    const live = e.liveness ? ` · missed ${e.liveness.missed}/${e.liveness.recorded}` : "";
    console.log(
      `  ${e.name ?? e.address} [${tag}] · stake ${e.stake} (self ${e.self_bond}) · commission ${e.commission ?? "?"}${live}`
    );
  }
  if (doCheck && problems.length) {
    console.error(`\n✗ check failed:\n  - ${problems.join("\n  - ")}`);
  } else if (doCheck) {
    console.log("\n✓ check passed");
  }
}

if (doCheck && problems.length > 0) process.exit(1);

function safeDrops(raw) {
  if (typeof raw === "bigint" && raw >= 0n) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw)) return BigInt(raw);
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return BigInt(raw);
  return 0n;
}

function inert(s) {
  return String(s).replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, " ").replace(/\s+/g, " ").trim();
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (BOOL_FLAGS.has(name)) {
      flags[name] = true;
    } else if (VALUE_FLAGS.has(name)) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
        return { positional, flags, badFlag: `--${name} requires a value` };
      }
      flags[name] = argv[++i];
    } else {
      return { positional, flags, badFlag: `unknown flag --${name}` };
    }
  }
  return { positional, flags, badFlag: null };
}
