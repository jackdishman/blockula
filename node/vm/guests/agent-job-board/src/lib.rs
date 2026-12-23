//! # Agent job board: FANG held until a job is paid or refunded
//!
//! A poster opens a job with attached FANG. A worker claims it, submits a result, and the poster
//! either pays the worker or rejects the work. An optional arbiter settles a rejection. The
//! poster can take the reward back while the job is still open, after a claimed job's deadline,
//! or after a dispute sits unresolved for [`DISPUTE_TIMEOUT_BLOCKS`].
//!
//! Jobs are numbered from 1. Records stay after settlement so `get_job` can still read them.
//!
//! **Checks-effects-interactions.** Every payout writes the job's status (and, when the worker
//! is paid, the worker's stats) before `abi::pay`. A failed transfer aborts and rolls the whole
//! frame back.
//!
//! **No stuck funds.**
//! - `Open`: the poster can `reclaim` at any time, or a worker can `claim`.
//! - `Claimed`: the worker can `submit` on or before `deadline_height`, or the poster can
//!   `reclaim` after `deadline_height`.
//! - `Submitted`: the poster can `approve` (`Paid`) or `reject`. With an arbiter, `reject`
//!   becomes `Disputed`. With no arbiter (the all-zero address), `reject` refunds the poster
//!   (`Refunded`).
//! - `Disputed`: the arbiter can `resolve` (`Paid` or `Refunded`). If the arbiter does not act
//!   within [`DISPUTE_TIMEOUT_BLOCKS`] (1,800 blocks), the poster can `reclaim` (`Refunded`).
//!
//! **Payouts.** `pay` uses no opening flag, so the recipient must already have an account. A
//! worker who claimed, a poster who posted, and an arbiter who resolved all do.
//!
//! **Storage.**
//! - `b"n"` → `u64` LE: how many jobs have been posted (ids `1..=n`).
//! - `b"j" ‖ job_id (8 bytes BE)` → a job record:
//!   `poster(32) ‖ worker(32) ‖ arbiter(32) ‖ reward(8 LE) ‖ created_at(8 LE) ‖
//!    deadline_height(8 LE) ‖ disputed_at(8 LE) ‖ status(1) ‖
//!    title_len(2 LE) ‖ title ‖ spec_len(2 LE) ‖ spec ‖
//!    result_len(2 LE) ‖ result ‖ reason_len(2 LE) ‖ reason`
//! - `b"w" ‖ account(32)` → `completed_count(8 LE) ‖ earned_drops(8 LE)` (16 bytes).
//!
//! Job keys are big-endian so a prefix scan of `b"j"` walks the board in id order.
//!
//! Inputs are Borsh for the interface's types: an address is its 32 bytes, a `u64` 8 bytes LE,
//! a `bool` one byte (0 or 1), a `text` a `u32` LE byte count then the UTF-8 bytes. The reward
//! of `post` is the call's value, in drops.
//!
//! | Method | Input | Who | Pays | Returns | Event | Aborts |
//! |---|---|---|---|---|---|---|
//! | `post` (payable) | title text(120) ‖ spec text(1024) ‖ deadline_height 8 ‖ arbiter 32 | anyone: the poster | holds the call's value | job id, `u64` | `post`: id 8 ‖ poster 32 ‖ arbiter 32 ‖ reward 8 ‖ deadline 8 (88) | 20 no value, 21 empty title, 22 title too long, 23 spec too long, 24 bad UTF-8, 25 deadline not in the future, 26 poster is the arbiter, 40 overflow |
//! | `claim` | job_id 8 | anyone but the poster and the arbiter | nothing | | `claim`: id 8 ‖ worker 32 (40) | 27 no job, 28 not open, 29 deadline passed, 30 poster claims own job, 31 arbiter claims |
//! | `submit` | job_id 8 ‖ result text(1024) | the worker | nothing | | `submit`: id 8 ‖ worker 32 (40) | 27, 28 not claimed, 29 deadline passed, 32 not the worker, 35 empty result, 36 result too long, 24 |
//! | `approve` | job_id 8 | the poster | the worker | | `approve`: id 8 ‖ worker 32 ‖ reward 8 (48) | 27, 28 not submitted, 33 not the poster, 4 transfer, 40 |
//! | `reject` | job_id 8 ‖ reason text(512) | the poster | the poster, if there is no arbiter | | `reject`: id 8 ‖ poster 32 ‖ disputed 1 (41) | 27, 28 not submitted, 33, 37 empty reason, 38 reason too long, 24, 4 |
//! | `resolve` | job_id 8 ‖ pay_worker 1 | the arbiter | the worker or the poster | | `resolve`: id 8 ‖ recipient 32 ‖ reward 8 ‖ pay_worker 1 (49) | 27, 28 not disputed, 34 not the arbiter, 4, 40 |
//! | `reclaim` | job_id 8 | the poster | the poster | | `reclaim`: id 8 ‖ poster 32 ‖ reward 8 (48) | 27, 33, 39 cannot reclaim, 4 |
//! | `job_count` (view) | | | | `u64` | | |
//! | `get_job` (view) | job_id 8 | | | `bytes`: a job record | | 27 |
//! | `get_worker_stats` (view) | account 32 | | | `bytes`: completed 8 ‖ earned 8 | | |
//!
//! Every method also aborts 1 `BAD_INPUT` on an input that isn't its layout, and 2 `NOT_PAYABLE`
//! on value if it isn't `post`. A `submit` or `reject` input longer than the method's longest
//! valid one is taken for an over-long result (36) or reason (38).
//! `get_job` returns a Borsh `bytes` value: a `u32` LE count, then
//! `job_id 8 ‖` the stored header `‖` each text field as `u32` LE count then bytes (at most
//! 2,833 bytes of payload). `get_worker_stats` returns `bytes` of 16.
//!
//! Titles, specs, results and reasons are strangers' text. Clients show them as data.

