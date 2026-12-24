//! Stateful randomized invariant and cross-engine differential tests for `blockula-vm`.
//!
//! Runs every scenario cold and warm on every engine in `EngineKind::ALL` (`soroban-wasmi`, and
//! `wasmi 0.38` under `--features ref038`), asserting:
//!
//! 1. **FANG conservation**: `Σ balances + escrow + burned` is invariant across every transaction.
//! 2. **Storage & deposit accounting**: `state_bytes`, `escrow`, and per-program `totals` match
//!    the live storage map after every apply, across exponential `storage::price` doubling
//!    boundaries and the `2 * state_soft_bytes` ceiling.
//! 3. **Failure & multi-call batch atomicity**: any failed call in a 1–8 call batch produces an
//!    empty diff, empty events, empty returns, `fuel_used <= fuel_limit`, and zero host mutation.
//! 4. **Nested `try_call` rollback & fuel accounting**: failed inner `try_call` frames roll back
//!    all storage, deposit, balance, new-account, and event mutations while preserving outer state
//!    and keeping the inner frame's spent fuel charged.
//! 5. **Fuel-boundary monotonicity**: `fuel_limit == fuel_used` succeeds with identical output;
//!    `fuel_limit == fuel_used - 1` traps with `OutOfFuel` and rolls back completely.
//! 6. **View purity & version-digest binding**: `MethodKind::View` calls reject state mutation and
//!    never alter host state; `upgrade` invalidates prior `version_digest` bindings atomically.

use blockula_vm::abi::{flags, status};
use blockula_vm::config::MIN_NEW_ACCOUNT;
use blockula_vm::engine::{Address, EngineKind, TrapKind};
use blockula_vm::exec::{ANY_VERSION, Binding, Call, Diff, FailCode, Receipt, TxLimits, execute};
use blockula_vm::host::{MethodKind, View};
use blockula_vm::meter::SCHEDULE_V0;
use blockula_vm::storage::{self, capacity};
use blockula_vm::testing::{MemHost, addr, strip_custom_sections};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

const FANG: u64 = 1_000_000_000;
const GENEROUS: TxLimits = TxLimits {
    fuel_limit: 20_000_000,
    storage_limit: 10 * FANG,
};

/// Deterministic SplitMix64 PRNG so randomized sequences are 100% reproducible without extra crates.
#[derive(Clone, Copy)]
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn range(&mut self, n: usize) -> usize {
        (self.next_u64() as usize) % n
    }

    fn range_u64(&mut self, lo: u64, hi_exclusive: u64) -> u64 {
        lo + (self.next_u64() % (hi_exclusive - lo))
    }
}

fn wasm(name: &str) -> Vec<u8> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("tests/programs/{name}.wasm"));
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e} (run guests/build.sh)", path.display()))
}

fn le(n: u64) -> Vec<u8> {
    n.to_le_bytes().to_vec()
}

fn cat(parts: &[&[u8]]) -> Vec<u8> {
    parts.concat()
}

fn on_executor_thread<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    std::thread::scope(|s| {
        std::thread::Builder::new()
            .stack_size(64 << 20)
            .spawn_scoped(s, f)
            .unwrap()
            .join()
            .unwrap()
    })
}

const PRELUDE: &str = r#"
  (import "blockula" "input_len_v1" (func $input_len (result i32)))
  (import "blockula" "input_read_v1" (func $input_read (param i32)))
  (import "blockula" "return_data_v1" (func $return_data (param i32 i32)))
  (import "blockula" "abort_v1" (func $abort (param i32 i32 i32)))
  (import "blockula" "storage_read_v1" (func $storage_read (param i32 i32 i32 i32) (result i32)))
  (import "blockula" "storage_write_v1" (func $storage_write (param i32 i32 i32 i32 i32)))
  (import "blockula" "storage_remove_v1" (func $storage_remove (param i32 i32) (result i32)))
  (import "blockula" "transfer_v1" (func $transfer (param i32 i64 i32) (result i32)))
  (import "blockula" "call_v1" (func $call (param i32 i32 i32 i32 i32 i32 i64 i64) (result i32)))
  (import "blockula" "try_call_v1" (func $try_call (param i32 i32 i32 i32 i32 i32 i64 i64) (result i32)))
  (import "blockula" "last_return_v1" (func $last_return (param i32)))
  (import "blockula" "last_return_len_v1" (func $last_return_len (result i32)))
  (import "blockula" "last_abort_code_v1" (func $last_abort_code (result i32)))
  (import "blockula" "emit_v1" (func $emit (param i32 i32 i32 i32)))
  (memory (export "memory") 1 1)
"#;

fn wat_module(body: &str) -> Vec<u8> {
    strip_custom_sections(&wat::parse_str(format!("(module {PRELUDE} {body})")).expect("valid wat"))
}

