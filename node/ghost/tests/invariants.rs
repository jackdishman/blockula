//! Standalone randomized invariant and stateful shielded-pool test suite for `blockula-ghost`.
//!
//! Covers:
//! 1. Poseidon2 commitment tree (`Frontier` vs `FullTree`, `MerklePath` soundness, strict
//!    canonical `Frontier` binary codec, and `RootHistory` FIFO window eviction).
//! 2. Key derivation determinism, strict byte codecs for `FullViewingKey` / `IncomingViewingKey`
//!    / `Address`, note commitment & position-bound "faerie gold" nullifier uniqueness, and
//!    `Debug` secret redaction.
//! 3. ML-KEM-768 + XChaCha20-Poly1305 note encryption, `TrialDecryptor` / incoming / outgoing
//!    equivalence, tampering rejection, and `dummy_output` undecryptability.
//! 4. Action witness & constraint boundaries (`check_witness`, `ValueBalance` limits, duplicate
//!    nullifiers, wrong owner/anchor/path, non-zero dummy spends).
//! 5. Stateful multi-actor shielded pool simulation with real Plonky3 STARK proofs: exact FANG
//!    drop conservation, historical-anchor spending, faerie-gold duplicate-commitment spending,
//!    wallet rescan equivalence, double-spend / expired-anchor rejection, and cross-action
//!    `PublicInputs` binding.

use std::collections::{BTreeMap, HashSet};

use blockula_ghost::circuit::{check_witness, prove_with_seed};
use blockula_ghost::encryption::{
    ENC_CIPHERTEXT_BYTES, MEMO_BYTES, OUT_CIPHERTEXT_BYTES, WrongRecipient,
};
use blockula_ghost::field::{DIGEST_BYTES, P, ZERO_DIGEST, digest_to_bytes, xof_to_digest};
use blockula_ghost::keys::{ADDRESS_BYTES, KEY_VERSION};
use blockula_ghost::tree::{CAPACITY, DEPTH, TreeFull};
use blockula_ghost::*;
use rand::rngs::StdRng;
use rand::{Rng, RngExt, SeedableRng};

fn rand_bytes32(rng: &mut StdRng) -> [u8; 32] {
    let mut b = [0u8; 32];
    rng.fill_bytes(&mut b);
    b
}

fn rand_digest(rng: &mut StdRng, tag: &str) -> Digest {
    let b = rand_bytes32(rng);
    xof_to_digest(tag, &b)
}

fn rand_memo(rng: &mut StdRng) -> [u8; MEMO_BYTES] {
    let mut memo = [0u8; MEMO_BYTES];
    rng.fill_bytes(&mut memo);
    memo
}

// ================================================================================================
// 1. Poseidon2 Commitment Tree, MerklePath Soundness, Frontier Codec & RootHistory Invariants
// ================================================================================================

#[test]
fn commitment_tree_frontier_fulltree_merkle_and_codec_invariants() {
    // 260 leaves crosses power-of-two carry cascades at 1, 2, 4, 8, 16, 32, 64, 128, and 256.
    const LEAVES: u32 = 260;

    for seed in [11u64, 29, 97] {
        let mut rng = StdRng::seed_from_u64(seed);
        let mut frontier = Frontier::new();
        let mut full = FullTree::new();
        let mut leaves = Vec::with_capacity(LEAVES as usize);

        assert_eq!(frontier.size(), 0);
        assert_eq!(full.size(), 0);
        assert_eq!(frontier.root(), full.root());
        assert_eq!(
            Frontier::from_bytes(&frontier.to_bytes()),
            Some(frontier.clone())
        );

        let mut prev_root = frontier.root();

        for expected_pos in 0..LEAVES {
            let leaf = rand_digest(&mut rng, "blockula ghost test leaf");
            let cloned_before = frontier.clone();
            let root_before = cloned_before.root();

            let f_pos = frontier.append(leaf).expect("below capacity");
            let t_pos = full.append(leaf).expect("below capacity");
            assert_eq!(f_pos, expected_pos);
            assert_eq!(t_pos, expected_pos);
            assert_eq!(frontier.size(), u64::from(expected_pos) + 1);
            assert_eq!(full.size(), frontier.size());

            // Clone isolation: mutating `frontier` never affects earlier clones.
            assert_eq!(cloned_before.size(), u64::from(expected_pos));
            assert_eq!(cloned_before.root(), root_before);

            let current_root = frontier.root();
            assert_eq!(
                current_root,
                full.root(),
                "Frontier and FullTree diverged at pos {expected_pos}"
            );
            assert_ne!(
                current_root, prev_root,
                "appending a random leaf must advance the root"
            );

            // Strict Frontier binary codec round-trip.
            let encoded = frontier.to_bytes();
            assert_eq!(encoded.len(), Frontier::BYTES);
            assert_eq!(Frontier::from_bytes(&encoded), Some(frontier.clone()));

            // Verify cleared branch slots are strictly rejected if non-zero.
            let size = frontier.size();
            let fake_digest = digest_to_bytes(&leaf);
            for h in 0..=DEPTH {
                if (size >> h) & 1 == 0 {
                    let mut bad = encoded.clone();
                    let off = 8 + h * DIGEST_BYTES;
                    bad[off..off + DIGEST_BYTES].copy_from_slice(&fake_digest);
                    assert_eq!(
                        Frontier::from_bytes(&bad),
                        None,
                        "non-zero cleared slot at height {h} for size {size} must be rejected"
                    );
                } else {
                    // Active slot with non-canonical field element P must be rejected.
                    let mut bad = encoded.clone();
                    let off = 8 + h * DIGEST_BYTES;
                    bad[off..off + 4].copy_from_slice(&P.to_le_bytes());
                    assert_eq!(
                        Frontier::from_bytes(&bad),
                        None,
                        "non-canonical field element at height {h} for size {size} must be rejected"
                    );
                }
            }

            leaves.push(leaf);

            // Check MerklePaths exhaustively for the first 32 leaves, and at power-of-two
            // boundaries plus random indices afterward.
            let check_all = expected_pos < 32
                || (expected_pos + 1).is_power_of_two()
                || expected_pos == LEAVES - 1;
            let indices: Vec<u32> = if check_all {
                if expected_pos < 32 {
                    (0..=expected_pos).collect()
                } else {
                    vec![
                        0,
                        1,
                        expected_pos / 2,
                        expected_pos.saturating_sub(1),
                        expected_pos,
                    ]
                }
            } else {
                vec![expected_pos, rng.random_range(0..=expected_pos)]
            };

            for idx in indices {
                let path = full.path(idx).expect("leaf exists");
                assert_eq!(path.position, idx);
                assert_eq!(path.root(&leaves[idx as usize]), current_root);
                assert_ne!(path.root(&leaves[idx as usize]), prev_root);

                // Wrong leaf fails against current root.
                let wrong_leaf = rand_digest(&mut rng, "blockula ghost wrong leaf");
                assert_ne!(path.root(&wrong_leaf), current_root);

                // Flipping any position bit changes the computed root.
                if idx == expected_pos {
                    for bit in 0..DEPTH {
                        let mut bad_pos = path.clone();
                        bad_pos.position ^= 1u32 << bit;
                        assert_ne!(bad_pos.root(&leaves[idx as usize]), current_root);
                    }
                    // Tampering any sibling changes the computed root.
                    let tamper_h = rng.random_range(0..DEPTH);
                    let mut bad_sib = path.clone();
                    bad_sib.siblings[tamper_h] = wrong_leaf;
                    assert_ne!(bad_sib.root(&leaves[idx as usize]), current_root);
                }
            }

            // Out-of-bounds path request returns None.
            assert!(full.path(expected_pos + 1).is_none());

            prev_root = current_root;
        }
    }

    // Frontier boundary encodings: wrong length, size > CAPACITY, and full tree (size == CAPACITY).
    let empty_bytes = Frontier::new().to_bytes();
    assert_eq!(
        Frontier::from_bytes(&empty_bytes[..empty_bytes.len() - 1]),
        None
    );
    let mut extended = empty_bytes.clone();
    extended.push(0);
    assert_eq!(Frontier::from_bytes(&extended), None);

    for bad_size in [CAPACITY + 1, u64::MAX] {
        let mut bytes = vec![0u8; Frontier::BYTES];
        bytes[..8].copy_from_slice(&bad_size.to_le_bytes());
        assert_eq!(Frontier::from_bytes(&bytes), None);
    }

    // Valid full-tree frontier: size == CAPACITY, slots 0..DEPTH zero, slot DEPTH canonical.
    let mut rng = StdRng::seed_from_u64(4242);
    let synthetic_root = rand_digest(&mut rng, "blockula ghost full root");
    let mut full_bytes = vec![0u8; Frontier::BYTES];
    full_bytes[..8].copy_from_slice(&CAPACITY.to_le_bytes());
    let root_off = 8 + DEPTH * DIGEST_BYTES;
    full_bytes[root_off..root_off + DIGEST_BYTES]
        .copy_from_slice(&digest_to_bytes(&synthetic_root));
    let mut full_frontier = Frontier::from_bytes(&full_bytes).expect("valid full frontier");
    assert_eq!(full_frontier.size(), CAPACITY);
    assert_eq!(full_frontier.root(), synthetic_root);
    assert_eq!(full_frontier.append(synthetic_root), Err(TreeFull));

    // Full-tree frontier with non-zero lower slot is rejected.
    full_bytes[8..8 + DIGEST_BYTES].copy_from_slice(&digest_to_bytes(&synthetic_root));
    assert_eq!(Frontier::from_bytes(&full_bytes), None);

    // RootHistory FIFO window invariants across edge windows (0 clamps to 1, plus 1, 4, 16).
    for window in [0usize, 1, 4, 16] {
        let effective = window.max(1);
        let mut history = RootHistory::new(window);
        let mut pushed = Vec::new();
        for i in 0..(effective * 3 + 5) {
            let r = rand_digest(&mut rng, &format!("blockula ghost root {i}"));
            history.push(r);
            pushed.push(r);

            let start = pushed.len().saturating_sub(effective);
            let expected_slice = &pushed[start..];
            let actual: Vec<Digest> = history.roots().copied().collect();
            assert_eq!(actual, expected_slice);

            for old in &pushed[..start] {
                assert!(!history.contains(old), "evicted root must not be present");
            }
            for live in expected_slice {
                assert!(history.contains(live), "live root must be present");
            }
        }
    }
}

