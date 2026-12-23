// A deleted organization removed for good once nobody can restore it (githost/githost#862, deletion-end.ts): the
// job in its Account, and its parts. What a repository does when it's told is repo's own (forks-with-parent.test.ts).
import { reads } from "@githost/directory/d1";
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Account from "../../src/account/account.ts";
import * as DeletionEnd from "../../src/deletion/deletion-end.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import type * as Deletion from "../../src/deletion/deletion.ts";
import * as DeletionSql from "../../src/deletion/deletion-sql.ts";
import { construct, makeWorld, sentTo } from "./replay.ts";
import { callsWithin, expectWithin, spentBy } from "./rows-spent.ts";

const org = ACCOUNTS.org;
const DELETED = 1_000;
const OVER = 2_000;
const HOUR = 3600_000;
const PART = "repositories";
/** The first repository made here; the directory hands ids out from it. */
let ids: number[];

const inOrg = <T>(
  run: (context: Account.Context) => T | Promise<T>,
): Promise<T> =>
  runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: org })),
    async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      return await run(context);
    },
  );

const mark = (at = DELETED, until = OVER): Promise<unknown> =>
  inOrg((c) =>
    DeletionSql.insertMark(c.sql, org, {
      at,
      byId: ACCOUNTS.person,
      byLogin: "mona",
      until,
    }),
  );

/** Repositories the organization pays for, one row each, as the directory keeps them. */
async function listed(
  rows: readonly {
    readonly owner?: number;
    readonly tenant?: number;
    readonly state?: string;
    readonly wikiOf?: number;
  }[],
): Promise<number[]> {
  const made: number[] = [];
  for (const [i, r] of rows.entries()) {
    const name = `r${String(i)}-${String(Math.random()).slice(2)}`;
    const row = await env.directory
      .prepare(
        "INSERT INTO repos (owner_id, name, name_lc, created_at, state, at, wiki_of) VALUES (?, ?, ?, 1, ?, 1, ?) RETURNING id",
      )
      .bind(r.owner ?? org, name, name, r.state ?? "ready", r.wikiOf ?? null)
      .first<{ id: number }>();
    if (row === null) throw new Error("no row");
    await env.directory
      .prepare("INSERT INTO repo_tenants (id, tenant) VALUES (?, ?)")
      .bind(row.id, r.tenant ?? org)
      .run();
    made.push(row.id);
  }
  return made;
}

/** What object `name` answers `asked` from now on. */
const answers = (
  namespace: DurableObjectNamespace,
  name: string,
  asked: string,
  body: unknown,
  status = 200,
): Promise<void> =>
  runInDurableObject(namespace.getByName(name), async (_i, state) => {
    // In order, one a call: more than any test makes.
    await state.storage.put(
      "answers:" + asked,
      Array.from({ length: 20 }, () => ({ status, body })),
    );
  });

const tenantLists = (repos: readonly number[]): Promise<void> =>
  answers(env.TenantDomain, "t" + String(org), "GET /removal", {
    deletion: { at: DELETED, until: OVER },
    repos,
  });
const repoAnswers = (
  id: number,
  answer: "going" | "not-its" | 404 | 503,
): Promise<void> =>
  typeof answer === "number"
    ? answers(
        env.RepoDomain,
        "r" + String(id),
        "POST /org-removed",
        { type: "x", message: "x" },
        answer,
      )
    : answers(env.RepoDomain, "r" + String(id), "POST /org-removed", {
        answer,
      });

/** How often each repository was told to go. */
const told = async (): Promise<number[]> =>
  Promise.all(
    ids.map(
      async (id) =>
        (await sentTo(env.RepoDomain, "r" + String(id))).filter(
          (s) => s.path === "/org-removed",
        ).length,
    ),
  );
const gone = (id: number): Promise<unknown> =>
  env.directory.batch([
    env.directory.prepare("DELETE FROM repo_tenants WHERE id = ?").bind(id),
    env.directory.prepare("DELETE FROM repos WHERE id = ?").bind(id),
  ]);
