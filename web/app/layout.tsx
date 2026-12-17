import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { BatMark } from "@/components/BatMark";
import { ChainGate } from "@/components/ChainGate";
import { Haunt, MotionToggle } from "@/components/Haunt";
import { Header } from "@/components/Header";
import { HomeScreenHint } from "@/components/HomeScreenHint";
import { SiteFooter, SiteHeader } from "@/components/site/Chrome";
import { IS_MAINNET_BUILD, SERVED, SITE, SITE_EXPORT } from "@/lib/config";
import { GhostProvider } from "@/lib/ghost/context";
import { pageShare } from "@/lib/share-app";
import { SITE_SHARE_DESCRIPTION, SITE_TITLE } from "@/lib/share";
import { DOCS_URL, REPO_URL } from "@/lib/site";
import { WalletProvider } from "@/lib/wallet";
import "./globals.css";
import "./site.css";

// One family in two cuts, self-hosted by next/font (so the CSP's font-src 'self' covers it): Plex
// Sans for reading, Plex Mono for labels and anything machine-made (addresses, amounts, key ids).
const plexSans = IBM_Plex_Sans({ weight: ["300", "400", "500", "600"], subsets: ["latin"], variable: "--font-plex-sans" });
const plexMono = IBM_Plex_Mono({ weight: ["400", "500"], subsets: ["latin"], variable: "--font-plex-mono" });
const fonts = `${plexSans.variable} ${plexMono.variable}`;

export const metadata: Metadata = SITE
  ? pageShare({ title: SITE_TITLE, description: SITE_SHARE_DESCRIPTION, path: "/" })
  : {
      // The card says what the wallet is; a node serving it puts its chain's name in place of "Blockula" in the title tags (node/src/wallet.rs).
      ...pageShare({ title: "Blockula Wallet", description: "A post-quantum wallet unlocked by your passkey. No seed phrase, just a .boo name.", path: "/" }),
      // Add to Home Screen: the wallet opens full screen under this name (a node serving it
      // writes its chain's name here, node/src/wallet.rs). The icon is app/apple-icon.png and the
      // manifest app/manifest.ts, both linked by Next under the base path.
      appleWebApp: { capable: true, title: "Blockula", statusBarStyle: "black" },
      // Next writes only `mobile-web-app-capable`; iOS before 17.4 reads the apple- one.
      other: { "apple-mobile-web-app-capable": "yes" },
    };

// Every surface is dark (app/globals.css): the browser's chrome matches the page.
export const viewport: Viewport = { themeColor: "#0c0a09", colorScheme: "dark", width: "device-width", initialScale: 1 };

/** The wallet's footer: what the software is, and where its terms and code are. */
function WalletFooter() {
  return (
    <footer className="site-footer imprint">
      <div className="container foot">
        <p className="foot-note">
          <BatMark className="foot-mark" />
          {/* Mainnet builds are for real money (after the audit, WAL-3); every build says it's unaudited. */}
          <span data-testid="imprint-note">
            {IS_MAINNET_BUILD ? "Self-custodial: your key is derived on this device and never leaves it. " : ""}
            Experimental software. No third-party security audit.
          </span>
        </p>
        <div className="foot-links" data-testid="imprint-terms">
          <span className="foot-note">For education and research only.</span>
          <ul>
            <li><Link href="/terms">Terms</Link></li>
            <li><Link href="/privacy">Privacy</Link></li>
            <li><a href={REPO_URL} rel="noopener">GitHub</a></li>
            <li><a href={DOCS_URL} rel="noopener">Docs</a></li>
          </ul>
        </div>
        <MotionToggle />
      </div>
    </footer>
  );
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Render per request: the CSP nonce (proxy.ts) is new on every response, so no page is static.
  // The served wallet is a static export instead, whose CSP hashes its inline scripts (node/src/wallet.rs),
  // and so is the project site built as plain files (scripts/site-export.mjs).
  if (!SERVED && !SITE_EXPORT) await connection();
  // The project site (lib/config.ts SITE) is one landing page: no wallet, no network, no chain gate.
  if (SITE)
    return (
      <html lang="en" data-site="project" className={fonts}>
        <body id="top">
          <Haunt />
          <SiteHeader />
          {children}
          <SiteFooter />
        </body>
      </html>
    );
  return (
    <html lang="en" className={fonts}>
      <body id="top">
        <Haunt />
        <WalletProvider>
          {/* Private FANG (Ghost Mode): live only where the node says it's on (lib/ghost/context.tsx). */}
          <GhostProvider>
            <Header />
            <HomeScreenHint />
            <ChainGate>{children}</ChainGate>
            <WalletFooter />
          </GhostProvider>
        </WalletProvider>
      </body>
    </html>
  );
}