// ================================================================================================
// 2. Key Derivation, Strict Byte Codecs, Faerie-Gold Nullifiers & Debug Redaction
// ================================================================================================

#[test]
fn key_derivation_codecs_faerie_gold_nullifiers_and_redaction() {
    let mut rng = StdRng::seed_from_u64(0xB10C_01A2);
    let mut seen_owners = HashSet::new();
    let mut seen_nullifiers = HashSet::new();

    for _ in 0..24 {
        let seed = rand_bytes32(&mut rng);
        let sk1 = SpendingKey::from_seed(seed);
        let sk2 = SpendingKey::from_seed(seed);
        assert_eq!(sk1.seed(), seed);
        assert_eq!(sk1.sk(), sk2.sk());

        let fvk = sk1.full_viewing_key();
        let ivk = fvk.incoming();
        let ovk = fvk.outgoing();
        let addr = sk1.address();

        // Owner consistency across every derivation path.
        assert_eq!(SpendingKey::owner_of(&sk1.sk()), fvk.owner());
        assert_eq!(fvk.owner(), ivk.owner());
        assert_eq!(ivk.owner(), addr.owner());
        assert_eq!(fvk.address(), addr);
        assert_eq!(ivk.address(), addr);
        assert!(
            seen_owners.insert(addr.owner()),
            "distinct seeds must yield distinct owners"
        );

        // FullViewingKey strict codec round-trip + tampering rejection.
        let fvk_bytes = fvk.to_bytes();
        assert_eq!(FullViewingKey::from_bytes(&fvk_bytes), Some(fvk.clone()));
        assert_eq!(
            FullViewingKey::from_bytes(&fvk_bytes[..fvk_bytes.len() - 1]),
            None
        );
        for bad_ver in [0u8, KEY_VERSION.wrapping_add(1), 255] {
            let mut bad = fvk_bytes;
            bad[0] = bad_ver;
            assert_eq!(FullViewingKey::from_bytes(&bad), None);
        }
        // Non-canonical ak and nk are rejected.
        for off in [1usize, 33] {
            let mut bad = fvk_bytes;
            bad[off..off + 4].copy_from_slice(&P.to_le_bytes());
            assert_eq!(FullViewingKey::from_bytes(&bad), None);
        }

        // IncomingViewingKey strict codec round-trip + tampering rejection.
        let ivk_bytes = ivk.to_bytes();
        assert_eq!(
            IncomingViewingKey::from_bytes(&ivk_bytes),
            Some(ivk.clone())
        );
        assert_eq!(
            IncomingViewingKey::from_bytes(&ivk_bytes[..ivk_bytes.len() - 1]),
            None
        );
        let mut bad_ivk = ivk_bytes;
        bad_ivk[0] = KEY_VERSION.wrapping_add(1);
        assert_eq!(IncomingViewingKey::from_bytes(&bad_ivk), None);
        let mut bad_ivk_owner = ivk_bytes;
        bad_ivk_owner[1..5].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(IncomingViewingKey::from_bytes(&bad_ivk_owner), None);

        // Address strict codec round-trip + FIPS 203 ML-KEM-768 validation.
        let addr_bytes = addr.to_bytes();
        assert_eq!(addr_bytes.len(), ADDRESS_BYTES);
        assert_eq!(Address::from_bytes(&addr_bytes), Some(addr.clone()));
        assert_eq!(Address::from_bytes(&addr_bytes[..ADDRESS_BYTES - 1]), None);
        // Non-canonical owner rejected.
        let mut bad_addr = addr_bytes;
        bad_addr[0..4].copy_from_slice(&P.to_le_bytes());
        assert_eq!(Address::from_bytes(&bad_addr), None);
        // Non-canonical ML-KEM-768 12-bit coefficient (0xFFF = 4095 >= 3329) rejected.
        let mut bad_ek = addr_bytes;
        bad_ek[DIGEST_BYTES] = 0xFF;
        bad_ek[DIGEST_BYTES + 1] = 0xFF;
        assert_eq!(Address::from_bytes(&bad_ek), None);

        // Note commitment sensitivity & faerie-gold position-bound nullifiers.
        let value = rng.random::<u64>();
        let rseed = rand_bytes32(&mut rng);
        let note = Note {
            value,
            owner: addr.owner(),
            rseed,
        };
        let cm = note.commitment();

        let note_diff_val = Note {
            value: value.wrapping_add(1),
            ..note
        };
        assert_ne!(note_diff_val.commitment(), cm);

        let mut rseed2 = rseed;
        rseed2[0] ^= 1;
        let note_diff_rseed = Note {
            rseed: rseed2,
            ..note
        };
        assert_ne!(note_diff_rseed.commitment(), cm);

        // Same commitment at distinct positions (faerie gold) must yield distinct nullifiers.
        let positions = [0u32, 1, 0xFFFF, 0x1_0000, u32::MAX - 1, u32::MAX];
        for pos in positions {
            let nf = nullifier(&fvk.nk(), &cm, pos);
            assert!(
                seen_nullifiers.insert(nf),
                "nullifier collision for identical cm at position {pos}"
            );
        }

        // Debug redaction: secret material must never appear in {:?}.
        let secret_note = Note {
            value: 987_654_321,
            owner: addr.owner(),
            rseed: [0xAB; 32],
        };
        let dummy_path = MerklePath {
            position: 777_777,
            siblings: [ZERO_DIGEST; DEPTH],
        };
        let spend_w = SpendWitness::new(&sk1, secret_note, dummy_path.clone());
        let action_w = ActionWitness {
            spends: [spend_w.clone(), SpendWitness::dummy(&mut rng)],
            outputs: [secret_note, secret_note],
            anchor: ZERO_DIGEST,
            sighash: [0xCD; 32],
        };

        assert_eq!(format!("{sk1:?}"), "SpendingKey(..)");
        assert_eq!(format!("{fvk:?}"), "FullViewingKey(..)");
        assert_eq!(format!("{ivk:?}"), "IncomingViewingKey(..)");
        assert_eq!(format!("{ovk:?}"), "OutgoingViewingKey(..)");
        assert_eq!(format!("{secret_note:?}"), "Note(..)");
        assert_eq!(format!("{dummy_path:?}"), "MerklePath(..)");
        let sw_dbg = format!("{spend_w:?}");
        assert!(!sw_dbg.contains("987654321") && !sw_dbg.contains("777777"));
        let aw_dbg = format!("{action_w:?}");
        assert!(!aw_dbg.contains("987654321") && !aw_dbg.contains("777777"));
    }
}

