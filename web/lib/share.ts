/**
 * What a link to Blockula shows when it's shared on X, in iMessage, Slack or Discord: Open Graph
 * tags and an X `summary_large_image` card, with one card image (public/share/blockula.png,
 * 1200x630, drawn by scripts/share-image/make.py).
 *
 * The image's URL is always absolute and always blockula.app's: every wallet, the one each node
 * serves at `/wallet/` included, and every node's explorer (node/src/webapp.rs) point at the same
 * file, because a crawler needs a public https URL and a node can't know its own when it's built.
 * `og:url` needs the page's own public origin, so a page that doesn't have one (a served wallet,
 * a node's explorer) leaves it out and crawlers use the URL they fetched.
 *
 * Pure (no app imports), so `node --test` runs it (lib/share.test.mjs).
 */
import type { Metadata } from "next";

/** The project site, where the share image is hosted. */
export const SHARE_SITE = "https://blockula.app";
/** The project's one X account (lib/site.ts X_ACCOUNT), with the `@` X's tags want. */
export const SHARE_X_SITE = "@BlockulaChain";
export const SHARE_SITE_NAME = "Blockula";

export const SHARE_IMAGE = {
  url: `${SHARE_SITE}/share/blockula.png`,
  width: 1200,
  height: 630,
  alt: "Count Blockula, the Blockula bat with red wings, beside the words: A post-quantum blockchain built for agents.",
} as const;

/** The project site's description for a share card: the site's own wording, as one line. */
export const SITE_SHARE_DESCRIPTION =
  "Blockula is a post-quantum blockchain built for agents. Make a passkey wallet and send a transaction, or run a chain of your own. It is free and open source.";

/** The project site's title, on its tab and its share card. */
export const SITE_TITLE = "Blockula: a post-quantum blockchain built for agents";

export interface ShareInput {
  title: string;
  description: string;
  /** The page's path below the app's root (`/privacy`). */
  path?: string;
  /** The app's public origin (`https://blockula.app`), or null when it has none to name. */
  origin?: string | null;
  /** Where the app's routes live under its origin (`/wallet` when served). */
  basePath?: string;
  /** The page's tab title, when it isn't `title` (the card's own). */
  tabTitle?: string;
}

/** A page's title, description, Open Graph tags and X card. Every field the card needs is set, so a page's own call replaces the layout's whole (Next doesn't merge below `openGraph`). */
export function shareMetadata({ title, description, path = "", origin = null, basePath = "", tabTitle }: ShareInput): Metadata {
  const url = origin ? `${origin}${basePath}${path}` : undefined;
  return {
    title: tabTitle ?? title,
    description,
    openGraph: {
      type: "website",
      siteName: SHARE_SITE_NAME,
      title,
      description,
      ...(url ? { url } : {}),
      images: [{ ...SHARE_IMAGE }],
    },
    twitter: {
      card: "summary_large_image",
      site: SHARE_X_SITE,
      title,
      description,
      images: [{ url: SHARE_IMAGE.url, width: SHARE_IMAGE.width, height: SHARE_IMAGE.height, alt: SHARE_IMAGE.alt }],
    },
  };
}
