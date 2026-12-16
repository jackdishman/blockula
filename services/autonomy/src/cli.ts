#!/usr/bin/env node
/**
 * The autonomy CLI.
 *
 *   shadow [--out DIR] [--state DIR] [--config FILE]       one Phase 0 shadow run
 *   mark-posted <draft id> [--out DIR] [--state DIR]       record the closer of a draft posted by hand
 *   verify-log [--out DIR] [--state DIR]                   check the audit log's hash chain
 *   rollout [--out DIR] [--state DIR] [--mode MODE]        show Phase and Posting exit criteria progress
 *   multisig-check [--hot-wallet 0x…]                      check 2-of-3 Base Safe and Blockula readiness
 *   memory <moon|bat> [--out DIR] [--state DIR]            show The Moon's or The Bat's skills and lessons
 *   tasks [--out DIR] [--state DIR]                        print open tasks and the external-agent handoff prompt
 *   x-token <heartbeat|halt|veto> --key FILE --pub FILE    sign a compact bkctl1 X control token offline
 *
 * It exits non-zero only on an internal error. An endpoint that doesn't answer, a balance that
 * couldn't be read or a draft that fails are results, and are in the report.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyLog } from "./audit.js";
import { httpRpc, type BaseRpc } from "./base.js";
import { loadObligations, type Mode } from "./budget.js";
import { httpNode } from "./facts.js";
import { readJson } from "./files.js";
import { AgentMemoryStore } from "./memory.js";
import { checkMultisigReadiness, loadMultisigPlan } from "./multisig-plan.js";
import { checkPhaseExit, checkPostingExit, loadRolloutState } from "./rollout.js";
import { markPosted, parseAutonomyConfig, runShadow, statePaths } from "./shadow.js";
import { TaskBoard, renderTaskBoardMarkdown } from "./task-board.js";
import { makeXControlToken } from "./x-control.js";

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(PACKAGE, "..", "..");
/** Where the command was typed: npm runs a workspace script from the package's folder. */
const CWD = process.env.INIT_CWD ?? process.cwd();

function flags(args: string[]): { rest: string[]; flag: (name: string) => string | undefined } {
  const values = new Map<string, string>();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${args[i]} needs a value`);
      values.set(args[i].slice(2), v);
      i++;
    } else rest.push(args[i]);
  }
  return { rest, flag: (name) => values.get(name) };
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const { rest, flag } = flags(args);
  const outDir = resolve(CWD, flag("out") ?? "autonomy-out");
  const stateDir = resolve(CWD, flag("state") ?? join(outDir, "state"));

  if (command === "shadow") {
    const configPath = resolve(CWD, flag("config") ?? join(PACKAGE, "config", "autonomy.json"));
    const raw = readJson(configPath);
    if (raw === undefined) throw new Error(`the config file (${configPath}) is missing`);
    const config = parseAutonomyConfig(raw);
    const rpcs = config.base.rpcs.map((u) => httpRpc(u));
    const report = await runShadow({
      now: Date.now(),
      config,
      obligations: loadObligations(join(PACKAGE, "config", "obligations.json")),
      baseRpcs: rpcs.length === 2 ? (rpcs as [BaseRpc, BaseRpc]) : null,
      nodes: config.nodes.map((u) => httpNode(u)),
      repoRoot: REPO,
      outDir,
      stateDir,
      xGuardConfigPath: join(PACKAGE, "config", "x-guard.json"),
    });
    const b = report.budget;
    console.log(b === null ? `balance not read: ${report.balanceError}` : `balance ${b.balanceUsd} USDC, cover ${b.coverMonths} months, mode ${b.mode}, OpenRouter ${b.openrouter.monthlyUsd} USD a month, paid 0`);
    console.log(`drafts: ${report.draftsPassing} passing, ${report.draftsFailing} failing; X guard: every call refused (${report.xGuard.decisions[0]?.reason ?? "unknown"})`);
    console.log(`report: ${join(outDir, "report.md")}`);
    return;
  }
  if (command === "mark-posted") {
    if (rest.length !== 1) throw new Error("usage: mark-posted <draft id>");
    console.log(`recorded the closer: ${markPosted(outDir, stateDir, rest[0])}`);
    return;
  }
  if (command === "verify-log") {
    const r = verifyLog(statePaths(stateDir).audit);
    console.log(`${r.entries} entries, head ${r.head}: the chain holds`);
    return;
  }
  if (command === "rollout") {
    const now = Date.now();
    const state = loadRolloutState(join(stateDir, "rollout-state.json"), now);
    const mode = (flag("mode") ?? "RED").toUpperCase() as Mode;
    if (!["GREEN", "YELLOW", "RED", "ZERO"].includes(mode)) throw new Error("--mode must be GREEN, YELLOW, RED, or ZERO");
    const phaseExit = checkPhaseExit(state, mode, now);
    const postExit = checkPostingExit(state, now);
    console.log(`overall phase: ${state.phase} (${phaseExit.ready ? "ready" : "not ready"})`);
    for (const m of phaseExit.missing) console.log(`  - ${m}`);
    console.log(`posting phase: P${state.postingPhase} (${postExit.ready ? "ready" : "not ready"})`);
    for (const m of postExit.missing) console.log(`  - ${m}`);
    return;
  }
  if (command === "multisig-check") {
    const plan = loadMultisigPlan(join(PACKAGE, "config", "multisig.json"));
    const res = checkMultisigReadiness(plan, { opsHotWalletAddress: flag("hot-wallet") ?? null });
    console.log(`Base 2-of-3 Safe: ${res.baseReady ? "READY" : "NOT READY"}`);
    for (const m of res.baseMissing) console.log(`  - ${m}`);
    console.log(`Blockula 2-of-3 shared account: ${res.blockulaReady ? "READY" : "NOT READY"}`);
    for (const m of res.blockulaMissing) console.log(`  - ${m}`);
    console.log(`Treasury migration files (${res.migrationFiles.length}): ${res.migrationFiles.join(", ")}`);
    return;
  }
  if (command === "memory") {
    const who = rest[0];
    if (who !== "moon" && who !== "bat") throw new Error("usage: memory <moon|bat> [--state DIR]");
    const store = new AgentMemoryStore(join(stateDir, `${who}-memory.json`), who);
    console.log(store.buildPromptContext());
    return;
  }
  if (command === "tasks") {
    const board = new TaskBoard(join(stateDir, "tasks.json"));
    console.log(renderTaskBoardMarkdown(board.list(), Date.now()));
    return;
  }
  if (command === "x-token") {
    const kind = rest[0];
    if (kind !== "heartbeat" && kind !== "halt" && kind !== "veto") {
      throw new Error("usage: x-token <heartbeat|halt|veto> [--item ID] --key PEM_FILE --pub PUB_FILE");
    }
    const keyFile = flag("key");
    const pubFile = flag("pub");
    if (!keyFile || !pubFile) throw new Error("--key and --pub are required");
    const priv = readFileSync(resolve(CWD, keyFile), "utf8");
    const pub = readFileSync(resolve(CWD, pubFile), "utf8");
    const at = Date.now();
    const token =
      kind === "veto"
        ? makeXControlToken({ kind: "veto", itemId: flag("item") ?? "", at }, priv, pub)
        : makeXControlToken({ kind, at }, priv, pub);
    console.log(token);
    return;
  }
  throw new Error("usage: shadow | mark-posted <draft id> | verify-log | rollout | multisig-check | memory <moon|bat> | tasks | x-token   [--out DIR] [--state DIR] [--config FILE]");
}

main().catch((e: unknown) => {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
});
