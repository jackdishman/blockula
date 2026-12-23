//! The agent job board (`examples/agent-job-board`) held to its crate's doc on the real host
//! (`exec::execute` over `MemHost`), on every engine: the bounty lifecycle (post, claim, submit,
//! approve, reject, reclaim, resolve), authorization, deadlines, input checks, and that the
//! program's FANG balance equals the rewards of jobs that are still unsettled.
//!
//! Two deployments: [`Board::new`] declares each method's kind and payability from
//! `interface.iface`, as a chain does; [`Board::raw`] leaves every method a payable `Call`
//! (`MemHost`'s default), so the guest's own guards are what refuse.

use std::path::Path;

use blockula_vm::config::MAX_RETURN;
use blockula_vm::engine::{Address, EngineKind, TrapKind};
use blockula_vm::exec::{Call, Event, FailCode, Receipt, TxLimits, execute};
use blockula_vm::host::MethodKind;
use blockula_vm::interface::decode;
use blockula_vm::meter::SCHEDULE_V0;
use blockula_vm::testing::{MemHost, addr};

const FANG: u64 = 1_000_000_000;
const BOARD: &str = "agent_job_board";
/// Enough for any job record (a full one bonds under 3,000 bytes).
const STORAGE: u64 = FANG;
const ZERO: Address = [0u8; 32];
const DISPUTE_TIMEOUT: u64 = 1800;

const STATUS_OPEN: u8 = 0;
const STATUS_CLAIMED: u8 = 1;
const STATUS_SUBMITTED: u8 = 2;
const STATUS_PAID: u8 = 3;
const STATUS_DISPUTED: u8 = 4;
const STATUS_REFUNDED: u8 = 5;

// The guest's abort codes (its crate's doc).
const BAD_INPUT: u32 = 1;
const NOT_PAYABLE: u32 = 2;
const NO_VALUE: u32 = 20;
const EMPTY_TITLE: u32 = 21;
const TITLE_TOO_LONG: u32 = 22;
const SPEC_TOO_LONG: u32 = 23;
const BAD_UTF8: u32 = 24;
const BAD_DEADLINE: u32 = 25;
const BAD_ARBITER: u32 = 26;
const NO_JOB: u32 = 27;
const BAD_STATUS: u32 = 28;
const DEADLINE_PASSED: u32 = 29;
const SELF_CLAIM: u32 = 30;
const ARBITER_CLAIM: u32 = 31;
const NOT_WORKER: u32 = 32;
const NOT_POSTER: u32 = 33;
const NOT_ARBITER: u32 = 34;
const EMPTY_RESULT: u32 = 35;
const RESULT_TOO_LONG: u32 = 36;
const EMPTY_REASON: u32 = 37;
const REASON_TOO_LONG: u32 = 38;
const CANNOT_RECLAIM: u32 = 39;

fn example_root() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn wasm_bytes() -> Vec<u8> {
    let root = example_root();
    let built = root.join("target/wasm32v1-none/release/agent_job_board.wasm");
    let committed = root.join("agent_job_board.wasm");
    let path = if built.is_file() { built } else { committed };
    std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "{}: {e} (run `cargo build --release --locked --target wasm32v1-none` in examples/agent-job-board)",
            path.display()
        )
    })
}

fn iface_bytes() -> Vec<u8> {
    let path = example_root().join("interface.iface");
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn le(n: u64) -> Vec<u8> {
    n.to_le_bytes().to_vec()
}

fn text(s: &[u8]) -> Vec<u8> {
    [&(s.len() as u32).to_le_bytes()[..], s].concat()
}

fn post_input(title: &[u8], spec: &[u8], deadline: u64, arbiter: &Address) -> Vec<u8> {
    [text(title), text(spec), le(deadline), arbiter.to_vec()].concat()
}

fn job_text(id: u64, s: &[u8]) -> Vec<u8> {
    [le(id), text(s)].concat()
}

fn resolve_input(id: u64, pay_worker: bool) -> Vec<u8> {
    [le(id), vec![u8::from(pay_worker)]].concat()
}

fn on_program_thread<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    std::thread::scope(|s| {
        std::thread::Builder::new()
            .stack_size(64 << 20)
            .spawn_scoped(s, f)
            .unwrap()
            .join()
            .unwrap()
    })
}

