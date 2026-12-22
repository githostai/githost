// A repository deleted or restored reaches every agent with a role on it (githost#628), from the repository's own
// events to the word on the queue each agent's Account hears (apps/auth/test/workerd/session.test.ts has the rest).
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import type * as Inbound from "@githost/lib/inbound";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as RepoStandsActor from "../src/tenant/repo-stands/repo-stands-actor.ts";
import * as RepoStandsSql from "../src/tenant/repo-stands/repo-stands-sql.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import { applyDirectory } from "./directory.ts";
import { ACCOUNTS as A } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const REPO = 7_628;
const FIRST = 2 ** 30 + 5_000;
const tenant = () => env.TenantDomain.getByName("t" + String(A.person));

const service = (iss: "auth" | "repo", purpose: string): Promise<string> =>
  testSeal({
    iss,
    key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

async function ok(
  method: string,
  path: string,
  token: string,
  body: unknown = null,
): Promise<void> {
  const res = await tenant().fetch("https://repo.local" + path, {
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
}

let seq = 0;
const say = async (event: object): Promise<void> => {
  seq++;
  await ok(
    "POST",
    "/replication/deliver",
    await service("repo", "replication"),
    {
      stream: { kind: "repo", id: REPO },
      events: [{ seq, at: seq, repoId: REPO, ...event } as Ingest.StreamEvent],
    },
  );
};
const created = {
  type: "repo/created",
  name: "site",
  ownerId: A.person,
  visibility: "private",
  createdAt: 1,
};

let sent: Inbound.RepoStandsMessage[][];
const told = (): number[] => sent.flat().map((m) => m.agentId - FIRST);
const drain = async (): Promise<void> => {
  for (let n = 0; n < 20 && (await runDurableObjectAlarm(tenant())); n++);
};

/** Roles, as reach keeps them: on this repository, on another, or on all of the owner's. */
const roles = (
  on: readonly number[],
  elsewhere: readonly number[],
  all: readonly number[],
): Promise<void> =>
  runInDurableObject(tenant(), (_instance, state) => {
    const { sql } = state.storage;
    const act = (id: number, repo: number): void => {
      sql.exec(
        "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'write')",
        repo,
        id,
      );
    };
    sql.exec(
      `INSERT INTO audit_act (id, head) VALUES (1, '{"v":1,"act":"a test","at":1,"by":null}')`,
    );
    for (const id of on) act(FIRST + id, REPO);
    for (const id of elsewhere) act(FIRST + id, REPO + 1);
    // A person's role: their agents have their own.
    act(A.person + 1, REPO);
    for (const id of all)
      sql.exec(
        "INSERT INTO agent_all (account_id, role, given_at) VALUES (?, 'write', 1)",
        FIRST + id,
      );
    sql.exec("DELETE FROM audit_act");
  });

beforeEach(async () => {
  await applyDirectory(env.directory);
  await ok("DELETE", "/", await service("auth", "delete"));
  await ok("POST", "/", await service("auth", "construct"), {
    tenantId: A.person,
    kind: "User",
    firstOwner: null,
  });
  await ok(
    "POST",
    "/replication/deliver",
    await service("auth", "replication"),
    {
      stream: { kind: "account", id: A.person },
      events: [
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
      ],
    },
  );
  seq = 0;
  sent = [];
  vi.spyOn(env.SessionMovedQueue, "sendBatch").mockImplementation(
    async (batch) => {
      sent.push([...batch].map((m) => m.body as Inbound.RepoStandsMessage));
      return {} as Awaited<ReturnType<typeof env.SessionMovedQueue.sendBatch>>;
    },
  );
  await say(created);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a repository deleted, and restored", () => {
  it("tells each agent with a role on it, or on all of its owner's, once each time", async () => {
    await roles([1, 3], [2], [3, 4]);
    await drain();
    expect(sent).toEqual([]);
    await say({ type: "repo/deleted" });
    await drain();
    expect(told()).toEqual([1, 3, 4]);
    expect(sent.flat()[0]).toEqual({
      kind: "repo/stands",
      agentId: FIRST + 1,
      writes: true,
      repo: { id: REPO, name: "mona/site" },
      deleted: true,
      at: seq,
    });
    sent = [];
    await say({ ...created, restored: true });
    await drain();
    expect(told()).toEqual([1, 3, 4]);
    expect(sent.flat()[0]).toMatchObject({ deleted: false, at: seq });
  });

  it("says which of them may write there, by either role", async () => {
    await roles([1, 2, 3], [], [3, 4]);
    await runInDurableObject(tenant(), (_instance, { storage }) => {
      storage.sql.exec(
        `INSERT INTO audit_act (id, head) VALUES (1, '{"v":1,"act":"a test","at":1,"by":null}')`,
      );
      storage.sql.exec(
        "UPDATE access SET role = 'read' WHERE account_id IN (?, ?)",
        FIRST + 2,
        FIRST + 3,
      );
      storage.sql.exec(
        "UPDATE agent_all SET role = 'read' WHERE account_id = ?",
        FIRST + 4,
      );
      storage.sql.exec("DELETE FROM audit_act");
    });
    await say({ type: "repo/deleted" });
    await drain();
    expect(sent.flat().map((m) => [m.agentId - FIRST, m.writes])).toEqual([
      [1, true],
      [2, undefined],
      [3, true],
      [4, undefined],
    ]);
  });

  it("says nothing of one that's made, or moved here", async () => {
    await roles([1], [], []);
    await say(created);
    await drain();
    expect(sent).toEqual([]);
  });

  it("says only how it stands now, when it was restored before they were all told", async () => {
    await roles([1], [], []);
    await say({ type: "repo/deleted" });
    await say({ ...created, restored: true });
    await drain();
    expect(sent.flat().map((m) => m.deleted)).toEqual([false]);
  });

  it("goes through them a page at a time, reading no more than a page's rows", async () => {
    const { PAGE } = RepoStandsActor;
    const ids = Array.from({ length: PAGE + 3 }, (_, n) => n);
    await roles(ids, [], ids);
    await say({ type: "repo/deleted" });
    await drain();
    expect(sent.map((batch) => batch.length)).toEqual([PAGE, 3]);
    expect(told()).toEqual(ids);
    const page = await rowsOf(tenant(), () =>
      runInDurableObject(tenant(), (_instance, { storage }) =>
        RepoStandsSql.selectAgents(storage.sql, REPO, 0, PAGE),
      ),
    );
    expect(page.read).toBeLessThanOrEqual(4 * PAGE + 2);
  });
});