/// Multi-purpose adversarial sandbox program:
/// - `write`:  input = key_len(u32) ‖ flags(i32) ‖ key ‖ val -> writes storage + emits "w"
/// - `remove`: input = key -> removes storage + emits "rm" + returns removed(i32)
/// - `read`:   input = key -> reads up to 256 bytes, returns `len(i32) ‖ bytes`
/// - `send`:   input = to(32) ‖ amount(u64) ‖ flags(i32) -> transfers + emits "tx" + returns status(i32)
/// - `fail_abort`: input = code(u32) -> mutates key "dirty", emits "bad", then aborts(code)
/// - `fail_trap`:  mutates key "dirty", emits "bad", then `unreachable`
/// - `burn`:       mutates key "dirty", then spins forever (`OutOfFuel`)
/// - `proxy`:  input = callee(32) ‖ value(u64) ‖ fuel(u64) ‖ try_flag(i32) ‖ mlen(u32) ‖ method ‖ inner
///               writes key "pre", calls or try_calls callee, writes key "post" = status(i32),
///               emits "done", returns `status(i32) ‖ abort_code(i32) ‖ ret_len(i32)`.
/// - `nested_probe`: input = callee(32) ‖ value(u64) ‖ fuel(u64) ‖ mlen(u32) ‖ method ‖ inner
///               writes key "kA" = "outer1", emits "e1", try_calls callee, reads "kA" and "kB",
///               writes "kC" = "outer2", emits "e3", returns `status(i32) ‖ kA_len(i32) ‖ kB_len(i32)`.
/// - `inner_dirty`: input = mode(u32) ‖ fresh_addr(32) ‖ amount(u64)
///               overwrites "kA" = "inner_mutated", writes "kB" = "inner_only" (sponsored),
///               transfers `amount` to `fresh_addr` with CREATE flag, emits "e2", then:
///               mode 0 => abort(42), mode 1 => unreachable, mode 2 => infinite loop (OutOfFuel),
///               mode 3 => write huge 8 KiB value (triggers StorageLimit when limit is tight).
fn sandbox_wasm() -> Vec<u8> {
    wat_module(
        r#"
        (data (i32.const 0) "w")
        (data (i32.const 8) "rm")
        (data (i32.const 16) "tx")
        (data (i32.const 24) "dirty")
        (data (i32.const 32) "bad")
        (data (i32.const 40) "abort_msg")
        (data (i32.const 56) "pre")
        (data (i32.const 64) "post")
        (data (i32.const 72) "done")
        (data (i32.const 80) "kA")
        (data (i32.const 88) "kB")
        (data (i32.const 96) "kC")
        (data (i32.const 104) "outer1")
        (data (i32.const 112) "outer2")
        (data (i32.const 120) "inner_mutated")
        (data (i32.const 140) "inner_only")
        (data (i32.const 152) "e1")
        (data (i32.const 156) "e2")
        (data (i32.const 160) "e3")
        (data (i32.const 164) "huge")

        (func (export "bk_write") (local $len i32) (local $klen i32) (local $fl i32)
          (local.set $len (call $input_len))
          (call $input_read (i32.const 1024))
          (local.set $klen (i32.load (i32.const 1024)))
          (local.set $fl (i32.load (i32.const 1028)))
          (call $storage_write
            (i32.const 1032) (local.get $klen)
            (i32.add (i32.const 1032) (local.get $klen))
            (i32.sub (local.get $len) (i32.add (i32.const 8) (local.get $klen)))
            (local.get $fl))
          (call $emit (i32.const 0) (i32.const 1) (i32.const 1032) (local.get $klen)))

        (func (export "bk_remove") (local $len i32) (local $r i32)
          (local.set $len (call $input_len))
          (call $input_read (i32.const 1024))
          (local.set $r (call $storage_remove (i32.const 1024) (local.get $len)))
          (i32.store (i32.const 512) (local.get $r))
          (call $emit (i32.const 8) (i32.const 2) (i32.const 512) (i32.const 4))
          (call $return_data (i32.const 512) (i32.const 4)))

        (func (export "bk_read") (local $len i32) (local $r i32)
          (local.set $len (call $input_len))
          (call $input_read (i32.const 1024))
          (local.set $r (call $storage_read (i32.const 1024) (local.get $len) (i32.const 516) (i32.const 256)))
          (i32.store (i32.const 512) (local.get $r))
          (if (i32.lt_s (local.get $r) (i32.const 0))
            (then (call $return_data (i32.const 512) (i32.const 4)))
            (else (call $return_data (i32.const 512) (i32.add (i32.const 4) (local.get $r))))))

        (func (export "bk_send") (local $r i32)
          (call $input_read (i32.const 1024))
          (local.set $r (call $transfer (i32.const 1024) (i64.load (i32.const 1056)) (i32.load (i32.const 1064))))
          (i32.store (i32.const 512) (local.get $r))
          (call $emit (i32.const 16) (i32.const 2) (i32.const 512) (i32.const 4))
          (call $return_data (i32.const 512) (i32.const 4)))

        (func (export "bk_fail_abort") (local $code i32)
          (call $input_read (i32.const 1024))
          (local.set $code (i32.load (i32.const 1024)))
          (call $storage_write (i32.const 24) (i32.const 5) (i32.const 32) (i32.const 3) (i32.const 0))
          (call $emit (i32.const 32) (i32.const 3) (i32.const 1024) (i32.const 4))
          (call $abort (local.get $code) (i32.const 40) (i32.const 9)))

        (func (export "bk_fail_trap")
          (call $storage_write (i32.const 24) (i32.const 5) (i32.const 32) (i32.const 3) (i32.const 0))
          (call $emit (i32.const 32) (i32.const 3) (i32.const 0) (i32.const 0))
          unreachable)

        (func (export "bk_burn")
          (call $storage_write (i32.const 24) (i32.const 5) (i32.const 32) (i32.const 3) (i32.const 0))
          (loop $l (br $l)))

        (func (export "bk_proxy") (local $len i32) (local $m i32) (local $r i32)
          (local.set $len (call $input_len))
          (call $input_read (i32.const 1024))
          (call $storage_write (i32.const 56) (i32.const 3) (i32.const 1024) (i32.const 8) (i32.const 0))
          (local.set $m (i32.load (i32.const 1076)))
          (if (i32.eqz (i32.load (i32.const 1072)))
            (then
              (local.set $r (call $call (i32.const 1024) (i32.const 256) (i32.const 1080) (local.get $m)
                (i32.add (i32.const 1080) (local.get $m))
                (i32.sub (local.get $len) (i32.add (i32.const 56) (local.get $m)))
                (i64.load (i32.const 1056)) (i64.load (i32.const 1064)))))
            (else
              (local.set $r (call $try_call (i32.const 1024) (i32.const 256) (i32.const 1080) (local.get $m)
                (i32.add (i32.const 1080) (local.get $m))
                (i32.sub (local.get $len) (i32.add (i32.const 56) (local.get $m)))
                (i64.load (i32.const 1056)) (i64.load (i32.const 1064))))))
          (i32.store (i32.const 512) (local.get $r))
          (i32.store (i32.const 516) (call $last_abort_code))
          (i32.store (i32.const 520) (call $last_return_len))
          (call $storage_write (i32.const 64) (i32.const 4) (i32.const 512) (i32.const 4) (i32.const 0))
          (call $emit (i32.const 72) (i32.const 4) (i32.const 512) (i32.const 12))
          (call $return_data (i32.const 512) (i32.const 12)))

        (func (export "bk_nested_probe") (local $len i32) (local $m i32) (local $r i32)
          (local.set $len (call $input_len))
          (call $input_read (i32.const 1024))
          (call $storage_write (i32.const 80) (i32.const 2) (i32.const 104) (i32.const 6) (i32.const 0))
          (call $emit (i32.const 152) (i32.const 2) (i32.const 104) (i32.const 6))
          (local.set $m (i32.load (i32.const 1072)))
          (local.set $r (call $try_call (i32.const 1024) (i32.const 256) (i32.const 1076) (local.get $m)
            (i32.add (i32.const 1076) (local.get $m))
            (i32.sub (local.get $len) (i32.add (i32.const 52) (local.get $m)))
            (i64.load (i32.const 1056)) (i64.load (i32.const 1064))))
          (i32.store (i32.const 512) (local.get $r))
          (i32.store (i32.const 516) (call $storage_read (i32.const 80) (i32.const 2) (i32.const 600) (i32.const 64)))
          (i32.store (i32.const 520) (call $storage_read (i32.const 88) (i32.const 2) (i32.const 700) (i32.const 64)))
          (call $storage_write (i32.const 96) (i32.const 2) (i32.const 112) (i32.const 6) (i32.const 0))
          (call $emit (i32.const 160) (i32.const 2) (i32.const 112) (i32.const 6))
          (call $return_data (i32.const 512) (i32.const 12)))

        (func (export "bk_inner_dirty") (local $mode i32)
          (call $input_read (i32.const 1024))
          (local.set $mode (i32.load (i32.const 1024)))
          (call $storage_write (i32.const 80) (i32.const 2) (i32.const 120) (i32.const 13) (i32.const 0))
          (call $storage_write (i32.const 88) (i32.const 2) (i32.const 140) (i32.const 10) (i32.const 1))
          (drop (call $transfer (i32.const 1028) (i64.load (i32.const 1060)) (i32.const 1)))
          (call $emit (i32.const 156) (i32.const 2) (i32.const 120) (i32.const 13))
          (if (i32.eq (local.get $mode) (i32.const 0))
            (then (call $abort (i32.const 42) (i32.const 40) (i32.const 9))))
          (if (i32.eq (local.get $mode) (i32.const 1))
            (then unreachable))
          (if (i32.eq (local.get $mode) (i32.const 2))
            (then (loop $l (br $l))))
          (if (i32.eq (local.get $mode) (i32.const 3))
            (then (call $storage_write (i32.const 164) (i32.const 4) (i32.const 2048) (i32.const 8192) (i32.const 0)))))
        "#,
    )
}

