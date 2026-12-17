"use client";

import { useEffect, useState } from "react";
import { Command, INSTALL } from "@/components/Landing";
import { DEMO_NODE } from "@/lib/config";
import { repoFile, WALLET_URL } from "@/lib/site";

/** What the hero's readout reads from the public chain's node (`/api/status`, node/src/api.rs). */
interface Status {
  chain_id: string;
  active_validators?: number;
  block_time_ms?: number;
  version?: string;
}

type Live = { state: "checking" } | { state: "down" } | { state: "live"; status: Status };

/** The public chain's status, read from the visitor's browser now and every minute while the tab is visible. */
function usePublicChain(): Live {
  const [live, setLive] = useState<Live>(DEMO_NODE ? { state: "checking" } : { state: "down" });
  useEffect(() => {
    if (!DEMO_NODE) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (document.visibilityState === "hidden") return void (timer = setTimeout(tick, 5000));
      let next: Live;
      try {
        const res = await fetch(`${DEMO_NODE}/api/status`, { signal: AbortSignal.timeout(6000), cache: "no-store" });
        if (!res.ok) throw new Error(`${res.status}`);
        const s = (await res.json()) as Status;
        if (!s || typeof s.chain_id !== "string") throw new Error("not a node");
        next = { state: "live", status: s };
      } catch {
        next = { state: "down" };
      }
      if (stop) return;
      setLive(next);
      timer = setTimeout(tick, 60_000);
    };
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, []);
  return live;
}

/** A block time as the readout says it: `~2 s`. */
const seconds = (ms: number) => `~${Number((ms / 1000).toFixed(1))} s`;

function Readout() {
  const live = usePublicChain();
  const s = live.state === "live" ? live.status : null;
  const pending = live.state === "checking" ? "…" : "Not answering";
  return (
    <dl className="readout" aria-label="Public chain readout" data-testid="site-readout" data-state={live.state}>
      <div>
        <dt>
          <span className={`dot${s ? " ok" : " off"}`} aria-hidden="true" />
          Validators
        </dt>
        <dd data-testid="readout-validators">{s?.active_validators ?? pending}</dd>
      </div>
      <div>
        <dt>Finality</dt>
        <dd data-testid="readout-finality">{s?.block_time_ms ? seconds(s.block_time_ms) : pending}</dd>
      </div>
      <div>
        <dt>Release</dt>
        <dd data-testid="readout-release">{s?.version ? `v${s.version.replace(/^v/, "")}` : pending}</dd>
      </div>
      <div>
        <dt>License</dt>
        <dd>MIT</dd>
      </div>
    </dl>
  );
}

const WHY = [
  {
    n: "P.01",
    title: "Harvest now, decrypt later.",
    body: "Data and signatures recorded today can be attacked by a future quantum computer. Blockula already signs with ML-DSA-65, and its validators exchange keys with ML-KEM-768.",
    src: "docs/PQ-TRANSPORT.md",
    label: "Source: PQ-TRANSPORT.md",
  },
  {
    n: "P.02",
    title: "Final in about 2 seconds.",
    body: "Blocks on Blockula's public chain are final in about 2 seconds. Validators vote on each block (simplex BFT), and once a block is in, it is not reorganized.",
    src: "docs/ONE_PAGER.md",
    label: "Source: ONE_PAGER.md",
  },
  {
    n: "P.03",
    title: "Agents are first-class users.",
    body: "The MCP server gives an agent its own keys, budgets the chain can enforce, and the ability to deploy WebAssembly programs.",
    src: "mcp/README.md",
    label: "Source: mcp/README.md",
  },
];

const WHO = [
  { n: "U.01", title: "AI agent builders", body: "Add the MCP server and let your agent hold its own keys." },
  { n: "U.02", title: "Node operators", body: "Run a validator on a laptop, a Mac mini or a small server." },
  { n: "U.03", title: "Post-quantum researchers", body: "Inspect ML-DSA-65 transactions on a live chain." },
  { n: "U.04", title: "Developers building for a group", body: "Deploy a WebAssembly program for your team or club." },
];

/**
 * blockula.app's home page (NEXT_PUBLIC_SITE=project): the hero with the public chain's readout and
 * Count Blockula, why it matters (each point sourced), who it's for, and running your own chain
 * beside what's planned. Every wallet link is WALLET_URL (lib/site.ts).
 */
