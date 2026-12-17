/**
 * The wallet's navigation (components/Header.tsx): the primary links, the phone's tab bar and the
 * More menu's groups. Paths are app paths; next/link adds the served wallet's `/wallet` basePath.
 */
import { to } from "./explorer/routes";

export interface NavLink {
  label: string;
  href: string;
  /** Whether `path` (usePathname(), without the basePath) is this link's page. */
  match: (path: string) => boolean;
}

const under = (...roots: string[]) => {
  const re = new RegExp(`^/(${roots.join("|")})(/|$)`);
  return (path: string) => re.test(path);
};

export const HOME: NavLink = { label: "Home", href: "/", match: (p) => p === "/" };
export const SEND: NavLink = { label: "Send", href: "/send", match: under("send") };
export const RECEIVE: NavLink = { label: "Receive", href: "/receive", match: under("receive") };
/** Every chain page that isn't a program's or a name's: blocks, transactions, accounts, boos. */
export const EXPLORE: NavLink = {
  label: "Explore",
  href: to.explore(),
  match: under("explore", "block", "tx", "account", "trace", "boos?"),
};
/** Programs, and the records they keep (a hunt, a claim, a Séance). */
export const PROGRAMS: NavLink = { label: "Programs", href: to.programs(), match: under("programs?", "hunt", "claim", "seance") };
export const NAMES: NavLink = { label: "Names", href: "/name", match: under("name") };

/** The header's links, beside More. */
export const PRIMARY: readonly NavLink[] = [HOME, SEND, RECEIVE, EXPLORE, PROGRAMS, NAMES];
/** The phone's tab bar; Programs moves into More there. */
export const TABS: readonly NavLink[] = [HOME, SEND, RECEIVE, EXPLORE, NAMES];

export interface MoreGroup {
  label: string;
  links: readonly (NavLink & { badge?: string; donations?: true })[];
}

/** More's groups. Ghost Mode comes after them, on its own (Header.tsx). */
export const MORE: readonly MoreGroup[] = [
  {
    label: "Accounts",
    links: [
      { label: "Shared accounts", href: "/shared", match: under("shared"), badge: "Multisig" },
      { label: "Stake", href: "/stake", match: under("stake") },
      { label: "Devices and agents", href: "/devices", match: under("devices") },
    ],
  },
  {
    label: "Community",
    links: [
      { label: "Guestbook", href: to.guestbook(), match: under("guestbook") },
      { label: "Leaderboard", href: to.leaderboard(), match: under("leaderboard") },
      { label: "Governance", href: "/governance", match: under("governance") },
      { label: "Contribute", href: to.contribute(), match: under("contribute") },
      // Shown only where this wallet has a donations service (lib/donations-api.ts).
      { label: "Donate", href: to.donate(), match: under("donate", "donations"), donations: true },
    ],
  },
  {
    label: "Games",
    links: [
      { label: "Blackjack", href: to.blackjack(), match: under("blackjack") },
      // The open Séance and the hunts are sections of their programs' pages (components/explorer/ProgramState.tsx).
      { label: "Seance", href: `${to.program("pool")}#seance`, match: () => false },
      { label: "Hunts", href: `${to.program("hunts")}#hunts`, match: () => false },
      // Trick or treat's board is a section of the leaderboard page.
      { label: "Trick or treat", href: `${to.leaderboard()}#trick-or-treat`, match: () => false },
    ],
  },
];

export const GHOST: NavLink = { label: "Ghost Mode", href: to.ghost(), match: under("ghost", "private") };

/** Blockula's public chain, the one blockula.app links to (chains/blockula-demo-2.json). */
export const PUBLIC_CHAIN = {
  chainId: "blockula-demo-2",
  genesisHash: "e712d9376917f0c9d10c164fa7c1a53fef7c8dc1c24100e7924037d0250f705e",
} as const;

/**
 * What the header calls a chain: "Public chain" for Blockula's public chain (its id, and its genesis
 * once the node reported one), else the chain's own name, else its id.
 */
export function chainLabel(chainId: string | undefined, genesisHash: string | undefined, name: string | null | undefined): string | undefined {
  if (chainId === PUBLIC_CHAIN.chainId && (!genesisHash || genesisHash.toLowerCase() === PUBLIC_CHAIN.genesisHash)) return "Public chain";
  return name || chainId;
}
