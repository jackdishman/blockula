//! # guestbook: a paid, append-only guestbook
//!
//! Anyone signs the book by sending at least 0.1 FANG with a memo of up to 200 bytes. The whole
//! value goes straight to the beneficiary named when the program was created, in the same call,
//! so the program's own balance stays 0. Entries are numbered from 0 in the order they arrive and
//! are never changed or removed: no method overwrites or removes an entry.
//!
//! The account that created the program (the **importer**) may also `import` entries signed
//! somewhere else (an older guestbook), each flagged as imported and carrying the transaction it
//! came from, until it calls `seal`. Sealing is forever: no method clears it, so after it every
//! entry is either an import made before the seal or a native `sign`.
//!
//! Meant to be created **immutable** (no upgrade authority) and **without** `accepts_transfers`:
//! FANG reaches it only as a `sign`'s value, which it forwards.
//!
//! ## Storage
//!
//! | Key | Value | Written by |
//! |---|---|---|
//! | `b"b"` | the beneficiary, 32 bytes | `init`, once |
//! | `b"i"` | the importer, 32 bytes | `init`, once |
//! | `b"c"` | the entry count, `u64` LE (8) | `init` (0), then every `sign` and `import` |
//! | `b"x"` | sealed: one byte, 0 or 1 | `init` (0), then `seal` (1) |
//! | `b"s" ‖ index (u64, BIG-endian)` | an entry, below | `sign`, `import`: once each, never again |
//!
//! Entry keys are big-endian so the node's ordered prefix scan of `b"s"` walks the book in order.
//! An entry's value:
//!
//! ```text
//! signer 32 ‖ height 8 LE ‖ amount 8 LE ‖ flags 1 ‖ [origin_tx 32, only if imported] ‖ memo_len 1 ‖ memo
//! ```
//!
//! `flags` bit 0 is "imported"; every other bit is 0. A native entry is 50 + memo bytes, an
//! imported one 82 + memo. For a native entry `height` is the block that ran the `sign` and
//! `amount` the value it sent (all of it forwarded); for an imported one both are the importer's
//! word, as are its signer, memo and `origin_tx`.
//!
//! ## Deposits
//!
//! An entry's accounted size is key 9 + value + 96, rounded up to 64 (docs/PROGRAMS.md 6.2), and
//! its deposit is that many bytes at the chain's storage price (100,000 drops a byte by default),
//! bonded from the transaction's signer: whoever signs the book, or the importer. Nothing removes
//! an entry, so the deposit is never refunded. It comes on top of the call's value: a `sign`
//! needs a `storage_limit` of at least its entry's deposit.
//!
//! | Capacity | Deposit at 100,000 drops/byte | Native memo | Imported memo |
//! |---|---|---|---|
//! | 192 | 0.0192 FANG | 0–37 bytes | 0–5 |
//! | 256 | 0.0256 FANG | 38–101 | 6–69 |
//! | 320 | 0.0320 FANG | 102–165 | 70–133 |
//! | 384 | 0.0384 FANG | 166–200 | 134–197 |
//! | 448 | 0.0448 FANG | | 198–200 |
//!
//! The four singletons are bonded by the creator in `init`: 192 bytes each for the two addresses
//! and 128 each for the count and the seal, 640 bytes (0.064 FANG). The count and the seal are
//! overwritten in place at the same size, which bonds nothing, so a signer pays for its own entry
//! and nothing else.
//!
//! ## Methods
//!
//! Inputs are Borsh for the interface's types: an address or `hash32` is its 32 bytes, a `u64`
//! (or `fang`, drops) 8 bytes LE, a `text` a `u32` LE byte count then the bytes.
//!
//! | Method | Input | Who | Does | Returns | Event | Aborts |
//! |---|---|---|---|---|---|---|
//! | `init` (initializer) | beneficiary 32 | the creator, once, as the program is created | stores the beneficiary, importer = caller, count 0, sealed 0 | | | 11 already initialized, 12 the beneficiary is this program |
//! | `sign` (payable) | memo: text(200) | anyone, with at least 0.1 FANG | appends entry `count` (signer = caller, height = this block, amount = the value), then sends the whole value to the beneficiary | its index, `u64` | `signed`: index 8 ‖ signer 32 ‖ amount 8 (48) | 13 value below 0.1 FANG, 14 memo over 200 bytes, 15 memo not UTF-8, 4 transfer |
//! | `import` | signer 32 ‖ height 8 ‖ amount 8 ‖ memo: text(200) ‖ origin_tx 32 | the importer, until sealed | appends entry `count`, flagged imported | its index, `u64` | `imported`: index 8 ‖ signer 32 ‖ height 8 ‖ amount 8 ‖ origin_tx 32 (88) | 16 not the importer, 17 sealed, 14, 15 |
//! | `seal` | | the importer, once | sets sealed, forever | | `sealed`: count 8 | 16 not the importer, 17 sealed already |
//! | `count` (view) | | | | `u64` | | |
//! | `at` (view) | index 8 | | | `bytes`: a record | | 18 no such entry |
//! | `page` (view) | before 8 ‖ limit 8 | | | `bytes`: a page | | |
//! | `sealed` (view) | | | | `bool` (1 byte) | | |
//! | `beneficiary`, `importer` (views) | | | | an address, 32 bytes | | |
//!
//! Every method also aborts 1 `BAD_INPUT` on an input that isn't its layout (a `text` whose count
//! isn't exactly the bytes that follow it included), 2 `NOT_PAYABLE` on value if it isn't `sign`,
//! and 10 if the program was created without running `init` (then it stays that way: only a
//! create runs an initializer). An input longer than the method's longest valid one is taken for
//! an over-long memo (14).
//!
//! `seal` aborts when the book is sealed already rather than succeeding again, so the `sealed`
//! event is emitted exactly once. `import` checks who calls before it checks the seal: anyone but
//! the importer gets 16, sealed or not.
//!
//! ## What the views return
//!
//! The interface format has no struct or tuple type, so `at` and `page` return `bytes` (a `u32`
//! LE byte count, then the bytes) holding these layouts, each of which is Borsh for the fields
//! named, so a Borsh decoder reads them directly.
//!
//! A **record** (at most 286 bytes):
//!
//! ```text
//! signer 32 ‖ height 8 LE ‖ amount 8 LE ‖ imported 1 (0 | 1)
//!   ‖ origin_tx: 0x00, or 0x01 ‖ 32 bytes (present exactly when imported)
//!   ‖ memo: u32 LE count ‖ bytes
//! ```
//!
//! That is `address, u64, fang, bool, option<hash32>, text(200)`.
//!
//! A **page**: `u32 LE n`, then `n` × (`index 8 LE` ‖ record), newest first: the entries with
//! index below `before`, from the highest down. It holds at most `limit` entries, at most 25, and
//! only as many as fit the 4,096 bytes a call may return, so a page of long memos can be shorter
//! than `limit` (thirteen records always fit). An empty page (`n` = 0) means there is nothing
//! below `before`, or `limit` was 0. To read the whole book: `page(u64::MAX, 25)`, then
//! `page(lowest index returned, 25)` until that index is 0 or the page is empty.
//!
//! ## Trust
//!
//! - **The beneficiary must exist.** `sign` pays it with a plain transfer (no opening flag), so
//!   while the beneficiary account doesn't exist every `sign` aborts 4 and nothing is charged but
//!   the fee. Whoever creates the program checks the address first; it can never be changed.
//! - **Effects before the transfer.** The entry and the count are written, then the value is
//!   sent; a failed transfer aborts, which rolls all of it back.
//! - **Memos are strangers' text.** A memo is valid UTF-8 and nothing more: it may hold control
//!   characters, bidirectional overrides or instructions. Clients show it as untrusted text.

