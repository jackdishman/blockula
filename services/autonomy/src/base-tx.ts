/**
 * Base USDC ERC-20 transfer encoder and gated executor (docs/AUTONOMY.md "Spending controls").
 *
 * Enforces owner decisions (2026-12-16):
 * - Direct USDC payees only (enforced by SpendGuard).
 * - Separate capped ops hot wallet on VM B (isolated from cold treasury and 2-of-3 Safe Signer 2).
 * - Zero private keys loaded here: a pluggable `BaseTxBroadcaster` submits signed transfers only
 *   after `SpendGuard` authorizes and (when required) the 48-hour `VetoQueue` window clears.
 */
import type { AuditData, AuditLog } from "./audit.js";
import { payloadDigest, type VetoQueue } from "./control.js";
import { isRecord, readJson, writeAtomic } from "./files.js";
import { formatUsd } from "./money.js";
import { maxHotWalletMicro, type PaymentRequest, type SpendContext, type SpendGuard } from "./spender.js";
import { formatVetoNotice } from "./x-control.js";

/** ERC-20 `transfer(address,uint256)` selector (`keccak256("transfer(address,uint256)")[0..4]`). */
export const ERC20_TRANSFER_SELECTOR = "0xa9059cbb";

const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const MAX_UINT256 = (1n << 256n) - 1n;

/** Encodes `transfer(to, amountMicroUsdc)` calldata for USDC on Base (6 decimals). */
export function encodeErc20Transfer(to: string, amountMicroUsdc: bigint): string {
  if (!EVM_ADDR.test(to) || to.toLowerCase() === ZERO_ADDR) {
    throw new Error("ERC-20 transfer recipient must be a non-zero 0x address");
  }
  if (amountMicroUsdc <= 0n || amountMicroUsdc > MAX_UINT256) {
    throw new Error("ERC-20 transfer amount must be positive uint256");
  }
  const addrPadded = to.slice(2).toLowerCase().padStart(64, "0");
  const amtPadded = amountMicroUsdc.toString(16).padStart(64, "0");
  return `${ERC20_TRANSFER_SELECTOR}${addrPadded}${amtPadded}`;
}

/**
 * Verifies key isolation for the VM B ops hot wallet:
 * it must NEVER be the cold treasury address or the 2-of-3 Safe Signer 2 address.
 */
export function validateHotWalletIsolation(opts: {
  hotWalletAddress: string;
  coldTreasuryAddress: string;
  safeSigner2Address?: string | null;
  hotWalletBalanceMicro: bigint;
  hostingMonthlyMicro: bigint;
}): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!EVM_ADDR.test(opts.hotWalletAddress) || opts.hotWalletAddress.toLowerCase() === ZERO_ADDR) {
    errors.push("ops hot wallet must be a non-zero 0x address");
  }
  const hot = opts.hotWalletAddress.toLowerCase();
  if (hot === opts.coldTreasuryAddress.toLowerCase()) {
    errors.push("ops hot wallet must be separate from the cold treasury address");
  }
  if (opts.safeSigner2Address && hot === opts.safeSigner2Address.toLowerCase()) {
    errors.push("ops hot wallet on VM B must be isolated from 2-of-3 Safe Signer 2");
  }
  const cap = maxHotWalletMicro(opts.hostingMonthlyMicro);
  if (opts.hotWalletBalanceMicro > cap) {
    errors.push(`ops hot wallet balance (${formatUsd(opts.hotWalletBalanceMicro)} USDC) exceeds 1.25 * H cap (${formatUsd(cap)} USDC)`);
  }
  return { ok: errors.length === 0, errors };
}

export interface PaymentIntent {
  id: string;
  payeeId: string;
  to: string;
  usdcContract: string;
  chainId: number;
  amountMicro: string;
  invoiceHash: string;
  calldata: string;
}

export interface BaseTxBroadcaster {
  sendTransfer(intent: PaymentIntent): Promise<{ txHash: string }>;
}

interface PendingIntentsStore {
  v: 1;
  intents: Record<string, PaymentIntent>;
}

function loadPendingIntents(path: string): PendingIntentsStore {
  const raw = readJson(path);
  if (raw === undefined) return { v: 1, intents: {} };
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.intents)) throw new Error("pending payment intents store is corrupt");
  return raw as unknown as PendingIntentsStore;
}

