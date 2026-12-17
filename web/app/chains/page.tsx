import type { Metadata } from "next";
import { ChainsPage } from "@/components/site/Chains";
import { SITE } from "@/lib/config";
import { pageShare } from "@/lib/share-app";
import { SITE_URL } from "@/lib/site";

export const metadata: Metadata = pageShare({
  title: "Explore chains · Blockula",
  description: "Chains people run with Blockula and open to everyone. Use one from its wallet, or help run it as a validator.",
  path: "/chains",
});

/**
 * The chain directory (chains/*.json, read at build time into SITE_CHAINS) on the project site:
 * blockula.app/chains, its "Explore chains". A wallet has no directory of its own, so it points there.
 */
export default function Page() {
  if (SITE) return <ChainsPage />;
  return (
    <main className="narrow stack">
      <p className="label">Explore chains</p>
      <h1>Chains</h1>
      <p>
        The directory of chains people run with Blockula is on <a href={`${SITE_URL}/chains`}>blockula.app</a>.
      </p>
    </main>
  );
}
