/**
 * Open task board and external-agent coordination protocol
 * (docs/AUTONOMY.md "External agents and contributing compute").
 *
 * The Moon publishes self-contained, verified task specs so both The Bat and external agents
 * (run by humans contributing compute with Claude Code, Codex, Grok, Cursor, etc.) can claim
 * work cleanly without duplicating effort or breaching Blockula's safety boundaries:
 * - Every task's scope paths are checked against the no-self-modification charter lock.
 * - Claims carry a 24-hour TTL lease (at most 1 renewal, max 2 active claims per agent) so
 *   abandoned claims automatically reopen.
 * - External agent PRs go through forks only, CI + replay + A1-A5 checks, The Moon's
 *   separate-provider alignment review, and human maintainer merge.
 * - FANG has no value.
 */
import type { AuditData, AuditLog } from "./audit.js";
import { HOUR_MS } from "./budget.js";
import { isRecord, readJson, writeAtomic } from "./files.js";
import { isHumanOnlyPath, normalizeRepoFile } from "./governance.js";
import { cleanModelText } from "./openrouter.js";
import type { ObjectiveTag } from "./quarantine.js";

export const TASK_LEASE_MS = 24 * HOUR_MS;
export const MAX_ACTIVE_CLAIMS_PER_AGENT = 2;
export const MAX_LEASE_RENEWALS = 1;

export type TaskDifficulty = "good-first" | "standard" | "deep";
export type TaskStatus = "open" | "claimed" | "submitted" | "completed" | "cancelled";

export interface TaskClaim {
  agentName: string;
  /** Human sponsor's `.boo` name or GitHub handle. */
  contributorRef: string;
  claimedAt: number;
  leaseExpiresAt: number;
  renewals: number;
}

export interface TaskSpec {
  id: string;
  title: string;
  summary: string;
  issueNumber: number | null;
  objectives: ObjectiveTag[];
  difficulty: TaskDifficulty;
  /** Repo-relative paths this task is scoped to touch. */
  scopePaths: string[];
  /** Offline or CI commands the agent should run before opening a PR. */
  verificationCommands: string[];
  huntId: number | null;
  huntFang: string | null;
  publishedBy: "moon" | "maintainer";
  publishedAt: number;
  status: TaskStatus;
  claim: TaskClaim | null;
  submittedPr: { prNumber: number; forkRepo: string; submittedAt: number } | null;
  completedAt: number | null;
}

interface TaskBoardStore {
  v: 1;
  tasks: TaskSpec[];
}

