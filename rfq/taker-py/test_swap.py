import contextlib
import io
import json
import os
import socket
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import swap
from swap import SwapError, WireTransaction, b58decode, b58encode


def raw_key(private_key):
    return private_key.public_key().public_bytes_raw()


QUOTED_BLOCKHASH = bytes([3] * 32)
RECENT_BLOCKHASH = bytes([4] * 32)


def quoted_transaction(signers, signatures, versioned):
    """Signatures, then a message with `signers` as its first account keys and one read-only program key."""
    header = bytes([len(signers), 0, 1])
    keys = b"".join(signers) + bytes([9] * 32)
    message = (b"\x80" if versioned else b"") + header + bytes([len(signers) + 1]) + keys + QUOTED_BLOCKHASH + b"\x00"
    if versioned:
        message += b"\x00"
    return bytes([len(signatures)]) + b"".join(signatures) + message


class SignTest(unittest.TestCase):
    def setUp(self):
        self.user = Ed25519PrivateKey.generate()
        self.maker_signature = bytes([7] * 64)
        self.server = bytes([5] * 32)
        self.maker = bytes([6] * 32)

    def test_signs_only_the_user_slot_and_keeps_the_message(self):
        for versioned in (False, True):
            with self.subTest(versioned=versioned):
                raw = quoted_transaction(
                    [raw_key(self.user), self.maker, self.server],
                    [bytes(64), self.maker_signature, bytes(64)],
                    versioned,
                )
                transaction = WireTransaction(raw)
                message = transaction.message

                transaction.sign(self.user, raw_key(self.user))

                self.user.public_key().verify(transaction.signature(0), message)
                self.assertEqual(transaction.signature(1), self.maker_signature)
                self.assertEqual(transaction.signature(2), bytes(64))
                self.assertEqual(bytes(transaction.raw[-len(message):]), message)

    def test_refuses_a_filled_user_slot(self):
        raw = quoted_transaction([raw_key(self.user), self.maker], [bytes([1] * 64), bytes(64)], True)
        with self.assertRaisesRegex(SwapError, "slot 0 is already filled"):
            WireTransaction(raw).sign(self.user, raw_key(self.user))

    def test_refuses_a_transaction_the_user_does_not_sign(self):
        raw = quoted_transaction([self.maker, self.server], [bytes(64), bytes(64)], True)
        with self.assertRaisesRegex(SwapError, "not a signer"):
            WireTransaction(raw).sign(self.user, raw_key(self.user))


class ReplaceBlockhashTest(unittest.TestCase):
    def setUp(self):
        self.user = Ed25519PrivateKey.generate()
        self.signers = [raw_key(self.user), bytes([6] * 32), bytes([5] * 32)]

    def test_replaces_exactly_the_blockhash_of_an_unsigned_quote(self):
        for versioned in (False, True):
            with self.subTest(versioned=versioned):
                raw = quoted_transaction(self.signers, [bytes(64)] * 3, versioned)
                transaction = WireTransaction(raw)

                transaction.replace_blockhash(RECENT_BLOCKHASH)

                start = raw.index(QUOTED_BLOCKHASH)
                self.assertEqual(transaction.blockhash, RECENT_BLOCKHASH)
                self.assertEqual(bytes(transaction.raw), raw[:start] + RECENT_BLOCKHASH + raw[start + 32:])
                transaction.sign(self.user, raw_key(self.user))
                self.user.public_key().verify(transaction.signature(0), transaction.message)

    def test_leaves_a_quote_with_a_signature_untouched(self):
        for versioned in (False, True):
            with self.subTest(versioned=versioned):
                raw = quoted_transaction(self.signers, [bytes(64), bytes([7] * 64), bytes(64)], versioned)
                transaction = WireTransaction(raw)

                self.assertFalse(transaction.is_unsigned())
                with self.assertRaisesRegex(SwapError, "already signed"):
                    transaction.replace_blockhash(RECENT_BLOCKHASH)
                self.assertEqual(bytes(transaction.raw), raw)

    def test_decodes_base58_blockhashes(self):
        for blockhash in (RECENT_BLOCKHASH, bytes(32), bytes([0, 0, 255] + [1] * 29)):
            self.assertEqual(b58decode(b58encode(blockhash)), blockhash)
        self.assertEqual(b58decode("11111111111111111111111111111111"), bytes(32))


