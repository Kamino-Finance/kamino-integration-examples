/** One JSON request helper for the auction server, the price feed and the Jito block engine. */
import { type z } from "zod";

import { MakerError, parseOrThrow } from "./errors.ts";

/** Fetches JSON and validates it. Every failure is a MakerError that names the URL. */
export async function fetchJson<T>(url: string, init: RequestInit, schema: z.ZodType<T>): Promise<T> {
  let response: Response;
  let body: string;

  try {
    response = await fetch(url, init);
    body = await response.text();
  } catch (cause) {
    throw new MakerError(`request to ${url} failed`, { cause });
  }

  if (!response.ok) throw new MakerError(`${url} answered HTTP ${response.status}: ${body}`);
  let json: unknown;

  try {
    json = JSON.parse(body);
  } catch (cause) {
    throw new MakerError(`${url} returned invalid JSON`, { cause });
  }

  return parseOrThrow(schema, json, `${url} returned an unexpected response`);
}