fn write_input(key: &[u8], val: &[u8], sponsored: bool) -> Vec<u8> {
    let fl = if sponsored { flags::SPONSOR } else { 0 };
    cat(&[
        &(key.len() as u32).to_le_bytes(),
        &fl.to_le_bytes(),
        key,
        val,
    ])
}

fn send_input(to: Address, amount: u64, create: bool) -> Vec<u8> {
    let fl = if create { flags::OPEN_DEDUCT } else { 0 };
    cat(&[&to, &le(amount), &fl.to_le_bytes()])
}

fn proxy_input(
    callee: Address,
    value: u64,
    fuel: u64,
    try_call: bool,
    method: &str,
    inner: &[u8],
) -> Vec<u8> {
    let m = method.as_bytes();
    cat(&[
        &callee,
        &le(value),
        &le(fuel),
        &(i32::from(try_call)).to_le_bytes(),
        &(m.len() as u32).to_le_bytes(),
        m,
        inner,
    ])
}

fn nested_probe_input(
    callee: Address,
    value: u64,
    fuel: u64,
    method: &str,
    inner: &[u8],
) -> Vec<u8> {
    let m = method.as_bytes();
    cat(&[
        &callee,
        &le(value),
        &le(fuel),
        &(m.len() as u32).to_le_bytes(),
        m,
        inner,
    ])
}

fn inner_dirty_input(mode: u32, fresh: Address, amount: u64) -> Vec<u8> {
    cat(&[&mode.to_le_bytes(), &fresh, &le(amount)])
}

fn make_call(host: &MemHost, program: Address, method: &str, input: Vec<u8>, value: u64) -> Call {
    host.bind(Call {
        program,
        version_digest: ANY_VERSION,
        method: method.into(),
        input,
        value,
        kind: MethodKind::Call,
    })
}

/// Asserts every host-wide accounting invariant from first principles.
fn assert_host_invariants(host: &MemHost, expected_total: u128, ctx: &str) {
    assert_eq!(
        host.total(),
        expected_total,
        "{ctx}: FANG supply conservation violated"
    );

    let mut live_bytes: u64 = 0;
    let mut live_escrow: u128 = 0;
    let mut per_prog: BTreeMap<Address, (u64, u64, u64)> = BTreeMap::new();
    for ((prog, key), entry) in &host.storage {
        let cap = capacity(key.len(), entry.value.len());
        assert!(
            entry.capacity >= cap,
            "{ctx}: stored entry capacity {} < required capacity {} for key len {} val len {}",
            entry.capacity,
            cap,
            key.len(),
            entry.value.len()
        );
        live_bytes = live_bytes
            .checked_add(u64::from(entry.capacity))
            .expect("bytes overflow");
        live_escrow = live_escrow
            .checked_add(u128::from(entry.deposit))
            .expect("escrow overflow");
        let t = per_prog.entry(*prog).or_default();
        t.0 += 1;
        t.1 += u64::from(entry.capacity);
        t.2 =
            t.2.checked_add(entry.deposit)
                .expect("program deposit overflow");
    }
    assert_eq!(
        host.state_bytes, live_bytes,
        "{ctx}: state_bytes disagrees with live entries"
    );
    assert_eq!(
        host.escrow, live_escrow,
        "{ctx}: escrow disagrees with sum of entry deposits"
    );
    for (prog, totals) in &host.totals {
        let expected = per_prog.get(prog).copied().unwrap_or((0, 0, 0));
        assert_eq!(*totals, expected, "{ctx}: program totals mismatch");
    }
    for (prog, expected) in &per_prog {
        let recorded = host.totals.get(prog).copied().unwrap_or((0, 0, 0));
        assert_eq!(recorded, *expected, "{ctx}: missing program totals entry");
    }
}

