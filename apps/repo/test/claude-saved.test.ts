// A Claude secret a person saves, or gives an agent, starts the agents asleep for want of one (githost#744): from
// the keys object's own audit entry, through the Tenant's copy of it, to the word on the queue each agent's
// Account hears (apps/auth/test/workerd/session.test.ts has the rest). Every value here is made up.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import type * as Inbound from "@githost/lib/inbound";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sealValue } from "../src/ci/secret-seal.ts";
import * as ClaudeSavedActor from "../src/tenant/claude-saved/claude-saved-actor.ts";
import * as ListingSql from "../src/tenant/listing/listing-sql.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import { applyDirectory } from "./directory.ts";
import { ACCOUNTS as A } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const TENANT = "t" + String(A.person);
const FIRST = 2 ** 40 + 7_000;
const LOGIN = "CLAUDE_CODE_OAUTH_TOKEN";

const tenant = () => env.TenantDomain.getByName(TENANT);
const keys = () => env.KeysDomain.getByName("a" + String(A.person));

const service = (
  iss: "auth" | "repo",
  purpose: string,
  forId: number | null,
): Promise<string> =>
  testSeal({
    iss,
    key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
    sub: {
      kind: "service",
      purpose,
      ...(forId === null ? { anonymous: true as const } : { for: forId }),
    },
  });

