# Post-quantum transport

Blockula signs everything with ML-DSA-65, and since protocol v1 its network traffic is keyed post-quantum too. This page covers the validator p2p handshake (CRY-1 / DEC-9) and the node's HTTPS.

| Link | Key exchange | Peer authentication | Encryption |
|---|---|---|---|
| Validator ↔ validator (p2p) | **Hybrid X25519 + ML-KEM-768**, one fixed suite | ML-DSA-65 | ChaCha20-Poly1305 |
| Node → HTTPS (GitHub checks, `join`, tx forwarding, sync) | `X25519MLKEM768` offered first; X25519 if the server lacks it | WebPKI certificates (classical) | TLS 1.3 AEAD |
| Users → public RPC | A hosted chain (`deploy/host-chain.sh`): `X25519MLKEM768` first, X25519 for clients without it. Elsewhere, whatever the TLS edge negotiates (see [Public RPC](#public-rpc-inbound-https)) | WebPKI certificates (classical) | TLS 1.3 AEAD |

## Threat model

- **Harvest now, decrypt later.** Someone records validator traffic today and gets a quantum computer later. Before this change the only secret input to the session keys was an X25519 shared secret, which Shor's algorithm recovers from the two public keys on the wire; replaying the public transcript then gives both AEAD keys. Now the keys also depend on an ML-KEM-768 shared secret, and an attacker has to break both.
- **Active quantum attacker.** Peers authenticate with ML-DSA-65 over the whole transcript, so nobody can impersonate a validator or sit in the middle, now or retroactively. That was already true.
- **What's at stake on p2p.** Votes, certificates and blocks are public anyway, and validator addresses are in genesis. What recorded traffic reveals is mempool gossip: transaction bytes before inclusion and which validator relayed what, when. It's metadata, not keys. The larger exposure is the user → RPC link, which ties a user's IP to their transactions (see [HTTPS](#https)).
- **A floor, not a cliff.** If ML-KEM-768 or the `ml-kem` crate turns out broken, confidentiality falls back to X25519 alone, which is where it was before, not below.
- **Unchanged and out of scope:** handshakes reveal both identities to observers, message sizes and timing are visible (no padding), and a stolen static key exposes future sessions. These are the upstream protocol's stated limits.

## What changed

- `node/vendor/commonware-stream` is Commonware's `commonware-stream` 2026.9.0 with a hybrid handshake (`src/hybrid.rs`, about 440 lines without comments) in place of `commonware-cryptography`'s X25519 one. `node/Cargo.toml` patches it in with `[patch.crates-io]`. Provenance, the exact diff and the re-port plan are in [VENDORED.md](../node/vendor/commonware-stream/VENDORED.md); `verify-vendor.sh` re-checks them.
- `commonware-p2p` and `commonware-cryptography` are untouched. p2p only calls `encrypted::{dial, listen}` and their `Config`, `Sender` and `Receiver`, whose signatures didn't change. The AEAD, its counter nonces and the record framing are upstream's.
- New dependency: RustCrypto `ml-kem` pinned `=0.3.2` with `zeroize` (the newest release on 2026-10-14; no advisories on OSV).
- `/api/status` reports `crypto.p2p_transport: "hybrid X25519 + ML-KEM-768 key exchange, ChaCha20-Poly1305, ML-DSA-65 peer auth (_BLOCKULA_STREAM_HANDSHAKE_X25519MLKEM768_V1)"`. The node builds it from `SUITE` and `PROTOCOL`, which only the vendored `hybrid` module exports, and depends on `commonware-stream` directly: if the patch stops applying (say a `commonware-p2p` bump the vendored version no longer satisfies), the node fails to compile instead of linking the classical handshake with only a cargo warning. The test `api::tests::vendored_stream_is_linked` also fails if the lockfile holds a second, registry copy of `commonware-stream`.

## The handshake

Message count and round trips are unchanged: the dialer sends its identity, then the three handshake messages follow (1.5 round trips).

```
dialer D                                                     listener L
  pk_D ─────────────────────────────────────────────────────▶  bouncer: is pk_D a peer we accept?
  Syn    t_D ‖ ek_M (1,184 B) ‖ X_D (32 B) ‖ sig_D ──────────▶  check t_D, verify sig_D
                                                               (ct_M, ss_M) = ML-KEM.Encaps(ek_M)
                                                               ss_X = X25519(x_L, X_D)
         ◀────────── SynAck   t_L ‖ ct_M (1,088 B) ‖ X_L (32 B) ‖ sig_L ‖ conf_l2d
  check t_L, verify sig_L
  ss_M = ML-KEM.Decaps(dk_M, ct_M)
  ss_X = X25519(x_D, X_L), check conf_l2d
  Ack    conf_d2l ───────────────────────────────────────────▶  check conf_d2l
```

`ek_M`, `dk_M`, `x_D`, `x_L` are fresh per connection. Both signatures and both confirmations are over one BLAKE3 transcript:

```
T = Transcript::new("blockula/<chain_id>/p2p_STREAM", V1).fork("_BLOCKULA_STREAM_HANDSHAKE_X25519MLKEM768_V1")
T ← t_D, pk_L, pk_D, ek_M ‖ X_D           sig_D = ML-DSA-65.Sign(sk_D, T)
T ← t_L, ct_M ‖ X_L                       sig_L = ML-DSA-65.Sign(sk_L, T)
T ← ss_M ‖ ss_X                           (one 64-byte packet, ML-KEM first)
key_l2d = T.noise("cipher_l2d")           key_d2l = T.noise("cipher_d2l")
conf_l2d = T.fork("confirmation_l2d")     conf_d2l = T.fork("confirmation_d2l")
```

Sizes with the node's ML-DSA-65 identities (each frame also has a 1–2 byte length prefix):

| Frame | Before (X25519) | After (hybrid) |
|---|---|---|
| Dialer identity | 1,952 B | 1,952 B |
| `Syn` | 3,349 B | **4,533 B** |
| `SynAck` | 3,381 B | **4,469 B** |
| `Ack` | 32 B | 32 B |
| Total | 8,714 B | 10,986 B (+2,272 B, +26%) |

The whole handshake still fits in one initial TCP congestion window (10 × 1,460 B), so it shouldn't cost an extra round trip. Steady-state traffic is unchanged (same AEAD, same framing). CPU cost: about +80 µs per handshake (see [Test evidence](#test-evidence)).

### Why this construction

- **The combiner is the transcript.** Both secrets are hashed together with every public input: the namespace, both timestamps, both identities, `ek_M`, `X_D`, `ct_M`, `X_L`. Keys derived from that stay secret if either secret does; this is the standard hash-based KEM combiner (Giacon, Heuer, Poettering, "KEM Combiners", PKC 2018; Bindel et al., "Hybrid Key Encapsulation Mechanisms and Authenticated Key Exchange", PQCrypto 2019). It's the shape TLS uses for `X25519MLKEM768` (concatenate the secrets, run the key schedule over a transcript that covers both shares), and it binds more than X-Wing, which leaves `ek_M` and `ct_M` out of its hash. No new hash function enters the key schedule.
- **One suite, no negotiation.** There is nothing for an attacker to downgrade. A node on the classical transport fails closed against a hybrid one: the `Syn` layouts differ, so each side rejects the other's (a classical listener refuses the larger frame, a hybrid listener fails to decode the smaller one), and even with sizes forced equal the signatures cover transcripts with different protocol labels.
- **ML-KEM first** in each concatenation, the byte order of TLS `X25519MLKEM768` and X-Wing. The key share (1,216 B) and reply (1,120 B) have X-Wing's sizes, so moving to a standard hybrid KEM later keeps message sizes.
- **Transcript framing V1 and a new label.** V1 framing is injective for any packet history, which removes the uniqueness argument V0 needs; the label separates this protocol from the classical one cryptographically.
- **Both identities before the dialer signs** (upstream committed the dialer's own key after its signature). Commonware's next handshake version does the same.
- **Not PQ-only.** ML-KEM-768 alone (what Commonware's draft #5183 does) saves 64 bytes and drops the classical floor, while the `ml-kem` crate is unaudited. Not the `x-wing` crate either: same sizes and security here, but another KDF layer and a draft we'd have to track.

### Implementation details that matter

- **Decode-time key validation.** The listener checks `ek_M` (the FIPS 203 §7.2 modulus check) while decoding `Syn`, so a malformed key is dropped before any signature work.
- **Work before authentication is unchanged.** The listener runs the bouncer on the dialer's identity, then verifies `sig_D`, and only then encapsulates. Each side decapsulates only after verifying the other's signature.
- **Bad ciphertexts.** ML-KEM decapsulation never fails: a forged `ct_M` yields an unrelated secret (implicit rejection), and key confirmation catches it.
- **Low-order X25519 keys** from either side are rejected (the all-zero-output check upstream already had).
- **Secrets.** The ML-KEM seed and the combined secret live in `Zeroizing` buffers, the X25519 secret in Commonware's `Secret`; the expanded decapsulation key is rebuilt from the seed when needed and wiped on drop (`ml-kem`'s `zeroize` feature).
- **Randomness** all comes from the runtime context passed to `dial`/`listen`, so handshakes stay reproducible under Commonware's deterministic runtime.

## Test evidence

`cargo test --manifest-path node/Cargo.toml -p commonware-stream` runs 55 tests: upstream's 20 stream and codec tests (now over the hybrid handshake) and these:

| What | Tests |
|---|---|
| Round trips, ed25519 and ML-DSA-65 identities, handshake functions and full `dial`/`listen` over a mock channel | `round_trip_*`, `stream_round_trip_mldsa`, `random_identities_handshake` |
| Exact sizes (the table above), checked against the ML-KEM types and the classical messages | `sizes` |
| Every field of `Syn`, `SynAck` and `Ack` with bits flipped (first, middle and last byte): rejected at decode or by the handshake, never accepted | `tampered_syn_fails`, `tampered_syn_ack_fails`, `tampered_ack_fails` |
| A listener that alters its ML-KEM ciphertext and re-signs it fails key confirmation | `resigned_bad_ciphertext_fails_confirmation` |
| Seven low-order X25519 encodings, from the dialer and from the listener, each re-signed | `low_order_x25519_from_*` |
| Invalid ML-KEM keys fail decode, also through `listen` | `invalid_ml_kem_key_*` |
| Classical dialer vs hybrid listener, hybrid dialer vs classical listener: both fail; classical and hybrid `Syn`s forced into each other's layout fail on the signature | `classical_*`, `hybrid_*` |
| Wrong namespace, wrong peer, timestamps outside the window | `mismatched_namespace_fails`, `wrong_identity_fails`, `timestamps_outside_the_window_fail` |
| Random bytes of every nearby length never panic the decoders or `dial_end` | `arbitrary_bytes_never_panic` |
| **Known answer:** fixed keys, clocks and RNG streams; BLAKE3 of every handshake byte plus one encrypted message each way is pinned for ed25519 and ML-DSA-65 identities. Any change to the schema, labels, derivation or layout breaks it. | `known_answer_*` |
| ML-KEM-768 against NIST ACVP (keyGen, encapsulation, decapsulation, both key checks; ACVP-Server `975de31e`) and Wycheproof (decapsulation incl. implicit rejection and malleable ciphertexts, encapsulation-key validation incl. modulus overflow; C2SP `7a325932`) | `acvp_*`, `wycheproof_*`, `modulus_check_boundary` |
| ML-KEM-768 against aws-lc-rs (FIPS 140-3 validated): their encapsulation to our keys and ours to theirs, identical implicit-rejection outputs, the same modulus-check verdicts | `aws_lc::*` |

End to end, `scripts/local-testnet.sh` (passed 2026-10-14) runs 4 genesis validators over real TCP with this transport, onboards a fifth at an epoch boundary, restarts one, joins two full nodes (one from a snapshot), runs the SDK e2e, and checks that every node has the same block hash and state root at a common height.

Mixed network (2026-10-14): a chain summoned with 4 validators, three running this build and one a build of the parent commit (classical transport). The three finalized normally; the classical one stayed at height 1. With `BLOCKULA_LOG=commonware_p2p=debug` the hybrid listeners logged `failed to complete handshake err=UnableToDecode(Invalid("hybrid::KeyShare", ...))` for its dials, and it logged `RecvTooLarge(4533)` for theirs.

Cost, from `cargo test --manifest-path node/Cargo.toml --release -p commonware-stream handshake_cost -- --ignored --nocapture` on an Apple M4 Max (both sides' work in one thread, ML-DSA-65 identities): about 620 µs per hybrid handshake against 540 µs for the classical one, so roughly +80 µs, most of it ML-KEM key generation (done twice by the dialer, which stores only the seed), encapsulation and decapsulation. ML-DSA signing and verification dominate either way, and nothing changes after the handshake.

## HTTPS

### Outbound

`main` installs rustls's aws-lc-rs provider, built with `prefer-post-quantum`, so every HTTPS request the node makes (GitHub checks, `join` and snapshot downloads, forwarding to peers) offers `X25519MLKEM768`, then X25519, P-256 and P-384. Checked on 2026-10-14 against Cloudflare's `/cdn-cgi/trace`: `kex=X25519MLKEM768` (without the provider install, the same request got `kex=X25519`). Servers that don't support the hybrid group get X25519; `api.github.com` was one of them when measured. Server certificates are still classical, which doesn't matter for recorded-traffic attacks. Unit tests that never call `main` fall back to reqwest's ring provider.

### Public RPC (inbound HTTPS)

The node serves plain HTTP; TLS is terminated in front of it, so whether a user's connection is post-quantum depends on that edge. Measured on 2026-10-14 with a client offering `X25519MLKEM768`: the Fly.io edge in front of the public testnet's node (`*.fly.dev`) negotiated **X25519**, while the wallet's Vercel origin negotiated `X25519MLKEM768`. Operators running a public RPC can:

1. **Use an edge that negotiates `X25519MLKEM768`.** Cloudflare's proxy and Vercel do by default for clients that offer it.
2. **Terminate TLS in a proxy they run.** Caddy (Go 1.24+ enables `X25519MLKEM768` by default), or nginx/HAProxy on OpenSSL 3.5+ (e.g. nginx `ssl_ecdh_curve X25519MLKEM768:X25519;`). On Fly this means a raw TCP service on 443 (no `tls` handler), so Fly's proxy passes the connection through instead of terminating it. **This is what a hosted chain does** ([below](#hosted-chains-caddy-in-the-machine)).
3. **Terminate TLS in the node** with rustls on the same aws-lc-rs provider. Not built yet: it needs certificate management (ACME).

Check an endpoint with OpenSSL 3.5+: `openssl s_client -connect host:443 -groups X25519MLKEM768:X25519 </dev/null 2>&1 | grep -iE 'negotiated.*group|temp key'` (a hybrid handshake prints `Negotiated TLS1.3 group: X25519MLKEM768`; a classical one names its group there or, in newer versions, only in `Peer Temp Key: X25519, 253 bits`), or fetch `/cdn-cgi/trace` behind Cloudflare.

#### Hosted chains: Caddy in the machine

A chain hosted with [`deploy/host-chain.sh`](../deploy/README.md) terminates its own HTTPS, so its users' connections are keyed with `X25519MLKEM768` whenever their client offers it (current browsers, OpenSSL 3.5+, rustls with `prefer-post-quantum`), and with X25519 otherwise.

**Before** (measured 2026-12-03 against `demo.blockula.app`, with OpenSSL 3.5.9 and 4.1.0): Fly's edge terminated TLS (`handlers = ["tls", "http"]` on 443). Offered `X25519MLKEM768:X25519`, it negotiated **X25519** over TLS 1.3; offered `X25519MLKEM768` alone, it refused the handshake (alert 40, handshake failure). `blockula.app` on Vercel negotiated `X25519MLKEM768` the same day. Fly's edge has no setting for it.

**Now**, in the configuration `host-chain.sh` deploys:

```
client ──TLS 1.3: X25519MLKEM768, or X25519──▶ :443
   Fly's proxy: raw TCP (handlers = ["proxy_proto"], PROXY v2), no TLS handler
      ──▶ :8443 in the machine: Caddy 2.11.9 (deploy/hosted/Caddyfile)
             certificate from Let's Encrypt over TLS-ALPN-01, kept in /data/caddy
             Fly-Client-IP := the PROXY header's client address
             ──▶ 127.0.0.1:7070: the node, plain HTTP as before
```

- **Key exchange.** Caddy's `curves` are `x25519mlkem768 x25519 secp256r1 secp384r1`, in that order of preference: the hybrid group for every client that offers it, and the classical ones so nothing that connected before is turned away. TLS 1.2 stays allowed for the same reason (it has no hybrid group). There's no HTTP/3: it would need UDP 443.
- **What didn't move.** Port 80 (Fly redirects it to HTTPS) and plain HTTP on 7070, the address the genesis publishes for nodes that sync from this one, still go through Fly's HTTP handler to the node; p2p on 30300 is untouched. The machine's only health check is still the node's `/api/status` on 7070, and Caddy has none: a certificate or proxy failure can take HTTPS down, but never restarts a validator. `deploy/entrypoint.sh` starts Caddy only when `TLS_PROXY=caddy`, restarts it if it exits, and runs the node the same with or without it (`deploy/test-deploy.sh` holds it to that). A stop reaches the node and Caddy at the same moment; Caddy closes what's in flight after 3 seconds (`grace_period`, inside the 5 seconds Fly allows before SIGKILL), and the entrypoint exits only once both are gone, so Caddy is never killed mid-write in its certificate store.
- **Timeouts.** Caddy has none by default; the Caddyfile sets them, because the machine is a validator with 512 MB: 10 seconds for a request's head, 2 minutes for a request with its body (a transaction is at most 4 MB), 10 minutes for an answer (a 32 MiB `/api/sync` page at under half a megabit a second; the read timeouts don't apply while an answer streams), 2 minutes for an idle keep-alive connection.
- **Rate limits.** Fly's HTTP handler no longer sees 443, so it no longer sets `Fly-Client-IP` there. Fly sends the client's address in a PROXY v2 header instead, which Caddy takes only from private and loopback addresses (where Fly's proxy connects from; a header from anywhere else closes the connection, `fallback_policy reject`) and writes into `Fly-Client-IP`, replacing whatever the client sent. The node's `--client-ip-header fly-client-ip` reads it as before. **The trust boundary is the Fly organization, as it was:** the organization's private network (6PN, inside `fd00::/8`) is in that list, so another machine in the organization can connect to 8443 and name any client address, and it could already do the same without Caddy, by connecting to the node on 7070 with a `Fly-Client-IP` header of its choosing. The list keeps a client on the internet from speaking for another; it doesn't separate the organization's own machines. What that puts in their hands is the per-client rate limits (the faucet's per-IP one among them), nothing signed.
- **Certificates.** Caddy's ACME account is `TLS_ACME_EMAIL`, which `host-chain.sh` requires. It answers TLS-ALPN-01 on the same listener (the challenge's port is named in the issuer, since 443 inside the machine isn't Caddy's to bind); the HTTP challenge is off because port 80 isn't Caddy's. The certificate is for the domain alone, so `https://<app>.fly.dev` stops answering (Fly's own certificate for that name is no longer in front of 443). On a first deploy, made before the domain's DNS records exist, the first tries fail and Caddy waits longer before each next one; it recovers by itself once DNS answers, and a machine restart makes it try at once ([deploy/README.md](../deploy/README.md)). Certificates and the account key live on the volume (`/data/caddy`, mode 700), so a restart or an upgrade doesn't ask for new ones.
- **Supply chain.** The image fetches Caddy's official release archive by version and SHA-256 (`deploy/hosted/Dockerfile`; `scripts/check-pins.sh` holds the pair), like the node's own archive, and has that binary read the Caddyfile during the build (`caddy adapt`), so a directive this version doesn't take stops the image, not a deployed validator's HTTPS. `scripts/install-caddy.sh` puts the same binary on a CI runner's PATH, where `deploy/test-deploy.sh` checks what it makes of the file (the listener, the challenge port, the PROXY policy, the timeouts).
- **The way back.** `TLS_PROXY=fly deploy/host-chain.sh` (same settings otherwise) deploys the configuration from before: Fly's edge terminates TLS with the certificate Fly already holds for the domain, and Caddy isn't started. Classical key exchange only. The entrypoint also takes `TLS_PROXY=fly` set on a machine by hand as "no Caddy", though 443 only reaches the node again once the re-run has put Fly's handlers back.

After a deploy, check it from a machine with OpenSSL 3.5 or newer:

```bash
deploy/verify-pq-tls.sh demo.blockula.app
```

It expects `X25519MLKEM768` when the client offers it alone or first, `X25519` when the client offers only that, TLS 1.3, the port 80 redirect, `/api/health`, `/api/status` and `/wallet/` over HTTPS, and `/api/health` over plain HTTP on 7070. It only reads. Until a chain is redeployed with this release's `host-chain.sh`, the first check fails as measured above.

What this doesn't change: the certificate is still a classical WebPKI one (an attacker with a quantum computer at the time of the connection could impersonate the server; recorded traffic stays private), `deploy/host-validator.sh`'s validators and `deploy/launch.sh`'s public node still sit behind Fly's edge, and plain HTTP on 7070 is plain.

### Another host for the wallet: related origins

The wallet a node serves binds its passkeys to the host that served it (`web/lib/config.ts`, `servedConfig()`). A passkey made on one host can't be used on another, and because the passkey's PRF output derives the ML-DSA key, the same person on a new host would get a different key and account.

To offer the same wallet on a second host without moving anyone's passkeys, WebAuthn Related Origin Requests let the second host use the first host's rpId:

- The served wallet maps listed hosts to an rpId (`NEXT_PUBLIC_SERVED_RP_ALIASES`, default `wallet.blockula.app=demo.blockula.app`; [web/README.md](../web/README.md)). On `demo.blockula.app`, and on any chain's own host, nothing changes.
- The node serves `GET /.well-known/webauthn` with `{"origins":[…]}` when `WEBAUTHN_RELATED_ORIGINS` lists https origins, for example `https://wallet.blockula.app`. Unset, the route is a 404.
- Caddy can serve the second host too: `EXTRA_TLS_DOMAINS=wallet.blockula.app` (`deploy/host-chain-config.sh`) makes the entrypoint add `deploy/hosted/Caddyfile.extra`, with the same TLS settings and `/` redirected to `/wallet/`. The second host needs its DNS pointed at the machine.

Browser support for related origins varies; a browser without it can't use passkeys on the second host, and the first host keeps working.

## Operations

- **Hybrid and classical nodes can't peer.** A validator running a binary without this patch (for example a v0.4.x build) can't connect to the network: the other side drops its handshake (`unable to decode` on a hybrid listener, `recv too large` on a classical one), and it counts as offline. There is deliberately no fallback.
- **Genesis ceremony:** every operator builds or downloads the release binary and compares its hash with the published one (and `git_sha` in `/api/status`), and checks `crypto.p2p_transport` on their node before the chain starts.
- **Changing the transport later** (for example to an upstream hybrid KEM) changes the wire format, so it's a coordinated upgrade: schedule it, and restart every validator at the same halt height.
- The v0.4.x public testnet kept its classical transport; the protocol-v1 testnet that replaced it (`blockula-testnet-2`, retired in November 2026) was hybrid from genesis.

## Upstream

Commonware is building the general version of this on `main`, after the 2026.9.0 release we pin: pluggable handshakes in p2p (#4829, merged 2026-09-18), the SAKE handshake and CUPS record layer behind public `Upgrader`/`Handshake` traits (#5018/#5020, merged 2026-09-29/30, whose description suggests "a hybrid ML-KEM exchange could ship as SAKE V2"), and a draft `Kem` trait with ML-KEM-768 (#5183, opened 2026-10-08, ML-KEM alone; a hybrid `Kem` is listed as a follow-up).

Plan: offer this hybrid (same byte order and sizes) as that follow-up on #5183, and ask that the KEM suite be committed to SAKE's transcript label and that any fallback between handshake versions (#5029) never crosses KEM suites. Once a release ships `Kem`, our fork becomes a hybrid `Kem` impl in the node and `node/vendor/commonware-stream` is deleted. The steps are in [VENDORED.md](../node/vendor/commonware-stream/VENDORED.md#re-porting-on-the-next-commonware-upgrade).

## Audit scope (SEC-1)

Add to the external audit, about 1–2 auditor-days:

- The vendored diff (`verify-vendor.sh` prints it): `src/hybrid.rs` and the three small edits to upstream files. Questions: transcript schema and order, the combiner argument, decode-time key validation, implicit rejection plus key confirmation, the X25519 checks, zeroization, RNG use, fail-closed behavior, and work done before authentication.
- Our use of `ml-kem 0.3.2`, which its README says has never been independently audited. Either the auditor covers it, or accepts the ACVP, Wycheproof and aws-lc-rs differential tests above. If the audit prefers it, Cryspen's formally verified `libcrux-ml-kem` can replace it behind the same three functions (`generate`, `encapsulate`, `decapsulate`).
- The rustls provider setup in `main` (one line).
