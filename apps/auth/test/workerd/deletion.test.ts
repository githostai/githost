// Deleting an organization, and restoring it (githost/githost#362): an owner signed in themselves sets
// the mark at the organization's Account, which tells the directory and the organization's Tenant;
// while it stands nobody but its members' "is it deleted" and its owners' Restore reaches the
// Account, and no agent of its is made. The organization's owners are its fake Tenant's (worker.ts).
import { reads } from "@githost/directory/d1";
import { deletedOrgByLogin } from "@githost/directory/read";
import { endDay } from "@githost/lib/end-day";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  setMembers,
} from "./replay.ts";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as DeletionOps from "../../src/deletion/deletion-ops.ts";
import * as DeletionSql from "../../src/deletion/deletion-sql.ts";
import * as NoticeOps from "../../src/notice/notice-ops.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as TranscriptOps from "../../src/transcript/transcript-ops.ts";
import * as TranscriptSql from "../../src/transcript/transcript-sql.ts";
import * as Transcript from "../../src/transcript/transcript.ts";
import { expectWithin, spentBy } from "./rows-spent.ts";

const stubOfId = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function call(
  id: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<Answer> {
  const response = await stubOfId(id).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const raw = await response.text();
  return { status: response.status, body: raw === "" ? null : JSON.parse(raw) };
}

const text = (v: unknown, ...path: string[]): string => {
  let at: unknown = v;
  for (const p of path)
    at = typeof at === "object" && at !== null ? Reflect.get(at, p) : undefined;
  if (typeof at !== "string") throw new Error("no " + path.join("."));
  return at;
};

/** The seal a front acts on for `credential`. */
async function sealFor(id: number, credential: string): Promise<string> {
  const { status, body } = await call(id, credential, "POST", "/verify", {
    aud: ["api", "auth", "repo"],
    rid: "test",
    meter: null,
  });
  expect(status).toBe(200);
  return text(body, "seal");
}

/** A seal for a session `as` signed in to with an identity provider. */
async function signedIn(as: "person" | "stranger" | "admin"): Promise<string> {
  const id = ACCOUNTS[as];
  const opened = await call(
    id,
    await serviceSeal("auth", "sign-in", { for: id }),
    "POST",
    "/sessions/oidc",
    {},
  );
  expect(opened.status).toBe(201);
  return await sealFor(id, text(opened.body, "session"));
}

/** A seal for the person's full token, which they made signed in. */
async function fullTokenSeal(): Promise<string> {
  const person = ACCOUNTS.person;
  const opened = await call(
    person,
    await serviceSeal("auth", "sign-in", { for: person }),
    "POST",
    "/sessions/oidc",
    {},
  );
  const made = await call(
    person,
    text(opened.body, "session"),
    "POST",
    "/tokens/full",
    { name: "full", expires: { kind: "default" } },
  );
  expect(made.status).toBe(201);
  return await sealFor(person, text(made.body, "token"));
}

/** The `account/deletion` events the organization's Tenant was sent, in order. */
async function deletionEvents(): Promise<unknown[]> {
  const sent = await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.org));
  return sent
    .filter((s) => s.path === "/replication/deliver")
    .flatMap((s) => {
      const list: unknown =
        typeof s.body === "object" && s.body !== null
          ? Reflect.get(s.body, "events")
          : undefined;
      return Array.isArray(list) ? (list as unknown[]) : [];
    })
    .filter(
      (e: unknown) =>
        typeof e === "object" &&
        e !== null &&
        Reflect.get(e, "type") === "account/deletion",
    );
}

/** What the organization's Tenant was told of each agent's standing, in order. */
async function standingsSent(): Promise<(id: number) => readonly string[]> {
  const sent = await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.org));
  const events = sent
    .filter((s) => s.path === "/replication/deliver")
    .flatMap((s): unknown[] => {
      const list: unknown = Reflect.get(Object(s.body), "events");
      return Array.isArray(list) ? list : [];
    })
    .map(Object)
    .filter((e) => Reflect.get(e, "type") === "account/standing");
  return (id) =>
    events
      .filter((e) => Reflect.get(e, "accountId") === id)
      .map((e) =>
        Reflect.get(e, "state") === "ended"
          ? "ended"
          : Reflect.get(e, "stopped") === null
            ? "live"
            : "stopped",
      );
}

const org = ACCOUNTS.org;
const agentBody = {
  name: "deployer",
  displayName: null,
  budget: null,
  given: { role: "write", repos: "all" },
};

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  for (const account of ["org", "stranger"] as const)
    expect((await construct(account)).status).toBe(201);
  await setMembers("org", ["person"], ["stranger"]);
});

