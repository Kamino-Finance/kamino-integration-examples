import {
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  signatureBytes,
  verifySignature,
  type KeyPairSigner,
} from "@solana/kit";
import { describe, expect, it, vi } from "vitest";

import { signExecute, type PostedBids } from "../src/lib/execute.ts";
import { bidOnSwap, handleMessage, type SwapMaker } from "../src/swap.ts";
import {
  FIXED_MAKER,
  FIXED_MAKER_SOL_ATA,
  FIXED_MAKER_USDC_ATA,
  OTHER,
  SOL,
  USDC,
  USER,
  fixedMaker,
  market,
  opportunity,
  recordingConnection,
  successfulDeps,
} from "./support.ts";

function swapMaker(maker: KeyPairSigner, overrides: Partial<SwapMaker> = {}): SwapMaker {
  return {
    maker,
    market,
    deps: successfulDeps(),
    simulate: vi.fn().mockResolvedValue({ err: null, logs: [] }),
    dryRun: false,
    postedBids: new Map(),
    sentTransactions: new Map(),
    resendScheduled: false,
    ...overrides,
  };
}

describe("steps 1 and 2: bid on a swap", () => {
  it.each([
    ["an unsupported pair", { output_mint: OTHER }, "unsupported mint pair"],
    ["a same-mint pair", { output_mint: SOL }, "unsupported mint pair"],
    ["the maker as user", { user_wallet: FIXED_MAKER }, "user_wallet equals maker"],
  ])("skips %s before any network call", async (_name, overrides, reason) => {
    const context = swapMaker(await fixedMaker());
    await expect(bidOnSwap(opportunity(overrides), context, recordingConnection()))
      .resolves.toEqual({ kind: "skip", reason });
    expect(context.deps.getUsdPrices).not.toHaveBeenCalled();
    expect(context.deps.getSwapInstructions).not.toHaveBeenCalled();
  });

  it.each([
    ["input worth more than the notional cap", { input_amount: "7000000000" }, 1_000_000_000n, /worth more than 1000 USD/],
    ["inventory below the quote", {}, 149_849_999n, /insufficient inventory: have=149849999 need=149850000/],
  ])("skips %s without requesting instructions", async (_name, overrides, inventory, reason) => {
    const context = swapMaker(await fixedMaker(), { deps: successfulDeps({ inventory }) });
    const decision = await bidOnSwap(opportunity(overrides), context, recordingConnection());
    expect(decision).toEqual({ kind: "skip", reason: expect.stringMatching(reason) });
    expect(context.deps.getSwapInstructions).not.toHaveBeenCalled();
  });

  it("posts a v0 transaction paid by the user and signed by nobody, and keeps it", async () => {
    const context = swapMaker(await fixedMaker());
    const connection = recordingConnection();

    await expect(bidOnSwap(opportunity(), context, connection)).resolves.toEqual({ kind: "bid" });

    expect(context.deps.getSwapInstructions).toHaveBeenCalledWith({
      opportunity_id: "opportunity",
      mode: "atomic",
      maker: FIXED_MAKER,
      maker_input_account: FIXED_MAKER_SOL_ATA,
      maker_output_account: FIXED_MAKER_USDC_ATA,
      output_amount: "149850000",
      deadline_secs: 120,
    });
    const { transaction } = context.postedBids.get("opportunity")![0]!;
    expect(connection.send).toHaveBeenCalledExactlyOnceWith({
      method: "post_bid",
      params: { opportunity_id: "opportunity", bidder: FIXED_MAKER, output_amount: "149850000", transaction },
    });
    const wire = getTransactionDecoder().decode(Buffer.from(transaction, "hex"));
    const compiled = getCompiledTransactionMessageDecoder().decode(wire.messageBytes);
    expect(compiled.version).toBe(0);
    expect(compiled.staticAccounts[0]).toBe(USER);
    expect(wire.signatures).toEqual({ [USER]: null, [FIXED_MAKER]: null });
  });

  it("simulates instead of posting in dry-run mode", async () => {
    const context = swapMaker(await fixedMaker(), { dryRun: true });
    const connection = recordingConnection();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    await expect(bidOnSwap(opportunity(), context, connection))
      .resolves.toEqual({ kind: "simulated_not_posted", simulation: { err: null, logs: [] } });
    expect(context.simulate).toHaveBeenCalledOnce();
    expect(connection.send).not.toHaveBeenCalled();
    expect(context.postedBids.size).toBe(0);
    vi.restoreAllMocks();
  });
});