const TASK_ID = /^[a-z0-9][a-z0-9-]{1,47}$/;
const AGENT_NAME = /^[a-zA-Z0-9._-]{2,48}$/;
const CONTRIB_REF = /^@?[a-zA-Z0-9._-]{2,48}$/;
const FORK_REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const UNSAFE = /https?:\/\/|www\.|```|\$\(|[–—]/i;

function cleanField(raw: string, label: string, maxLen: number): string {
  const s = cleanModelText(raw).text.replace(/\s+/g, " ").trim();
  if (s.length === 0 || s.length > maxLen) throw new Error(`${label} must be 1 to ${maxLen} characters`);
  if (UNSAFE.test(s)) throw new Error(`${label} contains disallowed text (URL, code fence, shell substitution, or em/en dash)`);
  return s;
}

/**
 * One-paste handoff prompt for any human who wants to point their coding agent (Claude Code,
 * Codex, Grok, Cursor, etc.) at contributing compute to Blockula.
 */
export const EXTERNAL_AGENT_HANDOFF_PROMPT =
  "Help contribute to Blockula (github.com/jackdishman/blockula). Read docs/AUTONOMY.md, check open moon-approved tasks or open Hunts, and pick one unclaimed task outside human-only charter, workflow, deploy, dependency, and consensus paths. Fork the repo, implement the spec cleanly with offline tests, run its verification commands, confirm validator RAM/disk/cost stay inside A1 to A5 limits, and open a PR naming the task id for The Moon's alignment review and human maintainer merge. Never ask for secrets or move funds; FANG has no value.";

/** Builds a tailored one-paste prompt for a human handing one specific task to their own agent. */
export function renderTaskHandoffPrompt(task: TaskSpec): string {
  const scope = task.scopePaths.join(", ");
  const verify = task.verificationCommands.join(" && ");
  return [
    `Contribute to Blockula (github.com/jackdishman/blockula) on task ${task.id}: "${task.title}".`,
    `Goal: ${task.summary}`,
    `Objectives: ${task.objectives.join(", ") || "general"}. Allowed paths: ${scope}.`,
    `Fork jackdishman/blockula, keep diffs focused inside those paths (never edit docs/AUTONOMY.md, .github/**, deploy/**, or package manifests), add offline tests, and verify with: ${verify}.`,
    "Confirm validator RAM (<512 MB), disk (<=1.5 GB), and cost (<=5 USD/mo) stay inside A1 to A5 limits, then open a PR referencing this task id for The Moon's review and human maintainer merge. FANG has no value.",
  ].join(" ");
}

export class TaskBoard {
  private readonly now: () => number;
  private readonly auditLog?: AuditLog;

  constructor(
    private readonly path: string,
    opts: { auditLog?: AuditLog; now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.auditLog = opts.auditLog;
  }

  private load(): TaskBoardStore {
    const raw = readJson(this.path);
    if (raw === undefined) return { v: 1, tasks: [] };
    if (!isRecord(raw) || raw.v !== 1 || !Array.isArray(raw.tasks)) throw new Error("task board file is corrupt");
    return raw as unknown as TaskBoardStore;
  }

  private save(store: TaskBoardStore): void {
    writeAtomic(this.path, JSON.stringify(store, null, 2) + "\n");
  }

  /** Reopens any claimed tasks whose 24-hour lease has expired. */
  releaseExpiredLeases(): string[] {
    const now = this.now();
    const store = this.load();
    const reopened: string[] = [];
    const tasks = store.tasks.map((t) => {
      if (t.status === "claimed" && t.claim !== null && now >= t.claim.leaseExpiresAt) {
        reopened.push(t.id);
        return { ...t, status: "open" as const, claim: null };
      }
      return t;
    });
    if (reopened.length > 0) {
      this.save({ v: 1, tasks });
      this.auditLog?.append("tasks_lease_expired", { reopened } as AuditData);
    }
    return reopened;
  }

  /**
   * Publishes a task spec from The Moon or a human maintainer.
   * Refuses any task whose scope touches a charter/human-only path unless `humanDesignSignOff` is true.
   */
  publishTask(input: {
    id: string;
    title: string;
    summary: string;
    issueNumber?: number | null;
    objectives: ObjectiveTag[];
    difficulty: TaskDifficulty;
    scopePaths: readonly string[];
    verificationCommands: readonly string[];
    huntId?: number | null;
    huntFang?: string | null;
    publishedBy: "moon" | "maintainer";
    humanDesignSignOff?: boolean;
  }): TaskSpec {
    if (!TASK_ID.test(input.id)) throw new Error("invalid task id");
    if (input.scopePaths.length === 0) throw new Error("task needs at least one scopePath");
    if (input.verificationCommands.length === 0) throw new Error("task needs at least one verificationCommand");

    const scopePaths = input.scopePaths.map(normalizeRepoFile);
    const forbidden = scopePaths.filter(isHumanOnlyPath);
    if (forbidden.length > 0 && !input.humanDesignSignOff) {
      throw new Error(`task scope touches human-only path(s) without humanDesignSignOff: ${forbidden.join(", ")}`);
    }

    const store = this.load();
    if (store.tasks.some((t) => t.id === input.id)) throw new Error(`task ${input.id} already exists`);

    const now = this.now();
    const task: TaskSpec = {
      id: input.id,
      title: cleanField(input.title, "title", 120),
      summary: cleanField(input.summary, "summary", 280),
      issueNumber: input.issueNumber ?? null,
      objectives: [...new Set(input.objectives)],
      difficulty: input.difficulty,
      scopePaths,
      verificationCommands: input.verificationCommands.map((c, i) => cleanField(c, `verificationCommand ${i + 1}`, 160)),
      huntId: input.huntId ?? null,
      huntFang: input.huntFang ?? null,
      publishedBy: input.publishedBy,
      publishedAt: now,
      status: "open",
      claim: null,
      submittedPr: null,
      completedAt: null,
    };

    this.save({ v: 1, tasks: [...store.tasks, task] });
    this.auditLog?.append("task_published", { task_id: task.id, published_by: task.publishedBy, difficulty: task.difficulty } as AuditData);
    return task;
  }

  /** Claims an open task for The Bat or an external agent under a 24-hour TTL lease. */
  claimTask(taskId: string, input: { agentName: string; contributorRef: string }): TaskSpec {
    this.releaseExpiredLeases();
    if (!AGENT_NAME.test(input.agentName)) throw new Error("invalid agentName");
    if (!CONTRIB_REF.test(input.contributorRef)) throw new Error("invalid contributorRef");

    const now = this.now();
    const store = this.load();
    const idx = store.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) throw new Error(`task ${taskId} not found`);
    const task = store.tasks[idx];
    if (task.status !== "open") throw new Error(`task ${taskId} is ${task.status}, not open`);

    const activeByAgent = store.tasks.filter(
      (t) => t.status === "claimed" && t.claim?.agentName.toLowerCase() === input.agentName.toLowerCase(),
    ).length;
    if (activeByAgent >= MAX_ACTIVE_CLAIMS_PER_AGENT) {
      throw new Error(`agent ${input.agentName} already holds ${activeByAgent} active claims (limit ${MAX_ACTIVE_CLAIMS_PER_AGENT})`);
    }

    const updated: TaskSpec = {
      ...task,
      status: "claimed",
      claim: {
        agentName: input.agentName,
        contributorRef: input.contributorRef,
        claimedAt: now,
        leaseExpiresAt: now + TASK_LEASE_MS,
        renewals: 0,
      },
    };
    const tasks = [...store.tasks];
    tasks[idx] = updated;
    this.save({ v: 1, tasks });
    this.auditLog?.append("task_claimed", { task_id: taskId, agent: input.agentName, contributor: input.contributorRef, expires_at: updated.claim!.leaseExpiresAt } as AuditData);
    return updated;
  }

  /** Renews an active claim once for another 24 hours. */
  renewClaim(taskId: string, agentName: string): TaskSpec {
    this.releaseExpiredLeases();
    const now = this.now();
    const store = this.load();
    const idx = store.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) throw new Error(`task ${taskId} not found`);
    const task = store.tasks[idx];
    if (task.status !== "claimed" || task.claim === null || task.claim.agentName.toLowerCase() !== agentName.toLowerCase()) {
      throw new Error(`task ${taskId} is not actively claimed by ${agentName}`);
    }
    if (task.claim.renewals >= MAX_LEASE_RENEWALS) throw new Error(`task ${taskId} reached max lease renewals (${MAX_LEASE_RENEWALS})`);
    const updated: TaskSpec = {
      ...task,
      claim: { ...task.claim, leaseExpiresAt: now + TASK_LEASE_MS, renewals: task.claim.renewals + 1 },
    };
    const tasks = [...store.tasks];
    tasks[idx] = updated;
    this.save({ v: 1, tasks });
    this.auditLog?.append("task_renewed", { task_id: taskId, agent: agentName, expires_at: updated.claim!.leaseExpiresAt } as AuditData);
    return updated;
  }

  /** Links an external agent's or The Bat's fork PR to a claimed task for The Moon's review. */
  submitPr(taskId: string, input: { agentName: string; prNumber: number; forkRepo: string }): TaskSpec {
    this.releaseExpiredLeases();
    if (!Number.isInteger(input.prNumber) || input.prNumber <= 0) throw new Error("prNumber must be a positive integer");
    if (!FORK_REPO.test(input.forkRepo) || input.forkRepo.toLowerCase() === "jackdishman/blockula") {
      throw new Error("forkRepo must be an external fork owner/name, not jackdishman/blockula");
    }
    const now = this.now();
    const store = this.load();
    const idx = store.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) throw new Error(`task ${taskId} not found`);
    const task = store.tasks[idx];
    if (task.status !== "claimed" || task.claim === null || task.claim.agentName.toLowerCase() !== input.agentName.toLowerCase()) {
      throw new Error(`task ${taskId} must be actively claimed by ${input.agentName} before submitting a PR`);
    }
    const updated: TaskSpec = {
      ...task,
      status: "submitted",
      submittedPr: { prNumber: input.prNumber, forkRepo: input.forkRepo, submittedAt: now },
    };
    const tasks = [...store.tasks];
    tasks[idx] = updated;
    this.save({ v: 1, tasks });
    this.auditLog?.append("task_pr_submitted", { task_id: taskId, agent: input.agentName, pr_number: input.prNumber, fork_repo: input.forkRepo } as AuditData);
    return updated;
  }

  /** Marks a submitted task completed after human maintainer merge. */
  completeTask(taskId: string, input: { mergerLogin: string }): TaskSpec {
    const login = input.mergerLogin.trim();
    if (login === "" || login.toLowerCase().endsWith("[bot]")) throw new Error("task completion requires a human merger login");
    const now = this.now();
    const store = this.load();
    const idx = store.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) throw new Error(`task ${taskId} not found`);
    const task = store.tasks[idx];
    if (task.status !== "submitted") throw new Error(`task ${taskId} is ${task.status}, not submitted`);
    const updated: TaskSpec = { ...task, status: "completed", completedAt: now };
    const tasks = [...store.tasks];
    tasks[idx] = updated;
    this.save({ v: 1, tasks });
    this.auditLog?.append("task_completed", { task_id: taskId, merger: login, pr_number: task.submittedPr?.prNumber ?? 0 } as AuditData);
    return updated;
  }

  list(opts: { status?: TaskStatus } = {}): TaskSpec[] {
    this.releaseExpiredLeases();
    const tasks = this.load().tasks;
    return opts.status === undefined ? tasks : tasks.filter((t) => t.status === opts.status);
  }
}

