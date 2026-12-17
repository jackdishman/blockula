/** Autonomous Blockula: Phase 0 (shadow) through Phase 3 policy, control, and co-governance engine. See README.md and docs/AUTONOMY.md. */
export { AUDIT_GENESIS, AuditLog, canonical, entryHash, parseLog, verifyEntries, verifyLog, type AuditEntry } from "./audit.js";
export { DisagreeError, RpcError, httpRpc, readBalance, type BalanceReading, type BaseRpc } from "./base.js";
export {
  BaseUsdcExecutor,
  ERC20_TRANSFER_SELECTOR,
  encodeErc20Transfer,
  validateHotWalletIsolation,
  type BaseTxBroadcaster,
  type ExecutePaymentOutcome,
  type PaymentIntent,
} from "./base-tx.js";
export { applyHysteresis, billQueue, computeBudget, hostingMonthly, loadObligations, nextDue, openrouterBudget, parseObligations, rawMode, type Bill, type Budget, type BudgetState, type Mode, type Obligation } from "./budget.js";
export {
  CONFIG_TIMELOCK_MS,
  CONTROL_DOMAIN,
  ConfigTimelock,
  HEARTBEAT_MAX_AGE_MS,
  PAYEE_CHANGE_TIMELOCK_MS,
  PAYMENT_VETO_MS,
  POST_VETO_MS,
  VetoQueue,
  capModeByHeartbeat,
  checkHaltFile,
  checkHeartbeat,
  controlMessage,
  ed25519KeyId,
  generateControlKeypair,
  payloadDigest,
  signEnvelope,
  verifyEd25519,
  verifyEnvelope,
  type ConfigChangeKind,
  type ConfigTimelockState,
  type ControlKey,
  type ControlVerifier,
  type HaltStatus,
  type HeartbeatStatus,
  type PendingConfig,
  type SignedEnvelope,
  type VetoItem,
  type VetoItemKind,
  type VetoItemStatus,
} from "./control.js";
export { collectDonorPreferences, parseDonorPreferenceMemo, type DonorAccountRecord, type RawPreferenceMemoRecord } from "./donor-prefs.js";
export { buildDraftPrompt, draftWithReceipt, parseModelDraft, type ModelCallResult, type ModelCaller, type ModelDraftOutcome } from "./drafter.js";
export { buildDrafts, type Claim, type Draft } from "./drafts.js";
export { FactChecker, type FactCheckResult } from "./factcheck.js";
export { buildFactPack, httpNode, type FactPack, type NodeClient } from "./facts.js";
export { formatMoonReviewBody, httpGitHubClient, type GitHubClient, type GitHubPrSummary } from "./github.js";
export {
  DONOR_PREFERENCE_COOLDOWN_MS,
  DONOR_PREFERENCE_TTL_MS,
  HOST_LIMITS,
  M2_MAX_LINES,
  M2_VETO_WINDOW_MS,
  buildMoonReviewPrompt,
  checkHostAccessGates,
  donorMilliWeight,
  donorScoresByCandidate,
  evaluatePrGate,
  isHumanOnlyPath,
  isM2AutoMergePath,
  normalizeRepoFile,
  rankCandidates,
  reviewWithMoon,
  scoreCandidate,
  type BatSubmission,
  type CandidateFeature,
  type DonorPreference,
  type HostAccessCheck,
  type HostAccessMetrics,
  type HostGateId,
  type MergePhase,
  type MoonDecision,
  type MoonReviewOutcome,
  type MoonVerdict,
  type PrGateOutcome,
  type RiskTier,
  type ScoredCandidate,
} from "./governance.js";
export { balanceExcessFang, checkAwardHunt, checkCreateHunt, type HuntDecision, type HuntRefusalReason } from "./hunt-guard.js";
export { CODE_HUNT_PHASE_CEILING, HuntExecutor, type HuntChainClient, type HuntExecOutcome } from "./hunts.js";
export { closerSimilarity, lint, weightedLength, type RuleId, type Violation } from "./linter.js";
export {
  AGENT_PERSONAS,
  AgentMemoryStore,
  initialAgentMemory,
  starterSkills,
  type AgentIdentity,
  type AgentMemoryState,
  type AgentPersona,
  type AgentSkill,
  type JournalEntry,
  type LearnedLesson,
} from "./memory.js";
export { formatUsd, parseUsd } from "./money.js";
export {
  TREASURY_MIGRATION_FILES,
  checkMultisigReadiness,
  loadMultisigPlan,
  parseMultisigPlan,
  type MultisigPlanRecord,
  type MultisigReadiness,
  type MultisigSignerRecord,
} from "./multisig-plan.js";
export { DEFAULT_OPENROUTER_URL, MAX_PROMPT_BYTES, checkInferenceUrl, cleanModelText, createOpenRouterCaller, type OpenRouterOptions } from "./openrouter.js";
export { DELETE_PAUSE_MS, P2_VETO_MS, PostingCoordinator, RELEASE_COOLDOWN_MS, httpXClient, type PosterState, type PostingPhase, type QueuePostOutcome, type XApiClient } from "./poster.js";
export {
  ALLOWED_CATEGORIES,
  ALLOWED_OBJECTIVES,
  buildQuarantinePrompt,
  parseQuarantinedSchema,
  quarantineReadItem,
  sanitizeRawForReader,
  type ItemCategory,
  type ObjectiveTag,
  type QuarantineOutcome,
  type QuarantinedSchema,
  type RawItemKind,
  type RawUntrustedItem,
} from "./quarantine.js";
export { RECEIPT_DOMAIN, checkReceipt, decimalText, makeReceipt, receiptDigest, receiptPreimage, sha256Json, sha256Text, verifyReceipt, type InferenceReceipt, type Json, type ReceiptCheck, type ReceiptMismatch, type ReceiptSignature } from "./receipt.js";
export {
  checkPhaseExit,
  checkPostingExit,
  initialRolloutState,
  loadRolloutState,
  recordIncident,
  saveRolloutState,
  trackRunwayMode,
  type AutonomyPhase,
  type ExitCheck,
  type RolloutState,
} from "./rollout.js";
export { markPosted, parseAutonomyConfig, runShadow, type ShadowReport } from "./shadow.js";
export {
  CODE_SPEND_PHASE_CEILING,
  LARGE_SPEND_VETO_THRESHOLD_MICRO,
  MAX_DAILY_MICRO,
  MAX_PAYMENT_MICRO,
  SpendGuard,
  initSpendCounters,
  maxHotWalletMicro,
  monthlySpendCapMicro,
  parseSpenderConfig,
  perPaymentCapMicro,
  type PaymentRequest,
  type PinnedPayee,
  type SpendContext,
  type SpendDecision,
  type SpendGuardOptions,
  type SpendRefusalReason,
  type SpenderConfig,
} from "./spender.js";
export { renderWatchdogStatus, runWatchdog, type WatchdogReport } from "./watchdog.js";
export {
  EXTERNAL_AGENT_HANDOFF_PROMPT,
  MAX_ACTIVE_CLAIMS_PER_AGENT,
  MAX_LEASE_RENEWALS,
  TASK_LEASE_MS,
  TaskBoard,
  renderTaskBoardMarkdown,
  renderTaskHandoffPrompt,
  type TaskClaim,
  type TaskDifficulty,
  type TaskSpec,
  type TaskStatus,
} from "./task-board.js";
export { renderWeeklyReport, runWeeklyCycle, type WeeklyReport } from "./weekly.js";
export {
  X_CONTROL_PREFIX,
  applyXControlPosts,
  formatVetoNotice,
  formatWatchdogAlert,
  makeXControlToken,
  parseAndVerifyXControlPost,
  type AppliedXControlSummary,
  type ParsedXControl,
  type XControlPayload,
  type XPost,
} from "./x-control.js";
export { CODE_PHASE_CEILING, XGuard, initCounters, parseXGuardConfig, type Decision, type RefusalReason } from "./xguard.js";
