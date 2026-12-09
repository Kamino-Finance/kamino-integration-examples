/** Fixtures shared by the tests. Nothing here touches the network. */
import { encodeInstruction } from "@kamino-finance/api-utils";
import { AccountRole, address, createKeyPairSignerFromPrivateKeyBytes, type KeyPairSigner } from "@solana/kit";
import { vi } from "vitest";

import { type MakerConnection, type Opportunity } from "../src/lib/auction.ts";
import { PRICE_SCALE, type Market, type Token } from "../src/lib/pricing.ts";
import { type SwapBidDependencies } from "../src/lib/swap-bid.ts";

export const SOL = address("So11111111111111111111111111111111111111112");
export const USDC = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const USER = address("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");
export const OTHER = address("3b8X44fLF9ooXaUm3hhSgjpmVs6rZZ3pPoGnGahc3Uu7");
export const sol: Token = { mint: SOL, decimals: 9 };
export const usdc: Token = { mint: USDC, decimals: 6 };
export const market: Market = { tokens: [sol, usdc], spreadBps: 10n, maxNotionalUsd: 1_000n };

/** Fixed key so its associated token accounts can be written as literals. */
export const fixedMaker = (): Promise<KeyPairSigner> => createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
export const FIXED_MAKER = address("GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB");
export const FIXED_MAKER_SOL_ATA = "59btS1MqkxUBx9sHGorTuLAHMbCzzJmjagXiEac3Mtb2";
export const FIXED_MAKER_USDC_ATA = "7woc3ajaGMMXczFYjxon4aQoHH3j126fMUR9c58eHRsK";

export function opportunity(overrides: Partial<Opportunity> = {}): Opportunity {
  return {
    id: "opportunity",
    mode: "swap",
    input_mint: SOL,
    output_mint: USDC,
    input_amount: "1000000000",
    user_wallet: USER,
    wrap_and_unwrap_sol: true,
    status: "active",
    created_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-01T00:00:01Z",
    ...overrides,
  };
}

/** Dependencies for a 1 SOL to USDC swap at $150, answered with one instruction the user and the maker sign. */
export function successfulDeps({ inventory = 1_000_000_000n } = {}): SwapBidDependencies {
  const instruction = Buffer.from(encodeInstruction({
    programAddress: address("11111111111111111111111111111111"),
    accounts: [
      { address: USER, role: AccountRole.WRITABLE_SIGNER },
      { address: FIXED_MAKER, role: AccountRole.WRITABLE_SIGNER },
    ],
    data: Uint8Array.of(1),
  })).toString("base64");

  return {
    getUsdPrices: vi.fn().mockResolvedValue({ input: 150n * PRICE_SCALE, output: PRICE_SCALE }),
    readBalance: vi.fn().mockResolvedValue(inventory),
    getBlockhash: vi.fn().mockResolvedValue({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1n }),
    getSwapInstructions: vi.fn().mockResolvedValue({ pre_ixs: [instruction], post_ixs: [], fee_payer: USER, deadline: 1 }),
  };
}

/** A connection that records what the maker sends. */
export function recordingConnection() {
  return { send: vi.fn<MakerConnection["send"]>() };
}
