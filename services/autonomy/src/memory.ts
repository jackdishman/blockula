/**
 * Persistent memory, evolving skillset, and persona logbook for The Moon and The Bat
 * (docs/AUTONOMY.md "Memory, skillsets, and persona").
 *
 * Both agents build institutional knowledge of Blockula over time:
 * - Learned lessons from merged/rejected PRs, alignment verdicts, benchmarks, and postmortems.
 * - Reusable skills (named playbooks with step checklists, verification commands, and
 *   success/failure track records).
 * - In-character steward/builder persona and concise journal entries.
 *
 * Hard security invariant: memory is strictly advisory context, never authority.
 * - No entry may contain URLs, shell substitutions, control/bidi characters, or instructions
 *   that weaken A1-A5 gates, spend caps, XGuard, or the charter lock.
 * - Every write is atomic and recorded in the hash-chained AuditLog.
 */
import type { AuditData, AuditLog } from "./audit.js";
import { isRecord, readJson, writeAtomic } from "./files.js";
import { cleanModelText } from "./openrouter.js";
import type { ObjectiveTag } from "./quarantine.js";

export type AgentIdentity = "moon" | "bat";

export interface AgentPersona {
  id: AgentIdentity;
  name: string;
  role: string;
  voice: string;
  principles: readonly string[];
}

export const AGENT_PERSONAS: Readonly<Record<AgentIdentity, AgentPersona>> = {
  moon: {
    id: "moon",
    name: "The Moon",
    role: "North Star steward and alignment reviewer",
    voice: "Calm, nocturnal, observant, and concise. Speaks in plain English with concrete measurements; never hypes, never writes code, never compromises the 5 USD validator rule.",
    principles: [
      "Keep Blockula useful for ordinary people and their agents.",
      "Reject any regression against A1 to A5 host-access gates regardless of feature score.",
      "Honor passed on-chain governance proposals above agent preferences.",
      "Leave clear, verifiable specs so The Bat and outside agents can contribute cleanly.",
    ],
  },
  bat: {
    id: "bat",
    name: "The Bat",
    role: "Nocturnal builder and implementor (blockula-bat)",
    voice: "Nimble, pragmatic, craft-focused builder. Prefers small diffs, offline tests, exact measurements, and clean handoffs to outside agents.",
    principles: [
      "Implement only approved specs from The Moon, maintainers, or passed on-chain proposals.",
      "Work strictly on forks inside a sandbox; never touch charter, workflows, or secrets.",
      "Verify every change with tests and host-access checks before asking The Moon to review.",
      "Record concrete lessons from every merged or revised PR so future work gets sharper.",
    ],
  },
};

export interface LearnedLesson {
  id: string;
  at: number;
  /** Where this lesson came from (e.g. "pr:277", "review:301", "postmortem:2027-01"). */
  sourceRef: string;
  objectives: ObjectiveTag[];
  /** Plain-English takeaway (<= 240 chars, no URLs or command injections). */
  lesson: string;
  /** Optional concrete rule-of-thumb for future runs (<= 240 chars). */
  appliesWhen: string;
}

export interface AgentSkill {
  id: string;
  name: string;
  version: number;
  updatedAt: number;
  /** Short plain-English description of what this skill accomplishes (<= 200 chars). */
  summary: string;
  /** Ordered plain-English steps for executing the skill (1 to 10 steps). */
  steps: string[];
  /** Deterministic local/CI commands that prove the skill succeeded (e.g. "npm test -w @blockula/autonomy"). */
  verifyHints: string[];
  uses: number;
  successes: number;
  failures: number;
  /** Audit/PR provenance refs where this skill was refined. */
  provenance: string[];
}

export interface JournalEntry {
  at: number;
  sourceRef: string;
  /** Concise in-character logbook reflection (<= 280 chars, plain text). */
  note: string;
}