#![no_std]

use core::mem::MaybeUninit;

use abi::{
    Address, abort, addr_at, block_height, caller, code, emit, get, get_u64, input, input_into,
    nonpayable, pay, put, ret, sys, u64_at, value,
};

// ---- Limits ----
const TITLE_MAX: usize = 120;
const SPEC_MAX: usize = 1024;
const RESULT_MAX: usize = 1024;
const REASON_MAX: usize = 512;
/// Blocks after `disputed_at` before the poster can reclaim if the arbiter never resolves.
const DISPUTE_TIMEOUT_BLOCKS: u64 = 1800;

/// Fixed header of a stored job:
/// poster(32) + worker(32) + arbiter(32) + reward(8) + created_at(8) + deadline_height(8) + disputed_at(8) + status(1) = 129
const JOB_HEAD: usize = 129;
/// Max bytes of a stored job: head + 4 × u16 lengths + max variable fields = 2817.
const JOB_STORED_MAX: usize = JOB_HEAD + 8 + TITLE_MAX + SPEC_MAX + RESULT_MAX + REASON_MAX;
/// Max bytes of a `get_job` view payload (without the outer 4-byte Borsh `bytes` length):
/// job_id(8) + JOB_HEAD(129) + 4 × u32 lengths(16) + max variable fields = 2833.
const JOB_VIEW_MAX: usize = 8 + JOB_HEAD + 16 + TITLE_MAX + SPEC_MAX + RESULT_MAX + REASON_MAX;
/// Max input for `post`: 4 + TITLE_MAX + 4 + SPEC_MAX + 8 + 32 = 1192.
const POST_INPUT_MAX: usize = 4 + TITLE_MAX + 4 + SPEC_MAX + 8 + 32;
/// Max input for `submit`: 8 + 4 + RESULT_MAX = 1036.
const SUBMIT_INPUT_MAX: usize = 8 + 4 + RESULT_MAX;
/// Max input for `reject`: 8 + 4 + REASON_MAX = 524.
const REJECT_INPUT_MAX: usize = 8 + 4 + REASON_MAX;

