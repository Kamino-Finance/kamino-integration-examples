/**
 * Example 1: a swap maker that quotes one token pair from its own inventory.
 *
 * 1. An opportunity arrives: price it, ask the server for the bid instructions,
 *    compile them into a transaction with the user as fee payer.
 * 2. Post the bid unsigned, and keep it.
 * 3. The bid wins and the user signs: the server sends the transaction back in
 *    `execute`. Check that it is the bid that was posted, sign last, return it.
 *
 * The helpers in `lib/` hold each step. See `swap-bundle.ts` for the same maker
 * bidding with a Jito bundle.
 */
import { pathToFileURL } from "node:url";

import { createSolanaRpc, type KeyPairSigner, type Transaction } from "@solana/kit";

import {
  connectMaker,
  isTerminalBidStatus,
  opportunitiesFromSocketMessage,
  type MakerConnection,
  type Opportunity,
  type SendTransactionParams,
  type SocketMessage,
} from "./lib/auction.ts";
import { simulateTransaction, type SimulationResult } from "./lib/chain.ts";
import { loadConfig, loadMaker } from "./lib/config.ts";
import { runExample } from "./lib/errors.ts";
import { rememberBid, signExecute, type PostedBids } from "./lib/execute.ts";
import { type Market } from "./lib/pricing.ts";
import {
  BID_DEADLINE_SECS,
  loadMarket,
  logBidDecision,
  logInventory,
  prepareSwapBid,
  swapBidDependencies,
  type BidDecision,
  type SwapBidDependencies,
} from "./lib/swap-bid.ts";
import { encodeTransaction } from "./lib/transaction.ts";

/** How long the bot waits after a `rate_limited` error before it resends. */
const RESEND_DELAY_MS = 1_000;

export interface SwapMaker {
  maker: KeyPairSigner;
  market: Market;
  deps: SwapBidDependencies;
  simulate(transaction: Transaction): Promise<SimulationResult>;
  /** true: build and simulate each bid without posting it. */
  dryRun: boolean;
  /** The bids posted and not yet resolved, kept to check `execute` against. */
  postedBids: PostedBids;
  /** Signed wins sent in `send_transaction` and not yet resolved, by bid id, kept to resend. */
  sentTransactions: Map<string, SendTransactionParams>;
  /** true while a resend after a `rate_limited` error waits to be sent. */
  resendScheduled: boolean;
}

/** Steps 1 and 2: build the bid and post it with every signature slot empty. */
export async function bidOnSwap(
  opportunity: Opportunity,
  context: SwapMaker,
  connection: MakerConnection,
): Promise<BidDecision> {
  const bid = await prepareSwapBid(opportunity, context.maker.address, context.market, context.deps);

  if (bid.kind === "skip") return bid;

  if (context.dryRun) return { kind: "simulated_not_posted", simulation: await context.simulate(bid.transaction) };

  const transaction = encodeTransaction(bid.transaction);
  rememberBid(context.postedBids, opportunity.id, { transaction });

  connection.send({
    method: "post_bid",
    params: {
      opportunity_id: opportunity.id,
      bidder: context.maker.address,
      output_amount: bid.outputAmount.toString(),
      transaction,
    },
  });

  return { kind: "bid" };
}

/** Routes one server frame. Step 3 happens on `execute`. */
export function handleMessage(message: SocketMessage, context: SwapMaker, connection: MakerConnection): void {
  for (const opportunity of opportunitiesFromSocketMessage(message)) {
    bidOnSwap(opportunity, context, connection)
      .then((decision) => logBidDecision(opportunity.id, decision))
      .catch((error: unknown) => console.error(`opportunity ${opportunity.id} failed:`, error));
  }

  if (message.type === "execute") {
    signExecute(message, context.postedBids, context.maker)
      // The reply is optional: a maker can land the signed transaction itself, as well
      // or instead. A win that does not land is a strike on the maker's account either way.
      .then((params) => {
        context.sentTransactions.set(params.bid_id, params);
        // Past its deadline the swap cannot land, so there is nothing left to resend. This
        // also drops a win whose final status never arrives or arrived before this point.
        setTimeout(() => context.sentTransactions.delete(params.bid_id), BID_DEADLINE_SECS * 1_000).unref();
        connection.send({ method: "send_transaction", params });
      })
      .catch((error: unknown) => console.error("nothing sent:", error));
  }

  // The server drops a message over its rate limit and does not say which one. Sending
  // a signed win again is harmless, and a win that never lands is a strike.
  if (message.type === "error" && message.code === "rate_limited" && !context.resendScheduled) {
    context.resendScheduled = true;
    setTimeout(() => {
      context.resendScheduled = false;

      for (const params of context.sentTransactions.values()) connection.send({ method: "send_transaction", params });
    }, RESEND_DELAY_MS);
  }

  if (message.type === "bid_status_update" && isTerminalBidStatus(message.status)) {
    context.postedBids.delete(message.opportunity_id);
    context.sentTransactions.delete(message.bid_id);
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const maker = await loadMaker(config.keypairPath);
  const rpc = createSolanaRpc(config.rpcUrl);
  const market = await loadMarket(rpc, config);
  const deps = swapBidDependencies(rpc, config, maker.address);

  console.info(`maker ${maker.address} starting${config.dryRun ? " in dry-run mode" : ""}`);

  const context: SwapMaker = {
    maker,
    market,
    deps,
    simulate: (transaction) => simulateTransaction(rpc, transaction),
    dryRun: config.dryRun,
    postedBids: new Map(),
    sentTransactions: new Map(),
    resendScheduled: false,
  };

  await connectMaker({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    beforeSubscribe: () => logInventory(market, deps),
    onMessage: (message, connection) => handleMessage(message, context, connection),
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) runExample(main);