/// Runs a transaction cold and warm on every engine in `EngineKind::ALL`, verifies cross-engine
/// receipt equivalence (when `check_cross_engine` is true), verifies receipt & diff invariants,
/// applies the diff on success, and checks all host-wide accounting invariants.
fn exec_and_audit(
    host: &mut MemHost,
    expected_total: u128,
    signer: Address,
    calls: &[Call],
    bindings: &[Binding],
    limits: TxLimits,
    check_cross_engine: bool,
    ctx: &str,
) -> Receipt {
    let reachable: BTreeSet<Address> = calls
        .iter()
        .map(|c| c.program)
        .chain(bindings.iter().map(|b| b.program))
        .collect();
    let programs: Vec<Address> = reachable.iter().copied().collect();
    let snapshot = host.clone();

    let receipts: Vec<Receipt> = EngineKind::ALL
        .iter()
        .map(|&kind| {
            on_executor_thread(|| {
                let (engine, _) = host
                    .engine_for(kind, &SCHEDULE_V0, &programs)
                    .expect("uploaded code loads");
                let cold = execute(
                    engine.as_ref(),
                    host,
                    signer,
                    calls,
                    bindings,
                    limits,
                    &SCHEDULE_V0,
                )
                .expect("no node fault");
                let warm = execute(
                    engine.as_ref(),
                    host,
                    signer,
                    calls,
                    bindings,
                    limits,
                    &SCHEDULE_V0,
                )
                .expect("no node fault");
                assert_eq!(cold, warm, "{ctx}: cold and warm differ on {}", kind.name());
                cold
            })
        })
        .collect();

    let first = receipts[0].clone();
    assert!(
        first.fuel_used <= limits.fuel_limit,
        "{ctx}: fuel_used {} exceeded fuel_limit {}",
        first.fuel_used,
        limits.fuel_limit
    );

    if check_cross_engine {
        for (kind, r) in EngineKind::ALL.iter().zip(&receipts).skip(1) {
            let same = Receipt {
                fuel_used: first.fuel_used,
                ..r.clone()
            };
            assert_eq!(
                same,
                first,
                "{ctx}: {} disagreed with {}",
                kind.name(),
                EngineKind::ALL[0].name()
            );
        }
    }

    if !first.ok() {
        assert_eq!(
            first.diff,
            Diff::default(),
            "{ctx}: failed tx must have empty diff"
        );
        assert!(
            first.events.is_empty(),
            "{ctx}: failed tx must emit no events"
        );
        assert!(
            first.returns.is_empty(),
            "{ctx}: failed tx must return no data"
        );
        assert_eq!(*host, snapshot, "{ctx}: failed tx mutated host");
    } else {
        assert_eq!(
            first.returns.len(),
            calls.len(),
            "{ctx}: succeeding batch must return one value per call"
        );
        // Net balance sum + escrow delta + burned must equal 0 (diff-level conservation).
        let bal_sum: i128 = first.diff.balances.iter().map(|(_, d)| *d).sum();
        assert_eq!(
            bal_sum + first.diff.escrow + first.diff.burned as i128,
            0,
            "{ctx}: diff fails conservation"
        );
        // Only declared programs may touch storage or emit events.
        for sc in &first.diff.storage {
            assert!(
                reachable.contains(&sc.program),
                "{ctx}: undeclared program wrote storage"
            );
        }
        for ev in &first.events {
            assert!(
                reachable.contains(&ev.program),
                "{ctx}: undeclared program emitted event"
            );
        }
        host.apply(&first.diff);
    }

    assert_host_invariants(host, expected_total, ctx);
    first
}

// --- 1. Stateful randomized multi-tx invariants across guests & sandbox ---