const queued = (
  part: Deletion.RemovalPart = PART,
): Promise<{ scheduled: number; failing: boolean }[]> =>
  inOrg((c) =>
    c.sql
      .exec<{ scheduled: number; failing: number | null }>(
        "SELECT scheduled, failing FROM actor_queue WHERE type = 'deletion/part' AND payload ->> 'part' = ?",
        part,
      )
      .toArray()
      .map((m) => ({ scheduled: m.scheduled, failing: m.failing !== null })),
  );
const step = async (
  now = OVER,
  part: Deletion.RemovalPart = PART,
): Promise<void> => {
  await inOrg((c) => {
    c.sql.exec(
      "DELETE FROM actor_queue WHERE type = 'deletion/part' AND payload ->> 'part' = ?",
      part,
    );
  });
  await inOrg((c) => DeletionEnd.step(c, part, now));
};
const progress = (part: Deletion.RemovalPart = PART) =>
  inOrg((c) => DeletionSql.selectPart(c.sql, part));

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  expect((await construct("org")).status).toBe(201);
  ids = [];
  // The world's own repository, and any an earlier test left.
  await env.directory
    .prepare("DELETE FROM repo_tenants WHERE tenant = ?")
    .bind(org)
    .run();
  await tenantLists([]);
});

describe("the job", () => {
  it("does nothing early, for one restored since, or for an earlier deletion than the one that stands", async () => {
    const begin = (at: number, now: number): Promise<void> =>
      inOrg((c) => {
        DeletionEnd.end(c, at, now);
      });
    await begin(DELETED, OVER);
    expect(await progress()).toBeUndefined();
    await mark();
    await begin(DELETED, OVER - 1);
    await begin(DELETED - 1, OVER);
    expect(await progress()).toBeUndefined();
    await begin(DELETED, OVER);
    expect(await progress()).toMatchObject({ after: 0, doneAt: null });
    expect(await queued()).toEqual([{ scheduled: OVER, failing: false }]);
    // Again, it changes nothing.
    await begin(DELETED, OVER);
    expect(await queued()).toHaveLength(1);
  });

  it("stops where the mark isn't there any more, or has time left", async () => {
    ids = await listed([{}]);
    await mark(DELETED, OVER + HOUR);
    await inOrg((c) => DeletionSql.beginPart(c.sql, PART, OVER));
    await step(OVER);
    expect(await told()).toEqual([0]);
  });
});

describe("an organization deleted before its removal was queued with the mark", () => {
  it("has it queued when its Account next wakes, once, and one that stands has nothing", async () => {
    const until = Date.now() + 30 * 24 * HOUR;
    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: org }),
    );
    /** Woken on the code before the migration's, then on this. */
    const woken = () =>
      runInDurableObject(stub, async (instance, state) => {
        if (!(instance instanceof AccountDomain))
          throw new Error("not an Account");
        const { sql } = state.storage;
        sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'deletion' AND version = 3",
        );
        sql.exec("DELETE FROM _schema");
        instance.schema.forget();
        QueueSql.forget(sql);
        // A token that's nobody's: refused, and enough to wake it.
        await instance.fetch(
          new Request("https://account.local/verify", {
            method: "POST",
            headers: { Authorization: "Bearer nobodys" },
            body: JSON.stringify({ aud: ["repo"] }),
          }),
        );
        return {
          alarm: await state.storage.getAlarm(),
          rows: sql
            .exec<{ payload: string; scheduled: number }>(
              "SELECT payload, scheduled FROM actor_queue WHERE type IN ('runner/org-gone', 'billing/end', 'deletion/remind', 'deletion/end') ORDER BY type",
            )
            .toArray(),
        };
      });
    expect((await woken()).rows).toEqual([]);
    await mark(DELETED, until);
    const queuedNow = [
      { payload: JSON.stringify({ type: "billing/end" }), scheduled: 0 },
      {
        payload: JSON.stringify({ type: "deletion/end", at: DELETED }),
        scheduled: until,
      },
      {
        payload: JSON.stringify({ type: "deletion/remind", at: DELETED }),
        scheduled: until - 7 * 24 * HOUR,
      },
      { payload: JSON.stringify({ type: "runner/org-gone" }), scheduled: 0 },
    ];
    const once = await woken();
    expect(once.rows).toEqual(queuedNow);
    expect(once.alarm).not.toBeNull();
    // Queued with the mark already, by the code that does: nothing twice.
    expect((await woken()).rows).toEqual(queuedNow);
  });
});