async function ok(
  stub: { fetch(url: string, init: RequestInit): Promise<Response> },
  method: string,
  path: string,
  token: string,
  body: unknown = null,
): Promise<unknown> {
  const res = await stub.fetch("https://repo.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${String(res.status)} ${text}`);
  return text === "" ? null : JSON.parse(text);
}

const deliver = async (
  id: number,
  events: readonly Ingest.StreamEvent[],
): Promise<unknown> =>
  ok(
    tenant(),
    "POST",
    "/replication/deliver",
    await service("auth", "replication", null),
    { stream: { kind: "account", id }, events },
  );

/** An agent of the person's, its session `state` for `cause`. */
async function agent(
  id: number,
  cause:
    | "no-key"
    | "key-refused"
    | "sign-in-refused"
    | "credential"
    | "limit"
    | null,
  state: "asleep" | "running" = "asleep",
): Promise<void> {
  await deliver(id, [
    {
      type: "account/created",
      seq: 1,
      at: 10,
      accountId: id,
      login: "mona/a" + String(id - FIRST),
      kind: "Bot",
      ownerId: A.person,
      name: "",
    },
    {
      type: "account/chain",
      seq: 2,
      at: 11,
      accountId: id,
      chain: [A.person],
    },
    {
      type: "account/run",
      seq: 3,
      at: 12,
      accountId: id,
      state,
      since: 12,
      session: "s" + String(id),
      resting: null,
      cause,
      last: null,
      asks: null,
      asksAt: null,
      asksOn: null,
      asksRepo: null,
      asksThing: null,
      asksMachine: null,
      asksMachineName: null,
      answered: null,
      answeredAt: null,
      waits: true,
      goal: null,
      stopped: null,
      offline: null,
    },
  ]);
}

/** Every word put on the queue, as sent. */
let sent: Inbound.ClaudeSavedMessage[][];

async function drain(stub: ReturnType<typeof tenant>): Promise<void> {
  for (let n = 0; n < 20 && (await runDurableObjectAlarm(stub)); n++);
}

/** The agents told, their owner aside. */
const told = (): number[] =>
  sent
    .flat()
    .flatMap(({ agentId }) => (agentId === A.person ? [] : [agentId - FIRST]));

/** How often their owner was told, where agents that never ran wait (githost#870). */
const ownerTold = (): number =>
  sent.flat().filter(({ agentId }) => agentId === A.person).length;

beforeEach(async () => {
  await applyDirectory(env.directory);
  await ok(tenant(), "DELETE", "/", await service("auth", "delete", null));
  await ok(tenant(), "POST", "/", await service("auth", "construct", null), {
    tenantId: A.person,
    kind: "User",
    firstOwner: null,
  });
  await deliver(A.person, [
    {
      type: "account/created",
      seq: 1,
      at: 0,
      accountId: A.person,
      login: "mona",
      kind: "User",
      ownerId: null,
      name: "Mona",
    },
  ]);
  sent = [];
  vi.spyOn(env.SessionMovedQueue, "sendBatch").mockImplementation(
    async (batch) => {
      sent.push([...batch].map((m) => m.body as Inbound.ClaudeSavedMessage));
      return {} as Awaited<ReturnType<typeof env.SessionMovedQueue.sendBatch>>;
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a Claude secret saved at the person's account", () => {
  const actor = {
    by: { kind: "user", id: A.person, owner: null, chain: [] },
    through: { kind: "signed-in", id: null, session: null },
    login: "mona",
  };

  it("reaches each agent asleep for want of one, all the way from the save, and none again", async () => {
    await agent(FIRST + 1, "no-key");
    await agent(FIRST + 2, "key-refused");
    await agent(FIRST + 3, "credential");
    // Asleep for something else, or at work: not told.
    await agent(FIRST + 4, "limit");
    await agent(FIRST + 5, null);
    await agent(FIRST + 6, "credential", "running");
    await agent(FIRST + 7, "sign-in-refused");
    await drain(tenant());
    const token = await service("auth", "codespaces-user", A.person);
    const { keyId, key } = (await ok(
      keys(),
      "GET",
      "/codespaces/public-key",
      token,
    )) as { keyId: string; key: string };
    const encrypted = sealValue("made-up-" + "v".repeat(24), key);
    const before = Date.now();
    await ok(keys(), "PUT", "/codespaces/secrets/" + LOGIN, token, {
      actor,
      value: { encrypted, keyId },
    });
    for (let n = 0; n < 5 && (await runDurableObjectAlarm(keys())); n++);
    await drain(tenant());
    expect(told()).toEqual([1, 2, 3, 7]);
    expect(ownerTold()).toBe(1);
    const [first] = sent.flat();
    expect(first).toMatchObject({
      kind: "claude/saved",
      by: { id: A.person, login: "mona" },
    });
    expect(first?.at).toBeGreaterThanOrEqual(before);
    await drain(tenant());
    expect(told()).toEqual([1, 2, 3, 7]);
  });

  it("reaches the one agent it's given to, all the way from the giving", async () => {
    await agent(FIRST + 1, "no-key");
    await agent(FIRST + 2, "no-key");
    await drain(tenant());
    const token = await service("auth", "codespaces-user", A.person);
    const { keyId, key } = (await ok(
      keys(),
      "GET",
      "/codespaces/public-key",
      token,
    )) as { keyId: string; key: string };
    const at = "/codespaces/secrets/" + LOGIN;
    await ok(keys(), "PUT", at, token, {
      actor,
      agents: "selected",
      value: { encrypted: sealValue("made-up-" + "v".repeat(24), key), keyId },
    });
    const settle = async (): Promise<void> => {
      for (let n = 0; n < 5 && (await runDurableObjectAlarm(keys())); n++);
      await drain(tenant());
    };
    await settle();
    for (const act of ["PUT", "DELETE", "PUT"]) {
      sent = [];
      await ok(keys(), act, at + "/agents/" + String(FIRST + 2), token, {
        actor,
      });
      await settle();
      expect(told(), act).toEqual(act === "PUT" ? [2] : []);
    }
  });
});

describe("the audit copies the Tenant hears it from", () => {
  let seq = 0;
  const state = (over: object = {}) => ({
    name: LOGIN,
    for: "codespaces",
    version: "v1",
    visibility: "selected",
    agents: "all",
    where: null,
    ...over,
  });
  const copy = (over: Partial<Audit.Entry> = {}) => ({
    seq: (seq += 1),
    entry: JSON.stringify({
      act: "act-" + String(seq),
      at: 5_000 + seq,
      by: actorOf("user", A.person),
      through: { kind: "signed-in", id: null, session: null },
      from: null,
      what: "secret",
      who: null,
      on: { kind: "account", id: A.person },
      before: null,
      after: state(),
      ...over,
    }),
    names: [{ id: A.person, name: "mona" }],
  });
  const actorOf = (kind: "user" | "agent", id: number): Audit.Entry["by"] => ({
    kind,
    id,
    owner: null,
    chain: [],
  });
  type Copy = ReturnType<typeof copy>;
  const keep = async (
    copies: readonly Copy[],
    origin = "s" + String(A.person),
  ): Promise<unknown> =>
    ok(
      tenant(),
      "POST",
      "/audit/copies",
      await service("repo", "audit", null),
      { origin, copies },
    );
  const given = (id: number, name = LOGIN) =>
    copy({
      what: "secret-use",
      who: { kind: "account", id },
      after: { name, for: "codespaces" },
    });

  beforeEach(async () => {
    seq = 0;
    await agent(FIRST + 1, "credential");
    await agent(FIRST + 2, "no-key");
    await drain(tenant());
  });

  it("are a new value, or one given to every agent or to one", async () => {
    await keep([copy({ before: state(), after: state({ version: "v2" }) })]);
    await drain(tenant());
    expect(told()).toEqual([1, 2]);
    sent = [];
    await keep([copy({ before: state({ agents: "selected" }) })]);
    await drain(tenant());
    expect(told()).toEqual([1, 2]);
    sent = [];
    await keep([given(FIRST + 2)]);
    await drain(tenant());
    expect(told()).toEqual([2]);
    sent = [];
    await keep([copy({ after: state({ name: "ANTHROPIC_API_KEY" }) })]);
    await drain(tenant());
    expect(told()).toEqual([1, 2]);
  });

  it("aren't one sent again, or any other change", async () => {
    const once = copy();
    await keep([once]);
    await drain(tenant());
    expect(told()).toEqual([1, 2]);
    sent = [];
    await keep([once]);
    await keep([
      // Narrowed, deleted, or its repositories changed.
      copy({ before: state(), after: state({ agents: "selected" }) }),
      copy({ before: state(), after: null }),
      copy({ before: state(), after: state({ visibility: "all" }) }),
      // Put back from a backup.
      copy({ after: state({ restoredFrom: "r5" }) }),
      // Made by an agent, or by nobody.
      copy({ by: actorOf("agent", FIRST + 1) }),
      copy({ by: null }),
      // Another secret, or a job's.
      copy({ after: state({ name: "NPM_TOKEN" }) }),
      copy({ after: state({ for: "actions" }) }),
      given(FIRST + 1, "NPM_TOKEN"),
      // A repository's use of it, and one taken from an agent.
      copy({
        what: "secret-use",
        who: { kind: "repository", id: 9_000 },
        after: { name: LOGIN, for: "codespaces" },
      }),
      copy({
        what: "secret-use",
        who: { kind: "account", id: FIRST + 1 },
        before: { name: LOGIN, for: "codespaces" },
        after: null,
      }),
    ]);
    // Any other log's: only this account's own secrets are its agents'.
    await keep([copy()], "k9000");
    await drain(tenant());
    expect(told()).toEqual([]);
  });

  it("are an organization's, too, when it reaches more repositories", async () => {
    const before = {
      names: [{ id: A.person, name: "mona" }],
      seq: 1,
    };
    const org = env.TenantDomain.getByName("t" + String(A.org));
    await ok(org, "POST", "/", await service("auth", "construct", null), {
      tenantId: A.org,
      kind: "Organization",
      firstOwner: A.person,
    });
    const heard = async (over: Partial<Audit.Entry>, n: number) => {
      sent = [];
      const { entry } = copy({ on: { kind: "account", id: A.org }, ...over });
      await ok(
        org,
        "POST",
        "/audit/copies",
        await service("repo", "audit", null),
        {
          origin: "s" + String(A.org),
          copies: [{ ...before, seq: n, entry }],
        },
      );
      await drain(org);
      return sent.flat().length > 0;
    };
    const changed = (from: string, to: string): Partial<Audit.Entry> => ({
      before: state({ visibility: from }),
      after: state({ visibility: to }),
    });
    const use = { name: LOGIN, for: "codespaces" };
    const repository = { kind: "repository", id: 9_000 } as const;
    expect(await heard(changed("selected", "all"), 1)).toBe(true);
    expect(await heard(changed("selected", "private"), 2)).toBe(true);
    const added = { what: "secret-use", who: repository } as const;
    expect(await heard({ ...added, after: use }, 3)).toBe(true);
    expect(await heard(changed("all", "selected"), 4)).toBe(false);
    expect(await heard({ ...added, before: use, after: null }, 5)).toBe(false);
  });

  it("reaches their owner though no agent is asleep: one that never ran waits there (githost#870)", async () => {
    // Given to an agent that has no session.
    await keep([given(FIRST + 9)]);
    await drain(tenant());
    expect(told()).toEqual([]);
    expect(ownerTold()).toBe(1);
  });

  it("cost within what the route declares, for one save and for a secret given to many", async () => {
    const route = declared(TENANT_ROUTES, "POST", "/audit/copies");
    const each = { read: 3, written: 6 };
    const one = await rowsOf(tenant(), () => keep([copy()]));
    // One entry, naming one account.
    expect(one.read).toBeLessThanOrEqual(route.read + 2 * each.read);
    expect(one.written).toBeLessThanOrEqual(route.written + 2 * each.written);
    const many = Array.from({ length: 30 }, (_, n) => given(FIRST + 100 + n));
    const all = await rowsOf(tenant(), () => keep(many));
    // Each an entry, a name and a word of its own.
    expect(all.read).toBeLessThanOrEqual(route.read + 90 * each.read);
    expect(all.written).toBeLessThanOrEqual(route.written + 90 * each.written);
  });

  it("are walked a page at a time, by the index alone", async () => {
    const count = ClaudeSavedActor.PAGE + 3;
    for (let n = 3; n <= count; n++) await agent(FIRST + n, "credential");
    await drain(tenant());
    await keep([copy()]);
    await drain(tenant());
    expect(sent.map((batch) => batch.length)).toEqual([
      // Their owner's word goes with the first.
      ClaudeSavedActor.PAGE + 1,
      3,
    ]);
    expect(new Set(told()).size).toBe(count);
    const read = await runInDurableObject(
      tenant(),
      (_i: unknown, { storage }: DurableObjectState) => {
        const rows = ListingSql.selectClaudeWaits(
          storage.sql,
          FIRST + 2,
          0,
          50,
        );
        return rows.length;
      },
    );
    expect(read).toBe(1);
    const page = await rowsOf(tenant(), () =>
      runInDurableObject(
        tenant(),
        (_i: unknown, { storage }: DurableObjectState) =>
          ListingSql.selectClaudeWaits(
            storage.sql,
            null,
            0,
            ClaudeSavedActor.PAGE,
          ),
      ),
    );
    // An index entry and its row, each.
    expect(page.read).toBeLessThanOrEqual(2 * ClaudeSavedActor.PAGE + 1);
  });
});
