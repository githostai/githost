// What a removal leaves for the queue, and what nobody holds meanwhile (githost#220): a deleted team's
// members and grants, and a leaving member's places on teams, refused from the next request though their
// rows are still there, then deleted a page at a time; and whether an agent below another has a saved
// key, answered by a seek however many keys the home's agents hold. Through the Tenant's own routes, the
// queue run between.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import { segment } from "@githost/lib/creator-path";
import { beforeEach, describe, expect, it } from "vitest";
import placesStand from "../migrations/access-set/0003-places-stand.sql";
import type * as Reach from "../src/tenant/reach/reach.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import * as Messages from "../src/tenant/tenant-messages.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const PERSON = 7401;
const ORG = 7404;
const MEMBER = 7402;
const R1 = 7801;

const stub = () => env.TenantDomain.getByName("t" + String(ORG));

const service = (iss: "auth" | "repo", purpose: string): Promise<string> =>
  testSeal({
    iss,
    key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });
const owner = (): Promise<string> => {
  const sub: Principal = {
    kind: "user",
    id: PERSON,
    login: "mona",
    owner: null,
    chain: [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: null,
  };
  return testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
};

async function ok(
  seal: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<unknown> {
  const res = await stub().fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${String(res.status)} ${text}`);
  return text === "" ? null : JSON.parse(text);
}

/** Statements in one act, as reach's triggers ask of every write to its tables. */
const put = (...queries: readonly string[]): Promise<void> =>
  runInDurableObject(stub(), (_: TenantDomain, state: DurableObjectState) => {
    AuditSql.act(
      state.storage,
      { actor: Audit.NOBODY, admin: false, now: 1 },
      () => {
        for (const query of queries) state.storage.sql.exec(query);
      },
    );
  });

const count = (query: string): Promise<number> =>
  runInDurableObject(stub(), (_: TenantDomain, state: DurableObjectState) =>
    Number(state.storage.sql.exec(query).one()["n"]),
  );

/** The queue run until none of what the removals left is waiting. */
async function drain(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const left = await runInDurableObject(
      stub(),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
        return state.storage.sql
          .exec(
            "SELECT 1 FROM actor_queue WHERE type IN ('reach/team-gone', 'reach/withdrawn')",
          )
          .toArray().length;
      },
    );
    if (left === 0) return;
  }
  throw new Error("the queue never emptied");
}

/** One queued step of what the removals left, run by itself: whether there was one. */
const stepOnce = (): Promise<boolean> =>
  runInDurableObject(
    stub(),
    async (instance: TenantDomain, state: DurableObjectState) => {
      const next = state.storage.sql
        .exec<{ payload: string }>(
          "DELETE FROM actor_queue WHERE messageId = (SELECT messageId FROM actor_queue WHERE type IN " +
            "('reach/team-gone', 'reach/withdrawn') ORDER BY messageId LIMIT 1) RETURNING payload",
        )
        .toArray()[0];
      const context = instance.initContext(reads(env.directory));
      if (next === undefined || context === undefined) return false;
      await Messages.receive(
        { context },
        JSON.parse(next.payload) as Messages.Message,
      );
      return true;
    },
  );

/** What can() is told for a person's request on `repoId`: their role, and their teams. */
const answered = async (
  id: number,
  repoId: number,
): Promise<{ readonly role: Reach.Role | null; readonly teams: number[] }> =>
  (await ok(
    await service("repo", "authorize"),
    "GET",
    `/reach/role?repoId=${String(repoId)}&accountId=${String(id)}&chain=`,
  )) as { role: Reach.Role | null; teams: number[] };

const people = async (repoId: number): Promise<readonly number[]> =>
  (
    (await ok(
      await owner(),
      "GET",
      `/reach/people?repoId=${String(repoId)}&limit=100`,
    )) as { people: readonly Reach.Person[] }
  ).people.map((p) => p.accountId);

const teamMembers = async (teamId: number): Promise<readonly number[]> =>
  (
    (await ok(
      await owner(),
      "GET",
      `/reach/teams/${String(teamId)}/members`,
    )) as Reach.TeamMembersAnswer
  ).accountIds;

/** A team made through the routes, with MEMBER on it and `role` on R1. */
async function team(slug: string, role: Reach.Role = "write"): Promise<number> {
  const seal = await owner();
  const { teamId } = (await ok(seal, "POST", "/reach/teams", {
    slug,
    name: slug,
  })) as { teamId: number };
  await ok(
    seal,
    "PUT",
    `/reach/teams/${String(teamId)}/members/${String(MEMBER)}`,
  );
  await ok(seal, "PUT", `/reach/teams/${String(teamId)}/grants/${String(R1)}`, {
    role,
  });
  return teamId;
}

beforeEach(async () => {
  await applyDirectory(env.directory);
  await addAccount(env.directory, { id: PERSON, login: "mona" });
  await addAccount(env.directory, { id: MEMBER, login: "hubot" });
  await ok(await service("auth", "delete"), "DELETE", "/");
  await ok(await service("auth", "construct"), "POST", "/", {
    tenantId: ORG,
    kind: "Organization",
    firstOwner: PERSON,
  });
  const seal = await service("repo", "replication");
  await ok(
    await service("auth", "replication"),
    "POST",
    "/replication/deliver",
    {
      stream: { kind: "account", id: ORG },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: ORG,
          login: "octo-org",
          kind: "Organization",
          ownerId: null,
          name: "octo-org",
        },
      ],
    },
  );
  await ok(seal, "POST", "/replication/deliver", {
    stream: { kind: "repo", id: R1 },
    events: [
      {
        type: "repo/created",
        seq: 1,
        at: 0,
        repoId: R1,
        name: "r1",
        ownerId: ORG,
        visibility: "private",
      },
    ],
  });
  // Members hold nothing by membership alone, so what they hold here is their team's.
  await put(
    "UPDATE base SET role = NULL WHERE id = 1",
    `INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (${String(MEMBER)}, 'hubot', 'User', '', NULL, NULL) ON CONFLICT DO NOTHING`,
    `INSERT INTO members (account_id, role) VALUES (${String(MEMBER)}, 'member')`,
  );
});

describe("a deleted team", () => {
  it("gives nobody anything from the next request, while its rows are still there, and the queue deletes them", async () => {
    const teamId = await team("devs");
    expect(await answered(MEMBER, R1)).toMatchObject({
      role: "write",
      teams: [teamId],
    });
    expect(await people(R1)).toContain(MEMBER);
    await ok(await owner(), "DELETE", `/reach/teams/${String(teamId)}`);
    expect(await answered(MEMBER, R1)).toMatchObject({ role: null, teams: [] });
    expect(await people(R1)).not.toContain(MEMBER);
    // The request deleted the team alone: its member and grant wait for the queue.
    expect(
      await count(
        `SELECT (SELECT COUNT(*) FROM team_members WHERE team_id = ${String(teamId)}) + ` +
          `(SELECT COUNT(*) FROM team_grants WHERE team_id = ${String(teamId)}) AS n`,
      ),
    ).toBe(2);
    await drain();
    expect(
      await count(
        `SELECT (SELECT COUNT(*) FROM team_members WHERE team_id = ${String(teamId)}) + ` +
          `(SELECT COUNT(*) FROM team_grants WHERE team_id = ${String(teamId)}) + ` +
          "(SELECT COUNT(*) FROM teams_gone) AS n",
      ),
    ).toBe(0);
    // Its id isn't handed out again: a team made now holds nothing of the old one's.
    const next = await team("devs", "read");
    expect(next).not.toBe(teamId);
    expect(await answered(MEMBER, R1)).toMatchObject({ role: "read" });
  });

  it("is cleared a page at a time, however many it had", async () => {
    const teamId = await team("many");
    const others = Array.from({ length: 120 }, (_, i) => 90_000 + i);
    await put(
      `INSERT INTO members (account_id, role) VALUES ${others.map((id) => `(${String(id)}, 'member')`).join(", ")}`,
      `INSERT INTO team_members (team_id, account_id, role) VALUES ${others.map((id) => `(${String(teamId)}, ${String(id)}, 'member')`).join(", ")}`,
    );
    await ok(await owner(), "DELETE", `/reach/teams/${String(teamId)}`);
    const left = (): Promise<number> =>
      count(
        `SELECT (SELECT COUNT(*) FROM team_members WHERE team_id = ${String(teamId)}) + ` +
          `(SELECT COUNT(*) FROM team_grants WHERE team_id = ${String(teamId)}) AS n`,
      );
    // 121 members and a grant, 50 a step, each step queueing the next.
    const counts: number[] = [];
    while (await stepOnce()) counts.push(await left());
    expect(counts).toEqual([72, 22, 0]);
    expect(await count("SELECT COUNT(*) AS n FROM teams_gone")).toBe(0);
  });
});

describe("a member who leaves", () => {
  const path = segment(MEMBER);

  it("holds nothing through their teams from the next request, while their places are still there", async () => {
    const teamId = await team("devs");
    expect(await answered(MEMBER, R1)).toMatchObject({ role: "write" });
    // Their leaving as its act leaves it: membership gone, the mark set (kept on as an outside
    // collaborator: they leave their teams all the same), their places not yet taken.
    await put(
      `INSERT INTO withdrawals (repo_id, path, at, role, excepts) VALUES (0, '${path}', ${String(Date.now())}, NULL, 0)`,
      `DELETE FROM members WHERE account_id = ${String(MEMBER)}`,
    );
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM team_members WHERE account_id = ${String(MEMBER)}`,
      ),
    ).toBe(1);
    expect(await answered(MEMBER, R1)).toMatchObject({ role: null, teams: [] });
    expect(await people(R1)).not.toContain(MEMBER);
    expect(await teamMembers(teamId)).not.toContain(MEMBER);
  });

  it("leaves their places to the cascade, and one given again before it runs stays", async () => {
    const teamId = await team("devs");
    const seal = await owner();
    await ok(seal, "DELETE", `/reach/members/${String(MEMBER)}`);
    expect(await answered(MEMBER, R1)).toMatchObject({ role: null });
    // The request left their place for the mark's cascade.
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM team_members WHERE account_id = ${String(MEMBER)}`,
      ),
    ).toBe(1);
    // Back before the cascade got to it, and on the team again: the new place is given after the mark.
    await put(
      `INSERT INTO members (account_id, role) VALUES (${String(MEMBER)}, 'member')`,
    );
    expect(await answered(MEMBER, R1)).toMatchObject({ role: null });
    await ok(
      seal,
      "PUT",
      `/reach/teams/${String(teamId)}/members/${String(MEMBER)}`,
    );
    expect(await answered(MEMBER, R1)).toMatchObject({
      role: "write",
      teams: [teamId],
    });
    await drain();
    expect(await count("SELECT COUNT(*) AS n FROM withdrawals")).toBe(0);
    expect(await answered(MEMBER, R1)).toMatchObject({
      role: "write",
      teams: [teamId],
    });
    expect(await teamMembers(teamId)).toEqual([MEMBER]);
  });

  it("keeps a place that stood before the migrations, though a mark of their leaving is still live", async () => {
    // Under the code before reach 0027: they left (their places deleted in the act, the mark still
    // cascading), came back, and were put on a team. reach 0027 gives that place 0; access-set 0003
    // stamps it after every mark.
    const teamId = await team("devs");
    await ok(await owner(), "DELETE", `/reach/members/${String(MEMBER)}`);
    // Back, with their place as the code before left it (deleted in the act, then given again) and
    // as reach 0027 stamps it, at 0, before the mark that's still cascading.
    await put(
      `DELETE FROM team_members WHERE account_id = ${String(MEMBER)}`,
      `INSERT INTO members (account_id, role) VALUES (${String(MEMBER)}, 'member')`,
      `INSERT INTO team_members (team_id, account_id, role, added_at) VALUES (${String(teamId)}, ${String(MEMBER)}, 'member', 0)`,
    );
    expect(await count("SELECT COUNT(*) AS n FROM withdrawals")).toBe(1);
    expect(await answered(MEMBER, R1)).toMatchObject({ role: null });
    await put(placesStand);
    expect(await answered(MEMBER, R1)).toMatchObject({
      role: "write",
      teams: [teamId],
    });
    await drain();
    expect(await count("SELECT COUNT(*) AS n FROM withdrawals")).toBe(0);
    expect(await teamMembers(teamId)).toEqual([MEMBER]);
  });

  it("has every place deleted by the cascade, a page a step", async () => {
    const teams = Array.from({ length: 120 }, (_, i) => i + 1);
    await put(
      `INSERT INTO teams (team_id, slug, name) VALUES ${teams.map((t) => `(${String(t)}, 't${String(t)}', 'T')`).join(", ")}`,
      `INSERT INTO team_members (team_id, account_id, role) VALUES ${teams.map((t) => `(${String(t)}, ${String(MEMBER)}, 'member')`).join(", ")}`,
    );
    await ok(await owner(), "DELETE", `/reach/members/${String(MEMBER)}`);
    const places = (): Promise<number> =>
      count(
        `SELECT COUNT(*) AS n FROM team_members WHERE account_id = ${String(MEMBER)}`,
      );
    // None in the request; then 50 a step, the mark kept till the last is gone.
    const counts: number[] = [await places()];
    while (await stepOnce()) counts.push(await places());
    expect(counts.slice(0, 4)).toEqual([120, 70, 20, 0]);
    expect(
      await count(
        `SELECT (SELECT COUNT(*) FROM team_members WHERE account_id = ${String(MEMBER)}) + ` +
          "(SELECT COUNT(*) FROM withdrawals) + (SELECT SUM(members) FROM teams) AS n",
      ),
    ).toBe(0);
  });
});

describe("whether an agent below has a saved key", () => {
  const AGENT = 2 ** 40 + 7400;
  const [LEAD, CHILD, BESIDE] = [AGENT, AGENT + 1, AGENT + 2];
  /** Agents with keys that aren't below LEAD: what the answer mustn't read through. */
  const OTHERS = Array.from({ length: 150 }, (_, i) => AGENT + 100 + i);
  const agent = (id: number, chain: readonly number[] | null): string =>
    `INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (${String(id)}, 'octo-org/a${String(id)}', 'Bot', '', ${String(ORG)}, ${chain === null ? "NULL" : `'${JSON.stringify(chain)}'`})`;

  const below = async (id: number): Promise<boolean> =>
    (
      (await ok(
        await service("auth", "reach"),
        "GET",
        `/reach/agent-keys/${String(id)}`,
      )) as Reach.AgentKeys
    ).below;

  beforeEach(async () => {
    await put(
      agent(LEAD, [PERSON]),
      agent(BESIDE, [PERSON]),
      ...OTHERS.map((id) => agent(id, [BESIDE, PERSON])),
      `INSERT INTO agent_keys (agent_id, repo_id) VALUES ${OTHERS.map((id) => `(${String(id)}, ${String(R1)})`).join(", ")}`,
    );
  });

  it("is yes for an agent with a key holder below it and no for one without, in a few rows however many keys there are", async () => {
    expect(await below(LEAD)).toBe(false);
    expect(await below(BESIDE)).toBe(true);
    const asked = await ownRowsOf(stub(), () => below(LEAD));
    expect(asked.read).toBeLessThanOrEqual(12);
    // A key noted before its holder's chain is known counts below everyone, as "never too few" asks.
    await put(
      `INSERT INTO agent_keys (agent_id, repo_id) VALUES (${String(CHILD)}, ${String(R1)})`,
    );
    expect(await below(LEAD)).toBe(true);
    await put(agent(CHILD, [LEAD, PERSON]));
    expect(await below(LEAD)).toBe(true);
    expect(await below(CHILD)).toBe(false);
    // It moves to another maker: below that one now, and no longer below its old one.
    await put(
      `UPDATE accounts SET chain = '${JSON.stringify([AGENT + 100, BESIDE, PERSON])}' WHERE account_id = ${String(CHILD)}`,
    );
    expect(await below(LEAD)).toBe(false);
    expect(await below(AGENT + 100)).toBe(true);
    // Its keys gone, nothing of its is below anyone.
    await put(`DELETE FROM agent_keys WHERE agent_id = ${String(CHILD)}`);
    expect(await below(AGENT + 100)).toBe(false);
  });
});