fn abort_code(r: &Receipt) -> Option<u32> {
    match &r.fail {
        Some(FailCode::Aborted { program, code, .. }) => {
            assert_eq!(*program, addr(BOARD));
            Some(*code)
        }
        _ => None,
    }
}

fn trap(r: &Receipt) -> Option<TrapKind> {
    match &r.fail {
        Some(FailCode::Trapped { kind, .. }) => Some(*kind),
        _ => None,
    }
}

fn delta(r: &Receipt, who: &str) -> i128 {
    r.diff
        .balances
        .iter()
        .find(|(a, _)| *a == addr(who))
        .map_or(0, |(_, d)| *d)
}

/// A job as `get_job` returns it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Job {
    id: u64,
    poster: Address,
    worker: Address,
    arbiter: Address,
    reward: u64,
    created_at: u64,
    deadline_height: u64,
    disputed_at: u64,
    status: u8,
    title: Vec<u8>,
    spec: Vec<u8>,
    result: Vec<u8>,
    reason: Vec<u8>,
}

struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn take(&mut self, n: usize) -> &[u8] {
        let (head, rest) = self.0.split_at(n);
        self.0 = rest;
        head
    }
    fn u8(&mut self) -> u8 {
        self.take(1)[0]
    }
    fn u32(&mut self) -> u32 {
        u32::from_le_bytes(self.take(4).try_into().unwrap())
    }
    fn u64(&mut self) -> u64 {
        u64::from_le_bytes(self.take(8).try_into().unwrap())
    }
    fn addr(&mut self) -> Address {
        self.take(32).try_into().unwrap()
    }
    fn text(&mut self) -> Vec<u8> {
        let len = self.u32() as usize;
        let s = self.take(len).to_vec();
        std::str::from_utf8(&s).expect("stored text is UTF-8");
        s
    }
    fn bytes(data: &[u8]) -> Reader<'_> {
        let mut r = Reader(data);
        assert_eq!(
            r.u32() as usize,
            r.0.len(),
            "the bytes count covers the rest exactly"
        );
        r
    }
}

struct Board {
    host: MemHost,
    declared: bool,
    /// Rewards still held, by job id (cleared when the job is paid or refunded).
    held: Vec<(u64, u64)>,
}

impl Board {
    fn create(declared: bool) -> Board {
        let mut host = MemHost::new();
        host.height = 100;
        host.deploy(addr(BOARD), &wasm_bytes());
        if declared {
            let interface = decode(&iface_bytes()).unwrap();
            for m in &interface.methods {
                host.set_method(addr(BOARD), &m.name, m.kind, m.payable);
            }
        }
        for who in ["alice", "bob", "arbiter", "stranger"] {
            host.fund(addr(who), 1_000 * FANG);
        }
        Board {
            host,
            declared,
            held: Vec::new(),
        }
    }

    fn new() -> Board {
        Board::create(true)
    }

    fn raw() -> Board {
        Board::create(false)
    }

    fn kind(&self, method: &str) -> MethodKind {
        if !self.declared {
            return MethodKind::Call;
        }
        match method {
            "get_job" | "job_count" | "get_worker_stats" => MethodKind::View,
            _ => MethodKind::Call,
        }
    }

    fn tx(&mut self, signer: &str, method: &str, input: Vec<u8>, value: u64) -> Receipt {
        let kind = self.kind(method);
        self.run(signer, method, input, value, kind, STORAGE)
    }