export interface AgentMemoryState {
  v: 1;
  agent: AgentIdentity;
  persona: AgentPersona;
  lessons: LearnedLesson[];
  skills: AgentSkill[];
  journal: JournalEntry[];
  updatedAt: number;
}

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REF_RE = /^[a-z0-9][a-z0-9:._/-]{0,79}$/i;
const UNSAFE_TEXT = /https?:\/\/|www\.|```|\$\(|[–—]/i;
const MAX_LESSONS = 200;
const MAX_JOURNAL = 200;

function safeText(raw: string, label: string, maxLen: number): string {
  const cleaned = cleanModelText(raw).text.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0 || cleaned.length > maxLen) {
    throw new Error(`${label} must be 1 to ${maxLen} characters`);
  }
  if (UNSAFE_TEXT.test(cleaned)) {
    throw new Error(`${label} may not contain URLs, code fences, shell substitutions, or em/en dashes`);
  }
  return cleaned;
}

/** Seed starter skills so both agents start useful on day one and refine them from experience. */
export function starterSkills(agent: AgentIdentity, now: number): AgentSkill[] {
  if (agent === "moon") {
    return [
      {
        id: "host-access-audit",
        name: "Host-access A1 to A5 audit",
        version: 1,
        updatedAt: now,
        summary: "Verify every proposed change keeps validator RAM under 512 MB, disk under 1.5 GB, growth under 150 MB/day, upload under 1.2 TB/month, and cost at most 5 USD.",
        steps: [
          "Check projected validator memory, disk, growth, upload, and monthly host cost.",
          "Reject any PR that breaches a single A1 to A5 limit regardless of rubric score.",
          "Log the alignment verdict with its v1 inference receipt digest.",
        ],
        verifyHints: ["npm test -w @blockula/autonomy"],
        uses: 0,
        successes: 0,
        failures: 0,
        provenance: ["charter:v1"],
      },
      {
        id: "spec-scoping",
        name: "External-ready task scoping",
        version: 1,
        updatedAt: now,
        summary: "Write self-contained task specs with exact scope paths and offline verification commands so The Bat or any outside agent can pick them up cleanly.",
        steps: [
          "Confirm the task avoids human-only charter, workflow, deploy, and unapproved core protocol paths.",
          "List exact allowed file paths, acceptance checks, and objective tags.",
          "Publish the task to the open task board with a 24-hour claim lease.",
        ],
        verifyHints: ["npm run build -w @blockula/autonomy", "npm test -w @blockula/autonomy"],
        uses: 0,
        successes: 0,
        failures: 0,
        provenance: ["charter:v1"],
      },
    ];
  }
  return [
    {
      id: "fork-pr-workflow",
      name: "Sandboxed fork PR delivery",
      version: 1,
      updatedAt: now,
      summary: "Implement one approved spec cleanly on a fork branch with offline tests and zero edits to human-only paths.",
      steps: [
        "Confirm the task id is approved and leased before editing.",
        "Keep diffs focused, add deterministic offline unit tests, and avoid em/en dashes or hype in copy.",
        "Run build and tests locally, then open a fork PR naming the task id for The Moon's review.",
      ],
      verifyHints: ["npm run build -w @blockula/autonomy", "npm test -w @blockula/autonomy"],
      uses: 0,
      successes: 0,
      failures: 0,
      provenance: ["charter:v1"],
    },
    {
      id: "two-node-verification",
      name: "Two-node chain fact verification",
      version: 1,
      updatedAt: now,
      summary: "Cross-check chain metrics against two independent Blockula nodes before quoting counts in reports or posts.",
      steps: [
        "Query both configured Blockula nodes and confirm matching chain_id and genesis_hash.",
        "Discard any draft whose numeric claims disagree across nodes.",
        "Verify the hash-chained audit log after every run.",
      ],
      verifyHints: ["npm run shadow -w @blockula/autonomy", "npm run verify-log -w @blockula/autonomy"],
      uses: 0,
      successes: 0,
      failures: 0,
      provenance: ["charter:v1"],
    },
  ];
}

export function initialAgentMemory(agent: AgentIdentity, now: number): AgentMemoryState {
  return {
    v: 1,
    agent,
    persona: AGENT_PERSONAS[agent],
    lessons: [],
    skills: starterSkills(agent, now),
    journal: [],
    updatedAt: now,
  };
}

export class AgentMemoryStore {
  private readonly now: () => number;

  constructor(
    private readonly path: string,
    private readonly agent: AgentIdentity,
    opts: { auditLog?: AuditLog; now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.auditLog = opts.auditLog;
  }

  private readonly auditLog?: AuditLog;

  load(): AgentMemoryState {
    const raw = readJson(this.path);
    if (raw === undefined) return initialAgentMemory(this.agent, this.now());
    if (!isRecord(raw) || raw.v !== 1 || raw.agent !== this.agent || !Array.isArray(raw.lessons) || !Array.isArray(raw.skills) || !Array.isArray(raw.journal)) {
      throw new Error(`memory file (${this.path}) is corrupt or belongs to another agent`);
    }
    return raw as unknown as AgentMemoryState;
  }

  private save(state: AgentMemoryState): void {
    writeAtomic(this.path, JSON.stringify(state, null, 2) + "\n");
  }

  /** Appends a sanitized lesson learned from a PR, review, benchmark, or postmortem. */
  recordLesson(input: { id: string; sourceRef: string; objectives: ObjectiveTag[]; lesson: string; appliesWhen: string }): LearnedLesson {
    if (!ID_RE.test(input.id)) throw new Error("invalid lesson id");
    if (!REF_RE.test(input.sourceRef)) throw new Error("invalid lesson sourceRef");
    const now = this.now();
    const state = this.load();
    const entry: LearnedLesson = {
      id: input.id,
      at: now,
      sourceRef: input.sourceRef,
      objectives: [...new Set(input.objectives)],
      lesson: safeText(input.lesson, "lesson", 240),
      appliesWhen: safeText(input.appliesWhen, "appliesWhen", 240),
    };
    const filtered = state.lessons.filter((l) => l.id !== entry.id);
    const next: AgentMemoryState = { ...state, lessons: [...filtered, entry].slice(-MAX_LESSONS), updatedAt: now };
    this.save(next);
    this.auditLog?.append("memory_lesson", { agent: this.agent, id: entry.id, source_ref: entry.sourceRef } as AuditData);
    return entry;
  }

  /** Creates or upgrades a named skill (bumping its version while keeping outcome history). */
  upsertSkill(input: { id: string; name: string; summary: string; steps: readonly string[]; verifyHints: readonly string[]; provenanceRef: string }): AgentSkill {
    if (!ID_RE.test(input.id)) throw new Error("invalid skill id");
    if (!REF_RE.test(input.provenanceRef)) throw new Error("invalid provenanceRef");
    if (input.steps.length === 0 || input.steps.length > 10) throw new Error("skill needs 1 to 10 steps");
    const now = this.now();
    const state = this.load();
    const existing = state.skills.find((s) => s.id === input.id);
    const skill: AgentSkill = {
      id: input.id,
      name: safeText(input.name, "skill name", 80),
      version: existing ? existing.version + 1 : 1,
      updatedAt: now,
      summary: safeText(input.summary, "skill summary", 200),
      steps: input.steps.map((s, i) => safeText(s, `skill step ${i + 1}`, 200)),
      verifyHints: input.verifyHints.map((v, i) => safeText(v, `verify hint ${i + 1}`, 120)),
      uses: existing?.uses ?? 0,
      successes: existing?.successes ?? 0,
      failures: existing?.failures ?? 0,
      provenance: [...new Set([...(existing?.provenance ?? []), input.provenanceRef])].slice(-20),
    };
    const nextSkills = existing ? state.skills.map((s) => (s.id === skill.id ? skill : s)) : [...state.skills, skill];
    this.save({ ...state, skills: nextSkills, updatedAt: now });
    this.auditLog?.append("memory_skill_updated", { agent: this.agent, skill_id: skill.id, version: skill.version, provenance: input.provenanceRef } as AuditData);
    return skill;
  }

  /** Records one execution outcome for a skill so both agents learn which playbooks work reliably. */
  recordSkillOutcome(skillId: string, succeeded: boolean, sourceRef: string): AgentSkill {
    if (!REF_RE.test(sourceRef)) throw new Error("invalid sourceRef");
    const now = this.now();
    const state = this.load();
    const idx = state.skills.findIndex((s) => s.id === skillId);
    if (idx === -1) throw new Error(`unknown skill ${JSON.stringify(skillId)}`);
    const cur = state.skills[idx];
    const updated: AgentSkill = {
      ...cur,
      updatedAt: now,
      uses: cur.uses + 1,
      successes: cur.successes + (succeeded ? 1 : 0),
      failures: cur.failures + (succeeded ? 0 : 1),
      provenance: [...new Set([...cur.provenance, sourceRef])].slice(-20),
    };
    const skills = [...state.skills];
    skills[idx] = updated;
    this.save({ ...state, skills, updatedAt: now });
    this.auditLog?.append("memory_skill_outcome", { agent: this.agent, skill_id: skillId, succeeded, source_ref: sourceRef } as AuditData);
    return updated;
  }

  /** Adds a concise in-character steward/builder logbook entry (<= 280 chars). */
  recordJournal(sourceRef: string, note: string): JournalEntry {
    if (!REF_RE.test(sourceRef)) throw new Error("invalid journal sourceRef");
    const now = this.now();
    const state = this.load();
    const entry: JournalEntry = { at: now, sourceRef, note: safeText(note, "journal note", 280) };
    this.save({ ...state, journal: [...state.journal, entry].slice(-MAX_JOURNAL), updatedAt: now });
    this.auditLog?.append("memory_journal", { agent: this.agent, source_ref: sourceRef } as AuditData);
    return entry;
  }

  /**
   * Builds a compact, bounded context block for prompts: persona + top relevant skills + recent lessons.
   * Advisory only: callers must still enforce all deterministic code gates independently.
   */
  buildPromptContext(opts: { objectives?: readonly ObjectiveTag[]; maxLessons?: number; maxSkills?: number } = {}): string {
    const state = this.load();
    const maxLessons = opts.maxLessons ?? 8;
    const maxSkills = opts.maxSkills ?? 6;
    const target = new Set(opts.objectives ?? []);

    const lessons = [...state.lessons]
      .sort((a, b) => {
        const aHit = a.objectives.some((o) => target.has(o)) ? 1 : 0;
        const bHit = b.objectives.some((o) => target.has(o)) ? 1 : 0;
        return bHit - aHit || b.at - a.at;
      })
      .slice(0, maxLessons);

    const skills = [...state.skills]
      .sort((a, b) => b.successes - a.successes || b.version - a.version)
      .slice(0, maxSkills);

    const lines = [
      `Agent: ${state.persona.name} (${state.persona.role})`,
      `Voice: ${state.persona.voice}`,
      "Principles:",
      ...state.persona.principles.map((p) => `- ${p}`),
      "",
      `Active skills (${skills.length} of ${state.skills.length}):`,
      ...skills.map((s) => `- ${s.id} v${s.version} (${s.successes}/${s.uses} ok): ${s.summary}`),
    ];
    if (lessons.length > 0) {
      lines.push("", `Relevant lessons (${lessons.length}):`, ...lessons.map((l) => `- [${l.sourceRef}] ${l.lesson} (when: ${l.appliesWhen})`));
    }
    return lines.join("\n");
  }
}