describe("deleting an organization", () => {
  it("is restored only where its maker has a place for it (githost#769)", async () => {
    const owner = await signedIn("person");
    const made = (id: number, login: string) =>
      env.directory
        .prepare(
          "INSERT INTO accounts (id, login, login_lc, type, created_at, creator_id) VALUES (?, ?, ?, 'Organization', 0, ?)",
        )
        .bind(id, login, login, ACCOUNTS.person);
    await env.directory.batch([
      env.directory
        .prepare("UPDATE accounts SET creator_id = ? WHERE id = ?")
        .bind(ACCOUNTS.person, org),
      ...Array.from({ length: 10 }, (_, i) =>
        made(900 + i, "made-" + String(i)),
      ),
    ]);
    expect((await call(org, owner, "PUT", "/deletion")).status).toBe(200);
    const full = await call(org, owner, "DELETE", "/deletion");
    expect(full.status).toBe(422);
    expect(full.body).toMatchObject({ type: "too_many_organizations" });
    expect(JSON.stringify(full.body)).toContain(
      "you've made 10 organizations that still exist, and one person may have 10. Delete another you made",
    );
    // Still deleted, and still theirs to restore once there's a place.
    await env.directory
      .prepare("UPDATE accounts SET deleted_at = 1 WHERE id = 900")
      .run();
    expect((await call(org, owner, "DELETE", "/deletion")).status).toBe(200);
  });

  it("is an owner's, as themselves: never a fine-grained token, a member or anyone else", async () => {
    const refused = await call(
      org,
      await principalSeal("person", "fine-grained"),
      "PUT",
      "/deletion",
    );
    expect(refused.status).toBe(403);
    expect(
      (await call(org, await signedIn("stranger"), "PUT", "/deletion")).status,
    ).toBe(403);
    expect(
      (await call(org, await signedIn("admin"), "PUT", "/deletion")).status,
    ).toBe(404);
    expect(await deletionEvents()).toEqual([]);
    // Their full-access token is them.
    expect(
      (await call(org, await fullTokenSeal(), "PUT", "/deletion")).status,
    ).toBe(200);
  });

  it("marks it for its window, tells the directory and its Tenant, and finds it for nobody but its members' question and its owners' Restore", async () => {
    const owner = await signedIn("person");
    const member = await signedIn("stranger");
    const before = Date.now();
    const deleted = await call(org, owner, "PUT", "/deletion");
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({
      deletion: { byId: ACCOUNTS.person },
    });
    const at = Number(
      Reflect.get(Object(Reflect.get(Object(deleted.body), "deletion")), "at"),
    );
    expect(at).toBeGreaterThanOrEqual(before);
    expect(deleted.body).toMatchObject({
      deletion: { until: at + RESTORE_WINDOW_MS },
    });
    // A repeat keeps the first mark.
    expect((await call(org, owner, "PUT", "/deletion")).body).toEqual(
      deleted.body,
    );
    // The directory holds it, so its login resolves to nothing.
    expect(
      await deletedOrgByLogin(reads(env.directory), "octo-org"),
    ).toMatchObject({ id: org, deletedBy: ACCOUNTS.person, deletedAt: at });
    // Its Tenant was told once.
    expect(await deletionEvents()).toMatchObject([
      {
        accountId: org,
        deletion: { at, by: ACCOUNTS.person, until: at + RESTORE_WINDOW_MS },
      },
    ]);
    // A member reads why it's gone, and its owner may restore it; everything else is 404, for its
    // owner too.
    expect(await call(org, member, "GET", "/deletion")).toMatchObject({
      status: 200,
      body: { mayRestore: false },
    });
    expect(await call(org, owner, "GET", "/deletion")).toMatchObject({
      status: 200,
      body: { mayRestore: true },
    });
    expect(
      (await call(org, await signedIn("admin"), "GET", "/deletion")).status,
    ).toBe(404);
    expect((await call(org, owner, "GET", "/")).status).toBe(404);
    expect((await call(org, owner, "GET", "/agents")).status).toBe(404);
  });

  it("writes the directory's copy again when a newer act came while it was written", async () => {
    const owner = await signedIn("person");
    expect((await call(org, owner, "PUT", "/deletion")).status).toBe(200);
    const again = await runInDurableObject(
      stubOfId(org),
      async (instance, state) => {
        if (!(instance instanceof AccountDomain))
          throw new Error("not an Account");
        const context = instance.initContext(
          reads(env.directory),
          reads(env.signin),
        );
        if (context === undefined) throw new Error("not constructed");
        const { sql } = state.storage;
        const queued = (): number =>
          sql
            .exec("SELECT 1 FROM actor_queue WHERE type = 'deletion/told'")
            .toArray().length;
        sql.exec("DELETE FROM actor_queue WHERE type = 'deletion/told'");
        await DeletionOps.told(context);
        const still = queued();
        // Restored as the mark is on its way to the directory.
        const writing = DeletionOps.told(context);
        DeletionSql.deleteMark(sql, org);
        await writing;
        const changed = queued();
        await DeletionOps.told(context);
        return { still, changed };
      },
    );
    expect(again).toEqual({ still: 0, changed: 1 });
    expect(
      await deletedOrgByLogin(reads(env.directory), "octo-org"),
    ).toBeUndefined();
  });

  it("reminds its owners a week before nobody can restore it, once, unless it was restored", async () => {
    const owner = await signedIn("person");
    const deleted = await call(org, owner, "PUT", "/deletion");
    const at = Number(
      Reflect.get(Object(Reflect.get(Object(deleted.body), "deletion")), "at"),
    );
    const inOrg = <T>(
      run: (context: Account.Context) => T | Promise<T>,
    ): Promise<T> =>
      runInDurableObject(stubOfId(org), async (instance) => {
        if (!(instance instanceof AccountDomain))
          throw new Error("not an Account");
        const context = instance.initContext(
          reads(env.directory),
          reads(env.signin),
        );
        if (context === undefined) throw new Error("not constructed");
        return await run(context);
      });
    const said = (): Promise<{ title: string; url: string }[]> =>
      inOrg((c) =>
        c.sql
          .exec<{ title: string; url: string }>(
            "SELECT title, url FROM Notice WHERE noticeKey LIKE 'org-ends:%'",
          )
          .toArray(),
      );
    // Queued for a week before the end.
    expect(
      await inOrg((c) =>
        c.sql
          .exec(
            "SELECT scheduled FROM actor_queue WHERE type = 'deletion/remind'",
          )
          .toArray(),
      ),
    ).toEqual([{ scheduled: at + RESTORE_WINDOW_MS - 7 * 24 * 3600_000 }]);
    const soon = at + RESTORE_WINDOW_MS - 7 * 24 * 3600_000;
    expectWithin(
      "deletion/remind",
      await inOrg((c) =>
        spentBy(c, (context) => {
          DeletionOps.remind(context, at, soon);
        }),
      ),
    );
    await inOrg((c) => {
      DeletionOps.remind(c, at, soon + 1);
    });
    const day = endDay(at + RESTORE_WINDOW_MS, true);
    expect(await said()).toEqual([
      {
        title: `octo-org is gone for good after ${day}. ${text(deleted.body, "deletion", "byLogin")} deleted it. Until then you can restore octo-org from its page.`,
        url: "/octo-org",
      },
    ]);
    // Each owner hears it, and whoever deleted it hears that they did.
    await setMembers("org", ["person", "stranger"], []);
    const heard = async (as: "person" | "stranger"): Promise<string> => {
      const sent = await sentTo(env.InboxDomain, "i" + String(ACCOUNTS[as]));
      return JSON.stringify(sent.map((x) => x.body));
    };
    await inOrg((c) => NoticeOps.deliverPage(c, "org-ends:" + String(at), 0));
    expect(await heard("person")).toContain("You deleted it. Until then");
    expect(await heard("stranger")).toContain(
      text(deleted.body, "deletion", "byLogin") + " deleted it. Until then",
    );
    // Another deletion's, one that's late, and one for an organization that's back say nothing.
    await inOrg((c) => {
      c.sql.exec("DELETE FROM Notice");
      DeletionOps.remind(c, at - 1, soon);
      DeletionOps.remind(c, at, at + RESTORE_WINDOW_MS);
    });
    expect((await call(org, owner, "DELETE", "/deletion")).status).toBe(200);
    await inOrg((c) => {
      DeletionOps.remind(c, at, soon);
    });
    expect(await said()).toEqual([]);
    // Deleted again, it has one of its own, for the later end; the first one's, due sooner, says nothing.
    const again = await call(org, owner, "PUT", "/deletion");
    const later = Number(
      Reflect.get(Object(Reflect.get(Object(again.body), "deletion")), "at"),
    );
    expect(later).toBeGreaterThan(at);
    await inOrg((c) => {
      DeletionOps.remind(c, at, soon);
      DeletionOps.remind(c, later, later + RESTORE_WINDOW_MS - 1);
    });
    expect((await said()).map((n) => n.title)).toEqual([
      expect.stringContaining(endDay(later + RESTORE_WINDOW_MS, true)),
    ]);
    expect(
      await inOrg((c) =>
        c.sql
          .exec<{ k: string }>("SELECT noticeKey AS k FROM Notice")
          .toArray(),
      ),
    ).toEqual([{ k: "org-ends:" + String(later) }]);
  });

  it("makes no agent of it, even one githost itself asks for", async () => {
    const owner = await signedIn("person");
    expect((await call(org, owner, "PUT", "/deletion")).status).toBe(200);
    expect((await call(org, owner, "POST", "/agents", agentBody)).status).toBe(
      404,
    );
  });
});

