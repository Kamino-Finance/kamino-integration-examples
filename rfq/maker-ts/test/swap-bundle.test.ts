import {
  address,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getU64Decoder,
  verifySignature,
  type KeyPairSigner,
} from "@solana/kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchTipAccounts, loadJitoConfig, sendBundle } from "../src/lib/jito.ts";
import { bidOnSwapWithBundle, handleMessage, type SwapBundleMaker } from "../src/swap-bundle.ts";
import { FIXED_MAKER, OTHER, USER, fixedMaker, market, opportunity, recordingConnection, successfulDeps } from "./support.ts";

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
    sendBundle: vi.fn().mockResolvedValue("bundle-id"),
    ...overrides,
  };
}

describe("steps 1 and 2: bid on a swap with a bundle", () => {
  it("posts the swap signed by the maker, with a signed tip transaction after it", async () => {
    const maker = await fixedMaker();
    const connection = recordingConnection();

    await expect(bidOnSwapWithBundle(opportunity(), bundleMaker(maker), connection)).resolves.toEqual({ kind: "bid" });

    const message = connection.send.mock.calls[0]![0];
    if (message.method !== "post_bid") throw new Error("expected post_bid");
    expect(message.params).toMatchObject({ opportunity_id: "opportunity", bidder: FIXED_MAKER, output_amount: "149850000" });
    expect(message.params.bundle?.before).toEqual([]);
    expect(message.params.bundle?.after).toHaveLength(1);

    // The swap: the maker's slot is signed, the user's waits for the user.
    const swap = getTransactionDecoder().decode(Buffer.from(message.params.transaction, "hex"));
    expect(swap.signatures[USER]).toBeNull();
    await expect(verifySignature(maker.keyPair.publicKey, swap.signatures[FIXED_MAKER]!, swap.messageBytes)).resolves.toBe(true);

    // The tip: paid and fully signed by the maker, on the swap's blockhash, named after the opportunity.
    const tip = getTransactionDecoder().decode(Buffer.from(message.params.bundle!.after[0]!, "hex"));
    const compiled = getCompiledTransactionMessageDecoder().decode(tip.messageBytes);
    if (compiled.version !== "legacy") throw new Error("expected a legacy tip transaction");
    expect(Object.keys(tip.signatures)).toEqual([FIXED_MAKER]);
    await expect(verifySignature(maker.keyPair.publicKey, tip.signatures[FIXED_MAKER]!, tip.messageBytes)).resolves.toBe(true);
    expect(compiled.lifetimeToken).toBe(getCompiledTransactionMessageDecoder().decode(swap.messageBytes).lifetimeToken);

    const [transfer, memo] = compiled.instructions;
    expect(compiled.staticAccounts[transfer!.programAddressIndex]).toBe("11111111111111111111111111111111");
    expect(transfer!.accountIndices!.map((index) => compiled.staticAccounts[index])).toEqual([FIXED_MAKER, TIP_ACCOUNT]);
    expect(Buffer.from(transfer!.data!.subarray(0, 4))).toEqual(Buffer.from([2, 0, 0, 0]));
    expect(getU64Decoder().decode(transfer!.data!.subarray(4))).toBe(10_000n);
    expect(Buffer.from(memo!.data!).toString()).toBe("opportunity");
  });

  it("gives two opportunities different tip transactions on one blockhash", async () => {
    const context = bundleMaker(await fixedMaker());
    const connection = recordingConnection();

    await bidOnSwapWithBundle(opportunity({ id: "first" }), context, connection);
    await bidOnSwapWithBundle(opportunity({ id: "second" }), context, connection);

    const tips = connection.send.mock.calls.map(([message]) => (message.method === "post_bid" ? message.params.bundle?.after[0] : undefined));
    expect(tips[0]).not.toBe(tips[1]);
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

describe("step 3: execute_bundle", () => {
  it("sends the transactions to Jito in the order the server gave", async () => {
    const context = bundleMaker(await fixedMaker());

    handleMessage(
      { type: "execute_bundle", bid_id: "bid", opportunity_id: "opportunity", transactions: ["01ab", "02cd"] },
      context,
      recordingConnection(),
    );

    expect(context.sendBundle).toHaveBeenCalledExactlyOnceWith(["01ab", "02cd"]);
  });

  it("sends nothing to Jito in dry-run mode", async () => {
    const context = bundleMaker(await fixedMaker(), { dryRun: true });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    handleMessage(
      { type: "execute_bundle", bid_id: "bid", opportunity_id: "opportunity", transactions: ["01ab", "02cd"] },
      context,
      recordingConnection(),
    );

    expect(context.sendBundle).not.toHaveBeenCalled();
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
