/**
 * Signing a winning bid.
 *
 * A bid without a bundle is posted unsigned. When it wins and the user has signed,
 * the server sends the transaction back in `execute`, over a recent blockhash. The
 * maker keeps what it posted so it can check that transaction before it signs.
 */
import {
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";

import { type ExecuteMessage, type SendTransactionParams } from "./auction.ts";
import { MakerError } from "./errors.ts";
import { decodeTransaction, encodeTransaction, signAsMaker } from "./transaction.ts";

/** Far above the bids open at once; it only bounds entries whose terminal status never arrives. */
const MAX_STORED_OPPORTUNITIES = 1_000;

/**
 * Every bid transaction posted and not yet resolved, hex, by opportunity id. An
 * opportunity can hold several. A newer bid withdraws the older one, which is then
 * `replaced` and never ranked, but the maker cannot tell which of its posts the
 * server accepted, so it keeps them all.
 */
export type PostedBids = Map<string, string[]>;

export function rememberBid(postedBids: PostedBids, opportunityId: string, transaction: string): void {
  postedBids.set(opportunityId, [...(postedBids.get(opportunityId) ?? []), transaction]);

  if (postedBids.size > MAX_STORED_OPPORTUNITIES) {
    const oldest = postedBids.keys().next().value;

    if (oldest !== undefined) postedBids.delete(oldest);
  }
}

/**
 * Signs the transaction from `execute` and returns the `send_transaction` params.
 *
 * The maker key signs only a message that is one of its own posted bids with nothing
 * but the blockhash changed, so the server cannot get any other message signed with
 * it. Anything else throws, and the caller sends nothing.
 */
export async function signExecute(
  execute: ExecuteMessage,
  postedBids: PostedBids,
  maker: KeyPairSigner,
): Promise<SendTransactionParams> {
  const posted = postedBids.get(execute.opportunity_id);

  if (posted === undefined) {
    throw new MakerError(`execute for bid ${execute.bid_id} refused: no bid is stored for opportunity ${execute.opportunity_id}`);
  }

  const messageDecoder = getCompiledTransactionMessageDecoder();
  let received: Transaction;
  let lifetimeToken: string;

  try {
    received = decodeTransaction(execute.transaction);
    lifetimeToken = messageDecoder.decode(received.messageBytes).lifetimeToken;
  } catch (cause) {
    throw new MakerError(`execute for bid ${execute.bid_id} refused: its transaction does not decode`, { cause });
  }

  // One byte comparison covers the fee payer, the signers, every account and every
  // instruction: a posted message with the received blockhash must encode to exactly
  // the received message.
  const isPostedBid = posted.some((transaction) => {
    const message = messageDecoder.decode(decodeTransaction(transaction).messageBytes);
    const expected = getCompiledTransactionMessageEncoder().encode({ ...message, lifetimeToken });

    return Buffer.from(expected).equals(Buffer.from(received.messageBytes));
  });

  if (!isPostedBid) {
    throw new MakerError(`execute for bid ${execute.bid_id} refused: its message is not a posted bid with only the blockhash changed`);
  }

  return { bid_id: execute.bid_id, transaction: encodeTransaction(await signAsMaker(received, maker)) };
}