const ZERO_ADDR: Address = [0u8; 32];

// ---- Job status ----
const STATUS_OPEN: u8 = 0;
const STATUS_CLAIMED: u8 = 1;
const STATUS_SUBMITTED: u8 = 2;
const STATUS_PAID: u8 = 3;
const STATUS_DISPUTED: u8 = 4;
const STATUS_REFUNDED: u8 = 5;

// ---- Storage keys ----
const K_COUNT: &[u8] = b"n";

// ---- Abort codes (1-4 are reserved by abi::code) ----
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
const OVERFLOW: u32 = 40;

fn job_key(id: u64) -> [u8; 9] {
    let mut k = [b'j'; 9];
    k[1..].copy_from_slice(&id.to_be_bytes());
    k
}

fn worker_key(acct: &Address) -> [u8; 33] {
    let mut k = [b'w'; 33];
    k[1..].copy_from_slice(acct);
    k
}

fn push(out: &mut [u8], at: &mut usize, bytes: &[u8]) {
    out[*at..*at + bytes.len()].copy_from_slice(bytes);
    *at += bytes.len();
}

fn u16_at(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}

fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

/// Reads a Borsh string (`u32` LE len + UTF-8 bytes) starting at `*at`.
fn read_borsh_str<'a>(
    inp: &'a [u8],
    at: &mut usize,
    max: usize,
    allow_empty: bool,
    empty_code: u32,
    too_long_code: u32,
) -> &'a [u8] {
    if inp.len().saturating_sub(*at) < 4 {
        abort(code::BAD_INPUT, b"truncated string len");
    }
    let len = u32_at(inp, *at) as usize;
    *at += 4;
    if !allow_empty && len == 0 {
        abort(empty_code, b"empty text");
    }
    if len > max {
        abort(too_long_code, b"text too long");
    }
    if inp.len().saturating_sub(*at) < len {
        abort(code::BAD_INPUT, b"truncated string bytes");
    }
    let s = &inp[*at..*at + len];
    if core::str::from_utf8(s).is_err() {
        abort(BAD_UTF8, b"invalid utf-8");
    }
    *at += len;
    s
}

/// Parsed view over a stored job buffer.
struct JobView<'a> {
    poster: Address,
    worker: Address,
    arbiter: Address,
    reward: u64,
    created_at: u64,
    deadline_height: u64,
    disputed_at: u64,
    status: u8,
    title: &'a [u8],
    spec: &'a [u8],
    result: &'a [u8],
    reason: &'a [u8],
}

/// Loads raw stored job bytes into `buf`, returning the byte length, or aborts `NO_JOB`.
fn load_job_raw(id: u64, buf: &mut [u8; JOB_STORED_MAX]) -> usize {
    if id == 0 {
        abort(NO_JOB, b"no such job");
    }
    let key = job_key(id);
    let n =
        unsafe { sys::storage_read_v1(key.as_ptr(), key.len(), buf.as_mut_ptr(), JOB_STORED_MAX) };
    if n < 0 {
        abort(NO_JOB, b"no such job");
    }
    let n = n as usize;
    if n < JOB_HEAD + 8 || n > JOB_STORED_MAX {
        abort(code::BAD_STORED, b"corrupt job record");
    }
    n
}

