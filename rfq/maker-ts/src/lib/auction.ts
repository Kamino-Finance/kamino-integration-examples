/**
 * The auction server's API as a maker sees it: the opportunity feed and the bid
 * messages on the WebSocket, and the REST call that returns a bid's instructions.
 */
import { type Address } from "@solana/kit";
import WebSocket, { type RawData } from "ws";
import { z } from "zod";

import { MakerError, parseOrThrow, solanaAddress } from "./errors.ts";
import { fetchJson } from "./http.ts";

// ── Messages from the server ────────────────────────────────────────────

/** The server sends token amounts as base-10 strings in base units. */
const unsignedIntegerString = z.string().regex(/^(0|[1-9][0-9]*)$/, "expected an unsigned integer string");

/** Checked before decoding because Buffer.from(hex) silently stops at the first non-hex character. */
const hexString = z.string().regex(/^([0-9a-fA-F]{2})+$/, "expected a hex string");

const OpportunitySchema = z.object({
  id: z.string(),
  // The examples subscribe with `mode: "swap"`, so the server sends no other mode.
  mode: z.literal("swap"),
  input_mint: solanaAddress,
  output_mint: solanaAddress,
  input_amount: unsignedIntegerString,
  user_wallet: solanaAddress,
  wrap_and_unwrap_sol: z.boolean(),
  status: z.string(),
  created_at: z.string(),
  expires_at: z.string(),
});

export type Opportunity = z.infer<typeof OpportunitySchema>;

/** Loose, so fields the server adds later still reach the log. */
const BidResponseSchema = z.looseObject({
  id: z.string(),
  opportunity_id: z.string(),
  bidder: z.string(),
  output_amount: unsignedIntegerString,
  status: z.string(),
  tx_signature: z.string().nullish(),
  created_at: z.string(),
});

/** A bid without a bundle won: the transaction waits for the maker's signature. */
const ExecuteSchema = z.object({
  type: z.literal("execute"),
  bid_id: z.string(),
  opportunity_id: z.string(),
  transaction: hexString,
});

export type ExecuteMessage = z.infer<typeof ExecuteSchema>;

/** A bundle bid won: every transaction is fully signed and waits to be sent to Jito. */
const ExecuteBundleSchema = z.object({
  type: z.literal("execute_bundle"),
  bid_id: z.string(),
  opportunity_id: z.string(),
  transactions: z.array(hexString).min(1),
});

export type ExecuteBundleMessage = z.infer<typeof ExecuteBundleSchema>;

// `mode`, `status`, `reason` and `code` are open sets on the server side, so any string is accepted.
const SocketMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribed") }),
  z.object({ type: z.literal("unsubscribed") }),
  z.object({ type: z.literal("opportunities_snapshot"), opportunities: z.array(OpportunitySchema) }),
  z.object({ type: z.literal("new_opportunity"), opportunity: OpportunitySchema }),
  z.object({ type: z.literal("opportunity_updated"), opportunity: OpportunitySchema }),
  z.object({ type: z.literal("opportunity_removed"), id: z.string(), mode: z.string() }),
  z.object({ type: z.literal("bid_result"), bid: BidResponseSchema }),
  z.object({
    type: z.literal("bid_status_update"),
    bid_id: z.string(),
    opportunity_id: z.string(),
    status: z.string(),
    reason: z.string().optional(),
  }),
  ExecuteSchema,
  ExecuteBundleSchema,
  z.object({ type: z.literal("error"), code: z.string(), error: z.string() }),
]);

const KNOWN_MESSAGE_TYPES = new Set<string>(SocketMessageSchema.options.map((option) => option.shape.type.value));

export type SocketMessage = z.infer<typeof SocketMessageSchema> | { type: "ignored" };

/** Parses one server frame. Unknown frame types are ignored, as the API asks clients to do. */
export function parseSocketMessage(data: RawData): SocketMessage {
  let value: unknown;

  try {
    value = JSON.parse(data.toString());
  } catch (cause) {
    throw new MakerError("socket sent invalid JSON", { cause });
  }

  const envelope = z.object({ type: z.string() }).safeParse(value);

  if (!envelope.success) throw new MakerError("socket message has no type");

  if (!KNOWN_MESSAGE_TYPES.has(envelope.data.type)) return { type: "ignored" };

  return parseOrThrow(SocketMessageSchema, value, `socket ${envelope.data.type} frame is invalid`);
}

/** The opportunities a frame asks the maker to price: the snapshot, a new one, or an updated one. */
export function opportunitiesFromSocketMessage(message: SocketMessage): readonly Opportunity[] {
  switch (message.type) {
    case "opportunities_snapshot":
      return message.opportunities;
    case "new_opportunity":
    case "opportunity_updated":
      return [message.opportunity];
    default:
      return [];
  }
}

/** Statuses after which the server sends nothing more for a bid. */
const TERMINAL_BID_STATUSES = new Set(["lost", "settled", "failed", "expired"]);

