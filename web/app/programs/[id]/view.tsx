"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useRouteParam } from "@/lib/route-param";
import { Suspense } from "react";
import { ActionForm } from "@/components/explorer/ActionForm";
import { Section, Term } from "@/components/explorer/kit";
import { ProgramState } from "@/components/explorer/ProgramState";
import { ProgramActivity } from "@/components/explorer/ProgramActivity";
import { joinJurySpec, juryRules } from "@/lib/explorer/jury";
import { useNode } from "@/lib/explorer/node";
import { actionId, program, signature, type ActionSpec } from "@/lib/explorer/programs";
import type { ContributionsView } from "@/lib/explorer/types";
import { NETWORK } from "@/lib/config";
import { to } from "@/lib/explorer/routes";

export default function ProgramPage() {
  return (
    <Suspense>
      <Program />
    </Suspense>
  );
}

function Program() {
  const id = useRouteParam("id");
  const params = useSearchParams();
  const p = program(id);
  // The pool's juror rules (the Soul minimum, the bond) are the chain's: the join form takes them from its answer.
  const pool = useNode<ContributionsView>(p?.id === "pool" ? "/contributions" : null);
  const jury = pool.data ? juryRules(pool.data.rules) : null;
  const specOf = (a: ActionSpec) => (a.kind === "join_jury" && jury ? joinJurySpec(jury) : a);
  if (!p)
    return (
      <main className="wide">
        <section className="card">
          <h1>No such program</h1>
          <Link href={to.programs()}>All programs</Link>
        </section>
      </main>
    );
  // `?do=fund_hunt&hunt_id=3` opens an action with fields filled in (by its id: `?do=accept_name`).
  const open = params.get("do");
  const initial = Object.fromEntries([...params.entries()].filter(([k]) => k !== "do"));
  return (
    <main className="wide stack-lg">
      <nav className="crumbs" aria-label="Breadcrumbs">
        <Link href={to.programs()}>Programs</Link>
        <span>/</span>
        <span>{p.title}</span>
      </nav>
      <div className="page-head">
        <span className="eyebrow">
          <Term k={p.term}>program · {p.id}</Term>
        </span>
        <h1>{p.title}</h1>
        <span className="sub">{p.tagline}</span>
        {p.id === "pool" && (
          <Link className="small" href={to.contribute()} data-testid="pool-jury-link">
            Join the jury: your Soul, the bond and the next Séance →
          </Link>
        )}
      </div>
      {open && Object.keys(initial).length > 0 && (
        <div className="banner">A link filled in this action. It doesn&apos;t say which network it was made for: a .boo name can belong to someone else on another one. Check every field against {NETWORK.label}, and the preview, before you sign.</div>
      )}
      <div className="cols">
        <div className="stack-lg">
          <ProgramState id={p.id} />
          {p.actions.length > 0 && (
            <Section title="Actions" aside={<span className="dim small">preview, then sign</span>}>
              {p.actions.map((a) => (
                <details key={actionId(a)} className="action" open={open === actionId(a) || (p.actions.length === 1 && !open)}>
                  <summary>
                    <span className="title">{a.title}</span>
                    <span className="sig">{a.kind}</span>
                  </summary>
                  {/* Reset fields and previews for a new prefill, not reordered/unrelated URL params. */}
                  <ActionForm key={JSON.stringify([...a.params.map(({ key }) => (open === actionId(a) ? initial[key] : null)), a.kind === "join_jury" ? jury?.bondInput : null])} spec={specOf(a)} initial={open === actionId(a) ? initial : {}} />
                </details>
              ))}
              {p.elsewhere && <p className="card-note">{p.elsewhere}</p>}
            </Section>
          )}
        </div>
        <Section title="Interface" aside={<span className="dim small">the shape deployed programs will use</span>}>
          <span className="label">reads</span>
          <ul className="iface mb-14">
            {p.reads.map((r) => (
              <li key={r.path}>
                <span className="fn">GET {r.path}</span>
                <span className="who-can block">{r.what}</span>
              </li>
            ))}
          </ul>
          <span className="label">actions</span>
          <ul className="iface mb-14">
            {p.actions.map((a) => (
              <li key={actionId(a)}>
                <span className="fn">{a.kind}</span>
                {signature(a)
                  .slice(a.kind.length)
                  .split(/(: \w+)/)
                  .map((part, i) => (i % 2 ? <span key={i} className="ty">{part}</span> : part))}
                <span className="who-can block">{specOf(a).who}</span>
              </li>
            ))}
          </ul>
          <span className="label">all calls</span>
          <ul className="iface">
            {p.calls.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <p className="card-note">Every call is a signed transaction with a receipt. Calls without a form here need special keys or a secret between steps.</p>
        </Section>
      </div>
      <ProgramActivity key={p.id} program={p} />
    </main>
  );
}