#[test]
fn randomized_multi_tx_overlay_and_conservation_invariants() {
    let mut host = MemHost::new();
    // Low soft cap so randomized writes cross exponential storage::price doubling boundaries.
    host.state_soft_bytes = 2048;
    host.storage_price = 100;

    let users = [addr("alice"), addr("bob"), addr("carol"), addr("dave")];
    for u in users {
        host.fund(u, 50 * FANG);
    }

    let p_counter = addr("counter");
    let p_token = addr("token");
    let p_escrow = addr("escrow");
    let p_router = addr("router");
    let p_box_a = addr("box_a");
    let p_box_b = addr("box_b");

    host.deploy(p_counter, &wasm("counter"));
    host.deploy(p_token, &wasm("token"));
    host.deploy(p_escrow, &wasm("escrow"));
    host.deploy(p_router, &wasm("router"));
    let sb = sandbox_wasm();
    host.deploy(p_box_a, &sb);
    host.deploy(p_box_b, &sb);
    // Give programs balances so sponsored writes and transfers can succeed.
    for p in [p_box_a, p_box_b, p_router] {
        host.fund(p, 10 * FANG);
    }

    let total = host.total();
    assert_host_invariants(&host, total, "initial");

    // Initialize token supply split across alice and router.
    let init_call = make_call(&host, p_token, "init", cat(&[&users[0], &le(10_000)]), 0);
    let r = exec_and_audit(
        &mut host,
        total,
        users[0],
        &[init_call],
        &[],
        GENEROUS,
        true,
        "token.init",
    );
    assert!(r.ok());
    let seed_router = make_call(&host, p_token, "transfer", cat(&[&p_router, &le(3_000)]), 0);
    let r = exec_and_audit(
        &mut host,
        total,
        users[0],
        &[seed_router],
        &[],
        GENEROUS,
        true,
        "token.seed_router",
    );
    assert!(r.ok());

    let keys: [&[u8]; 6] = [
        b"k0",
        b"k1",
        b"k2",
        b"k3",
        b"long_key_alpha",
        b"long_key_beta",
    ];
    let mut rng = Rng::new(0xB10C_01A0_2026_1223);
    let mut next_escrow_id: u64 = 1;
    let mut open_escrows: Vec<(u64, Address, Address)> = Vec::new();
    let mut ok_count = 0usize;
    let mut fail_count = 0usize;

    for step in 0..240usize {
        host.height += 1;
        let signer = users[rng.range(users.len())];
        let mut calls: Vec<Call> = Vec::new();
        let mut binding_addrs: BTreeSet<Address> = BTreeSet::new();
        let batch_len = if rng.range(4) == 0 {
            2 + rng.range(3)
        } else {
            1
        };
        let mut tight_limits = GENEROUS;
        // Cross-engine comparison is exact whenever fuel_limit isn't deliberately razor-tight
        // (engines have different per-instruction fuel schedules).
        let mut compare_engines = true;

        for _ in 0..batch_len {
            let op = rng.range(13);
            match op {
                0 => {
                    // counter::increment
                    calls.push(make_call(&host, p_counter, "increment", vec![], 0));
                }
                1 => {
                    // token::transfer between random users
                    let to = users[rng.range(users.len())];
                    let amt = rng.range_u64(0, 600);
                    calls.push(make_call(
                        &host,
                        p_token,
                        "transfer",
                        cat(&[&to, &le(amt)]),
                        0,
                    ));
                }
                2 => {
                    // router::send or router::try_send -> token::transfer
                    let to = users[rng.range(users.len())];
                    let amt = rng.range_u64(1, 500);
                    let method = if rng.range(2) == 0 {
                        "send"
                    } else {
                        "try_send"
                    };
                    let input = cat(&[&p_token, &to, &le(amt)]);
                    calls.push(make_call(&host, p_router, method, input, 0));
                    binding_addrs.insert(p_token);
                }
                3 => {
                    // escrow::open
                    let seller = users[rng.range(users.len())];
                    let id = next_escrow_id;
                    next_escrow_id += 1;
                    let val = rng.range_u64(1, 500_000);
                    calls.push(make_call(
                        &host,
                        p_escrow,
                        "open",
                        cat(&[&le(id), &seller]),
                        val,
                    ));
                    open_escrows.push((id, signer, seller));
                }
                4 if !open_escrows.is_empty() => {
                    // escrow::release or refund
                    let idx = rng.range(open_escrows.len());
                    let (id, _, _) = open_escrows[idx];
                    let method = if rng.range(2) == 0 {
                        "release"
                    } else {
                        "refund"
                    };
                    calls.push(make_call(&host, p_escrow, method, le(id), 0));
                }
                5 | 6 => {
                    // sandbox write (grow/shrink/overwrite, signer-paid or program-sponsored)
                    let prog = if rng.range(2) == 0 { p_box_a } else { p_box_b };
                    let k = keys[rng.range(keys.len())];
                    let vlen = [0usize, 1, 16, 64, 180, 320][rng.range(6)];
                    let val = vec![(step & 0xff) as u8; vlen];
                    let sponsored = rng.range(2) == 0;
                    calls.push(make_call(
                        &host,
                        prog,
                        "write",
                        write_input(k, &val, sponsored),
                        0,
                    ));
                }
                7 => {
                    // sandbox remove
                    let prog = if rng.range(2) == 0 { p_box_a } else { p_box_b };
                    let k = keys[rng.range(keys.len())];
                    calls.push(make_call(&host, prog, "remove", k.to_vec(), 0));
                }
                8 => {
                    // sandbox send (to existing user or fresh account, with or without CREATE)
                    let prog = if rng.range(2) == 0 { p_box_a } else { p_box_b };
                    let (to, create) = if rng.range(3) == 0 {
                        (addr(&format!("fresh-{step}")), rng.range(2) == 0)
                    } else {
                        (users[rng.range(users.len())], false)
                    };
                    let amt = rng.range_u64(0, MIN_NEW_ACCOUNT + 50_000);
                    let val = rng.range_u64(0, 10_000);
                    calls.push(make_call(
                        &host,
                        prog,
                        "send",
                        send_input(to, amt, create),
                        val,
                    ));
                }
                9 => {
                    // sandbox proxy -> box_b (call or try_call) into write/abort/trap/burn
                    let try_call = rng.range(2) == 0;
                    let sub = rng.range(4);
                    let (m, inner, share) = match sub {
                        0 => (
                            "write",
                            write_input(keys[rng.range(keys.len())], &[9u8; 40], rng.range(2) == 0),
                            500_000,
                        ),
                        1 => ("fail_abort", 17u32.to_le_bytes().to_vec(), 500_000),
                        2 => ("fail_trap", vec![], 500_000),
                        _ => ("burn", vec![], 8_000),
                    };
                    let val = rng.range_u64(0, 5_000);
                    calls.push(make_call(
                        &host,
                        p_box_a,
                        "proxy",
                        proxy_input(p_box_b, val, share, try_call, m, &inner),
                        val,
                    ));
                    binding_addrs.insert(p_box_b);
                }
                10 => {
                    // Deliberate abort or trap
                    let prog = if rng.range(2) == 0 { p_box_a } else { p_box_b };
                    if rng.range(2) == 0 {
                        calls.push(make_call(
                            &host,
                            prog,
                            "fail_abort",
                            (step as u32).to_le_bytes().to_vec(),
                            0,
                        ));
                    } else {
                        calls.push(make_call(&host, prog, "fail_trap", vec![], 0));
                    }
                }
                11 => {
                    // Tight storage_limit on a write
                    let k = keys[rng.range(keys.len())];
                    calls.push(make_call(
                        &host,
                        p_box_a,
                        "write",
                        write_input(k, &[7u8; 256], false),
                        0,
                    ));
                    tight_limits.storage_limit = rng.range_u64(0, 10_000);
                }
                _ => {
                    // Tight fuel_limit on counter/sandbox (single-engine fuel boundary)
                    calls.push(make_call(&host, p_box_a, "burn", vec![], 0));
                    tight_limits.fuel_limit = rng.range_u64(5_000, 40_000);
                    compare_engines = false;
                }
            }
        }

        // Remove call programs from bindings (caller's own programs are already declared).
        for c in &calls {
            binding_addrs.remove(&c.program);
        }
        let bindings: Vec<Binding> = binding_addrs
            .into_iter()
            .map(|program| Binding {
                program,
                version_digest: ANY_VERSION,
            })
            .collect();

        let label = format!("rand-step-{step}");
        let r = exec_and_audit(
            &mut host,
            total,
            signer,
            &calls,
            &bindings,
            tight_limits,
            compare_engines,
            &label,
        );
        if r.ok() {
            ok_count += 1;
        } else {
            fail_count += 1;
        }
    }

    assert!(
        ok_count > 60,
        "expected plenty of succeeding txs, got {ok_count}"
    );
    assert!(
        fail_count > 40,
        "expected plenty of failing txs, got {fail_count}"
    );
}

// --- 2. Multi-call batch atomicity under every late failure mode ---

