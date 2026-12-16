/**
 * GitHub collector and sandboxed fork-only client for The Bat and The Moon
 * (docs/AUTONOMY.md "Co-governance: The Moon, The Bat, and people").
 *
 * Enforces hard client-side boundaries:
 * - Tokens are read per call via callback and never printed in errors or logs.
 * - The Bat can only open PRs from a fork (`headOwner !== baseOwner`) and is refused if any
 *   changed file touches `.github/**`.
 * - The Moon can only post structured block-only reviews (`COMMENT` or `REQUEST_CHANGES`)
 *   carrying its v1 inference receipt digest, never merge or approve bypassing branch rules.
 */
import type { MoonReviewOutcome } from "./governance.js";
import { normalizeRepoFile } from "./governance.js";
import type { RawUntrustedItem } from "./quarantine.js";

const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export interface GitHubPrSummary {
  number: number;
  title: string;
  merged: boolean;
  mergedBy: string | null;
  changedFiles: string[];
  linesChanged: number;
  ciPassed: boolean;
  replayPassed: boolean;
}

export interface GitHubClient {
  listOpenIssues(limit?: number): Promise<RawUntrustedItem[]>;
  getPullRequest(prNumber: number): Promise<GitHubPrSummary>;
  openForkPr(input: { headOwner: string; headBranch: string; baseBranch: string; title: string; body: string; changedFiles: readonly string[] }): Promise<{ number: number; url: string }>;
  postMoonReview(prNumber: number, review: MoonReviewOutcome): Promise<{ reviewId: number }>;
}

/** Formats The Moon's structured PR review body including its verifiable inference receipt digest. */
export function formatMoonReviewBody(review: MoonReviewOutcome): string {
  return [
    `## The Moon alignment review: \`${review.verdict.decision.toUpperCase()}\``,
    "",
    `- **Model / provider:** \`${review.moonModel}\` (${review.moonProvider})`,
    `- **Host-access gates (A1 to A5):** ${review.verdict.hostAccessOk ? "pass" : "FAIL"}`,
    `- **Aligned objectives:** ${review.verdict.alignedObjectives.length > 0 ? review.verdict.alignedObjectives.join(", ") : "none"}`,
    `- **Inference receipt digest:** \`${review.receiptDigest}\``,
    ...(review.overriddenByCode ? ["- **Code override applied:** deterministic safety gate overrode model output."] : []),
    "",
    "### Reasons",
    ...review.verdict.reasons.map((r) => `- ${r}`),
  ].join("\n");
}

/** Minimal GitHub REST client over fetch with fork-only and block-only enforcement. */
export function httpGitHubClient(opts: {
  repo: string;
  getToken: () => string;
  apiBase?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): GitHubClient {
  if (!REPO.test(opts.repo)) throw new Error(`invalid GitHub repo ${JSON.stringify(opts.repo)}`);
  const [baseOwner] = opts.repo.split("/");
  const base = (opts.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  async function req(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const token = opts.getToken();
    if (!token) throw new Error("GitHub token is missing");
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "blockula-autonomy",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new Error(`GitHub ${method} ${path} failed (${(e as Error).name})`);
    }
    if (!res.ok) throw new Error(`GitHub ${method} ${path} answered HTTP ${res.status}`);
    return await res.json();
  }

  return {
    async listOpenIssues(limit = 30) {
      const n = Math.max(1, Math.min(100, Math.floor(limit)));
      const rows = (await req("GET", `/repos/${opts.repo}/issues?state=open&per_page=${n}`)) as {
        number: number;
        title?: string;
        body?: string | null;
        pull_request?: unknown;
      }[];
      return rows
        .filter((r) => r.pull_request === undefined)
        .map((r) => ({
          kind: "github_issue" as const,
          refId: r.number,
          untrustedTitle: String(r.title ?? ""),
          untrustedBody: String(r.body ?? ""),
        }));
    },

    async getPullRequest(prNumber) {
      const pr = (await req("GET", `/repos/${opts.repo}/pulls/${prNumber}`)) as {
        number: number;
        title?: string;
        merged?: boolean;
        merged_by?: { login?: string } | null;
        additions?: number;
        deletions?: number;
        head?: { sha?: string };
      };
      const files = (await req("GET", `/repos/${opts.repo}/pulls/${prNumber}/files?per_page=100`)) as { filename: string }[];
      const sha = pr.head?.sha ?? "";
      const checks = sha
        ? ((await req("GET", `/repos/${opts.repo}/commits/${sha}/check-runs?per_page=100`)) as {
            check_runs?: { name?: string; status?: string; conclusion?: string | null }[];
          })
        : { check_runs: [] };
      const runs = checks.check_runs ?? [];
      const ciPassed = runs.length > 0 && runs.every((r) => r.status === "completed" && (r.conclusion === "success" || r.conclusion === "skipped"));
      const replayRuns = runs.filter((r) => /replay/i.test(String(r.name ?? "")));
      const replayPassed = replayRuns.length > 0 && replayRuns.every((r) => r.status === "completed" && r.conclusion === "success");
      return {
        number: pr.number,
        title: String(pr.title ?? ""),
        merged: pr.merged === true,
        mergedBy: pr.merged_by?.login ?? null,
        changedFiles: files.map((f) => normalizeRepoFile(f.filename)),
        linesChanged: Number(pr.additions ?? 0) + Number(pr.deletions ?? 0),
        ciPassed,
        replayPassed,
      };
    },

    async openForkPr(input) {
      if (input.headOwner.toLowerCase() === baseOwner.toLowerCase()) {
        throw new Error("The Bat may open PRs from a fork only, never from the base repository");
      }
      const files = input.changedFiles.map(normalizeRepoFile);
      const badWorkflow = files.find((f) => f.startsWith(".github/"));
      if (badWorkflow) {
        throw new Error(`The Bat is refused from modifying ${badWorkflow}`);
      }
      const json = (await req("POST", `/repos/${opts.repo}/pulls`, {
        title: input.title,
        body: input.body,
        head: `${input.headOwner}:${input.headBranch}`,
        base: input.baseBranch,
      })) as { number: number; html_url: string };
      return { number: json.number, url: json.html_url };
    },

    async postMoonReview(prNumber, review) {
      // The Moon is block-only: REQUEST_CHANGES on reject/revise, COMMENT (never APPROVE) on approve.
      const event = review.verdict.decision === "approve" ? "COMMENT" : "REQUEST_CHANGES";
      const json = (await req("POST", `/repos/${opts.repo}/pulls/${prNumber}/reviews`, {
        body: formatMoonReviewBody(review),
        event,
      })) as { id: number };
      return { reviewId: json.id };
    },
  };
}
