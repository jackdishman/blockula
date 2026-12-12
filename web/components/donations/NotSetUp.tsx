import Link from "next/link";
import { SERVED } from "@/lib/config";
import { Spinner } from "@/components/ui";

/**
 * What both donation pages say without a donation service: a build with no
 * NEXT_PUBLIC_DONATIONS_API, or a wallet whose node names none (`--donations`: on by default on
 * Blockula's own chain only).
 */
export function NotSetUp({ title }: { title: string }) {
  return (
    <main className="narrow stack-lg">
      <Link href="/" className="back">← Home</Link>
      <h1>{title}</h1>
      <p className="m0" data-testid="donations-off">
        Donations aren&apos;t set up here.{SERVED ? " This wallet is served by its node, and that node names no donation service." : ""}
      </p>
    </main>
  );
}

/** Both pages while the served wallet asks its node whether it names a donation service. */
export function Checking({ title }: { title: string }) {
  return (
    <main className="narrow stack-lg">
      <Link href="/" className="back">← Home</Link>
      <h1>{title}</h1>
      <div data-testid="donations-checking">
        <Spinner>Checking with this node</Spinner>
      </div>
    </main>
  );
}