    fn run(
        &mut self,
        signer: &str,
        method: &str,
        input: Vec<u8>,
        value: u64,
        kind: MethodKind,
        storage_limit: u64,
    ) -> Receipt {
        self.host.height += 1;
        let call = self.host.bind(Call {
            program: addr(BOARD),
            version_digest: [0; 32],
            method: method.into(),
            input,
            value,
            kind,
        });
        let declared = [addr(BOARD)];
        let limits = TxLimits {
            fuel_limit: 10_000_000,
            storage_limit,
        };
        let h = &self.host;
        let receipts: Vec<Receipt> = EngineKind::ALL
            .iter()
            .map(|&engine| {
                on_program_thread(|| {
                    let (engine, _) = h.engine_for(engine, &SCHEDULE_V0, &declared).unwrap();
                    execute(
                        engine.as_ref(),
                        h,
                        addr(signer),
                        std::slice::from_ref(&call),
                        &MemHost::any_version(&declared),
                        limits,
                        &SCHEDULE_V0,
                    )
                    .unwrap()
                })
            })
            .collect();
        for r in &receipts[1..] {
            assert_eq!(
                Receipt {
                    fuel_used: receipts[0].fuel_used,
                    ..r.clone()
                },
                receipts[0],
                "the engines disagree on {method}"
            );
        }
        let r = receipts[0].clone();
        let before = self.host.total();
        if r.ok() {
            self.host.apply(&r.diff);
        } else {
            assert!(
                r.diff.balances.is_empty() && r.diff.storage.is_empty() && r.events.is_empty(),
                "a failed {method} changes nothing"
            );
        }
        assert_eq!(self.host.total(), before, "FANG is conserved by {method}");
        assert!(
            r.diff.opened.is_empty() && r.diff.burned == 0,
            "{method} opens no account"
        );
        if r.ok() {
            self.note_settlement(method, &call.input, value, &r);
        }
        self.assert_escrow();
        r
    }

    /// Updates the rewards the program should still hold, from a successful call.
    fn note_settlement(&mut self, method: &str, input: &[u8], value: u64, r: &Receipt) {
        match method {
            "post" => {
                let id = u64::from_le_bytes(r.returns[0].clone().try_into().unwrap());
                self.hold(id, value);
            }
            "approve" | "reclaim" => {
                self.release(u64::from_le_bytes(input[..8].try_into().unwrap()))
            }
            "reject" => {
                if r.events[0].data[40] == 0 {
                    self.release(u64::from_le_bytes(input[..8].try_into().unwrap()));
                }
            }
            "resolve" => self.release(u64::from_le_bytes(input[..8].try_into().unwrap())),
            _ => {}
        }
    }

    fn view(&mut self, method: &str, input: Vec<u8>) -> Vec<u8> {
        let r = self.tx("stranger", method, input, 0);
        assert!(r.ok(), "{method}: {:?}", r.fail);
        assert!(
            r.diff.storage.is_empty() && r.diff.balances.is_empty() && r.events.is_empty(),
            "{method} is read-only"
        );
        assert_eq!(r.returns.len(), 1);
        assert!(r.returns[0].len() <= MAX_RETURN);
        r.returns[0].clone()
    }

    fn job_count(&mut self) -> u64 {
        u64::from_le_bytes(self.view("job_count", vec![]).try_into().unwrap())
    }

    fn get_job(&mut self, id: u64) -> Job {
        let data = self.view("get_job", le(id));
        let mut r = Reader::bytes(&data);
        let job = Job {
            id: r.u64(),
            poster: r.addr(),
            worker: r.addr(),
            arbiter: r.addr(),
            reward: r.u64(),
            created_at: r.u64(),
            deadline_height: r.u64(),
            disputed_at: r.u64(),
            status: r.u8(),
            title: r.text(),
            spec: r.text(),
            result: r.text(),
            reason: r.text(),
        };
        assert!(r.0.is_empty(), "nothing after the job");
        job
    }

    fn worker_stats(&mut self, who: &str) -> (u64, u64) {
        let data = self.view("get_worker_stats", addr(who).to_vec());
        let mut r = Reader::bytes(&data);
        let completed = r.u64();
        let earned = r.u64();
        assert!(r.0.is_empty());
        (completed, earned)
    }

    fn escrow_held(&self) -> u64 {
        self.held.iter().map(|(_, reward)| *reward).sum()
    }

    fn assert_escrow(&self) {
        assert_eq!(
            self.host.balances[&addr(BOARD)],
            self.escrow_held(),
            "the program holds exactly the unsettled rewards"
        );
    }

    fn hold(&mut self, id: u64, reward: u64) {
        self.held.push((id, reward));
    }

    fn release(&mut self, id: u64) {
        let before = self.held.len();
        self.held.retain(|(held_id, _)| *held_id != id);
        assert_eq!(self.held.len() + 1, before, "job {id} was held");
    }

