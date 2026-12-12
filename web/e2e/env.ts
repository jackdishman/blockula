// Settings the e2e builds are made with (playwright.config.ts) and the mock node answers to.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The testnet RPC the e2e build is configured with. Nothing listens there: tests mock it with routes. */
export const RPC = "https://rpc.blockula.test";
/**
 * The mock testnet's chain id and address prefix. The e2e build sets them explicitly
 * (NEXT_PUBLIC_TESTNET_CHAIN_ID, NEXT_PUBLIC_TESTNET_PREFIX), so the specs don't depend on the
 * testnet's defaults in lib/config.ts.
 */
export const CHAIN_ID = "blockula-testnet";
export const PREFIX = "boo";
/** Pinned in the e2e build (NEXT_PUBLIC_TESTNET_GENESIS_HASH), so a node with another genesis is refused. */
export const GENESIS = "6e".repeat(32);
export const PORT = 3217;

/** The mainnet build (NEXT_PUBLIC_NETWORK=mainnet), tested by e2e/mainnet.spec.ts. */
export const MAINNET_RPC = "https://rpc-mainnet.blockula.test";
const config = readFileSync(join(__dirname, "../lib/config.ts"), "utf8");
/**
 * The mainnet genesis the build pins: the one lib/config.ts builds in once the launch release pins
 * it (a mainnet build refuses any other), else a stand-in.
 */
export const MAINNET_GENESIS = /export const MAINNET_GENESIS_HASH: string \| undefined = "([0-9a-f]{64})";/.exec(config)?.[1] ?? "4d".repeat(32);
/**
 * The genesis clock lib/config.ts builds in with that hash, if it does. The wallet then refuses to
 * sign against a height the chain can't have reached by the browser's clock, so the mock mainnet
 * runs on this clock (e2e/mock-node.ts, e2e/helpers.ts).
 */
const clock = /export const MAINNET_GENESIS_CLOCK: GenesisClock \| undefined = \{ createdAtMs: (\d+), blockTimeMs: (\d+) \};/.exec(config);
export const MAINNET_GENESIS_CLOCK = clock ? { createdAtMs: Number(clock[1]), blockTimeMs: Number(clock[2]) } : undefined;
export const MAINNET_PORT = 3218;

/** A real node serving its built-in wallet (e2e/served-node.sh, e2e/served.spec.ts; E2E_SERVED=1). */
export const SERVED_PORT = 3219;

/** A real `blockula dev --ghost` node serving its wallet (e2e/ghost-node.sh, e2e/ghost.spec.ts; E2E_GHOST=1). `GHOST_E2E_PORT` moves it. */
export const GHOST_PORT = Number(process.env.GHOST_E2E_PORT) || 7373;

/**
 * A wallet built with a donation service (NEXT_PUBLIC_DONATIONS_API; e2e/donations.spec.ts,
 * E2E_DONATIONS=1). Nothing listens at the service's origin: the spec mocks it with routes.
 */
export const DONATIONS_PORT = 3222;
export const DONATIONS_API = "https://donations.blockula.test";

/** The project site (NEXT_PUBLIC_SITE=project, e2e/site.spec.ts): with a demo node the specs mock, and without one. */
export const SITE_PORT = 3220;
export const SITE_NODEMO_PORT = 3221;
export const DEMO_NODE = "https://demo.blockula.test";