#![no_std]

use core::mem::MaybeUninit;

use abi::{Address, abort, block_height, caller, code, emit, get, input, input_into, nonpayable, pay, put, ret, self_address, sys, u64_at, value};

/// Abort codes (1–4 are the ABI's: `abi::code`).
const NOT_INIT: u32 = 10;
const ALREADY_INIT: u32 = 11;
const BAD_BENEFICIARY: u32 = 12;
const VALUE_TOO_LOW: u32 = 13;
const MEMO_TOO_LONG: u32 = 14;
const MEMO_NOT_UTF8: u32 = 15;
const NOT_IMPORTER: u32 = 16;
const SEALED: u32 = 17;
const NO_ENTRY: u32 = 18;

/// The least a `sign` sends: 0.1 FANG, in drops.
const MIN_VALUE: u64 = 100_000_000;
/// The longest memo, in bytes.
const MEMO_MAX: usize = 200;
/// The most entries a page holds.
const PAGE_MAX: u64 = 25;
/// The most bytes a call may return (`blockula_vm::config::MAX_RETURN`).
const MAX_RETURN: usize = 4096;

const K_BENEFICIARY: &[u8] = b"b";
const K_IMPORTER: &[u8] = b"i";
const K_COUNT: &[u8] = b"c";
const K_SEALED: &[u8] = b"x";

