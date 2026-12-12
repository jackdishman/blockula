//! The guestbook guest (`guests/guestbook`, committed as `tests/programs/guestbook.wasm`) held to
//! its crate's doc on the real host (`exec::execute` over `MemHost`), on every engine: the
//! initializer, signing (the fee floor, the memo's bounds and encoding, the forward to the
//! beneficiary), imports and the seal, the views and their paging, the stored layout and what
//! each entry bonds.
//!
//! Two deployments: [`Book::new`] declares each method's kind and payability from the committed
//! interface (`guestbook.iface`), as a chain does, so the host refuses a view called as a
//! transaction or value sent to a method that takes none; [`Book::raw`] leaves every method a
//! payable `Call` (`MemHost`'s default), so the guest's own guards are what refuse.
//!
//! After every transaction the harness checks that FANG is conserved and that the program's own
//! balance is 0: a `sign` forwards all of its value, and nothing else can send it any.

use std::path::Path;

use blockula_vm::config::MAX_RETURN;
use blockula_vm::engine::{Address, EngineKind, TrapKind};
use blockula_vm::exec::{Call, Event, FailCode, Receipt, TxLimits, execute};
use blockula_vm::host::MethodKind;
use blockula_vm::interface::decode;
use blockula_vm::meter::SCHEDULE_V0;
use blockula_vm::storage::capacity;
use blockula_vm::testing::{MemHost, addr};

const FANG: u64 = 1_000_000_000;
/// The least a `sign` sends: 0.1 FANG.
const MIN: u64 = FANG / 10;
/// A chain's default `program_storage_price`, drops per byte, so deposits are the documented ones.
const PRICE: u64 = 100_000;
const BOOK: &str = "guestbook";
const DEPLOYER: &str = "deployer";
const BENEFICIARY: &str = "beneficiary";
/// The bytes `init`'s four singletons account for.
const SINGLETONS: u64 = 2 * 192 + 2 * 128;
/// Enough for any entry (the largest bonds 448 bytes).
const STORAGE: u64 = FANG;

// The guest's abort codes (its crate's doc).
const BAD_INPUT: u32 = 1;
const NOT_PAYABLE: u32 = 2;
const TRANSFER: u32 = 4;
const NOT_INIT: u32 = 10;
const ALREADY_INIT: u32 = 11;
const BAD_BENEFICIARY: u32 = 12;
const VALUE_TOO_LOW: u32 = 13;
const MEMO_TOO_LONG: u32 = 14;
const MEMO_NOT_UTF8: u32 = 15;
const NOT_IMPORTER: u32 = 16;
const SEALED: u32 = 17;
const NO_ENTRY: u32 = 18;

fn file(name: &str) -> Vec<u8> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/programs").join(name);
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e} (run guests/build.sh)", path.display()))
}

fn le(n: u64) -> Vec<u8> {
    n.to_le_bytes().to_vec()
}

/// A Borsh `text`: a `u32` LE count, then the bytes.
fn text(memo: &[u8]) -> Vec<u8> {
    [&(memo.len() as u32).to_le_bytes()[..], memo].concat()
}

/// A memo of exactly `len` ASCII bytes, different for each `seed`.
fn memo(len: usize, seed: usize) -> Vec<u8> {
    (0..len).map(|i| b'a' + ((i + seed) % 26) as u8).collect()
}

fn import_input(signer: &Address, height: u64, amount: u64, memo: &[u8], origin_tx: &[u8; 32]) -> Vec<u8> {
    [&signer[..], &le(height), &le(amount), &text(memo), &origin_tx[..]].concat()
}

/// An entry as the book should hold it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Entry {
    signer: Address,
    height: u64,
    amount: u64,
    origin_tx: Option<[u8; 32]>,
    memo: Vec<u8>,
}

impl Entry {
    /// The stored value: signer ‖ height ‖ amount ‖ flags ‖ [origin_tx] ‖ memo_len ‖ memo.
    fn stored(&self) -> Vec<u8> {
        let mut v = [&self.signer[..], &le(self.height), &le(self.amount)].concat();
        match &self.origin_tx {
            Some(tx) => {
                v.push(1);
                v.extend_from_slice(tx);
            }
            None => v.push(0),
        }
        v.push(u8::try_from(self.memo.len()).unwrap());
        v.extend_from_slice(&self.memo);
        v
    }

    /// The bytes this entry accounts for: what its deposit bonds.
    fn capacity(&self) -> u32 {
        capacity(9, self.stored().len())
    }
}

fn key(index: u64) -> Vec<u8> {
    [&b"s"[..], &index.to_be_bytes()].concat()
}

/// Reads fields off the front of a view's return data, panicking if it runs short.
struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn take(&mut self, n: usize) -> &[u8] {
        let (head, rest) = self.0.split_at(n);
        self.0 = rest;
        head
    }
    fn u32(&mut self) -> u32 {
        u32::from_le_bytes(self.take(4).try_into().unwrap())
    }
    fn u64(&mut self) -> u64 {
        u64::from_le_bytes(self.take(8).try_into().unwrap())
    }
    /// A record: `address, u64, fang, bool, option<hash32>, text(200)`, as Borsh.
    fn record(&mut self) -> Entry {
        let signer: Address = self.take(32).try_into().unwrap();
        let (height, amount) = (self.u64(), self.u64());
        let imported = self.take(1)[0];
        let origin_tx = match self.take(1)[0] {
            0 => None,
            1 => Some(self.take(32).try_into().unwrap()),
            tag => panic!("option tag {tag}"),
        };
        assert_eq!(imported, u8::from(origin_tx.is_some()), "imported exactly when it has an origin_tx");
        let len = self.u32() as usize;
        assert!(len <= 200, "a memo of {len} bytes");
        let memo = self.take(len).to_vec();
        std::str::from_utf8(&memo).expect("a stored memo is UTF-8");
        Entry { signer, height, amount, origin_tx, memo }
    }
    /// The `bytes` wrapper: a `u32` count of everything that follows.
    fn bytes(data: &[u8]) -> Reader<'_> {
        let mut r = Reader(data);
        assert_eq!(r.u32() as usize, r.0.len(), "the bytes count covers the rest exactly");
        r
    }
}

