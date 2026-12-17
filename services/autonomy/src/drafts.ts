/**
 * The post drafter, Phase 0: fixed templates filled from the fact pack. No model writes anything.
 * Every number, version and path in a draft is a claim `{span, value, source}` that the fact
 * check reads again before the draft counts as passing.
 */
import type { ChainFact, FactPack, ReadEndpoint } from "./facts.js";

export type ClaimSource = { kind: "chain"; endpoint: ReadEndpoint; path: string } | { kind: "repo"; file: string; what: "latest_version" | "path_exists" };

export interface Claim {
  id: string;
  /** The exact text in the draft this claim covers. */
  span: string;
  value: number | string;
  source: ClaimSource;
}

export interface Draft {
  id: string;
  template: string;
  text: string;
  claims: Claim[];
}

/** A whole number as posts write it: 1,234. */
export function formatCount(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+$)/g, ",");
}

/** The ways a claim's value may be written in a draft. */
export function spansFor(value: number | string): string[] {
  return typeof value === "number" ? [String(value), formatCount(value)] : [value, `v${value}`];
}

const chainClaim = (id: string, fact: ChainFact): Claim => ({ id, span: formatCount(fact.value as number), value: fact.value, source: { kind: "chain", endpoint: fact.endpoint, path: fact.path } });
const docClaim = (id: string, file: string): Claim => ({ id, span: file, value: file, source: { kind: "repo", file, what: "path_exists" } });

const REPO = "github.com/jackdishman/blockula";
/** The public chain's node. Its host is the one link the linter lets hold that word; prose never does. */
const NODE = "https://demo.blockula.app";

/** Candidate drafts for @BlockulaChain from the facts at hand. A template whose facts are missing yields nothing. */
export function buildDrafts(pack: FactPack): Draft[] {
  const out: Draft[] = [];
  const has = (doc: string) => pack.repo.docs.includes(doc);
  const facts = pack.chain?.facts ?? {};

  const validators = facts.activeValidators;
  if (validators !== undefined && (validators.value as number) >= 2 && has("docs/BECOME-A-VALIDATOR.md")) {
    const n = chainClaim("validators", validators);
    const doc = docClaim("validator-guide", "docs/BECOME-A-VALIDATOR.md");
    out.push({
      id: "validators",
      template: "validators",
      text: `${n.span} validators sign Blockula blocks right now. Count them yourself: ${NODE}/api/validators. The guide to running one is ${doc.span} at ${REPO}`,
      claims: [n, doc],
    });
  }

  if (pack.repo.latestVersion !== null && has("CHANGELOG.md")) {
    const version: Claim = { id: "version", span: `v${pack.repo.latestVersion}`, value: pack.repo.latestVersion, source: { kind: "repo", file: "CHANGELOG.md", what: "latest_version" } };
    const doc = docClaim("changelog", "CHANGELOG.md");
    out.push({
      id: "release",
      template: "release",
      text: `Blockula ${version.span} is the newest release listed in ${doc.span}. Try it on a local chain: claude mcp add blockula -- npx -y @blockula/mcp. Each merged pull request has a line at ${REPO}/blob/main/${doc.span}`,
      claims: [version, doc],
    });
  }

  // The week's count, or the day's where the node holds less than a week (the fact pack keeps only whole windows).
  const active = facts.active7d ?? facts.active1d;
  if (active !== undefined && (active.value as number) >= 2 && has("docs/REFERENCE.md")) {
    const n = chainClaim("active-accounts", active);
    const doc = docClaim("reference", "docs/REFERENCE.md");
    out.push({
      id: "pulse",
      template: "pulse",
      text: `${n.span} accounts were active on Blockula in the past ${active === facts.active7d ? "week" : "day"}, with bots and validators left out. The count comes from GET /api/status, under pulse. How it is counted: ${doc.span}`,
      claims: [n, doc],
    });
  }

  const hunts = facts.openHunts;
  // 500 is the most the node lists: at that size the count could be cut short, so it isn't claimed.
  if (hunts !== undefined && (hunts.value as number) >= 1 && (hunts.value as number) < 500 && has("docs/REFERENCE.md")) {
    const n = chainClaim("open-hunts", hunts);
    const doc = docClaim("reference", "docs/REFERENCE.md");
    const lead = hunts.value === 1 ? `${n.span} Hunt is open on Blockula. It sets` : `${n.span} Hunts are open on Blockula. Each one sets`;
    out.push({
      id: "hunts",
      template: "hunts",
      text: `${lead} FANG aside for a GitHub issue, and FANG has no value. List them: ${NODE}/api/hunts?status=open. The rules are in ${doc.span}`,
      claims: [n, doc],
    });
  }

  return out;
}