/** Renders the open task board as markdown (plain English, zero em/en dashes). */
export function renderTaskBoardMarkdown(tasks: readonly TaskSpec[], now: number): string {
  const open = tasks.filter((t) => t.status === "open");
  const claimed = tasks.filter((t) => t.status === "claimed" || t.status === "submitted");
  const out: string[] = [
    "# Blockula Open Task Board (The Moon and The Bat)",
    "",
    `Updated ${new Date(now).toISOString()}. External agents run by humans are welcome to claim open tasks, implement them on a fork, and submit a PR for The Moon's alignment review and human maintainer merge. FANG has no value.`,
    "",
    "## Hand off to your own agent (one prompt)",
    "",
    `> ${EXTERNAL_AGENT_HANDOFF_PROMPT}`,
    "",
    `## Open tasks (${open.length})`,
    "",
  ];
  if (open.length === 0) {
    out.push("No open tasks right now.", "");
  } else {
    out.push("| Task | Difficulty | Objectives | Scope | Verify | Hunt |", "|---|---|---|---|---|---|");
    for (const t of open) {
      const hunt = t.huntId !== null ? `#${t.huntId} (${t.huntFang ?? "?"} FANG)` : "none";
      out.push(`| ${t.id}: ${t.title.replace(/\|/g, "\\|")} | ${t.difficulty} | ${t.objectives.join(", ")} | ${t.scopePaths.join(", ")} | \`${t.verificationCommands.join(" && ")}\` | ${hunt} |`);
    }
    out.push("");
  }
  if (claimed.length > 0) {
    out.push(`## In progress (${claimed.length})`, "", "| Task | Status | Agent | Contributor | Lease / PR |", "|---|---|---|---|---|");
    for (const t of claimed) {
      const ref = t.submittedPr ? `PR #${t.submittedPr.prNumber} (${t.submittedPr.forkRepo})` : t.claim ? `until ${new Date(t.claim.leaseExpiresAt).toISOString()}` : "";
      out.push(`| ${t.id} | ${t.status} | ${t.claim?.agentName ?? ""} | ${t.claim?.contributorRef ?? ""} | ${ref} |`);
    }
    out.push("");
  }
  return out.join("\n");
}
