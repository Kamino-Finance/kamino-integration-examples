import { readFile } from "node:fs/promises";

import {
  address,
  generateKeyPairSigner,
  getCompiledTransactionMessageDecoder,
  type Address,
  type Instruction,
} from "@solana/kit";
import { describe, expect, it } from "vitest";

import { assembleBid, decodeWireInstructions } from "../src/lib/transaction.ts";

describe("transaction assembly from a server response", () => {
  // A swap instruction response in the dev server's format, for the example maker and user.
  it("compiles the atomic swap at v0 with every signature slot empty", async () => {
    const fixture = JSON.parse(await readFile(new URL("fixtures/swap-instructions-atomic.json", import.meta.url), "utf8")) as {
      request: { maker: string };
      response: { pre_ixs: string[]; post_ixs: string[]; fee_payer: string };
    };

    const maker = await generateKeyPairSigner();

    const instructions = decodeWireInstructions([...fixture.response.pre_ixs, ...fixture.response.post_ixs])
      .map((instruction) => replaceAccount(instruction, fixture.request.maker, maker.address));

    const transaction = assembleBid({
      instructions,
      feePayer: address(fixture.response.fee_payer),
      blockhash: { blockhash: "11111111111111111111111111111111" as never, lastValidBlockHeight: 1n },
    });

    const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    expect(compiled.version).toBe(0);
    expect(compiled.staticAccounts[0]).toBe(fixture.response.fee_payer);
    expect(Object.keys(transaction.signatures).sort()).toEqual(
      [fixture.response.fee_payer, maker.address, "skasrTdHte6DDLSuUeq2xnfm8LtE99jJtYiVLBFcbJU"].sort(),
    );
    expect(Object.values(transaction.signatures)).toEqual([null, null, null]);
  });
});

function replaceAccount(instruction: Instruction, from: string, to: Address): Instruction {
  return {
    ...instruction,
    accounts: instruction.accounts?.map((account) => (account.address === from ? { ...account, address: to } : account)),
  };
}