fn parse_job(raw: &[u8]) -> JobView<'_> {
    if raw.len() < JOB_HEAD + 8 {
        abort(code::BAD_STORED, b"corrupt job header");
    }
    let poster = addr_at(raw, 0);
    let worker = addr_at(raw, 32);
    let arbiter = addr_at(raw, 64);
    let reward = u64_at(raw, 96);
    let created_at = u64_at(raw, 104);
    let deadline_height = u64_at(raw, 112);
    let disputed_at = u64_at(raw, 120);
    let status = raw[128];

    let mut at = JOB_HEAD;
    let take = |at: &mut usize, max: usize| -> &[u8] {
        if raw.len().saturating_sub(*at) < 2 {
            abort(code::BAD_STORED, b"corrupt job field len");
        }
        let len = u16_at(raw, *at) as usize;
        *at += 2;
        if len > max || raw.len().saturating_sub(*at) < len {
            abort(code::BAD_STORED, b"corrupt job field");
        }
        let slice = &raw[*at..*at + len];
        *at += len;
        slice
    };

    let title = take(&mut at, TITLE_MAX);
    let spec = take(&mut at, SPEC_MAX);
    let result = take(&mut at, RESULT_MAX);
    let reason = take(&mut at, REASON_MAX);
    if at != raw.len() {
        abort(code::BAD_STORED, b"trailing job bytes");
    }

    JobView {
        poster,
        worker,
        arbiter,
        reward,
        created_at,
        deadline_height,
        disputed_at,
        status,
        title,
        spec,
        result,
        reason,
    }
}

fn save_job(id: u64, j: &JobView<'_>) {
    let mut out = [0u8; JOB_STORED_MAX];
    let mut at = 0;
    push(&mut out, &mut at, &j.poster);
    push(&mut out, &mut at, &j.worker);
    push(&mut out, &mut at, &j.arbiter);
    push(&mut out, &mut at, &j.reward.to_le_bytes());
    push(&mut out, &mut at, &j.created_at.to_le_bytes());
    push(&mut out, &mut at, &j.deadline_height.to_le_bytes());
    push(&mut out, &mut at, &j.disputed_at.to_le_bytes());
    push(&mut out, &mut at, &[j.status]);

    push(&mut out, &mut at, &(j.title.len() as u16).to_le_bytes());
    push(&mut out, &mut at, j.title);
    push(&mut out, &mut at, &(j.spec.len() as u16).to_le_bytes());
    push(&mut out, &mut at, j.spec);
    push(&mut out, &mut at, &(j.result.len() as u16).to_le_bytes());
    push(&mut out, &mut at, j.result);
    push(&mut out, &mut at, &(j.reason.len() as u16).to_le_bytes());
    push(&mut out, &mut at, j.reason);

    put(&job_key(id), &out[..at]);
}

fn credit_worker_stats(worker: &Address, reward: u64) {
    let key = worker_key(worker);
    let (completed, earned) = match get::<16>(&key) {
        Some(v) => (u64_at(&v, 0), u64_at(&v, 8)),
        None => (0, 0),
    };
    let Some(new_completed) = completed.checked_add(1) else {
        abort(OVERFLOW, b"completed overflow");
    };
    let Some(new_earned) = earned.checked_add(reward) else {
        abort(OVERFLOW, b"earned overflow");
    };
    let mut out = [0u8; 16];
    out[..8].copy_from_slice(&new_completed.to_le_bytes());
    out[8..].copy_from_slice(&new_earned.to_le_bytes());
    put(&key, &out);
}

// ---- Call methods ----

