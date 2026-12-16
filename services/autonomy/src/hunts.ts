/**
 * Gated Hunt executor for The Bat's own Hunt account (docs/AUTONOMY.md "The bot's Hunt account").
 *
 * Enforces every cap in `config/bot-account.json` via `hunt-guard.ts`, checks the halt switch,
 * and stays locked in Phase 0 via `CODE_HUNT_PHASE_CEILING = 0`. Holds no private key here:
 * live submission uses an injected `HuntChainClient` (e.g. `@blockula/sdk` Wallet).
 * FANG has no value.
 */
import type { AuditData, AuditLog } from "./audit.js";
import type { BotAccountCaps } from "./bot-account.js";
import { balanceExcessFang, checkAwardHunt, checkCreateHunt } from "./hunt-guard.js";

/** Highest phase this build allows for live Hunt txs. Raising it is a deliberate code change. */
export const CODE_HUNT_PHASE_CEILING = 0;

export interface HuntChainClient {
  createHunt(input: { issueNumber: number; title: string; amountFang: string }): Promise<{ txId: string; huntId: number }>;
  awardHunt(input: { huntId: number; recipient: string; prNumber: number }): Promise<{ txId: string }>;
}

export type HuntExecOutcome =
  | { status: "submitted"; txId: string; huntId?: number; excessFang: string }
  | { status: "refused"; reason: string; detail: string };

export class HuntExecutor {
  private readonly ceiling: number;

  constructor(
    private readonly opts: {
      phase: number;
      caps: BotAccountCaps;
      chain: HuntChainClient;
      auditLog: AuditLog;
      /** For tests only. Defaults to `CODE_HUNT_PHASE_CEILING` (0). */
      phaseCeiling?: number;
    },
  ) {
    this.ceiling = opts.phaseCeiling ?? CODE_HUNT_PHASE_CEILING;
  }

  async openHunt(input: {
    issueNumber: number;
    title: string;
    amountFang: string;
    balanceFang: string;
    openHunts: number;
    halted: boolean;
  }): Promise<HuntExecOutcome> {
    if (this.opts.phase === 0) return { status: "refused", reason: "shadow", detail: "phase 0: no Hunt transaction is sent" };
    if (this.opts.phase > this.ceiling) {
      return { status: "refused", reason: "phase_not_built", detail: `config asks for phase ${this.opts.phase}, build ceiling is ${this.ceiling}` };
    }
    const check = checkCreateHunt(
      { amountFang: input.amountFang, balanceFang: input.balanceFang, openHunts: input.openHunts, halted: input.halted },
      this.opts.caps,
    );
    if (!check.allowed) {
      this.opts.auditLog.append("hunt_create_refused", { issue: input.issueNumber, amount_fang: input.amountFang, reason: check.reason } as AuditData);
      return { status: "refused", reason: check.reason, detail: check.detail };
    }
    const excess = balanceExcessFang(input.balanceFang, this.opts.caps);
    const res = await this.opts.chain.createHunt({ issueNumber: input.issueNumber, title: input.title, amountFang: input.amountFang });
    this.opts.auditLog.append("hunt_created", {
      issue: input.issueNumber,
      hunt_id: res.huntId,
      amount_fang: input.amountFang,
      tx_id: res.txId,
      excess_fang: excess.toString(),
    } as AuditData);
    return { status: "submitted", txId: res.txId, huntId: res.huntId, excessFang: excess.toString() };
  }

  async awardHunt(input: {
    huntId: number;
    recipient: string;
    prNumber: number;
    amountFang: string;
    balanceFang: string;
    awardedLast30DaysFang: string;
    prMergedByHumanMaintainer: boolean;
    mergerLogin: string;
    humanMaintainers: readonly string[];
    halted: boolean;
  }): Promise<HuntExecOutcome> {
    if (this.opts.phase === 0) return { status: "refused", reason: "shadow", detail: "phase 0: no Hunt award is sent" };
    if (this.opts.phase > this.ceiling) {
      return { status: "refused", reason: "phase_not_built", detail: `config asks for phase ${this.opts.phase}, build ceiling is ${this.ceiling}` };
    }
    const check = checkAwardHunt(
      {
        amountFang: input.amountFang,
        awardedLast30DaysFang: input.awardedLast30DaysFang,
        prMergedByHumanMaintainer: input.prMergedByHumanMaintainer,
        mergerLogin: input.mergerLogin,
        humanMaintainers: input.humanMaintainers,
        halted: input.halted,
      },
      this.opts.caps,
    );
    if (!check.allowed) {
      this.opts.auditLog.append("hunt_award_refused", { hunt_id: input.huntId, pr: input.prNumber, reason: check.reason } as AuditData);
      return { status: "refused", reason: check.reason, detail: check.detail };
    }
    const excess = balanceExcessFang(input.balanceFang, this.opts.caps);
    const res = await this.opts.chain.awardHunt({ huntId: input.huntId, recipient: input.recipient, prNumber: input.prNumber });
    this.opts.auditLog.append("hunt_awarded", {
      hunt_id: input.huntId,
      pr: input.prNumber,
      amount_fang: input.amountFang,
      merger: input.mergerLogin,
      tx_id: res.txId,
      excess_fang: excess.toString(),
    } as AuditData);
    return { status: "submitted", txId: res.txId, huntId: input.huntId, excessFang: excess.toString() };
  }
}