#[test]
fn multi_call_batch_atomicity_under_late_failure() {
    let mut host = MemHost::new();
    let alice = addr("alice");
    let bob = addr("bob");
    let newcomer = addr("batch-newcomer");
    let p_a = addr("batch_a");
    let p_b = addr("batch_b");
    let p_undeclared = addr("batch_undeclared");

    host.fund(alice, 20 * FANG);
    host.fund(bob, 5 * FANG);
    let sb = sandbox_wasm();
    host.deploy(p_a, &sb);
    host.deploy(p_b, &sb);
    host.deploy(p_undeclared, &sb);
    host.fund(p_a, 5 * FANG);
    host.fund(p_b, 5 * FANG);

    let total = host.total();

    // Seed one key so the prefix can also test key removal.
    let seed = make_call(
        &host,
        p_a,
        "write",
        write_input(b"seed", b"oldval", false),
        0,
    );
    assert!(
        exec_and_audit(
            &mut host,
            total,
            alice,
            &[seed],
            &[],
            GENEROUS,
            true,
            "seed"
        )
        .ok()
    );

    // Prefix of 4 state-mutating calls: signer write, sponsored write, remove, account-creating transfer.
    let prefix = |h: &MemHost| -> Vec<Call> {
        vec![
            make_call(
                h,
                p_a,
                "write",
                write_input(b"k1", &[1u8; 96], false),
                10_000,
            ),
            make_call(h, p_a, "write", write_input(b"k2", &[2u8; 96], true), 0),
            make_call(h, p_a, "remove", b"seed".to_vec(), 0),
            make_call(
                h,
                p_a,
                "send",
                send_input(newcomer, MIN_NEW_ACCOUNT + 1_000, true),
                0,
            ),
        ]
    };

    // Case A: late abort
    let mut calls = prefix(&host);
    calls.push(make_call(
        &host,
        p_b,
        "fail_abort",
        99u32.to_le_bytes().to_vec(),
        0,
    ));
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &calls,
        &[],
        GENEROUS,
        true,
        "batch-abort",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Aborted {
            program: p_b,
            code: 99,
            message: "abort_msg".into()
        })
    );

    // Case B: late wasm unreachable trap
    let mut calls = prefix(&host);
    calls.push(make_call(&host, p_b, "fail_trap", vec![], 0));
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &calls,
        &[],
        GENEROUS,
        true,
        "batch-trap",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: p_b,
            kind: TrapKind::Unreachable
        })
    );

    // Case C: late OutOfFuel
    let mut calls = prefix(&host);
    calls.push(make_call(&host, p_b, "burn", vec![], 0));
    let lim = TxLimits {
        fuel_limit: 500_000,
        storage_limit: GENEROUS.storage_limit,
    };
    let r = exec_and_audit(&mut host, total, alice, &calls, &[], lim, true, "batch-oof");
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: p_b,
            kind: TrapKind::OutOfFuel
        })
    );
    assert_eq!(r.fuel_used, lim.fuel_limit);

    // Case D: late StorageLimit
    let mut calls = prefix(&host);
    calls.push(make_call(
        &host,
        p_b,
        "write",
        write_input(b"big", &[3u8; 4096], false),
        0,
    ));
    let tight_storage = TxLimits {
        fuel_limit: GENEROUS.fuel_limit,
        storage_limit: 50_000,
    };
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &calls,
        &[],
        tight_storage,
        true,
        "batch-storage-limit",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: p_b,
            kind: TrapKind::StorageLimit
        })
    );

    // Case E: late UnboundProgram via proxy
    let mut calls = prefix(&host);
    calls.push(make_call(
        &host,
        p_b,
        "proxy",
        proxy_input(p_undeclared, 0, 100_000, false, "read", b"k1"),
        0,
    ));
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &calls,
        &[],
        GENEROUS,
        true,
        "batch-unbound",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: p_b,
            kind: TrapKind::UnboundProgram
        })
    );

    // Case F: late VersionMismatch
    let mut calls = prefix(&host);
    let mut bad = make_call(&host, p_b, "read", b"k1".to_vec(), 0);
    bad.version_digest = [0xAA; 32];
    calls.push(bad);
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &calls,
        &[],
        GENEROUS,
        true,
        "batch-version",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: p_b,
            kind: TrapKind::VersionMismatch
        })
    );

    // Case G: late Reentrancy (box_b -> box_a -> box_b)
    let mut calls = prefix(&host);
    let inner = proxy_input(p_b, 0, 200_000, false, "read", b"k1");
    calls.push(make_call(
        &host,
        p_b,
        "proxy",
        proxy_input(p_a, 0, 400_000, false, "proxy", &inner),
        0,
    ));
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &calls,
        &[],
        GENEROUS,
        true,
        "batch-reentrancy",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: p_a,
            kind: TrapKind::Reentrancy
        })
    );

    // After all 7 failed batches, newcomer must not exist and "seed" must still be "oldval".
    assert_eq!(host.balance(&newcomer), None);
    assert_eq!(
        host.storage(&p_a, b"seed").map(|e| e.value),
        Some(b"oldval".to_vec())
    );
    assert_eq!(host.storage(&p_a, b"k1"), None);
    assert_eq!(host.storage(&p_a, b"k2"), None);
}

// --- 3. Nested try_call rollback and non-refunded fuel accounting ---

#[test]
fn nested_try_call_rollback_and_fuel_accounting() {
    let mut host = MemHost::new();
    let alice = addr("alice");
    let outer = addr("outer");
    let inner = addr("inner");
    let sb = sandbox_wasm();
    host.fund(alice, 20 * FANG);
    host.deploy(outer, &sb);
    host.deploy(inner, &sb);
    host.fund(outer, 5 * FANG);
    host.fund(inner, 5 * FANG);

    let total = host.total();
    let bindings = vec![Binding {
        program: inner,
        version_digest: ANY_VERSION,
    }];

    // Baseline: outer calls nested_probe -> inner::read (succeeds with minimal fuel).
    let baseline_call = make_call(
        &host,
        outer,
        "nested_probe",
        nested_probe_input(inner, 0, 50_000, "read", b"kA"),
        0,
    );
    let mut baseline_host = host.clone();
    let base_r = exec_and_audit(
        &mut baseline_host,
        total,
        alice,
        &[baseline_call],
        &bindings,
        GENEROUS,
        true,
        "try-baseline",
    );
    assert!(base_r.ok());

    // Now test 4 inner failure modes inside try_call:
    // 0: abort(42), 1: unreachable trap, 2: OutOfFuel on inner share, 3: StorageLimit on inner write
    let cases: &[(u32, i32, u64, TxLimits, &str)] = &[
        (0, status::ERR_ABORT, 400_000, GENEROUS, "try-inner-abort"),
        (1, status::ERR_FAULT, 400_000, GENEROUS, "try-inner-trap"),
        (2, status::ERR_FAULT, 30_000, GENEROUS, "try-inner-oof"),
        (
            3,
            status::ERR_FAULT,
            400_000,
            TxLimits {
                fuel_limit: GENEROUS.fuel_limit,
                storage_limit: 500_000,
            },
            "try-inner-storage-limit",
        ),
    ];

    for &(mode, expected_status, share, limits, label) in cases {
        let mut h = host.clone();
        let fresh = addr(&format!("fresh-inner-{mode}"));
        let c = make_call(
            &h,
            outer,
            "nested_probe",
            nested_probe_input(
                inner,
                50_000,
                share,
                "inner_dirty",
                &inner_dirty_input(mode, fresh, MIN_NEW_ACCOUNT + 10_000),
            ),
            50_000,
        );
        let r = exec_and_audit(&mut h, total, alice, &[c], &bindings, limits, true, label);
        assert!(
            r.ok(),
            "{label}: outer call must succeed after absorbing inner failure"
        );

        // Decode outer's return: status(i32) ‖ kA_len(i32) ‖ kB_len(i32)
        let ret = &r.returns[0];
        assert_eq!(ret.len(), 12);
        let got_status = i32::from_le_bytes(ret[0..4].try_into().unwrap());
        let ka_len = i32::from_le_bytes(ret[4..8].try_into().unwrap());
        let kb_len = i32::from_le_bytes(ret[8..12].try_into().unwrap());
        assert_eq!(
            got_status, expected_status,
            "{label}: unexpected try_call status"
        );
        assert_eq!(
            ka_len, 6,
            "{label}: outer kA must still be 'outer1' (6 bytes)"
        );
        assert_eq!(kb_len, -1, "{label}: inner kB must be rolled back");

        // Verify host state: outer keys exist, inner keys & fresh account do NOT, inner balance unchanged.
        assert_eq!(
            h.storage(&outer, b"kA").map(|e| e.value),
            Some(b"outer1".to_vec())
        );
        assert_eq!(
            h.storage(&outer, b"kC").map(|e| e.value),
            Some(b"outer2".to_vec())
        );
        assert_eq!(h.storage(&inner, b"kA"), None, "{label}: inner kA leaked");
        assert_eq!(h.storage(&inner, b"kB"), None, "{label}: inner kB leaked");
        assert_eq!(
            h.balance(&fresh),
            None,
            "{label}: inner created account leaked"
        );
        assert_eq!(
            h.balance(&inner),
            Some(5 * FANG),
            "{label}: inner balance changed"
        );
        assert_eq!(h.burned, 0, "{label}: inner creation fee leaked");

        // Only outer events e1 and e3 may be emitted; inner e2 must be rolled back.
        let names: Vec<&str> = r.events.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["e1", "e3"], "{label}: inner event leaked");

        // Failed inner try_call must NOT refund fuel (burning 30k share must strictly exceed baseline).
        if mode == 2 {
            assert!(
                r.fuel_used >= base_r.fuel_used + 20_000,
                "{label}: inner OutOfFuel share was not charged (got {}, baseline {})",
                r.fuel_used,
                base_r.fuel_used
            );
        }
    }
}