    fn deadline(&self) -> u64 {
        self.host.height + 200
    }

    fn post(
        &mut self,
        poster: &str,
        title: &[u8],
        spec: &[u8],
        reward: u64,
        arbiter: Address,
    ) -> u64 {
        let deadline = self.deadline();
        self.post_until(poster, title, spec, reward, deadline, arbiter)
    }

    fn post_until(
        &mut self,
        poster: &str,
        title: &[u8],
        spec: &[u8],
        reward: u64,
        deadline: u64,
        arbiter: Address,
    ) -> u64 {
        let r = self.tx(
            poster,
            "post",
            post_input(title, spec, deadline, &arbiter),
            reward,
        );
        assert!(r.ok(), "post: {:?}", r.fail);
        let id = u64::from_le_bytes(r.returns[0].clone().try_into().unwrap());
        let event = Event {
            program: addr(BOARD),
            name: "post".into(),
            data: [
                &le(id)[..],
                &addr(poster),
                &arbiter,
                &le(reward),
                &le(deadline),
            ]
            .concat(),
        };
        assert_eq!(r.events, vec![event]);
        assert_eq!(
            delta(&r, BOARD),
            i128::from(reward),
            "the program holds the reward"
        );
        let job = self.get_job(id);
        assert_eq!(
            (job.id, job.status, job.reward, job.poster, job.arbiter),
            (id, STATUS_OPEN, reward, addr(poster), arbiter)
        );
        assert_eq!(
            (job.title, job.spec, job.deadline_height),
            (title.to_vec(), spec.to_vec(), deadline)
        );
        id
    }

    fn claim(&mut self, worker: &str, id: u64) {
        let r = self.tx(worker, "claim", le(id), 0);
        assert!(r.ok(), "claim: {:?}", r.fail);
        assert_eq!(
            r.events,
            vec![Event {
                program: addr(BOARD),
                name: "claim".into(),
                data: [&le(id)[..], &addr(worker)].concat()
            }]
        );
        let job = self.get_job(id);
        assert_eq!((job.status, job.worker), (STATUS_CLAIMED, addr(worker)));
    }

    fn submit(&mut self, worker: &str, id: u64, result: &[u8]) {
        let r = self.tx(worker, "submit", job_text(id, result), 0);
        assert!(r.ok(), "submit: {:?}", r.fail);
        assert_eq!(
            r.events,
            vec![Event {
                program: addr(BOARD),
                name: "submit".into(),
                data: [&le(id)[..], &addr(worker)].concat()
            }]
        );
        let job = self.get_job(id);
        assert_eq!(
            (job.status, job.result.as_slice()),
            (STATUS_SUBMITTED, result)
        );
    }

    fn expect_abort(&mut self, signer: &str, method: &str, input: Vec<u8>, value: u64, code: u32) {
        let r = self.tx(signer, method, input, value);
        assert_eq!(
            abort_code(&r),
            Some(code),
            "{method} by {signer}: {:?}",
            r.fail
        );
    }
}

// --- views at the start ---

#[test]
fn a_new_board_has_no_jobs_and_empty_worker_stats() {
    let mut board = Board::new();
    assert_eq!(board.job_count(), 0);
    assert_eq!(board.worker_stats("bob"), (0, 0));
    assert_eq!(board.host.balances[&addr(BOARD)], 0);
    let r = board.tx("stranger", "get_job", le(1), 0);
    assert_eq!(abort_code(&r), Some(NO_JOB));
}

// --- happy path ---

