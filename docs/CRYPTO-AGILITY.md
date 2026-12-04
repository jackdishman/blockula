# Crypto agility: algorithm-tagged keys, signatures and addresses

Status: design draft, no implementation. Baseline: `main` at `cbf0a5a` (v1.0.15), chain `blockula-demo-2`; the binary supports protocol 2 (`SUPPORTED_PROTOCOL_VERSION`), with protocol 3 as its preview version. Source review: `pq-review/summary.md`, `notes.md` (not in this repo). Open questions 1–2 resolved from `types.rs`, `params.rs`, `econ.rs` and `consensus.rs`; an external design review's twelve findings were checked against the code and folded in (3 Dec 2026).

## 1. Goals and non-goals

Goals
- Identify the signature algorithm in every new encoding of a public key, signature and address, so a second scheme can be added without redefining existing byte layouts.
- Keep every existing address, account, key id, signed transaction and state record valid and byte-identical.
- Gate each new scheme by a governance-scheduled protocol upgrade (`ScheduleUpgrade`), as protocol 2 was gated.
- Add SLH-DSA (FIPS 205) as an optional hash-based backup, scoped to release signing and account recovery keys.
- Define a rotation path from one scheme to another using account key actions.

Non-goals
- Replacing ML-DSA-65 for consensus votes, certificates, epoch handoffs or validators' system txs.
- Signature aggregation, or any change to the attributable certificate (quorum 21 at `max_validators` = 31; 7-of-9 on `blockula-demo-2`).
- Changing BLAKE3-256 or the SMT/state-root format.
- Changing Ghost Mode circuits or note keys (separate `KEY_VERSION`/`NOTE_VERSION`).
- Changing the hybrid X25519+ML-KEM-768 P2P suite, or Fly TLS (tracked separately).
- Any change to the passkey PRF salt or the existing seed KDF contexts.

## 2. Current state (relevant facts)

- Address = `bech32m(prefix, BLAKE3(pubkey))` (prefix `boo`, or the testnet one); 32 hash bytes, no tag (`crypto::address_with_prefix`). `key_id` = hex BLAKE3(pubkey) (`types::key_id`), the same 32 bytes.
- Tx wire form = `signing_bytes ‖ pubkey(1,952) ‖ sig(3,309)` (`Tx::to_bytes`), where the signing bytes start with the domain `BLOCKULA_TX_V3` (`TX_DOMAIN`) and do not include the public key. Lengths are fixed constants (`crypto::PUBLIC_KEY_LEN`, `SIGNATURE_LEN`). `Tx::writes_as` and `Tx::size` take the tail as `public_key.len()/2 + signature.len()/2`. The JSON form (`struct Tx`, `deny_unknown_fields`, no version field) carries both as hex strings of exactly those lengths.
- Accounts already hold several keys: `Action::AddKey { key_id, label, role, public_key, pop }` (tag 2) and `RemoveKey { key_id }` with roles `Owner` and `Session`, both Owner-only, both immediate. `pop` signs `BLOCKULA_KEY_POP_V1 ‖ chain_id ‖ genesis_hash ‖ account ‖ key_id` under the FIPS 204 context `blockula/key-pop/v1`. Inside the action, `public_key` and `pop` are hex strings fixed at 3,904 and 6,618 characters. The pasteable form is the grant code `bkgrant1.<account>.<base64url(pk ‖ pop)>` (`sdk-ts/src/index.ts`), fixed at 1,952 + 3,309 bytes. State holds key ids only (`key_id → KeyRecord`: label, role, session counters), never public keys; an account holds at most `MAX_KEYS` = 16, and can't remove its last Owner. An account with no stored keys has one implicit Owner key, the one whose id is the address's 32 bytes (`State::keys_of`). The address does not change when keys are added or removed.
- State records are Borsh in declaration order (`ChainParams` in META `chain_params`, `Account`/`KeyRecord` in `ns::ACCOUNTS`); changing one changes every state root and bumps `SCHEMA_VERSION`. Records a feature adds in namespaces and META keys no earlier state has do not (`state/codec.rs`; programs did this in protocol 2).
- Validators sign their system txs (beacon commits and reveals, attestations, evidence, `UpdateValidator`, readiness, admissions) as ordinary `Tx`s with the ML-DSA-65 consensus key; `staking::system_tx_key` and `duty_of` match `r.consensus_key == tx.public_key` on the hex string.
- Consensus certificates are a signer set plus individual ML-DSA-65 signatures; handoffs use `BLOCKULA_HANDOFF_V3`.
- Releases: one ML-DSA-65 key signs `checksums.txt` into `checksums.txt.sig` (one JSON line; message `BLOCKULA_RELEASE_V1 ‖ file`; key id = hex BLAKE3(pk)). One pin (`~/.blockula/release-key-id`), rotated by a three-line statement the old key signs. Verifiers: `node/src/release_cli.rs`, `scripts/install.sh`, `mcp/src/release.ts`, `sdk-ts/src/release.ts`, `scripts/release-sig.mjs`; a test keeps the first three's built-in key id (empty today) equal.

