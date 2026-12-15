import {
  address,
  blockhash,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  getU64Decoder,
  signatureBytes,
  verifySignature,
  type KeyPairSigner,
} from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildMemoTransaction, fetchTipAccounts, loadJitoConfig, sendBundle } from "../src/lib/jito.ts";
import { encodeTransaction } from "../src/lib/transaction.ts";
import { bidOnSwapWithBundle, handleMessage, landBundle, type SwapBundleMaker } from "../src/swap-bundle.ts";
import { FIXED_MAKER, OTHER, USDC, USER, fixedMaker, market, opportunity, recordingConnection, successfulDeps } from "./support.ts";

const TIP_ACCOUNT = address("96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5");
const BLOCK_ENGINE = "https://jito.example";

function bundleMaker(maker: KeyPairSigner, overrides: Partial<SwapBundleMaker> = {}): SwapBundleMaker {
  return {
    maker,
    market,
    deps: successfulDeps(),
    simulate: vi.fn().mockResolvedValue({ err: null, logs: [] }),
    dryRun: false,
    tipAccount: TIP_ACCOUNT,
    tipLamports: 10_000n,
    postedBids: new Map(),
    sendBundle: vi.fn().mockResolvedValue("bundle-id"),
    ...overrides,
  };
}

describe("steps 1 and 2: bid on a swap with a bundle", () => {
  it("posts the swap with the tip in it after its companion, both unsigned, and keeps both", async () => {
    const maker = await fixedMaker();
    const context = bundleMaker(maker);
    const connection = recordingConnection();

    await expect(bidOnSwapWithBundle(opportunity(), context, connection)).resolves.toEqual({ kind: "bid" });

    const message = connection.send.mock.calls[0]![0];
    if (message.method !== "post_bid") throw new Error("expected post_bid");
    expect(message.params).toMatchObject({ opportunity_id: "opportunity", bidder: FIXED_MAKER, output_amount: "149850000" });
    expect(message.params.bundle?.before).toHaveLength(1);
    expect(message.params.bundle?.after).toEqual([]);

    // The swap: every slot empty, as for a bid without a bundle, and the tip last.
    const swap = getTransactionDecoder().decode(Buffer.from(message.params.transaction, "hex"));
    expect(swap.signatures).toEqual({ [USER]: null, [FIXED_MAKER]: null });
    expect(context.postedBids.get("opportunity")).toEqual([{ transaction: message.params.transaction, bundle: message.params.bundle }]);

    const compiledSwap = getCompiledTransactionMessageDecoder().decode(swap.messageBytes);
    if (compiledSwap.version !== 0) throw new Error("expected a v0 swap");
    const tip = compiledSwap.instructions.at(-1)!;
    expect(compiledSwap.staticAccounts[tip.programAddressIndex]).toBe("11111111111111111111111111111111");
    expect(tip.accountIndices!.map((index) => compiledSwap.staticAccounts[index])).toEqual([FIXED_MAKER, TIP_ACCOUNT]);
    expect(Buffer.from(tip.data!.subarray(0, 4))).toEqual(Buffer.from([2, 0, 0, 0]));
    expect(getU64Decoder().decode(tip.data!.subarray(4))).toBe(10_000n);

    // The companion: one memo the maker pays for, unsigned, on the swap's blockhash.
    const companion = getTransactionDecoder().decode(Buffer.from(message.params.bundle!.before[0]!, "hex"));
    const compiled = getCompiledTransactionMessageDecoder().decode(companion.messageBytes);
    if (compiled.version !== "legacy") throw new Error("expected a legacy companion");
    expect(companion.signatures).toEqual({ [FIXED_MAKER]: null });
    expect(compiled.lifetimeToken).toBe(compiledSwap.lifetimeToken);
    expect(compiled.instructions).toHaveLength(1);
    expect(Buffer.from(compiled.instructions[0]!.data!).toString()).toBe("hello from a krfq maker: opportunity");
  });

  it("gives two opportunities different companions on one blockhash", async () => {
    const context = bundleMaker(await fixedMaker());
    const connection = recordingConnection();

    await bidOnSwapWithBundle(opportunity({ id: "first" }), context, connection);
    await bidOnSwapWithBundle(opportunity({ id: "second" }), context, connection);

    const companions = connection.send.mock.calls.map(([message]) => (message.method === "post_bid" ? message.params.bundle?.before[0] : undefined));
    expect(companions[0]).not.toBe(companions[1]);
  });

  it("simulates instead of posting in dry-run mode", async () => {
    const context = bundleMaker(await fixedMaker(), { dryRun: true });
    const connection = recordingConnection();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    await expect(bidOnSwapWithBundle(opportunity(), context, connection))
      .resolves.toEqual({ kind: "simulated_not_posted", simulation: { err: null, logs: [] } });
    expect(connection.send).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

/** A memo companion paid by the maker, with a fixed text, unsigned. */
function memo(maker: KeyPairSigner, text: string): string {
  return encodeTransaction(buildMemoTransaction({
    maker: maker.address,
    memo: text,
    blockhash: { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 1n },
  }));
}

describe("step 3: execute", () => {
  const USER_SIGNATURE = signatureBytes(new Uint8Array(64).fill(9));
  const messageDecoder = getCompiledTransactionMessageDecoder();

  /** The frame the server sends: a posted swap over another blockhash, signed by the user. */
  function executeFrame(context: SwapBundleMaker, bid = 0) {
    const posted = getTransactionDecoder().decode(Buffer.from(context.postedBids.get("opportunity")![bid]!.transaction, "hex"));
    const message = { ...messageDecoder.decode(posted.messageBytes), lifetimeToken: USDC };

    const transaction = getTransactionEncoder().encode({
      messageBytes: getCompiledTransactionMessageEncoder().encode(message) as typeof posted.messageBytes,
      signatures: { ...posted.signatures, [USER]: USER_SIGNATURE },
    });

    return { type: "execute" as const, bid_id: "bid", opportunity_id: "opportunity", transaction: Buffer.from(transaction).toString("hex") };
  }

  it("signs the swap and every companion over the swap's blockhash, and sends the bundle in landing order", async () => {
    const maker = await fixedMaker();
    const context = bundleMaker(maker);
    await bidOnSwapWithBundle(opportunity(), context, recordingConnection());
    context.postedBids.get("opportunity")![0]!.bundle = { before: [memo(maker, "first"), memo(maker, "second")], after: [memo(maker, "last")] };
    const execute = executeFrame(context);

    await expect(landBundle(execute, context)).resolves.toBe("bundle-id");

    const [legs] = vi.mocked(context.sendBundle).mock.calls[0]!;
    const decoded = legs.map((leg) => getTransactionDecoder().decode(Buffer.from(leg, "hex")));
    expect(decoded).toHaveLength(4);

    const swap = decoded[2]!;
    expect(swap.messageBytes).toEqual(getTransactionDecoder().decode(Buffer.from(execute.transaction, "hex")).messageBytes);
    expect(Buffer.from(swap.signatures[USER]!)).toEqual(Buffer.from(USER_SIGNATURE));
    await expect(verifySignature(maker.keyPair.publicKey, swap.signatures[FIXED_MAKER]!, swap.messageBytes)).resolves.toBe(true);

    // Each companion is the posted one, in its place, moved to the swap's blockhash and signed.
    for (const [index, text] of [[0, "first"], [1, "second"], [3, "last"]] as const) {
      const companion = decoded[index]!;
      const message = messageDecoder.decode(companion.messageBytes);
      if (message.version !== "legacy") throw new Error("expected a legacy companion");
      expect(message.lifetimeToken).toBe(USDC);
      expect(Buffer.from(message.instructions[0]!.data!).toString()).toBe(text);
      await expect(verifySignature(maker.keyPair.publicKey, companion.signatures[FIXED_MAKER]!, companion.messageBytes)).resolves.toBe(true);
    }
  });

  it("lands a swap with its own companions when a later bid on the opportunity carried others", async () => {
    const maker = await fixedMaker();
    const context = bundleMaker(maker);
    await bidOnSwapWithBundle(opportunity(), context, recordingConnection());
    // A re-bid with a different swap; if the server refused it, the first swap can still win.
    context.tipLamports = 20_000n;
    await bidOnSwapWithBundle(opportunity(), context, recordingConnection());

    const [first, second] = context.postedBids.get("opportunity")!;
    first!.bundle = { before: [memo(maker, "hedge for the first bid")], after: [] };
    second!.bundle = { before: [memo(maker, "hedge for the second bid")], after: [] };

    await landBundle(executeFrame(context, 0), context);

    const [legs] = vi.mocked(context.sendBundle).mock.calls[0]!;
    const companion = messageDecoder.decode(getTransactionDecoder().decode(Buffer.from(legs[0]!, "hex")).messageBytes);
    if (companion.version !== "legacy") throw new Error("expected a legacy companion");
    expect(legs).toHaveLength(2);
    expect(Buffer.from(companion.instructions[0]!.data!).toString()).toBe("hedge for the first bid");
  });

  it("sends nothing for an execute it did not post a bid for", async () => {
    const maker = await fixedMaker();
    const posting = bundleMaker(maker);
    await bidOnSwapWithBundle(opportunity(), posting, recordingConnection());
    const context = bundleMaker(maker);

    await expect(landBundle(executeFrame(posting), context)).rejects.toThrowError(/no bid is stored/);
    expect(context.sendBundle).not.toHaveBeenCalled();
  });

  it("lands the bundle on execute, sends nothing back, and forgets the bid when it settles", async () => {
    const context = bundleMaker(await fixedMaker());
    const connection = recordingConnection();
    await bidOnSwapWithBundle(opportunity(), context, connection);
    vi.spyOn(console, "info").mockImplementation(() => undefined);

    handleMessage(executeFrame(context), context, connection);

    await vi.waitFor(() => expect(context.sendBundle).toHaveBeenCalledOnce());
    expect(connection.send).toHaveBeenCalledOnce();

    handleMessage({ type: "bid_status_update", bid_id: "bid", opportunity_id: "opportunity", status: "settled" }, context, connection);
    expect(context.postedBids.size).toBe(0);
    vi.restoreAllMocks();
  });
});

describe("Jito config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ["999", /minimum tip is 1000 lamports\n.*at JITO_TIP_LAMPORTS/],
    ["1.5", /expected a whole number of lamports\n.*at JITO_TIP_LAMPORTS/],
    ["abc", /expected a whole number of lamports\n.*at JITO_TIP_LAMPORTS/],
    ["1000", null],
  ])("checks the tip %s against Jito's minimum", (tip, refusal) => {
    vi.spyOn(process, "loadEnvFile").mockImplementation(() => undefined);
    vi.stubEnv("JITO_BLOCK_ENGINE_URL", BLOCK_ENGINE);
    vi.stubEnv("JITO_TIP_LAMPORTS", tip);

    if (refusal === null) expect(loadJitoConfig()).toEqual({ blockEngineUrl: BLOCK_ENGINE, tipLamports: 1_000n });
    else expect(loadJitoConfig).toThrowError(expect.objectContaining({ name: "MakerError", message: expect.stringMatching(refusal) }));
  });
});

describe("Jito block engine", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const reply = (body: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...(body as object) }));

  it("sends a bundle as base64 transactions and returns the bundle id", async () => {
    const fetchFn = vi.fn().mockResolvedValue(reply({ result: "bundle-id" }));
    vi.stubGlobal("fetch", fetchFn);

    await expect(sendBundle(BLOCK_ENGINE, ["01ab", "02cd"])).resolves.toBe("bundle-id");

    expect(fetchFn).toHaveBeenCalledExactlyOnceWith(`${BLOCK_ENGINE}/api/v1/bundles`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendBundle", params: [["Aas=", "As0="], { encoding: "base64" }] }),
    });
  });

  it("retries a refused bundle", async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(reply({ error: { code: -32097, message: "rate limited" } }))
      .mockResolvedValueOnce(reply({ result: "bundle-id" }));
    vi.stubGlobal("fetch", fetchFn);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers();

    const sent = sendBundle(BLOCK_ENGINE, ["01ab"]);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(sent).resolves.toBe("bundle-id");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("gives up after five attempts", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => reply({ error: "no" }));
    vi.stubGlobal("fetch", fetchFn);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.useFakeTimers();

    const sent = expect(sendBundle(BLOCK_ENGINE, ["01ab"])).rejects.toThrowError(/Jito sendBundle failed/);
    await vi.runAllTimersAsync();

    await sent;
    expect(fetchFn).toHaveBeenCalledTimes(5);
  });

  it("reads the tip accounts", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply({ result: [TIP_ACCOUNT, OTHER] })));

    await expect(fetchTipAccounts(BLOCK_ENGINE)).resolves.toEqual([TIP_ACCOUNT, OTHER]);
  });
});
