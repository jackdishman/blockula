/**
 * 2-of-3 treasury and Blockula shared-account readiness checker (docs/AUTONOMY.md "A 2-of-3 treasury").
 *
 * Reads `config/multisig.json`, checks whether all 3 Base Safe signers and 3 Blockula owner keys
 * are populated and distinct, enforces hot-wallet isolation (Signer 2 != VM B ops hot wallet),
 * and prints the exact offline setup and treasury-migration checklist once ready.
 */
import { isRecord, readJson } from "./files.js";

const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const KEY_ID = /^[0-9a-f]{64}$/;

/** Files that hold the Base USDC treasury address and must be updated together when migrating to a Safe. */
export const TREASURY_MIGRATION_FILES = [
  "services/autonomy/config/autonomy.json",
  "services/donations/src/config.ts",
  "deploy/donations/donations.json",
  "docs/DONATIONS.md",
  "docs/AUTONOMY.md",
  "web/lib/donations.ts",
] as const;

export interface MultisigSignerRecord {
  id: number;
  holder: string;
  status: string;
  blockula: { name?: string | null; account?: string | null; owner_key_id?: string | null } | null;
  base_signer_address: string | null;
}

export interface MultisigPlanRecord {
  v: 1;
  planned: boolean;
  created_onchain: boolean;
  threshold: number;
  signers: MultisigSignerRecord[];
}

export interface MultisigReadiness {
  threshold: number;
  baseReady: boolean;
  blockulaReady: boolean;
  baseMissing: string[];
  blockulaMissing: string[];
  migrationFiles: readonly string[];
}

export function parseMultisigPlan(raw: unknown): MultisigPlanRecord {
  if (!isRecord(raw) || raw.v !== 1 || typeof raw.threshold !== "number" || !Array.isArray(raw.signers)) {
    throw new Error("multisig.json must be {\"v\":1,\"threshold\":2,\"signers\":[…]}");
  }
  return raw as unknown as MultisigPlanRecord;
}

/** Evaluates readiness of `config/multisig.json` for Base Safe 2-of-3 and Blockula native 2-of-3. */
export function checkMultisigReadiness(
  plan: MultisigPlanRecord,
  opts: { opsHotWalletAddress?: string | null } = {},
): MultisigReadiness {
  const baseMissing: string[] = [];
  const blockulaMissing: string[] = [];

  if (plan.threshold !== 2 || plan.signers.length !== 3) {
    baseMissing.push(`expected 2-of-3 (got ${plan.threshold}-of-${plan.signers.length})`);
    blockulaMissing.push(`expected 2-of-3 (got ${plan.threshold}-of-${plan.signers.length})`);
  }

  const seenBase = new Set<string>();
  const seenKeys = new Set<string>();

  for (const s of plan.signers) {
    const label = `signer ${s.id} (${s.holder})`;
    const addr = s.base_signer_address;
    if (typeof addr !== "string" || !EVM_ADDR.test(addr) || addr.toLowerCase() === ZERO_ADDR) {
      baseMissing.push(`${label}: missing valid Base signer address`);
    } else {
      const lower = addr.toLowerCase();
      if (seenBase.has(lower)) baseMissing.push(`${label}: duplicate Base signer address`);
      seenBase.add(lower);
      if (s.id === 2 && opts.opsHotWalletAddress && lower === opts.opsHotWalletAddress.toLowerCase()) {
        baseMissing.push(`${label}: Safe Signer 2 must be isolated from VM B ops hot wallet`);
      }
    }

    const keyId = s.blockula?.owner_key_id;
    if (typeof keyId !== "string" || !KEY_ID.test(keyId)) {
      blockulaMissing.push(`${label}: missing Blockula ML-DSA-65 owner_key_id`);
    } else {
      if (seenKeys.has(keyId)) blockulaMissing.push(`${label}: duplicate Blockula owner_key_id`);
      seenKeys.add(keyId);
    }
  }

  return {
    threshold: plan.threshold,
    baseReady: baseMissing.length === 0,
    blockulaReady: blockulaMissing.length === 0,
    baseMissing,
    blockulaMissing,
    migrationFiles: TREASURY_MIGRATION_FILES,
  };
}

export function loadMultisigPlan(path: string): MultisigPlanRecord {
  const raw = readJson(path);
  if (raw === undefined) throw new Error(`multisig plan (${path}) is missing`);
  return parseMultisigPlan(raw);
}