class PostJsonTest(unittest.TestCase):
    def test_errors_name_the_host_and_never_the_url(self):
        for url, message in (
            ("http://127.0.0.1:1/secret-token?api-key=secret-token", "getLatestBlockhash to 127.0.0.1 got no response"),
            ("127.0.0.1/secret-token?api-key=secret-token", "getLatestBlockhash: the URL is not a valid"),
        ):
            with self.subTest(url=url):
                with self.assertRaises(SwapError) as raised:
                    swap.post_json("getLatestBlockhash", url, {}, {})
                self.assertIn(message, str(raised.exception))
                self.assertNotIn("secret-token", str(raised.exception))

    def test_a_connection_lost_after_the_request_is_a_swap_error(self):
        listener = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(listener.close)

        def accept_read_and_hang_up():
            connection, _ = listener.accept()
            with connection:
                connection.recv(65536)

        server = threading.Thread(target=accept_read_and_hang_up)
        server.start()
        url = f"http://127.0.0.1:{listener.getsockname()[1]}/rfq/v1/swaps/execute?token=secret-token"
        with self.assertRaisesRegex(SwapError, "execute to 127.0.0.1 got no response") as raised:
            swap.post_json("execute", url, {}, {})
        server.join()
        self.assertNotIn("secret-token", str(raised.exception))


class RunTest(unittest.TestCase):
    """The script from a filled quote to its exit code, with the HTTP calls stubbed."""

    def setUp(self):
        self.user = Ed25519PrivateKey.generate()
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.keypair = os.path.join(directory.name, "user-keypair.json")
        private = self.user.private_bytes_raw()
        with open(self.keypair, "w") as file:
            json.dump(list(private + raw_key(self.user)), file)
        transaction = quoted_transaction([raw_key(self.user), bytes([6] * 32), bytes([5] * 32)], [bytes(64)] * 3, True)
        self.quote = {
            "status": "filled",
            "bid_id": "bid",
            "transaction": transaction.hex(),
            "output_amount": "1000",
            "expires_at": (datetime.now(timezone.utc) + timedelta(seconds=30)).isoformat(),
        }

    def run_script(self, *flags, execute_reply=None):
        replies = {"quote": (200, self.quote), "execute": execute_reply}
        args = swap.build_parser().parse_args([
            "--input-mint", "in", "--output-mint", "out", "--amount", "1", "--keypair", self.keypair,
            "--api-key", "key", "--rpc-url", "", *flags,
        ])
        self.output = io.StringIO()
        def post_json_stub(operation, *_):
            if isinstance(replies[operation], Exception):
                raise replies[operation]
            return replies[operation]

        with mock.patch.object(swap, "post_json", side_effect=post_json_stub) as post_json, \
                mock.patch.object(WireTransaction, "sign", autospec=True, side_effect=WireTransaction.sign) as sign, \
                contextlib.redirect_stdout(self.output):
            self.post_json, self.sign = post_json, sign
            return swap.run(args)

    def operations(self):
        return [call.args[0] for call in self.post_json.call_args_list]

    def test_refuses_a_quote_below_the_minimum_output_without_signing(self):
        settled = (200, {"status": "settled", "tx_signature": "sig"})
        with self.assertRaisesRegex(SwapError, "quoted output 1000 is below --min-output 1001; not signing"):
            self.run_script("--min-output", "1001", execute_reply=settled)

        self.assertEqual(self.operations(), ["quote"])
        self.sign.assert_not_called()

    def test_no_execute_stops_before_signing(self):
        self.assertEqual(self.run_script("--min-output", "1000", "--no-execute"), 0)

        self.assertEqual(self.operations(), ["quote"])
        self.sign.assert_not_called()
        self.assertIn("not signed or executed", self.output.getvalue())

    def test_reports_the_execute_outcome_by_its_status(self):
        for http_status, bid_status, expected_exit, polls in (
            (200, "settled", 0, False),
            (200, "failed", 1, False),
            (202, "won", 0, True),
            (202, "settled", 0, False),
            (202, "failed", 1, False),
        ):
            with self.subTest(http_status=http_status, bid_status=bid_status):
                reply = (http_status, {"status": bid_status, "tx_signature": "sig"})

                self.assertEqual(self.run_script("--min-output", "1000", execute_reply=reply), expected_exit)

                self.assertEqual(self.operations(), ["quote", "execute"])
                self.sign.assert_called_once()
                self.assertIn(f"bid status    {bid_status}", self.output.getvalue())
                self.assertEqual("outcome not known yet" in self.output.getvalue(), polls)

    def test_an_execute_failure_says_whether_the_swap_may_still_land(self):
        check = "check GET /rfq/v1/bids/bid on api.dev.kamino.finance until it is settled, failed or expired"
        for reply, may_still_land in (
            ((410, {"error": "the winning bid is no longer executable; re-quote"}), True),
            ((502, {"error": "bad gateway"}), True),
            (SwapError("execute to api.dev.kamino.finance got no response: Remote end closed connection"), True),
            ((400, {"error": "the user's signature does not verify"}), False),
            ((404, {"error": "no such bid"}), False),
        ):
            with self.subTest(reply=reply):
                with self.assertRaises(SwapError) as raised:
                    self.run_script("--min-output", "1000", execute_reply=reply)

                self.assertEqual(check in str(raised.exception), may_still_land)

if __name__ == "__main__":
    unittest.main()