export function ProjectSite() {
  return (
    <main className="site-home" data-testid="site-home">
      <div className="site-hero">
        <div className="container site-hero-grid">
          <div>
            <p className="label">
              <span className="dot" aria-hidden="true" />
              Open source · Post-quantum
            </p>
            <h1>A post-quantum blockchain built for agents.</h1>
            <p className="site-sub">
              Every account, vote and block is signed with <strong>ML-DSA-65</strong> (NIST FIPS 204). Validators talk over hybrid <strong>X25519 + ML-KEM-768</strong>. Blocks on Blockula&apos;s public chain are final in about 2 seconds.
            </p>
            <div className="site-actions">
              <a className="btn btn-primary" href={WALLET_URL} data-testid="site-wallet-cta">
                Make a passkey wallet and send a post-quantum transaction <span className="mono" aria-hidden="true">→</span>
              </a>
              <p className="hint">Passkey wallet. No seed phrase, no install.</p>
              <a className="btn btn-ghost" href="#run">
                Run your own chain
              </a>
            </div>
            {/* A site built without the public chain's node (NEXT_PUBLIC_DEMO_NODE) reads nothing, and shows no readout. */}
            {DEMO_NODE && <Readout />}
          </div>
          <figure className="site-mascot">
            <img src="/brand/count-blockula-front.png" width={964} height={927} alt="Count Blockula, a black voxel bat with red wings" />
            <figcaption>
              <span className="label">Fig. 01</span>
              <span className="label site-cream">Count Blockula</span>
            </figcaption>
          </figure>
        </div>
      </div>

      <section id="why" className="site-section" aria-labelledby="why-title">
        <div className="container">
          <div className="site-sec-head">
            <p className="label">01 / Why it matters</p>
            <h2 id="why-title">Three reasons, each with a source.</h2>
          </div>
          <div className="site-rows">
            {WHY.map((w) => (
              <article key={w.n} className="site-row">
                <p className="label site-num">{w.n}</p>
                <h3>{w.title}</h3>
                <div>
                  <p>{w.body}</p>
                  <a className="src" href={repoFile(w.src)}>
                    {w.label} ↗
                  </a>
                </div>
              </article>
            ))}
          </div>
          <p className="hint site-compare">
            How Blockula compares with other chains, with sources: <a className="src" href={repoFile("docs/COMPARISON.md")}>COMPARISON.md ↗</a>
          </p>
        </div>
      </section>

      <section id="who" className="site-section site-who" aria-labelledby="who-title">
        <div className="container">
          <div className="site-sec-head">
            <p className="label">02 / Who it&apos;s for</p>
            <h2 id="who-title">The first ten users we&apos;re building for</h2>
          </div>
          <div className="site-users">
            {WHO.map((u) => (
              <div key={u.n} className="site-user">
                <p className="label">{u.n}</p>
                <h3>{u.title}</h3>
                <p>{u.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <div className="site-band">
        <img src="/brand/count-blockula-hero.jpg" width={1600} height={900} alt="Count Blockula working at a desk in a dark server room" />
        <div className="container">
          <p className="label">Fig. 02 · Count Blockula at work</p>
        </div>
      </div>

      <section id="run" className="site-section" aria-labelledby="run-title">
        <div className="container">
          <div className="site-sec-head">
            <p className="label">03 / Run your own</p>
            <h2 id="run-title">Start a chain. See what comes next.</h2>
          </div>
          <div className="site-run-grid">
            <div className="panel">
              <p className="label">Self-hosted</p>
              <h3>Run your own chain</h3>
              <p>
                Install Blockula and run <span className="mono">blockula create</span>. It asks four questions and starts a chain with its own explorer and wallet. MIT licensed.
              </p>
              <Command text={INSTALL} />
              <Command text="blockula create" />
              <div className="row-gap">
                <a className="src" href={repoFile("docs/CREATE.md")}>
                  Guide: CREATE.md ↗
                </a>
                <a className="src" href="/chains">
                  Explore chains
                </a>
              </div>
            </div>
            <div className="panel planned" id="autonomy">
              <div className="panel-top">
                <p className="label">What&apos;s next</p>
                <span className="tag">Planned</span>
              </div>
              <h3>Autonomy (planned)</h3>
              <p>A chain that helps run and fund itself within limits set in code and by on-chain votes. Today it runs in shadow mode only: it pays nothing, posts nothing and signs nothing.</p>
              <a className="src" href={repoFile("docs/AUTONOMY.md")}>
                Read the plan ↗
              </a>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}
