/** Building, signing and encoding the maker's transactions. */
import { decodeInstruction } from "@kamino-finance/api-utils";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type BlockhashLifetimeConstraint,
  type Instruction,
  type KeyPairSigner,
  type SignaturesMap,
  type Transaction,
} from "@solana/kit";

import { MakerError } from "./errors.ts";

const base64Encoder = getBase64Encoder();

/** Instructions arrive as base64 `kamino.api.v1.Instruction` protobuf messages. */
export function decodeWireInstructions(values: readonly string[]): Instruction[] {
  return values.map((value, index) => {
    try {
      return decodeInstruction(new Uint8Array(base64Encoder.encode(value)));
    } catch (cause) {
      throw new MakerError(`could not decode bid instruction ${index}`, { cause });
    }
  });
}

export interface AssembleBidParams {
  instructions: readonly Instruction[];
  feePayer: Address;
  blockhash: BlockhashLifetimeConstraint;
}

/**
 * Compiles the server's instructions unchanged, in order, into a v0 transaction, which
 * every opportunity accepts (a bid may use the opportunity's tx_version or lower).
 * Every signature slot is left empty.
 *
 * The instructions are used as the server returned them. A production maker can verify
 * them here, before the bid is posted or signed.
 */
export function assembleBid(params: AssembleBidParams): Transaction {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (value) => setTransactionMessageFeePayer(params.feePayer, value),
    (value) => setTransactionMessageLifetimeUsingBlockhash(params.blockhash, value),
    (value) => appendTransactionMessageInstructions(params.instructions, value),
  );

  return compileTransaction(message);
}

/** Fills the maker's signature slot and leaves every other slot as it is. */
export async function signAsMaker(transaction: Transaction, maker: KeyPairSigner): Promise<Transaction> {
  return partiallySignTransaction([maker.keyPair], transaction);
}

/** The blockhash a transaction's message carries. */
export function blockhashOf(transaction: Transaction): string {
  return getCompiledTransactionMessageDecoder().decode(transaction.messageBytes).lifetimeToken;
}

/** The same message over another blockhash, with every signature slot empty. */
export function overBlockhash(transaction: Transaction, blockhash: string): Transaction {
  const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  const signatures = Object.fromEntries(Object.keys(transaction.signatures).map((signer) => [signer, null]));

  return {
    messageBytes: getCompiledTransactionMessageEncoder().encode({ ...message, lifetimeToken: blockhash }) as Transaction["messageBytes"],
    signatures: signatures as SignaturesMap,
  };
}

/** The server exchanges transactions as hex. */
export function encodeTransaction(transaction: Transaction): string {
  return Buffer.from(getTransactionEncoder().encode(transaction)).toString("hex");
}

export function decodeTransaction(hex: string): Transaction {
  return getTransactionDecoder().decode(Buffer.from(hex, "hex"));
}