## 3. Encoding

### 3.1 Algorithm identifiers

One byte `alg`, registry maintained in `docs/` and in `crypto.rs`:

| alg | Scheme | pk | sig | Roles the code allows |
|---|---|---:|---:|---|
| 0x01 | ML-DSA-65 (FIPS 204) | 1,952 | 3,309 | Owner, Session, Recovery |
| 0x02 | SLH-DSA-SHAKE-128s (FIPS 205) | 32 | 7,856 | Recovery |
| 0x03 | SLH-DSA-SHAKE-128f (FIPS 205) | 32 | 17,088 | Recovery |
| 0x00, 0xFF | reserved, invalid | | | |

A single byte is chosen over multicodec: no varint parsing in the consensus decoder, a closed registry controlled by governance, and no dependency on an external table. Ids are 1–63 so a set of them is a `u64` bitset (section 4). Which roles an algorithm may hold is a property of the binary, not a parameter. SHAKE vs SHA-2 parameter sets is open (question 7).

### 3.2 Public keys and signatures

Tagged forms: `pk_t = alg ‖ pk`, `sig_t = alg ‖ sig`. Each `alg` has fixed lengths, so decoding is `read 1 byte, look up length, read length`, and a tagged value is self-delimiting. Unknown `alg` or wrong length is a decode error. The signature `alg` must equal the key `alg`. SLH-DSA signatures are FIPS 205 pure mode (`slh_sign`), deterministic variant; tx signatures use the empty context, as ML-DSA-65 ones do.

### 3.3 Transaction format

V3 txs (domain `BLOCKULA_TX_V3`, untagged, ML-DSA-65) remain valid and unchanged: wire `signing_bytes ‖ pk ‖ sig`. V3 stays ML-DSA-65-only forever.

V4:

```
signing_bytes_v4 = "BLOCKULA_TX_V4" ‖ body ‖ pk_t      (body: V3's fields after the domain, chain_id … memo)
wire             = signing_bytes_v4 ‖ sig_t
```

The tagged key is inside the signing bytes, so a signature cannot be replayed as another algorithm; the wire form does not repeat it.

Decoder. `Tx::from_bytes` already discriminates on the leading domain: `BLOCKULA_GHOST_V1`, otherwise `BLOCKULA_TX_V3` or "not a v3 transaction". V4 is a third branch that after the body reads `alg` and the key at its length, then `alg` and the signature at its length. Both tx domains are 14 bytes and differ in the last, so neither is a prefix of the other and no version byte is needed (`BLOCKULA_TX_V2` is refused this way, by test).

Tail. For V4, `Tx::to_bytes`, `Tx::writes_as` and `Tx::size` append and count `sig_t` only; `pk_t` is already in the signing bytes. Keeping today's `pk + sig` tail would write and charge the key twice (+1,953 B for ML-DSA-65) and fail the canonical round trip. V3 keeps `pk + sig`.

In memory and JSON. `Tx` gains `alg: Option<u8>` (`#[serde(default, skip_serializing_if = "Option::is_none")]`, compatible with `deny_unknown_fields`). Absent means V3, whose JSON is byte-for-byte today's. Present (an integer) means V4: `public_key` and `signature` are hex of `pk_t` and `sig_t`, both tag bytes must equal `alg`, at that algorithm's tagged lengths. A V3-length (untagged) pair with `alg` present is refused; the version is never inferred from a length. Binaries before this one refuse the unknown field.

Also touched: `Tx::check_format`, `crypto::verify`, `signer_key_id`, `Tx::sign`, and the SDK mirrors (section 8). The account's V3 key and the same key in V4 form (`alg = 0x01`) are the same key, with the same key id.

### 3.4 Addresses and key ids

The legacy address is the hash of the *untagged* ML-DSA-65 key, unchanged. For `alg 0x01`:

`address = bech32m("boo", BLAKE3(pk))`

For any other scheme the hash input is tagged and domain-separated:

`address = bech32m("boo", BLAKE3("BLOCKULA_ADDR_V2" ‖ alg ‖ pk))`