describe("its repositories", () => {
  beforeEach(async () => {
    await mark();
    await inOrg((c) => {
      DeletionEnd.end(c, DELETED, OVER);
    });
  });

  it("are each told, its agents' too and in any state, a page at a time, until none is listed", async () => {
    const wiki = await listed([{ wikiOf: 1 }, { tenant: ACCOUNTS.person }]);
    const page = DeletionEnd.PAGE;
    ids = await listed(
      Array.from({ length: page + 2 }, (_, i) => ({
        owner: i === 1 ? 2 ** 30 + 9 : org,
        state: i === 2 ? "deleted" : i === 3 ? "deleting" : "ready",
      })),
    );
    for (const id of ids) await repoAnswers(id, "going");
    await step();
    expect(await told()).toEqual(ids.map((_, i) => (i < page ? 1 : 0)));
    await step();
    expect(await told()).toEqual(ids.map(() => 1));
    // Through the list: it looks again once they've had time to purge themselves.
    await step();
    expect(await progress()).toMatchObject({ after: 0, rounds: 1 });
    const [next] = await queued();
    expect(next?.failing).toBe(false);
    expect(next?.scheduled).toBeGreaterThanOrEqual(OVER + 15 * 60_000);
    for (const id of ids) await gone(id);
    await step(OVER + HOUR);
    expect(await progress()).toMatchObject({ doneAt: OVER + HOUR });
    expect(await queued()).toEqual([]);
    // Nothing of anybody else's was told, nor a wiki, which goes with its repository.
    for (const id of wiki)
      expect(await sentTo(env.RepoDomain, "r" + String(id))).toEqual([]);
    // Done, it does nothing more.
    await step(OVER + 2 * HOUR);
    expect(await queued()).toEqual([]);
  });

  it("hold up no other when one can't be reached or says it isn't the organization's, and that's heard of", async () => {
    ids = await listed([{}, {}, {}, {}]);
    const answer = ["going", 503, "not-its", 404] as const;
    for (const [i, id] of ids.entries())
      await repoAnswers(id, answer[i] ?? "going");
    await step();
    expect(await told()).toEqual([1, 1, 1, 1]);
    expect(await queued()).toMatchObject([{ failing: true }]);
    // The next time through, each still listed is told again.
    await step();
    await step(OVER + HOUR);
    expect(await told()).toEqual([2, 2, 2, 2]);
    expect(await progress()).toMatchObject({ doneAt: null });
  });

  it("aren't over while its Tenant lists one the directory has lost, and that one is told", async () => {
    ids = [987_001];
    await repoAnswers(987_001, "going");
    await tenantLists(ids);
    await step();
    expect(await told()).toEqual([1]);
    expect(await progress()).toMatchObject({ doneAt: null, rounds: 1 });
    await tenantLists([]);
    await step(OVER + HOUR);
    expect(await progress()).toMatchObject({ doneAt: OVER + HOUR });
  });

  it("are heard of when its Tenant goes on listing one that's gone", async () => {
    ids = [987_002];
    await repoAnswers(987_002, 404);
    await tenantLists(ids);
    await step();
    expect(await progress()).toMatchObject({ doneAt: null });
    expect(await queued()).toMatchObject([{ failing: true }]);
  });

  it("look again when the Tenant can't answer, and never take that for none", async () => {
    await answers(
      env.TenantDomain,
      "t" + String(org),
      "GET /removal",
      { type: "x", message: "x" },
      503,
    );
    await step();
    expect(await progress()).toMatchObject({ doneAt: null, rounds: 1 });
    expect(await queued()).toMatchObject([{ failing: true }]);
  });

  it("take no more rows or calls than declared", async () => {
    ids = await listed(Array.from({ length: DeletionEnd.PAGE }, () => ({})));
    for (const id of ids) await repoAnswers(id, "going");
    expectWithin(
      "deletion/part",
      await inOrg((c) =>
        spentBy(c, (context) => DeletionEnd.step(context, PART, OVER)),
      ),
    );
    await inOrg((c) =>
      callsWithin("deletion/part", c, (context) =>
        DeletionEnd.step(context, PART, OVER),
      ),
    );
  });
});