/** Run the queue of an object until nothing is due now, as its alarm would. */
async function drain(id: number): Promise<void> {
  for (let i = 0; i < 50; i++)
    if (!(await runDurableObjectAlarm(stubOfId(id)))) return;
}

/** What an agent's own object holds of its standing. */
async function standing(id: number): Promise<{
  readonly revoked: boolean;
  readonly stopped: string | null;
}> {
  return await runInDurableObject(stubOfId(id), (_instance, state) => ({
    revoked:
      state.storage.sql
        .exec<{ revokedAt: number | null }>("SELECT revokedAt FROM Account")
        .one().revokedAt !== null,
    stopped:
      state.storage.sql
        .exec<{ why: string; lifted: string | null }>(
          "SELECT why, lifted FROM StopMark",
        )
        .toArray()
        .filter((m) => m.lifted === null)[0]?.why ?? null,
  }));
}

describe("its agents", () => {
  /** An agent of the organization's: its id and its first token. */
  async function agent(
    owner: string,
    name: string,
  ): Promise<{ readonly id: number; readonly token: string }> {
    const made = await call(org, owner, "POST", "/agents", {
      ...agentBody,
      name,
    });
    expect(made.status).toBe(201);
    return {
      id: Number(
        Reflect.get(
          Object(Reflect.get(Object(made.body), "agent")),
          "accountId",
        ),
      ),
      token: text(made.body, "token", "token"),
    };
  }
  const verified = async (a: { id: number; token: string }): Promise<number> =>
    (
      await call(a.id, a.token, "POST", "/verify", {
        aud: ["api"],
        rid: "test",
        meter: null,
      })
    ).status;

  /** The agent's session `name` open on the organization's runner, and what it holds of it. */
  async function working(id: number): Promise<void> {
    await runInDurableObject(stubOfId(id), (_instance, state) => {
      SessionSql.insert(
        state.storage.sql,
        {
          accountId: id,
          id: "s1",
          runner: "r1",
          runnerOwnerId: org,
          startedBy: ACCOUNTS.person,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: false,
          place: "computer",
        },
        Date.now(),
      );
    });
  }
  const session = async (
    id: number,
  ): Promise<{ readonly state: string | undefined; readonly told: number }> =>
    await runInDurableObject(stubOfId(id), (_instance, state) => ({
      state: SessionSql.selectOpen(state.storage.sql, id)?.state,
      told: state.storage.sql
        .exec("SELECT 1 FROM actor_queue WHERE type = 'session/stop'")
        .toArray().length,
    }));

  it("go for good once nobody can restore the organization, a step each time they're asked, and say nothing to anyone (githost/githost#862)", async () => {
    const owner = await signedIn("person");
    const { id } = await agent(owner, "gone");
    const retired = await agent(owner, "retired");
    expect((await call(retired.id, owner, "POST", "/retire", {})).status).toBe(
      202,
    );
    await working(id);
    // Its conversation, in R2.
    await env.transcripts.put("transcripts/gone", "{}");
    await runInDurableObject(stubOfId(id), (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      state.storage.transactionSync(() => {
        TranscriptOps.begin(context, "s1", 30);
        state.storage.sql.exec(
          "INSERT INTO TranscriptPart (accountId, session, start, length, objectKey) VALUES (?, 's1', 0, 2, 'transcripts/gone')",
          id,
        );
      });
    });
    expect((await call(org, owner, "PUT", "/deletion")).status).toBe(200);
    await drain(org);
    await drain(id);
    const over = { at: 1_000, until: 2_000 };
    const tenantSays = (deletion: unknown, status = 200): Promise<void> =>
      runInDurableObject(
        env.TenantDomain.getByName("t" + String(org)),
        async (_i, state) => {
          await state.storage.put(
            "answers:GET /removal",
            Array.from({ length: 30 }, () => ({
              status,
              body:
                status === 200
                  ? { deletion, repos: [] }
                  : { type: "not-found", message: "Not Found" },
            })),
          );
        },
      );
    const go = async (of: number, from: number = org): Promise<unknown> => {
      const { status, body } = await call(
        of,
        await serviceSeal("auth", "org-removed", { for: from }),
        "PUT",
        "/org-removed",
        { at: over.at, machine: "m1" },
      );
      return status === 200 ? Reflect.get(Object(body), "answer") : status;
    };
    const retiredAt = (): Promise<number | null> =>
      runInDurableObject(
        stubOfId(id),
        (_i, state) =>
          state.storage.sql
            .exec<{ at: number | null }>("SELECT retiredAt AS at FROM Account")
            .one().at,
      );

    // Not by another organization's word, nor before its own Tenant says that this deletion is over.
    expect(await go(id, ACCOUNTS.person)).toBe(403);
    for (const deletion of [
      null,
      { at: over.at + 1, until: over.until },
      { at: over.at, until: Date.now() + 60_000 },
    ]) {
      await tenantSays(deletion);
      expect(await go(id)).toBe(409);
    }
    // No Tenant to say so: a 404 of its own would read as the agent's being gone.
    await tenantSays(null, 404);
    expect(await go(id)).toBe(409);
    expect(await retiredAt()).toBeNull();

    await tenantSays(over);
    const inbox = async (path: string, method: string): Promise<number> =>
      (await sentTo(env.InboxDomain, "i" + String(id))).filter(
        (s) => s.path === path && s.method === method,
      ).length;
    expect(await go(id)).toBe("going");
    expect(await retiredAt()).not.toBeNull();
    expect(await inbox("/", "DELETE")).toBe(1);
    await drain(id);
    // Its machine at githost is forgotten, and no session of its is asked to save anything.
    const machine = await sentTo(env.RunnerQueueDomain, "rm1");
    expect(machine.map((s) => s.method + " " + s.path)).toEqual([
      "DELETE /left",
    ]);
    // Its conversation waits out the minutes a read of it may take, and the agent with it.
    expect(await go(id)).toBe("going");
    expect(await env.transcripts.head("transcripts/gone")).not.toBeNull();
    await runInDurableObject(stubOfId(id), async (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      const mark = TranscriptSql.selectRetention(state.storage.sql, id);
      if (mark === undefined) throw new Error("nothing due");
      await TranscriptOps.retain(
        context,
        mark.generation,
        Date.now() + 2 * Transcript.GONE_GRACE_MS,
      );
    });
    expect(await env.transcripts.head("transcripts/gone")).toBeNull();
    expect(await go(id)).toBe("gone");
    const tables = await runInDurableObject(
      stubOfId(id),
      (_i, state) =>
        state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE name = 'Account'")
          .toArray().length,
    );
    expect(tables).toBe(0);
    expect(await go(id)).toBe(404);

    // One retired before goes the same way, once its own hand-back is over: here it waits some minutes more.
    expect(await go(retired.id)).toBe("going");
    await drain(retired.id);
    await runInDurableObject(stubOfId(retired.id), (_i, state) => {
      expect(QueueSql.pending(state.storage.sql, "tree/step")).toBe(true);
      state.storage.sql.exec(
        "DELETE FROM actor_queue WHERE type = 'tree/step'",
      );
    });
    expect(await go(retired.id)).toBe("gone");
  });

  it("that are working stop first when an owner asks: their work pushed, nothing revoked, and the rest left as they were", async () => {
    const owner = await signedIn("person");
    const agents: { id: number; token: string }[] = [];
    for (let i = 0; i < 10; i++)
      agents.push(await agent(owner, "worker-" + String(i)));
    const [idle, busy] = [agents[0], agents[9]];
    if (idle === undefined || busy === undefined) throw new Error("no agents");
    await working(busy.id);
    // A member may not, nor a fine-grained token of the owner's.
    expect(
      (await call(org, await signedIn("stranger"), "PUT", "/agents-stopped"))
        .status,
    ).toBe(403);
    expect(
      (
        await call(
          org,
          await principalSeal("person", "fine-grained"),
          "PUT",
          "/agents-stopped",
        )
      ).status,
    ).toBe(403);
    expect(await standing(busy.id)).toEqual({ revoked: false, stopped: null });

    expect((await call(org, owner, "PUT", "/agents-stopped")).status).toBe(202);
    await drain(org);
    expect(await standing(busy.id)).toEqual({
      revoked: false,
      stopped: "an owner stopped every working agent of it",
    });
    // Its runner is told from its queue, and its token lives, to push with.
    expect(await session(busy.id)).toEqual({ state: "stopping", told: 1 });
    expect(await verified(busy)).toBe(200);
    expect(await standing(idle.id)).toEqual({ revoked: false, stopped: null });
    // The organization stands, and its walk is over.
    expect((await call(org, owner, "GET", "/deletion")).body).toMatchObject({
      deletion: null,
    });
    await runInDurableObject(stubOfId(org), (_instance, state) => {
      expect(DeletionSql.selectWalk(state.storage.sql, org)).toBeUndefined();
    });

    // Deleted after, it's found by nobody, so nothing of it is stopped this way.
    expect((await call(org, owner, "PUT", "/deletion")).status).toBe(200);
    expect((await call(org, owner, "PUT", "/agents-stopped")).status).toBe(404);
    // Restored, its walk still giving agents back: that isn't replaced.
    expect((await call(org, owner, "DELETE", "/deletion")).status).toBe(200);
    await runInDurableObject(stubOfId(org), (_instance, state) => {
      DeletionSql.putWalk(state.storage.sql, org, "restore", Date.now());
    });
    expect(await call(org, owner, "PUT", "/agents-stopped")).toMatchObject({
      status: 409,
      body: { type: "restoring" },
    });
  });

  it("say the deletion took them however often they're asked, though their own clock is behind its", async () => {
    const owner = await signedIn("person");
    const { id } = await agent(owner, "behind");
    const seal = await serviceSeal("auth", "org-deleted", { for: org });
    const body = { org: "octo-org", at: Date.now() + 60_000 };
    for (let i = 0; i < 2; i++)
      expect(await call(id, seal, "PUT", "/org-deleted", body)).toMatchObject({
        status: 200,
        body: { revoked: true },
      });
  });

  it("stop past one that doesn't answer, which the walk comes back to until it does", async () => {
    const owner = await signedIn("person");
    const agents: { id: number; token: string }[] = [];
    for (let i = 0; i < 10; i++)
      agents.push(await agent(owner, "worker-" + String(i)));
    const ids = agents.map((a) => a.id);
    // The lowest id of all, on the first page, with nobody behind it.
    const silent = Math.min(...ids) - 1;
    const missed = async (): Promise<{
      readonly missed: readonly number[];
      readonly walking: boolean;
    }> =>
      await runInDurableObject(stubOfId(org), (_instance, state) => ({
        missed: state.storage.sql
          .exec<{ agentId: number }>("SELECT agentId FROM OrgDeletionMissed")
          .toArray()
          .map((r) => r.agentId),
        walking: DeletionSql.selectWalk(state.storage.sql, org) !== undefined,
      }));
    await runInDurableObject(stubOfId(org), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO OwnedAgent (accountId, name, nameLc, displayName, creatorId, createdAt, made) " +
          "VALUES (?, 'silent', 'silent', 'silent', ?, 0, 1)",
        silent,
        ACCOUNTS.person,
      );
    });
    expect((await call(org, owner, "PUT", "/deletion")).status).toBe(200);
    const steps = async (n: number): Promise<void> =>
      await runInDurableObject(stubOfId(org), async (instance) => {
        if (!(instance instanceof AccountDomain))
          throw new Error("not an Account");
        const context = instance.initContext(
          reads(env.directory),
          reads(env.signin),
        );
        if (context === undefined) throw new Error("not constructed");
        for (let i = 0; i < n; i++) await DeletionOps.step(context);
      });
    await steps(4);
    for (const id of ids) expect((await standing(id)).revoked).toBe(true);
    expect(await missed()).toEqual({ missed: [silent], walking: true });
    // Gone from the ones to come back to, as when it has answered, the walk ends.
    await runInDurableObject(stubOfId(org), (_instance, state) => {
      DeletionSql.deleteMissed(state.storage.sql, silent);
    });
    await steps(1);
    expect(await missed()).toEqual({ missed: [], walking: false });
  });

  it("are given back by a restore where the delete never heard that it revoked them, and only those it did (githost#858)", async () => {
    const owner = await signedIn("person");
    const unheard = await agent(owner, "unheard");
    const before = await agent(owner, "before");
    const heard = await agent(owner, "heard");
    expect((await call(before.id, owner, "POST", "/revoke")).status).toBe(200);
    expect((await call(org, owner, "PUT", "/deletion")).status).toBe(200);
    await drain(org);
    // As if two hadn't answered, and the walk were still to come back to them.
    await runInDurableObject(stubOfId(org), (_instance, state) => {
      const { sql } = state.storage;
      DeletionSql.deleteRevoked(sql, unheard.id);
      DeletionSql.putWalk(sql, org, "stop", Date.now());
      for (const { id } of [unheard, before]) DeletionSql.putMissed(sql, id, 0);
    });
    expect((await call(org, owner, "DELETE", "/deletion")).status).toBe(200);
    await drain(org);
    expect((await standing(heard.id)).revoked).toBe(false);
    expect((await standing(unheard.id)).revoked).toBe(false);
    expect((await standing(before.id)).revoked).toBe(true);
  });

  it("includes one whose making began before the delete and finished after its walk had ended", async () => {
    const owner = await signedIn("person");
    const early = await agent(owner, "early");
    const late = await agent(owner, "late");
    expect((await call(org, owner, "PUT", "/deletion")).status).toBe(200);
    await drain(org);
    // As if `early` were only now made: it stands, and the walk that passed it is over.
    expect(
      (
        await call(
          early.id,
          await serviceSeal("auth", "org-deleted", { for: org }),
          "DELETE",
          "/org-deleted",
        )
      ).status,
    ).toBe(204);
    expect((await standing(early.id)).revoked).toBe(false);
    await runInDurableObject(stubOfId(org), async (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      expect(DeletionSql.selectWalk(state.storage.sql, org)).toBeUndefined();
      DeletionSql.deleteRevoked(state.storage.sql, early.id);
      state.storage.transactionSync(() =>
        DeletionOps.made(context, early.id, Date.now()),
      );
      expect(DeletionSql.selectWalk(state.storage.sql, org)).toBeDefined();
      // The queue's own step: only a request's end arms the alarm.
      await DeletionOps.step(context);
    });
    expect((await standing(early.id)).revoked).toBe(true);
    // And a restore gives back both.
    expect((await call(org, owner, "DELETE", "/deletion")).status).toBe(200);
    await drain(org);
    expect((await standing(early.id)).revoked).toBe(false);
    expect((await standing(late.id)).revoked).toBe(false);
  });

  it("all stop and are revoked, however many pages, and a restore gives back only those it took, stopped, with no old token alive again", async () => {
    const owner = await signedIn("person");
    const agents: { id: number; token: string }[] = [];
    for (let i = 0; i < 10; i++)
      agents.push(await agent(owner, "worker-" + String(i)));
    const [first, ...rest] = agents;
    if (first === undefined) throw new Error("no agents");
    // One its owner revoked before: the deletion isn't what took it, so a restore leaves it.
    expect((await call(first.id, owner, "POST", "/revoke")).status).toBe(200);
    expect((await call(org, owner, "PUT", "/deletion")).status).toBe(200);
    await drain(org);
    for (const a of agents) {
      expect(await standing(a.id)).toEqual({
        revoked: true,
        stopped: "its organization was deleted",
      });
      expect(await verified(a)).toBe(401);
    }
    // A full page of each walk stays within what its message declares, however many agents there are.
    for (const kind of ["stop", "restore", "pause"] as const) {
      const spent = await runInDurableObject(
        stubOfId(org),
        async (instance) => {
          if (!(instance instanceof AccountDomain))
            throw new Error("not an Account");
          const context = instance.initContext(
            reads(env.directory),
            reads(env.signin),
          );
          if (context === undefined) throw new Error("not constructed");
          if (kind !== "stop") DeletionSql.deleteMark(context.sql, org);
          DeletionSql.putWalk(context.sql, org, kind, Date.now());
          return await spentBy(context, (c) => DeletionOps.step(c));
        },
      );
      expectWithin("deletion/agents", spent);
    }
    // Back to deleted, all revoked again, for its restore.
    await runInDurableObject(stubOfId(org), (_instance, state) => {
      DeletionSql.insertMark(state.storage.sql, org, {
        at: Date.now(),
        byId: ACCOUNTS.person,
        byLogin: "mona",
        until: Date.now() + RESTORE_WINDOW_MS,
      });
      DeletionSql.putWalk(state.storage.sql, org, "stop", Date.now());
    });
    await runInDurableObject(stubOfId(org), async (instance) => {
      if (!(instance instanceof AccountDomain)) return;
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context !== undefined)
        for (let i = 0; i < 3; i++) await DeletionOps.step(context);
    });
    // Its home hears of an agent the deletion took that it's stopped, never that it ended: an end forgets what
    // the agent made and the keys it was given there, which no restore could give back.
    const said = await standingsSent();
    expect(said(first.id)).toContain("ended");
    for (const a of rest) {
      expect(said(a.id)).toContain("stopped");
      expect(said(a.id)).not.toContain("ended");
    }
    expect((await call(org, owner, "DELETE", "/deletion")).status).toBe(200);
    await drain(org);
    expect((await standing(first.id)).revoked).toBe(true);
    for (const a of rest) {
      expect(await standing(a.id)).toEqual({
        revoked: false,
        stopped: "its organization was deleted",
      });
      expect(await verified(a)).toBe(401);
    }
  });
});

