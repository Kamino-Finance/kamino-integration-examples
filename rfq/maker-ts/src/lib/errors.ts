/** The maker's error type, the input checks every helper shares, and how an example exits on an error. */
import { isAddress } from "@solana/kit";
import { z } from "zod";

/** A failure the maker can explain. The entry points print its message without a stack. */
export class MakerError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MakerError";
  }
}

export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const result = schema.safeParse(value);

  if (!result.success) {
    throw new MakerError(`${message}\n${z.prettifyError(result.error)}`, { cause: result.error });
  }

  return result.data;
}

export const solanaAddress = z.string().refine(isAddress, "expected a base58 Solana address");

/** Runs an example's `main` and turns a failure into one log line and a failing exit code. */
export function runExample(main: () => Promise<unknown>): void {
  main().catch((error: unknown) => {
    if (error instanceof MakerError) {
      const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
      console.error(`maker stopped: ${error.message}${cause}`);
    } else {
      console.error("maker stopped:", error);
    }

    process.exitCode = 1;
  });
}
