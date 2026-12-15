/**
 * From a swap opportunity to a bid transaction: the steps both swap examples share.
 *
 * `prepareSwapBid` decides whether to bid, prices the swap, asks the server for the
 * instructions and compiles them. What happens to the transaction next is the
 * difference between the examples, so it stays in each example file.
 */
import { type Address, type BlockhashLifetimeConstraint, type Instruction, type Transaction } from "@solana/kit";

import {
  requestSwapInstructions,
  type Opportunity,
  type SwapInstructionsRequest,
  type SwapInstructionsResponse,
} from "./auction.ts";
import {
  findAssociatedTokenAddress,
  getRecentBlockhash,
  loadToken,
  readTokenBalance,
  type Rpc,
  type SimulationResult,
} from "./chain.ts";
import { type MakerConfig } from "./config.ts";
import { fetchUsdPrices, formatAmount, PRICE_SCALE, quoteOutput, type Market, type UsdPrices } from "./pricing.ts";
import { assembleBid, decodeWireInstructions } from "./transaction.ts";

/**
 * How long a bid's swap stays valid on chain, from when its instructions are built.
 * Must stay within the server's accepted range of 30-180 seconds.
 */
export const BID_DEADLINE_SECS = 120;

/** Everything `prepareSwapBid` reads from outside. Swap one entry to plug in your own source. */
export interface SwapBidDependencies {
  getUsdPrices(inputMint: Address, outputMint: Address): Promise<UsdPrices>;
  /** The maker's inventory of `mint`, in base units. */
  readBalance(mint: Address): Promise<bigint>;
  getBlockhash(): Promise<BlockhashLifetimeConstraint>;
  getSwapInstructions(request: SwapInstructionsRequest): Promise<SwapInstructionsResponse>;
}

/** The dependencies the examples run with: Kamino prices, the configured RPC, the auction server. */
export function swapBidDependencies(rpc: Rpc, config: MakerConfig, maker: Address): SwapBidDependencies {
  return {
    getUsdPrices: fetchUsdPrices,
    readBalance: async (mint) => readTokenBalance(rpc, maker, mint),
    getBlockhash: async () => getRecentBlockhash(rpc),
    getSwapInstructions: async (request) => requestSwapInstructions(config.baseUrl, config.apiKey, request),
  };
}

/** The pair the maker quotes, with each mint's decimals read from chain. */
export async function loadMarket(rpc: Rpc, config: MakerConfig): Promise<Market> {
  return {
    tokens: [await loadToken(rpc, "MINT_A", config.mints[0]), await loadToken(rpc, "MINT_B", config.mints[1])],
    spreadBps: config.spreadBps,
    maxNotionalUsd: config.maxNotionalUsd,
  };
}

/** Logs the inventory of both mints. It fails when a token account is missing, before any bid. */
export async function logInventory(market: Market, deps: SwapBidDependencies): Promise<void> {
  await Promise.all(market.tokens.map(async ({ mint, decimals }) => {
    console.info(`inventory: ${formatAmount(await deps.readBalance(mint), decimals)} of ${mint}`);
  }));
}

export type PreparedSwapBid =
  | { kind: "skip"; reason: string }
  | {
    kind: "bid";
    /** The gross amount of the output mint the maker pays, in base units. */
    outputAmount: bigint;
    /** The bid transaction with every signature slot empty. */
    transaction: Transaction;
    /** The blockhash the transaction was built on, for transactions that must share it. */
    blockhash: BlockhashLifetimeConstraint;
  };

/** `appended` are the maker's own instructions, placed after the server's. */
export async function prepareSwapBid(
  opportunity: Opportunity,
  maker: Address,
  market: Market,
  deps: SwapBidDependencies,
  appended: readonly Instruction[] = [],
): Promise<PreparedSwapBid> {
  if (opportunity.user_wallet === maker) {
    return { kind: "skip", reason: "user_wallet equals maker" };
  }

  const input = market.tokens.find((token) => token.mint === opportunity.input_mint);
  const output = market.tokens.find((token) => token.mint === opportunity.output_mint);

  if (input === undefined || output === undefined || input === output) {
    return { kind: "skip", reason: "unsupported mint pair" };
  }

  const inputAmount = BigInt(opportunity.input_amount);

  const [makerInputAccount, makerOutputAccount, prices, inventory, blockhash] = await Promise.all([
    findAssociatedTokenAddress(maker, input.mint),
    findAssociatedTokenAddress(maker, output.mint),
    deps.getUsdPrices(input.mint, output.mint),
    deps.readBalance(output.mint),
    deps.getBlockhash(),
  ]);

  const notional = inputAmount * prices.input / 10n ** BigInt(input.decimals);

  if (notional > market.maxNotionalUsd * PRICE_SCALE) {
    return { kind: "skip", reason: `input worth more than ${market.maxNotionalUsd} USD` };
  }

  const outputAmount = quoteOutput(
    inputAmount,
    { ...input, usdPrice: prices.input },
    { ...output, usdPrice: prices.output },
    market.spreadBps,
  );

  console.info(
    `opportunity ${opportunity.id}: user sells ${formatAmount(inputAmount, input.decimals)} of ${input.mint}; ` +
      `offering ${formatAmount(outputAmount, output.decimals)} of ${output.mint} ` +
      `(inventory ${formatAmount(inventory, output.decimals)})`,
  );

  if (outputAmount === 0n) return { kind: "skip", reason: "quoted output amount is zero" };

  if (inventory < outputAmount) {
    return { kind: "skip", reason: `insufficient inventory: have=${inventory} need=${outputAmount}` };
  }

  const response = await deps.getSwapInstructions({
    opportunity_id: opportunity.id,
    mode: "atomic",
    maker,
    maker_input_account: makerInputAccount,
    maker_output_account: makerOutputAccount,
    output_amount: outputAmount.toString(),
    deadline_secs: BID_DEADLINE_SECS,
  });

  const transaction = assembleBid({
    instructions: [...decodeWireInstructions([...response.pre_ixs, ...response.post_ixs]), ...appended],
    feePayer: response.fee_payer,
    blockhash,
  });

  return { kind: "bid", outputAmount, transaction, blockhash };
}

/** What an example did with one opportunity. */
export type BidDecision =
  | { kind: "bid" }
  | { kind: "simulated_not_posted"; simulation: SimulationResult }
  | { kind: "skip"; reason: string };

export function logBidDecision(opportunityId: string, decision: BidDecision): void {
  if (decision.kind === "skip") console.info(`skipping ${opportunityId}: ${decision.reason}`);
  else if (decision.kind === "simulated_not_posted") {
    if (decision.simulation.err === null) {
      console.info(`dry run: bid for ${opportunityId} simulated, NOT posted`, decision.simulation);
    } else {
      console.error(`dry run: simulation failed for ${opportunityId}, NOT posted`, decision.simulation);
    }
  }
}
