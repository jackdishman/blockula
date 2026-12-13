// The planned 2-of-3's record, offline: the checked-in file says what was decided and claims nothing more.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

interface Signer {
  id: number;
  holder: string;
  status: string;
  blockula: { name: string; account: string; owner_key_id: string } | null;
  base_signer_address: string | null;
}

const RAW = readFileSync(new URL("../config/multisig.json", import.meta.url), "utf8");
const CONFIG = JSON.parse(RAW) as { planned: boolean; created_onchain: boolean; threshold: number; signers: Signer[] };

test("the record is a plan for a 2-of-3, with nothing created on chain", () => {
  assert.equal(CONFIG.planned, true);
  assert.equal(CONFIG.created_onchain, false);
  assert.equal(CONFIG.threshold, 2);
  assert.equal(CONFIG.signers.length, 3);
  assert.deepEqual(CONFIG.signers.map((s) => s.id), [1, 2, 3]);
  assert.deepEqual(CONFIG.signers.map((s) => s.holder), ["owner", "bot (blockula-bat)", "to be chosen"]);
  for (const s of CONFIG.signers) assert.ok(typeof s.status === "string" && s.status !== "", `signer ${s.id}`);
});

test("signer 1 has a Blockula identity and no Base address yet; the others have neither", () => {
  const [one, two, three] = CONFIG.signers;
  assert.deepEqual(Object.keys(one.blockula ?? {}), ["name", "account", "owner_key_id"]);
  assert.equal(one.blockula?.name, "dish.boo");
  assert.match(one.blockula?.account ?? "", /^boo1[02-9ac-hj-np-z]{58}$/);
  assert.match(one.blockula?.owner_key_id ?? "", /^[0-9a-f]{64}$/);
  for (const s of [two, three]) assert.equal(s.blockula, null, `signer ${s.id}`);
  for (const s of CONFIG.signers) assert.equal(s.base_signer_address, null, `signer ${s.id}`);
});

test("the record keeps the wording rules and holds nothing secret", () => {
  assert.ok(!/contracts?|mainnet|investors?|[–—]/i.test(RAW));
  assert.ok(!/seed|private[_ ]key|secret_key/i.test(RAW));
  // The only 64-hex string is signer 1's public key id.
  assert.deepEqual(RAW.match(/[0-9a-f]{64}/g), [CONFIG.signers[0].blockula?.owner_key_id]);
});
