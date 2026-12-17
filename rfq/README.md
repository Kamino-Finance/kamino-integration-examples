# Kamino RFQ

Kamino's RFQ auction server matches users who want to swap with market makers who fill the swap from their own inventory. A user asks for a quote, makers bid during a short auction, and the best bid comes back as a transaction the user signs and executes. Settlement is one atomic Solana transaction.

This directory holds runnable examples that use only the public HTTP and WebSocket API:

| Example | Role | What it does |
|---|---|---|
| [`maker-ts/src/swap.ts`](maker-ts/src/swap.ts) | Maker | TypeScript bot that quotes one token pair (SOL/USDC by default) from its own inventory |
| [`maker-ts/src/swap-bundle.ts`](maker-ts/src/swap-bundle.ts) | Maker | The same bot, bidding with a Jito bundle and paying the Jito tip from its swap |
| [`taker-py/`](taker-py) | Integrator | Python script that requests a quote, signs it as the user, and executes it |

Run both against each other to see a full swap from both sides.

**Start here**

1. Get your API keys from Kamino: a maker key to bid, an integrator key to request swaps ([API keys](#api-keys)).
2. Set up a maker wallet with both token accounts funded ([Wallets and funding](#wallets-and-funding)).
3. Run the maker in dry-run mode ([Quickstart: maker](#quickstart-maker-typescript)), then request a swap against it ([Quickstart: integrator](#quickstart-integrator-python)).
4. Read [How a swap works](#how-a-swap-works) and the [Maker API](#maker-api) before bidding with real inventory.

**Contents**

- [Server](#server) · [API keys](#api-keys) · [Rate limits](#rate-limits) · [How a swap works](#how-a-swap-works) · [Wallets and funding](#wallets-and-funding)
- Quickstarts: [maker](#quickstart-maker-typescript) · [integrator](#quickstart-integrator-python)
- [Maker API](#maker-api): [connect](#connect-and-subscribe) · [opportunities](#opportunities) · [build the bid](#build-the-bid) · [instruction format](#instruction-format) · [routed bids](#routed-bids) · [post](#post-the-bid) · [sign the win](#sign-the-winning-bid) · [Jito bundles](#bid-with-a-jito-bundle) · [outcomes](#bid-outcomes) · [visibility](#what-others-can-see) · [WebSocket errors](#websocket-errors) · [REST errors](#rest-errors-on-instructionsswap)
- [Integrator API](#integrator-api): [request a quote](#request-a-quote) · [sign](#sign) · [execute](#execute)
- [Copying the examples](#copying-the-examples)

## Server

| Environment | Base URL |
|---|---|
| Dev | `https://api.dev.kamino.finance/rfq/v1` |
| Production | `https://api.kamino.finance/rfq/v1` |

The examples default to dev; `RFQ_BASE_URL` in `maker-ts/.env` and `--url` in `taker-py` change it. Build and test on dev, then ask Kamino for production keys. Keys are issued per environment.

Both servers settle on **Solana mainnet**. Swaps move real tokens, so start with small amounts. Dev and production use different RFQ programs and server signing keys. `GET /rfq/v1/config` needs no key and returns the program id and signing key of the server you call, so read it from each environment instead of hard-coding them:

```bash
curl https://api.dev.kamino.finance/rfq/v1/config
```

Each server publishes its own reference docs:

| API | Rendered | Spec |
|---|---|---|
| WebSocket (makers) | `/rfq/v1/ws/docs` | `/rfq/v1/asyncapi.yaml` |
| REST (makers) | `/rfq/v1/docs` | `/rfq/v1/openapi.json` |

For dev: <https://api.dev.kamino.finance/rfq/v1/ws/docs>, <https://api.dev.kamino.finance/rfq/v1/docs>. The swap quote and execute routes used by integrators are not in the OpenAPI spec. They are documented [below](#integrator-api).

## API keys

Kamino sends API keys separately. There are two kinds, and neither works in place of the other:

| Key | Used by | How it is sent | Grants |
|---|---|---|---|
| Maker key | Market makers | `Authorization: Bearer <key>` on the WebSocket upgrade and on maker REST calls | Receiving opportunities, building bid instructions, posting bids, signing wins |
| Integrator key | Apps that request swaps | `x-api-key: <key>` on `POST /rfq/v1/swaps/quote` | Requesting quotes |

The API specs call a maker a *solver*; the two words mean the same role.

`POST /rfq/v1/swaps/execute` needs no key. A missing or wrong key returns HTTP `401` with `{"error": "missing api key"}` or `{"error": "invalid api key"}`.

## Rate limits

Both APIs are rate limited.

| Limit | Counted per | When exceeded |
|---|---|---|
| HTTP requests | Client IP, across every `/rfq/v1` route | HTTP `429` with `{"error": "rate limit exceeded"}` |
| WebSocket messages you send | Connection | An `error` frame with code `rate_limited`; the message is dropped |

Opening the WebSocket counts as one HTTP request; messages on it count only against the connection's limit. Quotes, executes and maker calls from one IP share that IP's HTTP limit.

## How a swap works

1. The integrator calls `POST /rfq/v1/swaps/quote`. The call blocks for the auction window (100-5000 ms).
2. The server opens an opportunity and pushes it to every maker subscribed on the WebSocket.
3. Each interested maker calls `POST /rfq/v1/instructions/swap` with its price. The server returns the instructions for that bid.
4. The maker compiles them into a transaction with the user as fee payer and sends it in `post_bid` on the WebSocket, with every signature slot empty.
5. When the window closes, the server picks the best valid bid and returns its transaction to the integrator, still unsigned.
6. The integrator may write a recent blockhash over the quoted one. The user signs their slot and the integrator calls `POST /rfq/v1/swaps/execute`.
7. The server checks that nothing but the blockhash changed, adds its signature, and sends the transaction to the winning maker in `execute`.
8. The maker checks that the transaction is the bid it posted, signs last, and returns it in `send_transaction`. The server lands it and waits for confirmation.
9. Each maker hears its outcome over the WebSocket: `lost`, or `won` followed by `settled`, `failed` or `expired`.

A filled quote can be executed until its `expires_at`; rely on that value, not on a fixed number. A quote signed over its quoted blockhash also stops working when that blockhash expires, which can be sooner. Sign and execute in the same process that requested the quote.

## Wallets and funding

Maker and user must be different wallets. The server refuses a bid where they are the same.

**Maker wallet**

- Use a separate wallet for each maker key.
- Create the associated token account (ATA) for **both** mints of the pair before bidding. The maker's input-side account receives what the user sells and is not created by the program. The example bot refuses to start until both exist.
- Hold inventory of the token you pay out in its ATA. For SOL that means wrapped SOL in the wSOL ATA, not native SOL.
- The user pays the swap's transaction fee, so the maker only needs SOL for its own account rent.

With the [Solana CLI](https://solana.com/docs/intro/installation), this creates the USDC ATA and wraps 1 SOL into the wSOL ATA (creating it). Both commands sign and pay with the maker keypair on mainnet; send USDC inventory to the USDC ATA separately:

```bash
spl-token create-account EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v --owner "$(solana-keygen pubkey maker-keypair.json)" --fee-payer maker-keypair.json -u mainnet-beta
spl-token wrap 1 maker-keypair.json --fee-payer maker-keypair.json -u mainnet-beta
```

**User wallet**

- SOL for the transaction fee, plus about 0.00204 SOL of rent if the output token account does not exist yet. The program creates it.
- The input amount. With the default `wrap_and_unwrap_sol: true`, a SOL input is paid from native SOL and a SOL output arrives as native SOL. Any other input must sit in the user's ATA for that mint.

The quote endpoint checks the user's input balance before running an auction and answers `400` with the reason when it is short.

## Quickstart: maker (TypeScript)

Requires Node.js 24 or newer and a Solana mainnet RPC URL.

```bash
cd rfq/maker-ts
npm ci
cp .env.example .env
```

Edit `.env`: set `RFQ_MAKER_API_KEY`, `RPC_URL` and `KEYPAIR_PATH`. Create a keypair with `solana-keygen new --no-bip39-passphrase -o maker-keypair.json` if you need one. `DRY_RUN=true` is the default: the bot builds each bid and simulates it against your RPC without posting it. Set `DRY_RUN=false` to bid.

The bot posts the bid instructions as the server returns them, and signs that bid when it wins. A production maker should verify them before posting; `assembleBid` in `src/lib/transaction.ts` is the place to do it.

```bash
npm start
```

A bad key stops the bot at the WebSocket handshake:

```
maker stopped: WebSocket handshake to wss://api.dev.kamino.finance/rfq/v1/ws failed with HTTP 401: {"error":"invalid api key"}
```

With a valid key it logs the maker's inventory of both mints, `SEND {"method":"subscribe",...}`, then `RECV {"type":"subscribed"}`, and one line per opportunity. Nothing arrives until someone requests a quote, so run the taker example in a second terminal.

**Winning.** The bot keeps every bid transaction it posts until that bid's outcome arrives. When a bid wins and the user executes, the server sends `execute`; the bot signs the transaction only if it is one of those bids with nothing but the blockhash changed, and answers `send_transaction`. Keep the bot running until the outcome arrives: `execute` reaches only the connection that posted the bid, and a win that does not land is a strike. In dry-run mode nothing is posted, so nothing can win.

**Pricing.** The bot reads USD prices for both mints from `https://api.kamino.finance/prices?env=mainnet-beta&source=scope`, converts the input at mid, and keeps `SPREAD_BPS` for itself. It prices only from rows whose `oracleStatus` is `live`, and refuses the opportunity otherwise. It skips opportunities for other pairs, inputs worth more than `MAX_NOTIONAL_USD`, and quotes larger than its inventory. Each opportunity is checked against the full inventory, so concurrent bids can together promise more than you hold; keep `MAX_NOTIONAL_USD` modest. `MINT_A` and `MINT_B` choose the pair; both must be SPL Token mints (Token-2022 is not supported by this example).

**Bidding with a Jito bundle.** `swap-bundle.ts` is the same maker, but its swap also pays a Jito tip and each bid carries a second transaction, and the two land together as one Jito bundle. The second transaction is a placeholder memo; a real maker puts its own work there, such as a hedge of the filled swap. Your maker key needs the bundle permission from Kamino; without it every bid is refused with `this account is not allowed to post bundle bids`. Set `JITO_BLOCK_ENGINE_URL` and `JITO_TIP_LAMPORTS` in `.env`, and keep SOL in the maker wallet for the tip and the memo transaction's fee.

```bash
npm run start:bundle
```

This maker posts its swap unsigned, like the first example, with the tip appended to it and an unsigned memo transaction before it. When the bid wins and the user executes, the server sends `execute`; the bot checks and signs the swap as the first example does, signs the memo over the swap's blockhash, and sends the two to Jito itself. See [Bid with a Jito bundle](#bid-with-a-jito-bundle).

**Code map.** Each example file reads top to bottom as the steps of one bid. The steps themselves are in `src/lib/`, one file per concern, so you can take a file or replace one:

| File | What it holds |
|---|---|
| `src/swap.ts` | Example 1: post an unsigned bid, sign it on `execute` |
| `src/swap-bundle.ts` | Example 2: post an unsigned bid that pays a Jito tip, with a memo companion; sign it on `execute` and send the bundle to Jito |
| `src/lib/swap-bid.ts` | From an opportunity to a bid transaction: the steps both examples share |
| `src/lib/pricing.ts` | The price feed and the quote math |
| `src/lib/auction.ts` | The auction server API: WebSocket messages, the connection, the instructions call |
| `src/lib/transaction.ts` | Build, sign and encode transactions |
| `src/lib/execute.ts` | Keep posted bids; check and sign the transaction from `execute` |
| `src/lib/jito.ts` | The tip instruction, the memo companion and bundle submission |
| `src/lib/chain.ts` | Solana RPC reads: mints, balances, blockhash, simulation |
| `src/lib/config.ts` | `.env` settings and the maker keypair |
| `src/lib/errors.ts`, `src/lib/http.ts` | The error type and how an example exits on one, and the JSON request helper |

`swapBidDependencies` in `src/lib/swap-bid.ts` lists what a bid reads from outside: prices, inventory, a blockhash and the instructions call. To use your own prices, replace its `getUsdPrices` entry; to change the spread math, edit `quoteOutput` in `src/lib/pricing.ts`.

**Tests.**

```bash
npm run typecheck
npm test
```

The tests use no network. One of them compiles an instruction response in the dev server's format, for an example maker and user, from [`maker-ts/test/fixtures/swap-instructions-atomic.json`](maker-ts/test/fixtures/swap-instructions-atomic.json).

## Quickstart: integrator (Python)

Requires Python 3.11 or newer.

```bash
cd rfq/taker-py
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
python swap.py --help
```

Sell 0.01 SOL for USDC with a user keypair that is not your maker wallet. Create one with `solana-keygen new --no-bip39-passphrase -o user-keypair.json` if needed:

```bash
export RFQ_INTEGRATOR_API_KEY=replace-with-your-integrator-key
export RPC_URL=https://api.mainnet-beta.solana.com
python swap.py \
  --input-mint So11111111111111111111111111111111111111112 \
  --output-mint EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v \
  --amount 10000000 \
  --min-output 1000000 \
  --keypair user-keypair.json \
  --no-execute
```

`--no-execute` prints the quote and stops before signing, so you can check that makers bid without settling anything. Drop the flag to sign and execute. Amounts are base units: SOL has 9 decimals, USDC has 6.

`--min-output` is required. The script refuses a quote whose `output_amount` is below it, before signing. `output_amount` is the maker's gross bid, before Kamino's protocol fee, which the quote does not state; the user receives `output_amount` minus that fee. Set `--min-output` with room for it.

The script signs the transaction the server returns without inspecting its instructions, so it trusts the RFQ server to have built the swap you asked for. A production integration should decode the transaction and check the transfers before signing.

When the quoted transaction carries no signature, the script fetches a recent blockhash from `--rpc-url` (default `$RPC_URL`) and writes it over the quoted one before signing. Without an RPC URL it signs the quote as received and says so; the quoted blockhash stays valid until `expires_at`. A quote that already carries a signature is always signed as received.

A filled run prints the bid id, the output amount and the time left before `expires_at`. Without `--no-execute` it then prints what happened to the blockhash and each signature slot as `signed` or `empty`. After you sign, your slot is signed; the server signs at execute, and the maker signs last unless the quote arrived already signed. Without fills, it exits with `error: no fill: no_eligible_bid`. A bad key exits with `error: quote failed with HTTP 401: invalid api key`.

## Maker API

### Connect and subscribe

Open `wss://api.dev.kamino.finance/rfq/v1/ws` with `Authorization: Bearer <maker key>`. A bad key fails the upgrade with HTTP `401`. Then send:

```json
{"method": "subscribe", "params": {"mode": "swap"}}
```

The server answers `{"type": "subscribed"}`, then usually an `opportunities_snapshot` with what is already open. Ignore message types you do not recognise; the server may add new ones.

### Opportunities

`new_opportunity` and `opportunity_updated` carry an `opportunity`:

```json
{
  "id": "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
  "mode": "swap",
  "tx_version": 0,
  "input_mint": "So11111111111111111111111111111111111111112",
  "output_mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "input_amount": "10000000",
  "user_wallet": "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
  "wrap_and_unwrap_sol": true,
  "status": "active",
  "created_at": "2026-01-01T00:00:00Z",
  "expires_at": "2026-01-01T00:00:05Z"
}
```

The user sells `input_amount` of `input_mint` and the maker pays `output_mint`. Amounts are base-10 strings in base units. Bids must arrive before `expires_at`. `opportunity_updated` replaces everything the server said before about that opportunity. `opportunity_removed` means no more bids are accepted; its `mode` may be a value you do not know.

### Build the bid

```
POST /rfq/v1/instructions/swap
Authorization: Bearer <maker key>
```

```json
{
  "opportunity_id": "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
  "mode": "atomic",
  "maker": "<maker wallet>",
  "maker_input_account": "<maker token account for input_mint>",
  "maker_output_account": "<maker token account for output_mint>",
  "output_amount": "1500000",
  "deadline_secs": 120
}
```

`output_amount` is your bid: the gross amount of `output_mint` you pay, before protocol fees. The auction ranks on it. `deadline_secs` must be 30-180 and sets how long the transaction stays valid on chain.

The response:

```json
{"pre_ixs": ["<base64>", "<base64>"], "post_ixs": [], "fee_payer": "<user wallet>", "deadline": 1785749307}
```

Each entry is a base64 `kamino.api.v1.Instruction` protobuf. [`@kamino-finance/api-utils`](https://www.npmjs.com/package/@kamino-finance/api-utils) decodes it into an `@solana/kit` instruction (`decodeInstruction`). Then:

1. Compile `pre_ixs` followed by `post_ixs`, in order. For an atomic bid insert nothing between them; a [routed bid](#routed-bids) puts its route there.
2. Set the fee payer to `fee_payer`, which is the user, never the maker.
3. Use the opportunity's `tx_version` or lower (legacy counts as 0), and a recent blockhash. The example bot always builds v0, which every opportunity accepts.
4. Leave every signature slot empty (all zero bytes), the maker's included, except signers your route adds.
5. Hex-encode the serialized transaction, and keep it until the bid reaches a terminal status. You need it to check `execute`.

This call has no side effects. It creates no bid and reserves nothing.

### Instruction format

Each `pre_ixs` and `post_ixs` entry is one protobuf message, base64-encoded, with no length prefix or envelope. The response holds instructions only, no address lookup tables. The schema, for generating a decoder in other languages:

```proto
syntax = "proto3";
package kamino.api.v1;

message Instruction {
  bytes program_id = 1;
  repeated AccountMeta accounts = 2;
  bytes data = 3;
}

message AccountMeta {
  bytes pubkey = 1;
  bool is_signer = 2;
  bool is_writable = 3;
}
```

Every pubkey is exactly 32 raw bytes, not base58. Keep `accounts` in order, because the program reads them by position, pass `data` through as opaque bytes, and compile `is_signer` and `is_writable` unchanged. The signers are:

| Account | Signs | Writable |
|---|---|---|
| Maker wallet | `submit_bid` and the swap instructions | No |
| Server key (`server_pubkey` from `/config`) | `submit_bid` | No |
| User wallet, also the fee payer | The swap instructions | Yes |

For Rust, the public crate [`kamino-api-utils`](https://crates.io/crates/kamino-api-utils) has `decode_instruction`, which takes the bytes after base64-decoding. This Python decodes one entry without dependencies:

```python
import base64

def varint(buf, i):
    value = shift = 0
    while True:
        byte = buf[i]
        i += 1
        value |= (byte & 0x7F) << shift
        shift += 7
        if byte < 0x80:
            return value, i

def fields(buf):
    i = 0
    while i < len(buf):
        key, i = varint(buf, i)
        if key & 7 == 0:  # varint: the two bools
            value, i = varint(buf, i)
        else:  # length-delimited: bytes and AccountMeta
            size, i = varint(buf, i)
            value, i = buf[i:i + size], i + size
        yield key >> 3, value

def decode_instruction(b64):
    ix = {"program_id": b"", "accounts": [], "data": b""}
    for number, value in fields(base64.b64decode(b64)):
        if number == 2:
            meta = dict(fields(value))
            ix["accounts"].append((meta.get(1, b""), bool(meta.get(2)), bool(meta.get(3))))
        elif number in (1, 3):
            ix["program_id" if number == 1 else "data"] = value
    return ix
```

Each account comes back as `(pubkey, is_signer, is_writable)`.

### Routed bids

`mode` in the request chooses how you fill. The example bot implements `atomic` only.

| `mode` | `pre_ixs` | `post_ixs` | Fill |
|---|---|---|---|
| `atomic` | `submit_bid`, `swap` | empty | From inventory: `swap` moves the user's input to `maker_input_account` and pays `output_amount` from `maker_output_account` |
| `routed` | `submit_bid`, `swap_start` | `swap_end` | Through your own route, inside the same transaction |

In a routed bid, `swap_start` moves the user's input to `maker_input_account`. Compile `pre_ixs`, then your route, then `post_ixs`. The route spends from `maker_input_account` and fills `maker_output_account`, signed by the maker wallet. `swap_end` then pays `output_amount` from `maker_output_account`, split between the user and the protocol fee, whatever the route delivered. It fails only if the account holds less, so a short route is paid from your inventory: enforce your own minimum output inside the route.

- The route must not list the user's wallet, the user's token accounts for either mint, or the user's wSOL token account. The program rejects a transaction in which any other instruction writes to these accounts or has the user sign, and an account writable anywhere in a transaction is writable in every instruction that lists it.
- No route instruction may reference the server key, and durable-nonce transactions are refused.
- Any signer the route adds besides the maker must sign before you post. Only the user's, the server's and the maker's slots may be empty.
- The server checks that an atomic bid fits in one transaction. It cannot size a routed bid, so keep yours within 1232 bytes for v0 or 4096 for v1. A v0 bid may use your own address lookup tables.

Posting, winning and signing on `execute` work as for an atomic bid.

### Post the bid

```json
{"method": "post_bid", "params": {"opportunity_id": "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "bidder": "<maker wallet>", "output_amount": "1500000", "transaction": "<hex>"}}
```

Send the same `output_amount` you built the instructions with. The server acknowledges with `bid_result` carrying the stored bid and its `id`. A newer bid from you on the same opportunity replaces the older one.

Swap bids go over the WebSocket only. A bid must come from the connection that will sign it on `execute`; the REST bid route does not take swap bids.

### Sign the winning bid

When your bid has won and the user has executed, the server sends `execute` to the connection that posted the bid:

```json
{"type": "execute", "bid_id": "7c9e6679-7425-40de-944b-e07fc1f90ae7", "opportunity_id": "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "transaction": "<hex>"}
```

`transaction` is your bid over a recent blockhash, signed by the user and the server. Only your slot is empty. Before you sign, check that its message equals the message you posted with nothing but the blockhash different. That one comparison covers the fee payer, the signers, every account and every instruction. If it fails, or you posted no such bid, do not sign.

Then add your signature and send the transaction back on the same connection:

```json
{"method": "send_transaction", "params": {"bid_id": "7c9e6679-7425-40de-944b-e07fc1f90ae7", "transaction": "<hex>"}}
```

The server lands it and sends no reply; the outcome follows as a `bid_status_update`. A refused `send_transaction` gets an `error` frame with code `invalid_message`: the bid was not sent `execute` on this connection, the message changed, or a signature does not verify.

`send_transaction` is optional. You can land the signed transaction yourself, as well or instead. Either way, a win that does not land fails the bid and is a strike on your maker account, and repeated strikes suspend the account.

The WebSocket rate limit can drop a `send_transaction`. Sending it again is harmless, so the example bot resends every signed win still awaiting its outcome shortly after any `rate_limited` error. It stops resending a win once the bid's deadline has passed.

### Bid with a Jito bundle

A bundle bid carries companion transactions that must land with the swap, as one [Jito bundle](https://docs.jito.wtf/lowlatencytxnsend/). It is for swap opportunities only, and only for maker keys that Kamino has granted the bundle permission.

```json
{"method": "post_bid", "params": {"opportunity_id": "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "bidder": "<maker wallet>", "output_amount": "1500000", "transaction": "<hex>", "bundle": {"before": ["<hex>"], "after": []}}}
```

Post the swap exactly as a bid without a bundle: unsigned, with the user as fee payer. On top of that:

1. Post every transaction in `before` and `after` with its signature slots empty, like the swap; a signature there is ignored. You sign them when you land the bundle. The bundle lands as `before`, the swap, `after`, and holds at least one companion and at most 5 transactions in all. No two may have the same message.
2. The swap and every companion must carry a blockhash still valid when the auction closes.
3. Pay the Jito tip in the bundle. The example appends the tip transfer to the swap itself, so the tip is paid only if the swap lands, and puts the swap last, where Jito advises the tip to be. Your own instructions in the swap must not touch the user's accounts or need the user's or the server's signature, or the swap fails on chain.

When the bid wins and the user executes, the server sends `execute` with the swap only, as for a bid without a bundle; your companions are not sent back. Check and sign the swap as described in [Sign the winning bid](#sign-the-winning-bid). Sign your companions over the swap's blockhash, which is newer than the one they were posted with. Nothing you posted can land without the swap, because none of it was signed. Then send the swap and its companions, in landing order, to a Jito block engine as one bundle (`sendBundle`).

The server never broadcasts any part of a bundle, and `send_transaction` is refused for a bundle bid; the outcome follows as a `bid_status_update`. A bundle that does not land fails the bid and is a strike on your maker account.

### Bid outcomes

`bid_status_update` frames go only to the connection that posted the bid:

```json
{"type": "bid_status_update", "bid_id": "7c9e6679-7425-40de-944b-e07fc1f90ae7", "opportunity_id": "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "status": "failed", "reason": "transaction_failed"}
```

| Status | Meaning |
|---|---|
| `pending` | Accepted, auction still running |
| `won` | Selected. When the user executes, you get `execute` to sign; a bundle bid's swap then goes to Jito with its companions. The bid stays `won` until its outcome is known |
| `settled` | Landed on chain |
| `failed` | Did not settle; see `reason` |
| `lost` | Another bid won |
| `expired` | The bid timed out without settling, for example because the user did not execute |
| `replaced` | Withdrawn, never ranked: you posted a newer bid on the same opportunity |

Keep a posted bid transaction until its bid is `settled`, `failed`, `lost` or `expired`. A `replaced` bid cannot win, but the example bot keeps every transaction it posted on the opportunity, because it cannot tell which of its posts the server accepted.

`reason` values: `program_paused`, `account_not_found` (often an unfunded fee payer), `transaction_failed`, `delivery_shortfall` (the fill paid less than promised), `policy_violation` (the transaction was rejected as non-conforming; this counts against your maker record), `server_error`. New reasons may be added.

### What others can see

Every maker subscribed to `swap` receives every swap opportunity, including the user's wallet and amount. Bids are never broadcast: `bid_result`, `bid_status_update` and `execute` go only to the connection that posted the bid.

Two read routes need no key:

- `GET /rfq/v1/bids/{id}` returns a bid's maker, `output_amount`, status, transaction signature, mints and input amount. Anyone holding the id can read it, so do not publish bid ids.
- `GET /rfq/v1/makers/{pubkey}/stats` returns a maker wallet's public record: `total_quotes` (bids posted), `total_fills` (bids settled on chain), `fulfillment_rate`, `active`, `suspended_until`, `suspension_count`, `created_at`, `updated_at`, and `display_name`, a label Kamino may set for the maker, so treat it as public.

### WebSocket errors

A refused client message gets `{"type": "error", "code": "...", "error": "..."}`. Branch on `code`; `error` is free text.

| Code | Meaning |
|---|---|
| `rate_limited` | Too many messages. The message was dropped, and the error does not say which one |
| `invalid_message` | Malformed frame or field, or a refused `send_transaction`; resending it unchanged fails again |
| `too_many_pending_bids` | This connection has the maximum number of bids awaiting an outcome |
| `bid_rejected` | A well-formed bid was refused, for example a late bid, a wrong transaction version, or maker and user being the same wallet |
| `not_yet_servable` | The bid cannot be served in its current form; resending it unchanged fails again |
| `service_unavailable` | The server could not confirm whether the bid was admitted. You may resend the same bid while the auction is open |

### REST errors on `/instructions/swap`

| Status | Meaning |
|---|---|
| `400` | Invalid request, for example `deadline_secs` out of range, or a bid the server cannot plan |
| `401` | Missing or invalid maker key |
| `404` | No opportunity with that id |
| `409` | The opportunity is no longer accepting bids |
| `429` | Rate limited |
| `503` | Temporary; retry |

Every error body is `{"error": "<message>"}`.

## Integrator API

### Request a quote

```
POST /rfq/v1/swaps/quote
x-api-key: <integrator key>
```

```json
{
  "input_mint": "So11111111111111111111111111111111111111112",
  "output_mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "input_amount": "10000000",
  "user_wallet": "<user wallet>",
  "tx_version": 0,
  "auction_duration_ms": 1000,
  "wrap_and_unwrap_sol": true
}
```

`tx_version` (0 or 1) is the highest transaction version the user's wallet can sign and is required. `auction_duration_ms` is optional (100-5000; the server default applies when omitted). `wrap_and_unwrap_sol` is optional and defaults to `true`.

A fill:

```json
{"status": "filled", "bid_id": "7c9e6679-7425-40de-944b-e07fc1f90ae7", "transaction": "<hex>", "output_amount": "1500000", "expires_at": "2026-01-01T00:00:25Z"}
```

No fill, still HTTP `200`:

```json
{"status": "no_fill", "reason": "no_eligible_bid"}
```

`reason` is `no_eligible_bid` (no valid bid arrived), `resolution_failed` or `cosign_failed`. Request a new quote in every case.

Errors: `400` for a malformed request or a user who cannot fund the input (the message says what is missing), `401` for the key, `503` when the server is at capacity or cannot quote the output mint right now. None of them runs an auction, so retrying is safe.

### Sign

A filled quote is one of two kinds, told apart by its transaction:

- **No signature at all.** The maker signs after the user and the server. The quoted blockhash stays valid until `expires_at`. You may write a more recent one over it immediately before the user signs, fetched at `confirmed` commitment or stronger; change nothing else.
- **A signature present.** The maker has signed the quoted message. Sign the transaction exactly as quoted: a new blockhash would void that signature.

Then find the user's wallet among the transaction's signers, sign the message bytes with the user's key, and write the 64-byte signature into that slot. The server rejects a transaction whose message differs from the quote in anything but the blockhash of an unsigned quote.

The quote stays executable until `expires_at`. Show only fresh quotes: the lifetime leaves no time for a quote that waits on screen or in a cache.

### Execute

```
POST /rfq/v1/swaps/execute
```

```json
{"bid_id": "7c9e6679-7425-40de-944b-e07fc1f90ae7", "transaction": "<user-signed hex>"}
```

| Status | Meaning |
|---|---|
| `200` | The outcome is known: `status` is `settled` or `failed`, with `tx_signature` |
| `202` | Handed to the maker, and the outcome was not known when the server answered. `status` is usually `won`: poll `GET /rfq/v1/bids/{id}`. It can already be `settled` or `failed` |
| `400` | The message differs from the quote in more than its blockhash, the user's signature does not verify, or the blockhash is no longer valid. The quote stays executable, so sign again |
| `404` | No such winning bid |
| `410` | No longer executable: past `expires_at`, or another execute call for this bid got there first. The swap may still land: check `GET /rfq/v1/bids/{id}` before requesting a new quote |
| `500`, `503` | Server-side failure; the `error` message says whether to retry or request a new quote |

After a `202`, a `410`, or an execute call whose response never arrived, the transaction can still land until its blockhash expires. Check `GET /rfq/v1/bids/{id}`: while the bid is `won` its outcome is not known yet. `settled` means the swap went through. Request a new quote for the same swap only once the bid is `failed` or `expired`, or you may swap twice.

## Copying the examples

Each example directory is self-contained. Copy `maker-ts/` or `taker-py/` into your own project and change the pricing or the trade parameters. In `maker-ts/`, start from the example file that matches how you bid and keep the `src/lib/` files it imports. Never commit `.env`, API keys or keypair files.