/// A stored entry up to its flags: signer 32 ‖ height 8 ‖ amount 8.
const HEAD: usize = 48;
/// The longest stored entry: head, flags, origin_tx, memo_len, memo.
const ENTRY_MAX: usize = HEAD + 1 + 32 + 1 + MEMO_MAX;
/// The longest record a view returns: head, imported, option tag, origin_tx, memo count, memo.
const RECORD_MAX: usize = HEAD + 1 + 1 + 32 + 4 + MEMO_MAX;

const IMPORTED: u8 = 1;

fn entry_key(index: u64) -> [u8; 9] {
    let mut k = [b's'; 9];
    k[1..].copy_from_slice(&index.to_be_bytes());
    k
}

/// A singleton `init` wrote, or abort 10: the program was created without its initializer.
fn stored<const N: usize>(key: &[u8]) -> [u8; N] {
    match get::<N>(key) {
        Some(v) => v,
        None => abort(NOT_INIT, b"not initialized"),
    }
}

fn count() -> u64 {
    u64::from_le_bytes(stored::<8>(K_COUNT))
}

/// Whether the book is sealed. Only the byte 0 `init` wrote means "open".
fn is_sealed() -> bool {
    stored::<1>(K_SEALED) != [0]
}

/// Aborts unless the caller is the importer.
fn only_importer() {
    if caller() != stored::<32>(K_IMPORTER) {
        abort(NOT_IMPORTER, b"not the importer");
    }
}

/// Copies `bytes` to `out[*at..]` and advances `*at`.
fn push(out: &mut [u8], at: &mut usize, bytes: &[u8]) {
    out[*at..*at + bytes.len()].copy_from_slice(bytes);
    *at += bytes.len();
}

/// Reads an input of `fixed` bytes plus one Borsh `text` (a `u32` LE count, then the bytes) whose
/// count sits at `memo_at`, into `buf` (`fixed + 4 + MEMO_MAX` bytes). Returns the input and the
/// memo's length, having checked the count is exactly the bytes the input has for it, at most
/// `MEMO_MAX`, and that the memo is UTF-8.
fn input_with_memo(buf: &mut [MaybeUninit<u8>], fixed: usize, memo_at: usize) -> (&[u8], usize) {
    let n = sys::input_len_v1() as usize;
    if n < fixed + 4 {
        abort(code::BAD_INPUT, b"input length");
    }
    if n > fixed + 4 + MEMO_MAX {
        abort(MEMO_TOO_LONG, b"memo over 200 bytes");
    }
    let inp = input_into(buf);
    let mut declared = [0u8; 4];
    declared.copy_from_slice(&inp[memo_at..memo_at + 4]);
    let len = n - fixed - 4;
    if u32::from_le_bytes(declared) as usize != len {
        abort(code::BAD_INPUT, b"memo length");
    }
    if core::str::from_utf8(&inp[memo_at + 4..memo_at + 4 + len]).is_err() {
        abort(MEMO_NOT_UTF8, b"memo is not UTF-8");
    }
    (inp, len)
}

