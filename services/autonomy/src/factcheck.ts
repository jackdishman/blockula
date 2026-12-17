/**
 * The fact check: every claim in a draft is read again, chain claims from two nodes that must
 * both be on the pinned chain and agree, repository claims from the files. It fails closed: a
 * missing second node, a node on another chain, a failed read, a disagreement, a pulse count over
 * less than its whole window on either node or by nodes that leave out different bots, a claim
 * whose span isn't in the text, or a digit no claim covers each kill the draft.
 */
import { existsSync, readFileSync } from "node:fs";
import { spansFor, type Claim, type Draft } from "./drafts.js";
import { latestVersion, pick, pulseBots, pulseWindowGap, pulseWindowOf, repoPath, type NodeClient } from "./facts.js";

export interface ClaimCheck {
  claim: string;
  expected: number | string;
  /** What each node (or the repository) gave. */
  got: (number | string | null)[];
  ok: boolean;
}

export interface FactCheckResult {
  ok: boolean;
  failures: string[];
  claims: ClaimCheck[];
  /** Each node's height when its status was read. */
  heights: { node: string; height: number | null }[];
}

export interface FactCheckOptions {
  /** The two nodes. Anything but two different nodes fails every draft. */
  nodes: readonly NodeClient[];
  chainId: string;
  repoRoot: string;
}

const scalar = (v: unknown): number | string | null => (typeof v === "number" || typeof v === "string" ? v : null);

/**
 * One run's reads, shared by its drafts so every draft is checked against the same answers.
 * A failed read is remembered as failed: it is not tried again within the run.
 */
