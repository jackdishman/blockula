/**
 * The fact pack: typed values read by code from a node's read-only API and from the repository.
 * Nothing written by a stranger is in it: no Hunt titles, memos, proposal text, names or labels.
 * Only counts, versions and paths cross this boundary.
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { hostOf } from "./base.js";

/** A node, as this package reaches one: GET of a few `/api` paths, JSON back. */
export interface NodeClient {
  /** The node's host, for reports. */
  readonly name: string;
  get(endpoint: string): Promise<unknown>;
}

/** The only endpoints this package reads (`node/src/api.rs`). All are GET. */
export const READ_ENDPOINTS = ["/api/status", "/api/validators", "/api/hunts?status=open&limit=500"] as const;
export type ReadEndpoint = (typeof READ_ENDPOINTS)[number];

/** A node over HTTP. It can only GET the endpoints above. */
export function httpNode(url: string, opts: { fetch?: typeof fetch; timeoutMs?: number } = {}): NodeClient {
  const base = url.replace(/\/+$/, "");
  const name = hostOf(url);
  return {
    name,
    async get(endpoint) {
      if (!(READ_ENDPOINTS as readonly string[]).includes(endpoint)) throw new Error(`${endpoint} isn't an endpoint this package reads`);
      let res: Response;
      try {
        res = await (opts.fetch ?? fetch)(`${base}${endpoint}`, { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
      } catch (e) {
        throw new Error(`${name}: ${endpoint} didn't answer (${(e as Error).name})`);
      }
      if (!res.ok) throw new Error(`${name}: ${endpoint} answered ${res.status}`);
      try {
        return await res.json();
      } catch {
        throw new Error(`${name}: ${endpoint} didn't answer with JSON`);
      }
    },
  };
}

/** A value inside a JSON answer: keys joined by dots, `length` for a list's size. `undefined` when it isn't there. */
export function pick(json: unknown, path: string): unknown {
  let v: unknown = json;
  for (const key of path.split(".")) {
    if (Array.isArray(v)) v = key === "length" ? v.length : undefined;
    else if (v !== null && typeof v === "object" && Object.hasOwn(v, key)) v = (v as Record<string, unknown>)[key];
    else return undefined;
  }
  return v;
}

export interface ChainFact {
  value: number | string;
  endpoint: ReadEndpoint;
  path: string;
}

export interface FactPack {
  at: number;
  chain: {
    node: string;
    chainId: string;
    genesisHash: string;
    height: number;
    facts: { activeValidators?: ChainFact; active7d?: ChainFact; active1d?: ChainFact; openHunts?: ChainFact; protocolVersion?: ChainFact };
  } | null;
  repo: { latestVersion: string | null; docs: string[] };
  /** What couldn't be read. A fact that is missing here is missing from every draft. */
  errors: string[];
}

const CHAIN_FACTS: Record<keyof NonNullable<FactPack["chain"]>["facts"], { endpoint: ReadEndpoint; path: string }> = {
  activeValidators: { endpoint: "/api/validators", path: "active.length" },
  active7d: { endpoint: "/api/status", path: "pulse.active_7d" },
  active1d: { endpoint: "/api/status", path: "pulse.active_1d" },
  openHunts: { endpoint: "/api/hunts?status=open&limit=500", path: "hunts.length" },
  protocolVersion: { endpoint: "/api/status", path: "protocol_version" },
};

/** The pulse window a count at `path` in `/api/status` is over (`pulse.active_7d` is the `7d` window's), or `null`. */
export function pulseWindowOf(path: string): string | null {
  return /^pulse\.active_(\w+)$/.exec(path)?.[1] ?? null;
}

/**
 * Why a node's pulse count over the window `label` isn't over the whole window, or `null` when it
 * is. A node counts a window only over the history it holds (`history_from`): one that pruned or
 * fast-synced into the window says `complete: false`, and two such nodes can disagree, or agree by
 * chance. A status that lists no windows, or not this one, isn't whole either.
 */
export function pulseWindowGap(status: unknown, label: string): string | null {
  if (status === undefined) return "its status wasn't read";
  const windows = pick(status, "pulse.windows");
  const entry = Array.isArray(windows) ? windows.find((w) => pick(w, "window") === label) : undefined;
  if (entry === undefined) return "not listed in its pulse";
  if (pick(entry, "complete") === true) return null;
  const from = pick(status, "history_from");
  return `history_from ${typeof from === "number" ? from : "unknown"}`;
}

/**
 * The accounts a node's pulse leaves out as bots (`--pulse-exclude`, resolved: `pulse.bots`), by
 * address, sorted and without repeats, or `null` when it has no such list. A node that serves a
 * pulse serves `bots` with it (`[]` when it leaves none out: `node/src/pulse.rs`), so a missing
 * list, or an entry without an address, isn't an answer this package understands.
 */
export function pulseBots(status: unknown): string[] | null {
  const bots = pick(status, "pulse.bots");
  if (!Array.isArray(bots)) return null;
  const addresses = bots.map((b) => pick(b, "address"));
  if (!addresses.every((a): a is string => typeof a === "string" && /^[a-z]{1,16}1[02-9ac-hj-np-z]{6,}$/.test(a))) return null;
  return [...new Set(addresses)].sort();
}

/** The doc paths drafts may point at. */
export const DOC_PATHS = ["CHANGELOG.md", "docs/BECOME-A-VALIDATOR.md", "docs/REFERENCE.md", "docs/PLAYGROUND.md", "docs/RUN-A-NODE.md"] as const;

/** The newest version heading in CHANGELOG.md (`## v1.0.17 (2026-12-11)`), or `null`. */
export function latestVersion(changelog: string): string | null {
  return /^## v(\d+\.\d+\.\d+) \(\d{4}-\d{2}-\d{2}\)\s*$/m.exec(changelog)?.[1] ?? null;
}

/** A repository file's path, refused unless it is relative and stays inside the repository. */
export function repoPath(root: string, file: string): string {
  const clean = normalize(file);
  if (isAbsolute(file) || clean.startsWith("..") || !/^[\w./-]+$/.test(file)) throw new Error(`${JSON.stringify(file)} isn't a path inside the repository`);
  return join(root, clean);
}

export function readRepoFacts(root: string): FactPack["repo"] {
  const changelog = repoPath(root, "CHANGELOG.md");
  return { latestVersion: existsSync(changelog) ? latestVersion(readFileSync(changelog, "utf8")) : null, docs: DOC_PATHS.filter((p) => existsSync(repoPath(root, p))) };
}

/**
 * Builds the fact pack from one node and the repository. A node that fails or is on another chain
 * leaves `chain` null. `second`, the other node the fact check reads, is asked only whether it
 * holds the pulse windows whole: a count goes in only when both nodes do.
 */
export async function buildFactPack(node: NodeClient, opts: { chainId: string; repoRoot: string; now?: number; second?: NodeClient }): Promise<FactPack> {
  const errors: string[] = [];
  const pack: FactPack = { at: opts.now ?? Date.now(), chain: null, repo: readRepoFacts(opts.repoRoot), errors };
  if (pack.repo.latestVersion === null) errors.push("CHANGELOG.md has no version heading");
  let status: unknown;
  try {
    status = await node.get("/api/status");
  } catch (e) {
    errors.push((e as Error).message);
    return pack;
  }
  const [chainId, genesisHash, height] = [pick(status, "chain_id"), pick(status, "genesis_hash"), pick(status, "height")];
  if (chainId !== opts.chainId) {
    errors.push(`${node.name} is on another chain than ${opts.chainId}: none of its answers are used`);
    return pack;
  }
  if (typeof genesisHash !== "string" || typeof height !== "number") {
    errors.push(`${node.name}'s status has no genesis hash or height`);
    return pack;
  }
  pack.chain = { node: node.name, chainId, genesisHash, height, facts: {} };
  const answers = new Map<string, unknown>([["/api/status", status]]);
  for (const [name, src] of Object.entries(CHAIN_FACTS) as [keyof typeof CHAIN_FACTS, (typeof CHAIN_FACTS)[keyof typeof CHAIN_FACTS]][]) {
    try {
      if (!answers.has(src.endpoint)) answers.set(src.endpoint, await node.get(src.endpoint));
      const value = pick(answers.get(src.endpoint), src.path);
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) pack.chain.facts[name] = { value, ...src };
      else errors.push(`${src.endpoint} has no whole number at ${src.path}`);
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  // A pulse count over less than its window, on this node or the second, isn't a fact. Without the week's, the day's stands in.
  const holders: [NodeClient, unknown][] = [[node, status]];
  if (opts.second !== undefined) {
    let other: unknown;
    try {
      other = await opts.second.get("/api/status");
    } catch (e) {
      errors.push((e as Error).message);
    }
    holders.push([opts.second, other]);
  }
  const facts = pack.chain.facts;
  for (const [name, label] of [["active1d", "1d"], ["active7d", "7d"]] as const) {
    if (facts[name] === undefined) continue;
    const short = holders.flatMap(([n, s]) => {
      const gap = pulseWindowGap(s, label);
      return gap === null ? [] : [`${n.name}'s ${label} pulse window is incomplete (${gap})`];
    });
    if (short.length === 0) continue;
    delete facts[name];
    const then = name === "active1d" ? "" : facts.active1d === undefined ? ", and there is no pulse draft" : ", and the pulse draft counts the past day";
    errors.push(`${short.join(" and ")}: its count isn't used${then}`);
  }
  return pack;
}