export type ExecutePaymentOutcome =
  | { status: "executed"; txHash: string; intent: PaymentIntent }
  | { status: "queued"; itemId: string; executesAt: number; intent: PaymentIntent; xNotice: string }
  | { status: "refused"; reason: string; detail: string };

export class BaseUsdcExecutor {
  private readonly now: () => number;

  constructor(
    private readonly opts: {
      chainId: number;
      usdcContract: string;
      intentsPath: string;
      spendGuard: SpendGuard;
      vetoQueue: VetoQueue;
      broadcaster: BaseTxBroadcaster;
      auditLog: AuditLog;
      now?: () => number;
    },
  ) {
    this.now = opts.now ?? Date.now;
  }

  /** Evaluates a typed PaymentRequest through SpendGuard and either queues it (48h) or executes it. */
  async requestPayment(req: PaymentRequest, ctx: SpendContext): Promise<ExecutePaymentOutcome> {
    const decision = this.opts.spendGuard.authorize(req, ctx);
    if (!decision.allowed) {
      this.opts.auditLog.append("payment_refused", { payee_id: req.payeeId, amount_micro: req.amountMicro.toString(), reason: decision.reason } as AuditData);
      return { status: "refused", reason: decision.reason, detail: decision.detail };
    }

    const now = this.now();
    const id = `pay-${decision.payee.id}-${req.periodMonth}-${now}`;
    const intent: PaymentIntent = {
      id,
      payeeId: decision.payee.id,
      to: decision.payee.address,
      usdcContract: this.opts.usdcContract,
      chainId: this.opts.chainId,
      amountMicro: decision.amountMicro.toString(),
      invoiceHash: decision.invoiceHash,
      calldata: encodeErc20Transfer(decision.payee.address, decision.amountMicro),
    };

    if (decision.needsVetoWindow) {
      const digest = payloadDigest({
        payeeId: intent.payeeId,
        to: intent.to.toLowerCase(),
        amountMicro: intent.amountMicro,
        invoiceHash: intent.invoiceHash,
      });
      const item = this.opts.vetoQueue.enqueue({
        id,
        kind: "payment",
        summary: `${decision.payee.label} ${formatUsd(decision.amountMicro)} USDC`,
        digest,
        windowMs: decision.vetoWindowMs,
      });
      const store = loadPendingIntents(this.opts.intentsPath);
      writeAtomic(this.opts.intentsPath, JSON.stringify({ v: 1, intents: { ...store.intents, [id]: intent } }, null, 2) + "\n");
      const xNotice = formatVetoNotice(item);
      this.opts.auditLog.append("payment_queued", {
        item_id: id,
        payee_id: intent.payeeId,
        amount_micro: intent.amountMicro,
        invoice_hash: intent.invoiceHash,
        executes_at: item.executesAt,
      } as AuditData);
      return { status: "queued", itemId: id, executesAt: item.executesAt, intent, xNotice };
    }

    const { txHash } = await this.opts.broadcaster.sendTransfer(intent);
    this.opts.auditLog.append("payment_executed", {
      item_id: id,
      payee_id: intent.payeeId,
      to: intent.to.toLowerCase(),
      amount_micro: intent.amountMicro,
      invoice_hash: intent.invoiceHash,
      tx_hash: txHash,
    } as AuditData);
    return { status: "executed", txHash, intent };
  }

  /** Broadcasts any queued payments whose 48h veto window elapsed without owner veto or halt. */
  async flushReady(opts: { halted: boolean }): Promise<ExecutePaymentOutcome[]> {
    if (opts.halted) return [];
    const store = loadPendingIntents(this.opts.intentsPath);
    const out: ExecutePaymentOutcome[] = [];

    for (const item of this.opts.vetoQueue.ready({ halted: opts.halted })) {
      if (item.kind !== "payment") continue;
      const intent = store.intents[item.id];
      if (!intent) continue;
      const { txHash } = await this.opts.broadcaster.sendTransfer(intent);
      this.opts.vetoQueue.markExecuted(item.id, { halted: opts.halted });
      delete store.intents[item.id];
      writeAtomic(this.opts.intentsPath, JSON.stringify(store, null, 2) + "\n");
      this.opts.auditLog.append("payment_executed", {
        item_id: item.id,
        payee_id: intent.payeeId,
        to: intent.to.toLowerCase(),
        amount_micro: intent.amountMicro,
        invoice_hash: intent.invoiceHash,
        tx_hash: txHash,
      } as AuditData);
      out.push({ status: "executed", txHash, intent });
    }
    return out;
  }
}