fn on_program_thread<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    std::thread::scope(|s| std::thread::Builder::new().stack_size(64 << 20).spawn_scoped(s, f).unwrap().join().unwrap())
}

fn abort_code(r: &Receipt) -> Option<u32> {
    match &r.fail {
        Some(FailCode::Aborted { program, code, .. }) => {
            assert_eq!(*program, addr(BOOK));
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
    r.diff.balances.iter().find(|(a, _)| *a == addr(who)).map_or(0, |(_, d)| *d)
}

struct Book {
    host: MemHost,
    /// Whether methods carry the interface's kinds (else every one is a payable `Call`).
    declared: bool,
    /// What the book should hold, in order.
    entries: Vec<Entry>,
}

impl Book {
    /// The program created (not yet initialized), with the people funded.
    fn create(declared: bool) -> Book {
        let mut host = MemHost::new();
        host.storage_price = PRICE;
        host.height = 100;
        host.deploy(addr(BOOK), &file("guestbook.wasm"));
        if declared {
            let interface = decode(&file("guestbook.iface")).unwrap();
            for m in &interface.methods {
                host.set_method(addr(BOOK), &m.name, m.kind, m.payable);
            }
        }
        for who in [DEPLOYER, "alice", "bob", "mallory"] {
            host.fund(addr(who), 1_000 * FANG);
        }
        host.fund(addr(BENEFICIARY), 7);
        Book { host, declared, entries: Vec::new() }
    }

    /// Created and initialized by the deployer, under the interface.
    fn new() -> Book {
        let mut book = Book::create(true);
        let r = book.tx(DEPLOYER, "init", addr(BENEFICIARY).to_vec(), 0);
        assert!(r.ok(), "{:?}", r.fail);
        book
    }

    /// Created and initialized, every method a payable `Call`.
    fn raw() -> Book {
        let mut book = Book::create(false);
        let r = book.tx(DEPLOYER, "init", addr(BENEFICIARY).to_vec(), 0);
        assert!(r.ok(), "{:?}", r.fail);
        book
    }

    fn kind(&self, method: &str) -> MethodKind {
        if !self.declared {
            return MethodKind::Call;
        }
        match method {
            "init" => MethodKind::Init,
            "sign" | "import" | "seal" => MethodKind::Call,
            _ => MethodKind::View,
        }
    }

    fn tx(&mut self, signer: &str, method: &str, input: Vec<u8>, value: u64) -> Receipt {
        let kind = self.kind(method);
        self.run(signer, method, input, value, kind, STORAGE)
    }

    /// One transaction in a block of its own, on every engine (the receipts agree but for
    /// fuel); a successful one is applied. Then the invariants: FANG conserved, and the program
    /// holds none.
    fn run(&mut self, signer: &str, method: &str, input: Vec<u8>, value: u64, kind: MethodKind, storage_limit: u64) -> Receipt {
        self.host.height += 1;
        let call = self.host.bind(Call { program: addr(BOOK), version_digest: [0; 32], method: method.into(), input, value, kind });
        let declared = [addr(BOOK)];
        let limits = TxLimits { fuel_limit: 10_000_000, storage_limit };
        let h = &self.host;
        let receipts: Vec<Receipt> = EngineKind::ALL
            .iter()
            .map(|&engine| {
                on_program_thread(|| {
                    let (engine, _) = h.engine_for(engine, &SCHEDULE_V0, &declared).unwrap();
                    execute(engine.as_ref(), h, addr(signer), std::slice::from_ref(&call), &MemHost::any_version(&declared), limits, &SCHEDULE_V0).unwrap()
                })
            })
            .collect();
        for r in &receipts[1..] {
            assert_eq!(Receipt { fuel_used: receipts[0].fuel_used, ..r.clone() }, receipts[0], "the engines disagree on {method}");
        }
        let r = receipts[0].clone();
        let before = self.host.total();
        if r.ok() {
            self.host.apply(&r.diff);
        } else {
            assert!(r.diff.balances.is_empty() && r.diff.storage.is_empty() && r.events.is_empty(), "a failed {method} changes nothing");
        }
        assert_eq!(self.host.total(), before, "FANG is conserved by {method}");
        assert_eq!(self.host.balances[&addr(BOOK)], 0, "the program holds nothing after {method}");
        assert!(r.diff.opened.is_empty() && r.diff.burned == 0, "{method} opens no account");
        r
    }

    /// A view's return data.
    fn view(&mut self, method: &str, input: Vec<u8>) -> Vec<u8> {
        let r = self.tx("mallory", method, input, 0);
        assert!(r.ok(), "{method}: {:?}", r.fail);
        assert!(r.diff.storage.is_empty() && r.diff.balances.is_empty() && r.events.is_empty(), "{method} is read-only");
        assert_eq!(r.returns.len(), 1);
        assert!(r.returns[0].len() <= MAX_RETURN);
        r.returns[0].clone()
    }

    fn count(&mut self) -> u64 {
        u64::from_le_bytes(self.view("count", vec![]).try_into().unwrap())
    }

    fn sealed(&mut self) -> bool {
        match self.view("sealed", vec![])[..] {
            [0] => false,
            [1] => true,
            ref other => panic!("sealed returned {other:?}"),
        }
    }

    fn at(&mut self, index: u64) -> Entry {
        let data = self.view("at", le(index));
        assert!(data.len() <= 4 + 286, "a record is at most 286 bytes");
        let mut r = Reader::bytes(&data);
        let entry = r.record();
        assert!(r.0.is_empty(), "nothing after the record");
        entry
    }

    fn page(&mut self, before: u64, limit: u64) -> Vec<(u64, Entry)> {
        let data = self.view("page", [le(before), le(limit)].concat());
        let mut r = Reader::bytes(&data);
        let n = r.u32();
        let entries: Vec<(u64, Entry)> = (0..n).map(|_| (r.u64(), r.record())).collect();
        assert!(r.0.is_empty(), "nothing after the page's entries");
        entries
    }

    /// A `sign` that must succeed: checks its receipt against the doc and records the entry.
    fn sign(&mut self, signer: &str, memo: &[u8], value: u64) -> Receipt {
        let index = self.entries.len() as u64;
        let paid_before = self.host.balances[&addr(BENEFICIARY)];
        let r = self.tx(signer, "sign", text(memo), value);
        assert!(r.ok(), "sign: {:?}", r.fail);
        let entry = Entry { signer: addr(signer), height: self.host.height, amount: value, origin_tx: None, memo: memo.to_vec() };
        assert_eq!(r.returns, vec![le(index)], "sign returns its index");
        let event = Event { program: addr(BOOK), name: "signed".into(), data: [&le(index)[..], &addr(signer), &le(value)].concat() };
        assert_eq!(r.events, vec![event]);
        assert_eq!(delta(&r, BOOK), 0, "the program keeps none of it");
        self.appended(&r, signer, entry);
        let deposit = u64::from(self.entries.last().unwrap().capacity()) * PRICE;
        if signer == BENEFICIARY {
            // Its own value comes straight back: it is out its entry's deposit and nothing else.
            assert_eq!(self.host.balances[&addr(BENEFICIARY)], paid_before - deposit);
        } else {
            assert_eq!(self.host.balances[&addr(BENEFICIARY)], paid_before + value, "the whole value reached the beneficiary");
            assert_eq!(delta(&r, BENEFICIARY), i128::from(value));
            assert_eq!(delta(&r, signer), -(i128::from(value) + i128::from(deposit)));
        }
        r
    }

    /// An `import` by the deployer that must succeed.
    fn import(&mut self, entry: Entry) -> Receipt {
        let index = self.entries.len() as u64;
        let origin_tx = entry.origin_tx.expect("an import has an origin_tx");
        let paid_before = self.host.balances[&addr(BENEFICIARY)];
        let r = self.tx(DEPLOYER, "import", import_input(&entry.signer, entry.height, entry.amount, &entry.memo, &origin_tx), 0);
        assert!(r.ok(), "import: {:?}", r.fail);
        assert_eq!(r.returns, vec![le(index)], "import returns its index");
        let data = [&le(index)[..], &entry.signer, &le(entry.height), &le(entry.amount), &origin_tx].concat();
        assert_eq!(r.events, vec![Event { program: addr(BOOK), name: "imported".into(), data }]);
        assert_eq!(self.host.balances[&addr(BENEFICIARY)], paid_before, "an import pays nobody");
        self.appended(&r, DEPLOYER, entry);
        assert_eq!(delta(&r, DEPLOYER), -(i128::from(self.entries.last().unwrap().capacity()) * i128::from(PRICE)));
        r
    }

    /// What any append writes: the entry under its key, bonded by `payer` at its capacity, and
    /// the count, in place.
    fn appended(&mut self, r: &Receipt, payer: &str, entry: Entry) {
        let index = self.entries.len() as u64;
        let keys: Vec<&[u8]> = r.diff.storage.iter().map(|c| c.key.as_slice()).collect();
        assert_eq!(keys, vec![&b"c"[..], &key(index)], "an append writes the count and its own entry only");
        let stored = self.host.storage[&(addr(BOOK), key(index))].clone();
        assert_eq!(stored.value, entry.stored());
        assert_eq!(stored.payer, addr(payer));
        assert_eq!(stored.capacity, entry.capacity());
        assert_eq!(stored.deposit, u64::from(entry.capacity()) * PRICE);
        assert_eq!(r.diff.escrow, i128::from(stored.deposit), "only the entry's deposit is bonded");
        let count = &self.host.storage[&(addr(BOOK), b"c".to_vec())];
        assert_eq!(count.value, le(index + 1));
        assert_eq!(count.payer, addr(DEPLOYER), "the count stays the creator's entry");
        self.entries.push(entry);
    }

    /// The whole book through `count`, `at` and the stored keys, against what was appended.
    fn check(&mut self) {
        let n = self.entries.len() as u64;
        assert_eq!(self.count(), n);
        for i in 0..n {
            assert_eq!(self.at(i), self.entries[i as usize], "entry {i}");
        }
        let keys: Vec<Vec<u8>> = self.host.storage.keys().filter(|(p, _)| *p == addr(BOOK)).map(|(_, k)| k.clone()).collect();
        let mut expected: Vec<Vec<u8>> = [b"b", b"c", b"i"].iter().map(|k| k.to_vec()).collect();
        expected.extend((0..n).map(key));
        expected.push(b"x".to_vec());
        assert_eq!(keys, expected, "the singletons, then the entries in index order under b\"s\"");
    }
}

fn origin(n: u8) -> [u8; 32] {
    [n; 32]
}

// --- init ---

#[test]
fn init_stores_the_beneficiary_the_importer_an_empty_count_and_no_seal() {
    let mut book = Book::create(true);
    let r = book.tx(DEPLOYER, "init", addr(BENEFICIARY).to_vec(), 0);
    assert!(r.ok(), "{:?}", r.fail);
    assert!(r.returns[0].is_empty() && r.events.is_empty());
    let stored = |book: &Book, k: &[u8]| book.host.storage[&(addr(BOOK), k.to_vec())].clone();
    assert_eq!(stored(&book, b"b").value, addr(BENEFICIARY));
    assert_eq!(stored(&book, b"i").value, addr(DEPLOYER));
    assert_eq!(stored(&book, b"c").value, le(0));
    assert_eq!(stored(&book, b"x").value, vec![0]);
    // The two addresses account for 192 bytes each (1 + 32 + 96 = 129), the count and the seal
    // for 128: 640 bytes, 0.064 FANG, bonded by the creator.
    for (k, cap) in [(b"b", 192), (b"i", 192), (b"c", 128), (b"x", 128)] {
        assert_eq!((stored(&book, k).capacity, stored(&book, k).payer), (cap, addr(DEPLOYER)));
    }
    assert_eq!(delta(&r, DEPLOYER), -(i128::from(SINGLETONS) * i128::from(PRICE)));
    assert_eq!(SINGLETONS * PRICE, 64_000_000);

    assert_eq!(book.view("beneficiary", vec![]), addr(BENEFICIARY));
    assert_eq!(book.view("importer", vec![]), addr(DEPLOYER));
    assert_eq!(book.count(), 0);
    assert!(!book.sealed());
    assert_eq!(book.page(u64::MAX, 25), vec![]);
    assert_eq!(abort_code(&book.tx("alice", "at", le(0), 0)), Some(NO_ENTRY));
    book.check();
}

#[test]
fn init_runs_once_and_only_as_the_initializer() {
    // Under the interface the host never runs it as a call, and takes no value for it.
    let mut book = Book::new();
    let input = addr("mallory").to_vec();
    assert_eq!(trap(&book.run("mallory", "init", input.clone(), 0, MethodKind::Call, STORAGE)), Some(TrapKind::NotCallable));
    assert_eq!(trap(&book.run(DEPLOYER, "init", input.clone(), 1, MethodKind::Init, STORAGE)), Some(TrapKind::NotPayable));
    // The guest's own guards, with every method a payable call: a second init, by anyone, changes
    // nothing.
    let mut raw = Book::raw();
    assert_eq!(abort_code(&raw.tx("mallory", "init", input.clone(), 0)), Some(ALREADY_INIT));
    assert_eq!(abort_code(&raw.tx(DEPLOYER, "init", input.clone(), 0)), Some(ALREADY_INIT));
    assert_eq!(raw.view("beneficiary", vec![]), addr(BENEFICIARY));
    assert_eq!(raw.view("importer", vec![]), addr(DEPLOYER));

    let mut fresh = Book::create(false);
    assert_eq!(abort_code(&fresh.tx(DEPLOYER, "init", input.clone(), 1)), Some(NOT_PAYABLE));
    assert_eq!(abort_code(&fresh.tx(DEPLOYER, "init", addr(BOOK).to_vec(), 0)), Some(BAD_BENEFICIARY));
    for bad in [vec![], vec![0; 31], vec![0; 33]] {
        assert_eq!(abort_code(&fresh.tx(DEPLOYER, "init", bad, 0)), Some(BAD_INPUT));
    }
    assert!(fresh.host.storage.is_empty());
}

/// A program created without running `init` does nothing, and nothing can initialize it later
/// on a chain (only a create runs an initializer).
#[test]
fn without_init_every_method_aborts() {
    let mut book = Book::create(true);
    assert_eq!(abort_code(&book.tx("alice", "sign", text(b"hi"), MIN)), Some(NOT_INIT));
    assert_eq!(abort_code(&book.tx(DEPLOYER, "import", import_input(&addr("alice"), 1, 1, b"", &origin(1)), 0)), Some(NOT_INIT));
    assert_eq!(abort_code(&book.tx(DEPLOYER, "seal", vec![], 0)), Some(NOT_INIT));
    for (view, input) in [("count", vec![]), ("sealed", vec![]), ("beneficiary", vec![]), ("importer", vec![]), ("at", le(0)), ("page", [le(0), le(1)].concat())] {
        assert_eq!(abort_code(&book.tx("alice", view, input, 0)), Some(NOT_INIT), "{view}");
    }
    assert!(book.host.storage.is_empty());
}

// --- sign ---

#[test]
fn sign_with_an_empty_memo() {
    let mut book = Book::new();
    let height = book.host.height + 1;
    let r = book.sign("alice", b"", MIN);
    // 9 + 50 + 96 = 155 → 192 bytes, 0.0192 FANG, on top of the 0.1 FANG.
    assert_eq!(delta(&r, "alice"), -(i128::from(MIN) + 19_200_000));
    assert_eq!(delta(&r, BENEFICIARY), i128::from(MIN));
    assert_eq!(book.host.balances[&addr(BENEFICIARY)], 7 + MIN);
    let entry = book.at(0);
    assert_eq!(entry, Entry { signer: addr("alice"), height, amount: MIN, origin_tx: None, memo: vec![] });
    assert_eq!(book.host.storage[&(addr(BOOK), key(0))].value.len(), 50);
    book.check();
}

#[test]
fn a_memo_is_at_most_200_bytes() {
    let mut book = Book::new();
    book.sign("alice", &memo(200, 0), MIN);
    // 200 bytes of multi-byte characters, ending exactly on one.
    book.sign("bob", "é".repeat(100).as_bytes(), MIN);
    book.sign("bob", "👻".repeat(50).as_bytes(), MIN);
    assert_eq!(book.host.storage[&(addr(BOOK), key(0))].capacity, 384);

    assert_eq!(abort_code(&book.tx("alice", "sign", text(&memo(201, 0)), MIN)), Some(MEMO_TOO_LONG));
    assert_eq!(abort_code(&book.tx("alice", "sign", text(&memo(1_000, 0)), MIN)), Some(MEMO_TOO_LONG));
    assert_eq!(abort_code(&book.tx("alice", "sign", text(&memo(30_000, 0)), MIN)), Some(MEMO_TOO_LONG));
    // 201 bytes where the 200th and 201st are one character.
    let split = [&memo(199, 0)[..], "é".as_bytes()].concat();
    assert_eq!(abort_code(&book.tx("alice", "sign", text(&split), MIN)), Some(MEMO_TOO_LONG));
    book.check();
    assert_eq!(book.count(), 3);
}

#[test]
fn a_memo_is_utf8() {
    let mut book = Book::new();
    let cases: Vec<Vec<u8>> = vec![
        vec![0xff],
        vec![0x80],
        vec![0xc3],                                         // a two-byte character cut short
        vec![0xc0, 0x80],                                   // an overlong NUL
        vec![0xed, 0xa0, 0x80],                             // a surrogate
        vec![0xf4, 0x90, 0x80, 0x80],                       // past U+10FFFF
        [&b"ok so far "[..], &[0xfe]].concat(),
        [&memo(199, 0)[..], &[0xc3]].concat(),              // 200 bytes ending mid-character
        [&memo(197, 0)[..], &"👻".as_bytes()[..3]].concat(), // 200 bytes, a four-byte one cut short
    ];
    for bad in cases {
        assert_eq!(abort_code(&book.tx("alice", "sign", text(&bad), MIN)), Some(MEMO_NOT_UTF8), "{bad:x?}");
    }
    // Valid UTF-8 of every width is kept byte for byte, control characters included.
    let fine = "a\0\n\u{7f}é\u{202e}漢👻".as_bytes();
    book.sign("alice", fine, MIN);
    assert_eq!(book.at(0).memo, fine);
    assert_eq!(book.count(), 1);
}

#[test]
fn a_sign_input_is_exactly_a_text() {
    let mut book = Book::new();
    let bad: Vec<Vec<u8>> = vec![
        vec![],
        vec![0; 3],
        [&5u32.to_le_bytes()[..], b"four"].concat(),  // the count says one more than there is
        [&3u32.to_le_bytes()[..], b"four"].concat(),  // one fewer: a trailing byte
        [&0u32.to_le_bytes()[..], b"x"].concat(),
        [&u32::MAX.to_le_bytes()[..], b"x"].concat(),
        [&201u32.to_le_bytes()[..], &memo(200, 0)[..]].concat(),
        memo(204, 0),
    ];
    for input in bad {
        assert_eq!(abort_code(&book.tx("alice", "sign", input.clone(), MIN)), Some(BAD_INPUT), "{input:x?}");
    }
    assert_eq!(book.count(), 0);
}

#[test]
fn a_sign_sends_at_least_a_tenth_of_a_fang() {
    let mut book = Book::new();
    for short in [0, 1, 50_000_000, 99_900_000, MIN - 1] {
        assert_eq!(abort_code(&book.tx("alice", "sign", text(b"cheap"), short)), Some(VALUE_TOO_LOW), "{short} drops");
    }
    assert_eq!(book.count(), 0);
    assert_eq!(book.host.balances[&addr(BENEFICIARY)], 7);
    assert_eq!(book.host.balances[&addr("alice")], 1_000 * FANG);

    // Exactly the floor, a drop more, and far more: all of it is forwarded and recorded.
    let mut paid = 7;
    for value in [MIN, MIN + 1, 5 * FANG + 123] {
        let r = book.sign("alice", b"generous", value);
        assert_eq!(delta(&r, BENEFICIARY), i128::from(value));
        assert_eq!(delta(&r, BOOK), 0);
        paid += value;
        assert_eq!(book.host.balances[&addr(BENEFICIARY)], paid);
    }
    assert_eq!(book.at(2).amount, 5 * FANG + 123);
    book.check();
}

/// The beneficiary is paid with a plain transfer: while its account doesn't exist a sign aborts
/// and costs nothing, and it works once the account is there.
#[test]
fn a_sign_needs_the_beneficiary_account_to_exist() {
    let mut book = Book::create(true);
    assert!(book.tx(DEPLOYER, "init", addr("nobody").to_vec(), 0).ok());
    assert_eq!(abort_code(&book.tx("alice", "sign", text(b"hello"), MIN)), Some(TRANSFER));
    assert_eq!(book.count(), 0);
    assert_eq!(book.host.balances[&addr("alice")], 1_000 * FANG);
    book.host.fund(addr("nobody"), 0);
    let r = book.tx("alice", "sign", text(b"hello"), MIN);
    assert!(r.ok(), "{:?}", r.fail);
    assert_eq!(book.host.balances[&addr("nobody")], MIN);
}

#[test]
fn the_beneficiary_and_the_deployer_can_sign_too() {
    let mut book = Book::new();
    book.host.fund(addr(BENEFICIARY), FANG);
    // The beneficiary's value comes straight back: it pays its entry's deposit and nothing else.
    let r = book.sign(BENEFICIARY, b"mine", MIN);
    assert_eq!(delta(&r, BENEFICIARY), -19_200_000);
    book.sign(DEPLOYER, b"and mine", MIN);
    assert_eq!(book.at(1).origin_tx, None, "the importer's own sign is a native entry");
    book.check();
}

// --- deposits ---

/// Each entry bonds key 9 + value + 96 bytes, rounded up to 64, from whoever sent the
/// transaction: the table in the crate's doc, at every boundary.
#[test]
fn each_entry_bonds_its_documented_capacity() {
    let mut book = Book::new();
    let native = [(0, 192), (1, 192), (37, 192), (38, 256), (101, 256), (102, 320), (165, 320), (166, 384), (200, 384)];
    for (len, cap) in native {
        let r = book.sign("alice", &memo(len, len), MIN);
        let entry = book.entries.last().unwrap().clone();
        assert_eq!(entry.stored().len(), 50 + len);
        assert_eq!(entry.capacity(), cap, "a native memo of {len} bytes");
        assert_eq!(delta(&r, "alice"), -(i128::from(MIN) + i128::from(cap) * 100_000));
    }
    let imported = [(0, 192), (5, 192), (6, 256), (69, 256), (70, 320), (133, 320), (134, 384), (197, 384), (198, 448), (200, 448)];
    for (len, cap) in imported {
        let entry = Entry { signer: addr("old"), height: 5, amount: 9, origin_tx: Some(origin(len as u8)), memo: memo(len, len) };
        assert_eq!(entry.stored().len(), 82 + len);
        assert_eq!(entry.capacity(), cap, "an imported memo of {len} bytes");
        let r = book.import(entry);
        assert_eq!(delta(&r, DEPLOYER), -(i128::from(cap) * 100_000));
    }
    // 0.0192, 0.0256, 0.0320, 0.0384 and 0.0448 FANG.
    assert_eq!([192u64, 256, 320, 384, 448].map(|c| c * PRICE), [19_200_000, 25_600_000, 32_000_000, 38_400_000, 44_800_000]);
    book.check();
    let (items, bytes, deposit) = book.host.totals[&addr(BOOK)];
    let entries: u64 = book.entries.iter().map(|e| u64::from(e.capacity())).sum();
    assert_eq!((items, bytes, deposit), (4 + 19, SINGLETONS + entries, (SINGLETONS + entries) * PRICE));
}

/// A sign's storage limit must cover its entry's deposit, and nothing more: the count is
/// overwritten in place.
#[test]
fn a_sign_needs_a_storage_limit_of_exactly_its_deposit() {
    let mut book = Book::new();
    for (len, deposit) in [(0, 19_200_000u64), (100, 25_600_000), (200, 38_400_000)] {
        let short = book.run("alice", "sign", text(&memo(len, 0)), MIN, MethodKind::Call, deposit - 1);
        assert_eq!(trap(&short), Some(TrapKind::StorageLimit), "{len} bytes with {} drops", deposit - 1);
        let r = book.run("alice", "sign", text(&memo(len, 0)), MIN, MethodKind::Call, deposit);
        assert!(r.ok(), "{len} bytes: {:?}", r.fail);
        assert_eq!(delta(&r, "alice"), -(i128::from(MIN) + i128::from(deposit)));
    }
    assert_eq!(book.count(), 3);
    assert_eq!(trap(&book.run("alice", "sign", text(b""), MIN, MethodKind::Call, 0)), Some(TrapKind::StorageLimit));
}

// --- import and seal ---

#[test]
fn only_the_importer_imports_and_entries_are_marked() {
    let mut book = Book::new();
    let old = Entry { signer: addr("old signer"), height: 12_345, amount: 3 * FANG, origin_tx: Some(origin(0xab)), memo: "from the old book 🦇".as_bytes().to_vec() };
    let input = import_input(&old.signer, old.height, old.amount, &old.memo, &origin(0xab));
    for stranger in ["alice", "mallory", BENEFICIARY, "old signer"] {
        book.host.fund(addr(stranger), 10 * FANG);
        assert_eq!(abort_code(&book.tx(stranger, "import", input.clone(), 0)), Some(NOT_IMPORTER), "{stranger}");
    }
    assert_eq!(book.count(), 0);

    book.import(old.clone());
    let got = book.at(0);
    assert_eq!(got, old);
    assert_eq!(got.origin_tx, Some(origin(0xab)));
    assert_eq!(book.host.storage[&(addr(BOOK), key(0))].value[48], 1, "flags bit 0: imported");
    // Height, amount and signer are the importer's word, whatever they are.
    book.import(Entry { signer: [0; 32], height: 0, amount: 0, origin_tx: Some([0; 32]), memo: vec![] });
    book.import(Entry { signer: [0xff; 32], height: u64::MAX, amount: u64::MAX, origin_tx: Some([0xff; 32]), memo: memo(200, 3) });
    // Native entries follow in the same sequence, unmarked.
    book.sign("alice", b"native", MIN);
    assert_eq!(book.host.storage[&(addr(BOOK), key(3))].value[48], 0);
    book.check();
    assert_eq!(book.host.balances[&addr(BENEFICIARY)], 10 * FANG + MIN, "imports paid the beneficiary nothing");
}

#[test]
fn an_import_checks_its_input_like_a_sign() {
    let mut book = Book::new();
    let (who, tx) = (addr("old"), origin(1));
    assert_eq!(abort_code(&book.tx(DEPLOYER, "import", import_input(&who, 1, 1, &memo(201, 0), &tx), 0)), Some(MEMO_TOO_LONG));
    assert_eq!(abort_code(&book.tx(DEPLOYER, "import", import_input(&who, 1, 1, &[0xff], &tx), 0)), Some(MEMO_NOT_UTF8));
    let good = import_input(&who, 1, 1, b"memo", &tx);
    assert_eq!(good.len(), 32 + 8 + 8 + 4 + 4 + 32);
    let mut longer = good.clone();
    longer.push(0);
    let mut miscounted = good.clone();
    miscounted[48] = 5;
    for bad in [vec![], good[..good.len() - 1].to_vec(), good[..83].to_vec(), longer, miscounted] {
        assert_eq!(abort_code(&book.tx(DEPLOYER, "import", bad.clone(), 0)), Some(BAD_INPUT), "{} bytes", bad.len());
    }
    assert_eq!(book.count(), 0);
    assert!(book.tx(DEPLOYER, "import", good, 0).ok());
    assert_eq!(book.count(), 1);
}

#[test]
fn the_seal_is_the_importers_and_ends_imports_for_good() {
    let mut book = Book::new();
    book.import(Entry { signer: addr("old"), height: 1, amount: 2, origin_tx: Some(origin(1)), memo: b"before".to_vec() });
    book.sign("alice", b"first", MIN);

    for stranger in ["alice", "mallory", BENEFICIARY] {
        book.host.fund(addr(stranger), 10 * FANG);
        assert_eq!(abort_code(&book.tx(stranger, "seal", vec![], 0)), Some(NOT_IMPORTER), "{stranger}");
    }
    assert!(!book.sealed());
    assert_eq!(abort_code(&book.tx(DEPLOYER, "seal", vec![1], 0)), Some(BAD_INPUT));

    let r = book.tx(DEPLOYER, "seal", vec![], 0);
    assert!(r.ok(), "{:?}", r.fail);
    assert_eq!(r.events, vec![Event { program: addr(BOOK), name: "sealed".into(), data: le(2) }]);
    assert_eq!(delta(&r, DEPLOYER), 0, "the seal is overwritten in place: nothing bonded");
    assert!(book.sealed());
    assert_eq!(book.host.storage[&(addr(BOOK), b"x".to_vec())].value, vec![1]);

    // Imports are over, for the importer (17) and for anyone else (16), and stay over.
    let input = import_input(&addr("old"), 1, 2, b"after", &origin(2));
    for _ in 0..3 {
        assert_eq!(abort_code(&book.tx(DEPLOYER, "import", input.clone(), 0)), Some(SEALED));
        assert_eq!(abort_code(&book.tx("mallory", "import", input.clone(), 0)), Some(NOT_IMPORTER));
        // A second seal aborts: nothing more to do, and the event is emitted once.
        assert_eq!(abort_code(&book.tx(DEPLOYER, "seal", vec![], 0)), Some(SEALED));
        assert_eq!(abort_code(&book.tx("mallory", "seal", vec![], 0)), Some(NOT_IMPORTER));
        assert!(book.sealed());
        // Signing goes on.
        book.sign("bob", b"after the seal", MIN);
    }
    book.check();
    assert_eq!(book.count(), 5);
    assert!(book.entries[2..].iter().all(|e| e.origin_tx.is_none()));
}

/// No method writes the seal but `seal`, and no method removes or rewrites an entry: after
/// every kind of call the earlier entries and the seal are byte for byte what they were.
#[test]
fn nothing_unseals_or_rewrites() {
    let mut book = Book::raw();
    book.import(Entry { signer: addr("old"), height: 1, amount: 2, origin_tx: Some(origin(1)), memo: b"kept".to_vec() });
    book.sign("alice", b"kept too", MIN);
    assert!(book.tx(DEPLOYER, "seal", vec![], 0).ok());
    let frozen: Vec<_> = book.host.storage.iter().filter(|((_, k), _)| k != b"c").map(|(k, v)| (k.clone(), v.clone())).collect();

    let input = import_input(&addr("old"), 1, 2, b"x", &origin(2));
    for who in [DEPLOYER, "alice", "mallory", BENEFICIARY] {
        book.host.fund(addr(who), 10 * FANG);
        for (method, input) in [("init", addr(who).to_vec()), ("import", input.clone()), ("seal", vec![]), ("count", vec![]), ("sealed", vec![]), ("at", le(0)), ("page", [le(9), le(9)].concat())] {
            book.tx(who, method, input, 0);
        }
        book.sign(who, b"more", MIN);
    }
    let now: Vec<_> = book.host.storage.iter().filter(|((_, k), _)| k != b"c" && (k.len() == 1 || k < &key(2))).map(|(k, v)| (k.clone(), v.clone())).collect();
    assert_eq!(now, frozen);
    assert!(book.sealed());
    book.check();
}

// --- value ---

/// Only `sign` takes value. Under the interface the host refuses it before the guest runs; with
/// every method payable the guest's own check does. Either way nothing reaches the program.
#[test]
fn nonpayable_methods_reject_value() {
    let import = import_input(&addr("old"), 1, 2, b"memo", &origin(1));
    let methods = [("import", import), ("seal", vec![]), ("count", vec![]), ("sealed", vec![]), ("beneficiary", vec![]), ("importer", vec![]), ("at", le(0)), ("page", [le(1), le(1)].concat())];

    let mut book = Book::new();
    book.sign("alice", b"one", MIN);
    for (method, input) in &methods {
        // A transaction can't run a view at all; the calls take no value.
        let kind = book.kind(method);
        let r = book.run(DEPLOYER, method, input.clone(), 1, kind, STORAGE);
        assert_eq!(trap(&r), Some(TrapKind::NotPayable), "{method}");
        if kind == MethodKind::View {
            assert_eq!(trap(&book.run(DEPLOYER, method, input.clone(), 0, MethodKind::Call, STORAGE)), Some(TrapKind::NotCallable), "{method}");
        }
    }

    let mut raw = Book::raw();
    raw.sign("alice", b"one", MIN);
    for (method, input) in &methods {
        for value in [1, MIN, 5 * FANG] {
            assert_eq!(abort_code(&raw.tx(DEPLOYER, method, input.clone(), value)), Some(NOT_PAYABLE), "{method} with {value}");
        }
    }
    for b in [&mut book, &mut raw] {
        assert_eq!(b.count(), 1);
        assert!(!b.sealed());
        assert_eq!(b.host.balances[&addr(BENEFICIARY)], 7 + MIN);
        assert_eq!(b.host.balances[&addr(BOOK)], 0);
    }
}

// --- views ---

#[test]
fn views_check_their_input_length() {
    let mut book = Book::new();
    book.sign("alice", b"one", MIN);
    for (view, good) in [("count", 0), ("sealed", 0), ("beneficiary", 0), ("importer", 0), ("at", 8), ("page", 16)] {
        for len in [0usize, 1, 7, 8, 9, 15, 16, 17, 32] {
            if len != good {
                assert_eq!(abort_code(&book.tx("alice", view, vec![0; len], 0)), Some(BAD_INPUT), "{view} with {len} bytes");
            }
        }
    }
}

#[test]
fn at_returns_each_entry_and_refuses_past_the_end() {
    let mut book = Book::new();
    book.import(Entry { signer: addr("old"), height: 77, amount: 5 * FANG, origin_tx: Some(origin(9)), memo: "imported ✍️".as_bytes().to_vec() });
    book.sign("alice", b"", MIN);
    book.sign("bob", &memo(200, 1), 2 * FANG);
    book.import(Entry { signer: addr("older"), height: 3, amount: 1, origin_tx: Some(origin(8)), memo: memo(200, 2) });
    book.check();
    // The longest record there is: 48 + 1 + 33 + 4 + 200.
    assert_eq!(book.view("at", le(3)).len(), 4 + 286);
    assert_eq!(book.view("at", le(1)).len(), 4 + 48 + 1 + 1 + 4);
    for past in [4, 5, 1 << 32, u64::MAX] {
        assert_eq!(abort_code(&book.tx("alice", "at", le(past), 0)), Some(NO_ENTRY), "at({past})");
    }
}

/// `page(before, limit)`: the entries below `before`, newest first, at most `limit` and at most
/// 25, at every edge.
#[test]
fn page_walks_the_book_newest_first() {
    let mut book = Book::new();
    assert_eq!(book.page(0, 25), vec![]);
    assert_eq!(book.page(u64::MAX, 25), vec![]);

    // 60 short entries, every third one imported.
    for i in 0..60u64 {
        if i % 3 == 0 {
            book.import(Entry { signer: addr("old"), height: i, amount: i, origin_tx: Some(origin(i as u8)), memo: format!("i{i}").into_bytes() });
        } else {
            book.sign(if i % 2 == 0 { "alice" } else { "bob" }, format!("n{i}").as_bytes(), MIN + i);
        }
    }
    book.check();
    let expect = |book: &Book, from: u64, n: u64| -> Vec<(u64, Entry)> { (0..n).map(|k| (from - k, book.entries[(from - k) as usize].clone())).collect() };

    // before = 0: nothing is below it. limit = 0: nothing asked for.
    assert_eq!(book.page(0, 25), vec![]);
    assert_eq!(book.page(0, 0), vec![]);
    assert_eq!(book.page(60, 0), vec![]);
    assert_eq!(book.page(u64::MAX, 0), vec![]);
    // before = 1: entry 0 alone, whatever the limit.
    for limit in [1, 2, 25, u64::MAX] {
        assert_eq!(book.page(1, limit), expect(&book, 0, 1));
    }
    // before at, just past and far past the count: all start from the newest.
    for before in [60, 61, 1_000, 1 << 40, u64::MAX] {
        assert_eq!(book.page(before, 3), expect(&book, 59, 3), "before {before}");
    }
    // before inside the book: strictly below it.
    assert_eq!(book.page(59, 2), expect(&book, 58, 2));
    assert_eq!(book.page(10, 4), expect(&book, 9, 4));
    // Fewer left than the limit.
    assert_eq!(book.page(5, 10), expect(&book, 4, 5));
    assert_eq!(book.page(25, 25), expect(&book, 24, 25));
    assert_eq!(book.page(24, 25), expect(&book, 23, 24));
    // Every limit up to the cap is honoured exactly; past it, 25.
    for limit in 1..=25 {
        assert_eq!(book.page(u64::MAX, limit), expect(&book, 59, limit), "limit {limit}");
    }
    for limit in [26, 27, 100, 255, 256, 1 << 32, u64::MAX] {
        assert_eq!(book.page(u64::MAX, limit), expect(&book, 59, 25), "limit {limit}");
        assert_eq!(book.page(30, limit), expect(&book, 29, 25), "limit {limit}");
    }

    // The whole book in exact pages: 6 × 10, then an empty one.
    for size in [1u64, 7, 10, 20, 25] {
        let (mut before, mut seen) = (u64::MAX, Vec::new());
        loop {
            let page = book.page(before, size);
            let Some((lowest, _)) = page.last() else { break };
            before = *lowest;
            assert!(page.len() as u64 == size || before == 0, "only the last page is short");
            seen.extend(page);
        }
        assert_eq!(seen, expect(&book, 59, 60), "pages of {size}");
    }
}

/// A page never passes the 4,096 bytes a call may return: with the longest records it is shorter
/// than the limit, never empty, and the next page carries on without a gap.
#[test]
fn a_page_of_long_memos_stops_at_the_return_limit() {
    let mut book = Book::new();
    for i in 0..30u64 {
        book.import(Entry { signer: addr("old"), height: i, amount: i, origin_tx: Some(origin(i as u8)), memo: memo(200, i as usize) });
    }
    for i in 0..30usize {
        book.sign("alice", &memo(200, i), MIN);
    }
    // Native: 8 + 254 a record → 15 fit in 4,096 − 8. Imported: 8 + 286 → 13.
    let newest = book.view("page", [le(u64::MAX), le(25)].concat());
    assert_eq!(newest.len(), 8 + 15 * 262);
    assert_eq!(book.page(u64::MAX, 25).len(), 15);
    let oldest = book.view("page", [le(30), le(25)].concat());
    assert_eq!(oldest.len(), 8 + 13 * 294);
    assert_eq!(book.page(30, 25).len(), 13);
    // Across the boundary between the two sizes, as many as fit.
    let mixed = book.page(32, 25);
    assert_eq!(mixed.len(), 2 + (MAX_RETURN - 8 - 2 * 262) / 294);
    // A limit under what fits is still the limit.
    assert_eq!(book.page(u64::MAX, 13).len(), 13);

    let (mut before, mut seen) = (u64::MAX, Vec::new());
    loop {
        let page = book.page(before, 25);
        let Some((lowest, _)) = page.last() else { break };
        before = *lowest;
        seen.extend(page);
    }
    let all: Vec<(u64, Entry)> = (0..60u64).rev().map(|i| (i, book.entries[i as usize].clone())).collect();
    assert_eq!(seen, all);
}

/// What a sign and the views cost, for whoever sizes a fuel limit:
/// `cargo test --release --test guestbook fuel -- --nocapture`.
#[test]
fn fuel_stays_far_below_a_transactions_limit() {
    let mut book = Book::new();
    let short = book.sign("alice", b"hi", MIN).fuel_used;
    let long = book.sign("alice", &memo(200, 0), MIN).fuel_used;
    for i in 0..25 {
        book.sign("alice", &memo(100, i), MIN);
    }
    let page = book.tx("alice", "page", [le(u64::MAX), le(25)].concat(), 0).fuel_used;
    let at = book.tx("alice", "at", le(1), 0).fuel_used;
    println!("fuel: sign(2 bytes) {short}, sign(200 bytes) {long}, at {at}, page(25 × 100 bytes) {page}");
    assert!(short < 250_000 && long < 250_000 && at < 250_000 && page < 2_000_000);
}
