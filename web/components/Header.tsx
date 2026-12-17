"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { DEFAULT_NETWORK, isNodeUrl, NETWORK, NETWORKS, RPC, SERVED, setNetwork, type Network, type NetworkKey } from "@/lib/config";
import { useDonationsApi } from "@/lib/donations-api";
import { chainLabel, GHOST, MORE, PRIMARY, PROGRAMS, TABS, type NavLink } from "@/lib/nav";
import { useWallet } from "@/lib/wallet";
import { BatMark } from "./BatMark";
import { CommandPalette, openPalette } from "./CommandPalette";
import { Alerts } from "./explorer/Alerts";
import { Places } from "./Places";

/** Which network this is, on every screen. Anything but a known mainnet is stamped as such. */
export function NetworkBadge() {
  const { client, status, chain } = useWallet();
  const kind = NETWORK.key === "custom" ? "custom" : NETWORK.mainnet ? "main" : "test";
  const chainId = chain.state === "mismatch" ? "wrong chain" : (status?.chain_id ?? client.pin.chainId ?? "…");
  // Blockula's public chain says so; a chain summoned with --name shows it (the genesis hash binds
  // it). Its id is in the tooltip.
  const named = chain.state !== "mismatch" ? chainLabel(status?.chain_id, status?.genesis_hash, status?.name) : undefined;
  const label = named ?? chainId;
  const isPublic = named === "Public chain";
  const path = usePathname();
  // The served wallet has one chain, the node's: its name is the network, and the tab's title.
  useEffect(() => {
    if (SERVED && status) document.title = `${isPublic ? "Blockula" : status.name || status.chain_id} Wallet`;
  }, [status, path, isPublic]);
  const live = chain.state !== "mismatch" && !!status;
  const dot = <span className={`dot${live ? " ok" : ""}`} aria-hidden="true" />;
  if (SERVED)
    return (
      <span className="net net-badge served" data-testid="network-badge" title={`Connected to ${RPC} (${chainId})`}>
        {dot}
        <span className="net-name">{label === "…" ? "connecting…" : label}</span>
      </span>
    );
  return (
    <span className={`net net-badge ${kind}`} data-testid="network-badge" title={`Connected to ${RPC} (${chainId})`}>
      {dot}
      <span className="net-name">{isPublic ? "Public chain" : NETWORK.label}</span>
      {!isPublic && <span className="net-chain">{label}</span>}
      {isPublic && <span className="net-chain sr">{chainId}</span>}
    </span>
  );
}

/** The network menu (not in the served wallet, which talks to the node that served it and nothing else). */
function NetworkSelect() {
  const known = Object.values(NETWORKS).filter((n): n is Network => !!n);
  return (
    <select
      className="net-select small"
      aria-label="Network"
      title={`Connected to ${RPC}`}
      value={NETWORK.key}
      onChange={(e) => {
        const key = e.target.value as NetworkKey;
        if (key !== "custom") return setNetwork(key);
        const rpc = window.prompt(
          "Custom node URL (https://…)\n\nWarning: only use a node you run or fully trust. A node decides what names resolve to and what balances you see, so a malicious node can trick you into paying the wrong person.",
        );
        if (rpc && isNodeUrl(rpc.trim())) setNetwork("custom", rpc.trim());
        else e.target.value = NETWORK.key;
      }}
    >
      {known.map((n) => (
        <option key={n.key} value={n.key}>{n.label}</option>
      ))}
      <option value="custom">{NETWORK.key === "custom" ? `Custom: ${RPC.replace(/^https?:\/\//, "")}` : "Custom node…"}</option>
    </select>
  );
}

const MORE_EVENT = "blockula:open-more";
/** Opens the header's More menu from anywhere on the page (the home page's "More" tile). */
export const openMore = () => window.dispatchEvent(new Event(MORE_EVENT));

const current = (l: NavLink, path: string) => (l.match(path) ? ({ "aria-current": "page" } as const) : {});

const ICONS: Record<string, ReactNode> = {
  Home: <path d="M4 11l8-6 8 6v8H4z" />,
  Send: <path d="M5 12h13M13 6l6 6-6 6" />,
  Receive: <path d="M19 12H6M11 6l-6 6 6 6" />,
  Explore: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="M20 20l-4.5-4.5" />
    </>
  ),
  Names: <path d="M5 7h14M5 12h14M5 17h9" />,
};

/** The phone's tab bar (under 900 px): the five places a wallet goes most. */
function TabBar({ path }: { path: string }) {
  return (
    <nav className="tabbar" aria-label="Wallet, mobile">
      {TABS.map((l) => (
        <Link key={l.label} href={l.href} {...current(l, path)}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">{ICONS[l.label]}</svg>
          {l.label}
        </Link>
      ))}
    </nav>
  );
}

