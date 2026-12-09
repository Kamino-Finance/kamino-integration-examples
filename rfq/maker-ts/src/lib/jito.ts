/**
 * Jito bundles: the tip transaction a bundle bid carries, and sending the winning
 * bundle to a Jito block engine. Only the bundle example uses this.
 */
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getBase64Decoder,
  getU32Encoder,
  getU64Encoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
  type Address,
  type BlockhashLifetimeConstraint,
  type Instruction,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";
import { z } from "zod";

import { readEnv } from "./config.ts";
import { MakerError, solanaAddress } from "./errors.ts";
import { fetchJson } from "./http.ts";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/** The System program's transfer instruction. */
const SYSTEM_TRANSFER = 2;
// Jito's public endpoints allow about one request per second per IP.
const SEND_ATTEMPTS = 5;
const SEND_RETRY_DELAY_MS = 1_000;

/** Jito refuses a bundle whose tip is below this. */
const MIN_TIP_LAMPORTS = 1_000n;

export interface JitoConfig {
  /** For example https://mainnet.block-engine.jito.wtf. */
  blockEngineUrl: string;
  /** The tip each bid's tip transaction pays from the maker wallet. */
  tipLamports: bigint;
}

export function loadJitoConfig(): JitoConfig {
  const env = readEnv(z.object({
    JITO_BLOCK_ENGINE_URL: z.url({ protocol: /^https$/, error: "JITO_BLOCK_ENGINE_URL must be an https URL" }),
    JITO_TIP_LAMPORTS: z.string()
      .regex(/^[0-9]+$/, "expected a whole number of lamports")
      .transform(BigInt)
      .pipe(z.bigint().min(MIN_TIP_LAMPORTS, `Jito's minimum tip is ${MIN_TIP_LAMPORTS} lamports`)),
  }));

  return { blockEngineUrl: env.JITO_BLOCK_ENGINE_URL.replace(/\/$/, ""), tipLamports: env.JITO_TIP_LAMPORTS };
}

async function blockEngineCall<T>(blockEngineUrl: string, method: string, params: unknown, result: z.ZodType<T>): Promise<T> {
  const reply = await fetchJson(`${blockEngineUrl}/api/v1/bundles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }, z.object({ result: result.optional(), error: z.unknown().optional() }));

  if (reply.result === undefined) throw new MakerError(`Jito ${method} failed: ${JSON.stringify(reply.error)}`);

  return reply.result;
}

/** The accounts Jito accepts tips on. The set is static, so fetch it once at start-up. */
export async function fetchTipAccounts(blockEngineUrl: string): Promise<Address[]> {
  const accounts = await blockEngineCall(blockEngineUrl, "getTipAccounts", [], z.array(solanaAddress).min(1));

  return accounts.map((account) => address(account));
}

export interface TipTransactionParams {
  maker: KeyPairSigner;
  tipAccount: Address;
  lamports: bigint;
  /** Must differ between bids. The examples pass the opportunity id. */
  memo: string;
  blockhash: BlockhashLifetimeConstraint;
}

/**
 * One fully signed transaction that pays the Jito tip from the maker.
 *
 * The memo keeps the signature unique: two bids built on the same blockhash would
 * otherwise share a tip transaction, and Jito would refuse the second bundle once the
 * first has landed.
 *
 * Accepted risk for an example: the transfer is valid by itself. Every bid hands it
 * to the server, and until its blockhash expires it can land without the swap, won or
 * not. A production maker should make the tip transaction fail unless the swap has
 * settled.
 */
export async function buildTipTransaction(params: TipTransactionParams): Promise<Transaction> {
  const transfer: Instruction = {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: params.maker.address, role: AccountRole.WRITABLE_SIGNER },
      { address: params.tipAccount, role: AccountRole.WRITABLE },
    ],
    data: Uint8Array.from([...getU32Encoder().encode(SYSTEM_TRANSFER), ...getU64Encoder().encode(params.lamports)]),
  };

  const memo: Instruction = { programAddress: MEMO_PROGRAM, data: new TextEncoder().encode(params.memo) };

  const message = pipe(
    createTransactionMessage({ version: "legacy" }),
    (value) => setTransactionMessageFeePayer(params.maker.address, value),
    (value) => setTransactionMessageLifetimeUsingBlockhash(params.blockhash, value),
    (value) => appendTransactionMessageInstructions([transfer, memo], value),
  );

  return signTransaction([params.maker.keyPair], compileTransaction(message));
}

/**
 * Sends hex transactions as one Jito bundle, in the order given, and returns the
 * bundle id. Retries a few times, because the public block engine rate-limits.
 */
export async function sendBundle(blockEngineUrl: string, transactions: readonly string[]): Promise<string> {
  const base64 = getBase64Decoder();
  const legs = transactions.map((transaction) => base64.decode(Buffer.from(transaction, "hex")));

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await blockEngineCall(blockEngineUrl, "sendBundle", [legs, { encoding: "base64" }], z.string());
    } catch (error: unknown) {
      if (attempt === SEND_ATTEMPTS) throw error;

      console.warn(`sendBundle attempt ${attempt} failed, retrying:`, error);
      await new Promise((resolve) => setTimeout(resolve, SEND_RETRY_DELAY_MS));
    }
  }
}
