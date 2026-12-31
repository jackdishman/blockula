//! Standalone randomized invariant and stateful test suite for the core `node` crate.
//!
//! `blockula` is a binary-only crate, so this file is compiled as a `#[cfg(test)]` module of
//! the binary (`main.rs`) rather than as an integration test in `node/tests/`. It drives the
//! state machine directly (`State::apply` and `State::end_block`), the way `staking/tests.rs`
//! does, and checks ledger properties against independent models after every transaction and
//! every block:
//!
//! 1. **Ledger conservation**: randomized transfers (with tips, self-sends, sends to names and
//!    sends that open accounts) match a model of every balance, nonce, the supply and the burn
//!    counter; `supply + burned` only moves at epoch boundaries (issuance); the supply is
//!    recomputed from balances and escrows independently of `State::check_invariants`.
//! 2. **Admission, failure atomicity, nonce and replay rules**: transactions that can't be
//!    admitted (bad nonce, replay, expiry, validity too far ahead, wrong chain, low fee, unknown
//!    key, insufficient balance) leave the state byte-for-byte unchanged; admitted transactions
//!    whose action fails pay exactly the charge and use exactly one nonce, and nothing else moves.
//! 3. **Staking lifecycle**: randomized delegation, undelegation (by shares and by amount),
//!    redelegation and withdrawals across unbonding periods, checked against a model of liquid
//!    balances, with pool share accounting and unbonding release times.
//! 4. **Contribution pool, hunts, vouches and jury**: randomized funding, bounties, vouches and
//!    juror bonds, checked against a model of who holds what, including escrow release.
//! 5. **Names and journal rollback**: registration, offers, acceptance, release, resolution and
//!    expiry/grace rules against a model of the registry; `Journal` rollback after arbitrary
//!    transactions restores the exact prior state.

use std::collections::{BTreeMap, BTreeSet};

use crate::chain::{
    Account, Allocation, BlockInfo, Genesis, HuntStatus, Journal, NameRecord, Operator, Outcome,
    State, ValidatorInfo,
};
use crate::crypto::{self, Keys};
use crate::poc::{JUROR_BOND, SOUL, VOUCH_BOND};
use crate::types::*;

const FANG: u64 = DROPS_PER_FANG;
const EPOCH: u64 = 10;
const CHAIN: &str = "node-invariants";
const UNBONDING: u64 = 25;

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
        (self.next_u64() % n as u64) as usize
    }

    fn range_u64(&mut self, lo: u64, hi_exclusive: u64) -> u64 {
        lo + (self.next_u64() % (hi_exclusive - lo))
    }

    fn chance(&mut self, percent: u64) -> bool {
        self.next_u64() % 100 < percent
    }
}

fn keys(seed: u8) -> Keys {
    Keys::from_seed([seed; 32])
}

fn genesis_hash() -> String {
    "00".repeat(32)
}

/// Every record of a state, for exact before/after comparisons.
fn records(s: &State) -> Vec<(u8, Vec<u8>, Vec<u8>)> {
    let mut v = vec![];
    s.for_each_record(|n, k, val| v.push((n, k.to_vec(), val.to_vec())));
    v
}

/// The supply recomputed from balances and every escrow, written independently of
/// `State::check_invariants` (which checks the same equality).
fn held(s: &State) -> u128 {
    let mut h: u128 = s.accounts.values().map(|a| a.balance as u128).sum();
    h += s
        .hunts
        .values()
        .filter(|x| x.status == HuntStatus::Open)
        .map(|x| x.amount as u128)
        .sum::<u128>();
    h += s.poc.vouches.values().map(|v| v.bond as u128).sum::<u128>();
    h += s
        .poc
        .dropped_vouches
        .values()
        .map(|d| d.bond as u128)
        .sum::<u128>();
    h += s.poc.jurors.values().map(|r| r.bond as u128).sum::<u128>();
    h += s.poc.claims.values().map(|c| c.bond as u128).sum::<u128>();
    for gs in s.poc.grants.values() {
        h += gs
            .values()
            .map(|g| (g.amount - g.withdrawn) as u128)
            .sum::<u128>();
    }
    h += s
        .poc
        .seances
        .values()
        .filter(|x| !x.closed)
        .map(|x| x.budget as u128)
        .sum::<u128>();
    h += s
        .staking
        .pools
        .values()
        .map(|p| p.stake as u128)
        .sum::<u128>();
    h += s
        .staking
        .entries
        .values()
        .map(|e| match e {
            crate::staking::Entry::Unbonding { amount, .. } => *amount as u128,
            crate::staking::Entry::Redelegation { .. } => 0,
        })
        .sum::<u128>();
    h += crate::governance::escrow(s) + crate::ghost::escrow(s) + crate::programs::escrow(s);
    h
}

/// A chain on the state machine alone: 4 genesis validators with operators and funded accounts.
struct Sim {
    st: State,
    height: u64,
    /// Every address whose balance the models track, plus system accounts seen along the way.
    seen: BTreeSet<String>,
}

struct Setup {
    accounts: Vec<(String, u64)>,
    params: Vec<(&'static str, u64)>,
    contribution: bool,
    soul: Vec<String>,
}

impl Sim {
    fn new(setup: Setup) -> Self {
        let mut allocations = vec![];
        let mut validators = vec![];
        let mut operators = vec![];
        for i in 0..4u8 {
            let (v, o) = (keys(i + 1), keys(i + 101));
            let (p2p, http) = (
                format!("127.0.0.1:{}", 7100 + i as u16),
                format!("127.0.0.1:{}", 7200 + i as u16),
            );
            validators.push(ValidatorInfo {
                address: v.address(),
                public_key: hex::encode(v.public_key()),
                p2p_addr: p2p.clone(),
                http_addr: http.clone(),
            });
            allocations.push(Allocation {
                address: o.address(),
                amount: 11_000 * FANG,
                vesting: None,
                label: None,
            });
            operators.push(Operator {
                owner: o.address(),
                consensus_key: hex::encode(v.public_key()),
                pop: crate::chain::make_pop(&[i + 1; 32], CHAIN, &o.address(), &p2p, &http),
                p2p_addr: p2p,
                http_addr: http,
                self_bond: 10_000 * FANG,
                commission_bps: 1_000,
                provider: None,
                asn: None,
                country: None,
                entity: None,
            });
        }
        for (address, amount) in &setup.accounts {
            allocations.push(Allocation {
                address: address.clone(),
                amount: *amount,
                vesting: None,
                label: Some("test".into()),
            });
        }
        let mut params = BTreeMap::from([
            ("min_self_bond".to_string(), 1_000 * FANG),
            ("unbonding_blocks".to_string(), UNBONDING),
            ("evidence_max_age_epochs".to_string(), 2),
            ("jail_blocks".to_string(), 30),
        ]);
        for (k, v) in &setup.params {
            params.insert(k.to_string(), *v);
        }
        let genesis = Genesis {
            chain_id: CHAIN.into(),
            token: "FANG".into(),
            decimals: DECIMALS,
            block_time_ms: 1000,
            validators,
            faucet: false,
            created_at_ms: 0,
            allocations,
            epoch_blocks: EPOCH,
            validator_admins: vec![],
            contribution: setup.contribution.then(|| crate::poc::PocTimes {
                seance_blocks: 12,
                claim_maturity_blocks: 0,
                vesting_blocks: 20,
                vouch_lock_blocks: 10,
                claim_ttl_blocks: 30,
                soul_half_life_blocks: 200,
            }),
            address_prefix: "boo".into(),
            param_overrides: params,
            operators,
            reserved_names: vec![],
            soul_ledger: setup
                .soul
                .iter()
                .map(|a| crate::chain::SoulEntry {
                    account: a.clone(),
                    soul: 50 * SOUL,
                    reason: "test".into(),
                })
                .collect(),
            features: vec![],
            upgrades: vec![],
            bootstrap_excluded: vec![],
            pool_repos: if setup.contribution {
                BTreeMap::from([("jackdishman/blockula".to_string(), 1)])
            } else {
                BTreeMap::new()
            },
            brand: None,
        };
        genesis.check().unwrap();
        let mut st = genesis.initial_state();
        st.commit_block().unwrap();
        let mut sim = Self {
            st,
            height: 1,

            seen: BTreeSet::new(),
        };
        sim.seen = sim.st.accounts.keys().cloned().collect();
        sim.audit("genesis");
        sim
    }