#[test]
fn post_claim_submit_approve_pays_the_worker_and_clears_escrow() {
    let mut board = Board::new();
    let id = board.post(
        "alice",
        b"Build widget",
        b"Write clean Rust",
        5 * FANG,
        addr("arbiter"),
    );
    assert_eq!(board.job_count(), 1);

    board.expect_abort("alice", "claim", le(id), 0, SELF_CLAIM);
    board.expect_abort("arbiter", "claim", le(id), 0, ARBITER_CLAIM);
    board.expect_abort("stranger", "reclaim", le(id), 0, NOT_POSTER);

    board.claim("bob", id);
    board.expect_abort("stranger", "claim", le(id), 0, BAD_STATUS);
    board.expect_abort("stranger", "submit", job_text(id, b"fake"), 0, NOT_WORKER);
    board.expect_abort("alice", "reclaim", le(id), 0, CANNOT_RECLAIM);

    board.submit("bob", id, b"https://example.com/pr/1");
    board.expect_abort("stranger", "approve", le(id), 0, NOT_POSTER);
    board.expect_abort("stranger", "reject", job_text(id, b"bad"), 0, NOT_POSTER);
    board.expect_abort("bob", "approve", le(id), 0, NOT_POSTER);

    let bob_before = board.host.balances[&addr("bob")];
    let r = board.tx("alice", "approve", le(id), 0);
    assert!(r.ok(), "{:?}", r.fail);
    assert_eq!(board.host.balances[&addr("bob")], bob_before + 5 * FANG);
    assert_eq!(delta(&r, "bob"), i128::from(5 * FANG));
    assert_eq!(delta(&r, BOARD), -i128::from(5 * FANG));
    assert_eq!(
        r.events,
        vec![Event {
            program: addr(BOARD),
            name: "approve".into(),
            data: [&le(id)[..], &addr("bob"), &le(5 * FANG)].concat()
        }]
    );
    assert_eq!(board.get_job(id).status, STATUS_PAID);
    assert_eq!(board.worker_stats("bob"), (1, 5 * FANG));
    board.expect_abort("alice", "approve", le(id), 0, BAD_STATUS);
    assert_eq!(board.host.balances[&addr(BOARD)], 0);
}

// --- disputes and no-arbiter reject ---

#[test]
fn a_dispute_can_pay_the_worker_or_refund_the_poster() {
    let mut board = Board::new();

    let id = board.post(
        "alice",
        b"Write docs",
        b"Document API",
        3 * FANG,
        addr("arbiter"),
    );
    board.claim("bob", id);
    board.submit("bob", id, b"Docs complete");
    let r = board.tx("alice", "reject", job_text(id, b"Missing examples"), 0);
    assert!(r.ok(), "{:?}", r.fail);
    assert_eq!(
        r.events,
        vec![Event {
            program: addr(BOARD),
            name: "reject".into(),
            data: [&le(id)[..], &addr("alice"), &[1]].concat()
        }]
    );
    let job = board.get_job(id);
    assert_eq!(
        (job.status, job.reason.as_slice()),
        (STATUS_DISPUTED, b"Missing examples".as_slice())
    );
    assert!(job.disputed_at > 0);
    board.expect_abort(
        "stranger",
        "resolve",
        resolve_input(id, true),
        0,
        NOT_ARBITER,
    );
    board.expect_abort("alice", "resolve", resolve_input(id, false), 0, NOT_ARBITER);
    board.expect_abort("bob", "resolve", resolve_input(id, true), 0, NOT_ARBITER);

    let bob_before = board.host.balances[&addr("bob")];
    let r = board.tx("arbiter", "resolve", resolve_input(id, true), 0);
    assert!(r.ok(), "{:?}", r.fail);
    assert_eq!(board.host.balances[&addr("bob")], bob_before + 3 * FANG);
    assert_eq!(board.get_job(id).status, STATUS_PAID);
    assert_eq!(board.worker_stats("bob"), (1, 3 * FANG));
    assert_eq!(
        r.events,
        vec![Event {
            program: addr(BOARD),
            name: "resolve".into(),
            data: [&le(id)[..], &addr("bob"), &le(3 * FANG), &[1]].concat()
        }]
    );

    let id = board.post(
        "alice",
        b"Audit script",
        b"Check bugs",
        4 * FANG,
        addr("arbiter"),
    );
    board.claim("bob", id);
    board.submit("bob", id, b"LGTM");
    assert!(
        board
            .tx("alice", "reject", job_text(id, b"Missed critical bug"), 0)
            .ok()
    );
    let alice_before = board.host.balances[&addr("alice")];
    let r = board.tx("arbiter", "resolve", resolve_input(id, false), 0);
    assert!(r.ok(), "{:?}", r.fail);
    assert_eq!(board.host.balances[&addr("alice")], alice_before + 4 * FANG);
    assert_eq!(board.get_job(id).status, STATUS_REFUNDED);
    assert_eq!(
        board.worker_stats("bob"),
        (1, 3 * FANG),
        "a refund does not credit the worker"
    );
    assert_eq!(board.host.balances[&addr(BOARD)], 0);
}

