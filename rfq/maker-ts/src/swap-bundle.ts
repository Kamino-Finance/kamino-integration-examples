/**
 * Example 2: the swap maker from `swap.ts`, bidding with a Jito bundle.
 *
 * A bundle bid carries companion transactions that must land with the swap, in one
 * Jito bundle. The maker's API account needs the bundle permission from Kamino.
 *
 * 1. An opportunity arrives: build the swap transaction as `swap.ts` does, with the
 *    Jito tip appended to it, so the tip is paid only if the swap lands.
 * 2. Post the swap unsigned, as `swap.ts` does, with one companion on the same
 *    blockhash, also unsigned: a placeholder memo, where a real maker would put its own
 *    work. Keep both.
 * 3. The bid wins and the user signs: the server sends the swap back in `execute`.
 *    Check that it is the bid that was posted, sign it, sign the companion over the
 *    swap's new blockhash, and send the two to Jito. The server never broadcasts a
 *    bundle, and nothing the maker posted could land without it.
 */
import { pathToFileURL } from "node:url";

import { createSolanaRpc, signTransaction, type Address, type KeyPairSigner, type Transaction } from "@solana/kit";

import {
  connectMaker,
  isTerminalBidStatus,
  opportunitiesFromSocketMessage,
  type BidBundle,
  type ExecuteMessage,
  type MakerConnection,
  type Opportunity,
  type SocketMessage,
} from "./lib/auction.ts";
import { simulateTransaction, type SimulationResult } from "./lib/chain.ts";
import { loadConfig, loadMaker } from "./lib/config.ts";
import { MakerError, runExample } from "./lib/errors.ts";
import { matchExecute, rememberBid, type PostedBids } from "./lib/execute.ts";
import { buildMemoTransaction, fetchTipAccounts, loadJitoConfig, sendBundle, tipInstruction } from "./lib/jito.ts";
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
import { blockhashOf, decodeTransaction, encodeTransaction, overBlockhash, signAsMaker } from "./lib/transaction.ts";

export interface SwapBundleMaker {
  maker: KeyPairSigner;
  market: Market;
  deps: SwapBidDependencies;
  simulate(transaction: Transaction): Promise<SimulationResult>;
  /** true: build and simulate each bid without posting it. */
  dryRun: boolean;
  /** A Jito tip account, and the tip each bid pays to it. */
  tipAccount: Address;
  tipLamports: bigint;
  /** The bids posted and not yet resolved, with their companions, kept to check and sign on `execute`. */
  postedBids: PostedBids;
  /** Sends the winning bundle and returns Jito's bundle id. */
  sendBundle(transactions: readonly string[]): Promise<string>;
}

/** Steps 1 and 2: build the swap with the tip in it, and post it unsigned after its companion. */
export async function bidOnSwapWithBundle(
  opportunity: Opportunity,
  context: SwapBundleMaker,
  connection: MakerConnection,
): Promise<BidDecision> {
  const tip = tipInstruction(context.maker.address, context.tipAccount, context.tipLamports);
  const bid = await prepareSwapBid(opportunity, context.maker.address, context.market, context.deps, [tip]);

  if (bid.kind === "skip") return bid;

  // Only the swap is simulated: the companion is a memo the maker pays for.
  if (context.dryRun) return { kind: "simulated_not_posted", simulation: await context.simulate(bid.transaction) };

  // Like the swap's, the companion's blockhash must still be valid when the auction closes.
  const companion = encodeTransaction(buildMemoTransaction({
    maker: context.maker.address,
    memo: `hello from a krfq maker: ${opportunity.id}`,
    blockhash: bid.blockhash,
  }));

  // The bundle lands as: `before`, the swap, `after`. Jito advises paying the tip in
  // the last transaction, so the swap that carries it goes last.
  const bundle: BidBundle = { before: [companion], after: [] };
  const transaction = encodeTransaction(bid.transaction);
  rememberBid(context.postedBids, opportunity.id, { transaction, bundle });

  connection.send({
    method: "post_bid",
    params: {
      opportunity_id: opportunity.id,
      bidder: context.maker.address,
      output_amount: bid.outputAmount.toString(),
      transaction,
      bundle,
    },
  });

  return { kind: "bid" };
}

/** Step 3: sign the swap from `execute`, sign its companions over its blockhash, and send the bundle to Jito. */
export async function landBundle(execute: ExecuteMessage, context: SwapBundleMaker): Promise<string> {
  const { received, posted: { bundle } } = matchExecute(execute, context.postedBids);

  if (bundle === undefined) {
    throw new MakerError(`execute for bid ${execute.bid_id} refused: its posted bid has no companions`);
  }

  const transaction = encodeTransaction(await signAsMaker(received, context.maker));

  // The swap's blockhash is newer than the one the companions were posted with, which
  // may expire first. On the swap's blockhash the whole bundle lives as long.
  // The maker key alone signs them here; a companion with other signers needs those too.
  const blockhash = blockhashOf(received);
  const sign = async (companion: string) =>
    encodeTransaction(await signTransaction([context.maker.keyPair], overBlockhash(decodeTransaction(companion), blockhash)));

  const before = await Promise.all(bundle.before.map(sign));
  const after = await Promise.all(bundle.after.map(sign));

  return context.sendBundle([...before, transaction, ...after]);
}

/** Routes one server frame. Step 3 happens on `execute`. */
export function handleMessage(message: SocketMessage, context: SwapBundleMaker, connection: MakerConnection): void {
  for (const opportunity of opportunitiesFromSocketMessage(message)) {
    bidOnSwapWithBundle(opportunity, context, connection)
      .then((decision) => logBidDecision(opportunity.id, decision))
      .catch((error: unknown) => console.error(`opportunity ${opportunity.id} failed:`, error));
  }

  // There is no `send_transaction` for a bundle bid: the maker lands the bundle itself.
  // A bundle that does not land is a strike on the maker's account.
  if (message.type === "execute") {
    landBundle(message, context)
      .then((bundleId) => console.info(`bundle ${bundleId} sent for bid ${message.bid_id}`))
      .catch((error: unknown) => console.error(`bundle for bid ${message.bid_id} not sent:`, error));
  }

  if (message.type === "bid_status_update" && isTerminalBidStatus(message.status)) {
    context.postedBids.delete(message.opportunity_id);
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
    postedBids: new Map(),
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