#[unsafe(no_mangle)]
pub extern "C" fn bk_post() {
    let reward = value();
    if reward == 0 {
        abort(NO_VALUE, b"reward must be > 0");
    }

    let n = sys::input_len_v1() as usize;
    if n < 4 + 4 + 8 + 32 || n > POST_INPUT_MAX {
        abort(code::BAD_INPUT, b"post input length");
    }
    let mut buf = [MaybeUninit::<u8>::uninit(); POST_INPUT_MAX];
    let inp = input_into(&mut buf);

    let mut at = 0;
    let title = read_borsh_str(inp, &mut at, TITLE_MAX, false, EMPTY_TITLE, TITLE_TOO_LONG);
    let spec = read_borsh_str(inp, &mut at, SPEC_MAX, true, 0, SPEC_TOO_LONG);
    if inp.len().saturating_sub(at) != 40 {
        abort(code::BAD_INPUT, b"post trailing/missing args");
    }
    let deadline_height = u64_at(inp, at);
    let arbiter = addr_at(inp, at + 8);

    let now = block_height();
    if deadline_height <= now {
        abort(BAD_DEADLINE, b"deadline must be in the future");
    }
    let poster = caller();
    if arbiter != ZERO_ADDR && arbiter == poster {
        abort(BAD_ARBITER, b"poster cannot be arbiter");
    }

    let prev_count = get_u64(K_COUNT);
    let Some(job_id) = prev_count.checked_add(1) else {
        abort(OVERFLOW, b"job id overflow");
    };

    let job = JobView {
        poster,
        worker: ZERO_ADDR,
        arbiter,
        reward,
        created_at: now,
        deadline_height,
        disputed_at: 0,
        status: STATUS_OPEN,
        title,
        spec,
        result: &[],
        reason: &[],
    };
    save_job(job_id, &job);
    put(K_COUNT, &job_id.to_le_bytes());

    let mut ev = [0u8; 88];
    let mut eat = 0;
    push(&mut ev, &mut eat, &job_id.to_le_bytes());
    push(&mut ev, &mut eat, &poster);
    push(&mut ev, &mut eat, &arbiter);
    push(&mut ev, &mut eat, &reward.to_le_bytes());
    push(&mut ev, &mut eat, &deadline_height.to_le_bytes());
    emit(b"post", &ev);

    ret(&job_id.to_le_bytes());
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_claim() {
    nonpayable();
    let job_id = u64::from_le_bytes(input::<8>());
    let mut raw = [0u8; JOB_STORED_MAX];
    let n = load_job_raw(job_id, &mut raw);
    let mut job = parse_job(&raw[..n]);

    if job.status != STATUS_OPEN {
        abort(BAD_STATUS, b"job is not open");
    }
    if block_height() >= job.deadline_height {
        abort(DEADLINE_PASSED, b"deadline passed");
    }
    let who = caller();
    if who == job.poster {
        abort(SELF_CLAIM, b"poster cannot claim own job");
    }
    if job.arbiter != ZERO_ADDR && who == job.arbiter {
        abort(ARBITER_CLAIM, b"arbiter cannot claim job");
    }

    job.worker = who;
    job.status = STATUS_CLAIMED;
    save_job(job_id, &job);

    let mut ev = [0u8; 40];
    ev[..8].copy_from_slice(&job_id.to_le_bytes());
    ev[8..].copy_from_slice(&who);
    emit(b"claim", &ev);
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_submit() {
    nonpayable();
    let n = sys::input_len_v1() as usize;
    if n > SUBMIT_INPUT_MAX {
        abort(RESULT_TOO_LONG, b"text too long");
    }
    if n < 12 {
        abort(code::BAD_INPUT, b"submit input length");
    }
    let mut ibuf = [MaybeUninit::<u8>::uninit(); SUBMIT_INPUT_MAX];
    let inp = input_into(&mut ibuf);
    let job_id = u64_at(inp, 0);
    let mut at = 8;
    let result = read_borsh_str(
        inp,
        &mut at,
        RESULT_MAX,
        false,
        EMPTY_RESULT,
        RESULT_TOO_LONG,
    );
    if at != inp.len() {
        abort(code::BAD_INPUT, b"submit trailing bytes");
    }

    let mut raw = [0u8; JOB_STORED_MAX];
    let rn = load_job_raw(job_id, &mut raw);
    let mut job = parse_job(&raw[..rn]);

    if job.status != STATUS_CLAIMED {
        abort(BAD_STATUS, b"job is not claimed");
    }
    let who = caller();
    if who != job.worker {
        abort(NOT_WORKER, b"not the worker");
    }
    if block_height() > job.deadline_height {
        abort(DEADLINE_PASSED, b"deadline passed");
    }

    job.result = result;
    job.status = STATUS_SUBMITTED;
    save_job(job_id, &job);

    let mut ev = [0u8; 40];
    ev[..8].copy_from_slice(&job_id.to_le_bytes());
    ev[8..].copy_from_slice(&who);
    emit(b"submit", &ev);
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_approve() {
    nonpayable();
    let job_id = u64::from_le_bytes(input::<8>());
    let mut raw = [0u8; JOB_STORED_MAX];
    let rn = load_job_raw(job_id, &mut raw);
    let mut job = parse_job(&raw[..rn]);

    if job.status != STATUS_SUBMITTED {
        abort(BAD_STATUS, b"job is not submitted");
    }
    if caller() != job.poster {
        abort(NOT_POSTER, b"not the poster");
    }

    // Checks-effects-interactions: update status and stats BEFORE paying worker.
    let worker = job.worker;
    let reward = job.reward;
    job.status = STATUS_PAID;
    save_job(job_id, &job);
    credit_worker_stats(&worker, reward);
    pay(&worker, reward, 0);

    let mut ev = [0u8; 48];
    ev[..8].copy_from_slice(&job_id.to_le_bytes());
    ev[8..40].copy_from_slice(&worker);
    ev[40..].copy_from_slice(&reward.to_le_bytes());
    emit(b"approve", &ev);
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_reject() {
    nonpayable();
    let n = sys::input_len_v1() as usize;
    if n > REJECT_INPUT_MAX {
        abort(REASON_TOO_LONG, b"text too long");
    }
    if n < 12 {
        abort(code::BAD_INPUT, b"reject input length");
    }
    let mut ibuf = [MaybeUninit::<u8>::uninit(); REJECT_INPUT_MAX];
    let inp = input_into(&mut ibuf);
    let job_id = u64_at(inp, 0);
    let mut at = 8;
    let reason = read_borsh_str(
        inp,
        &mut at,
        REASON_MAX,
        false,
        EMPTY_REASON,
        REASON_TOO_LONG,
    );
    if at != inp.len() {
        abort(code::BAD_INPUT, b"reject trailing bytes");
    }

    let mut raw = [0u8; JOB_STORED_MAX];
    let rn = load_job_raw(job_id, &mut raw);
    let mut job = parse_job(&raw[..rn]);

    if job.status != STATUS_SUBMITTED {
        abort(BAD_STATUS, b"job is not submitted");
    }
    let who = caller();
    if who != job.poster {
        abort(NOT_POSTER, b"not the poster");
    }

    job.reason = reason;
    let disputed_flag: u8;
    if job.arbiter != ZERO_ADDR {
        job.status = STATUS_DISPUTED;
        job.disputed_at = block_height();
        save_job(job_id, &job);
        disputed_flag = 1;
    } else {
        // No arbiter: poster has sole acceptance authority; refund immediately (CEI).
        let poster = job.poster;
        let reward = job.reward;
        job.status = STATUS_REFUNDED;
        save_job(job_id, &job);
        pay(&poster, reward, 0);
        disputed_flag = 0;
    }

    let mut ev = [0u8; 41];
    ev[..8].copy_from_slice(&job_id.to_le_bytes());
    ev[8..40].copy_from_slice(&who);
    ev[40] = disputed_flag;
    emit(b"reject", &ev);
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_resolve() {
    nonpayable();
    let inp = input::<9>();
    let job_id = u64_at(&inp, 0);
    let pay_worker = match inp[8] {
        0 => false,
        1 => true,
        _ => abort(code::BAD_INPUT, b"invalid bool"),
    };

    let mut raw = [0u8; JOB_STORED_MAX];
    let rn = load_job_raw(job_id, &mut raw);
    let mut job = parse_job(&raw[..rn]);

    if job.status != STATUS_DISPUTED {
        abort(BAD_STATUS, b"job is not disputed");
    }
    if job.arbiter == ZERO_ADDR || caller() != job.arbiter {
        abort(NOT_ARBITER, b"not the arbiter");
    }

    // Checks-effects-interactions: update state before transfer.
    let reward = job.reward;
    let recipient: Address;
    if pay_worker {
        recipient = job.worker;
        job.status = STATUS_PAID;
        save_job(job_id, &job);
        credit_worker_stats(&recipient, reward);
    } else {
        recipient = job.poster;
        job.status = STATUS_REFUNDED;
        save_job(job_id, &job);
    }
    pay(&recipient, reward, 0);

    let mut ev = [0u8; 49];
    ev[..8].copy_from_slice(&job_id.to_le_bytes());
    ev[8..40].copy_from_slice(&recipient);
    ev[40..48].copy_from_slice(&reward.to_le_bytes());
    ev[48] = pay_worker as u8;
    emit(b"resolve", &ev);
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_reclaim() {
    nonpayable();
    let job_id = u64::from_le_bytes(input::<8>());
    let mut raw = [0u8; JOB_STORED_MAX];
    let rn = load_job_raw(job_id, &mut raw);
    let mut job = parse_job(&raw[..rn]);

    let poster = job.poster;
    if caller() != poster {
        abort(NOT_POSTER, b"not the poster");
    }

    let now = block_height();
    let allowed = match job.status {
        STATUS_OPEN => true,
        STATUS_CLAIMED => now > job.deadline_height,
        STATUS_DISPUTED => now > job.disputed_at.saturating_add(DISPUTE_TIMEOUT_BLOCKS),
        _ => false,
    };
    if !allowed {
        abort(CANNOT_RECLAIM, b"job cannot be reclaimed");
    }

    // Checks-effects-interactions: mark Refunded before paying poster.
    let reward = job.reward;
    job.status = STATUS_REFUNDED;
    save_job(job_id, &job);
    pay(&poster, reward, 0);

    let mut ev = [0u8; 48];
    ev[..8].copy_from_slice(&job_id.to_le_bytes());
    ev[8..40].copy_from_slice(&poster);
    ev[40..].copy_from_slice(&reward.to_le_bytes());
    emit(b"reclaim", &ev);
}

// ---- View methods ----

#[unsafe(no_mangle)]
pub extern "C" fn bk_job_count() {
    nonpayable();
    input::<0>();
    ret(&get_u64(K_COUNT).to_le_bytes());
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_get_job() {
    nonpayable();
    let job_id = u64::from_le_bytes(input::<8>());
    let mut raw = [0u8; JOB_STORED_MAX];
    let rn = load_job_raw(job_id, &mut raw);
    let job = parse_job(&raw[..rn]);

    let mut out = [0u8; 4 + JOB_VIEW_MAX];
    let mut at = 4; // reserve 4 bytes for Borsh `bytes` length prefix
    push(&mut out, &mut at, &job_id.to_le_bytes());
    push(&mut out, &mut at, &job.poster);
    push(&mut out, &mut at, &job.worker);
    push(&mut out, &mut at, &job.arbiter);
    push(&mut out, &mut at, &job.reward.to_le_bytes());
    push(&mut out, &mut at, &job.created_at.to_le_bytes());
    push(&mut out, &mut at, &job.deadline_height.to_le_bytes());
    push(&mut out, &mut at, &job.disputed_at.to_le_bytes());
    push(&mut out, &mut at, &[job.status]);

    push(&mut out, &mut at, &(job.title.len() as u32).to_le_bytes());
    push(&mut out, &mut at, job.title);
    push(&mut out, &mut at, &(job.spec.len() as u32).to_le_bytes());
    push(&mut out, &mut at, job.spec);
    push(&mut out, &mut at, &(job.result.len() as u32).to_le_bytes());
    push(&mut out, &mut at, job.result);
    push(&mut out, &mut at, &(job.reason.len() as u32).to_le_bytes());
    push(&mut out, &mut at, job.reason);

    let payload_len = (at - 4) as u32;
    out[..4].copy_from_slice(&payload_len.to_le_bytes());
    ret(&out[..at]);
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_get_worker_stats() {
    nonpayable();
    let acct = input::<32>();
    let stats = get::<16>(&worker_key(&acct)).unwrap_or([0u8; 16]);
    let mut out = [0u8; 20];
    out[..4].copy_from_slice(&16u32.to_le_bytes());
    out[4..].copy_from_slice(&stats);
    ret(&out);
}
