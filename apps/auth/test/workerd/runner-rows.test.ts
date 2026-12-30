// What a person's computers and machines cost at their Account, measured at two sizes: beside one of
// each, and at their caps (Caps' runners default, MAX_ALLOWED accounts on a computer's list, and
// MAX_MACHINES machines). Held to what each route declares (routes.ts) past the class's request rows.
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Caps from "../../src/caps/caps.ts";
import * as MachineSql from "../../src/machine/machine-sql.ts";
import * as Machine from "../../src/machine/machine.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import * as Runner from "../../src/runner/runner.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { RUNNER_FIXTURES } from "../fixtures/runner.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  serviceSeal,
  stubOf,
} from "./replay.ts";
import { countRowsAt, expectWithinRoute, type Rows } from "./rows-at.ts";

const PERSON = ACCOUNTS.person;

/**
 * The person's computers `r0`… (`runners` of them, and as many removed within the month GET /runners
 * still lists), `allowed` accounts on r0's list, and `machines` machines.
 */
async function world(
  runners: number,
  allowed: number,
  machines: number,
): Promise<void> {
  await makeWorld(RUNNER_FIXTURES.joinOrg);
  const made = await construct("stranger");
  if (made.status !== 201) throw new Error(await made.text());
  await runInDurableObject(stubOf("person"), (_instance, state) => {
    const { sql } = state.storage;
    const now = Date.now();
    AuditSql.act(state.storage, { actor: NOBODY, now }, () => {
      for (let i = 0; i < 2 * runners; i++) {
        const removed = i >= runners;
        RunnerSql.insert(sql, {
          accountId: PERSON,
          id: (removed ? "gone" : "r") + String(i),
          name: "laptop " + String(i),
          kind: "local",
          capacity: 4,
          hash: crypto.randomUUID(),
          agentId: null,
          createdBy: PERSON,
          createdAt: now - 1_000 + i,
          revokedAt: removed ? now - 500 : null,
          revokedBy: removed ? "owner" : null,
        });
      }
      for (let i = 0; i < allowed; i++)
        RunnerSql.changeAllowed(
          sql,
          { accountId: PERSON, id: "r0" },
          {
            allowedId: 3_000_000 + i,
            change: "added",
            changedBy: PERSON,
            at: now - 1_000,
          },
        );
      // As many agents on r0 as accounts on its list, twice over: MAX_ON_IT at the cap.
      for (let i = 0; i < 2 * allowed; i++)
        RunnerSql.place(sql, {
          accountId: PERSON,
          agentId: 2 ** 40 + 5_000 + i,
          runnerId: "r0",
          since: now,
          startedBy: null,
          letIn: null,
        });
      for (let i = 0; i < machines; i++)
        MachineSql.ensureMachine(
          sql,
          PERSON,
          { id: "m" + String(i), name: "machine " + String(i) },
          now - 1_000 + i,
        );
    });
  });
}

/** One request at the person's Account, as the person signed in unless `bearer` is another: its status and the rows it spent. */
async function rowsOf(
  method: string,
  path: string,
  body: unknown,
  bearer?: string,
): Promise<{ readonly status: number; readonly rows: Rows }> {
  const seal = bearer ?? (await principalSeal("person", "session"));
  const count = await countRowsAt("person");
  const response = await stubOf("person").fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  await response.arrayBuffer();
  const r = count();
  return {
    status: response.status,
    rows: { read: r.read, written: r.written },
  };
}

/** Each route, the path it's asked at, its body and the status it answers. */
const ROUTES: readonly (readonly [string, string, unknown, number])[] = [
  ["GET /runners", "/runners", null, 200],
  ["GET /runners/:id", "/runners/r0", null, 200],
  ["GET /runners/:id/allowed", "/runners/r0/allowed", null, 200],
  [
    "PUT /runners/:id/allowed/:accountId",
    "/runners/r0/allowed/" + String(ACCOUNTS.stranger),
    null,
    200,
  ],
  [
    "DELETE /runners/:id/allowed/:accountId",
    "/runners/r0/allowed/3000000",
    null,
    200,
  ],
  ["GET /machines", "/machines", null, 200],
  ["PUT /machines/:id", "/machines/m0", { answer: "githost" }, 200],
  ["PATCH /machines/:id", "/machines/m0", { name: "Boat shed" }, 200],
  ["DELETE /machines/:id", "/machines/m0", null, 204],
  ["PATCH /runners/:id", "/runners/r0", { name: "Studio" }, 200],
  [
    "PUT /runners/:id/keep-updated",
    "/runners/r0/keep-updated",
    { on: true },
    204,
  ],
  ["DELETE /runners/:id", "/runners/r0", null, 204],
];

describe("a person's computers and machines, beside one and at their caps", () => {
  for (const [route, path, body, status] of ROUTES)
    it(route, async () => {
      const [method = ""] = route.split(" ");
      await world(1, 1, 1);
      const few = await rowsOf(method, path, body);
      await world(
        Caps.DEFAULTS.runners,
        Runner.MAX_ALLOWED - 1,
        Machine.MAX_MACHINES,
      );
      const many = await rowsOf(method, path, body);
      console.log(
        "MEASURED\t" +
          route +
          "\tfew " +
          JSON.stringify(few) +
          "\tmany " +
          JSON.stringify(many),
      );
      expect([few.status, many.status], route).toEqual([status, status]);
      expectWithinRoute(route, few.rows);
      expectWithinRoute(route, many.rows);
    });

  it("POST /machines/ask's first look at a new machine, at the cap", async () => {
    for (const machines of [1, Machine.MAX_MACHINES]) {
      await world(0, 0, machines);
      const { status, rows } = await rowsOf(
        "POST",
        "/machines/ask",
        { machine: { id: "new-machine", name: "new" }, atWork: true },
        await serviceSeal("auth", "machine", { for: ACCOUNTS.agent }),
      );
      expect(status).toBe(200);
      console.log(
        "MEASURED\tPOST /machines/ask beside " +
          String(machines) +
          "\t" +
          JSON.stringify(rows),
      );
      expectWithinRoute("POST /machines/ask", rows);
    }
  });
});
