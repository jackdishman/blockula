#!/usr/bin/env node
/**
 * `blockula-donations`: the donation service's command line.
 *
 *   blockula-donations key      make the session key file (if absent), print its grant code for the pool
 *   blockula-donations check    read the configuration and print the rules it gives
 *   blockula-donations run      watch Base, serve the API, send thank-yous
 *   blockula-donations resolve <send id> paid <height> | void    settle a send the node couldn't
 *
 * Settings come from a JSON file (`--config`, or DONATIONS_CONFIG) and a few DONATIONS_*
 * variables: the README has the list. Secrets are only ever read from files of mode 0600.
 */
import { Wallet, encodeKeyGrant } from "@blockula/sdk";
import { loadConfig, publicConfig } from "./config.js";
import { Store } from "./db.js";
import { createKey, readSeed } from "./keys.js";
import { errorText, jsonLogger, quietLogger } from "./log.js";
import { Payouts } from "./payouts.js";
import { build, pinned } from "./run.js";
import { apiServer } from "./server.js";
import { BASE_CHAIN_ID } from "./siwe.js";

const USAGE = `blockula-donations <key | check | run | resolve> [--config FILE]

  key        make the session key file (if absent) and print the grant code the pool's owner
             adds it with, as a session key with a limit
  check      read the configuration and print the rules it gives (tiers, caps, addresses)
  run        watch donations on Base, serve the API, send thank-yous from the pool
  resolve    settle a send whose transaction the node can't show, while the service is stopped:
             resolve <send id> paid <block height>   or   resolve <send id> void

Every setting is in services/donations/README.md.`;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function args(argv: readonly string[]): { words: string[]; config?: string } {
  const words: string[] = [];
  let config: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config") config = argv[++i];
    else if (argv[i].startsWith("--config=")) config = argv[i].slice(9);
    else if (argv[i].startsWith("--")) throw new Error(`unknown option ${argv[i]}`);
    else words.push(argv[i]);
  }
  return { words, config };
}

async function key(config: string | undefined): Promise<void> {
  const cfg = loadConfig(config, process.env, { needBase: false });
  console.log(`${createKey(cfg.keyFile) ? "made" : "kept"} the session key file: ${cfg.keyFile}`);
  const { client } = await pinned(cfg);
  const wallet = Wallet.fromSeed(readSeed(cfg.keyFile), client);
  console.log(`key id:     ${wallet.keyId}`);
  console.log(`pool:       ${cfg.pool}`);
  console.log(`grant code: ${encodeKeyGrant(await wallet.keyGrant(cfg.pool))}`);
  console.log("Next: the pool's owner adds this key as a session key with a limit (the wallet's Devices & agents, Give an agent a budget; or wallet.addSessionKey(grantCode, label, { limit, periodBlocks, expiresInBlocks })). The grant code holds no secret. The key file does: back it up nowhere, and make a new key instead of copying it.");
}

async function check(config: string | undefined): Promise<void> {
  const cfg = loadConfig(config, process.env, { needBase: false });
  const { chain } = await pinned(cfg);
  console.log(JSON.stringify(publicConfig(cfg, chain), null, 2));
}

async function run(config: string | undefined): Promise<void> {
  const log = jsonLogger();
  const cfg = loadConfig(config, process.env);
  const { service, store, keyId } = await build(cfg, log);
  const server = apiServer(service, { allowOrigins: cfg.allowOrigins, clientIpHeader: cfg.clientIpHeader }, log);
  await new Promise<void>((done) => server.listen(cfg.listenPort, cfg.listenHost, done));
  log.info("started", { listen: `${cfg.listenHost}:${cfg.listenPort}`, pool: cfg.pool, key_id: keyId, sends: cfg.payouts });
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  while (!stopping) {
    await service.tick();
    for (let waited = 0; waited < cfg.pollMs && !stopping; waited += 250) await sleep(250);
  }
  server.close();
  store.close();
  log.info("stopped", {});
  process.exit(0);
}

function resolve(config: string | undefined, words: string[]): void {
  const [id, as, height] = words;
  if (!/^\d+$/.test(id ?? "") || (as !== "paid" && as !== "void")) throw new Error("usage: resolve <send id> paid <block height>   or   resolve <send id> void");
  const cfg = loadConfig(config, process.env, { needBase: false });
  const store = new Store(cfg.db, BASE_CHAIN_ID, { exclusive: true });
  try {
    // Only the database is touched: nothing is read from a node and nothing is signed.
    const never = () => Promise.reject(new Error("resolve sends nothing"));
    const payouts = new Payouts(store, { pool: cfg.pool, notReady: never, quote: never, sign: never, post: never, find: never, head: never }, { tiers: cfg.tiers, starter: cfg.xStarter, dailyCap: cfg.dailyCap, floor: cfg.floor, enabled: false, anchor: false, waitMs: 0, failurePauseMs: 0 }, quietLogger);
    payouts.resolve(Number(id), as, height === undefined ? undefined : Number(height));
    console.log(`send ${id}: ${as}`);
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  const { words, config } = args(process.argv.slice(2));
  switch (words[0]) {
    case "key":
      return key(config);
    case "check":
      return check(config);
    case "run":
      return run(config);
    case "resolve":
      return resolve(config, words.slice(1));
    default:
      console.log(USAGE);
      if (words[0] !== undefined && words[0] !== "help") process.exitCode = 2;
  }
}

main().catch((e) => {
  console.error(`blockula-donations: ${errorText(e).replace(/^Error: /, "")}`);
  process.exit(1);
});
