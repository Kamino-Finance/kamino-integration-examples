/**
 * Pricing: what the maker offers for a swap.
 *
 * This is the part to replace with your own model. The examples only need
 * `Market`, a price for each mint, and `quoteOutput`.
 */
import { type Address } from "@solana/kit";
import { z } from "zod";

import { MakerError, parseOrThrow } from "./errors.ts";
import { fetchJson } from "./http.ts";

/** USD prices are carried as integers scaled by 10^24, so no float touches an amount. */
const PRICE_DECIMALS = 24;
export const PRICE_SCALE = 10n ** BigInt(PRICE_DECIMALS);
const BPS_SCALE = 10_000n;
const PRICES_URL = "https://api.kamino.finance/prices?env=mainnet-beta&source=scope";

export interface Token {
  mint: Address;
  decimals: number;
}

export interface Market {
  tokens: readonly [Token, Token];
  /** Kept by the maker: the user receives mid minus this many basis points. */
  spreadBps: bigint;
  /** Opportunities whose input is worth more than this are skipped. */
  maxNotionalUsd: bigint;
}

/** An exact decimal USD price string, scaled to PRICE_SCALE. Zero is refused. */
export const usdPriceSchema = z
  .string()
  .regex(
    new RegExp(`^(0|[1-9][0-9]*)(\\.[0-9]{1,${PRICE_DECIMALS}})?$`),
    `expected a decimal string with at most ${PRICE_DECIMALS} decimals`,
  )
  .transform((value) => {
    const [whole = "", fraction = ""] = value.split(".");

    return BigInt(whole + fraction.padEnd(PRICE_DECIMALS, "0"));
  })
  .refine((scaled) => scaled !== 0n, "expected a price above zero");

const PriceRowSchema = z.looseObject({
  mint: z.string(),
  usdPrice: usdPriceSchema,
  oracleStatus: z.literal("live", { error: "expected a live oracle price" }),
});

/** Finds `mint` in a Kamino prices response. Rows for other mints are never validated. */
export function parseUsdPrice(rows: readonly unknown[], mint: Address): bigint {
  const row = rows.find((candidate) => z.looseObject({ mint: z.literal(mint) }).safeParse(candidate).success);

  if (row === undefined) throw new MakerError(`mint ${mint} is absent from the prices response`);

  return parseOrThrow(PriceRowSchema, row, `price row for ${mint} is invalid`).usdPrice;
}

export interface UsdPrices {
  input: bigint;
  output: bigint;
}

export async function fetchUsdPrices(inputMint: Address, outputMint: Address): Promise<UsdPrices> {
  const rows = await fetchJson(PRICES_URL, {}, z.array(z.unknown()));

  return { input: parseUsdPrice(rows, inputMint), output: parseUsdPrice(rows, outputMint) };
}

/**
 * Output offered for `inputAmount`: the mid-price conversion minus `spreadBps`,
 * floored so rounding never gives away more than the spread allows.
 */
export function quoteOutput(
  inputAmount: bigint,
  input: Token & { usdPrice: bigint },
  output: Token & { usdPrice: bigint },
  spreadBps: bigint,
): bigint {
  return (inputAmount * input.usdPrice * 10n ** BigInt(output.decimals) * (BPS_SCALE - spreadBps)) /
    (output.usdPrice * 10n ** BigInt(input.decimals) * BPS_SCALE);
}

/** Base units to an exact decimal string, for logs. */
export function formatAmount(baseUnits: bigint, decimals: number): string {
  const digits = baseUnits.toString().padStart(decimals + 1, "0");
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  const whole = digits.slice(0, digits.length - decimals);

  return fraction === "" ? whole : `${whole}.${fraction}`;
}