// --- 4. Exact fuel-boundary monotonicity across real compiled guests ---

#[test]
fn fuel_boundary_monotonicity_across_real_guests() {
    let mut host = MemHost::new();
    let alice = addr("alice");
    let bob = addr("bob");
    host.fund(alice, 20 * FANG);
    host.fund(bob, 5 * FANG);

    let p_counter = addr("counter");
    let p_token = addr("token");
    let p_escrow = addr("escrow");
    let p_router = addr("router");
    host.deploy(p_counter, &wasm("counter"));
    host.deploy(p_token, &wasm("token"));
    host.deploy(p_escrow, &wasm("escrow"));
    host.deploy(p_router, &wasm("router"));

    let total = host.total();
    // Init token for alice and router.
    let init = make_call(&host, p_token, "init", cat(&[&alice, &le(10_000)]), 0);
    assert!(
        exec_and_audit(
            &mut host,
            total,
            alice,
            &[init],
            &[],
            GENEROUS,
            true,
            "init"
        )
        .ok()
    );
    let seed = make_call(&host, p_token, "transfer", cat(&[&p_router, &le(1_000)]), 0);
    assert!(
        exec_and_audit(
            &mut host,
            total,
            alice,
            &[seed],
            &[],
            GENEROUS,
            true,
            "seed"
        )
        .ok()
    );

    let probes: Vec<(&str, Vec<Call>, Vec<Binding>)> = vec![
        (
            "counter.increment",
            vec![make_call(&host, p_counter, "increment", vec![], 0)],
            vec![],
        ),
        (
            "token.transfer",
            vec![make_call(
                &host,
                p_token,
                "transfer",
                cat(&[&bob, &le(50)]),
                0,
            )],
            vec![],
        ),
        (
            "escrow.open",
            vec![make_call(
                &host,
                p_escrow,
                "open",
                cat(&[&le(7), &bob]),
                100_000,
            )],
            vec![],
        ),
        (
            "router.send",
            vec![make_call(
                &host,
                p_router,
                "send",
                cat(&[&p_token, &bob, &le(25)]),
                0,
            )],
            vec![Binding {
                program: p_token,
                version_digest: ANY_VERSION,
            }],
        ),
    ];

    for (label, calls, bindings) in probes {
        for &kind in EngineKind::ALL {
            let programs: Vec<Address> = calls
                .iter()
                .map(|c| c.program)
                .chain(bindings.iter().map(|b| b.program))
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            let (full, exact, below, zero) = on_executor_thread(|| {
                let (engine, _) = host.engine_for(kind, &SCHEDULE_V0, &programs).unwrap();
                let full = execute(
                    engine.as_ref(),
                    &host,
                    alice,
                    &calls,
                    &bindings,
                    GENEROUS,
                    &SCHEDULE_V0,
                )
                .unwrap();
                assert!(
                    full.ok(),
                    "{label} on {}: baseline must succeed",
                    kind.name()
                );
                let exact_lim = TxLimits {
                    fuel_limit: full.fuel_used,
                    storage_limit: GENEROUS.storage_limit,
                };
                let exact = execute(
                    engine.as_ref(),
                    &host,
                    alice,
                    &calls,
                    &bindings,
                    exact_lim,
                    &SCHEDULE_V0,
                )
                .unwrap();
                let below_lim = TxLimits {
                    fuel_limit: full.fuel_used - 1,
                    storage_limit: GENEROUS.storage_limit,
                };
                let below = execute(
                    engine.as_ref(),
                    &host,
                    alice,
                    &calls,
                    &bindings,
                    below_lim,
                    &SCHEDULE_V0,
                )
                .unwrap();
                let zero_lim = TxLimits {
                    fuel_limit: 0,
                    storage_limit: GENEROUS.storage_limit,
                };
                let zero = execute(
                    engine.as_ref(),
                    &host,
                    alice,
                    &calls,
                    &bindings,
                    zero_lim,
                    &SCHEDULE_V0,
                )
                .unwrap();
                (full, exact, below, zero)
            });

            assert_eq!(
                exact,
                full,
                "{label} on {}: exact fuel_limit == fuel_used must match",
                kind.name()
            );
            assert!(
                matches!(
                    below.fail,
                    Some(FailCode::Trapped {
                        kind: TrapKind::OutOfFuel,
                        ..
                    })
                ),
                "{label} on {}: fuel_used - 1 must trap OutOfFuel, got {:?}",
                kind.name(),
                below.fail
            );
            assert_eq!(below.fuel_used, full.fuel_used - 1);
            assert_eq!(below.diff, Diff::default());
            assert!(below.events.is_empty());
            assert!(matches!(
                zero.fail,
                Some(FailCode::Trapped {
                    kind: TrapKind::OutOfFuel,
                    ..
                })
            ));
            assert_eq!(zero.fuel_used, 0);
            assert_eq!(zero.diff, Diff::default());
        }
    }
}

// --- 5. Storage deposit curve: grow / shrink / delete across doubling boundaries & ceiling ---