    fn proposer(&self) -> String {
        keys(1).address()
    }

    /// An unsigned-but-well-formed tx from `k`'s own account at its current nonce (the state
    /// machine doesn't check signatures; admission and block verification do). `fee` allows the
    /// charge with room to spare; only the charge is ever taken.
    fn tx(&self, k: &Keys, action: Action, tip: u64) -> Tx {
        let from = k.address();
        Tx {
            chain_id: CHAIN.into(),
            genesis_hash: genesis_hash(),
            nonce: self.st.account(&from).nonce,
            from,
            fee: 10 * FANG,
            tip,
            valid_until: self.height + 100,
            action,
            memo: String::new(),
            public_key: hex::encode(k.public_key()),
            signature: "00".repeat(crypto::SIGNATURE_LEN),
        }
    }

    fn apply(&mut self, tx: &Tx) -> Result<Outcome, String> {
        let p = self.proposer();
        self.st
            .apply(tx, CHAIN, &p, self.height)
            .map_err(|e| e.to_string())
    }

    /// Ends the block at `height` the way execution does, then commits it.
    fn block(&mut self) {
        let h = self.height;
        let p = self.proposer();
        self.st.end_block(&BlockInfo {
            chain_id: CHAIN,
            height: h,
            version: crate::upgrade::version_at(&self.st, h),
            hash: &format!("{h:064x}"),
            proposer: &p,
            view: h,
            parent_view: h - 1,
            skipped: &[],
            tx_bytes: 0,
        });
        self.st.commit_block().unwrap();
        self.st.debug_check(h);
        self.height += 1;
    }

    /// Checks that hold after every transaction and block.
    fn audit(&mut self, ctx: &str) {
        let s = &self.st;
        if let Err(e) = s.check_invariants() {
            panic!(
                "{ctx}: state invariant broken at height {}: {e}",
                self.height
            );
        }
        assert_eq!(
            held(s),
            s.supply as u128,
            "{ctx}: recomputed holdings differ from supply at height {}",
            self.height
        );
        for a in s.accounts.keys() {
            self.seen.insert(a.clone());
        }
    }
}

/// Model of liquid balances, nonces, supply and burns for plain ledger traffic.
#[derive(Clone, Debug)]
struct Ledger {
    bal: BTreeMap<String, u64>,
    nonce: BTreeMap<String, u64>,
    supply: u64,
    burned: u64,
}

impl Ledger {
    fn snapshot(sim: &Sim) -> Self {
        let mut l = Self {
            bal: BTreeMap::new(),
            nonce: BTreeMap::new(),
            supply: sim.st.supply,
            burned: sim.st.burned,
        };
        for (a, acct) in sim.st.accounts.iter() {
            l.bal.insert(a.clone(), acct.balance);
            l.nonce.insert(a.clone(), acct.nonce);
        }
        l
    }

    fn bal(&self, a: &str) -> u64 {
        self.bal.get(a).copied().unwrap_or(0)
    }