describe("its Projects", () => {
  const PROJECTS = "projects";
  /** A Project in the directory, and what its object answers from now on. */
  async function project(
    number: number,
    answer: "gone" | "copying" | "not-its" | 503,
    owner: number = org,
  ): Promise<number> {
    const row = await env.directory
      .prepare(
        "INSERT INTO projects (owner_id, number, title, title_lc, closed, created_at, updated_at) VALUES (?, ?, 'x', 'x', ?, 1, 1) RETURNING id",
      )
      .bind(owner, number, number % 2)
      .first<{ id: number }>();
    if (row === null) throw new Error("no row");
    await answers(
      env.ProjectDomain,
      "p" + String(row.id),
      "POST /org-removed",
      { answer },
      answer === 503 ? 503 : 200,
    );
    return row.id;
  }
  const asked = async (id: number): Promise<unknown[]> =>
    (await sentTo(env.ProjectDomain, "p" + String(id))).map((s) => s.body);
  const unlisted = (id: number): Promise<unknown> =>
    env.directory.prepare("DELETE FROM projects WHERE id = ?").bind(id).run();

  beforeEach(async () => {
    await env.directory
      .prepare("DELETE FROM projects WHERE owner_id = ?")
      .bind(org)
      .run();
    await mark();
    await inOrg((c) => {
      DeletionEnd.end(c, DELETED, OVER);
    });
  });

  it("are each told, closed ones too, a page at a time, until none is listed, whatever its repositories do", async () => {
    const theirs = await project(1, "gone", ACCOUNTS.person);
    const made: number[] = [];
    for (let i = 1; i <= DeletionEnd.PAGE + 1; i++)
      made.push(await project(i * 3, "gone"));
    await step(OVER, PROJECTS);
    await step(OVER, PROJECTS);
    for (const id of made)
      expect(await asked(id)).toEqual([{ id, org, at: DELETED }]);
    await step(OVER, PROJECTS);
    for (const id of made) await unlisted(id);
    await step(OVER + HOUR, PROJECTS);
    expect(await progress(PROJECTS)).toMatchObject({ doneAt: OVER + HOUR });
    expect(await queued(PROJECTS)).toEqual([]);
    expect(await asked(theirs)).toEqual([]);
    // Its repositories go on by themselves.
    expect(await progress()).toMatchObject({ doneAt: null });
    expect(await queued()).toHaveLength(1);
  });

  it("are told again when one didn't answer, which is heard of, or waits for its audit log, which isn't", async () => {
    const waits = await project(1, "copying");
    await step(OVER, PROJECTS);
    expect(await queued(PROJECTS)).toMatchObject([{ failing: false }]);
    const down = await project(2, 503);
    const other = await project(3, "not-its");
    await step(OVER, PROJECTS);
    expect(await asked(down)).toHaveLength(1);
    expect(await asked(other)).toHaveLength(1);
    expect(await queued(PROJECTS)).toMatchObject([{ failing: true }]);
    await step(OVER, PROJECTS);
    await step(OVER + HOUR, PROJECTS);
    for (const id of [waits, down, other])
      expect(await asked(id)).toHaveLength(2);
    expect(await progress(PROJECTS)).toMatchObject({ doneAt: null });
  });
});

