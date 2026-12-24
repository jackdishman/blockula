import copy
import json
from pathlib import Path
import unittest
from unittest.mock import patch
from Crypto.PublicKey import MLDSA
from Crypto.Signature import mldsa

from blockula import (Client, Wallet, ApiError, TxFailedError, TxPendingError,
                      address_from_public_key, is_address, parse_fang, signing_bytes, tx_id)

ROOT = Path(__file__).resolve().parents[2]
VECTORS = json.loads((Path(__file__).parent / "wallet-vectors.json").read_text())["vectors"]


class EncodingTests(unittest.TestCase):
    def test_shared_node_vectors(self):
        cases = json.loads((ROOT / "sdk-ts/test/tx-vectors.json").read_text())["cases"]
        for case in cases:
            with self.subTest(case=case["label"]):
                if case["tx"]["action"]["type"] in ("transfer", "register_name", "renew_name"):
                    self.assertEqual(signing_bytes(case["tx"]).hex(), case["signing_bytes"])
                else:
                    with self.assertRaises(ValueError):
                        signing_bytes(case["tx"])

    def test_seed_public_key_address_signature_id_match_typescript(self):
        for vector in VECTORS:
            with self.subTest(case=vector["label"]):
                wallet = Wallet.from_seed(vector["seed"], Client(prefix="boo"))
                self.assertEqual(wallet.public_key.hex(), vector["public_key"])
                self.assertEqual(wallet.key_id, vector["key_id"])
                self.assertEqual(wallet.address, vector["address"])
                self.assertEqual(address_from_public_key(wallet.public_key, "tboo"), vector["testnet_address"])
                self.assertTrue(is_address(wallet.address, "boo"))
                signed = wallet.sign(vector["tx"], deterministic=True)
                self.assertEqual(signed["signature"], vector["signature"])
                self.assertEqual(tx_id(signed), vector["tx_id"])
                mldsa.new(MLDSA.construct(param_set=MLDSA.ML_DSA_65, pk=wallet.public_key)).verify(
                    signing_bytes(signed), bytes.fromhex(signed["signature"]))

    def test_bad_address_checksums_prefix_and_padding(self):
        address = VECTORS[0]["address"]
        self.assertFalse(is_address(address, "tboo"))
        self.assertFalse(is_address(address.upper()))
        self.assertFalse(is_address(address[:-1] + ("q" if address[-1] != "q" else "p")))
        self.assertFalse(is_address("boo1not-an-address"))

    def test_amounts_exact_and_bounded(self):
        self.assertEqual(parse_fang("1.000000001"), 1000000001)
        self.assertEqual(parse_fang(1), 1)
        for amount in (1.5, True, -1, "1e3", "1.0000000001", "-1", " 1", str(1 << 64)):
            with self.subTest(amount=amount), self.assertRaises(ValueError):
                parse_fang(amount)

    def test_malformed_tx_not_signed(self):
        wallet = Wallet.from_seed(bytes(32), Client(prefix="boo"))
        for field, value in (("nonce", -1), ("nonce", 1 << 53), ("fee", "-1"),
                             ("fee", str(1 << 64)), ("valid_until", True),
                             ("memo", None), ("genesis_hash", "ab")):
            tx = copy.deepcopy(VECTORS[0]["tx"])
            tx[field] = value
            with self.subTest(field=field, value=value), self.assertRaises((ValueError, TypeError)):
                wallet.sign(tx)

    def test_signature_tampering_rejected(self):
        vector = VECTORS[0]
        key = MLDSA.construct(param_set=MLDSA.ML_DSA_65, pk=bytes.fromhex(vector["public_key"]))
        with self.assertRaises(ValueError):
            mldsa.new(key).verify(signing_bytes(vector["tx"]) + b"tampered", bytes.fromhex(vector["signature"]))