export class FactChecker {
  private readonly answers = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: FactCheckOptions) {}

  private read(node: number, endpoint: string): Promise<unknown> {
    const key = `${node}:${endpoint}`;
    let p = this.answers.get(key);
    if (p === undefined) {
      p = this.opts.nodes[node].get(endpoint);
      p.catch(() => {});
      this.answers.set(key, p);
    }
    return p;
  }

  /** Why the two nodes can't be used, or `null`. Also returns their heights. */
  private async nodes(): Promise<{ failures: string[]; heights: FactCheckResult["heights"] }> {
    const { nodes, chainId } = this.opts;
    if (nodes.length !== 2) return { failures: [`the fact check needs two nodes and has ${nodes.length}: no chain claim can be checked`], heights: [] };
    if (nodes[0].name === nodes[1].name) return { failures: ["the two nodes are the same node"], heights: [] };
    const failures: string[] = [];
    const heights: FactCheckResult["heights"] = [];
    const genesis: unknown[] = [];
    for (const i of [0, 1]) {
      try {
        const status = await this.read(i, "/api/status");
        if (pick(status, "chain_id") !== chainId) failures.push(`${nodes[i].name} is on another chain than ${chainId}`);
        genesis.push(pick(status, "genesis_hash"));
        const h = pick(status, "height");
        heights.push({ node: nodes[i].name, height: typeof h === "number" ? h : null });
      } catch (e) {
        failures.push((e as Error).message);
        heights.push({ node: nodes[i].name, height: null });
      }
    }
    if (failures.length === 0 && (typeof genesis[0] !== "string" || genesis[0] !== genesis[1])) failures.push("the two nodes report different genesis hashes");
    return { failures, heights };
  }

  private async chainClaim(c: Claim & { source: { kind: "chain" } }): Promise<ClaimCheck & { why?: string }> {
    const got: (number | string | null)[] = [];
    for (const i of [0, 1]) {
      try {
        got.push(scalar(pick(await this.read(i, c.source.endpoint), c.source.path)));
      } catch (e) {
        return { claim: c.id, expected: c.value, got, ok: false, why: (e as Error).message };
      }
    }
    // A pulse count is over the history a node holds: it counts only when both nodes hold the whole window.
    const label = c.source.endpoint === "/api/status" ? pulseWindowOf(c.source.path) : null;
    if (label !== null) {
      const short: string[] = [];
      for (const i of [0, 1]) {
        const gap = pulseWindowGap(await this.read(i, "/api/status"), label);
        if (gap !== null) short.push(`${this.opts.nodes[i].name} (${gap})`);
      }
      if (short.length > 0) return { claim: c.id, expected: c.value, got, ok: false, why: `the ${label} window is incomplete on ${short.join(" and ")}` };
      // And it counts only when both leave out the same accounts as bots (`--pulse-exclude`), in whatever order they list them.
      const bots: string[][] = [];
      for (const i of [0, 1]) {
        const list = pulseBots(await this.read(i, "/api/status"));
        if (list === null) return { claim: c.id, expected: c.value, got, ok: false, why: `${this.opts.nodes[i].name}'s pulse doesn't list the accounts it leaves out as bots (pulse.bots)` };
        bots.push(list);
      }
      if (bots[0].join() !== bots[1].join()) {
        const said = bots.map((list, i) => `${this.opts.nodes[i].name} leaves out ${list.length === 0 ? "none" : `[${list.join(", ")}]`}`);
        return { claim: c.id, expected: c.value, got, ok: false, why: `the two nodes leave out different bots from the pulse: ${said.join(" and ")}` };
      }
    }
    if (got[0] !== got[1]) return { claim: c.id, expected: c.value, got, ok: false, why: `the two nodes disagree on ${c.id} (${got[0]} and ${got[1]})` };
    if (got[0] !== c.value) return { claim: c.id, expected: c.value, got, ok: false, why: `${c.id} is ${got[0]} on both nodes, and the draft says ${c.value}` };
    return { claim: c.id, expected: c.value, got, ok: true };
  }

  private repoClaim(c: Claim & { source: { kind: "repo" } }): ClaimCheck & { why?: string } {
    try {
      const path = repoPath(this.opts.repoRoot, c.source.file);
      if (!existsSync(path)) return { claim: c.id, expected: c.value, got: [null], ok: false, why: `${c.source.file} isn't in the repository` };
      if (c.source.what === "path_exists") return { claim: c.id, expected: c.value, got: [c.source.file], ok: c.value === c.source.file, why: c.value === c.source.file ? undefined : `${c.id} names another path than its source` };
      const version = latestVersion(readFileSync(path, "utf8"));
      return { claim: c.id, expected: c.value, got: [version], ok: version === c.value, why: version === c.value ? undefined : `${c.source.file}'s newest version is ${version}, and the draft says ${c.value}` };
    } catch (e) {
      return { claim: c.id, expected: c.value, got: [null], ok: false, why: (e as Error).message };
    }
  }

  async check(draft: Draft): Promise<FactCheckResult> {
    const failures: string[] = [];
    const claims: ClaimCheck[] = [];
    let heights: FactCheckResult["heights"] = [];

    // Every claim's span must be in the text, written as its value.
    let uncovered = draft.text;
    for (const c of draft.claims) {
      if (c.span === "" || !draft.text.includes(c.span)) failures.push(`claim ${c.id}'s text isn't in the draft`);
      else if (!spansFor(c.value).includes(c.span)) failures.push(`claim ${c.id} is written ${JSON.stringify(c.span)}, which isn't its value`);
      if (c.span !== "") uncovered = uncovered.split(c.span).join(" ");
    }
    const loose = uncovered.match(/\d[\d,.]*/g);
    if (loose) failures.push(`digits no claim covers: ${loose.join(", ")}`);

    const chain = draft.claims.filter((c): c is Claim & { source: { kind: "chain" } } => c.source.kind === "chain");
    if (chain.length > 0) {
      const n = await this.nodes();
      heights = n.heights;
      failures.push(...n.failures);
      if (n.failures.length === 0) {
        for (const c of chain) {
          const { why, ...r } = await this.chainClaim(c);
          claims.push(r);
          if (why !== undefined) failures.push(why);
        }
      } else for (const c of chain) claims.push({ claim: c.id, expected: c.value, got: [], ok: false });
    }
    for (const c of draft.claims) {
      if (c.source.kind !== "repo") continue;
      const { why, ...r } = this.repoClaim(c as Claim & { source: { kind: "repo" } });
      claims.push(r);
      if (why !== undefined) failures.push(why);
    }
    return { ok: failures.length === 0, failures, claims, heights };
  }
}