describe("its agents", () => {
  const AGENTS = "agents";
  /** An agent on the organization's list, and what its object answers: none for one that isn't there. */
  const listedAgent = (id: number): Promise<unknown> =>
    inOrg((c) =>
      c.sql.exec(
        "INSERT INTO OwnedAgent (accountId, name, nameLc, displayName, creatorId, createdAt, made) VALUES (?, ?1, ?1, 'x', ?, 0, 1)",
        id,
        ACCOUNTS.person,
      ),
    );
  const left = (): Promise<readonly number[]> =>
    inOrg((c) => AgentsSql.ownedIdsAfter(c.sql, 0, 100));

  beforeEach(async () => {
    await inOrg((c) => c.sql.exec("DELETE FROM OwnedAgent"));
    await mark();
    await inOrg((c) => {
      DeletionEnd.end(c, DELETED, OVER);
    });
  });

  it("leave the list only once they're gone, a page at a time, and the part is over when it's empty", async () => {
    const here = ACCOUNTS.agent;
    // Nobody is behind these: gone, with an answer that never got here.
    const gone = Array.from(
      { length: DeletionEnd.PAGE },
      (_, i) => here + 50 + i,
    );
    for (const id of [here, ...gone]) await listedAgent(id);
    // One that's there and refuses, since it's another account's: it stays on the list.
    expect((await construct("agent")).status).toBe(201);
    await step(OVER, AGENTS);
    await step(OVER, AGENTS);
    expect(await left()).toEqual([here]);
    await step(OVER, AGENTS);
    expect(await queued(AGENTS)).toMatchObject([{ failing: false }]);
    await step(OVER + HOUR, AGENTS);
    expect(await queued(AGENTS)).toMatchObject([{ failing: true }]);
    await inOrg((c) => {
      AgentsSql.deleteOwned(c.sql, here);
    });
    await step(OVER + 2 * HOUR, AGENTS);
    await step(OVER + 2 * HOUR, AGENTS);
    expect(await progress(AGENTS)).toMatchObject({ doneAt: OVER + 2 * HOUR });
  });

  it("take no more rows or calls than declared", async () => {
    for (let i = 0; i < DeletionEnd.PAGE; i++)
      await listedAgent(2 ** 40 + 90 + i);
    expectWithin(
      "deletion/part",
      await inOrg((c) =>
        spentBy(c, (context) => DeletionEnd.step(context, AGENTS, OVER)),
      ),
    );
  });
});

describe("its keys and secrets", () => {
  const KEYS = "keys";
  const says = (name: string, answer: string, status = 200): Promise<void> =>
    answers(env.KeysDomain, name, "POST /org-removed", { answer }, status);
  const own = "a" + String(org);
  const actions = "o" + String(org);

  it("are over once both of its keys objects are gone", async () => {
    await mark();
    await inOrg((c) => {
      DeletionEnd.end(c, DELETED, OVER);
    });
    await says(own, "copying");
    await says(actions, "gone");
    await step(OVER, KEYS);
    for (const name of [own, actions])
      expect((await sentTo(env.KeysDomain, name)).at(-1)?.body).toEqual({
        org,
        at: DELETED,
      });
    // Waiting for its log to be heard isn't a failure; not answering is.
    expect(await queued(KEYS)).toMatchObject([{ failing: false }]);
    await says(own, "gone");
    await says(actions, "gone", 503);
    await step(OVER + HOUR, KEYS);
    expect(await queued(KEYS)).toMatchObject([{ failing: true }]);
    expect(await progress(KEYS)).toMatchObject({ doneAt: null });
    await says(actions, "gone");
    await step(OVER + 2 * HOUR, KEYS);
    expect(await progress(KEYS)).toMatchObject({ doneAt: OVER + 2 * HOUR });
    expect(await queued(KEYS)).toEqual([]);
  });
});

