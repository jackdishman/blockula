# Write, test and call a program

A hands-on path from a Rust crate to a program running on a chain. Programs are WebAssembly programs that live on the ledger. They are experimental, and a chain runs them only when it was made with them or a vote switched them on ([CREATE.md](../CREATE.md#programs-experimental-off-by-default)). The specification is [PROGRAMS-V0.md](../PROGRAMS-V0.md); the engine crate is [node/vm](../../node/vm/README.md).

The worked example is the repo's counter: [`node/vm/guests/counter`](../../node/vm/guests/counter/src/lib.rs). Its committed module is `node/vm/tests/programs/counter.wasm` (565 bytes). On this checkout, `cargo build --release --locked --target wasm32v1-none -p counter` in `node/vm/guests` rebuilt that file byte for byte (`sha256` `3a8e77b9497d12ce758f5ccf1137870d6f414f0baa7345773cd6b7780ed0846b`).

FANG has no value. Amounts in commands are strings in FANG (`"1"`, `"0.1"`).

## 1. Prerequisites and toolchain

You need:

- Rust **1.98.1**, the pin in the repo's [`rust-toolchain.toml`](../../rust-toolchain.toml) and in [`node/vm/guests/rust-toolchain.toml`](../../node/vm/guests/rust-toolchain.toml). The guests' file also lists the target.
- The `wasm32v1-none` target: `rustup target add wasm32v1-none`.
- The `blockula` CLI, from a [release](https://github.com/jackdishman/blockula/releases/latest) (`curl -fsSL https://github.com/jackdishman/blockula/releases/latest/download/install.sh | sh`) or `cargo build --release --locked --manifest-path node/Cargo.toml`.
- A chain with programs on. The public demo chain has them on: `https://demo.blockula.app` (`blockula-demo-2`). A local throwaway chain is `blockula dev --programs` (add `--reset` to replace one that already exists).

Copy these three files from the guests workspace when you start a program of your own. They are what keep the module small, deterministic and acceptable at upload.

**`rust-toolchain.toml`** (from `node/vm/guests/rust-toolchain.toml`):

```toml
[toolchain]
channel = "1.98.1"
components = ["clippy", "rustfmt"]
targets = ["wasm32v1-none"]
profile = "minimal"
```

**`.cargo/config.toml`** (from [`node/vm/guests/.cargo/config.toml`](../../node/vm/guests/.cargo/config.toml)). Upload validation requires one memory whose initial size equals its maximum, at most 32 pages (2 MiB). rustc's default link emits 17 pages and no maximum, so these flags are required:

```toml
[build]
target = "wasm32v1-none"

[target.wasm32v1-none]
rustflags = [
  "-C", "link-arg=-zstack-size=65536",
  "-C", "link-arg=--initial-memory=2097152",
  "-C", "link-arg=--max-memory=2097152",
  "-C", "link-arg=--compress-relocations",
]
```

Leave `RUSTFLAGS` and the other `CARGO_*RUSTFLAGS` variables unset: they replace these flags. [`guests/build.sh`](../../node/vm/guests/build.sh) unsets them for that reason.

**Release profile** (from [`node/vm/guests/Cargo.toml`](../../node/vm/guests/Cargo.toml)). Skip `wasm-opt`: binaryen turns on sign-ext by default and rewrites shifts into `i64.extend8_s`, which upload refuses.

```toml
[profile.release]
opt-level = "z"
lto = "fat"
codegen-units = 1
panic = "abort"
debug = false
strip = true
overflow-checks = true
incremental = false
```

The program crate is a `cdylib`, `#![no_std]`, edition 2024. The guests link the hand-written ABI crate at [`node/vm/guests/abi`](../../node/vm/guests/abi/src/lib.rs). There is no allocator: buffers live on the 64 KiB stack.

```toml
[lib]
crate-type = ["cdylib"]

[dependencies]
abi = { path = "../abi" }
```

## 2. Minimal program anatomy and ABI

A method is an exported function named `bk_<method>`, type `[] -> []`. The only other export allowed is `memory`. Method names match `[a-z][a-z0-9_]{0,31}` (`abi::is_ident`). At most 64 methods.

The counter keeps one `u64` under the key `b"n"`:

```rust
#![no_std]

use abi::{get_u64, input, put, ret};

const COUNT: &[u8] = b"n";

#[unsafe(no_mangle)]
pub extern "C" fn bk_increment() {
    input::<0>();
    let n = get_u64(COUNT) + 1;
    put(COUNT, &n.to_le_bytes());
    ret(&n.to_le_bytes());
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_get() {
    input::<0>();
    ret(&get_u64(COUNT).to_le_bytes());
}
```

Host ABI v1 is the import module `blockula` ([`node/vm/src/abi.rs`](../../node/vm/src/abi.rs)). The guest wrappers in [`abi/src/lib.rs`](../../node/vm/guests/abi/src/lib.rs) are the ones the committed programs use:

| Need | Wrapper | Host function |
|---|---|---|
| Call input, exact length | `input::<N>()` | `input_len_v1`, `input_read_v1` |
| Variable-length input | `input_into` | same |
| Return data | `ret` | `return_data_v1` |
| Stop and roll the frame back | `abort(code, msg)` | `abort_v1` (message at most 256 bytes) |
| Read / write / remove own storage | `get`, `get_u64`, `put`, `remove` | `storage_read_v1`, `storage_write_v1`, `storage_remove_v1` |
| This program, the caller, attached FANG | `self_address`, `caller`, `value` | `self_address_v1`, `caller_v1`, `value_v1` |
| Height, this program's balance | `block_height`, `self_balance` | `block_height_v1`, `self_balance_v1` |
| Pay another account | `transfer`, `pay` | `transfer_v1` |
| Call another program | `call`, `try_call` | `call_v1`, `try_call_v1` |
| Event | `emit` | `emit_v1` |

`caller()` is the transaction's account in the top frame, and the calling program in a nested one. `value()` is drops already credited to this program when the method runs. Amounts cross the host as `u64` drops (1 FANG = 1_000_000_000 drops).

**Errors.** `abort` traps, drops this frame's writes, events and transfers, and records the code and message. Guest wrappers reserve codes 1–4 (`BAD_INPUT`, `NOT_PAYABLE`, `BAD_STORED`, `TRANSFER`) and `u32::MAX` for a panic. Programs number their own codes from 10. A failed transaction applies nothing.

**Storage deposits.** A write that grows an entry bonds a deposit from the transaction's signer, unless the write passes the `SPONSOR` flag (`storage_write` flag 1), in which case the program pays from its own balance. `remove` refunds whoever paid. Keys are at most 128 bytes; values at most 16 KiB.

**Transfers that open an account.** `transfer` to an account that does not exist fails unless you pass `OPEN_DEDUCT` (fee comes out of the amount) or `OPEN_PAY` (the program burns the fee on top). What remains must be at least `MIN_NEW_ACCOUNT` (0.01 FANG).

**Stay deterministic.** Upload validation ([`validate.rs`](../../node/vm/src/validate.rs)) refuses floats, `memory.grow`, start and custom sections, sign-extension and bulk-memory operators, and any import that is not ABI v1. The engine has no clock and no RNG. Protocol v3 adds `blake3_v1`, `epoch_v1` and `beacon_v1`; the demo chain runs protocol v2, so a module that imports those is refused there. Do not use `HashMap` or `HashSet`: iteration order is not consensus-safe (`node/vm/clippy.toml`). Check every input length. Treat a stored value of the wrong length as a bug and abort.

The chain enforces method kind and payability from the interface (section 3). The counter leaves the payable check to the host. The [token](../../node/vm/guests/token/src/lib.rs) and the [escrow](../../node/vm/guests/escrow/src/lib.rs) also call `nonpayable()` themselves.

## 3. Program interface

You write JSON. `blockula program upload --interface` encodes it to format-1 bytes ([PROGRAMS-V0.md §3.4](../PROGRAMS-V0.md#34-where-it-lives), [`interface_json.rs`](../../node/src/programs/interface_json.rs)). The chain stores those bytes under `interface_hash` and binds them into every call through `version_digest`. Argument and return types are for tooling: the chain never checks a call's input against them. The program decodes its own input.

The counter's interface, [`counter.iface.json`](../../node/vm/tests/programs/counter.iface.json). Method names are strictly ascending:

```json
{
  "format": 1,
  "methods": [
    {
      "name": "get",
      "kind": "view",
      "payable": false,
      "args": [],
      "returns": "u64"
    },
    {
      "name": "increment",
      "kind": "call",
      "payable": false,
      "args": [],
      "returns": "u64"
    }
  ]
}
```

Rules the codec checks ([`interface.rs`](../../node/vm/src/interface.rs)):

- `format` is 1; 1 to 64 methods; names strictly ascending.
- `kind` is `call`, `view` or `init`. At most one `init`. A `view` is not payable. An `init` returns nothing (`null`).
- At most 16 arguments, names distinct within a method.
- Scalar types are strings: `u8`, `u16`, `u32`, `u64`, `u128`, `i64`, `i128`, `bool`, `fang`, `address`, `name`, `hash32`. The rest are `{ "bytes": max }`, `{ "text": max }`, `{ "option": type }`, `{ "vec": [type, max] }`. `option` / `vec` nest at most 4 deep.
- Unknown JSON keys are refused.
- Method names must match the code's `bk_` exports one to one.

A payable call, from the escrow's [`escrow.iface.json`](../../node/vm/tests/programs/escrow.iface.json):

```json
{
  "name": "open",
  "kind": "call",
  "payable": true,
  "args": [
    { "name": "id", "type": "u64" },
    { "name": "seller", "type": "address" }
  ],
  "returns": null
}
```

Encode and hash a file offline (this is the counter's real output):

```bash
blockula program interface encode node/vm/tests/programs/counter.iface.json
# interface_hash 330ad24843011b5d7d605df8fa06ffcae430eb98da7aa72c9e24c1519375f2c0
# bytes          010203676574010000010409696e6372656d656e740000000104
```

## 4. Testing with `blockula-vm`

`blockula-vm` is a library. Feature `testing` exposes `MemHost`, an in-memory chain: upload runs the same validation a node runs, then `execute` runs the real engine. Applying a receipt is the test's job, as commit is the node's.

The crate's own tests are the reference:

```bash
cd node/vm
cargo test --release --locked --test e2e
cargo test --release --locked --test guestbook
cargo test --release --locked --test interfaces
```

`e2e` covers the counter, token, escrow and router. `guestbook` covers lifecycle, authorization, input bounds and a balance invariant (the program holds 0 after every call). `interfaces` checks that each `.iface.json` matches its guest's exports.

For a program of your own, keep a host crate next to it under `examples/<name>/` and depend on the VM:

```toml
[dependencies]
blockula-vm = { path = "../../node/vm", features = ["testing"] }
```

`execute` must run on a thread with a 64 MiB stack, the same size the node uses. Load every declared program's code on the engine **before** the call: translating during a call deadlocks soroban-wasmi.

```rust
use blockula_vm::engine::EngineKind;
use blockula_vm::exec::{Call, FailCode, TxLimits, execute};
use blockula_vm::host::MethodKind;
use blockula_vm::meter::SCHEDULE_V0;
use blockula_vm::testing::{MemHost, addr};

const WASM: &[u8] = include_bytes!("../../../node/vm/tests/programs/counter.wasm");
const FANG: u64 = 1_000_000_000;

fn on_program_thread<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    std::thread::scope(|s| {
        std::thread::Builder::new().stack_size(64 << 20).spawn_scoped(s, f).unwrap().join().unwrap()
    })
}

fn run(host: &MemHost, method: &str, kind: MethodKind, value: u64, storage_limit: u64) -> blockula_vm::exec::Receipt {
    let program = addr("counter");
    let call = host.bind(Call {
        program,
        version_digest: [0; 32],
        method: method.into(),
        input: vec![],
        value,
        kind,
    });
    let limits = TxLimits { fuel_limit: 10_000_000, storage_limit };
    on_program_thread(|| {
        let (engine, _) = host.engine_for(EngineKind::Soroban, &SCHEDULE_V0, &[program]).unwrap();
        execute(engine.as_ref(), host, addr("alice"), &[call], &[], limits, &SCHEDULE_V0).unwrap()
    })
}

#[test]
fn increment_writes_and_returns_the_count() {
    let mut host = MemHost::new();
    let program = addr("counter");
    host.deploy(program, WASM); // upload (validation) then create
    host.set_method(program, "get", MethodKind::View, false);
    host.set_method(program, "increment", MethodKind::Call, false);
    host.fund(addr("alice"), 10 * FANG);

    let r = run(&host, "increment", MethodKind::Call, 0, FANG);
    assert!(r.ok(), "{:?}", r.fail);
    assert_eq!(r.returns[0], 1u64.to_le_bytes());
    host.apply(&r.diff);

    let g = run(&host, "get", MethodKind::View, 0, 0);
    assert!(g.ok(), "{:?}", g.fail);
    assert_eq!(g.returns[0], 1u64.to_le_bytes());
}

#[test]
fn increment_without_a_storage_limit_traps() {
    let mut host = MemHost::new();
    host.deploy(addr("counter"), WASM);
    host.set_method(addr("counter"), "increment", MethodKind::Call, false);
    host.fund(addr("alice"), 10 * FANG);
    let before = host.total();
    let r = run(&host, "increment", MethodKind::Call, 0, 0);
    assert!(matches!(r.fail, Some(FailCode::Trapped { kind: blockula_vm::engine::TrapKind::StorageLimit, .. })));
    assert!(r.diff.balances.is_empty() && r.diff.storage.is_empty());
    assert_eq!(host.total(), before);
}
```

`MemHost::create` (and so `deploy`) marks every method a payable `Call`. Call `set_method` so the host enforces the interface, as a chain does. Then add the cases that catch real bugs:

| Case | What to assert |
|---|---|
| Happy path | `receipt.ok()`, return bytes, storage, `host.apply` |
| Wrong caller | escrow `release` from anyone but the buyer aborts; the deal stays |
| Wrong input length | abort `BAD_INPUT` (code 1) |
| Value on a non-payable method | trap `NotPayable` once the interface is applied |
| A `view` sent as a transaction | trap `NotCallable` |
| Write with `storage_limit` 0 | trap `StorageLimit`; a failed receipt changes nothing |
| Conservation | `host.total()` is unchanged; a failed call leaves balances and storage as they were |
| Held FANG | after every settlement, the program's balance equals what unsettled deals still hold |

`addr("alice")` is BLAKE3 of the label, so tests name accounts. `host.bind` fills the version digest in force, as a wallet does after previewing a call. From the host crate:

```bash
cargo test --release --locked
```

The five counter cases above (lifecycle, storage limit, view-as-call, non-payable value, refused upload) were compiled and run against this tree's `blockula-vm` with `--features testing`.

## 5. Build, deploy and call on the demo chain

Build from the guests workspace so the pinned toolchain, target and link flags apply:

```bash
cd node/vm/guests
unset RUSTFLAGS CARGO_ENCODED_RUSTFLAGS CARGO_BUILD_RUSTFLAGS CARGO_TARGET_WASM32V1_NONE_RUSTFLAGS
cargo build --release --locked --target wasm32v1-none -p counter
# target/wasm32v1-none/release/counter.wasm
```

`./build.sh --check` rebuilds every guest in another directory and fails unless each module matches the committed one.

There is no `blockula program deploy`. Upload stores the code and the interface; create instantiates a program at an address made from your account and the create's nonce. Each step is usable from the block after the one that stored it; `create` and `call` wait and say so.

The CLI has no `--network demo`. Pass the demo node and pin the chain ([`chains/blockula-demo-2.json`](../../chains/blockula-demo-2.json)):

```bash
export PATH="$HOME/.blockula/bin:$PATH"   # if install.sh put it there
RPC=https://demo.blockula.app
PIN=(--rpc "$RPC" --chain-id blockula-demo-2 --genesis-hash e712d9376917f0c9d10c164fa7c1a53fef7c8dc1c24100e7924037d0250f705e)

blockula wallet new --rpc "$RPC"          # refuses to overwrite ~/.blockula/wallet.json
blockula wallet faucet --rpc "$RPC"       # 100 FANG; the demo faucet is on
```

`upload` and `create` ask before they spend. Pass `--yes` when stdin is not a terminal. Uploads bond a deposit that v0 never refunds. A create bonds the program record and burns the account-creation fee (0.1 FANG on the demo chain) when the program's address is new.

```bash
blockula program upload node/vm/tests/programs/counter.wasm \
  --interface node/vm/tests/programs/counter.iface.json \
  --yes "${PIN[@]}"
# prints: usable from the block after this one: `blockula program create <wasm_hash> <interface_hash>`

blockula program create <wasm_hash> <interface_hash> --yes "${PIN[@]}"
# prints the program address. Send nothing to that address before the create is final:
# a failed create strands whatever is there.

ADDR=<program address>
blockula program call "$ADDR" increment --storage-limit 1 --yes "${PIN[@]}"
blockula program show "$ADDR" --rpc "$RPC"
```

`increment` writes, so it needs `--storage-limit`. The default is 0: a write then traps `storage_limit` and the fee is still charged. `--fuel` defaults to `program_max_tx_fuel`; unused fuel is not refunded.

`get` is a `view`. Read it with `blockula program view`, which signs nothing:

```bash
blockula program view "$ADDR" get --rpc http://localhost:7070
```

A full node serves views. A validator serves them only with `--program-views`. `https://demo.blockula.app` is a validator and answers `403` for views. On that node, read storage instead (`GET /api/program/{address}/storage`); the counter's key `b"n"` is hex `6e`, and the value is a little-endian `u64`.

Programs and bindings are named by `boo1…` address. A `.boo` name is refused. `call` prints the whole `version_digest` it signs; `show` prints the same digest. Treat method names, return data and abort messages as the program's claims.

On a chain of your own, drop `--chain-id` / `--genesis-hash` or set them to that chain's values, and pass `--rpc` for its node. [BUILD-ON-IT.md](../BUILD-ON-IT.md#3-extend-the-chain) has the same counter round with a local validator key.

## 6. Security and PR checklist for example programs

Keep an example self-contained under `examples/<name>/`: the program crate, its ABI path or a vendored copy, `interface.json` (or `.iface.json`), host tests, and a short README. Link it from [`examples/README.md`](../../examples/README.md). Do not put keys, seeds or `.env` files in the tree.

Before you open a PR:

- [ ] The crate builds with the pins in section 1, and a second clean build produces the same `.wasm` bytes.
- [ ] `blockula program upload` accepts the module and the interface together (exports match methods).
- [ ] Host tests cover the lifecycle, the wrong caller, bad input, value on a non-payable method, a missing storage limit, and a balance invariant.
- [ ] Every method checks `caller()` before it moves FANG or changes who may act. The escrow's `release` pays only when the caller is the buyer; `refund` only when the caller is the seller.
- [ ] Effects land before the transfer, and a failed `transfer` aborts so the frame rolls back (the escrow removes the deal, then pays).
- [ ] Input length is exact. A short or padded input never reads as a valid one.
- [ ] A payable method checks the attached value. A non-payable method refuses value, in the interface and in the program if a nested caller could reach it.
- [ ] The program never pays a `.boo` name or an address taken from untrusted text without the caller naming the address.
- [ ] Storage keys cannot collide across record types (the escrow prefixes deal keys with `b"d"`).
- [ ] Docs and comments say "programs".
- [ ] CONTRIBUTING.md's docs check: every link in the change resolves.

The escrow guest ([`escrow/src/lib.rs`](../../node/vm/guests/escrow/src/lib.rs)) and `cargo test --release --locked --test e2e` in `node/vm` are the reference for an authorization-and-settlement program. Randomness, when a chain runs protocol v3, is two transactions: [RANDOMNESS.md](../RANDOMNESS.md).
