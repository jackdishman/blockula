import type { Metadata } from "next";
import DonationsPage from "./DonationsPage";

export const metadata: Metadata = {
  title: "Donations · Blockula",
  description: "USDC donated on Base to help pay for hosting, the FANG sent as a thank-you, and the public ledger. Nobody trades FANG.",
};

/** Donations: totals, tiers, addresses and the newest ledger entries (docs/DONATIONS.md). */
export default function Page() {
  return <DonationsPage />;
}