- No existing address changes. The 32-byte payload and `boo1…` format stay; parsers and explorers need no change.
- New schemes' addresses cannot collide with legacy ones except by BLAKE3 collision.
- `key_id` follows the same rule.
- The address does not reveal the scheme. Rejected: embedding `alg` in the bech32m payload or HRP, which changes length and breaks `address_bytes` (`[u8; 32]`) across state keys for no security gain.
- An account exists once it is paid; its original key is whichever hashes to its address. An address derived from an SLH-DSA key can be paid, but its implicit Owner key can never sign: 0x02/0x03 are Recovery-only (3.1). Wallets must not derive receive addresses from them.

### 3.5 Tagged `AddKey` and proof of possession

`AddKey` (tag 2) is unchanged: hex fields at ML-DSA-65 lengths, `BLOCKULA_KEY_POP_V1`, `bkgrant1`, roles Owner and Session only (role tag 2 stays a decode error there). Stored multisig proposals and issued grant codes stay valid.

A new action, `AddKeyTagged` (new tag; 70–73 are free today), carries raw tagged bytes, not hex:

```
tag ‖ str(key_id) ‖ str(label) ‖ role ‖ pk_t ‖ pop_t
```

`key_id` is the 3.4 id of `pk_t`; `pop_t`'s `alg` must equal `pk_t`'s. Its proof of possession:

```
message = "BLOCKULA_KEY_POP_V2" ‖ str(chain_id) ‖ str(genesis_hash) ‖ str(account) ‖ str(key_id) ‖ pk_t
context = "blockula/key-pop/v2"   (FIPS 204 ctx for ML-DSA-65; FIPS 205 ctx for SLH-DSA, pure mode)
```

`pk_t` (and so `alg`) is signed, so a pop cannot be reused under another algorithm. Grant code: `bkgrant2.<account>.<base64url(pk_t ‖ pop_t)>`, lengths from `alg`.

Raw encoding is required, not an optimisation: a hex 128f pop is 34,178 characters, and any larger parameter set (192f: 35,664 B) would pass the u16 string length (65,535) and `MAX_TX_BYTES`.

## 4. Activation, gating and governance

### 4.1 Upgrade

A `ScheduleUpgrade` (supermajority, timelock, cancellable with `CancelUpgrade`) to the protocol version that ships this, called the activation version here, enables the new surfaces. `PREVIEW_PROTOCOL_VERSION` = 3 today already carries the randomness host functions; whether this ships in 3 or later is a release decision. Binaries that don't support the scheduled version halt at the activation height (`upgrade.rs`). No dual-format fork.

### 4.2 Admission gate

The codec is stateless and shared: `Action::decode_at` and `ProposalKind::check` serve V3, V4 and the action a `MultisigPropose` stores, which has no outer tx version. So a decoder that accepts a new surface accepts it anywhere, and an older binary rejects the same block as unparseable. Every new surface is therefore refused in `State::admit` (top-level and inside `MultisigPropose`, as `programs::params::admit` does) until `upgrade::version_at(height)` reaches the activation version, so a block carrying one is invalid on both binaries:

