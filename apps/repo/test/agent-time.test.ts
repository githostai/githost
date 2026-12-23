// What an owner's agents used besides model calls, as their owner's Tenant counts it (githost#456): the
// machine a runner queue charges, and the CI a finished run says an agent set going, each to the budget
// nearest its agent.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import tables from "../migrations/agent-time/0001-tables.sql";
import * as AgentTimeSql from "../src/tenant/agent-time/agent-time-sql.ts";
import type * as AgentTime from "../src/tenant/agent-time/agent-time.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import * as MachineTimeOps from "../src/tenant/machine-time/machine-time-ops.ts";
import * as UsageSql from "../src/tenant/usage/usage-sql.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import { applyDirectory } from "./directory.ts";
import { ACCOUNTS as A } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const HOUR = 3_600_000;
const T = "t" + String(A.person);
const tenant = () => env.TenantDomain.getByName(T);
/** One with a budget; one it made that spends from it; one it made with a budget of its own; one with none anywhere. */
const LEAD = 2 ** 40 + 901;
const HELPER = 2 ** 40 + 902;
const FUNDED = 2 ** 40 + 903;
const SOLO = 2 ** 40 + 904;

async function send(
  iss: "auth" | "repo",
  purpose: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<unknown> {
  const seal = await testSeal({
    iss,
    key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });
  const res = await tenant().fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  expect(res.status, method + " " + path + " " + text).toBeLessThan(300);
  return text === "" ? null : JSON.parse(text);
}

const deliver = (id: number, events: readonly Ingest.StreamEvent[]) =>
  send("auth", "replication", "POST", "/replication/deliver", {
    stream: { kind: "account", id },
    events,
  });

const spend = (
  accountId: number,
  seq: number,
  budget: number | null,
): Ingest.StreamEvent => ({
  type: "account/spend",
  seq,
  at: seq,
  accountId,
  spent: 1,
  budget,
  allotted: 0,
  exhaustedAt: null,
  own: 1,
  ownSince: null,
  on: [],
});

const made = (
  accountId: number,
  chain: readonly number[],
  budget: number | null,
) =>
  deliver(accountId, [
    {
      type: "account/created",
      seq: 1,
      at: 1,
      accountId,
      login: "mona/a" + String(accountId),
      kind: "Bot",
      ownerId: A.person,
      name: "",
    },
    { type: "account/chain", seq: 2, at: 2, accountId, chain },
    spend(accountId, 3, budget),
  ]);

let charges = 0;
/** Hours an agent's machine was up, charged as its runner's queue does. */
const ran = (agentId: number, hours: number, key = "c" + String(++charges)) => {
  const to = Date.now();
  return send("repo", "usage", "POST", "/usage/ci/charge", {
    chargeKey: key,
    period: new Date(to).toISOString().slice(0, 7),
    seconds: hours * 3600,
    machine: {
      agentId,
      runnerId: "runner-" + String(agentId),
      size: "standard-1",
      from: to - hours * HOUR,
      to,
      end: true,
    },
  });
};

const caused = (agentId: number, seconds: number, chargeKey: string) =>
  send("repo", "usage", "POST", "/usage/agents/" + String(agentId) + "/ci", {
    chargeKey,
    seconds,
  });

const timeOf = async (agentId: number, over: AgentTime.Over) =>
  (await send(
    "auth",
    "usage",
    "GET",
    "/usage/agents/" + String(agentId) + "/time?over=" + over,
  )) as AgentTime.Val;

const within = <R>(run: (sql: SqlStorage) => R): Promise<R> =>
  runInDurableObject(tenant(), (_i: TenantDomain, s: DurableObjectState) =>
    run(s.storage.sql),
  );

describe("what agents used besides model calls", () => {
  beforeEach(async () => {
    await applyDirectory(env.directory);
    await send("auth", "delete", "DELETE", "/");
    await send("auth", "construct", "POST", "/", {
      tenantId: A.person,
      kind: "User",
      firstOwner: null,
    });
    await made(LEAD, [A.person], 5_000_000);
    await made(HELPER, [LEAD, A.person], null);
    await made(FUNDED, [LEAD, A.person], 1_000_000);
    await made(SOLO, [A.person], null);
  });

  it("counts machines and CI to the budget nearest each agent, as its spend is", async () => {
    await ran(LEAD, 1);
    await ran(HELPER, 2);
    await ran(FUNDED, 4);
    await ran(SOLO, 8);
    await caused(HELPER, 120, "ci:7:run:1:1");
    await caused(FUNDED, 60, "ci:7:run:2:1");
    // The lead's has its helper's in it, and not the one that has a budget of its own.
    expect(await timeOf(LEAD, "budget")).toEqual({
      machineMs: 3 * HOUR,
      ciSeconds: 120,
      own: { machineMs: HOUR, ciSeconds: 0 },
      countedSince: null,
    });
    expect(await timeOf(HELPER, "self")).toMatchObject({
      machineMs: 2 * HOUR,
      ciSeconds: 120,
    });
    expect(await timeOf(FUNDED, "budget")).toMatchObject({
      machineMs: 4 * HOUR,
      ciSeconds: 60,
    });
    // With no budget at or above it, it's the first in its line whose spend counts it.
    expect(await timeOf(SOLO, "budget")).toMatchObject({
      machineMs: 8 * HOUR,
      ciSeconds: 0,
    });
  });

  it("counts each stretch and each run once, beside its payer's charge under the same key", async () => {
    await ran(LEAD, 1, "container:r:1:1");
    await ran(LEAD, 1, "container:r:1:1");
    const key = "ci:7:run:1:1";
    // The agent's home is the repository's payer here, as it usually is.
    await send("repo", "usage", "POST", "/usage/ci/charge", {
      chargeKey: key,
      period: new Date().toISOString().slice(0, 7),
      seconds: 180,
    });
    await caused(LEAD, 180, key);
    await caused(LEAD, 180, key);
    expect(await timeOf(LEAD, "budget")).toMatchObject({
      machineMs: HOUR,
      ciSeconds: 180,
    });
    // And the plan's minutes are charged once: the container's hour and the run's three minutes.
    expect(await send("auth", "usage", "GET", "/usage")).toMatchObject({
      usage: { ciSeconds: 3600 + 180 },
    });
  });

  it("adds the agent's machine as it runs, and a person's own codespace never", async () => {
    await within((sql) => {
      const now = Date.now();
      const hold = (
        id: string,
        who: { readonly agentId: number } | { readonly codespace: string },
        since: number,
      ) =>
        MachineTimeOps.hold(
          sql,
          id,
          { ...who, size: "standard-1" },
          true,
          since,
        );
      hold("runner-a", { agentId: SOLO }, now - HOUR / 2);
      hold("runner-b", { codespace: "harbor-3-x7" }, now - HOUR);
    });
    const { machineMs } = await timeOf(SOLO, "budget");
    expect(machineMs).toBeGreaterThanOrEqual(HOUR / 2);
    expect(machineMs).toBeLessThan(HOUR / 2 + 60_000);
    expect(await timeOf(HELPER, "self")).toMatchObject({ machineMs: 0 });
  });

  it("counts from a new budget on once an agent is given one, and leaves its maker's what it used before", async () => {
    await ran(HELPER, 2);
    await deliver(HELPER, [spend(HELPER, 4, 2_000_000)]);
    await ran(HELPER, 1);
    expect(await timeOf(HELPER, "budget")).toMatchObject({ machineMs: HOUR });
    expect(await timeOf(LEAD, "budget")).toMatchObject({
      machineMs: 2 * HOUR,
    });
  });

  it("counts what's still to come of one that retired to the budget it had", async () => {
    // It was never charged for before: a short run, retired before its machine's end is told.
    await deliver(HELPER, [
      { type: "account/retired", seq: 4, at: 4, accountId: HELPER },
    ]);
    await ran(HELPER, 1);
    await caused(HELPER, 60, "ci:7:run:9:1");
    expect(await timeOf(LEAD, "budget")).toMatchObject({
      machineMs: HOUR,
      ciSeconds: 60,
    });
  });

  it("says since when it counts, only where there were agents before it did", async () => {
    const again = (agents: boolean) =>
      within((sql) => {
        for (const table of [
          "agent_time_budgets",
          "agent_time",
          "agent_time_since",
        ])
          sql.exec("DROP TABLE " + table);
        if (!agents) sql.exec("DELETE FROM agent_listing");
        sql.exec(tables);
      });
    const before = Date.now();
    await again(true);
    const { countedSince } = await timeOf(LEAD, "budget");
    expect(countedSince).toBeGreaterThanOrEqual(before);
    expect(countedSince).toBeLessThanOrEqual(Date.now());
    await again(false);
    expect(await timeOf(LEAD, "budget")).toMatchObject({ countedSince: null });
  });

  it("reads and adds within its rows, however many agents spend from the budget and however long", async () => {
    const reading = declared(
      TENANT_ROUTES,
      "GET",
      "/usage/agents/:agentId/time",
    );
    const adding = declared(TENANT_ROUTES, "POST", "/usage/agents/:agentId/ci");
    for (const n of [50, 500]) {
      await within((sql) => {
        for (let i = 0; i < n; i++) {
          AgentTimeSql.add(sql, i + 1, LEAD, { machineMs: 1, ciSeconds: 1 }, i);
          MachineTimeOps.hold(
            sql,
            "r" + String(i),
            { agentId: i + 1, size: "standard-1" },
            true,
            Date.now(),
          );
          // Charges old enough to forget, more than one telling does.
          UsageSql.insertCharge(
            sql,
            "old:" + String(n) + ":" + String(i),
            "2026-01",
            1,
            i,
          );
        }
      });
      const read = await rowsOf(tenant(), () =>
        send(
          "auth",
          "usage",
          "GET",
          `/usage/agents/${String(HELPER)}/time?over=self&spent_since=${String(Math.floor(Date.now() / 900_000) * 900_000)}`,
        ),
      );
      expect(read.read, String(n)).toBeLessThanOrEqual(reading.read);
      const added = await rowsOf(tenant(), () =>
        caused(HELPER, 60, "ci:8:run:" + String(n) + ":1"),
      );
      expect(added.read, String(n)).toBeLessThanOrEqual(adding.read);
      expect(added.written, String(n)).toBeLessThanOrEqual(adding.written);
    }
  });
});