export function isTerminalBidStatus(status: string): boolean {
  return TERMINAL_BID_STATUSES.has(status);
}

// ── Messages to the server ──────────────────────────────────────────────

export interface PostBidParams {
  opportunity_id: string;
  bidder: Address;
  output_amount: string;
  /** The bid transaction, hex. */
  transaction: string;
  /** Fully signed transactions to land around the bid as one Jito bundle, hex. */
  bundle?: { before: string[]; after: string[] };
}

export interface SendTransactionParams {
  bid_id: string;
  transaction: string;
}

export type ClientMessage =
  | { method: "subscribe"; params: { mode: "swap" } }
  | { method: "post_bid"; params: PostBidParams }
  | { method: "send_transaction"; params: SendTransactionParams };

// ── The WebSocket connection ────────────────────────────────────────────

export interface MakerConnection {
  send(message: ClientMessage): void;
}

export interface ConnectOptions {
  /** The API base URL, for example https://api.dev.kamino.finance/rfq/v1. */
  baseUrl: string;
  apiKey: string;
  /** Runs after the key is accepted and before the feed starts, for start-up checks. */
  beforeSubscribe(): Promise<void>;
  /** Called for every valid frame. This is where an example puts its logic. */
  onMessage(message: SocketMessage, connection: MakerConnection): void;
}

/** A frame as logged: signed transactions are replaced, so the log never holds one that could land. */
export function forLog(frame: SocketMessage | ClientMessage): string {
  return JSON.stringify(frame, (key, value: unknown) =>
    (key === "transaction" || key === "transactions" || key === "bundle" ? "<omitted>" : value));
}

/**
 * Opens the maker WebSocket, subscribes to swap opportunities, and resolves once the
 * server confirms the subscription. Every frame is logged. A connection that closes
 * later sets a failing exit code: `execute` reaches only the connection that posted
 * the bid, so the examples stop when it is gone and do not reconnect.
 */
export function connectMaker(options: ConnectOptions): Promise<void> {
  const wsUrl = `${options.baseUrl.replace(/^https:/, "wss:")}/ws`;
  const socket = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${options.apiKey}` } });

  const connection: MakerConnection = {
    send(message) {
      console.info(`SEND ${forLog(message)}`);
      socket.send(JSON.stringify(message));
    },
  };

  return new Promise<void>((resolve, reject) => {
    let subscribed = false;
    // The upgrade already proved the key.
    socket.on("open", () => {
      options.beforeSubscribe()
        .then(() => connection.send({ method: "subscribe", params: { mode: "swap" } }))
        .catch((error: unknown) => {
          reject(error);
          socket.close();
        });
    });
    socket.on("unexpected-response", (_request, response) => {
      let body = "";
      response.on("data", (chunk: Buffer) => (body += chunk.toString()));
      response.on("end", () => {
        reject(new MakerError(`WebSocket handshake to ${wsUrl} failed with HTTP ${response.statusCode}: ${body}`));
        socket.terminate();
      });
    });
    socket.on("message", (data) => {
      try {
        const message = parseSocketMessage(data);

        if (message.type === "error") console.error(`RECV ${forLog(message)}`);
        else console.info(`RECV ${forLog(message)}`);

        if (message.type === "subscribed") {
          subscribed = true;
          resolve();
        }

        options.onMessage(message, connection);
      } catch (error: unknown) {
        console.error("invalid socket message:", error);
      }
    });
    // ws emits "close" after every "error", so the close handler sets the exit code.
    socket.on("error", (cause) => {
      const error = new MakerError("WebSocket failed", { cause });

      if (!subscribed) reject(error);
      else console.error(error);
    });
    socket.on("close", (code, reason) => {
      if (!subscribed) reject(new MakerError(`WebSocket closed before subscribing (${code} ${reason.toString()})`));
      else {
        console.error(`WebSocket closed (${code} ${reason.toString()}); exiting`);
        process.exitCode = 1;
      }
    });
  });
}

// ── Bid instructions (REST) ─────────────────────────────────────────────

export interface SwapInstructionsRequest {
  opportunity_id: string;
  mode: "atomic";
  maker: Address;
  maker_input_account: Address;
  maker_output_account: Address;
  output_amount: string;
  deadline_secs: number;
}

const SwapInstructionsResponseSchema = z.object({
  pre_ixs: z.array(z.string()),
  post_ixs: z.array(z.string()),
  fee_payer: solanaAddress,
  deadline: z.int(),
});

export type SwapInstructionsResponse = z.infer<typeof SwapInstructionsResponseSchema>;

/** Asks the server for the instructions of one swap bid. The call has no side effects. */
export async function requestSwapInstructions(
  baseUrl: string,
  apiKey: string,
  request: SwapInstructionsRequest,
): Promise<SwapInstructionsResponse> {
  return fetchJson(`${baseUrl}/instructions/swap`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(request),
  }, SwapInstructionsResponseSchema);
}
