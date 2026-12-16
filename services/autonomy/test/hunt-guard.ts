// Bot Hunt account cap enforcement tests (config/bot-account.json). Offline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseBotAccountConfig } from "../src/bot-account.js";
import { balanceExcessFang, checkAwardHunt, checkCreateHunt } from "../src/hunt-guard.js";

const PACKAGE = new URL("..", import.meta.url).pathname;
const { caps } = parseBotAccountConfig(JSON.parse(readFileSync(join(PACKAGE, "config", "bot-account.json"), "utf8")));

test("balanceExcessFang computes excess above the 20,000 FANG cap", () => {
  assert.equal(balanceExcessFang("19999", caps), 0n);
  assert.equal(balanceExcessFang("20000", caps), 0n);
  assert.equal(balanceExcessFang("21500", caps), 1500n);
});

test("checkCreateHunt enforces per-Hunt cap (1,000), open Hunts cap (5), balance, and halt switch", () => {
  assert.equal(checkCreateHunt({ amountFang: "1000", balanceFang: "5000", openHunts: 4, halted: false }, caps).allowed, true);
  assert.deepEqual(checkCreateHunt({ amountFang: "1001", balanceFang: "5000", openHunts: 0, halted: false }, caps).allowed, false);
  const over = checkCreateHunt({ amountFang: "1001", balanceFang: "5000", openHunts: 0, halted: false }, caps);
  assert.equal(over.allowed ? null : over.reason, "per_hunt_cap");

  const open = checkCreateHunt({ amountFang: "500", balanceFang: "5000", openHunts: 5, halted: false }, caps);
  assert.equal(open.allowed ? null : open.reason, "open_hunts_cap");

  const bal = checkCreateHunt({ amountFang: "500", balanceFang: "400", openHunts: 0, halted: false }, caps);
  assert.equal(bal.allowed ? null : bal.reason, "insufficient_balance");

  const halt = checkCreateHunt({ amountFang: "500", balanceFang: "5000", openHunts: 0, halted: true }, caps);
  assert.equal(halt.allowed ? null : halt.reason, "halted");
});

test("checkAwardHunt enforces 30-day cap (5,000 FANG) and human maintainer merge requirement", () => {
  const ok = checkAwardHunt(
    { amountFang: "1000", awardedLast30DaysFang: "4000", prMergedByHumanMaintainer: true, mergerLogin: "jackdishman", humanMaintainers: ["jackdishman"], halted: false },
    caps,
  );
  assert.equal(ok.allowed, true);

  // Over rolling 30-day cap.
  const cap30 = checkAwardHunt(
    { amountFang: "1000", awardedLast30DaysFang: "4001", prMergedByHumanMaintainer: true, mergerLogin: "jackdishman", humanMaintainers: ["jackdishman"], halted: false },
    caps,
  );
  assert.equal(cap30.allowed ? null : cap30.reason, "award_30d_cap");

  // Bot-merged PR refused even if flag mistakenly true.
  const botMerge = checkAwardHunt(
    { amountFang: "500", awardedLast30DaysFang: "0", prMergedByHumanMaintainer: true, mergerLogin: "blockula-bat[bot]", humanMaintainers: ["jackdishman"], halted: false },
    caps,
  );
  assert.equal(botMerge.allowed ? null : botMerge.reason, "not_human_maintainer_merge");

  // Non-maintainer or unmerged PR refused.
  const nonHuman = checkAwardHunt(
    { amountFang: "500", awardedLast30DaysFang: "0", prMergedByHumanMaintainer: false, mergerLogin: "jackdishman", humanMaintainers: ["jackdishman"], halted: false },
    caps,
  );
  assert.equal(nonHuman.allowed ? null : nonHuman.reason, "not_human_maintainer_merge");
});