#[test]
fn reject_with_no_arbiter_refunds_the_poster_at_once() {
    let mut board = Board::new();
    let id = board.post("alice", b"Quick meme", b"Dog in jacket", 2 * FANG, ZERO);
    board.claim("bob", id);
    board.submit("bob", id, b"cat.png");
    let alice_before = board.host.balances[&addr("alice")];
    let r = board.tx("alice", "reject", job_text(id, b"Asked for a dog"), 0);
    assert!(r.ok(), "{:?}", r.fail);
    assert_eq!(board.host.balances[&addr("alice")], alice_before + 2 * FANG);
    assert_eq!(
        r.events,
        vec![Event {
            program: addr(BOARD),
            name: "reject".into(),
            data: [&le(id)[..], &addr("alice"), &[0]].concat()
        }]
    );
    let job = board.get_job(id);
    assert_eq!(
        (job.status, job.reason.as_slice()),
        (STATUS_REFUNDED, b"Asked for a dog".as_slice())
    );
    board.expect_abort("arbiter", "resolve", resolve_input(id, true), 0, BAD_STATUS);
    assert_eq!(board.host.balances[&addr(BOARD)], 0);
}

// --- reclaim ---

#[test]
fn the_poster_can_reclaim_an_open_job_and_a_claimed_job_after_its_deadline() {
    let mut board = Board::new();
    let id = board.post(
        "alice",
        b"Cancel me",
        b"Testing open reclaim",
        6 * FANG,
        ZERO,
    );
    let alice_before = board.host.balances[&addr("alice")];
    let r = board.tx("alice", "reclaim", le(id), 0);
    assert!(r.ok(), "{:?}", r.fail);
    assert_eq!(board.host.balances[&addr("alice")], alice_before + 6 * FANG);
    assert_eq!(board.get_job(id).status, STATUS_REFUNDED);
    board.expect_abort("alice", "reclaim", le(id), 0, CANNOT_RECLAIM);

    let deadline = board.host.height + 8;
    let id = board.post_until(
        "alice",
        b"Urgent task",
        b"Finish fast",
        7 * FANG,
        deadline,
        ZERO,
    );
    board.claim("bob", id);
    board.expect_abort("alice", "reclaim", le(id), 0, CANNOT_RECLAIM);
    board.host.height = deadline;
    board.expect_abort(
        "bob",
        "submit",
        job_text(id, b"too late"),
        0,
        DEADLINE_PASSED,
    );
    let alice_before = board.host.balances[&addr("alice")];
    let r = board.tx("alice", "reclaim", le(id), 0);
    assert!(r.ok(), "{:?}", r.fail);
    assert_eq!(board.host.balances[&addr("alice")], alice_before + 7 * FANG);
    assert_eq!(board.host.balances[&addr(BOARD)], 0);
}

#[test]
fn a_worker_may_submit_on_the_deadline_height_and_claim_is_refused_then() {
    let mut board = Board::new();
    let deadline = board.host.height + 5;
    let id = board.post_until(
        "alice",
        b"On time",
        b"Submit on the deadline",
        FANG,
        deadline,
        ZERO,
    );
    board.claim("bob", id);
    board.host.height = deadline - 1;
    board.submit("bob", id, b"done");
    assert_eq!(board.get_job(id).status, STATUS_SUBMITTED);

    let deadline = board.host.height + 3;
    let id = board.post_until("alice", b"Too late to claim", b"", FANG, deadline, ZERO);
    board.host.height = deadline - 1;
    board.expect_abort("bob", "claim", le(id), 0, DEADLINE_PASSED);
}