- V4 txs;
- `AddKeyTagged`, and with it `KeyRole::Recovery`;
- `InitiateRecovery`, `CancelRecovery`, `ExecuteRecovery` (section 5.2);
- `ParamChange` of `enabled_owner_algs`, `enabled_recovery_algs` or `recovery_delay_blocks` (refused in the codec's words, "unknown parameter", as dormant `program_*` keys are).

After activation, a V3 tx still cannot carry `AddKeyTagged` or `InitiateRecovery`, top-level or nested: those need a V4 tx. `CancelRecovery` and a `MultisigApprove` of a stored `AddKeyTagged` may be V3.

Before signature verification. `screen_gossip`, `POST /api/tx` and block verification run `check_tx_unproven` / `check_txs`, and so `verify_signature()`, before `State::admit`. Each gets a screen ahead of that, read under the lock it already takes, the way `ghost_off` short-circuits ghost txs: refuse a V4 tx before activation, and refuse any tx whose signer key (`key_id` of the carried key, one BLAKE3) isn't on `tx.from` with a role whose set enables its `alg`. No signature of a disabled or pre-activation algorithm, or of a key the account doesn't hold, is verified.

### 4.3 Algorithm sets

Two bitsets (`u64`, bit `1 << alg`) and a delay, all `ParamChange` keys:

| Key | Default | Meaning |
|---|---|---|
| `enabled_owner_algs` | `{0x01}` | algorithms an Owner or Session key may sign with or be added with |
| `enabled_recovery_algs` | empty | the same for Recovery keys |
| `recovery_delay_blocks` | to be set (question 8) | delay before a recovery may execute |

Invariants, in code, checked when a proposal is made and again when it executes:
- only bits of known algorithms that the binary allows in that role (3.1); bit 0 never (0xFF is unrepresentable);
- `enabled_owner_algs` is never empty;
- a proposal changes exactly one bit of one set, so each algorithm gets its own vote and timelock;
- all three keys are `params::tokens_only`: token supermajority, never the bootstrap council.

A disabled algorithm still decodes; its keys can't sign or be added. Removing an algorithm uses the same proposal path.

Not covered by the sets: consensus votes, certificates, handoffs and validators' system txs stay ML-DSA-65 (untagged, or V4 with tag 0x01) whatever `enabled_owner_algs` says. `system_tx_key` and `duty_of` strip the tag before comparing a V4 key with the stored `consensus_key`.

Because SLH-DSA is Recovery-only, `enabled_owner_algs` can only hold 0x01 with this binary, and the non-empty rule means 0x01 cannot be disabled for Owners until a later binary ships a second Owner-capable algorithm and governance enables it (section 5.3).

### 4.4 State

`ChainParams`, `Account` and `KeyRecord` keep their Borsh layout. Everything new lives where no earlier state has anything, each value led by a format byte, absent until first written (the protocol-2 programs pattern), so activation alone changes no state root, `SCHEMA_VERSION` doesn't move, and the replay corpus stays byte-identical before activation:

- META `key_algs`: a sorted `key → u64` map holding the three parameters; a missing key or record reads as its default. First written by the first executed `ParamChange`.
- Namespace `KEY_ALGS`: `(account, key_id) → u8`, written when a key of `alg ≠ 0x01` is added, deleted with the key. Absent = 0x01. This is what lets `/api/account` and the wallet label a cold Recovery key that has never signed, and what the pre-verification screen reads.
- Namespace `PENDING_RECOVERIES`: `account → record` (section 5.2).

`KeyRole::Recovery` is a new last variant (Borsh and wire tag 2, no fields); existing records' bytes don't change. Namespace numbers 73+ are free today.

- Per `docs/` wording, use "programs", not "contracts".

## 5. Key rotation, recovery and migration

### 5.1 Rotation

1. Owner key K1 signs `AddKeyTagged { key_id(K2), role: Owner, pk_t(K2), pop_t }` in a V4 tx (or today's `AddKey` if K2 is ML-DSA-65).
2. After K2 is observed active, K2 signs `RemoveKey { key_id(K1) }`.
3. Address and balances are unchanged. Wallets keep displaying the original address.

Both keys are Owners in between. Each tx is signed by one key; dual control is only the multisig feature (M-of-N), unchanged.

### 5.2 Recovery keys

A Recovery key is added by an Owner with `AddKeyTagged { role: Recovery }`; its `alg` must be in `enabled_recovery_algs`. It is created cold, signs rarely, and so tolerates SLH-DSA's large, slow signature; SLH-DSA is stateless, so there is no counter to lose (unlike XMSS/LMS). `AddKey`, `AddKeyTagged` and `RemoveKey` stay Owner-only and immediate. A Recovery key signs exactly three actions, all on its own account:

| Action | Signed by | Effect |
|---|---|---|
| `InitiateRecovery { key_id, label, pk_t, pop_t, remove: [key_id] }` | a Recovery key, V4 | Checks the new Owner key's pop (V2) and that its `alg` is in `enabled_owner_algs`; stores a pending record `{ recovery_key, key_id, label, alg, remove, initiated_at, executable_at = height + recovery_delay_blocks }`. One pending record per account: a second is refused at admission, uncharged. |
| `CancelRecovery {}` | any Owner key, or the initiating Recovery key | Deletes the pending record. |
| `ExecuteRecovery {}` | the initiating Recovery key | From `executable_at`: removes the listed keys that are still present, adds the new Owner key, deletes the record. |

Rules:
- `tx.tip == 0` for every tx a Recovery key signs (audit F01: a key that can't move funds can't pay a proposer either); it pays only the burned base fee.
- Last owner: a recovery may remove every existing Owner, because it adds the new one in the same step. It must add one; there is no remove-only recovery.
- `MAX_KEYS`: the count after the removals plus the new key must be ≤ 16, checked at initiation and again at execution.
- At execution the Recovery key must still be on the account and the new key's `alg` still enabled, else it fails.
- A pending record lapses `recovery_delay_blocks` after `executable_at`; a lapsed one is replaced by the next initiation. Removing the Recovery key deletes its pending record.
- No Recovery keys on a multisig (SF-11): `AddKeyTagged { role: Recovery }` is refused on a multisig account, `MultisigCreate` is refused while the account holds a Recovery key or a pending recovery, and the three recovery actions are refused on a multisig. Otherwise one key would bypass M-of-N, which `check_multisig_admission` only enforces for Owner keys.

Limits to state plainly: an Owner can cancel indefinitely and remove the Recovery key, so recovery helps when the Owner key is lost or its algorithm is disabled (a disabled key can't sign a cancel), not against a compromised Owner. A compromised Recovery key can only re-initiate after each cancel, burning base fees, until an Owner removes it.

### 5.3 If ML-DSA-65 is broken

The sequence, in order:

1. A binary ships a second Owner-capable algorithm X (none is specified here; question 4), activated by `ScheduleUpgrade`.
2. A proposal enables X in `enabled_owner_algs`.
3. Accounts rotate (5.1) while their ML-DSA-65 keys still work. Governance voters are Owner keys, so enough of them must hold X keys before the next step, or later votes can't reach quorum.
4. A proposal disables 0x01 in `enabled_owner_algs`. ML-DSA-65 Owner and Session keys stop signing. An account that registered a Recovery key beforehand installs an X Owner through 5.2; its old Owners can't cancel.
5. Consensus and validator system txs are still ML-DSA-65: step 4 protects accounts only. A real break also needs the consensus scheme replaced (section 7), a separate upgrade.

Accounts with neither an X key nor a Recovery key at step 4 are stranded (question 4). This is the case for making Recovery keys easy to adopt early.

### 5.4 Key derivation

SLH-DSA keygen from a 32-byte seed, one rule for every implementation (`n` = 16 for 128s/128f; `<hex>` is `alg` as two lowercase hex digits):

```
seed32  = BLAKE3-KDF("blockula passkey recovery v1 alg=<hex>", PRF output)     passkey-derived
        | wordsToSeed(24 words)                                                 offline kit
seed_3n = BLAKE3-KDF-XOF("blockula slh-dsa keygen v1 alg=<hex>", seed32, 3·n)
SK.seed ‖ SK.prf ‖ PK.seed = seed_3n                                            (n bytes each, in that order)
(pk, sk) = slh_keygen_internal(SK.seed, SK.prf, PK.seed)                        (FIPS 205)
```

`blockula passkey wallet v1` stays the ML-DSA-65 seed context. FIPS 205 allows seeded keygen only through `slh_keygen_internal`; whether the chosen library exposes it, and its validation status, is question 5.

## 6. Where SLH-DSA fits

Where a signature is rare, size is irrelevant and a hash-only assumption is the point: release signing (6.3) and account Recovery keys (5.2). Not for consensus, ordinary txs, Owner or Session keys, or passkey-derived hot keys.

### 6.1 Parameter sizes (FIPS 205, Table 2)

| Set | n | pk | sk | signature | Security category |
|---|---:|---:|---:|---:|---|
| SLH-DSA-128s | 16 | 32 | 64 | 7,856 | 1 |
| SLH-DSA-128f | 16 | 32 | 64 | 17,088 | 1 |
| SLH-DSA-192s | 24 | 48 | 96 | 16,224 | 3 |

Cross-check, `sig = n·(1 + k·(a+1) + h + d·len)`, `len = 2n + 3`:
- 128s (`h=63, d=7, a=12, k=14`): 16·(1 + 182 + 63 + 245) = 7,856.
- 128f (`h=66, d=22, a=6, k=33`): 16·(1 + 231 + 66 + 770) = 17,088.
- 192s (`h=63, d=7, a=14, k=17`): 24·(1 + 255 + 63 + 357) = 16,224.

Implementations must still pass NIST ACVP vectors (section 9).

### 6.2 Size math against ML-DSA-65

Per-transaction key+signature overhead (body ~250 B; a transfer on `blockula-demo-2` is 234 B of body, 5,495 B in all):

| Scheme | pk+sig | vs ML-DSA-65 (5,261) | tx total (250 B body) |
|---|---:|---:|---:|
| ML-DSA-65 untagged (V3) | 5,261 | 0 | 5,511 |
| ML-DSA-65 tagged (V4) | 5,263 | +2 | 5,513 |
| SLH-DSA-128s tagged | 7,890 | +2,629 | 8,140 |
| SLH-DSA-128f tagged | 17,122 | +11,861 | 17,372 |

Key actions are larger because they carry a key and a pop. Today's ML-DSA-65 `AddKey` (hex) is about 16,020 B. Recovery txs, exact from the encodings in 3.5 and 5.2 (envelope 161 B on `blockula-demo-2`, 8-character label, one key in `remove`, V4 tail):

| Tx | Signed by | 128s | 128f |
|---|---|---:|---:|
| `AddKeyTagged` registering the Recovery key (action 7,968 / 17,200) | ML-DSA-65 Owner, V4 | 13,392 | 22,624 |
| `InitiateRecovery` with a new ML-DSA-65 Owner (action 5,408) | Recovery key | 13,459 | 22,691 |
| `ExecuteRecovery`, or `CancelRecovery` by the Recovery key | Recovery key | 8,052 | 17,284 |
| `CancelRecovery` | ML-DSA-65 Owner, V3 | 5,423 | 5,423 |

(With hex fields the registration would have been 21,286 / 39,750 B.) So the cost is a handful of rare 8–23 KB txs, not a per-tx tax.

Caps and fees (from `types.rs`, `params.rs`, `econ.rs`):
- Ordinary txs are bounded by `MAX_TX_BYTES` = 65,536 B (`Tx::max_bytes`). The largest recovery tx (22,691 B) uses 35%. Program uploads (`MAX_CODE_TX_BYTES`, 320 KiB) and ghost txs (`MAX_GHOST_TX_BYTES`, 1 MiB, held to `ghost_max_tx_bytes`, default 256 KiB) have their own bounds.
- `MAX_MULTISIG_ACTION_BYTES` = 12 KiB caps a multisig proposal's nested action. A nested `AddKeyTagged` of an ML-DSA-65 Owner (5,341 B) fits. It is not a Recovery path, because multisig accounts can't hold Recovery keys (5.2). If that policy changes: a nested 128s registration (7,968 B) fits, a 128f one (17,200 B) does not.
- `max_block_bytes` is a governance parameter, default 2 MiB, range 64 KiB to `CODEC_MAX_BLOCK_BYTES` (4 MiB), counting the txs' wire bytes, not the certificate (`consensus::check_slot`). The largest recovery tx is 1.1% of a 2 MiB block.
- The base fee already scales with size ("priced by bytes because post-quantum signatures are big"): `FeeSlot::fee` = `flat + rate × size / 1000`, at the floor `10_000 + 10 × size` drops (`min_fee`; both floor values are governance parameters; 1 FANG = 10^9 drops). At the floor: a 5,511 B transfer costs 65,110 drops; 128s registration 143,920, initiation 144,590, execution 90,520; the largest, the 128f initiation, 236,910 drops (0.00023691 FANG). The rate rises up to 12.5% a block while blocks are over half full. No size surcharge is needed.

Consensus certificates (not proposed), by `epochs::quorum`:

| Quorum | ML-DSA-65 | SLH-DSA-128s | SLH-DSA-128f |
|---|---:|---:|---:|
| 21 of 31 (`max_validators` default) | 69,489 | 164,976 (+95,487) | 358,848 (+289,359) |
| 7 of 9 (`blockula-demo-2` today; the live set's size is operational, not in this repo) | 23,163 | 54,992 (+31,829) | 119,616 (+96,453) |

With SLH-DSA signing time, this is why consensus stays on ML-DSA-65.

State: an account's key entry stays a 32-byte key id and a `KeyRecord`; a non-ML-DSA key adds one `KEY_ALGS` row (1 byte of value), a pending recovery one bounded record.

Cost notes (estimates, to be measured): SLH-DSA verification is sub-millisecond to low milliseconds; `s` sets sign in hundreds of ms to seconds on a laptop; `f` sets sign about an order of magnitude faster at 2.2× the size. Recommended default: 128s. Category 1 is below ML-DSA-65's category 3; 192s (16,224 B) matches it (question 7).

### 6.3 Release signatures

- Files: `checksums.txt.sig` (ML-DSA-65, unchanged) and `checksums.txt.slh`: one JSON line `{"format":"blockula-release-signature-v2","alg":2,"key_id","public_key","signature"}` (hex, untagged; `alg` names the scheme). Message `BLOCKULA_RELEASE_V1 ‖ file bytes`, as today; SLH-DSA pure, empty context, deterministic. `key_id` = hex BLAKE3(`BLOCKULA_ADDR_V2 ‖ alg ‖ pk`) (3.4). A 128f `.slh` (~34 KB) fits `SIG_CAP` (64 KiB).
- Policy `both` (production default): both files present, each verifying against its own pin. An absent or failing `.slh` fails the release; there is no "either" mode, since an ML-DSA forger would simply omit the second file.
- Policy `slh-only` (emergency, after an ML-DSA-65 compromise): the `.sig` is ignored. Selected only by the operator's explicit flag or environment, never by anything a release source sends and never automatically.
- Pins: `release-key-id` keeps its one-line format; a second file `release-key-id-slh` pins the SLH-DSA key. Built-ins: a second constant beside `BUILTIN_KEY_ID` in `release_cli.rs`, `scripts/install.sh` and `mcp/src/release.ts`, kept equal by the existing lockstep test. Until an SLH-DSA key id is built in or pinned, verification is today's single-key check; once one is, `both` applies and can't be dropped.
- Rotation: the three-line statement is unchanged (`old`'s id says which pin it replaces). Under `both` it needs both current keys' signatures, for either key. Under `slh-only` the SLH-DSA key alone rotates the ML-DSA-65 key. The ML-DSA-65 key alone never rotates the SLH-DSA key; a lost SLH-DSA key is re-pinned out of band.
- `release fetch` also writes `checksums.txt.slh`, and refuses it as a named file as it does the other two.
- All five verifiers implement the same policy and formats: `node/src/release_cli.rs`, `scripts/install.sh`, `mcp/src/release.ts`, `sdk-ts/src/release.ts`, `scripts/release-sig.mjs` (with a shared selftest vector, as today).

## 7. Validator consensus considerations

- Validator keys, votes, certificates, handoffs and system txs stay ML-DSA-65, outside the algorithm sets (4.3). Attributable certificates need per-validator signatures; SLH-DSA-128s would add ~95 KB per block at 21-of-31 (6.2).
- Handoff messages (`BLOCKULA_HANDOFF_V3`) and the validator-set hash (`BLOCKULA_SET_V1:` over keys) are untagged ML-DSA-65 key strings. A second consensus scheme would need `BLOCKULA_HANDOFF_V4` / `BLOCKULA_SET_V2` with tagged keys, plus a Commonware scheme implementation. Not in scope; recorded so the decision is explicit, and because 5.3 step 5 depends on it.
- Validators must run the activation-version binary before activation, because the tx decoder changes. The consensus key does not rotate under this design (question 3).
- P2P peer authentication uses ML-DSA-65 identities; unchanged.

## 8. SDK, wallet and passkey impacts

- `sdk-ts`: `type Alg = 0x01 | 0x02 | 0x03`; `Wallet` holds `alg`. `signingBytes(tx)` and `txSize(tx)` take an `UnsignedTx` with no key and stay as they are for V3; V4 gets added helpers or options taking `pk_t` (signing bytes) or `alg` (size, since lengths are fixed per algorithm), so the change is non-breaking. Tagged encode/decode, 3.4 addresses, `AddKeyTagged`, the recovery actions, `BLOCKULA_KEY_POP_V2`, `bkgrant2` beside `bkgrant1`, 5.4 keygen. ML-DSA and SLH-DSA via `@noble/post-quantum`.
- `sdk-ts/src/proof.ts`: `decodeAccount` throws on any key role tag but 0 and 1, so `provenAccount` fails for an account with a Recovery key. It must accept tag 2 in a released SDK before any chain enables a recovery algorithm. A key's `alg` and a pending recovery are proven from their own namespaces (`/api/proof`).
- MCP (`mcp/src/index.ts`): draft pricing (`feeFor` → `baseFee(draft)`, which has no key) and `withNonce` (strips and re-signs) assume the V3 tail; both need the wallet's `alg` if the agent key ever signs V4. The agent key stays ML-DSA-65 V3 in this design.
- `sdk-py`: today it encodes only `transfer` and `register_name`, has no signature verification, and refuses mainnet. Scope here is at most V4 signing bytes and `base_fee` for ML-DSA-65 so cross vectors cover it; key actions and SLH-DSA wait until it grows them (question 6).
- Wallet (`/wallet/`): key list with scheme labels from `KEY_ALGS`; a Recovery key flow warning that SLH-DSA signing is slow, showing a pending recovery and its cancel; recovery kits need an `alg` label (the 24 words stay a 32-byte seed, expanded per 5.4).
- Passkeys: the PRF output is the root; each context derives a separate seed. A passkey can hold an ML-DSA-65 hot key and an SLH-DSA recovery key, but both then fall to one PRF compromise. Real separation needs a recovery key from an offline seed or hardware; the wallet must say so.
- Explorer/API: `/api/account` `keys[]` gains `alg` and a `recovery` role, and the account its pending recovery; `/api/tx` gains `alg`. Existing fields are unchanged. `/api/params` lists the three new keys once they exist.

## 9. Test vectors

- ML-DSA-65: reuse the NIST ACVP and Wycheproof vectors (`kat.rs`). Add `alg‖pk`, `alg‖sig`, V4 round trips (wire and JSON; size = signing bytes + `sig_t`), and the address of one key under the V3 and V4 paths (equal).
- SLH-DSA-128s and 128f: NIST ACVP keyGen/sigGen/sigVer; 5.4 keygen from fixed seeds (passkey and kit paths); pk = 32 and sig = 7,856 / 17,088 in a unit test.
- Negative: unknown `alg`; key/signature `alg` mismatch; wrong length; reserved 0x00/0xFF; JSON with `alg` and V3 lengths; V4 with the key repeated in the tail; each gated surface before activation, top-level and inside `MultisigPropose`; `AddKeyTagged` or `InitiateRecovery` in a V3 tx; disabled owner and recovery algorithms, refused before signature verification; a pop under the wrong key, the wrong `alg`, or V1 for a tagged add; a Recovery key signing a transfer, `AddKey`, or with a tip; execute before the delay, after a cancel, after lapse; recovery over `MAX_KEYS`; Recovery key on a multisig; a `ParamChange` flipping two bits, emptying the owner set, or setting a Recovery-only bit in it; a V4-tagged consensus key on a system tx (accepted).
- Addresses: legacy address unchanged for a fixed ML-DSA key (golden file from current `main`); SLH-DSA address with `BLOCKULA_ADDR_V2`.
- Cross-implementation: Rust and TS (and Python where it implements the surface) produce identical bytes; vectors live beside the existing ones, `node/testdata/cross/` and `sdk-ts/test/*-vectors.json`.
- Replay corpus: `node/testdata/replay` passes unchanged on the new binary at every pre-activation height (4.4).
- Release: `.slh` selftest vector shared by the five verifiers; `both` refusing a missing `.slh`; rotation cases of 6.3.

## 10. Phased rollout and rough effort

Engineer-weeks for one engineer familiar with the repo, excluding governance waits. Unmeasured.

| Phase | Content | Effort |
|---|---|---|
| 0 | Review of this doc; decide open questions; golden files of current addresses and txs | 0.5 wk |
| 1 | Release-key ceremony (ML-DSA-65) and the SLH-DSA second signature, pins, rotation and `release fetch` across the five verifiers; no chain change | 1.5 wk |
| 2 | Registry, tagged encodings, V4 decode, admission gate and pre-verification screen, new META/namespaces, address rules, Rust vectors | 3 wk |
| 3 | `sdk-ts`, MCP pricing and wallet: V4, tagged keys, key list, `proof.ts`; `sdk-py` V4 parity | 2 wk |
| 4 | `Recovery` role, the three recovery actions, algorithm-set parameters, SLH-DSA on a testnet, 5.4 derivation | 3 wk |
| 5 | External review of the encoding and recovery logic; testnet soak with a scheduled upgrade | 2 wk elapsed, 0.5 wk effort |
| 6 | Governance proposals: schedule the activation version, then enable 0x02 for recovery (approval required per standing rules; this doc authorizes no proposal or vote) | governance time |

Total: about 10–11 engineer-weeks, plus review and governance time. Phase 1 is independent and can ship first.

## 11. Open questions

1. Resolved (3.3): no numeric tx-version field on the wire; the leading domain is the discriminator, and V4 is a third prefix. V4's wire form is `signing_bytes_v4 ‖ sig_t` with `pk_t` inside the signing bytes, so the tail is the signature only. JSON marks V4 with `alg`. The decoder is stateless, so activation is gated at admission, for every new surface (4.2).
2. Resolved (6.2, 3.5): 64 KiB/tx, 2 MiB/block of tx bytes (range 64 KiB–4 MiB); fees already scale by byte, no surcharge. Tagged key actions carry raw bytes, so recovery txs are 8–23 KB (about 91k–237k drops at the floor). The 12 KiB multisig action cap is not on a Recovery path, since multisig accounts hold no Recovery keys.
3. Validator key rotation: out of scope here, but does the handoff mechanism need a rotation action before any change to the validator scheme? 5.3 step 5 depends on the answer.
4. Stranded accounts, and the fallback: 0x01 can't be disabled for Owners until a second Owner-capable algorithm exists (4.3), and none is chosen. Which one (or SLH-DSA made Owner-capable by an emergency upgrade)? And what, if anything, do accounts with neither that key nor a Recovery key get once 0x01 is disabled?
5. Library choice and validation status for SLH-DSA in Rust (the node pins `ml-dsa = 0.1.2`), and whether it exposes `slh_keygen_internal` for 5.4.
6. Python SDK: does it get SLH-DSA and key actions at all, given its minimal scope today?
7. SHAKE vs SHA-2 parameter sets for SLH-DSA, and 128s vs 192s for a category-3 match with ML-DSA-65.
8. `recovery_delay_blocks`: its default and bounds, and whether an account may set a longer delay than the chain's. (The draft makes it a chain parameter.)
9. Is the 1-byte tag enough, or should the registry include a parameter-set version for future FIPS revisions? (A new alg id per parameter set is the current answer.)
