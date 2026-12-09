/** Settings from `.env` and the maker keypair. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { address, createKeyPairSignerFromBytes, type KeyPairSigner } from "@solana/kit";
import { z } from "zod";

import { MakerError, parseOrThrow, solanaAddress } from "./errors.ts";

const EnvSchema = z.object({
  RFQ_BASE_URL: z.url({ protocol: /^https$/, error: "RFQ_BASE_URL must be an https URL" }),
  RFQ_MAKER_API_KEY: z.string().min(1),
  RPC_URL: z.url(),
  KEYPAIR_PATH: z.string().min(1),
  MINT_A: solanaAddress,
  MINT_B: solanaAddress,
  SPREAD_BPS: z.string().regex(/^[0-9]{1,4}$/, "expected 0-9999"),
  MAX_NOTIONAL_USD: z.string().regex(/^[1-9][0-9]*$/, "expected a positive whole number of USD"),
  DRY_RUN: z.enum(["true", "false"]),
});

// Resolved against this file so every launch directory reads the same .env.
const ENV_PATH = join(import.meta.dirname, "..", "..", ".env");

/**
 * Loads `.env` into the process and checks `schema` against it. Each example and
 * helper reads its own settings this way, so a setting is declared next to its use.
 */
export function readEnv<T>(schema: z.ZodType<T>): T {
  try {
    process.loadEnvFile(ENV_PATH);
  } catch (cause) {
    throw new MakerError(`${ENV_PATH} could not be loaded; copy .env.example to .env`, { cause });
  }

  return parseOrThrow(schema, process.env, `invalid configuration in ${ENV_PATH}`);
}

export type MakerConfig = ReturnType<typeof loadConfig>;

/** The settings every example needs. */
export function loadConfig() {
  const env = readEnv(EnvSchema);

  if (env.MINT_A === env.MINT_B) throw new MakerError("MINT_A and MINT_B must differ");

  return {
    baseUrl: env.RFQ_BASE_URL.replace(/\/$/, ""),
    apiKey: env.RFQ_MAKER_API_KEY,
    rpcUrl: env.RPC_URL,
    keypairPath: env.KEYPAIR_PATH,
    mints: [address(env.MINT_A), address(env.MINT_B)] as const,
    spreadBps: BigInt(env.SPREAD_BPS),
    maxNotionalUsd: BigInt(env.MAX_NOTIONAL_USD),
    dryRun: env.DRY_RUN === "true",
  };
}

export async function loadMaker(path: string): Promise<KeyPairSigner> {
  let bytes: unknown;

  try {
    bytes = JSON.parse(await readFile(path, "utf8"));
  } catch (cause) {
    throw new MakerError(`could not read maker keypair ${path}`, { cause });
  }

  const parsed = parseOrThrow(
    z.array(z.int().min(0).max(255)).length(64),
    bytes,
    `maker keypair ${path} must be a 64-byte JSON array`,
  );

  return createKeyPairSignerFromBytes(Uint8Array.from(parsed));
}