describe("restoring an organization", () => {
  it("is an owner's within the window, clears every copy, and finds it again as it was", async () => {
    const owner = await signedIn("person");
    expect((await call(org, owner, "PUT", "/deletion")).status).toBe(200);
    expect(
      (await call(org, await signedIn("stranger"), "DELETE", "/deletion"))
        .status,
    ).toBe(403);
    const restored = await call(org, owner, "DELETE", "/deletion");
    expect(restored).toMatchObject({
      status: 200,
      body: { deletion: null, mayRestore: false },
    });
    expect(
      await deletedOrgByLogin(reads(env.directory), "octo-org"),
    ).toBeUndefined();
    expect((await deletionEvents()).at(-1)).toMatchObject({
      accountId: org,
      deletion: null,
    });
    expect((await call(org, owner, "GET", "/")).status).toBe(200);
    expect((await call(org, owner, "POST", "/agents", agentBody)).status).toBe(
      201,
    );
    // Nothing to restore now.
    expect((await call(org, owner, "DELETE", "/deletion")).status).toBe(404);
  });

  it("gives back all of one deleted before its removal was queued, though a request reached it since (githost/githost#862)", async () => {
    const owner = await signedIn("person");
    const made = await call(org, owner, "POST", "/agents", agentBody);
    expect(made.status).toBe(201);
    const agentId = Number(
      Reflect.get(Object(Reflect.get(Object(made.body), "agent")), "accountId"),
    );
    expect((await call(org, owner, "PUT", "/deletion")).status).toBe(200);
    await drain(org);
    expect((await standing(agentId)).revoked).toBe(true);
    // As it was left a day ago, by the code before the one that queues it.
    const day = 24 * 3600_000;
    const until = await runInDurableObject(
      stubOfId(org),
      (instance, { storage: { sql } }) => {
        if (!(instance instanceof AccountDomain))
          throw new Error("not an Account");
        sql.exec(
          "UPDATE OrgDeletion SET at = at - ?, until = until - ?",
          day,
          day,
        );
        sql.exec(
          "DELETE FROM actor_queue WHERE type IN ('runner/org-gone', 'billing/end', 'deletion/remind', 'deletion/end')",
        );
        sql.exec("DROP TABLE OrgRemovalPart");
        sql.exec(
          "DELETE FROM _migrations WHERE aspect = 'deletion' AND version >= 2",
        );
        sql.exec("DELETE FROM _schema");
        instance.schema.forget();
        QueueSql.forget(sql);
        return DeletionSql.selectMark(sql, org)?.until;
      },
    );
    // A token that's nobody's reaches it, and all that's due then is done.
    expect(
      (
        await call(org, "nobodys", "POST", "/verify", {
          aud: ["repo"],
          rid: "test",
          meter: null,
        })
      ).status,
    ).toBe(401);
    await drain(org);
    const after = await runInDurableObject(
      stubOfId(org),
      (_instance, { storage: { sql } }) => ({
        begun: sql.exec("SELECT part FROM OrgRemovalPart").toArray(),
        ends: sql
          .exec("SELECT scheduled FROM actor_queue WHERE type = 'deletion/end'")
          .toArray(),
        due: sql
          .exec("SELECT type FROM actor_queue WHERE scheduled <= ?", Date.now())
          .toArray(),
      }),
    );
    expect(after).toEqual({ begun: [], ends: [{ scheduled: until }], due: [] });
    // Not a day of its time is lost, and it comes back with its agent.
    expect(until).toBeGreaterThan(Date.now() + RESTORE_WINDOW_MS - 2 * day);
    expect((await call(org, owner, "DELETE", "/deletion")).status).toBe(200);
    await drain(org);
    expect((await standing(agentId)).revoked).toBe(false);
    expect((await call(org, owner, "GET", "/")).status).toBe(200);
    // What was queued for its end finds nothing deleted.
    await runInDurableObject(stubOfId(org), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'deletion/end'",
      );
      QueueSql.forget(state.storage.sql);
    });
    await drain(org);
    expect(
      await runInDurableObject(stubOfId(org), (_instance, state) =>
        state.storage.sql.exec("SELECT part FROM OrgRemovalPart").toArray(),
      ),
    ).toEqual([]);
  });
});
