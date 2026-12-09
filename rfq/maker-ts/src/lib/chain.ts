/** Solana RPC reads: mints, token balances, a recent blockhash, and simulation. */
import {
  address,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__INVALID_PARAMS,
  type Address,
  type BlockhashLifetimeConstraint,
  type createSolanaRpc,
  type Transaction,
  type TransactionError,
} from "@solana/kit";

import { MakerError } from "./errors.ts";
import { type Token } from "./pricing.ts";

export type Rpc = ReturnType<typeof createSolanaRpc>;

const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const MINT_DECIMALS_OFFSET = 44;

export async function findAssociatedTokenAddress(owner: Address, mint: Address): Promise<Address> {
  const encoder = getAddressEncoder();

  const [ata] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    seeds: [encoder.encode(owner), encoder.encode(TOKEN_PROGRAM), encoder.encode(mint)],
  });

  return ata;
}

/** Reads a mint's decimals. `name` is the setting that named the mint, for the error message. */
export async function loadToken(rpc: Rpc, name: string, mint: Address): Promise<Token> {
  const account = (await rpc.getAccountInfo(mint, { encoding: "base64" }).send()).value;

  if (account === null) throw new MakerError(`${name} ${mint} does not exist on chain`);

  if (account.owner !== TOKEN_PROGRAM) {
    throw new MakerError(`${name} ${mint} is owned by ${account.owner}; this example supports SPL Token mints only`);
  }

  const data = Buffer.from(account.data[0], "base64");

  return { mint, decimals: data.readUInt8(MINT_DECIMALS_OFFSET) };
}

/** The balance of the owner's associated token account for `mint`, in base units. */
export async function readTokenBalance(rpc: Rpc, owner: Address, mint: Address): Promise<bigint> {
  const ata = await findAssociatedTokenAddress(owner, mint);

  try {
    const { value } = await rpc.getTokenAccountBalance(ata, { commitment: "confirmed" }).send();
    return BigInt(value.amount);
  } catch (error: unknown) {
    // The RPC answers "invalid params" when the address holds no token account.
    if (isSolanaError(error, SOLANA_ERROR__JSON_RPC__INVALID_PARAMS)) {
      throw new MakerError(`maker has no token account for ${mint}; create and fund the associated token account ${ata}`, {
        cause: error,
      });
    }
    throw error;
  }
}

export async function getRecentBlockhash(rpc: Rpc): Promise<BlockhashLifetimeConstraint> {
  return (await rpc.getLatestBlockhash({ commitment: "confirmed" }).send()).value;
}

export interface SimulationResult {
  err: TransactionError | null;
  logs: readonly string[] | null;
}

/** Simulates without checking signatures, so a bid can be tried before anybody has signed it. */
export async function simulateTransaction(rpc: Rpc, transaction: Transaction): Promise<SimulationResult> {
  return (await rpc.simulateTransaction(getBase64EncodedWireTransaction(transaction), {
    commitment: "confirmed",
    encoding: "base64",
    replaceRecentBlockhash: false,
    sigVerify: false,
  }).send()).value;
}
