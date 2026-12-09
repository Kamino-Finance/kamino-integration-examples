/**
 * Example 2: the swap maker from `swap.ts`, bidding with a Jito bundle.
 *
 * A bundle bid carries extra transactions that must land with the swap, in one
 * Jito bundle. Here it is one transaction that pays the Jito tip. The maker's API
 * account needs the bundle permission from Kamino.
 *
 * 1. An opportunity arrives: build the swap transaction exactly as `swap.ts` does.
 * 2. Sign the maker's slot now, build and sign the tip transaction on the same
 *    blockhash, and post both. A bundle bid is signed when it is posted, because
 *    the bundle must stay valid as posted.
 * 3. The bid wins and the user signs: the server adds its signature and sends every
 *    transaction back in `execute_bundle`. Send them to Jito. The server never
 *    broadcasts a bundle.
 */
import { pathToFileURL } from "node:url";

import { createSolanaRpc, type Address, type KeyPairSigner, type Transaction } from "@solana/kit";

import {
  connectMaker,
  opportunitiesFromSocketMessage,
  type MakerConnection,
  type Opportunity,
  type SocketMessage,
} from "./lib/auction.ts";
import { simulateTransaction, type SimulationResult } from "./lib/chain.ts";
import { loadConfig, loadMaker } from "./lib/config.ts";
import { runExample } from "./lib/errors.ts";
import { buildTipTransaction, fetchTipAccounts, loadJitoConfig, sendBundle } from "./lib/jito.ts";
import { type Market } from "./lib/pricing.ts";
import {
  loadMarket,
  logBidDecision,
  logInventory,
  prepareSwapBid,
  swapBidDependencies,
  type BidDecision,
  type SwapBidDependencies,
} from "./lib/swap-bid.ts";
import { encodeTransaction, signAsMaker } from "./lib/transaction.ts";

export interface SwapBundleMaker {
  maker: KeyPairSigner;
  market: Market;
  deps: SwapBidDependencies;
  simulate(transaction: Transaction): Promise<SimulationResult>;
  /** true: build and simulate each bid without posting it. */
  dryRun: boolean;
  /** A Jito tip account, and the tip each bid's tip transaction pays to it. */
  tipAccount: Address;
  tipLamports: bigint;
  /** Sends the winning bundle and returns Jito's bundle id. */
  sendBundle(transactions: readonly string[]): Promise<string>;
}

/** Steps 1 and 2: build the swap, sign it, and post it with the tip transaction after it. */
export async function bidOnSwapWithBundle(
  opportunity: Opportunity,
  context: SwapBundleMaker,
  connection: MakerConnection,
): Promise<BidDecision> {
  const bid = await prepareSwapBid(opportunity, context.maker.address, context.market, context.deps);

  if (bid.kind === "skip") return bid;

  // Only the swap is simulated: the tip is a plain transfer from the maker.
  if (context.dryRun) return { kind: "simulated_not_posted", simulation: await context.simulate(bid.transaction) };

  const swap = await signAsMaker(bid.transaction, context.maker);

  const tip = await buildTipTransaction({
    maker: context.maker,
    tipAccount: context.tipAccount,
    lamports: context.tipLamports,
    memo: opportunity.id,
    blockhash: bid.blockhash,
  });

  connection.send({
    method: "post_bid",
    params: {
      opportunity_id: opportunity.id,
      bidder: context.maker.address,
      output_amount: bid.outputAmount.toString(),
      transaction: encodeTransaction(swap),
      // The bundle lands as: `before`, the swap, `after`.
      bundle: { before: [], after: [encodeTransaction(tip)] },
    },
  });

  return { kind: "bid" };
}

/** Routes one server frame. Step 3 happens on `execute_bundle`. */
export function handleMessage(message: SocketMessage, context: SwapBundleMaker, connection: MakerConnection): void {
  for (const opportunity of opportunitiesFromSocketMessage(message)) {
    bidOnSwapWithBundle(opportunity, context, connection)
      .then((decision) => logBidDecision(opportunity.id, decision))
      .catch((error: unknown) => console.error(`opportunity ${opportunity.id} failed:`, error));
  }

  if (message.type === "execute_bundle") {
    if (context.dryRun) {
      console.warn(`dry run: execute_bundle for bid ${message.bid_id} not sent to Jito`);

      return;
    }

    // Nothing is signed here: the maker signed every transaction of its own when it
    // posted the bid. A bundle that does not land is a strike on the maker's account.
    context.sendBundle(message.transactions)
      .then((bundleId) => console.info(`bundle ${bundleId} sent for bid ${message.bid_id}`))
      .catch((error: unknown) => console.error(`bundle for bid ${message.bid_id} not sent:`, error));
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const jito = loadJitoConfig();
  const maker = await loadMaker(config.keypairPath);
  const rpc = createSolanaRpc(config.rpcUrl);
  const market = await loadMarket(rpc, config);
  const deps = swapBidDependencies(rpc, config, maker.address);
  // Jito asks clients to spread tips over its accounts, so pick one at random.
  const tipAccounts = await fetchTipAccounts(jito.blockEngineUrl);
  const tipAccount = tipAccounts[Math.floor(Math.random() * tipAccounts.length)]!;

  console.info(`maker ${maker.address} starting with Jito bundles${config.dryRun ? " in dry-run mode" : ""}`);

  const context: SwapBundleMaker = {
    maker,
    market,
    deps,
    simulate: (transaction) => simulateTransaction(rpc, transaction),
    dryRun: config.dryRun,
    tipAccount,
    tipLamports: jito.tipLamports,
    sendBundle: (transactions) => sendBundle(jito.blockEngineUrl, transactions),
  };

  await connectMaker({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    beforeSubscribe: () => logInventory(market, deps),
    onMessage: (message, connection) => handleMessage(message, context, connection),
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) runExample(main);
