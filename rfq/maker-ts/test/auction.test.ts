import { address } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";

import { forLog, opportunitiesFromSocketMessage, parseSocketMessage, requestSwapInstructions } from "../src/lib/auction.ts";
import { MakerError } from "../src/lib/errors.ts";
import { FIXED_MAKER, FIXED_MAKER_SOL_ATA, FIXED_MAKER_USDC_ATA, USER, opportunity } from "./support.ts";

describe("swap instructions request", () => {
  const request = {
    opportunity_id: "opportunity",
    mode: "atomic" as const,
    maker: FIXED_MAKER,
    maker_input_account: address(FIXED_MAKER_SOL_ATA),
    maker_output_account: address(FIXED_MAKER_USDC_ATA),
    output_amount: "10",
    deadline_secs: 120,
  };

  it("posts the request with the maker key as a bearer token", async () => {
    const response = { pre_ixs: ["AA=="], post_ixs: [], fee_payer: USER, deadline: 123 };
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify(response)));
    vi.stubGlobal("fetch", fetchFn);

    try {
      await expect(requestSwapInstructions("https://rfq.example/rfq/v1", "maker-key", request)).resolves.toEqual(response);
      expect(fetchFn).toHaveBeenCalledWith("https://rfq.example/rfq/v1/instructions/swap", {
        method: "POST",
        headers: { Authorization: "Bearer maker-key", "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["an HTTP error", new Response('{"error":"opportunity is not active"}', { status: 409 }), /HTTP 409: .*not active/],
    ["an invalid fee payer", new Response(JSON.stringify({ pre_ixs: [], post_ixs: [], fee_payer: "nope", deadline: 1 })), /fee_payer/],
  ])("reports %s as a MakerError", async (_name, response, message) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    try {
      await expect(requestSwapInstructions("https://rfq.example/rfq/v1", "maker-key", request))
        .rejects.toThrowError(expect.objectContaining({ name: "MakerError", message: expect.stringMatching(message) }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("socket frames", () => {
  const frame = (value: unknown) => parseSocketMessage(Buffer.from(JSON.stringify(value)));

  it("routes snapshot, new and updated opportunities through one path", () => {
    const snapshot = frame({ type: "opportunities_snapshot", opportunities: [opportunity({ id: "a" }), opportunity({ id: "b" })] });
    const created = frame({ type: "new_opportunity", opportunity: opportunity({ id: "c" }) });
    const updated = frame({ type: "opportunity_updated", opportunity: opportunity({ id: "d" }) });
    expect([snapshot, created, updated].flatMap(opportunitiesFromSocketMessage).map(({ id }) => id))
      .toEqual(["a", "b", "c", "d"]);
  });

  it.each([
    { type: "error", code: "rate_limited", error: "too many messages" },
    { type: "execute", bid_id: "bid", opportunity_id: "opportunity", transaction: "01ab" },
    { type: "execute_bundle", bid_id: "bid", opportunity_id: "opportunity", transactions: ["01ab", "02cd"] },
    { type: "opportunity_removed", id: "opportunity", mode: "a_mode_added_later" },
    { type: "bid_status_update", bid_id: "bid", opportunity_id: "opportunity", status: "failed", reason: "a_new_reason" },
    {
      type: "bid_result",
      bid: {
        id: "bid", opportunity_id: "opportunity", bidder: FIXED_MAKER, output_amount: "10",
        status: "pending", created_at: "2026-01-01T00:00:00Z", added_later: 42,
      },
    },
  ])("accepts $type with server-extensible values", (value) => {
    expect(frame(value)).toEqual(value);
  });

  it("ignores frame types it does not know", () => {
    expect(frame({ type: "added_later", anything: true })).toEqual({ type: "ignored" });
  });

  it.each([
    ["error without code", { type: "error", error: "rate limited" }],
    ["negative input_amount", { type: "new_opportunity", opportunity: opportunity({ input_amount: "-1" }) }],
    ["status without opportunity_id", { type: "bid_status_update", bid_id: "bid", status: "failed" }],
    ["execute with a non-hex transaction", { type: "execute", bid_id: "bid", opportunity_id: "opportunity", transaction: "01zz" }],
    ["execute_bundle without transactions", { type: "execute_bundle", bid_id: "bid", opportunity_id: "opportunity", transactions: [] }],
  ])("rejects %s", (_name, value) => {
    expect(() => frame(value)).toThrowError(MakerError);
  });
});

describe("frame logging", () => {
  it.each([
    [
      { method: "send_transaction" as const, params: { bid_id: "bid", transaction: "01ab" } },
      '{"method":"send_transaction","params":{"bid_id":"bid","transaction":"<omitted>"}}',
    ],
    [
      { type: "execute" as const, bid_id: "bid", opportunity_id: "opportunity", transaction: "01ab" },
      '{"type":"execute","bid_id":"bid","opportunity_id":"opportunity","transaction":"<omitted>"}',
    ],
    [
      { type: "execute_bundle" as const, bid_id: "bid", opportunity_id: "opportunity", transactions: ["01ab", "02cd"] },
      '{"type":"execute_bundle","bid_id":"bid","opportunity_id":"opportunity","transactions":"<omitted>"}',
    ],
  ])("logs a frame with its ids and without its transaction", (frame, logged) => {
    expect(forLog(frame)).toBe(logged);
  });
});