class ClientTests(unittest.TestCase):
    def test_pins_refuse_chain_changes(self):
        c = Client()
        status = {"chain_id": "dev", "genesis_hash": "ab" * 32, "address_prefix": "boo"}
        with patch.object(c, "_call", return_value=status):
            c.status()
        with patch.object(c, "_call", return_value={**status, "genesis_hash": "cd" * 32}):
            with self.assertRaisesRegex(ValueError, "chain mismatch"):
                c.status()

    def test_escaped_read_paths(self):
        c = Client()
        with patch.object(c, "_call", return_value={}) as call:
            c.account("a/b?c")
            call.assert_called_once_with("/account/a%2Fb%3Fc")

    def test_submission_never_retried(self):
        c = Client()
        vector = VECTORS[0]
        tx = {**vector["tx"], "signature": vector["signature"], "public_key": vector["public_key"]}
        with patch.object(c, "_call", side_effect=TimeoutError) as call:
            with self.assertRaises(TxPendingError) as caught:
                c.submit(tx)
            self.assertEqual(caught.exception.tx_id, vector["tx_id"])
            self.assertEqual(call.call_count, 1)

    def test_failed_and_pending_distinguished(self):
        c = Client()
        with patch.object(c, "tx", return_value={"status": "failed", "error": "insufficient balance"}):
            with self.assertRaises(TxFailedError):
                c.wait_for_tx("x")
        with patch.object(c, "tx", return_value={"status": "pending"}):
            with self.assertRaises(TxPendingError):
                c.wait_for_tx("x", timeout=0.01)

    def test_submission_server_error_is_unknown_but_rejection_is_not(self):
        c = Client()
        vector = VECTORS[0]
        tx = {**vector["tx"], "signature": vector["signature"], "public_key": vector["public_key"]}
        for status in (408, 500, 502, 503, 504):
            with self.subTest(status=status), patch.object(c, "_call", side_effect=ApiError(status, "error")) as call:
                with self.assertRaises(TxPendingError) as caught:
                    c.submit(tx)
                self.assertEqual(caught.exception.tx_id, vector["tx_id"])
                self.assertEqual(call.call_count, 1)
        with patch.object(c, "_call", side_effect=ApiError(400, "invalid transaction")):
            with self.assertRaises(ApiError):
                c.submit(tx)

    def test_mainnet_signing_refused(self):
        c = Client(prefix="boo")
        wallet = Wallet.from_seed(bytes(32), c)
        with patch.object(c, "status", return_value={"chain_id": "blockula-1"}):
            with self.assertRaisesRegex(ValueError, "mainnet"):
                wallet.build({"type": "register_name", "name": "alice"})

    def test_transport_error_not_swallowed_as_missing_account(self):
        c = Client(prefix="boo")
        wallet = Wallet.from_seed(bytes(32), c)
        with patch.object(c, "status", return_value={"chain_id": "dev", "height": 1}), \
             patch.object(c, "account", side_effect=ApiError(503, "unavailable")):
            with self.assertRaises(ApiError):
                wallet.build({"type": "register_name", "name": "alice"})


class NameTests(unittest.TestCase):
    def test_bare_name_accepts_and_normalizes(self):
        from blockula.encoding import bare_name
        for name, bare in (("jack", "jack"), ("Jack.boo", "jack"), ("JACK.BOO", "jack"),
                           ("jack.BOO", "jack"), ("abc", "abc"), ("a-b", "a-b"), ("a--b", "a--b"),
                           ("0x1", "0x1"), ("boo.boo", "boo"), ("a" * 3, "aaa"), ("a" * 32, "a" * 32),
                           ("a" * 32 + ".boo", "a" * 32)):
            with self.subTest(name=name):
                self.assertEqual(bare_name(name), bare)

    def test_bare_name_refuses_bad_names(self):
        from blockula.encoding import bare_name
        for bad in ("", "ab", "ab.boo", "-ab", "ab-", "-a-", "ja ck", "jack.boo.boo", ".boo",
                    "jack_", "jack/boo", "jäck", "a" * 33, "a" * 33 + ".boo"):
            with self.subTest(name=bad), self.assertRaises(ValueError):
                bare_name(bad)
        for bad in (None, 5, b"jack"):
            with self.subTest(name=bad), self.assertRaises(TypeError):
                bare_name(bad)

    def test_bare_name_strips_whitespace_unlike_the_node(self):
        # Known difference, not changed here: bare_name strips surrounding whitespace and
        # lowercases with Unicode rules, where the node's normalize_name refuses spaces and
        # anything non-ASCII. The node still refuses these names when the tx is sent.
        from blockula.encoding import bare_name
        self.assertEqual(bare_name(" jack "), "jack")
        self.assertEqual(bare_name("\u212Aim"), "kim", "the Kelvin sign lowercases to k")