export function Header() {
  const { wallet, hint, lock } = useWallet();
  const path = usePathname();
  const router = useRouter();
  const open = wallet && hint?.account;
  const { api: donationsApi } = useDonationsApi();
  const [more, setMore] = useState(false);
  const moreRef = useRef<HTMLLIElement>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);

  // More closes on a new page, a click outside it and Escape (which hands focus back to its button).
  useEffect(() => setMore(false), [path]);
  useEffect(() => {
    const show = () => {
      setMore(true);
      moreBtn.current?.focus();
    };
    window.addEventListener(MORE_EVENT, show);
    return () => window.removeEventListener(MORE_EVENT, show);
  }, []);
  useEffect(() => {
    if (!more) return;
    const outside = (e: PointerEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMore(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMore(false);
      moreBtn.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [more]);

  const doLock = () => {
    lock();
    router.push("/");
  };

  return (
    <>
      {/* The served wallet sits beside its node's explorer: the same bar leads to it, and back to blockula.app. */}
      {SERVED && <Places here="wallet" />}
      <header className="site-header top">
        <div className="container bar">
          <Link href="/" className="brand" aria-label="Blockula wallet, home">
            <BatMark />
            <span>Blockula</span>
          </Link>
          <div className="shell-nav">
            <NetworkBadge />
            <nav aria-label="Wallet">
              <ul className="nav">
                {PRIMARY.map((l) => (
                  <li key={l.label} className="primary">
                    <Link href={l.href} {...current(l, path)}>{l.label}</Link>
                  </li>
                ))}
                <li className="more" ref={moreRef}>
                  <button
                    ref={moreBtn}
                    className="more-btn"
                    type="button"
                    aria-expanded={more}
                    aria-controls="wallet-more"
                    onClick={() => setMore((m) => !m)}
                  >
                    More<span className="caret" aria-hidden="true">▾</span>
                  </button>
                  {/* Plain links in a disclosure: a click on one (even to a section of this page) closes it. */}
                  <div
                    className={`more-menu${more ? " open" : ""}`}
                    id="wallet-more"
                    onClick={(e) => {
                      if ((e.target as HTMLElement).closest("a")) setMore(false);
                    }}
                  >
                    <div className="only-mobile">
                      <p className="label">Wallet</p>
                      <Link href={PROGRAMS.href} {...current(PROGRAMS, path)}>{PROGRAMS.label}</Link>
                      <button
                        type="button"
                        className="more-item"
                        onClick={() => {
                          setMore(false);
                          openPalette();
                        }}
                      >
                        Search the chain
                      </button>
                      {open && (
                        <button type="button" className="more-item" onClick={doLock}>
                          Lock
                        </button>
                      )}
                      <hr />
                    </div>
                    {MORE.map((g) => (
                      <div key={g.label}>
                        <p className="label">{g.label}</p>
                        {g.links
                          .filter((l) => !l.donations || donationsApi)
                          .map((l) => (
                            <Link key={l.label} href={l.href} {...current(l, path)}>
                              {l.label}
                              {l.badge && <span className="badge">{l.badge}</span>}
                            </Link>
                          ))}
                        <hr />
                      </div>
                    ))}
                    <Link href={GHOST.href} {...current(GHOST, path)}>
                      {GHOST.label} <span className="badge off">Off · not live</span>
                    </Link>
                    {!SERVED && (
                      <>
                        <hr />
                        <p className="label">Network</p>
                        <div className="more-field">
                          <NetworkSelect />
                        </div>
                      </>
                    )}
                  </div>
                </li>
              </ul>
            </nav>
            <div className="tools">
              <button type="button" className="search-btn" onClick={openPalette} aria-label="Search the chain (⌘K)">
                <span className="search-label">Search</span>
                <span className="kbd">⌘K</span>
              </button>
              {open && (
                <button type="button" className="lock-btn" title="Lock: forget the key in memory until you unlock again" onClick={doLock}>
                  Lock
                </button>
              )}
            </div>
          </div>
        </div>
      </header>
      <TabBar path={path} />
      <CommandPalette />
      <Alerts />
      {NETWORK.key === "custom" && (
        <div className="banner danger">
          <b>Custom node: {RPC}.</b> It controls what names resolve to and what balances you see. Only send money if you trust whoever runs it.{" "}
          <button className="link" onClick={() => setNetwork(DEFAULT_NETWORK.key)}>Switch back to {DEFAULT_NETWORK.label}</button>
        </div>
      )}
      {hint?.kind === "local" && (
        <div className="banner">
          <b>Browser-only key, for testing.</b> Its secret is stored in this browser, not protected by a passkey. Keep only test FANG here.
        </div>
      )}
    </>
  );
}
