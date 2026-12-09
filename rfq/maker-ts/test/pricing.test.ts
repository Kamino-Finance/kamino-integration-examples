import { describe, expect, it } from "vitest";

import { PRICE_SCALE, parseUsdPrice, quoteOutput, usdPriceSchema, type Token } from "../src/lib/pricing.ts";
import { SOL, USDC, sol, usdc } from "./support.ts";

describe("pricing", () => {
  it.each([
    ["62.67226219085386", 62_672_262_190_853_860_000_000_000n],
    ["0.99984965", 999_849_650_000_000_000_000_000n],
    ["1", PRICE_SCALE],
  ])("parses the USD price %s exactly", (value, expected) => {
    expect(usdPriceSchema.parse(value)).toBe(expected);
  });

  it.each(["0", "-1", "1.5.2", "not-a-price", "1.2345678901234567890123456"])("rejects the price %s", (value) => {
    expect(usdPriceSchema.safeParse(value).success).toBe(false);
  });

  it("finds a mint's price among unvalidated other rows and names a missing one", () => {
    const rows = [
      { mint: USDC, usdPrice: "1", oracleStatus: "live" },
      { mint: SOL, usdPrice: "150.5", oracleStatus: "live" },
      { mint: "other", usdPrice: "bad" },
    ];

    expect(parseUsdPrice(rows, SOL)).toBe(1505n * PRICE_SCALE / 10n);
    expect(() => parseUsdPrice([rows[0]], SOL)).toThrowError(/absent from the prices response/);
  });

  it.each(["stale", "missing"])("refuses a %s oracle price", (oracleStatus) => {
    expect(() => parseUsdPrice([{ mint: SOL, usdPrice: "150", oracleStatus }], SOL))
      .toThrowError(expect.objectContaining({ name: "MakerError", message: expect.stringMatching(/expected a live oracle price/) }));
  });

  it.each([
    ["1 SOL to USDC at $150, 10 bps", 1_000_000_000n, sol, 150n, usdc, 1n, 10n, 149_850_000n],
    ["150 USDC to SOL at $150, 10 bps", 150_000_000n, usdc, 1n, sol, 150n, 10n, 999_000_000n],
    ["1 SOL to USDC at mid", 1_000_000_000n, sol, 150n, usdc, 1n, 0n, 150_000_000n],
    ["1 USDC base unit floors to 6 lamports", 1n, usdc, 1n, sol, 150n, 0n, 6n],
  ] as const)("quotes %s", (_name, amount, input, inputUsd, output, outputUsd, spreadBps, expected) => {
    const priced = (token: Token, usd: bigint) => ({ ...token, usdPrice: usd * PRICE_SCALE });
    expect(quoteOutput(amount, priced(input, inputUsd), priced(output, outputUsd), spreadBps)).toBe(expected);
  });
});