class FormatAndErgonomicsTests(unittest.TestCase):
    def test_format_fang_round_trips_and_refuses_bad_inputs(self):
        from blockula import format_fang, parse_fang
        cases = [
            (0, "0 FANG", "0"),
            (1, "0.000000001 FANG", "0.000000001"),
            (1_500_000_000, "1.5 FANG", "1.5"),
            (42_000_000_000, "42 FANG", "42"),
            ("1234567890123456789", "1234567890.123456789 FANG", "1234567890.123456789"),
            ((1 << 64) - 1, "18446744073.709551615 FANG", "18446744073.709551615"),
        ]
        for drops, with_unit, bare in cases:
            with self.subTest(drops=drops):
                self.assertEqual(format_fang(drops), with_unit)
                self.assertEqual(format_fang(drops, unit=""), bare)
                self.assertEqual(parse_fang(bare), int(drops))
        self.assertEqual(format_fang(2_000_000_000, unit="BAT"), "2 BAT")
        for bad in (-1, 1.5, True, False, "1.5", "", "abc", 1 << 64):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                format_fang(bad)

    def test_renew_name_signing_bytes_matches_wire_format(self):
        tx = {
            "chain_id": "blockula-dev",
            "genesis_hash": "11" * 32,
            "from": "boo1sender",
            "nonce": 7,
            "fee": "1000",
            "tip": "0",
            "valid_until": 500,
            "action": {"type": "renew_name", "name": "alice", "years": 3},
            "memo": "",
        }
        raw = signing_bytes(tx)
        # Ends with: tag 45 (0x2d), u16le len(5), b"alice", u8(3), u16le len(0) memo
        self.assertTrue(raw.endswith(b"\x2d\x05\x00alice\x03\x00\x00"))
        for bad_years in (-1, 256, 1.5, True):
            bad_tx = {**tx, "action": {"type": "renew_name", "name": "alice", "years": bad_years}}
            with self.subTest(years=bad_years), self.assertRaises(ValueError):
                signing_bytes(bad_tx)

    def test_client_block_validators_and_history(self):
        c = Client()
        with patch.object(c, "_call", return_value={"height": 42}) as call:
            self.assertEqual(c.block(42), {"height": 42})
            call.assert_called_once_with("/block/42")
        with patch.object(c, "_call", return_value={"hash": "ab" * 32}) as call:
            self.assertEqual(c.block("ab" * 32), {"hash": "ab" * 32})
            call.assert_called_once_with("/block/" + "ab" * 32)
        for bad in (-1, "", 1.5, True, None):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                c.block(bad)
        with patch.object(c, "_call", return_value={"active": []}) as call:
            self.assertEqual(c.validators(), {"active": []})
            call.assert_called_once_with("/validators")
        with patch.object(c, "_call", return_value={"txs": []}) as call:
            self.assertEqual(c.history("alice.boo", limit=10, before="cursor:1"), {"txs": []})
            call.assert_called_once_with("/account/alice.boo/txs?limit=10&before=cursor%3A1")
        with self.assertRaises(ValueError):
            c.history("alice.boo", before="")

    def test_wallet_balance_and_renew_name(self):
        c = Client(prefix="boo")
        wallet = Wallet.from_seed(bytes(32), c)
        with patch.object(c, "account", return_value={"balance": "2500000000"}):
            self.assertEqual(wallet.balance(), "2.5 FANG")
        with patch.object(c, "account", side_effect=ApiError(404, "not found")):
            self.assertEqual(wallet.balance(), "0 FANG")
        with patch.object(c, "account", side_effect=ApiError(503, "down")):
            with self.assertRaises(ApiError):
                wallet.balance()

        built = {}
        def fake_build(action, *, memo="", valid_for_blocks=600):
            built["action"] = action
            return {"fake": True}
        with patch.object(wallet, "build", side_effect=fake_build),              patch.object(c, "submit", return_value={"status": "finalized"}) as submit:
            res = wallet.renew_name("Alice.boo", 2)
            self.assertEqual(res, {"status": "finalized"})
            self.assertEqual(built["action"], {"type": "renew_name", "name": "alice", "years": 2})
            submit.assert_called_once_with({"fake": True}, wait=True)
        for bad_years in (0, 11, -1, 1.5, False):
            with self.subTest(years=bad_years), self.assertRaises(ValueError):
                wallet.renew_name("alice.boo", bad_years)


