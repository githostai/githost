// What each client answers when the object it asked is still on the version before this one, as some are for
// a few minutes after a deploy: a field that version didn't send is filled in where the answer is read, so no
// page or tool meets it missing.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AccountAccess } from "../src/client.ts";
import * as MachineClient from "../src/machine/machine-client.ts";

/** An Account that answers every call with `answer`. */
const answering = (answer: unknown): AccountAccess => ({
  AccountDomain: {
    getByName: () => ({
      fetch: () => {
        const res = Response.json(answer);
        return Promise.resolve({
          ok: res.ok,
          status: res.status,
          headers: res.headers,
          json: <T>() => res.json() as Promise<T>,
          text: () => res.text(),
        });
      },
    }),
  },
  token: undefined,
});
const ref = { accountId: 1 };
void describe("an Account on the version before", () => {
  void it("doesn't know which agents were used on a computer", async () => {
    const older = { machineId: "one", name: "studio", answer: "unasked" };
    const known = { ...older, used: [{ agentId: 7, at: 5 }], usedAll: true };
    const list = await MachineClient.listMachines(
      answering({ machines: [older, known] }),
      ref,
    );
    assert.deepEqual(list.machines, [
      { ...older, used: [], usedAll: false },
      known,
    ]);
    assert.deepEqual(
      await MachineClient.answerMachine(answering(older), ref, "one", {
        answer: "machine",
        earlier: false,
        pictures: false,
        subagents: false,
      }),
      { ...older, used: [], usedAll: false },
    );
  });
});
