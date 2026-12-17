import type { Metadata } from "next";
import DonatePage from "./DonatePage";

export const metadata: Metadata = {
  title: "Donate · Blockula",
  description: "Donate USDC on Base to help pay for hosting. Linked accounts get FANG as a thank-you, and nobody trades it.",
};

/** Link a Base wallet to this wallet's account, so donations from it count (docs/DONATIONS.md). */
export default function Page() {
  return <DonatePage />;
}