#[test]
fn storage_deposit_curve_grow_shrink_delete_conservation() {
    let mut host = MemHost::new();
    // Small soft cap (1024 bytes => ceiling 2048 bytes, doubling every 128 bytes) so every write
    // moves up the exponential price curve.
    host.state_soft_bytes = 1024;
    host.storage_price = 10;

    let alice = addr("alice");
    let prog = addr("curve_prog");
    host.fund(alice, 100 * FANG);
    host.deploy(prog, &sandbox_wasm());
    host.fund(prog, 100 * FANG);

    let total = host.total();
    let mut prices_seen = BTreeSet::new();

    // Fill up near the 2048-byte ceiling alternating signer-paid and program-sponsored keys.
    for i in 0..10u8 {
        let key = format!("slot-{i:02}");
        let sponsored = i % 2 == 1;
        let c = make_call(
            &host,
            prog,
            "write",
            write_input(key.as_bytes(), &[i; 64], sponsored),
            0,
        );
        let r = exec_and_audit(
            &mut host,
            total,
            alice,
            &[c],
            &[],
            GENEROUS,
            true,
            &format!("fill-{i}"),
        );
        assert!(
            r.ok(),
            "fill-{i} should fit under ceiling (used={})",
            host.state_bytes
        );
        if let Some(p) = storage::price(host.storage_price, host.state_soft_bytes, host.state_bytes)
        {
            prices_seen.insert(p);
        }
    }
    assert!(
        prices_seen.len() >= 5,
        "expected to cross >=5 price doubling tiers, saw {prices_seen:?}"
    );

    // Attempt a write that pushes past 2 * state_soft_bytes (2048): must trap StateFull.
    let overflow = make_call(
        &host,
        prog,
        "write",
        write_input(b"too-much", &[0xEE; 512], false),
        0,
    );
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &[overflow],
        &[],
        GENEROUS,
        true,
        "past-ceiling",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: prog,
            kind: TrapKind::StateFull
        })
    );

    // Shrink an existing key in place (should bond nothing extra) then grow one after freeing room.
    let shrink = make_call(
        &host,
        prog,
        "write",
        write_input(b"slot-00", b"tiny", false),
        0,
    );
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &[shrink],
        &[],
        GENEROUS,
        true,
        "shrink-00",
    );
    assert!(r.ok());

    // Delete every key one by one: escrow & state_bytes must return to exact 0 and balances to initial.
    for i in 0..10u8 {
        let key = format!("slot-{i:02}");
        let rm = make_call(&host, prog, "remove", key.into_bytes(), 0);
        let r = exec_and_audit(
            &mut host,
            total,
            alice,
            &[rm],
            &[],
            GENEROUS,
            true,
            &format!("rm-{i}"),
        );
        assert!(r.ok());
    }
    assert_eq!(host.state_bytes, 0);
    assert_eq!(host.escrow, 0);
    assert_eq!(host.balance(&alice), Some(100 * FANG));
    assert_eq!(host.balance(&prog), Some(100 * FANG));
}

// --- 6. View purity and version-digest binding across program upgrades ---

#[test]
fn view_purity_and_version_binding_invariants() {
    let mut host = MemHost::new();
    let alice = addr("alice");
    let bob = addr("bob");
    let prog = addr("ver_prog");
    host.fund(alice, 10 * FANG);
    host.fund(bob, 1 * FANG);

    let code_v1 = sandbox_wasm();
    let hash_v1 = host.deploy(prog, &code_v1);
    host.fund(prog, 2 * FANG);
    let total = host.total();

    // Seed a key while write is a normal Call.
    let seed = make_call(&host, prog, "write", write_input(b"k", b"v1", false), 0);
    assert!(
        exec_and_audit(
            &mut host,
            total,
            alice,
            &[seed],
            &[],
            GENEROUS,
            true,
            "seed-v1"
        )
        .ok()
    );

    // Mark read, write, remove, and send as View methods to verify ReadOnly enforcement.
    host.set_method(prog, "read", MethodKind::View, false);
    host.set_method(prog, "write", MethodKind::View, false);
    host.set_method(prog, "remove", MethodKind::View, false);
    host.set_method(prog, "send", MethodKind::View, false);

    let view_call = |h: &MemHost, method: &str, input: Vec<u8>, value: u64| -> Call {
        h.bind(Call {
            program: prog,
            version_digest: ANY_VERSION,
            method: method.into(),
            input,
            value,
            kind: MethodKind::View,
        })
    };

    // Pure read succeeds with empty diff and returns len(2) ‖ "v1".
    let c = view_call(&host, "read", b"k".to_vec(), 0);
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &[c],
        &[],
        GENEROUS,
        true,
        "view-read",
    );
    assert!(r.ok());
    assert_eq!(r.diff, Diff::default());
    assert_eq!(r.returns[0], cat(&[&2i32.to_le_bytes(), b"v1"]));

    // Mutating operations under View must trap ReadOnly (or NotPayable for value > 0).
    let c = view_call(&host, "write", write_input(b"k", b"mut", false), 0);
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &[c],
        &[],
        GENEROUS,
        true,
        "view-write",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: prog,
            kind: TrapKind::ReadOnly
        })
    );

    let c = view_call(&host, "remove", b"k".to_vec(), 0);
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &[c],
        &[],
        GENEROUS,
        true,
        "view-remove",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: prog,
            kind: TrapKind::ReadOnly
        })
    );

    let c = view_call(&host, "send", send_input(bob, 100, false), 0);
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &[c],
        &[],
        GENEROUS,
        true,
        "view-send",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: prog,
            kind: TrapKind::ReadOnly
        })
    );

    let c = view_call(&host, "read", b"k".to_vec(), 1);
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &[c],
        &[],
        GENEROUS,
        true,
        "view-payable",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: prog,
            kind: TrapKind::NotPayable
        })
    );

    // Version-digest binding across upgrade: capture v1's digest, upgrade, verify stale call fails.
    let stale_call = make_call(&host, prog, "read", b"k".to_vec(), 0);
    let old_digest = stale_call.version_digest;
    host.upgrade(prog, hash_v1);
    let new_digest = host.version_digest(&prog).unwrap();
    assert_ne!(old_digest, new_digest, "upgrade must bump version digest");

    // Stale digest fails atomically with VersionMismatch; fresh digest succeeds.
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &[stale_call],
        &[],
        GENEROUS,
        true,
        "stale-version",
    );
    assert_eq!(
        r.fail,
        Some(FailCode::Trapped {
            program: prog,
            kind: TrapKind::VersionMismatch
        })
    );

    let fresh_call = make_call(&host, prog, "read", b"k".to_vec(), 0);
    let r = exec_and_audit(
        &mut host,
        total,
        alice,
        &[fresh_call],
        &[],
        GENEROUS,
        true,
        "fresh-version",
    );
    assert!(r.ok());
    assert_eq!(r.returns[0], cat(&[&2i32.to_le_bytes(), b"v1"]));
}
