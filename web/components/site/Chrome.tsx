"use client";

import { usePathname } from "next/navigation";
import { BatMark } from "@/components/BatMark";
import { MotionToggle } from "@/components/Haunt";
import { DOCS_URL, REPO_URL, X_ACCOUNT, X_URL } from "@/lib/site";

/**
 * The project site's header: the wordmark (back to the top) and the home page's sections. No
 * network badge: blockula.app is the project's page, and every chain's wallet is on its own node.
 */
export function SiteHeader() {
  const path = usePathname();
  // On /chains, /x and the legal pages the sections are the home page's.
  const home = path === "/" ? "" : "/";
  const here = (p: string) => (path === p || path === `${p}/` ? ({ "aria-current": "page" } as const) : {});
  return (
    <header className="site-header top site-top">
      <div className="container bar">
        <a href={`${home}#top`} className="brand" aria-label="Blockula, top of the page">
          <BatMark />
          <span>Blockula</span>
        </a>
        <nav aria-label="Sections">
          <ul className="nav">
            <li className="site-nav-wide"><a href={`${home}#why`}>Why</a></li>
            <li className="site-nav-who"><a href={`${home}#who`}>Who it&apos;s for</a></li>
            <li><a href="/chains" {...here("/chains")}>Explore chains</a></li>
            <li><a href={REPO_URL}>GitHub</a></li>
          </ul>
        </nav>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="site-footer imprint site-imprint">
      <div className="container foot">
        <a className="brand" href="#top" aria-label="Blockula, back to top">
          <BatMark />
          <span>Blockula</span>
        </a>
        <p data-testid="imprint-note">Experimental software. No third-party security audit.</p>
        <ul data-testid="imprint-terms">
          <li><a href="/terms">Terms</a></li>
          <li><a href="/privacy">Privacy</a></li>
          <li><a href={REPO_URL}>GitHub</a></li>
          <li><a href={DOCS_URL}>Docs</a></li>
          <li><a href={X_URL} rel="me" data-testid="x-account">X @{X_ACCOUNT}</a></li>
          <li><a href="/x" data-testid="site-x-link">Link X</a></li>
        </ul>
        <MotionToggle />
      </div>
    </footer>
  );
}