describe("its computers", () => {
  const COMPUTERS = "computers";
  /** A computer it had, or an agent's container, and what its queue answers. */
  async function computer(
    id: string,
    answer: "gone" | "going" | "not-its" | 404 | 503,
    agentId: number | null = null,
  ): Promise<void> {
    await inOrg((c) =>
      c.sql.exec(
        "INSERT INTO Runner (accountId, id, name, kind, capacity, hash, agentId, createdBy, createdAt, revokedAt) VALUES (?1, ?2, ?2, ?3, 1, ?4, ?5, 1, 1, ?6)",
        org,
        id,
        agentId === null ? "local" : "container",
        agentId === null ? id : null,
        agentId,
        agentId === null ? 1 : null,
      ),
    );
    await runnerSays(id, answer);
  }
  const runnerSays = (id: string, answer: string | number): Promise<void> =>
    answers(
      env.RunnerQueueDomain,
      "r" + id,
      "POST /org-removed",
      typeof answer === "number" ? { type: "x", message: "x" } : { answer },
      typeof answer === "number" ? answer : 200,
    );
  const left = (): Promise<string[]> =>
    inOrg((c) =>
      c.sql
        .exec<{ id: string }>("SELECT id FROM Runner ORDER BY id")
        .toArray()
        .map((r) => r.id),
    );

  beforeEach(async () => {
    await inOrg((c) => {
      c.sql.exec("DELETE FROM Runner");
      c.sql.exec("DELETE FROM OwnedAgent");
    });
    await mark();
    await inOrg((c) => {
      DeletionEnd.end(c, DELETED, OVER);
    });
  });

  it("begin when its last agent is gone, and not before", async () => {
    await inOrg((c) =>
      c.sql.exec(
        "INSERT INTO OwnedAgent (accountId, name, nameLc, displayName, creatorId, createdAt, made) VALUES (?, 'x', 'x', 'x', 1, 0, 1)",
        2 ** 40 + 200,
      ),
    );
    await step(OVER, "agents");
    await step(OVER, "agents");
    expect(await progress(COMPUTERS)).toBeUndefined();
    await step(OVER + HOUR, "agents");
    expect(await progress("agents")).toMatchObject({ doneAt: OVER + HOUR });
    expect(await progress(COMPUTERS)).toMatchObject({ startedAt: OVER + HOUR });
    expect(await queued(COMPUTERS)).toHaveLength(1);
  });

  it("each leave its list once their queue is gone, a page at a time, and one that can't holds up no other", async () => {
    await inOrg((c) => DeletionSql.beginPart(c.sql, COMPUTERS, OVER));
    await computer("a-down", 503);
    await computer("b-going", "going", 77);
    await computer("c-never", 404);
    for (let i = 0; i < DeletionEnd.PAGE; i++)
      await computer("d" + String(i), "gone");
    await step(OVER, COMPUTERS);
    await step(OVER, COMPUTERS);
    expect(await left()).toEqual(["a-down", "b-going"]);
    await runnerSays("a-down", "not-its");
    await step(OVER, COMPUTERS);
    await step(OVER + HOUR, COMPUTERS);
    expect(await left()).toEqual(["a-down", "b-going"]);
    expect(await queued(COMPUTERS)).toMatchObject([{ failing: true }]);
    await runnerSays("a-down", "gone");
    await runnerSays("b-going", "gone");
    await step(OVER + HOUR, COMPUTERS);
    await step(OVER + HOUR, COMPUTERS);
    expect(await left()).toEqual([]);
    // Through that list, and then the look that finds none.
    await step(OVER + HOUR, COMPUTERS);
    await step(OVER + 2 * HOUR, COMPUTERS);
    expect(await progress(COMPUTERS)).toMatchObject({
      doneAt: OVER + 2 * HOUR,
    });
  });

  it("take no more rows or calls than declared", async () => {
    await inOrg((c) => DeletionSql.beginPart(c.sql, COMPUTERS, OVER));
    for (let i = 0; i < DeletionEnd.PAGE; i++)
      await computer("e" + String(i), "gone");
    expectWithin(
      "deletion/part",
      await inOrg((c) =>
        spentBy(c, (context) => DeletionEnd.step(context, COMPUTERS, OVER)),
      ),
    );
  });
});

