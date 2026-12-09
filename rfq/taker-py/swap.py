#!/usr/bin/env python3
"""Request an RFQ swap quote, sign it as the user, and execute it.

Quoting, signing and executing happen in one process because a filled quote
stays executable only until its `expires_at`, at most 40 seconds after the
auction closed.

A quote whose transaction carries no signature may get a recent blockhash
before the user signs: the maker and the server sign after the user. With
--rpc-url the script fetches one and writes it over the quoted blockhash.
"""
import argparse
import http.client
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

# The dev host refuses Python's default urllib User-Agent with HTTP 403.
USER_AGENT = "kamino-rfq-taker-example/1.0"
B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


class SwapError(Exception):
    pass


def b58encode(data):
    number = int.from_bytes(data, "big")
    text = ""
    while number:
        number, remainder = divmod(number, 58)
        text = B58_ALPHABET[remainder] + text
    return "1" * (len(data) - len(data.lstrip(b"\0"))) + text


def b58decode(text):
    number = 0
    for character in text:
        number = number * 58 + B58_ALPHABET.index(character)
    zeros = len(text) - len(text.lstrip("1"))
    return bytes(zeros) + number.to_bytes((number.bit_length() + 7) // 8, "big")


def post_json(operation, url, body, headers):
    """POST JSON and return (status, decoded body). Raises SwapError when no response
    arrives, including a connection lost after the request was sent.

    Errors name the operation and the host, never the URL: an RPC URL often carries an
    API key in its path or query."""
    host = urllib.parse.urlsplit(url).hostname
    try:
        request = urllib.request.Request(
            url,
            method="POST",
            data=json.dumps(body).encode(),
            headers={**headers, "Content-Type": "application/json", "User-Agent": USER_AGENT},
        )
    except ValueError as error:
        raise SwapError(f"{operation}: the URL is not a valid http(s) URL") from error
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        raw = error.read().decode(errors="replace").strip()
        try:
            return error.code, json.loads(raw)
        except ValueError:
            return error.code, {"error": raw}
    except (OSError, http.client.HTTPException) as error:
        raise SwapError(f"{operation} to {host} got no response: {error}") from error


def fetch_recent_blockhash(rpc_url):
    status, reply = post_json(
        "getLatestBlockhash",
        rpc_url,
        {"jsonrpc": "2.0", "id": 1, "method": "getLatestBlockhash", "params": [{"commitment": "confirmed"}]},
        {},
    )
    if status != 200 or "error" in reply:
        raise SwapError(f"getLatestBlockhash failed with HTTP {status}: {reply.get('error', reply)}")
    text = reply["result"]["value"]["blockhash"]
    try:
        blockhash = b58decode(text)
    except ValueError:
        blockhash = b""
    if len(blockhash) != 32:
        raise SwapError(f"getLatestBlockhash returned an invalid blockhash: {text}")
    return blockhash


def load_signing_key(path):
    with open(os.path.expanduser(path)) as file:
        try:
            keypair = json.load(file)
        except ValueError as error:
            raise SwapError(f"{path} is not valid JSON: {error}") from error
    if not isinstance(keypair, list) or len(keypair) != 64 or not all(
        isinstance(byte, int) and 0 <= byte <= 255 for byte in keypair
    ):
        raise SwapError(f"{path} must be a 64-byte JSON array, as written by solana-keygen")
    return Ed25519PrivateKey.from_private_bytes(bytes(keypair[:32]))


def read_shortvec(data, offset):
    value = shift = 0
    while True:
        byte = data[offset]
        offset += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, offset
        shift += 7


class WireTransaction:
    """A legacy or v0 transaction: signatures, then the message they sign."""

    def __init__(self, raw):
        self.raw = bytearray(raw)
        self.signature_count, self.signatures_start = read_shortvec(self.raw, 0)
        self.message_start = self.signatures_start + 64 * self.signature_count
        message = self.message
        is_versioned = message[0] & 0x80
        # Skip the version byte if present, then the 3-byte message header.
        # Signers are the first `signature_count` account keys, in slot order.
        account_count, offset = read_shortvec(message, (1 if is_versioned else 0) + 3)
        self.signers = [message[offset + 32 * i: offset + 32 * (i + 1)] for i in range(self.signature_count)]
        # The recent blockhash follows the account keys.
        self.blockhash_start = self.message_start + offset + 32 * account_count

    @property
    def message(self):
        return bytes(self.raw[self.message_start:])

    @property
    def blockhash(self):
        return bytes(self.raw[self.blockhash_start: self.blockhash_start + 32])

    def signature(self, slot):
        start = self.signatures_start + 64 * slot
        return bytes(self.raw[start: start + 64])

    def is_unsigned(self):
        return all(self.signature(slot) == bytes(64) for slot in range(self.signature_count))

    def replace_blockhash(self, blockhash):
        """Write a recent blockhash over the quoted one. Only a quote nobody has signed
        allows it: a signature already present covers the quoted blockhash."""
        if not self.is_unsigned():
            raise SwapError("the quoted transaction is already signed; its blockhash must stay")
        self.raw[self.blockhash_start: self.blockhash_start + 32] = blockhash

    def sign(self, signing_key, public_key):
        """Fill the user's signature slot. Apart from the blockhash of an unsigned quote,
        the message must stay byte-identical: /swaps/execute refuses any other change.

        The transaction is signed as the server returned it. A production integration
        can decode and check it here before signing."""
        if public_key not in self.signers:
            raise SwapError("the user wallet is not a signer of the quoted transaction")
        slot = self.signers.index(public_key)
        if self.signature(slot) != bytes(64):
            raise SwapError(f"signature slot {slot} is already filled")
        start = self.signatures_start + 64 * slot
        self.raw[start: start + 64] = signing_key.sign(self.message)


def build_parser():
    parser = argparse.ArgumentParser(description="Request an RFQ swap quote, sign it as the user, and execute it.")
    parser.add_argument("--input-mint", required=True, help="mint the user sells")
    parser.add_argument("--output-mint", required=True, help="mint the user buys")
    parser.add_argument("--amount", required=True, help="amount of the input mint to sell, in base units")
    parser.add_argument(
        "--min-output",
        type=int,
        required=True,
        help="refuse a quote whose output_amount is below this, in base units of the output mint. "
        "output_amount is gross: the user receives it minus the protocol fee",
    )
    parser.add_argument("--keypair", required=True, help="user keypair file (64-byte JSON array)")
    parser.add_argument(
        "--api-key",
        default=os.environ.get("RFQ_INTEGRATOR_API_KEY"),
        help="integrator API key, sent as x-api-key (default: $RFQ_INTEGRATOR_API_KEY)",
    )
    parser.add_argument(
        "--url",
        default="https://api.dev.kamino.finance/rfq/v1",
        help="RFQ API base URL (default: https://api.dev.kamino.finance/rfq/v1)",
    )
    parser.add_argument(
        "--rpc-url",
        default=os.environ.get("RPC_URL"),
        help="Solana RPC URL, used to set a recent blockhash on an unsigned quote before signing "
        "(default: $RPC_URL; without one the quote is signed as received)",
    )
    parser.add_argument(
        "--auction-ms",
        type=int,
        default=5000,
        help="auction window in milliseconds, 100-5000 (default: 5000)",
    )
    parser.add_argument(
        "--no-wrap-sol",
        action="store_true",
        help="trade wSOL token accounts instead of native SOL (only affects a wSOL leg)",
    )
    parser.add_argument("--no-execute", action="store_true", help="print the quote and stop before signing")
    return parser


def run(args):
    if not args.api_key:
        raise SwapError("an integrator API key is required: pass --api-key or set RFQ_INTEGRATOR_API_KEY")
    signing_key = load_signing_key(args.keypair)
    public_key = signing_key.public_key().public_bytes_raw()
    wallet = b58encode(public_key)
    base_url = args.url.rstrip("/")
    print(f"user wallet   {wallet}")

    status, quote = post_json(
        "quote",
        f"{base_url}/swaps/quote",
        {
            "input_mint": args.input_mint,
            "output_mint": args.output_mint,
            "input_amount": args.amount,
            "user_wallet": wallet,
            "auction_duration_ms": args.auction_ms,
            # This script signs legacy and v0 messages only.
            "tx_version": 0,
            "wrap_and_unwrap_sol": not args.no_wrap_sol,
        },
        {"x-api-key": args.api_key},
    )
    if status != 200:
        raise SwapError(f"quote failed with HTTP {status}: {quote.get('error', quote)}")
    if quote["status"] != "filled":
        raise SwapError(f"no fill: {quote.get('reason')}")

    expires_at = datetime.fromisoformat(quote["expires_at"])
    seconds_left = (expires_at - datetime.now(timezone.utc)).total_seconds()
    print(f"bid id        {quote['bid_id']}")
    output_amount = int(quote["output_amount"])
    print(f"output        {output_amount} base units of {args.output_mint}, before the protocol fee")
    print(f"expires at    {quote['expires_at']} ({seconds_left:.1f}s left)")
    if output_amount < args.min_output:
        raise SwapError(f"the quoted output {output_amount} is below --min-output {args.min_output}; not signing")
    if args.no_execute:
        print("not signed or executed (--no-execute)")
        return 0

    transaction = WireTransaction(bytes.fromhex(quote["transaction"]))
    if not transaction.is_unsigned():
        # A bundle bid: the maker signed the quoted blockhash, so it must stay.
        print("blockhash     kept as quoted: the maker has already signed this transaction")
    elif not args.rpc_url:
        print("blockhash     kept as quoted (no --rpc-url); execute fails once that blockhash expires")
    else:
        transaction.replace_blockhash(fetch_recent_blockhash(args.rpc_url))
        print(f"blockhash     replaced with {b58encode(transaction.blockhash)}")
    # The server signs at execute. The maker signs last, unless it signed when it bid.
    transaction.sign(signing_key, public_key)
    for slot, signer in enumerate(transaction.signers):
        state = "empty" if transaction.signature(slot) == bytes(64) else "signed"
        owner = ""
        if signer == public_key:
            owner = "  <- you, the fee payer" if slot == 0 else "  <- you"
        print(f"slot {slot}        {b58encode(signer)} {state}{owner}")

    api = urllib.parse.urlsplit(base_url)
    bid_route = f"GET {api.path}/bids/{quote['bid_id']} on {api.hostname}"
    check_bid = (
        f"check {bid_route} until it is settled, failed or expired; request a new quote only if it failed or expired"
    )
    # /swaps/execute needs no API key: the bid id and the user's signature authorize it.
    try:
        status, result = post_json(
            "execute",
            f"{base_url}/swaps/execute",
            {"bid_id": quote["bid_id"], "transaction": bytes(transaction.raw).hex()},
            {},
        )
    except SwapError as error:
        raise SwapError(f"{error}; the swap may still land: {check_bid}") from error
    # 400 and 404 refuse before anything is sent. After any other failure, including a
    # gateway error, the server may have handed the transaction to the maker.
    if status in (400, 404):
        raise SwapError(f"execute failed with HTTP {status}: {result.get('error', result)}")
    if status not in (200, 202):
        raise SwapError(f"execute failed with HTTP {status}: {result.get('error', result)}; the swap may still land: {check_bid}")
    print(f"bid status    {result['status']}")
    print(f"tx signature  {result['tx_signature']}")
    # A 202 answers before the outcome is known, but the bid may have resolved by then.
    if result["status"] == "won":
        print(f"outcome not known yet; {check_bid}")
        return 0
    return 0 if result["status"] == "settled" else 1


def main():
    args = build_parser().parse_args()
    try:
        return run(args)
    except KeyError as error:
        sys.stdout.flush()
        print(f"error: the server response has no {error} field", file=sys.stderr)
        return 1
    except (SwapError, OSError, ValueError) as error:
        sys.stdout.flush()
        print(f"error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