/// Appends an entry at index `count`, bumps the count and returns the index. `head` is
/// signer ‖ height ‖ amount; `memo` is at most `MEMO_MAX` bytes of UTF-8.
fn append(head: &[u8; HEAD], origin_tx: Option<&[u8]>, memo: &[u8]) -> u64 {
    let index = count();
    let mut entry = [0u8; ENTRY_MAX];
    let mut at = 0;
    push(&mut entry, &mut at, head);
    match origin_tx {
        Some(origin_tx) => {
            push(&mut entry, &mut at, &[IMPORTED]);
            push(&mut entry, &mut at, origin_tx);
        }
        None => push(&mut entry, &mut at, &[0]),
    }
    push(&mut entry, &mut at, &[memo.len() as u8]);
    push(&mut entry, &mut at, memo);
    put(&entry_key(index), &entry[..at]);
    put(K_COUNT, &(index + 1).to_le_bytes());
    index
}

/// Entry `index` (below the count) as a view's record, written to `out`; the record's length.
fn record(index: u64, out: &mut [u8; RECORD_MAX]) -> usize {
    let key = entry_key(index);
    let mut entry = [0u8; ENTRY_MAX];
    let n = unsafe { sys::storage_read_v1(key.as_ptr(), key.len(), entry.as_mut_ptr(), ENTRY_MAX) };
    // Every index below the count was written by `append`, in this shape: anything else never
    // happens unless the host is wrong.
    if n < (HEAD + 2) as i32 || n > ENTRY_MAX as i32 {
        abort(code::BAD_STORED, b"stored entry");
    }
    let entry = &entry[..n as usize];
    let flags = entry[HEAD];
    let memo_at = match flags {
        0 => HEAD + 1,
        IMPORTED => HEAD + 1 + 32,
        _ => abort(code::BAD_STORED, b"stored entry"),
    };
    if entry.len() < memo_at + 1 || entry.len() != memo_at + 1 + entry[memo_at] as usize {
        abort(code::BAD_STORED, b"stored entry");
    }
    let memo = &entry[memo_at + 1..];

    let mut at = 0;
    push(out, &mut at, &entry[..HEAD]);
    push(out, &mut at, &[flags]);
    if flags == IMPORTED {
        push(out, &mut at, &[1]);
        push(out, &mut at, &entry[HEAD + 1..HEAD + 1 + 32]);
    } else {
        push(out, &mut at, &[0]);
    }
    push(out, &mut at, &(memo.len() as u32).to_le_bytes());
    push(out, &mut at, memo);
    at
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_init() {
    nonpayable();
    let beneficiary: Address = input::<32>();
    if get::<32>(K_BENEFICIARY).is_some() {
        abort(ALREADY_INIT, b"already initialized");
    }
    // Paying itself would keep every signing fee here for good: nothing sends from this program
    // but `sign`'s forward.
    if beneficiary == self_address() {
        abort(BAD_BENEFICIARY, b"the beneficiary is this program");
    }
    put(K_BENEFICIARY, &beneficiary);
    put(K_IMPORTER, &caller());
    put(K_COUNT, &0u64.to_le_bytes());
    put(K_SEALED, &[0]);
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_sign() {
    let beneficiary: Address = stored::<32>(K_BENEFICIARY);
    let amount = value();
    if amount < MIN_VALUE {
        abort(VALUE_TOO_LOW, b"value below 0.1 FANG");
    }
    let mut buf = [MaybeUninit::<u8>::uninit(); 4 + MEMO_MAX];
    let (inp, len) = input_with_memo(&mut buf, 0, 0);
    let signer = caller();

    let mut head = [0u8; HEAD];
    head[..32].copy_from_slice(&signer);
    head[32..40].copy_from_slice(&block_height().to_le_bytes());
    head[40..].copy_from_slice(&amount.to_le_bytes());
    let index = append(&head, None, &inp[4..4 + len]);

    // The whole value, to an account that exists: no opening flag.
    pay(&beneficiary, amount, 0);

    let mut ev = [0u8; 48];
    ev[..8].copy_from_slice(&index.to_le_bytes());
    ev[8..40].copy_from_slice(&signer);
    ev[40..].copy_from_slice(&amount.to_le_bytes());
    emit(b"signed", &ev);
    ret(&index.to_le_bytes());
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_import() {
    nonpayable();
    only_importer();
    if is_sealed() {
        abort(SEALED, b"sealed");
    }
    // signer 32 ‖ height 8 ‖ amount 8 ‖ memo (4 + len) ‖ origin_tx 32.
    let mut buf = [MaybeUninit::<u8>::uninit(); HEAD + 32 + 4 + MEMO_MAX];
    let (inp, len) = input_with_memo(&mut buf, HEAD + 32, HEAD);
    let mut head = [0u8; HEAD];
    head.copy_from_slice(&inp[..HEAD]);
    let memo = &inp[HEAD + 4..HEAD + 4 + len];
    let origin_tx = &inp[HEAD + 4 + len..];
    let index = append(&head, Some(origin_tx), memo);

    let mut ev = [0u8; 88];
    ev[..8].copy_from_slice(&index.to_le_bytes());
    ev[8..56].copy_from_slice(&head);
    ev[56..].copy_from_slice(origin_tx);
    emit(b"imported", &ev);
    ret(&index.to_le_bytes());
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_seal() {
    nonpayable();
    input::<0>();
    only_importer();
    if is_sealed() {
        abort(SEALED, b"sealed");
    }
    put(K_SEALED, &[1]);
    emit(b"sealed", &count().to_le_bytes());
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_count() {
    nonpayable();
    input::<0>();
    ret(&count().to_le_bytes());
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_sealed() {
    nonpayable();
    input::<0>();
    ret(&[is_sealed() as u8]);
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_beneficiary() {
    nonpayable();
    input::<0>();
    ret(&stored::<32>(K_BENEFICIARY));
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_importer() {
    nonpayable();
    input::<0>();
    ret(&stored::<32>(K_IMPORTER));
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_at() {
    nonpayable();
    let index = u64::from_le_bytes(input::<8>());
    if index >= count() {
        abort(NO_ENTRY, b"no such entry");
    }
    let mut rec = [0u8; RECORD_MAX];
    let len = record(index, &mut rec);
    let mut out = [0u8; 4 + RECORD_MAX];
    let mut at = 0;
    push(&mut out, &mut at, &(len as u32).to_le_bytes());
    push(&mut out, &mut at, &rec[..len]);
    ret(&out[..at]);
}

#[unsafe(no_mangle)]
pub extern "C" fn bk_page() {
    nonpayable();
    let inp = input::<16>();
    let (before, limit) = (u64_at(&inp, 0), u64_at(&inp, 8));
    let limit = if limit < PAGE_MAX { limit } else { PAGE_MAX };
    let total = count();
    let mut index = if before < total { before } else { total };

    // bytes count 4 ‖ n 4 ‖ n × (index 8 ‖ record).
    let mut out = [0u8; MAX_RETURN];
    let mut at = 8;
    let mut n: u32 = 0;
    let mut rec = [0u8; RECORD_MAX];
    while index > 0 && u64::from(n) < limit {
        index -= 1;
        let len = record(index, &mut rec);
        if at + 8 + len > MAX_RETURN {
            break;
        }
        push(&mut out, &mut at, &index.to_le_bytes());
        push(&mut out, &mut at, &rec[..len]);
        n += 1;
    }
    out[..4].copy_from_slice(&((at - 4) as u32).to_le_bytes());
    out[4..8].copy_from_slice(&n.to_le_bytes());
    ret(&out[..at]);
}