describe("its Tenant, its name and its Account", () => {
  const FIRST = [
    "agents",
    "repositories",
    "projects",
    "keys",
    "computers",
  ] as const;
  const tenantSays = (answer: string, status = 200): Promise<void> =>
    answers(
      env.TenantDomain,
      "t" + String(org),
      "POST /org-removed",
      status === 200 ? { answer } : { type: "x", message: "x" },
      status,
    );
  const calls = async (
    namespace: DurableObjectNamespace,
    name: string,
    method: string,
    path: string,
  ): Promise<number> =>
    (await sentTo(namespace, name)).filter(
      (s) => s.method === method && s.path === path,
    ).length;
  /** Everything before it is done, and it waits for its first step. */
  const begun = (part: "tenant" | "name"): Promise<unknown> =>
    inOrg((c) => DeletionSql.beginPart(c.sql, part, OVER));

  beforeEach(async () => {
    await mark();
    // Nothing waits for its Tenant, as after its last alarm.
    await inOrg((c) => {
      c.sql.exec("UPDATE StreamCursor SET acked = lastSeq");
      c.sql.exec("DELETE FROM audit_out");
    });
  });

  it("begins its Tenant only when every other part is done, whichever is last", async () => {
    await inOrg((c) => {
      for (const part of FIRST) {
        DeletionSql.beginPart(c.sql, part, OVER);
        if (part !== "computers" && part !== "agents")
          DeletionSql.finishPart(c.sql, part, OVER);
      }
      c.sql.exec("DELETE FROM OwnedAgent");
      c.sql.exec("DELETE FROM Runner");
    });
    await step(OVER, "agents");
    expect(await progress("tenant")).toBeUndefined();
    await step(OVER, "computers");
    expect(await progress("tenant")).toMatchObject({ startedAt: OVER });
    expect(await queued("tenant")).toHaveLength(1);
    expect(await progress("name")).toBeUndefined();
  });

  it("waits for its own news to arrive and for its plan to be over, then for its Tenant", async () => {
    await begun("tenant");
    await tenantSays("going");
    await inOrg((c) =>
      c.sql.exec("UPDATE StreamCursor SET lastSeq = lastSeq + 1"),
    );
    await step(OVER, "tenant");
    const asked = (): Promise<number> =>
      calls(env.TenantDomain, "t" + String(org), "POST", "/org-removed");
    expect(await asked()).toBe(0);
    await inOrg((c) => c.sql.exec("UPDATE StreamCursor SET acked = lastSeq"));
    await step(OVER, "tenant");
    expect(await asked()).toBe(1);
    expect(await calls(env.InboxDomain, "i" + String(org), "DELETE", "/")).toBe(
      1,
    );
    expect(await queued("tenant")).toMatchObject([{ failing: false }]);
    await tenantSays("x", 503);
    await step(OVER, "tenant");
    expect(await queued("tenant")).toMatchObject([{ failing: true }]);
    expect(await progress("name")).toBeUndefined();
    // Gone, though its answer never got here.
    await tenantSays("x", 404);
    await step(OVER + HOUR, "tenant");
    expect(await progress("tenant")).toMatchObject({ doneAt: OVER + HOUR });
    expect(await queued("name")).toHaveLength(1);
  });

  it("frees its login last, and its Account is empty after the alarm that did", async () => {
    const row = () =>
      env.directory
        .prepare("SELECT login, deleted_at FROM accounts WHERE id = ?")
        .bind(org)
        .first<{ login: string; deleted_at: number | null }>();
    await env.directory
      .prepare("UPDATE accounts SET deleted_at = ? WHERE id = ?")
      .bind(DELETED, org)
      .run();
    const login = (await row())?.login ?? "";
    await begun("name");
    await inOrg((c) => {
      c.sql.exec("DELETE FROM actor_queue");
      QueueSql.enqueue(
        c.sql,
        { type: "deletion/part", part: "name" },
        { priority: 1, scheduled: 0 },
      );
    });
    const stub = env.AccountDomain.getByName(
      Account.objectName({ accountId: org }),
    );
    await runInDurableObject(stub, async (instance) => {
      if (instance instanceof AccountDomain) await instance.alarm();
    });
    expect(await row()).toEqual({
      login: login + "_" + String(org),
      deleted_at: DELETED,
    });
    const left = await runInDurableObject(stub, async (_i, state) => ({
      alarm: await state.storage.getAlarm(),
      tables: state.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE name = 'Account'")
        .toArray(),
    }));
    expect(left).toEqual({ alarm: null, tables: [] });
  });
});