describe("step 3: execute", () => {
  const USER_SIGNATURE = signatureBytes(new Uint8Array(64).fill(9));
  const messageDecoder = getCompiledTransactionMessageDecoder();
  /** The maker always builds v0. */
  type CompiledMessage = Extract<ReturnType<typeof messageDecoder.decode>, { version: 0 }>;

  /** Posts one bid and returns the store the maker would hold for it. */
  async function postBid(maker: KeyPairSigner): Promise<PostedBids> {
    const context = swapMaker(maker);
    await bidOnSwap(opportunity(), context, recordingConnection());

    return context.postedBids;
  }

  /** The frame the server sends: the posted bid over another blockhash, signed by the user, then `change` applied. */
  function executeFrame(postedBids: PostedBids, change: (message: CompiledMessage) => CompiledMessage = (message) => message) {
    const posted = getTransactionDecoder().decode(Buffer.from(postedBids.get("opportunity")![0]!.transaction, "hex"));
    const message = change({ ...messageDecoder.decode(posted.messageBytes) as CompiledMessage, lifetimeToken: USDC });

    const transaction = getTransactionEncoder().encode({
      messageBytes: getCompiledTransactionMessageEncoder().encode(message) as typeof posted.messageBytes,
      signatures: { ...posted.signatures, [USER]: USER_SIGNATURE },
    });

    return {
      type: "execute" as const,
      bid_id: "bid",
      opportunity_id: "opportunity",
      transaction: Buffer.from(transaction).toString("hex"),
    };
  }

  it("signs its own bid over the server's blockhash and returns it for send_transaction", async () => {
    const maker = await fixedMaker();
    const postedBids = await postBid(maker);
    const execute = executeFrame(postedBids);

    const params = await signExecute(execute, postedBids, maker);

    const received = getTransactionDecoder().decode(Buffer.from(execute.transaction, "hex"));
    const signed = getTransactionDecoder().decode(Buffer.from(params.transaction, "hex"));
    expect(params.bid_id).toBe("bid");
    expect(signed.messageBytes).toEqual(received.messageBytes);
    expect(Buffer.from(signed.signatures[USER]!)).toEqual(Buffer.from(USER_SIGNATURE));
    await expect(verifySignature(maker.keyPair.publicKey, signed.signatures[FIXED_MAKER]!, signed.messageBytes))
      .resolves.toBe(true);
    // Nothing but the maker's 64 signature bytes differs from the frame that arrived.
    expect(params.transaction.length).toBe(execute.transaction.length);
    expect(params.transaction.replace(Buffer.from(signed.signatures[FIXED_MAKER]!).toString("hex"), "0".repeat(128)))
      .toBe(execute.transaction);
  });

  it.each([
    ["a changed instruction", (message: CompiledMessage) => ({
      ...message,
      instructions: message.instructions.map((instruction) => ({ ...instruction, data: Uint8Array.of(2) })),
    })],
    ["a changed account", (message: CompiledMessage) => ({
      ...message,
      staticAccounts: message.staticAccounts.map((account) => (account === FIXED_MAKER || account === USER ? account : OTHER)),
    })],
    ["a changed fee payer", (message: CompiledMessage) => ({
      ...message,
      staticAccounts: message.staticAccounts.map((account) => (account === USER ? OTHER : account)),
    })],
  ])("refuses %s", async (_name, change) => {
    const maker = await fixedMaker();
    const postedBids = await postBid(maker);

    await expect(signExecute(executeFrame(postedBids, change), postedBids, maker))
      .rejects.toThrowError(expect.objectContaining({ name: "MakerError", message: expect.stringMatching(/not a posted bid/) }));
  });

  it("refuses an execute for a bid it did not post", async () => {
    const maker = await fixedMaker();
    const execute = executeFrame(await postBid(maker));

    await expect(signExecute(execute, new Map(), maker))
      .rejects.toThrowError(expect.objectContaining({ name: "MakerError", message: expect.stringMatching(/no bid is stored/) }));
  });

  it("answers execute with send_transaction, and forgets the bid when it settles", async () => {
    const maker = await fixedMaker();
    const context = swapMaker(maker);
    const connection = recordingConnection();
    await bidOnSwap(opportunity(), context, connection);
    const execute = executeFrame(context.postedBids);

    handleMessage(execute, context, connection);

    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledTimes(2));
    expect(connection.send.mock.lastCall![0]).toMatchObject({ method: "send_transaction", params: { bid_id: "bid" } });

    handleMessage({ type: "bid_status_update", bid_id: "bid", opportunity_id: "opportunity", status: "settled" }, context, connection);
    expect(context.postedBids.size).toBe(0);
  });

  it("resends send_transaction after a rate_limited error, until the bid resolves", async () => {
    const context = swapMaker(await fixedMaker());
    const connection = recordingConnection();
    await bidOnSwap(opportunity(), context, connection);
    handleMessage(executeFrame(context.postedBids), context, connection);
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledTimes(2));
    const sent = connection.send.mock.lastCall![0];
    const rateLimited = { type: "error" as const, code: "rate_limited", error: "rate limit exceeded: too many messages" };
    vi.useFakeTimers();

    try {
      handleMessage(rateLimited, context, connection);
      handleMessage(rateLimited, context, connection);
      vi.advanceTimersByTime(999);
      expect(connection.send).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(1);
      expect(connection.send).toHaveBeenCalledTimes(3);
      expect(connection.send).toHaveBeenLastCalledWith(sent);

      handleMessage({ type: "bid_status_update", bid_id: "bid", opportunity_id: "opportunity", status: "settled" }, context, connection);
      handleMessage(rateLimited, context, connection);
      vi.advanceTimersByTime(1_000);
      expect(connection.send).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops resending a win once its deadline has passed, even without a final status", async () => {
    // Only setTimeout is faked, so the clock moves only when the test advances it.
    vi.useFakeTimers({ toFake: ["setTimeout"] });

    try {
      const context = swapMaker(await fixedMaker());
      const connection = recordingConnection();
      await bidOnSwap(opportunity(), context, connection);
      handleMessage(executeFrame(context.postedBids), context, connection);

      while (connection.send.mock.calls.length < 2) await new Promise((resolve) => setImmediate(resolve));
      const rateLimited = { type: "error" as const, code: "rate_limited", error: "rate limit exceeded: too many messages" };

      vi.advanceTimersByTime(118_000);
      handleMessage(rateLimited, context, connection);
      vi.advanceTimersByTime(1_000);
      expect(connection.send).toHaveBeenCalledTimes(3);

      handleMessage(rateLimited, context, connection);
      vi.advanceTimersByTime(1_000);
      expect(connection.send).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the stored bid when an older bid on the opportunity is replaced", async () => {
    const context = swapMaker(await fixedMaker());
    const connection = recordingConnection();
    await bidOnSwap(opportunity(), context, connection);

    handleMessage({ type: "bid_status_update", bid_id: "bid", opportunity_id: "opportunity", status: "replaced" }, context, connection);

    expect(context.postedBids.get("opportunity")).toHaveLength(1);
  });
});