    fn check(&self, sim: &Sim, ctx: &str) {
        assert_eq!(sim.st.supply, self.supply, "{ctx}: supply");
        assert_eq!(sim.st.burned, self.burned, "{ctx}: burned");
        let mut all = sim.seen.clone();
        all.extend(self.bal.keys().cloned());
        for a in all {
            let Account { balance, nonce, .. } = sim.st.account(&a);
            assert_eq!(
                balance,
                self.bal(&a),
                "{ctx}: balance of {a} at height {}",
                sim.height
            );
            assert_eq!(
                nonce,
                self.nonce.get(&a).copied().unwrap_or(0),
                "{ctx}: nonce of {a} at height {}",
                sim.height
            );
        }
    }
}

// ================================================================================================
// 1. Ledger conservation: transfers, tips, account creation, fees, epoch issuance
// ================================================================================================

#[test]
fn ledger_transfers_conserve_fang_against_a_balance_model() {
    let users: Vec<Keys> = (10..18).map(keys).collect();
    for seed in [1u64, 7, 42, 2026] {
        let mut rng = Rng::new(seed);
        let mut sim = Sim::new(Setup {
            accounts: users.iter().map(|k| (k.address(), 5_000 * FANG)).collect(),
            params: vec![],
            contribution: false,
            soul: vec![],
        });
        let mut model = Ledger::snapshot(&sim);
        let creation = sim.st.chain_params.account_creation_fee;
        let mut newcomers = 0u16;
        let mut names: Vec<(String, String)> = vec![]; // (name, owner) registered along the way
        let (mut applied, mut failed, mut rejected) = (0u32, 0u32, 0u32);

        for step in 0..600 {
            let ctx = format!("seed {seed} step {step}");
            if rng.chance(8) && !names.is_empty() || rng.chance(5) {
                // Register a name so later transfers can address it.
                let i = rng.range(users.len());
                let name = format!("ledger{}", rng.range(6));
                let tx = sim.tx(&users[i], Action::RegisterName { name: name.clone() }, 0);
                let from = users[i].address();
                let charge = crate::econ::charge(&sim.st, &tx, sim.height).unwrap();
                let price = sim.st.chain_params.name_price(name.len());
                let treasury = sim.st.treasury();
                let taken = sim.st.names.contains_key(&name);
                let r = sim.apply(&tx);
                *model.nonce.entry(from.clone()).or_default() += 1;
                model.bal.insert(from.clone(), model.bal(&from) - charge);
                model.supply -= charge;
                model.burned += charge;
                if !taken && model.bal(&from) >= price {
                    assert_eq!(r, Ok(Outcome::Applied), "{ctx}: register {name}");
                    model.bal.insert(from.clone(), model.bal(&from) - price);
                    model
                        .bal
                        .insert(treasury.clone(), model.bal(&treasury) + price);
                    names.retain(|(n, _)| *n != name);
                    names.push((name, from));
                } else {
                    assert!(
                        matches!(r, Ok(Outcome::Failed(_))),
                        "{ctx}: register {name} should fail, got {r:?}"
                    );
                }
                sim.audit(&ctx);
                model.check(&sim, &ctx);
                continue;
            }

            let i = rng.range(users.len());
            let from = users[i].address();
            let (to, to_owner, opens) = match rng.range(10) {
                0..=5 => {
                    let j = rng.range(users.len());
                    (users[j].address(), users[j].address(), false)
                }
                6 | 7 => {
                    // A fresh account: opened only if the transfer carries MIN_NEW_ACCOUNT.
                    let a = Keys::from_seed([
                        0xA5,
                        (newcomers >> 8) as u8,
                        newcomers as u8,
                        1,
                        2,
                        3,
                        4,
                        5,
                        6,
                        7,
                        8,
                        9,
                        10,
                        11,
                        12,
                        13,
                        14,
                        15,
                        16,
                        17,
                        18,
                        19,
                        20,
                        21,
                        22,
                        23,
                        24,
                        25,
                        26,
                        27,
                        28,
                        29,
                    ])
                    .address();
                    newcomers = newcomers.wrapping_add(1);
                    let exists = sim.st.accounts.contains_key(&a);
                    (a.clone(), a, !exists)
                }
                _ if !names.is_empty() => {
                    let (n, o) = names[rng.range(names.len())].clone();
                    (format!("{n}.boo"), o, false)
                }
                _ => (from.clone(), from.clone(), false),
            };
            let amount = match rng.range(8) {
                0 => 0,
                1 => 1,
                2 => MIN_NEW_ACCOUNT - 1,
                3 => model.bal(&from) + rng.range_u64(1, FANG),
                _ => rng.range_u64(1, 50 * FANG),
            };
            let tip = if rng.chance(30) {
                rng.range_u64(1, 2_000)
            } else {
                0
            };
            let tx = sim.tx(
                &users[i],
                Action::Transfer {
                    to: to.clone(),
                    amount,
                },
                tip,
            );
            let charge = crate::econ::charge(&sim.st, &tx, sim.height).unwrap();
            let base = charge - tip;
            let proposer = sim.proposer();

            // Occasionally corrupt admission: stale nonce or expired validity.
            let mut tx = tx;
            let bad = rng.range(12);
            if bad == 0 {
                tx.nonce += 1;
            } else if bad == 1 && tx.nonce > 0 {
                tx.nonce -= 1;
            } else if bad == 2 {
                tx.valid_until = sim.height - 1;
            }
            if bad <= 2 && !(bad == 1 && tx.nonce == sim.st.account(&from).nonce) {
                let before = records(&sim.st);
                let r = sim.apply(&tx);
                assert!(r.is_err(), "{ctx}: inadmissible tx accepted: {r:?}");
                assert_eq!(records(&sim.st), before, "{ctx}: rejected tx changed state");
                rejected += 1;
                sim.audit(&ctx);
                model.check(&sim, &ctx);
                continue;
            }

            let r = sim.apply(&tx);
            // Fee phase: always sticks once admitted.
            *model.nonce.entry(from.clone()).or_default() += 1;
            model.bal.insert(from.clone(), model.bal(&from) - charge);
            model.supply -= base;
            model.burned += base;
            model
                .bal
                .insert(proposer.clone(), model.bal(&proposer) + tip);

            let opening = if opens { creation } else { 0 };
            let ok = !(opens && amount < MIN_NEW_ACCOUNT) && model.bal(&from) >= amount + opening;
            if ok {
                assert_eq!(
                    r,
                    Ok(Outcome::Applied),
                    "{ctx}: transfer {amount} from {from} to {to}"
                );
                model
                    .bal
                    .insert(from.clone(), model.bal(&from) - amount - opening);
                model
                    .bal
                    .insert(to_owner.clone(), model.bal(&to_owner) + amount);
                model.supply -= opening;
                model.burned += opening;
                applied += 1;
            } else {
                assert!(
                    matches!(r, Ok(Outcome::Failed(_))),
                    "{ctx}: transfer should fail, got {r:?}"
                );
                failed += 1;
            }
            sim.audit(&ctx);
            model.check(&sim, &ctx);

            if rng.chance(40) {
                let before = sim.st.supply + sim.st.burned;
                let boundary = sim.st.params.is_boundary(sim.height);
                sim.block();
                let after = sim.st.supply + sim.st.burned;
                if boundary {
                    assert!(
                        after >= before,
                        "{ctx}: supply + burned fell at an epoch boundary"
                    );
                    // Issuance mints into balances and pools: re-sync the model from the state.
                    model = Ledger::snapshot(&sim);
                } else {
                    assert_eq!(
                        after, before,
                        "{ctx}: supply + burned changed outside issuance"
                    );
                }
                sim.audit(&ctx);
                model.check(&sim, &ctx);
            }
        }
        assert!(
            applied > 50 && failed > 5 && rejected > 5,
            "seed {seed}: thin coverage {applied}/{failed}/{rejected}"
        );
        println!("seed {seed}: {applied} applied, {failed} failed, {rejected} rejected");
    }
}

/// Balances of every account, for delta checks.
fn balances(s: &State) -> BTreeMap<String, u64> {
    s.accounts
        .iter()
        .map(|(a, x)| (a.clone(), x.balance))
        .collect()
}

fn nonces(s: &State) -> BTreeMap<String, u64> {
    s.accounts
        .iter()
        .map(|(a, x)| (a.clone(), x.nonce))
        .collect()
}

/// What the fee phase alone does to an admitted tx: the sender pays the charge and uses one
/// nonce, the base part is burned, the tip goes to the proposer.
fn fee_phase(
    sim: &Sim,
    tx: &Tx,
    bal: &mut BTreeMap<String, u64>,
    nonce: &mut BTreeMap<String, u64>,
) -> (u64, u64) {
    let charge = crate::econ::charge(&sim.st, tx, sim.height).unwrap();
    let base = charge - tx.tip;
    *bal.entry(tx.from.clone()).or_default() -= charge;
    *nonce.entry(tx.from.clone()).or_default() += 1;
    let p = sim.proposer();
    *bal.entry(p).or_default() += tx.tip;
    (charge, base)
}

// ================================================================================================
// 2. Admission, failure atomicity, nonce and replay rules
// ================================================================================================

#[test]
fn admission_rejections_change_nothing_and_failed_actions_charge_only_the_fee() {
    let users: Vec<Keys> = (20..26).map(keys).collect();
    let stranger = keys(99);
    for seed in [3u64, 11, 77] {
        let mut rng = Rng::new(seed);
        let mut sim = Sim::new(Setup {
            accounts: users
                .iter()
                .enumerate()
                .map(|(i, k)| (k.address(), if i == 0 { 2 * FANG } else { 3_000 * FANG }))
                .collect(),
            params: vec![],
            contribution: false,
            soul: vec![],
        });
        let max_validity = sim.st.chain_params.max_tx_validity_blocks;
        let (mut rejected, mut failed, mut applied, mut replayed) = (0u32, 0u32, 0u32, 0u32);
        let mut history: Vec<Tx> = vec![];

        for step in 0..500 {
            let ctx = format!("seed {seed} step {step}");
            let i = rng.range(users.len());
            let k = &users[i];
            let from = k.address();
            let j = rng.range(users.len());
            let amount = if rng.chance(20) {
                sim.st.account(&from).balance + 1
            } else {
                rng.range_u64(1, 20 * FANG)
            };
            let tip = if rng.chance(25) {
                rng.range_u64(1, 1_000)
            } else {
                0
            };
            let mut tx = sim.tx(
                k,
                Action::Transfer {
                    to: users[j].address(),
                    amount,
                },
                tip,
            );
            let mut kind = rng.range(12);
            match kind {
                0 => tx.nonce += 1 + rng.range_u64(0, 3),
                1 if tx.nonce > 0 => tx.nonce -= 1,
                1 => kind = 11,
                2 => tx.valid_until = sim.height - 1,
                3 => tx.valid_until = sim.height + max_validity + 1 + rng.range_u64(0, 50),
                4 => tx.chain_id = "some-other-chain".into(),
                5 => tx.fee = 0,
                6 => {
                    tx.public_key = hex::encode(stranger.public_key());
                }
                7 if !history.is_empty() => {
                    // Replay an earlier tx verbatim.
                    tx = history[rng.range(history.len())].clone();
                }
                _ => {}
            }

            let before = records(&sim.st);
            let bal_before = balances(&sim.st);
            let nonce_before = nonces(&sim.st);
            let (supply_before, burned_before) = (sim.st.supply, sim.st.burned);
            let r = sim.apply(&tx);

            match r {
                Err(reason) => {
                        if kind == 7 {
                        replayed += 1;
                    }
                    assert_eq!(
                        records(&sim.st),
                        before,
                        "{ctx}: rejected tx ({reason}) changed state: {:?}",
                        tx.action
                    );
                    rejected += 1;
                }
                Ok(outcome) => {
                    assert!(
                        kind >= 7,
                        "{ctx}: inadmissible tx of kind {kind} was admitted: {outcome:?}"
                    );
                    let mut bal = bal_before.clone();
                    let mut nonce = nonce_before.clone();
                    let (_, base) = fee_phase(&sim, &tx, &mut bal, &mut nonce);
                    match outcome {
                        Outcome::Applied => {
                            applied += 1;
                            let Action::Transfer { to, amount } = &tx.action else {
                                unreachable!()
                            };
                            *bal.entry(tx.from.clone()).or_default() -= amount;
                            *bal.entry(to.clone()).or_default() += amount;
                        }
                        Outcome::Failed(_) => {
                            failed += 1;
                        }
                    }
                    let after = balances(&sim.st);
                    let after_n = nonces(&sim.st);
                    for a in bal
                        .keys()
                        .chain(after.keys())
                        .chain(nonce.keys())
                        .chain(after_n.keys())
                    {
                        assert_eq!(
                            after.get(a).copied().unwrap_or(0),
                            bal.get(a).copied().unwrap_or(0),
                            "{ctx}: balance of {a} after {outcome:?} ({:?})",
                            tx.action
                        );
                        assert_eq!(
                            after_n.get(a).copied().unwrap_or(0),
                            nonce.get(a).copied().unwrap_or(0),
                            "{ctx}: nonce of {a} after {outcome:?}"
                        );
                    }
                    assert_eq!(
                        sim.st.supply,
                        supply_before - base,
                        "{ctx}: supply after {outcome:?}"
                    );
                    assert_eq!(
                        sim.st.burned,
                        burned_before + base,
                        "{ctx}: burned after {outcome:?}"
                    );
                    if matches!(outcome, Outcome::Failed(_)) {
                        // Nothing but the fee phase moved.
                        assert_eq!(
                            sim.st.account(&tx.from).nonce,
                            nonce_before.get(&tx.from).copied().unwrap_or(0) + 1
                        );
                    }
                    // The same tx again is a replay: refused, and nothing changes.
                    let committed = records(&sim.st);
                    let again = sim.apply(&tx);
                    assert!(
                        again
                            .as_ref()
                            .err()
                            .is_some_and(|e| e.contains("bad nonce")),
                        "{ctx}: replay gave {again:?}"
                    );
                    assert_eq!(records(&sim.st), committed, "{ctx}: replay changed state");
                    replayed += 1;
                    history.push(tx);
                    if history.len() > 32 {
                        history.remove(0);
                    }
                }
            }
            sim.audit(&ctx);
            if rng.chance(30) {
                sim.block();
                sim.audit(&ctx);
            }
        }
        assert!(
            rejected > 50 && failed > 5 && applied > 20 && replayed > 20,
            "seed {seed}: thin coverage {rejected}/{failed}/{applied}/{replayed}"
        );
        println!(
            "seed {seed}: {rejected} rejected, {failed} failed, {applied} applied, {replayed} replays refused"
        );
    }
}

// ================================================================================================
// 3. Staking lifecycle: delegation, undelegation, redelegation, unbonding and withdrawal
// ================================================================================================

/// Stake each user holds outside their liquid balance: pool shares at the pool price, plus
/// unbonding entries.
fn staked_total(s: &State) -> u128 {
    s.staking
        .pools
        .values()
        .map(|p| p.stake as u128)
        .sum::<u128>()
        + s.staking
            .entries
            .values()
            .map(|e| match e {
                crate::staking::Entry::Unbonding { amount, .. } => *amount as u128,
                crate::staking::Entry::Redelegation { .. } => 0,
            })
            .sum::<u128>()
}

fn check_pools(s: &State, ctx: &str) {
    let mut shares: BTreeMap<&str, u128> = BTreeMap::new();
    for (k, d) in s.staking.delegations.iter() {
        let (_, v) = k.split_once('/').expect("delegator/validator");
        *shares.entry(v).or_default() += d.shares;
        assert!(d.shares > 0, "{ctx}: zero-share delegation {k}");
    }
    for (v, p) in s.staking.pools.iter() {
        assert_eq!(
            shares.get(v.as_str()).copied().unwrap_or(0),
            p.shares,
            "{ctx}: pool {v} shares differ from its delegations"
        );
        if p.shares == 0 {
            assert_eq!(p.stake, 0, "{ctx}: pool {v} holds stake without shares");
        }
    }
}

#[test]
fn staking_lifecycle_keeps_liquid_balances_and_pool_shares_consistent() {
    let users: Vec<Keys> = (30..37).map(keys).collect();
    let validators: Vec<String> = (0..4u8).map(|i| keys(i + 1).address()).collect();
    for seed in [5u64, 19, 404] {
        let mut rng = Rng::new(seed);
        let mut sim = Sim::new(Setup {
            accounts: users.iter().map(|k| (k.address(), 20_000 * FANG)).collect(),
            params: vec![],
            contribution: false,
            soul: vec![],
        });
        // Staking in isolation: no issuance, so pool prices only move by rounding.
        sim.st.econ.issuance = crate::econ::Issuance {
            year: 1,
            base_supply: 0,
            rate_ppm: sim.st.chain_params.issuance_initial_ppm,
        };
        let supply0 = sim.st.supply;
        let burned0 = sim.st.burned;
        let mut burned_model = sim.st.burned;
        let mut liquid: BTreeMap<String, u64> = sim
            .st
            .accounts
            .iter()
            .map(|(a, x)| (a.clone(), x.balance))
            .collect();
        let (mut delegated, mut undelegated, mut redelegated, mut withdrawn, mut failed) =
            (0u32, 0u32, 0u32, 0u32, 0u32);
        let mut released_total = 0u128;

        for step in 0..700 {
            let ctx = format!("seed {seed} step {step}");
            let k = &users[rng.range(users.len())];
            let from = k.address();
            let v = validators[rng.range(validators.len())].clone();
            let w = validators[rng.range(validators.len())].clone();
            let held_shares = sim
                .st
                .staking
                .delegations
                .get(&format!("{from}/{v}"))
                .map_or(0, |d| d.shares);
            let action = match rng.range(10) {
                0..=3 => Action::Delegate {
                    validator: v.clone(),
                    amount: if rng.chance(10) {
                        rng.range_u64(0, FANG)
                    } else {
                        FANG + rng.range_u64(0, 3_000 * FANG)
                    },
                },
                4 | 5 => {
                    let shares = if held_shares == 0 {
                        0
                    } else {
                        rng.range_u64(0, held_shares.min(u64::MAX as u128) as u64 + 1)
                    };
                    Action::Undelegate {
                        validator: v.clone(),
                        shares,
                        amount: 0,
                    }
                }
                6 => Action::Undelegate {
                    validator: v.clone(),
                    shares: 0,
                    amount: rng.range_u64(1, 2_000 * FANG),
                },
                7 => Action::Redelegate {
                    from_validator: v.clone(),
                    to_validator: w.clone(),
                    shares: if held_shares == 0 {
                        1
                    } else {
                        rng.range_u64(1, held_shares.min(u64::MAX as u128) as u64 + 1)
                    },
                },
                8 => Action::WithdrawUnbonded {},
                _ => Action::Transfer {
                    to: users[rng.range(users.len())].address(),
                    amount: rng.range_u64(1, 10 * FANG),
                },
            };
            let tip = if rng.chance(20) {
                rng.range_u64(1, 500)
            } else {
                0
            };
            let tx = sim.tx(k, action.clone(), tip);
            let charge = crate::econ::charge(&sim.st, &tx, sim.height).unwrap();
            let base = charge - tip;

            // Unbonding amounts this sender can withdraw now, and the entries before.
            let ready: u64 = crate::staking::entries_of_account(&sim.st, &from)
                .iter()
                .filter(|(_, e)| e.release_at() <= sim.height)
                .map(|(_, e)| match e {
                    crate::staking::Entry::Unbonding { amount, .. } => *amount,
                    crate::staking::Entry::Redelegation { .. } => 0,
                })
                .sum();
            let entries_before: BTreeSet<u64> = crate::staking::entries_of_account(&sim.st, &from)
                .iter()
                .map(|(id, _)| *id)
                .collect();
            let stake_before = staked_total(&sim.st);

            let before = records(&sim.st);
            let r = sim.apply(&tx);
            if let Err(e) = &r {
                assert_eq!(
                    records(&sim.st),
                    before,
                    "{ctx}: unadmitted {action:?} ({e}) changed state"
                );
                sim.audit(&ctx);
                continue;
            }
            // Fee phase.
            *liquid.entry(from.clone()).or_default() -= charge;
            let p = sim.proposer();
            *liquid.entry(p.clone()).or_default() += tip;
            burned_model += base;

            match &r {
                Err(e) => panic!("{ctx}: {action:?} not admitted: {e}"),
                Ok(Outcome::Failed(_)) => failed += 1,
                Ok(Outcome::Applied) => match &action {
                    Action::Delegate { amount, .. } => {
                        *liquid.get_mut(&from).unwrap() -= amount;
                        delegated += 1;
                    }
                    Action::Undelegate { .. } => {
                        undelegated += 1;
                        // Every new unbonding entry waits at least `unbonding_blocks`.
                        for (id, e) in crate::staking::entries_of_account(&sim.st, &from) {
                            if !entries_before.contains(&id) {
                                assert!(
                                    e.release_at() >= sim.height + UNBONDING,
                                    "{ctx}: entry {id} released at {} before height {} + {UNBONDING}",
                                    e.release_at(),
                                    sim.height
                                );
                                assert!(
                                    e.release_at() > sim.height,
                                    "{ctx}: entry released immediately"
                                );
                            }
                        }
                    }
                    Action::Redelegate { .. } => redelegated += 1,
                    Action::WithdrawUnbonded {} => {
                        *liquid.get_mut(&from).unwrap() += ready;
                        released_total += ready as u128;
                        withdrawn += 1;
                        for (_, e) in crate::staking::entries_of_account(&sim.st, &from) {
                            assert!(
                                e.release_at() > sim.height,
                                "{ctx}: a finished entry stayed after withdrawal"
                            );
                        }
                    }
                    Action::Transfer { to, amount } => {
                        *liquid.get_mut(&from).unwrap() -= amount;
                        *liquid.entry(to.clone()).or_default() += amount;
                    }
                    _ => unreachable!(),
                },
            }

            // Stake only moves between pools, unbonding entries and liquid balances.
            let stake_after = staked_total(&sim.st);
            if matches!(r, Ok(Outcome::Applied)) {
                match &action {
                    Action::Delegate { amount, .. } => assert_eq!(
                        stake_after,
                        stake_before + *amount as u128,
                        "{ctx}: delegation moved the wrong stake"
                    ),
                    Action::WithdrawUnbonded {} => assert_eq!(
                        stake_after + ready as u128,
                        stake_before,
                        "{ctx}: withdrawal paid out the wrong stake"
                    ),
                    _ => assert_eq!(
                        stake_after, stake_before,
                        "{ctx}: {action:?} changed total stake"
                    ),
                }
            } else {
                assert_eq!(
                    stake_after, stake_before,
                    "{ctx}: failed {action:?} moved stake"
                );
            }

            for (a, b) in &liquid {
                assert_eq!(
                    sim.st.account(a).balance,
                    *b,
                    "{ctx}: liquid balance of {a} after {action:?} -> {r:?}"
                );
            }
            assert_eq!(sim.st.burned, burned_model, "{ctx}: burned");
            assert_eq!(
                sim.st.supply,
                supply0 - (burned_model - burned0),
                "{ctx}: supply"
            );
            check_pools(&sim.st, &ctx);
            sim.audit(&ctx);

            if rng.chance(35) {
                sim.block();
                check_pools(&sim.st, &ctx);
                sim.audit(&ctx);
                for (a, b) in &liquid {
                    assert_eq!(
                        sim.st.account(a).balance,
                        *b,
                        "{ctx}: block changed liquid balance of {a}"
                    );
                }
            }
        }
        assert!(
            delegated > 50 && undelegated > 20 && redelegated > 5 && withdrawn > 5 && failed > 10,
            "seed {seed}: thin coverage {delegated}/{undelegated}/{redelegated}/{withdrawn}/{failed}"
        );
        println!(
            "seed {seed}: {delegated} delegations, {undelegated} undelegations, {redelegated} redelegations, {withdrawn} withdrawals, {failed} failed, released {released_total} drops"
        );
    }
}

// ================================================================================================
// 4. Contribution pool, hunts, vouches and the jury
// ================================================================================================

/// Where contribution-era FANG sits besides liquid balances.
#[derive(Debug, Default, PartialEq, Eq)]
struct Escrows {
    pool: u64,
    hunts: u128,
    vouches: u128,
    dropped: u128,
    jurors: u128,
    grants: u128,
    seances: u128,
}

fn escrows(s: &State) -> Escrows {
    Escrows {
        pool: s.account(&s.pool()).balance,
        hunts: s
            .hunts
            .values()
            .filter(|h| h.status == HuntStatus::Open)
            .map(|h| h.amount as u128)
            .sum(),
        vouches: s.poc.vouches.values().map(|v| v.bond as u128).sum(),
        dropped: s.poc.dropped_vouches.values().map(|d| d.bond as u128).sum(),
        jurors: s.poc.jurors.values().map(|r| r.bond as u128).sum(),
        grants: s
            .poc
            .grants
            .values()
            .flat_map(|g| g.values())
            .map(|g| (g.amount - g.withdrawn) as u128)
            .sum(),
        seances: s
            .poc
            .seances
            .values()
            .filter(|x| !x.closed)
            .map(|x| x.budget as u128)
            .sum(),
    }
}

#[test]
fn contribution_pool_hunts_vouches_and_jury_conserve_fang() {
    let users: Vec<Keys> = (40..47).map(keys).collect();
    let newcomers: Vec<Keys> = (60..66).map(keys).collect();
    for seed in [8u64, 23, 91] {
        let mut rng = Rng::new(seed);
        let mut accounts: Vec<(String, u64)> =
            users.iter().map(|k| (k.address(), 20_000 * FANG)).collect();
        accounts.extend(newcomers.iter().map(|k| (k.address(), 100 * FANG)));
        let mut sim = Sim::new(Setup {
            accounts,
            params: vec![],
            contribution: true,
            soul: users.iter().map(|k| k.address()).collect(),
        });
        sim.st.econ.issuance = crate::econ::Issuance {
            year: 1,
            base_supply: 0,
            rate_ppm: sim.st.chain_params.issuance_initial_ppm,
        };
        let pool = sim.st.pool();
        let mut liquid: BTreeMap<String, u64> = sim
            .st
            .accounts
            .iter()
            .map(|(a, x)| (a.clone(), x.balance))
            .collect();
        let mut esc = escrows(&sim.st);
        let (supply0, burned0) = (sim.st.supply, sim.st.burned);
        let mut burned_model = burned0;
        let mut counts = BTreeMap::<&str, u32>::new();
        let mut hunt_ids: Vec<u64> = vec![];

        for step in 0..800 {
            let ctx = format!("seed {seed} step {step}");
            let all: Vec<&Keys> = users.iter().chain(newcomers.iter()).collect();
            let k = all[rng.range(all.len())];
            let from = k.address();
            let other = all[rng.range(all.len())].address();
            let hunt = if hunt_ids.is_empty() {
                0
            } else {
                hunt_ids[rng.range(hunt_ids.len())]
            };
            let action = match rng.range(10) {
                0 | 1 => Action::FundPool {
                    amount: if rng.chance(10) {
                        0
                    } else {
                        rng.range_u64(1, 500 * FANG)
                    },
                },
                2 => Action::JoinJury {
                    bond: if rng.chance(15) {
                        rng.range_u64(0, JUROR_BOND)
                    } else {
                        JUROR_BOND + rng.range_u64(0, 5 * FANG)
                    },
                },
                3 => Action::LeaveJury {},
                4 => Action::Vouch {
                    account: if rng.chance(70) {
                        newcomers[rng.range(newcomers.len())].address()
                    } else {
                        other.clone()
                    },
                },
                5 => Action::Unvouch {
                    account: newcomers[rng.range(newcomers.len())].address(),
                },
                6 => Action::CreateHunt {
                    repo: "jackdishman/blockula".into(),
                    issue: step as u64 + 1,
                    amount: if rng.chance(10) {
                        rng.range_u64(0, MIN_HUNT)
                    } else {
                        MIN_HUNT + rng.range_u64(0, 50 * FANG)
                    },
                    expires_at: sim.height + rng.range_u64(1, 15),
                    title: "invariant hunt".into(),
                },
                7 => Action::FundHunt {
                    hunt_id: hunt,
                    amount: rng.range_u64(0, 5 * FANG),
                },
                8 => Action::CancelHunt { hunt_id: hunt },
                _ => Action::Transfer {
                    to: other.clone(),
                    amount: rng.range_u64(1, 10 * FANG),
                },
            };
            let tip = if rng.chance(20) {
                rng.range_u64(1, 500)
            } else {
                0
            };
            let tx = sim.tx(k, action.clone(), tip);
            let charge = crate::econ::charge(&sim.st, &tx, sim.height).unwrap();
            let base = charge - tip;

            // Hunt refunds, if this cancel succeeds, go to its funders.
            let refunds: Vec<(String, u64)> = match &action {
                Action::CancelHunt { hunt_id } => sim
                    .st
                    .hunts
                    .get(hunt_id)
                    .filter(|h| h.status == HuntStatus::Open)
                    .map(|h| {
                        h.funders
                            .iter()
                            .map(|(a, v)| (a.clone(), v.parse::<u64>().unwrap()))
                            .collect()
                    })
                    .unwrap_or_default(),
                _ => vec![],
            };
            let vouch_before = sim.st.poc.vouches.clone();
            let dropped_before: u128 = sim
                .st
                .poc
                .dropped_vouches
                .values()
                .map(|d| d.bond as u128)
                .sum();
            let juror_before = sim.st.poc.jurors.get(&from).map(|j| j.bond);
            let next_hunt = sim.st.next_hunt_id;

            let before = records(&sim.st);
            let r = sim.apply(&tx);
            if let Err(e) = &r {
                assert_eq!(
                    records(&sim.st),
                    before,
                    "{ctx}: unadmitted {action:?} ({e}) changed state"
                );
                *counts.entry("rejected").or_default() += 1;
                sim.audit(&ctx);
                continue;
            }
            *liquid.entry(from.clone()).or_default() -= charge;
            let p = sim.proposer();
            *liquid.entry(p).or_default() += tip;
            burned_model += base;

            if matches!(r, Ok(Outcome::Applied)) {
                match &action {
                    Action::FundPool { amount } => {
                        *liquid.get_mut(&from).unwrap() -= amount;
                        esc.pool += amount;
                        *counts.entry("fund_pool").or_default() += 1;
                    }
                    Action::JoinJury { bond } => {
                        *liquid.get_mut(&from).unwrap() -= bond;
                        esc.jurors += *bond as u128;
                        *counts.entry("join_jury").or_default() += 1;
                    }
                    Action::LeaveJury {} => {
                        let b = juror_before.expect("leaving juror had a bond");
                        *liquid.get_mut(&from).unwrap() += b;
                        esc.jurors -= b as u128;
                        *counts.entry("leave_jury").or_default() += 1;
                    }
                    Action::Vouch { .. } => {
                        *liquid.get_mut(&from).unwrap() -= VOUCH_BOND;
                        esc.vouches += VOUCH_BOND as u128;
                        *counts.entry("vouch").or_default() += 1;
                    }
                    Action::Unvouch { account } => {
                        let to = sim.st.resolve(account).unwrap_or_else(|_| account.clone());
                        let v = vouch_before
                            .get(&to)
                            .expect("withdrawn vouch existed")
                            .clone();
                        let dropped_after: u128 = sim
                            .st
                            .poc
                            .dropped_vouches
                            .values()
                            .map(|d| d.bond as u128)
                            .sum();
                        esc.vouches -= v.bond as u128;
                        if dropped_after > dropped_before {
                            // Still held until the lock is over.
                            assert_eq!(
                                dropped_after - dropped_before,
                                v.bond as u128,
                                "{ctx}: held dropped bond"
                            );
                            esc.dropped += v.bond as u128;
                        } else {
                            *liquid.entry(v.voucher.clone()).or_default() += v.bond;
                        }
                        *counts.entry("unvouch").or_default() += 1;
                    }
                    Action::CreateHunt { amount, .. } => {
                        *liquid.get_mut(&from).unwrap() -= amount;
                        esc.hunts += *amount as u128;
                        hunt_ids.push(next_hunt);
                        *counts.entry("create_hunt").or_default() += 1;
                    }
                    Action::FundHunt { amount, .. } => {
                        *liquid.get_mut(&from).unwrap() -= amount;
                        esc.hunts += *amount as u128;
                        *counts.entry("fund_hunt").or_default() += 1;
                    }
                    Action::CancelHunt { .. } => {
                        let total: u64 = refunds.iter().map(|(_, v)| v).sum();
                        for (a, v) in &refunds {
                            *liquid.entry(a.clone()).or_default() += v;
                        }
                        esc.hunts -= total as u128;
                        *counts.entry("cancel_hunt").or_default() += 1;
                    }
                    Action::Transfer { to, amount } => {
                        *liquid.get_mut(&from).unwrap() -= amount;
                        *liquid.entry(to.clone()).or_default() += amount;
                    }
                    _ => unreachable!(),
                }
            } else {
                *counts.entry("failed").or_default() += 1;
            }

            let now = escrows(&sim.st);
            assert_eq!(now, esc, "{ctx}: escrows after {action:?} -> {r:?}");
            for (a, b) in &liquid {
                assert_eq!(
                    sim.st.account(a).balance,
                    *b,
                    "{ctx}: liquid balance of {a} after {action:?} -> {r:?}"
                );
            }
            assert_eq!(
                sim.st.account(&pool).balance,
                esc.pool,
                "{ctx}: pool balance"
            );
            assert_eq!(sim.st.burned, burned_model, "{ctx}: burned");
            assert_eq!(
                sim.st.supply,
                supply0 - (burned_model - burned0),
                "{ctx}: supply"
            );
            sim.audit(&ctx);

            if rng.chance(30) {
                let dropped_before: BTreeMap<String, u64> = sim
                    .st
                    .poc
                    .dropped_vouches
                    .iter()
                    .map(|(k, d)| (k.clone(), d.bond))
                    .collect();
                sim.block();
                // Epoch sweeps hand held dropped-vouch bonds back to their vouchers.
                for (key, bond) in &dropped_before {
                    let after = sim.st.poc.dropped_vouches.get(key).map_or(0, |d| d.bond);
                    if after < *bond {
                        let (_, voucher) = key.rsplit_once('/').unwrap();
                        *liquid.entry(voucher.to_string()).or_default() += bond - after;
                        esc.dropped -= (bond - after) as u128;
                        *counts.entry("swept").or_default() += 1;
                    }
                }
                let now = escrows(&sim.st);
                assert_eq!(
                    now, esc,
                    "{ctx}: escrows after block at height {}",
                    sim.height
                );
                for (a, b) in &liquid {
                    assert_eq!(
                        sim.st.account(a).balance,
                        *b,
                        "{ctx}: block changed liquid balance of {a}"
                    );
                }
                sim.audit(&ctx);
            }
        }
        println!("seed {seed}: {counts:?}");
        for k in [
            "fund_pool",
            "join_jury",
            "leave_jury",
            "vouch",
            "unvouch",
            "create_hunt",
            "cancel_hunt",
            "failed",
        ] {
            assert!(
                counts.get(k).copied().unwrap_or(0) > 3,
                "seed {seed}: thin coverage of {k}: {counts:?}"
            );
        }
    }
}

// ================================================================================================
// 5. Name registry and journal rollback
// ================================================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
struct ModelName {
    owner: String,
    expires_at: u64,
    offered_to: Option<String>,
}

#[test]
fn name_registry_follows_a_model_through_expiry_offers_and_transfers() {
    let users: Vec<Keys> = (70..76).map(keys).collect();
    let names = [
        "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf",
    ];
    for seed in [2u64, 13, 64] {
        let mut rng = Rng::new(seed);
        let mut sim = Sim::new(Setup {
            accounts: users.iter().map(|k| (k.address(), 5_000 * FANG)).collect(),
            // Short registrations so expiry and grace happen within the run.
            params: vec![("name_registration_blocks", 40), ("name_grace_blocks", 15)],
            contribution: false,
            soul: vec![],
        });
        let reg = sim.st.chain_params.name_registration_blocks;
        let grace = sim.st.chain_params.name_grace_blocks;
        let mut model: BTreeMap<String, ModelName> = BTreeMap::new();
        let mut counts = BTreeMap::<&str, u32>::new();

        for step in 0..900 {
            let ctx = format!("seed {seed} step {step}");
            let k = &users[rng.range(users.len())];
            let from = k.address();
            let name = names[rng.range(names.len())].to_string();
            let target = users[rng.range(users.len())].address();
            let h = sim.height;
            let action = match rng.range(10) {
                0..=3 => Action::RegisterName {
                    name: if rng.chance(20) {
                        format!("{}.boo", name.to_uppercase())
                    } else {
                        name.clone()
                    },
                },
                4 | 5 => Action::TransferName {
                    name: name.clone(),
                    to: if rng.chance(30) {
                        from.clone()
                    } else {
                        target.clone()
                    },
                },
                6 => Action::ReleaseName { name: name.clone() },
                7 => Action::RenewName {
                    name: name.clone(),
                    years: rng.range_u64(0, 3) as u8,
                },
                _ => Action::Transfer {
                    to: format!("{name}.boo"),
                    amount: rng.range_u64(1, 5 * FANG),
                },
            };

            // Model prediction.
            let live = |m: &BTreeMap<String, ModelName>, n: &str| {
                m.get(n).is_some_and(|r| h <= r.expires_at)
            };
            let prediction: Result<Box<dyn Fn(&mut BTreeMap<String, ModelName>)>, ()> =
                match &action {
                    Action::RegisterName { .. } => match model.get(&name) {
                        Some(r) if h <= r.expires_at.saturating_add(grace) => Err(()),
                        _ => {
                            let owner = from.clone();
                            let name = name.clone();
                            Ok(Box::new(move |m| {
                                m.insert(
                                    name.clone(),
                                    ModelName {
                                        owner: owner.clone(),
                                        expires_at: h + reg,
                                        offered_to: None,
                                    },
                                );
                            }))
                        }
                    },
                    Action::TransferName { to, .. } => {
                        let rec = model.get(&name).cloned();
                        match rec {
                            Some(r)
                                if r.owner != from
                                    && r.offered_to.as_deref() == Some(from.as_str())
                                    && *to == from
                                    && h <= r.expires_at =>
                            {
                                let me = from.clone();
                                let name = name.clone();
                                Ok(Box::new(move |m| {
                                    let r = m.get_mut(&name).unwrap();
                                    r.owner = me.clone();
                                    r.offered_to = None;
                                }))
                            }
                            Some(r)
                                if r.owner == from
                                    && h <= r.expires_at
                                    && !(*to == from && r.offered_to.is_none()) =>
                            {
                                let to = to.clone();
                                let me = from.clone();
                                let name = name.clone();
                                Ok(Box::new(move |m| {
                                    m.get_mut(&name).unwrap().offered_to =
                                        (to != me).then(|| to.clone());
                                }))
                            }
                            _ => Err(()),
                        }
                    }
                    Action::ReleaseName { .. } => match model.get(&name) {
                        Some(r) if r.owner == from => {
                            let name = name.clone();
                            Ok(Box::new(move |m| {
                                m.remove(&name);
                            }))
                        }
                        _ => Err(()),
                    },
                    Action::RenewName { years, .. } => match model.get(&name) {
                        Some(r)
                            if r.owner == from
                                && (1..=2).contains(years)
                                && h <= r.expires_at.saturating_add(grace)
                                && sim.st.names.contains_key(&name) =>
                        {
                            let y = *years as u64;
                            let name = name.clone();
                            Ok(Box::new(move |m| {
                                m.get_mut(&name).unwrap().expires_at += y * reg;
                            }))
                        }
                        _ => Err(()),
                    },
                    Action::Transfer { to, .. } => {
                        let n = to.strip_suffix(".boo").unwrap();
                        if live(&model, n) {
                            Ok(Box::new(|_| {}))
                        } else {
                            Err(())
                        }
                    }
                    _ => unreachable!(),
                };

            let tx = sim.tx(k, action.clone(), 0);
            let r = sim.apply(&tx);
            match (&r, prediction) {
                (Ok(Outcome::Applied), Ok(update)) => {
                    update(&mut model);
                    *counts.entry("applied").or_default() += 1;
                }
                (Ok(Outcome::Failed(_)), Err(())) => *counts.entry("failed").or_default() += 1,
                (Err(e), Err(())) if matches!(action, Action::RenewName { years: 0, .. }) => {
                    *counts.entry("rejected").or_default() += 1;
                }
                (Err(e), _) => panic!("{ctx}: {action:?} not admitted: {e}"),
                (got, _) => panic!(
                    "{ctx}: {action:?} by {from} at height {h}: chain gave {got:?}, model disagrees; model {model:?}"
                ),
            }

            // The registry matches the model, ignoring names the sweep already removed (past grace).
            let chain: BTreeMap<String, ModelName> = sim
                .st
                .names
                .iter()
                .map(|(n, r): (&String, &NameRecord)| {
                    (
                        n.clone(),
                        ModelName {
                            owner: r.owner.clone(),
                            expires_at: r.expires_at,
                            offered_to: r.offered_to.clone(),
                        },
                    )
                })
                .collect();
            for (n, m) in &model {
                match chain.get(n) {
                    Some(c) => assert_eq!(c, m, "{ctx}: name {n}"),
                    None => assert!(
                        h > m.expires_at.saturating_add(grace),
                        "{ctx}: name {n} vanished before its grace ended"
                    ),
                }
            }
            for n in chain.keys() {
                assert!(
                    model.contains_key(n),
                    "{ctx}: chain holds unmodeled name {n}"
                );
            }
            // Resolution agrees with the model for every live name.
            for (n, m) in &model {
                let res = sim.st.resolve(&format!("{n}.boo"));
                if h <= m.expires_at && chain.contains_key(n) {
                    assert_eq!(
                        res.as_deref().ok(),
                        Some(m.owner.as_str()),
                        "{ctx}: resolve {n}"
                    );
                } else if chain.contains_key(n) {
                    assert!(res.is_err(), "{ctx}: expired {n} still resolves");
                }
            }
            sim.audit(&ctx);

            if rng.chance(25) {
                sim.block();
                sim.audit(&ctx);
            }
        }
        println!("seed {seed}: {counts:?}, names left {}", model.len());
        assert!(
            counts.get("applied").copied().unwrap_or(0) > 100
                && counts.get("failed").copied().unwrap_or(0) > 50,
            "seed {seed}: thin coverage {counts:?}"
        );
    }
}

/// Applies a tx with a journal and rolls it back: the state must be exactly as before.
fn apply_and_rollback(sim: &mut Sim, tx: &Tx, mode: crate::chain::ApplyMode) {
    let before = records(&sim.st);
    let root = sim.st.full_root();
    let p = sim.proposer();
    let mut j = Journal::default();
    let _ = sim.st.apply_j(&mut j, tx, CHAIN, &p, sim.height, mode);
    sim.st.rollback(j);
    assert_eq!(
        records(&sim.st),
        before,
        "rollback after {:?} left a different state",
        tx.action
    );
    assert_eq!(
        sim.st.full_root(),
        root,
        "rollback after {:?} changed the root",
        tx.action
    );
}

#[test]
fn journal_rollback_restores_the_exact_prior_state() {
    let users: Vec<Keys> = (80..86).map(keys).collect();
    let validators: Vec<String> = (0..4u8).map(|i| keys(i + 1).address()).collect();
    for seed in [4u64, 17, 88] {
        let mut rng = Rng::new(seed);
        let mut sim = Sim::new(Setup {
            accounts: users.iter().map(|k| (k.address(), 20_000 * FANG)).collect(),
            params: vec![],
            contribution: true,
            soul: users.iter().map(|k| k.address()).collect(),
        });
        let mut checked = 0u32;
        for step in 0..400 {
            let k = &users[rng.range(users.len())];
            let v = validators[rng.range(validators.len())].clone();
            let action = match rng.range(12) {
                0 => Action::Transfer {
                    to: users[rng.range(users.len())].address(),
                    amount: rng.range_u64(0, 30_000 * FANG),
                },
                1 => Action::Transfer {
                    to: keys(200 + (step % 50) as u8).address(),
                    amount: rng.range_u64(0, 2 * FANG),
                },
                2 => Action::RegisterName {
                    name: format!("roll{}", rng.range(5)),
                },
                3 => Action::Delegate {
                    validator: v,
                    amount: rng.range_u64(0, 2_000 * FANG),
                },
                4 => Action::Undelegate {
                    validator: v,
                    shares: 0,
                    amount: rng.range_u64(0, 500 * FANG),
                },
                5 => Action::WithdrawUnbonded {},
                6 => Action::FundPool {
                    amount: rng.range_u64(0, 100 * FANG),
                },
                7 => Action::JoinJury { bond: JUROR_BOND },
                8 => Action::LeaveJury {},
                9 => Action::CreateHunt {
                    repo: "jackdishman/blockula".into(),
                    issue: step as u64 + 1,
                    amount: MIN_HUNT,
                    expires_at: sim.height + 5,
                    title: "rollback".into(),
                },
                10 => Action::Vouch {
                    account: users[rng.range(users.len())].address(),
                },
                _ => Action::Transfer {
                    to: "nobody.boo".into(),
                    amount: FANG,
                },
            };
            let mut tx = sim.tx(
                k,
                action,
                if rng.chance(30) {
                    rng.range_u64(1, 400)
                } else {
                    0
                },
            );
            if rng.chance(15) {
                tx.nonce += 1;
            }
            let mode = if rng.chance(50) {
                crate::chain::ApplyMode::Block
            } else {
                crate::chain::ApplyMode::Mempool
            };
            apply_and_rollback(&mut sim, &tx, mode);
            checked += 1;

            // Sometimes commit the tx for real so later rollbacks start from richer states.
            if rng.chance(60) {
                let _ = sim.apply(&tx);
            }
            if rng.chance(30) {
                sim.block();
            }
            sim.audit(&format!("seed {seed} step {step}"));
        }
        println!("seed {seed}: {checked} rollbacks restored the state");
    }
}