class GovernanceAndProgramReadTests(unittest.TestCase):
    def test_proposals_and_proposal_paths_and_validation(self):
        client = Client("http://127.0.0.1:7070")
        seen = []

        def fake_call(path, data=None):
            seen.append(path)
            return {"ok": True}

        with patch.object(client, "_call", side_effect=fake_call):
            client.proposals()
            client.proposals(status="voting", limit=10)
            client.proposal(0)
            client.proposal(42)

        self.assertEqual(seen, [
            "/proposals",
            "/proposals?status=voting&limit=10",
            "/proposal/0",
            "/proposal/42",
        ])

        for bad in (-1, True, 1.5, "1"):
            with self.assertRaises(ValueError):
                client.proposal(bad)
        for bad_limit in (0, -5, True, "5"):
            with self.assertRaises(ValueError):
                client.proposals(limit=bad_limit)
        for bad_status in ("", "   ", 123):
            with self.assertRaises(ValueError):
                client.proposals(status=bad_status)

    def test_programs_and_program_paths_and_validation(self):
        client = Client("http://127.0.0.1:7070")
        seen = []

        def fake_call(path, data=None):
            seen.append(path)
            return {"ok": True}

        with patch.object(client, "_call", side_effect=fake_call):
            client.programs()
            client.programs(after="boo1abc/def", limit=25)
            client.program("boo1prog/1")

        self.assertEqual(seen, [
            "/programs",
            "/programs?after=boo1abc%2Fdef&limit=25",
            "/program/boo1prog%2F1",
        ])

        for bad_addr in ("", "   ", 123, None):
            with self.assertRaises(ValueError):
                client.program(bad_addr)
        for bad_after in ("", "   ", 123):
            with self.assertRaises(ValueError):
                client.programs(after=bad_after)
        for bad_limit in (0, -1, False):
            with self.assertRaises(ValueError):
                client.programs(limit=bad_limit)


class ParamsHuntsClaimsTests(unittest.TestCase):
    def test_params_and_contributions_routes(self):
        c = Client("http://localhost:7070")
        with patch.object(c, "_call", return_value={"ok": True}) as mock_call:
            self.assertEqual(c.params(), {"ok": True})
            self.assertEqual(c.contributions(), {"ok": True})
        self.assertEqual(mock_call.call_args_list[0].args, ("/params",))
        self.assertEqual(mock_call.call_args_list[1].args, ("/contributions",))

    def test_hunts_and_hunt_routes_and_validation(self):
        c = Client("http://localhost:7070")
        with patch.object(c, "_call", return_value={"hunts": []}) as mock_call:
            c.hunts()
            c.hunts(status="open")
            c.hunts(status="awarded")
            c.hunt(0)
            c.hunt(42)
        self.assertEqual(
            [call.args for call in mock_call.call_args_list],
            [("/hunts",), ("/hunts?status=open",), ("/hunts?status=awarded",), ("/hunt/0",), ("/hunt/42",)],
        )
        with self.assertRaises(ValueError):
            c.hunts(status="invalid")
        for bad in (-1, True, "abc", 1.5):
            with self.subTest(bad=bad), self.assertRaises((ValueError, TypeError)):
                c.hunt(bad)

    def test_claims_and_claim_routes_and_validation(self):
        c = Client("http://localhost:7070")
        with patch.object(c, "_call", return_value={"claims": []}) as mock_call:
            c.claims()
            c.claims(status="scored")
            c.claims(account="alice.boo", limit=25)
            c.claims(status="in_seance", account="boo1abc", limit=10)
            c.claim(9)
        self.assertEqual(
            [call.args for call in mock_call.call_args_list],
            [
                ("/claims",),
                ("/claims?status=scored",),
                ("/claims?account=alice.boo&limit=25",),
                ("/claims?status=in_seance&account=boo1abc&limit=10",),
                ("/claim/9",),
            ],
        )
        with self.assertRaises(ValueError):
            c.claims(status="bogus")
        for bad_acct in ("", "   ", 123):
            with self.subTest(bad_acct=bad_acct), self.assertRaises(ValueError):
                c.claims(account=bad_acct)
        for bad_limit in (-1, False, "abc"):
            with self.subTest(bad_limit=bad_limit), self.assertRaises((ValueError, TypeError)):
                c.claims(limit=bad_limit)
        for bad_id in (-1, False, "abc"):
            with self.subTest(bad_id=bad_id), self.assertRaises((ValueError, TypeError)):
                c.claim(bad_id)

if __name__ == "__main__":
    unittest.main()