#[test]
fn the_poster_can_reclaim_a_dispute_after_the_timeout() {
    let mut board = Board::new();
    let id = board.post(
        "alice",
        b"Stuck dispute",
        b"Arbiter silent",
        2 * FANG,
        addr("arbiter"),
    );
    board.claim("bob", id);
    board.submit("bob", id, b"work");
    assert!(board.tx("alice", "reject", job_text(id, b"no"), 0).ok());
    let disputed_at = board.get_job(id).disputed_at;
    board.expect_abort("alice", "reclaim", le(id), 0, CANNOT_RECLAIM);

    // The next tx runs at disputed_at + DISPUTE_TIMEOUT: reclaim is still refused (`now >` timeout).
    board.host.height = disputed_at + DISPUTE_TIMEOUT - 1;
    board.expect_abort("alice", "reclaim", le(id), 0, CANNOT_RECLAIM);

    board.host.height = disputed_at + DISPUTE_TIMEOUT;
    let alice_before = board.host.balances[&addr("alice")];
    let r = board.tx("alice", "reclaim", le(id), 0);
    assert!(r.ok(), "{:?}", r.fail);
    assert_eq!(board.host.balances[&addr("alice")], alice_before + 2 * FANG);
    assert_eq!(board.get_job(id).status, STATUS_REFUNDED);
    board.expect_abort("arbiter", "resolve", resolve_input(id, true), 0, BAD_STATUS);
}

#[test]
fn a_submitted_job_cannot_be_reclaimed() {
    let mut board = Board::new();
    let id = board.post("alice", b"Wait", b"", FANG, ZERO);
    board.claim("bob", id);
    board.submit("bob", id, b"done");
    board.expect_abort("alice", "reclaim", le(id), 0, CANNOT_RECLAIM);
}

// --- input and authorization ---

#[test]
fn post_refuses_zero_reward_empty_title_past_deadline_and_self_arbiter() {
    let mut board = Board::new();
    let deadline = board.deadline();
    board.expect_abort(
        "alice",
        "post",
        post_input(b"Free work", b"No pay", deadline, &ZERO),
        0,
        NO_VALUE,
    );
    board.expect_abort(
        "alice",
        "post",
        post_input(b"", b"No title", deadline, &ZERO),
        FANG,
        EMPTY_TITLE,
    );
    board.expect_abort(
        "alice",
        "post",
        post_input(b"Past", b"Already expired", board.host.height + 1, &ZERO),
        FANG,
        BAD_DEADLINE,
    );
    board.expect_abort(
        "alice",
        "post",
        post_input(b"Self judge", b"Invalid", deadline, &addr("alice")),
        FANG,
        BAD_ARBITER,
    );
    assert_eq!(board.job_count(), 0);
    assert_eq!(board.host.balances[&addr(BOARD)], 0);
}

#[test]
fn text_bounds_and_utf8_are_checked() {
    let mut board = Board::new();
    let deadline = board.deadline();
    let long_title = vec![b'a'; 121];
    let long_spec = vec![b'b'; 1025];
    board.expect_abort(
        "alice",
        "post",
        post_input(&long_title, b"ok", deadline, &ZERO),
        FANG,
        TITLE_TOO_LONG,
    );
    board.expect_abort(
        "alice",
        "post",
        post_input(b"ok", &long_spec, deadline, &ZERO),
        FANG,
        SPEC_TOO_LONG,
    );
    board.expect_abort(
        "alice",
        "post",
        post_input(&[0xff, 0xfe], b"ok", deadline, &ZERO),
        FANG,
        BAD_UTF8,
    );

    let id = board.post("alice", b"Bounds", b"", FANG, ZERO);
    board.claim("bob", id);
    board.expect_abort("bob", "submit", job_text(id, b""), 0, EMPTY_RESULT);
    board.expect_abort(
        "bob",
        "submit",
        job_text(id, &vec![b'c'; 1025]),
        0,
        RESULT_TOO_LONG,
    );
    board.expect_abort("bob", "submit", job_text(id, &[0xff]), 0, BAD_UTF8);
    board.submit("bob", id, b"ok");
    board.expect_abort("alice", "reject", job_text(id, b""), 0, EMPTY_REASON);
    board.expect_abort(
        "alice",
        "reject",
        job_text(id, &vec![b'd'; 513]),
        0,
        REASON_TOO_LONG,
    );
}