// ================================================================================================
// 3. ML-KEM-768 + XChaCha20-Poly1305 Note Encryption & TrialDecryptor Invariants
// ================================================================================================

#[test]
fn note_encryption_trial_decryptor_and_tampering_invariants() {
    let mut rng = StdRng::seed_from_u64(0xE4C0_DE55);
    let edge_values = [0u64, 1, 42, 1_000_000_000, u64::MAX - 1, u64::MAX];

    for round in 0..24usize {
        let sender = SpendingKey::from_seed(rand_bytes32(&mut rng));
        let recipient = SpendingKey::from_seed(rand_bytes32(&mut rng));
        let outsider = SpendingKey::from_seed(rand_bytes32(&mut rng));

        let sender_ovk = sender.full_viewing_key().outgoing();
        let recipient_ivk = recipient.full_viewing_key().incoming();
        let recipient_addr = recipient.address();
        let outsider_ivk = outsider.full_viewing_key().incoming();
        let outsider_ovk = outsider.full_viewing_key().outgoing();

        let recipient_scanner = TrialDecryptor::new(&recipient_ivk);
        let outsider_scanner = TrialDecryptor::new(&outsider_ivk);

        let value = if round < edge_values.len() {
            edge_values[round]
        } else {
            rng.random::<u64>()
        };
        let note = Note {
            value,
            owner: recipient_addr.owner(),
            rseed: rand_bytes32(&mut rng),
        };
        let memo = rand_memo(&mut rng);
        let cm = note.commitment();

        // Mismatched recipient address is rejected before encryption.
        assert_eq!(
            encrypt_note(
                &note,
                &outsider.address(),
                &memo,
                Some(&sender_ovk),
                &mut rng
            ),
            Err(WrongRecipient)
        );

        let enc = encrypt_note(&note, &recipient_addr, &memo, Some(&sender_ovk), &mut rng)
            .expect("matching recipient");
        assert_eq!(enc.enc.len(), ENC_CIPHERTEXT_BYTES);
        assert_eq!(enc.out.len(), OUT_CIPHERTEXT_BYTES);

        // Incoming decryption via both TrialDecryptor and one-shot helper must agree.
        let dec_trial = recipient_scanner
            .try_decrypt(&cm, &enc.enc)
            .expect("recipient trial decrypt");
        let dec_one =
            try_decrypt_incoming(&recipient_ivk, &cm, &enc.enc).expect("recipient one-shot");
        assert_eq!(dec_trial.note, note);
        assert_eq!(dec_trial.memo, memo);
        assert_eq!(dec_one.note, note);
        assert_eq!(dec_one.memo, memo);

        // Outgoing recovery with sender's OVK succeeds; outsider fails on both incoming & outgoing.
        let dec_out =
            try_decrypt_outgoing(&sender_ovk, &cm, &enc.enc, &enc.out).expect("sender outgoing");
        assert_eq!(dec_out.note, note);
        assert_eq!(dec_out.memo, memo);
        assert!(outsider_scanner.try_decrypt(&cm, &enc.enc).is_none());
        assert!(try_decrypt_outgoing(&outsider_ovk, &cm, &enc.enc, &enc.out).is_none());

        // Wrong commitment fails AAD / commitment check for both incoming and outgoing.
        let wrong_cm = rand_digest(&mut rng, "blockula ghost wrong cm");
        assert!(recipient_scanner.try_decrypt(&wrong_cm, &enc.enc).is_none());
        assert!(try_decrypt_outgoing(&sender_ovk, &wrong_cm, &enc.enc, &enc.out).is_none());

        // Single-byte flips across KEM ciphertext, AEAD body, and tag must fail cleanly.
        for pos in [0usize, 500, 1088, enc.enc.len() - 1] {
            let mut tampered = enc.enc.clone();
            tampered[pos] ^= 0x01;
            assert!(recipient_scanner.try_decrypt(&cm, &tampered).is_none());
            assert!(try_decrypt_outgoing(&sender_ovk, &cm, &tampered, &enc.out).is_none());
        }
        for pos in [0usize, enc.out.len() / 2, enc.out.len() - 1] {
            let mut tampered = enc.out.clone();
            tampered[pos] ^= 0x80;
            assert!(try_decrypt_outgoing(&sender_ovk, &cm, &enc.enc, &tampered).is_none());
        }

        // Truncated / extended ciphertexts fail cleanly without panicking.
        assert!(
            recipient_scanner
                .try_decrypt(&cm, &enc.enc[..enc.enc.len() - 1])
                .is_none()
        );
        assert!(
            try_decrypt_outgoing(&sender_ovk, &cm, &enc.enc, &enc.out[..enc.out.len() - 1])
                .is_none()
        );

        // Encryption with ovk = None: incoming still works, outgoing fails for sender.
        let no_ovk = encrypt_note(&note, &recipient_addr, &memo, None, &mut rng).expect("no ovk");
        assert_eq!(
            recipient_scanner
                .try_decrypt(&cm, &no_ovk.enc)
                .expect("incoming")
                .note,
            note
        );
        assert!(try_decrypt_outgoing(&sender_ovk, &cm, &no_ovk.enc, &no_ovk.out).is_none());

        // dummy_output is zero-valued, properly sized, and undecryptable by real keys.
        let (dummy_note, dummy_enc) = dummy_output(&mut rng);
        assert_eq!(dummy_note.value, 0);
        assert_eq!(dummy_enc.enc.len(), ENC_CIPHERTEXT_BYTES);
        assert_eq!(dummy_enc.out.len(), OUT_CIPHERTEXT_BYTES);
        let dcm = dummy_note.commitment();
        assert!(
            recipient_scanner
                .try_decrypt(&dcm, &dummy_enc.enc)
                .is_none()
        );
        assert!(outsider_scanner.try_decrypt(&dcm, &dummy_enc.enc).is_none());
        assert!(try_decrypt_outgoing(&sender_ovk, &dcm, &dummy_enc.enc, &dummy_enc.out).is_none());
    }
}