#[test]
fn missing_jobs_and_short_inputs_abort() {
    let mut board = Board::new();
    board.expect_abort("bob", "claim", le(1), 0, NO_JOB);
    board.expect_abort("bob", "claim", le(0), 0, NO_JOB);
    board.expect_abort("alice", "approve", le(1), 0, NO_JOB);
    let r = board.tx("alice", "claim", vec![0; 7], 0);
    assert_eq!(abort_code(&r), Some(BAD_INPUT));
    let r = board.tx("alice", "resolve", le(1), 0);
    assert_eq!(abort_code(&r), Some(BAD_INPUT));
    let id = board.post("alice", b"Job", b"", FANG, addr("arbiter"));
    board.claim("bob", id);
    board.submit("bob", id, b"done");
    assert!(board.tx("alice", "reject", job_text(id, b"no"), 0).ok());
    let r = board.tx("arbiter", "resolve", [le(id), vec![2]].concat(), 0);
    assert_eq!(abort_code(&r), Some(BAD_INPUT));
}

#[test]
fn value_on_a_nonpayable_method_is_refused() {
    let mut board = Board::new();
    let id = board.post("alice", b"Pay", b"", FANG, ZERO);
    // Under the interface the host refuses first.
    let r = board.tx("bob", "claim", le(id), 1);
    assert_eq!(trap(&r), Some(TrapKind::NotPayable));

    let mut raw = Board::raw();
    let id = raw.post("alice", b"Pay", b"", FANG, ZERO);
    raw.expect_abort("bob", "claim", le(id), 1, NOT_PAYABLE);
    raw.expect_abort("stranger", "job_count", vec![], 1, NOT_PAYABLE);
}

#[test]
fn views_cannot_be_called_as_transactions_under_the_interface() {
    let mut board = Board::new();
    let r = board.run("alice", "job_count", vec![], 0, MethodKind::Call, STORAGE);
    assert_eq!(trap(&r), Some(TrapKind::NotCallable));
    let r = board.run("alice", "get_job", le(1), 0, MethodKind::Call, STORAGE);
    assert_eq!(trap(&r), Some(TrapKind::NotCallable));
}

// --- several jobs, conservation ---

#[test]
fn several_jobs_keep_escrow_equal_to_unsettled_rewards() {
    let mut board = Board::new();
    let a = board.post("alice", b"One", b"", 5 * FANG, addr("arbiter"));
    let b = board.post("alice", b"Two", b"", 3 * FANG, ZERO);
    let c = board.post("stranger", b"Three", b"", 4 * FANG, addr("arbiter"));
    assert_eq!(board.job_count(), 3);
    assert_eq!(board.host.balances[&addr(BOARD)], 12 * FANG);

    board.claim("bob", a);
    board.submit("bob", a, b"one");
    assert!(board.tx("alice", "approve", le(a), 0).ok());
    assert_eq!(board.host.balances[&addr(BOARD)], 7 * FANG);

    board.claim("bob", b);
    board.submit("bob", b, b"two");
    assert!(board.tx("alice", "reject", job_text(b, b"no"), 0).ok());
    assert_eq!(board.host.balances[&addr(BOARD)], 4 * FANG);

    board.claim("bob", c);
    board.submit("bob", c, b"three");
    assert!(board.tx("stranger", "reject", job_text(c, b"no"), 0).ok());
    assert!(
        board
            .tx("arbiter", "resolve", resolve_input(c, false), 0)
            .ok()
    );
    assert_eq!(board.host.balances[&addr(BOARD)], 0);
    assert_eq!(board.worker_stats("bob"), (1, 5 * FANG));
    assert_eq!(board.get_job(a).status, STATUS_PAID);
    assert_eq!(board.get_job(b).status, STATUS_REFUNDED);
    assert_eq!(board.get_job(c).status, STATUS_REFUNDED);
}

#[test]
fn a_failed_payout_path_does_not_move_escrow() {
    let mut board = Board::new();
    let id = board.post("alice", b"Hold", b"", 5 * FANG, ZERO);
    let held = board.host.balances[&addr(BOARD)];
    board.expect_abort("stranger", "reclaim", le(id), 0, NOT_POSTER);
    assert_eq!(board.host.balances[&addr(BOARD)], held);
    board.claim("bob", id);
    board.expect_abort("alice", "approve", le(id), 0, BAD_STATUS);
    assert_eq!(board.host.balances[&addr(BOARD)], held);
}