// ================================================================================================
// 4. Action Witness & Constraint Boundary Invariants (check_witness)
// ================================================================================================

#[test]
fn action_witness_constraint_boundary_invariants() {
    // ValueBalance range boundaries: exact [-u64::MAX, +u64::MAX].
    let max_i128 = i128::from(u64::MAX);
    assert_eq!(
        ValueBalance::new(0).map(|v| (v.is_negative(), v.magnitude(), v.value())),
        Some((false, 0, 0))
    );
    assert_eq!(
        ValueBalance::new(max_i128).map(|v| (v.is_negative(), v.magnitude(), v.value())),
        Some((false, u64::MAX, max_i128))
    );
    assert_eq!(
        ValueBalance::new(-max_i128).map(|v| (v.is_negative(), v.magnitude(), v.value())),
        Some((true, u64::MAX, -max_i128))
    );
    assert!(ValueBalance::new(max_i128 + 1).is_none());
    assert!(ValueBalance::new(-max_i128 - 1).is_none());

    let mut rng = StdRng::seed_from_u64(0xC4EC_C001);
    let alice = SpendingKey::from_seed(rand_bytes32(&mut rng));
    let bob = SpendingKey::from_seed(rand_bytes32(&mut rng));
    let alice_owner = alice.address().owner();
    let bob_owner = bob.address().owner();

    let mut tree = FullTree::new();
    let n0 = Note {
        value: u64::MAX,
        owner: alice_owner,
        rseed: rand_bytes32(&mut rng),
    };
    let n1 = Note {
        value: 1,
        owner: alice_owner,
        rseed: rand_bytes32(&mut rng),
    };
    let n2 = Note {
        value: 500,
        owner: alice_owner,
        rseed: rand_bytes32(&mut rng),
    };
    let p0 = tree.append(n0.commitment()).unwrap();
    let p1 = tree.append(n1.commitment()).unwrap();
    let p2 = tree.append(n2.commitment()).unwrap();
    let anchor = tree.root();

    // Exact -u64::MAX shield succeeds.
    let w_max_shield = ActionWitness {
        spends: [SpendWitness::dummy(&mut rng), SpendWitness::dummy(&mut rng)],
        outputs: [
            Note {
                value: u64::MAX,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
            Note {
                value: 0,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
        ],
        anchor,
        sighash: rand_bytes32(&mut rng),
    };
    let pub_shield = check_witness(&w_max_shield).expect("-u64::MAX shield is in range");
    assert_eq!(pub_shield.value_balance.value(), -max_i128);

    // Shielding u64::MAX + 1 overflows ValueBalance.
    let w_over_shield = ActionWitness {
        spends: [SpendWitness::dummy(&mut rng), SpendWitness::dummy(&mut rng)],
        outputs: [
            Note {
                value: u64::MAX,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
            Note {
                value: 1,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
        ],
        anchor,
        sighash: rand_bytes32(&mut rng),
    };
    assert_eq!(
        check_witness(&w_over_shield),
        Err(ProveError::ValueBalanceOutOfRange)
    );

    // Unshielding u64::MAX + 1 overflows ValueBalance.
    let w_over_unshield = ActionWitness {
        spends: [
            SpendWitness::new(&alice, n0, tree.path(p0).unwrap()),
            SpendWitness::new(&alice, n1, tree.path(p1).unwrap()),
        ],
        outputs: [
            Note {
                value: 0,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
            Note {
                value: 0,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
        ],
        anchor,
        sighash: rand_bytes32(&mut rng),
    };
    assert_eq!(
        check_witness(&w_over_unshield),
        Err(ProveError::ValueBalanceOutOfRange)
    );

    // Spending the same note twice in one action fails with DuplicateNullifier.
    let dup_spend = SpendWitness::new(&alice, n2, tree.path(p2).unwrap());
    let w_dup = ActionWitness {
        spends: [dup_spend.clone(), dup_spend],
        outputs: [
            Note {
                value: 500,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
            Note {
                value: 500,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
        ],
        anchor,
        sighash: rand_bytes32(&mut rng),
    };
    assert_eq!(check_witness(&w_dup), Err(ProveError::DuplicateNullifier));

    // Wrong spending key is rejected.
    let w_wrong_key = ActionWitness {
        spends: [
            SpendWitness::new(&bob, n2, tree.path(p2).unwrap()),
            SpendWitness::dummy(&mut rng),
        ],
        outputs: [
            Note {
                value: 500,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
            Note {
                value: 0,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
        ],
        anchor,
        sighash: rand_bytes32(&mut rng),
    };
    assert!(matches!(
        check_witness(&w_wrong_key),
        Err(ProveError::Unsatisfied(_))
    ));

    // Wrong anchor is rejected.
    let w_wrong_anchor = ActionWitness {
        spends: [
            SpendWitness::new(&alice, n2, tree.path(p2).unwrap()),
            SpendWitness::dummy(&mut rng),
        ],
        outputs: [
            Note {
                value: 500,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
            Note {
                value: 0,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
        ],
        anchor: rand_digest(&mut rng, "blockula ghost fake anchor"),
        sighash: rand_bytes32(&mut rng),
    };
    assert!(matches!(
        check_witness(&w_wrong_anchor),
        Err(ProveError::Unsatisfied(_))
    ));

    // Tampered MerklePath sibling is rejected.
    let mut bad_path = tree.path(p2).unwrap();
    bad_path.siblings[3] = rand_digest(&mut rng, "blockula ghost bad sibling");
    let w_bad_path = ActionWitness {
        spends: [
            SpendWitness::new(&alice, n2, bad_path),
            SpendWitness::dummy(&mut rng),
        ],
        outputs: [
            Note {
                value: 500,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
            Note {
                value: 0,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
        ],
        anchor,
        sighash: rand_bytes32(&mut rng),
    };
    assert!(matches!(
        check_witness(&w_bad_path),
        Err(ProveError::Unsatisfied(_))
    ));

    // Non-zero dummy spend is rejected.
    let mut bad_dummy = SpendWitness::dummy(&mut rng);
    bad_dummy.note.value = 1;
    let w_bad_dummy = ActionWitness {
        spends: [bad_dummy, SpendWitness::dummy(&mut rng)],
        outputs: [
            Note {
                value: 1,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
            Note {
                value: 0,
                owner: bob_owner,
                rseed: rand_bytes32(&mut rng),
            },
        ],
        anchor,
        sighash: rand_bytes32(&mut rng),
    };
    assert!(matches!(
        check_witness(&w_bad_dummy),
        Err(ProveError::Unsatisfied(_))
    ));
}

// ================================================================================================
// 5. Stateful Multi-Actor Shielded Pool Conservation & STARK Soundness Simulation
// ================================================================================================

#[derive(Clone)]
struct TrackedNote {
    position: u32,
    note: Note,
    cm: Digest,
    spent: bool,
}

struct Actor {
    sk: SpendingKey,
    fvk: FullViewingKey,
    ivk: IncomingViewingKey,
    ovk: OutgoingViewingKey,
    addr: Address,
    notes: Vec<TrackedNote>,
}

impl Actor {
    fn new(rng: &mut StdRng) -> Self {
        let sk = SpendingKey::from_seed(rand_bytes32(rng));
        let fvk = sk.full_viewing_key();
        let ivk = fvk.incoming();
        let ovk = fvk.outgoing();
        let addr = sk.address();
        Self {
            sk,
            fvk,
            ivk,
            ovk,
            addr,
            notes: Vec::new(),
        }
    }

    fn live_balance(&self) -> u128 {
        self.notes
            .iter()
            .filter(|n| !n.spent)
            .map(|n| u128::from(n.note.value))
            .sum()
    }

    fn live_indices(&self) -> Vec<usize> {
        self.notes
            .iter()
            .enumerate()
            .filter(|(_, n)| !n.spent)
            .map(|(i, _)| i)
            .collect()
    }
}

struct PoolNode {
    frontier: Frontier,
    tree: FullTree,
    roots: RootHistory,
    nullifiers: HashSet<Digest>,
    pool: u128,
    total_shielded: u128,
    total_unshielded: u128,
    outputs: Vec<(Digest, EncryptedNote)>,
}

impl PoolNode {
    fn new(window: usize) -> Self {
        let frontier = Frontier::new();
        let mut roots = RootHistory::new(window);
        roots.push(frontier.root());
        Self {
            frontier,
            tree: FullTree::new(),
            roots,
            nullifiers: HashSet::new(),
            pool: 0,
            total_shielded: 0,
            total_unshielded: 0,
            outputs: Vec::new(),
        }
    }

    fn apply(
        &mut self,
        public: &PublicInputs,
        proof: &[u8],
        enc: [EncryptedNote; 2],
    ) -> Result<[u32; 2], String> {
        verify(public, proof).map_err(|e| format!("verify failed: {e:?}"))?;
        if !self.roots.contains(&public.anchor) {
            return Err("unknown or expired anchor".into());
        }
        if public.nullifiers[0] == public.nullifiers[1] {
            return Err("duplicate nullifier in action".into());
        }
        for nf in &public.nullifiers {
            if self.nullifiers.contains(nf) {
                return Err("double spend".into());
            }
        }
        let vb = public.value_balance.value();
        let new_pool = if vb < 0 {
            self.pool
                .checked_add(vb.unsigned_abs())
                .ok_or("pool overflow")?
        } else {
            self.pool.checked_sub(vb as u128).ok_or("pool underflow")?
        };

        for nf in &public.nullifiers {
            self.nullifiers.insert(*nf);
        }
        let mut positions = [0u32; 2];
        for (i, (cm, e)) in public.commitments.iter().zip(enc).enumerate() {
            let p_f = self.frontier.append(*cm).map_err(|_| "frontier full")?;
            let p_t = self.tree.append(*cm).map_err(|_| "tree full")?;
            assert_eq!(p_f, p_t);
            positions[i] = p_f;
            self.outputs.push((*cm, e));
        }
        assert_eq!(self.frontier.root(), self.tree.root());
        self.roots.push(self.frontier.root());
        self.pool = new_pool;
        if vb < 0 {
            self.total_shielded += vb.unsigned_abs();
        } else {
            self.total_unshielded += vb as u128;
        }
        Ok(positions)
    }

    fn assert_invariants(&self, actors: &[Actor]) {
        assert_eq!(self.frontier.root(), self.tree.root());
        assert_eq!(self.pool, self.total_shielded - self.total_unshielded);
        let sum_live: u128 = actors.iter().map(Actor::live_balance).sum();
        assert_eq!(
            self.pool, sum_live,
            "pool balance diverged from sum of live notes"
        );

        let root = self.frontier.root();
        for actor in actors {
            for tn in actor.notes.iter().filter(|n| !n.spent) {
                let path = self
                    .tree
                    .path(tn.position)
                    .expect("live note must be in tree");
                assert_eq!(
                    path.root(&tn.cm),
                    root,
                    "live note path failed against current root"
                );
            }
        }
    }
}

#[test]
fn stateful_shielded_pool_conservation_and_stark_invariants() {
    let mut rng = StdRng::seed_from_u64(0xFA46_57A2);
    // Small anchor window (4) so we can test both historical-anchor spends and evicted-anchor rejection.
    let mut node = PoolNode::new(4);
    let mut actors = vec![
        Actor::new(&mut rng),
        Actor::new(&mut rng),
        Actor::new(&mut rng),
    ];
    let mut archived_actions: Vec<(PublicInputs, Vec<u8>, [EncryptedNote; 2])> = Vec::new();

    let empty_anchor = node.frontier.root();

    // Step 1: Shield into Alice (1000) and Bob (750) using a single 2-output shield action.
    {
        let n_alice = Note {
            value: 1_000,
            owner: actors[0].addr.owner(),
            rseed: rand_bytes32(&mut rng),
        };
        let n_bob = Note {
            value: 750,
            owner: actors[1].addr.owner(),
            rseed: rand_bytes32(&mut rng),
        };
        let e0 = encrypt_note(
            &n_alice,
            &actors[0].addr,
            &rand_memo(&mut rng),
            None,
            &mut rng,
        )
        .unwrap();
        let e1 = encrypt_note(
            &n_bob,
            &actors[1].addr,
            &rand_memo(&mut rng),
            None,
            &mut rng,
        )
        .unwrap();
        let w = ActionWitness {
            spends: [SpendWitness::dummy(&mut rng), SpendWitness::dummy(&mut rng)],
            outputs: [n_alice, n_bob],
            anchor: node.frontier.root(),
            sighash: rand_bytes32(&mut rng),
        };
        let (public, proof) = prove_with_seed(&w, [101u8; 32]).expect("prove shield 1");
        assert!(proof.len() <= MAX_PROOF_BYTES);
        let pos = node
            .apply(&public, &proof, [e0.clone(), e1.clone()])
            .expect("apply shield 1");
        actors[0].notes.push(TrackedNote {
            position: pos[0],
            note: n_alice,
            cm: n_alice.commitment(),
            spent: false,
        });
        actors[1].notes.push(TrackedNote {
            position: pos[1],
            note: n_bob,
            cm: n_bob.commitment(),
            spent: false,
        });
        archived_actions.push((public, proof, [e0, e1]));
        node.assert_invariants(&actors);
    }

    // Step 2: Faerie-gold shield — two IDENTICAL notes (same commitment!) to Alice in one action.
    // Position-bound nullifiers must allow Alice to spend both independently.
    let anchor_after_step_1 = node.frontier.root();
    {
        let dup_note = Note {
            value: 400,
            owner: actors[0].addr.owner(),
            rseed: rand_bytes32(&mut rng),
        };
        let e0 = encrypt_note(
            &dup_note,
            &actors[0].addr,
            &rand_memo(&mut rng),
            None,
            &mut rng,
        )
        .unwrap();
        let e1 = encrypt_note(
            &dup_note,
            &actors[0].addr,
            &rand_memo(&mut rng),
            None,
            &mut rng,
        )
        .unwrap();
        let w = ActionWitness {
            spends: [SpendWitness::dummy(&mut rng), SpendWitness::dummy(&mut rng)],
            outputs: [dup_note, dup_note],
            anchor: node.frontier.root(),
            sighash: rand_bytes32(&mut rng),
        };
        let (public, proof) = prove_with_seed(&w, [102u8; 32]).expect("prove faerie-gold shield");
        assert_eq!(public.commitments[0], public.commitments[1]);
        let pos = node
            .apply(&public, &proof, [e0.clone(), e1.clone()])
            .expect("apply faerie-gold");
        actors[0].notes.push(TrackedNote {
            position: pos[0],
            note: dup_note,
            cm: dup_note.commitment(),
            spent: false,
        });
        actors[0].notes.push(TrackedNote {
            position: pos[1],
            note: dup_note,
            cm: dup_note.commitment(),
            spent: false,
        });
        archived_actions.push((public, proof, [e0, e1]));
        node.assert_invariants(&actors);
    }

    // Step 3: Alice spends BOTH faerie-gold duplicate-commitment notes together in one private transfer
    // to Carol (650) with change back to Alice (150).
    {
        let idx_a = 1;
        let idx_b = 2;
        let sa = actors[0].notes[idx_a].clone();
        let sb = actors[0].notes[idx_b].clone();
        assert_eq!(sa.cm, sb.cm);
        assert_ne!(sa.position, sb.position);

        let out_carol = Note {
            value: 650,
            owner: actors[2].addr.owner(),
            rseed: rand_bytes32(&mut rng),
        };
        let out_change = Note {
            value: 150,
            owner: actors[0].addr.owner(),
            rseed: rand_bytes32(&mut rng),
        };
        let e0 = encrypt_note(
            &out_carol,
            &actors[2].addr,
            &rand_memo(&mut rng),
            Some(&actors[0].ovk),
            &mut rng,
        )
        .unwrap();
        let e1 = encrypt_note(
            &out_change,
            &actors[0].addr,
            &rand_memo(&mut rng),
            Some(&actors[0].ovk),
            &mut rng,
        )
        .unwrap();

        let w = ActionWitness {
            spends: [
                SpendWitness::new(&actors[0].sk, sa.note, node.tree.path(sa.position).unwrap()),
                SpendWitness::new(&actors[0].sk, sb.note, node.tree.path(sb.position).unwrap()),
            ],
            outputs: [out_carol, out_change],
            anchor: node.frontier.root(),
            sighash: rand_bytes32(&mut rng),
        };
        let (public, proof) = prove_with_seed(&w, [103u8; 32]).expect("prove faerie-gold spend");
        assert_eq!(public.value_balance.value(), 0);
        assert_ne!(public.nullifiers[0], public.nullifiers[1]);
        let pos = node
            .apply(&public, &proof, [e0.clone(), e1.clone()])
            .expect("apply faerie-gold spend");
        actors[0].notes[idx_a].spent = true;
        actors[0].notes[idx_b].spent = true;
        actors[2].notes.push(TrackedNote {
            position: pos[0],
            note: out_carol,
            cm: out_carol.commitment(),
            spent: false,
        });
        actors[0].notes.push(TrackedNote {
            position: pos[1],
            note: out_change,
            cm: out_change.commitment(),
            spent: false,
        });
        archived_actions.push((public, proof, [e0, e1]));
        node.assert_invariants(&actors);
    }

    // Step 4: Historical-anchor spend! Bob spends his Step-1 note anchored to `anchor_after_step_1`
    // (which is still inside RootHistory window = 4, even though 2 newer roots exist).
    // Snapshot of tree at step 1: Bob's note at pos 1 had empty siblings to the right of leaf 1.
    {
        let mut hist_tree = FullTree::new();
        for (cm, _) in &node.outputs[..2] {
            hist_tree.append(*cm).unwrap();
        }
        assert_eq!(hist_tree.root(), anchor_after_step_1);
        assert!(node.roots.contains(&anchor_after_step_1));

        let bob_note = actors[1].notes[0].clone();
        let out_alice = Note {
            value: 300,
            owner: actors[0].addr.owner(),
            rseed: rand_bytes32(&mut rng),
        };
        let out_bob = Note {
            value: 200,
            owner: actors[1].addr.owner(),
            rseed: rand_bytes32(&mut rng),
        };
        // Net unshield = 750 - (300 + 200) = 250 drops.
        let e0 = encrypt_note(
            &out_alice,
            &actors[0].addr,
            &rand_memo(&mut rng),
            Some(&actors[1].ovk),
            &mut rng,
        )
        .unwrap();
        let e1 = encrypt_note(
            &out_bob,
            &actors[1].addr,
            &rand_memo(&mut rng),
            Some(&actors[1].ovk),
            &mut rng,
        )
        .unwrap();

        let w = ActionWitness {
            spends: [
                SpendWitness::new(
                    &actors[1].sk,
                    bob_note.note,
                    hist_tree.path(bob_note.position).unwrap(),
                ),
                SpendWitness::dummy(&mut rng),
            ],
            outputs: [out_alice, out_bob],
            anchor: anchor_after_step_1,
            sighash: rand_bytes32(&mut rng),
        };
        let (public, proof) =
            prove_with_seed(&w, [104u8; 32]).expect("prove historical-anchor spend");
        assert_eq!(public.value_balance.value(), 250);
        let pos = node
            .apply(&public, &proof, [e0.clone(), e1.clone()])
            .expect("apply historical-anchor");
        actors[1].notes[0].spent = true;
        actors[0].notes.push(TrackedNote {
            position: pos[0],
            note: out_alice,
            cm: out_alice.commitment(),
            spent: false,
        });
        actors[1].notes.push(TrackedNote {
            position: pos[1],
            note: out_bob,
            cm: out_bob.commitment(),
            spent: false,
        });
        archived_actions.push((public, proof, [e0, e1]));
        node.assert_invariants(&actors);
    }

    // Now `empty_anchor` has been evicted from RootHistory (window = 4, 5 roots pushed total).
    assert!(!node.roots.contains(&empty_anchor));

    // Adversarial check A: Expired anchor proof is rejected by node even if cryptographically valid.
    {
        let (d0, e0) = dummy_output(&mut rng);
        let (d1, e1) = dummy_output(&mut rng);
        let w = ActionWitness {
            spends: [SpendWitness::dummy(&mut rng), SpendWitness::dummy(&mut rng)],
            outputs: [d0, d1],
            anchor: empty_anchor,
            sighash: rand_bytes32(&mut rng),
        };
        let (public, proof) =
            prove_with_seed(&w, [105u8; 32]).expect("prove against expired anchor");
        assert!(verify(&public, &proof).is_ok(), "STARK itself is valid");
        assert!(
            node.apply(&public, &proof, [e0, e1]).is_err(),
            "node must reject expired anchor"
        );
    }

    // Step 5: Randomized multi-step private transfer + full unshield by Carol.
    {
        let carol_idx = actors[2].live_indices()[0];
        let carol_note = actors[2].notes[carol_idx].clone();
        let (d0, e0) = dummy_output(&mut rng);
        let (d1, e1) = dummy_output(&mut rng);
        let w = ActionWitness {
            spends: [
                SpendWitness::new(
                    &actors[2].sk,
                    carol_note.note,
                    node.tree.path(carol_note.position).unwrap(),
                ),
                SpendWitness::dummy(&mut rng),
            ],
            outputs: [d0, d1],
            anchor: node.frontier.root(),
            sighash: rand_bytes32(&mut rng),
        };
        let (public, proof) = prove_with_seed(&w, [106u8; 32]).expect("prove carol unshield");
        assert_eq!(
            public.value_balance.value(),
            i128::from(carol_note.note.value)
        );
        let _ = node
            .apply(&public, &proof, [e0.clone(), e1.clone()])
            .expect("apply carol unshield");
        actors[2].notes[carol_idx].spent = true;
        archived_actions.push((public, proof, [e0, e1]));
        node.assert_invariants(&actors);
    }

    // Adversarial check B: Replay of any previously accepted action is rejected as double spend.
    for (public, proof, enc) in &archived_actions {
        assert!(
            node.apply(public, proof, enc.clone()).is_err(),
            "replayed action must fail"
        );
    }

    // Adversarial check C: Cross-action PublicInputs binding & VerifyError variants.
    {
        let (ref pub0, ref proof0, _) = archived_actions[0];
        let (ref pub1, ref proof1, _) = archived_actions[2];

        // Swapping proof from another action fails verification.
        assert_eq!(verify(pub0, proof1), Err(VerifyError::Invalid));
        assert_eq!(verify(pub1, proof0), Err(VerifyError::Invalid));

        // Mutating each PublicInputs field invalidates the proof.
        let mut bad_anchor = pub0.clone();
        bad_anchor.anchor = rand_digest(&mut rng, "mutated anchor");
        assert_eq!(verify(&bad_anchor, proof0), Err(VerifyError::Invalid));

        let mut bad_nf = pub0.clone();
        bad_nf.nullifiers[0] = rand_digest(&mut rng, "mutated nf");
        assert_eq!(verify(&bad_nf, proof0), Err(VerifyError::Invalid));

        let mut bad_cm = pub0.clone();
        bad_cm.commitments[1] = rand_digest(&mut rng, "mutated cm");
        assert_eq!(verify(&bad_cm, proof0), Err(VerifyError::Invalid));

        let mut bad_vb = pub0.clone();
        bad_vb.value_balance = ValueBalance::new(pub0.value_balance.value() + 1).unwrap();
        assert_eq!(verify(&bad_vb, proof0), Err(VerifyError::Invalid));

        let mut bad_sig = pub0.clone();
        bad_sig.sighash[0] ^= 0xFF;
        assert_eq!(verify(&bad_sig, proof0), Err(VerifyError::Invalid));

        // Duplicate nullifier in PublicInputs -> VerifyError::DuplicateNullifier.
        let mut dup_nf = pub0.clone();
        dup_nf.nullifiers[1] = dup_nf.nullifiers[0];
        assert_eq!(
            verify(&dup_nf, proof0),
            Err(VerifyError::DuplicateNullifier)
        );

        // Oversized proof -> VerifyError::TooLarge.
        let oversized = vec![0u8; MAX_PROOF_BYTES + 1];
        assert_eq!(verify(pub0, &oversized), Err(VerifyError::TooLarge));
    }

    // Final invariant: Full wallet rescan equivalence from scratch via TrialDecryptor.
    for actor in &actors {
        let scanner = TrialDecryptor::new(&actor.ivk);
        let mut rescanned: BTreeMap<u32, Note> = BTreeMap::new();
        for (pos, (cm, enc)) in node.outputs.iter().enumerate() {
            if let Some(dec) = scanner.try_decrypt(cm, &enc.enc) {
                let nf = nullifier(&actor.fvk.nk(), cm, pos as u32);
                if !node.nullifiers.contains(&nf) {
                    rescanned.insert(pos as u32, dec.note);
                }
            }
        }
        let expected: BTreeMap<u32, Note> = actor
            .notes
            .iter()
            .filter(|n| !n.spent)
            .map(|n| (n.position, n.note))
            .collect();
        assert_eq!(
            rescanned, expected,
            "wallet rescan diverged from tracked unspent notes"
        );
        let rescanned_sum: u128 = rescanned.values().map(|n| u128::from(n.value)).sum();
        assert_eq!(rescanned_sum, actor.live_balance());
    }
}

#[test]
fn randomized_multi_actor_shielded_pool_simulation() {
    let mut rng = StdRng::seed_from_u64(0xD00D_7A2E);
    let mut node = PoolNode::new(6);
    let mut actors = vec![
        Actor::new(&mut rng),
        Actor::new(&mut rng),
        Actor::new(&mut rng),
    ];
    // Keep snapshots of FullTree per root so we can randomly spend against historical anchors.
    let mut tree_snapshots: Vec<(Digest, FullTree)> =
        vec![(node.frontier.root(), node.tree.clone())];
    // Track outgoing notes per sender to verify OVK recovery at the end.
    let mut sent_records: Vec<(usize, u32, Digest, Note, [u8; MEMO_BYTES])> = Vec::new();

    for step in 0..12u8 {
        let total_live_notes: usize = actors.iter().map(|a| a.live_indices().len()).sum();
        // Choose action kind: shield (0), private transfer (1), or unshield (2).
        let mode = if total_live_notes == 0 || (step < 3) {
            0
        } else {
            rng.random_range(0..3u8)
        };

        let sighash = rand_bytes32(&mut rng);

        if mode == 0 {
            // Shield into two randomly chosen actors.
            let r0 = rng.random_range(0..actors.len());
            let r1 = rng.random_range(0..actors.len());
            let v0 = rng.random_range(1..=10_000u64);
            let v1 = rng.random_range(0..=10_000u64);
            let n0 = Note {
                value: v0,
                owner: actors[r0].addr.owner(),
                rseed: rand_bytes32(&mut rng),
            };
            let n1 = Note {
                value: v1,
                owner: actors[r1].addr.owner(),
                rseed: rand_bytes32(&mut rng),
            };
            let e0 =
                encrypt_note(&n0, &actors[r0].addr, &rand_memo(&mut rng), None, &mut rng).unwrap();
            let e1 =
                encrypt_note(&n1, &actors[r1].addr, &rand_memo(&mut rng), None, &mut rng).unwrap();

            let w = ActionWitness {
                spends: [SpendWitness::dummy(&mut rng), SpendWitness::dummy(&mut rng)],
                outputs: [n0, n1],
                anchor: node.frontier.root(),
                sighash,
            };
            let (public, proof) =
                prove_with_seed(&w, [step.wrapping_add(1); 32]).expect("prove shield");
            assert_eq!(
                public.value_balance.value(),
                -(i128::from(v0) + i128::from(v1))
            );
            let pos = node.apply(&public, &proof, [e0, e1]).expect("apply shield");
            actors[r0].notes.push(TrackedNote {
                position: pos[0],
                note: n0,
                cm: n0.commitment(),
                spent: false,
            });
            actors[r1].notes.push(TrackedNote {
                position: pos[1],
                note: n1,
                cm: n1.commitment(),
                spent: false,
            });
        } else {
            // Pick an actor that has at least one live note.
            let funded: Vec<usize> = actors
                .iter()
                .enumerate()
                .filter(|(_, a)| !a.live_indices().is_empty())
                .map(|(i, _)| i)
                .collect();
            let sender_idx = funded[rng.random_range(0..funded.len())];
            let live = actors[sender_idx].live_indices();

            // Spend 1 or 2 live notes.
            let spend_count = if live.len() >= 2 && rng.random_bool(0.5) {
                2
            } else {
                1
            };
            let idx0 = live[rng.random_range(0..live.len())];
            let idx1 = if spend_count == 2 {
                let others: Vec<usize> = live.into_iter().filter(|&i| i != idx0).collect();
                Some(others[rng.random_range(0..others.len())])
            } else {
                None
            };

            let tn0 = actors[sender_idx].notes[idx0].clone();
            let tn1 = idx1.map(|i| actors[sender_idx].notes[i].clone());
            let max_pos = tn1
                .as_ref()
                .map_or(tn0.position, |t| tn0.position.max(t.position));

            // Pick a valid anchor from RootHistory whose snapshot already contains the spent notes.
            let valid_snaps: Vec<&(Digest, FullTree)> = tree_snapshots
                .iter()
                .filter(|(r, t)| node.roots.contains(r) && u64::from(max_pos) < t.size())
                .collect();
            let (anchor, snap_tree) = valid_snaps[rng.random_range(0..valid_snaps.len())];

            let s0 = SpendWitness::new(
                &actors[sender_idx].sk,
                tn0.note,
                snap_tree.path(tn0.position).unwrap(),
            );
            let s1 = match &tn1 {
                Some(t) => SpendWitness::new(
                    &actors[sender_idx].sk,
                    t.note,
                    snap_tree.path(t.position).unwrap(),
                ),
                None => SpendWitness::dummy(&mut rng),
            };
            let input_sum =
                u128::from(tn0.note.value) + tn1.as_ref().map_or(0, |t| u128::from(t.note.value));

            if mode == 1 {
                // Private 2-output transfer (split into payment + change, zero net value_balance).
                let recip_idx = rng.random_range(0..actors.len());
                let pay = if input_sum == 0 {
                    0
                } else {
                    rng.random_range(0..=input_sum as u64)
                };
                let change = (input_sum as u64) - pay;

                let n0 = Note {
                    value: pay,
                    owner: actors[recip_idx].addr.owner(),
                    rseed: rand_bytes32(&mut rng),
                };
                let n1 = Note {
                    value: change,
                    owner: actors[sender_idx].addr.owner(),
                    rseed: rand_bytes32(&mut rng),
                };
                let m0 = rand_memo(&mut rng);
                let m1 = rand_memo(&mut rng);
                let ovk = actors[sender_idx].ovk.clone();
                let e0 =
                    encrypt_note(&n0, &actors[recip_idx].addr, &m0, Some(&ovk), &mut rng).unwrap();
                let e1 =
                    encrypt_note(&n1, &actors[sender_idx].addr, &m1, Some(&ovk), &mut rng).unwrap();

                let w = ActionWitness {
                    spends: [s0, s1],
                    outputs: [n0, n1],
                    anchor: *anchor,
                    sighash,
                };
                let (public, proof) =
                    prove_with_seed(&w, [step.wrapping_add(50); 32]).expect("prove transfer");
                assert_eq!(public.value_balance.value(), 0);
                let pos = node
                    .apply(&public, &proof, [e0, e1])
                    .expect("apply transfer");

                actors[sender_idx].notes[idx0].spent = true;
                if let Some(i1) = idx1 {
                    actors[sender_idx].notes[i1].spent = true;
                }
                actors[recip_idx].notes.push(TrackedNote {
                    position: pos[0],
                    note: n0,
                    cm: n0.commitment(),
                    spent: false,
                });
                actors[sender_idx].notes.push(TrackedNote {
                    position: pos[1],
                    note: n1,
                    cm: n1.commitment(),
                    spent: false,
                });
                sent_records.push((sender_idx, pos[0], n0.commitment(), n0, m0));
                sent_records.push((sender_idx, pos[1], n1.commitment(), n1, m1));
            } else {
                // Partial or full unshield with optional shielded change.
                let unshield = if input_sum == 0 {
                    0
                } else {
                    rng.random_range(0..=input_sum as u64)
                };
                let change = (input_sum as u64) - unshield;
                let n0 = Note {
                    value: change,
                    owner: actors[sender_idx].addr.owner(),
                    rseed: rand_bytes32(&mut rng),
                };
                let m0 = rand_memo(&mut rng);
                let ovk = actors[sender_idx].ovk.clone();
                let e0 =
                    encrypt_note(&n0, &actors[sender_idx].addr, &m0, Some(&ovk), &mut rng).unwrap();
                let (d1, e1) = dummy_output(&mut rng);

                let w = ActionWitness {
                    spends: [s0, s1],
                    outputs: [n0, d1],
                    anchor: *anchor,
                    sighash,
                };
                let (public, proof) =
                    prove_with_seed(&w, [step.wrapping_add(100); 32]).expect("prove unshield");
                assert_eq!(public.value_balance.value(), i128::from(unshield));
                let pos = node
                    .apply(&public, &proof, [e0, e1])
                    .expect("apply unshield");

                actors[sender_idx].notes[idx0].spent = true;
                if let Some(i1) = idx1 {
                    actors[sender_idx].notes[i1].spent = true;
                }
                actors[sender_idx].notes.push(TrackedNote {
                    position: pos[0],
                    note: n0,
                    cm: n0.commitment(),
                    spent: false,
                });
                sent_records.push((sender_idx, pos[0], n0.commitment(), n0, m0));
            }
        }

        tree_snapshots.push((node.frontier.root(), node.tree.clone()));
        node.assert_invariants(&actors);
    }

    // Verify outgoing viewing key recovery for every sender-encrypted output.
    for (sender_idx, pos, cm, expected_note, expected_memo) in &sent_records {
        let (stored_cm, enc) = &node.outputs[*pos as usize];
        assert_eq!(stored_cm, cm);
        let dec = try_decrypt_outgoing(&actors[*sender_idx].ovk, cm, &enc.enc, &enc.out)
            .expect("sender OVK must recover sent note");
        assert_eq!(dec.note, *expected_note);
        assert_eq!(dec.memo, *expected_memo);
    }

    // Verify full TrialDecryptor wallet rescan equivalence for every actor.
    for actor in &actors {
        let scanner = TrialDecryptor::new(&actor.ivk);
        let mut rescanned: BTreeMap<u32, Note> = BTreeMap::new();
        for (pos, (cm, enc)) in node.outputs.iter().enumerate() {
            if let Some(dec) = scanner.try_decrypt(cm, &enc.enc) {
                let nf = nullifier(&actor.fvk.nk(), cm, pos as u32);
                if !node.nullifiers.contains(&nf) {
                    rescanned.insert(pos as u32, dec.note);
                }
            }
        }
        let expected: BTreeMap<u32, Note> = actor
            .notes
            .iter()
            .filter(|n| !n.spent)
            .map(|n| (n.position, n.note))
            .collect();
        assert_eq!(rescanned, expected);
    }
}
