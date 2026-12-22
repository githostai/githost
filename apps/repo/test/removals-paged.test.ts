// What a removal leaves for the queue, and what nobody holds meanwhile (githost#220): a deleted team's
// members and grants, and a leaving member's places on teams, refused from the next request though their
// rows are still there, then deleted a page at a time; and whether an agent below another has a saved
// key, answered by a seek however many keys the home's agents hold. And the best role someone's teams
// give them, stored (githost#629): never more than their teams give, and the same once the queue has run.
// Through the Tenant's own routes, the queue run between.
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
import teamRanks from "../migrations/reach/0033-team-ranks.sql";
import * as FeedSql from "../src/tenant/feed/feed-sql.ts";
import type * as ReachAgentToldOps from "../src/tenant/reach/reach-agent-told-ops.ts";
import * as ReachSql from "../src/tenant/reach/reach-sql.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import * as TeamRanksSql from "../src/tenant/reach/team-ranks-sql.ts";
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
            "SELECT 1 FROM actor_queue WHERE type IN ('reach/team-gone', 'reach/withdrawn', 'reach/team-ranks')",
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
  it("has their own roles deleted by the cascade, a short page a step, each audited (githost#686)", async () => {
    const repos = Array.from({ length: 120 }, (_, i) => 70_000 + i);
    await put(
      `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES ${repos.map((r) => `(${String(r)}, ${String(MEMBER)}, 'write', NULL, 1)`).join(", ")}`,
      // And as many invitations to other repositories, which go in the same steps.
      `INSERT INTO invitations (kind, repo_id, invitee_id, role, invited_by, created_at, expires_at) VALUES ${repos.map((r) => `('repo', ${String(r + 1000)}, ${String(MEMBER)}, 'write', ${String(PERSON)}, 1, ${String(Date.now() + 86_400_000)})`).join(", ")}`,
    );
    await ok(await owner(), "DELETE", `/reach/members/${String(MEMBER)}`);
    const own = (): Promise<number> =>
      count(
        `SELECT COUNT(*) AS n FROM access WHERE account_id = ${String(MEMBER)}`,
      );
    const counts: number[] = [await own()];
    let written = 0;
    let read = 0;
    for (;;) {
      // Held on an object: set inside the callback, which a plain `let` hides from the lint.
      const step = { stepped: false };
      const rows = await ownRowsOf(stub(), async () => {
        step.stepped = await stepOnce();
      });
      if (!step.stepped) break;
      written = Math.max(written, rows.written);
      read = Math.max(read, rows.read);
      counts.push(await own());
    }
    const invites = await count(
      `SELECT COUNT(*) AS n FROM invitations WHERE invitee_id = ${String(MEMBER)}`,
    );
    console.log(
      `own rows: ${JSON.stringify(counts)}, at most ${String(read)} read and ${String(written)} written a step`,
    );
    // A page of their rows, each with its own audit entry, then a page of invitations, never both in a
    // step: 557 written for a full page of rows, 908 when a step took both (2026-12-21).
    expect([counts.slice(0, 4), invites]).toEqual([[120, 70, 20, 0], 0]);
    expect(written).toBeLessThanOrEqual(560);
  });
});

describe("a role taken from an agent with agents below it", () => {
  const AGENTS = 2 ** 40 + 7500;
  const below = (lead: number, k: number): number[] =>
    Array.from({ length: k }, (_, i) => lead + 1 + i);
  const agent = (id: number, chain: readonly number[]): string =>
    `(${String(id)}, 'octo-org/a${String(id)}', 'Bot', '', ${String(ORG)}, '${JSON.stringify(chain)}')`;

  /** An agent LEAD and `k` agents it made, each with write on R1, then LEAD's role taken: the cascade's step, measured. */
  async function cascade(
    LEAD: number,
    k: number,
  ): Promise<{
    readonly written: number;
    readonly read: number;
    readonly told: number;
    readonly messages: number;
  }> {
    const lead = segment(ORG) + segment(LEAD);
    await put(
      `INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES ${[
        agent(LEAD, [PERSON]),
        ...below(LEAD, k).map((id) => agent(id, [LEAD, PERSON])),
      ].join(", ")}`,
      `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES ${[
        `(${String(R1)}, ${String(LEAD)}, 'write', '${lead}', 1)`,
        ...below(LEAD, k).map(
          (id) =>
            `(${String(R1)}, ${String(id)}, 'write', '${lead + segment(id)}', 1)`,
        ),
      ].join(", ")}`,
    );
    await ok(
      await owner(),
      "DELETE",
      `/reach/access/${String(R1)}/${String(LEAD)}`,
    );
    await runInDurableObject(
      stub(),
      (_: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "DELETE FROM actor_queue WHERE type IN ('told/agent-role', 'told/below')",
        );
      },
    );
    let read = 0;
    let written = 0;
    for (;;) {
      // Held on an object: set inside the callback, which a plain `let` hides from the lint.
      const step = { stepped: false };
      const rows = await ownRowsOf(stub(), async () => {
        step.stepped = await stepOnce();
      });
      if (!step.stepped) break;
      read = Math.max(read, rows.read);
      written = Math.max(written, rows.written);
    }
    const queued = await runInDurableObject(
      stub(),
      (_: TenantDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'told/below'",
          )
          .toArray()
          .map((r) => JSON.parse(r.payload) as ReachAgentToldOps.BelowMessage),
    );
    const told = queued.reduce((sum, m) => sum + m.agents.length, 0);
    const messages = queued.length;
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM access WHERE repo_id = ${String(R1)} AND account_id > ${String(LEAD)} AND account_id <= ${String(LEAD + k)}`,
      ),
    ).toBe(0);
    return { read, written, told, messages };
  }

  it("audits a page as one entry naming every agent, and leaves the triggers to audit the next write (githost#686)", async () => {
    const lead = AGENTS + 300;
    await cascade(lead, 3);
    const entries = (
      what: string,
    ): Promise<readonly Record<string, unknown>[]> =>
      runInDurableObject(stub(), (_: TenantDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ entry: string }>(
            "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = ? ORDER BY seq",
            what,
          )
          .toArray()
          .map((r) => JSON.parse(r.entry) as Record<string, unknown>),
      );
    const page = (await entries("role-below")).at(-1);
    expect(page).toMatchObject({
      who: { kind: "account", id: lead },
      on: { kind: "repository", id: R1 },
      before: { accounts: below(lead, 3) },
      after: null,
    });
    // Nothing per row for the agents below: neither their roles nor their being kept out.
    const perRow = async (): Promise<number> =>
      (await entries("role")).filter(
        (e) =>
          e["after"] === null &&
          below(lead, 3).includes(Number((e["who"] as { id: number }).id)),
      ).length +
      (await entries("shut-out")).filter((e) =>
        below(lead, 3).includes(Number((e["who"] as { id: number }).id)),
      ).length;
    expect(await perRow()).toBe(0);
    // The marker went with the page; the next write is audited row by row as ever.
    expect(await count("SELECT COUNT(*) AS n FROM audit_quiet")).toBe(0);
    const [first] = below(lead, 3);
    await put(
      `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES (${String(R1)}, ${String(first)}, 'read', NULL, 5)`,
      `DELETE FROM access WHERE repo_id = ${String(R1)} AND account_id = ${String(first)}`,
    );
    // Its delete is audited as its own row again.
    expect(await perRow()).toBe(1);
  });

  it("tells the agents below in one message a page, a few rows written for each (githost#686)", async () => {
    const few = await cascade(AGENTS, 5);
    const many = await cascade(AGENTS + 100, 50);
    // Every agent below is named, never LEAD (its own line came with the request), in one message a page.
    expect([few.told, many.told]).toEqual([5, 50]);
    expect([few.messages, many.messages]).toEqual([1, 1]);
    const each = (many.written - few.written) / 45;
    console.log(
      `withdrawn step: ${String(few.read)}/${String(few.written)} at 5, ${String(many.read)}/${String(many.written)} at 50, a full page: ${String(each)} written an agent`,
    );
    // The bound for an agent below: ≤ 6 written and ≤ 20 read, held here (the wiki's What githost may cost
    // says why). Measured 19 written with an audit entry for each row and each agent kept out, 7 with one a
    // page, 5 with its telling one message a page too (2026-12-21): its row's delete with its logins count,
    // and the shut_out that keeps it out (githost#686).
    expect(each).toBeLessThanOrEqual(6);
    // Reads, about 18 an agent, stay: its rows' triggers keep logins, reach marks and codespaces due right
    // for every write, which is worth more than the reads they cost.
    expect((many.read - few.read) / 45).toBeLessThanOrEqual(20);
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

describe("the best role someone's teams give them", () => {
  const RANKS = ["read", "triage", "write", "maintain", "admin"] as const;
  /** Rows that say what no team gives, or miss what one does: none once the queue has run. */
  const wrong = (): Promise<number> =>
    count(
      "WITH live AS (SELECT tm.account_id, g.repo_id, MAX(CASE g.role WHEN 'read' THEN 1 WHEN 'triage' THEN 2 " +
        "WHEN 'write' THEN 3 WHEN 'maintain' THEN 4 ELSE 5 END) AS rank FROM team_members tm " +
        "JOIN teams t ON t.team_id = tm.team_id JOIN team_grants g ON g.team_id = tm.team_id " +
        `WHERE tm.account_id < ${String(2 ** 30)} GROUP BY tm.account_id, g.repo_id) ` +
        "SELECT (SELECT COUNT(*) FROM (SELECT account_id, repo_id, rank FROM live EXCEPT SELECT account_id, repo_id, rank FROM team_ranks)) + " +
        "(SELECT COUNT(*) FROM (SELECT account_id, repo_id, rank FROM team_ranks EXCEPT SELECT account_id, repo_id, rank FROM live)) AS n",
    );
  const repos = (n: number): readonly number[] =>
    Array.from({ length: n }, (_, i) => R1 + 1 + i);
  const listed = (ids: readonly number[]): string =>
    `INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES ${ids.map((id) => `(${String(id)}, 'r${String(id)}', ${String(ORG)}, 'private')`).join(", ")}`;

  it.each([
    [
      "taken off it",
      (id: number) => ["DELETE", `/members/${String(MEMBER)}`, id],
    ],
    [
      "its grant withdrawn",
      (id: number) => ["DELETE", `/grants/${String(R1)}`, id],
    ],
    ["the team deleted", (id: number) => ["DELETE", "", id]],
  ] as const)(
    "ends with the team that gave it from the next request, and another team's stands all along: %s",
    async (_, act) => {
      const most = await team("most", "admin");
      await team("less", "read");
      expect(await answered(MEMBER, R1)).toMatchObject({ role: "admin" });
      const [method, rest] = act(most);
      await ok(
        await owner(),
        String(method),
        `/reach/teams/${String(most)}${String(rest)}`,
      );
      expect(await answered(MEMBER, R1)).toMatchObject({ role: "read" });
      await drain();
      expect(await answered(MEMBER, R1)).toMatchObject({ role: "read" });
      expect(await wrong()).toBe(0);
    },
  );

  it("drops with its grant to another team's from the next request", async () => {
    const most = await team("most", "admin");
    await team("other", "write");
    await ok(
      await owner(),
      "PUT",
      `/reach/teams/${String(most)}/grants/${String(R1)}`,
      { role: "read" },
    );
    expect(await answered(MEMBER, R1)).toMatchObject({ role: "write" });
    await drain();
    expect(await answered(MEMBER, R1)).toMatchObject({ role: "write" });
    expect(await wrong()).toBe(0);
  });

  it("is given at once by a place on a team with up to 50 repositories, and the rest by the queue", async () => {
    const teamId = await team("wide");
    const ids = repos(120);
    await put(
      listed(ids),
      `DELETE FROM team_members WHERE account_id = ${String(MEMBER)}`,
      `INSERT INTO team_grants (repo_id, team_id, role) VALUES ${ids.map((id) => `(${String(id)}, ${String(teamId)}, 'read')`).join(", ")}`,
    );
    await drain();
    await ok(
      await owner(),
      "PUT",
      `/reach/teams/${String(teamId)}/members/${String(MEMBER)}`,
    );
    expect(await count("SELECT COUNT(*) AS n FROM team_ranks")).toBe(50);
    expect(await answered(MEMBER, R1)).toMatchObject({ role: "write" });
    await drain();
    expect(await answered(MEMBER, R1 + 120)).toMatchObject({ role: "read" });
    expect(await wrong()).toBe(0);
  });

  it("is given by a grant to a team of any size, and goes with the team", async () => {
    const teamId = await team("tall");
    const others = Array.from({ length: 120 }, (_, i) => 90_000 + i);
    await put(
      listed(repos(1)),
      `INSERT INTO members (account_id, role) VALUES ${others.map((id) => `(${String(id)}, 'member')`).join(", ")}`,
      `INSERT INTO team_members (team_id, account_id, role) VALUES ${others.map((id) => `(${String(teamId)}, ${String(id)}, 'member')`).join(", ")}`,
    );
    await ok(
      await owner(),
      "PUT",
      `/reach/teams/${String(teamId)}/grants/${String(R1 + 1)}`,
      { role: "triage" },
    );
    await drain();
    expect(await answered(90_119, R1 + 1)).toMatchObject({ role: "triage" });
    expect(await wrong()).toBe(0);
    await ok(await owner(), "DELETE", `/reach/teams/${String(teamId)}`);
    await drain();
    expect(
      await count(
        "SELECT (SELECT COUNT(*) FROM team_ranks) + (SELECT COUNT(*) FROM team_ranks_due) AS n",
      ),
    ).toBe(0);
  });

  it("is read in as many rows on 40 teams as on one, and counts as a repository they hold", async () => {
    const asked = (): Promise<{ readonly read: number }> =>
      ownRowsOf(stub(), () => answered(MEMBER, R1));
    const ranked = (): Promise<{ readonly read: number }> =>
      ownRowsOf(stub(), () =>
        runInDurableObject(
          stub(),
          (_: TenantDomain, state: DurableObjectState) =>
            ReachSql.rankOn(state.storage.sql, R1, MEMBER, {
              public: false,
              direct: true,
            }),
        ),
      );
    await team("one", "read");
    await drain();
    await answered(MEMBER, R1);
    const few = await asked();
    const rank = await ranked();
    expect(rank.read).toBeGreaterThan(0);
    const more = Array.from({ length: 39 }, (_, i) => 5_000 + i);
    await put(
      `INSERT INTO teams (team_id, slug, name) VALUES ${more.map((id) => `(${String(id)}, 't${String(id)}', 'T')`).join(", ")}`,
      `INSERT INTO team_members (team_id, account_id) VALUES ${more.map((id) => `(${String(id)}, ${String(MEMBER)})`).join(", ")}`,
      `INSERT INTO team_grants (repo_id, team_id, role) VALUES ${more
        .slice(1)
        .map((id) => `(${String(R1)}, ${String(id)}, 'triage')`)
        .join(", ")}`,
    );
    // A route's change queues the walk, which takes what the statements above noted too.
    await ok(
      await owner(),
      "PUT",
      `/reach/teams/${String(more[0])}/grants/${String(R1)}`,
      { role: "write" },
    );
    await drain();
    expect(await answered(MEMBER, R1)).toMatchObject({ role: "write" });
    expect((await ranked()).read).toBe(rank.read);
    // The answer also lists their teams, for branch protection and code owners: a row each, to 100.
    expect((await asked()).read).toBe(few.read + more.length);
    expect(
      await runInDurableObject(
        stub(),
        (_: TenantDomain, state: DurableObjectState) =>
          FeedSql.grantedRepos(state.storage.sql, MEMBER, null, 100),
      ),
    ).toBe(1);
  });

  it("is worked out again a page of someone's places at a time, however many teams they're on (githost#685)", async () => {
    const more = Array.from({ length: 40 }, (_, i) => 6_000 + i);
    // The best team is past the first page of places, so the row needs both pages to come out right.
    await put(
      `INSERT INTO teams (team_id, slug, name) VALUES ${more.map((id) => `(${String(id)}, 't${String(id)}', 'T')`).join(", ")}`,
      `INSERT INTO team_members (team_id, account_id) VALUES ${more.map((id) => `(${String(id)}, ${String(MEMBER)})`).join(", ")}`,
      `INSERT INTO team_grants (repo_id, team_id, role) VALUES ${more
        .map(
          (id, i) =>
            `(${String(R1)}, ${String(id)}, '${i === 35 ? "maintain" : "read"}')`,
        )
        .join(", ")}`,
    );
    await drain();
    const refresh = (): Promise<TeamRanksSql.Refreshed> =>
      runInDurableObject(stub(), (_: TenantDomain, state: DurableObjectState) =>
        TeamRanksSql.refresh(state.storage.sql, MEMBER, R1),
      );
    const kept = (): Promise<number> =>
      count("SELECT COUNT(*) AS n FROM team_ranks_refreshing");
    const first = await refresh();
    expect(first.done).toBe(false);
    expect(await kept()).toBe(1);
    // A change to their places in between starts it again from the first page.
    await ok(
      await owner(),
      "PUT",
      `/reach/teams/${String(more[0])}/grants/${String(R1)}`,
      { role: "write" },
    );
    expect(await kept()).toBe(0);
    expect((await refresh()).done).toBe(false);
    const last = await refresh();
    expect(last.done).toBe(true);
    expect(await kept()).toBe(0);
    // Each call reads about a page of places, never all 40.
    expect(Math.max(first.read, last.read)).toBeLessThan(150);
    expect(
      await count(
        `SELECT rank AS n FROM team_ranks WHERE account_id = ${String(MEMBER)} AND repo_id = ${String(R1)}`,
      ),
    ).toBe(4);
    await drain();
    expect(await answered(MEMBER, R1)).toMatchObject({ role: "maintain" });
    expect(await wrong()).toBe(0);
  });

  it("is filled from the places and grants an object had before", async () => {
    await team("devs", "write");
    await team("leads", "maintain");
    const gone = await team("gone", "admin");
    // As the object stood before reach 0033, a deleted team's rows still going.
    await put(
      `DELETE FROM teams WHERE team_id = ${String(gone)}`,
      `INSERT INTO teams_gone (team_id, cause) VALUES (${String(gone)}, NULL)`,
      "DROP TRIGGER team_ranks_place_ai",
      "DROP TRIGGER team_ranks_place_ad",
      "DROP TRIGGER team_ranks_grant_ai",
      "DROP TRIGGER team_ranks_grant_au",
      "DROP TRIGGER team_ranks_grant_ad",
      "DROP TABLE team_ranks",
      "DROP TABLE team_ranks_due",
      "DROP INDEX team_grants_team",
      "CREATE INDEX team_grants_team ON team_grants (team_id)",
      `INSERT INTO team_members (team_id, account_id) SELECT team_id, ${String(2 ** 40 + 1)} FROM teams`,
    );
    await put(teamRanks);
    expect(await wrong()).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM team_ranks")).toBe(1);
    expect(await answered(MEMBER, R1)).toMatchObject({ role: "maintain" });
    await drain();
    expect(await answered(MEMBER, R1)).toMatchObject({ role: "maintain" });
  });

  it("is exactly what the teams give, whatever changes and however far the queue is", async () => {
    // A fixed sequence, so a failure is the same one again.
    let seed = 629;
    const pick = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return Math.floor((seed / 2 ** 31) * n);
    };
    const ids = [R1, ...repos(3)];
    const people_ = [MEMBER, 90_001, 90_002, 90_003];
    await put(
      listed(repos(3)),
      `INSERT INTO members (account_id, role) VALUES ${people_
        .slice(1)
        .map((id) => `(${String(id)}, 'member')`)
        .join(", ")}`,
    );
    const seal = await owner();
    const teams = await Promise.all(
      ["a", "b", "c", "d"].map(
        async (slug) =>
          (
            (await ok(seal, "POST", "/reach/teams", { slug, name: slug })) as {
              teamId: number;
            }
          ).teamId,
      ),
    );
    /** How many (person, repository) pairs rank other than their teams give, by the rule itself. */
    const off = (): Promise<number> =>
      runInDurableObject(
        stub(),
        (_: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          let n = 0;
          for (const id of people_)
            for (const repoId of ids) {
              const live = sql
                .exec<{ role: Reach.Role }>(
                  "SELECT g.role FROM team_members tm JOIN teams t ON t.team_id = tm.team_id " +
                    "JOIN team_grants g ON g.team_id = tm.team_id WHERE tm.account_id = ? AND g.repo_id = ?",
                  id,
                  repoId,
                )
                .toArray()
                .reduce((m, r) => Math.max(m, ReachSql.rankOf(r.role)), 0);
              const held = ReachSql.rankOn(sql, repoId, id, {
                public: false,
                direct: true,
              });
              if (held !== live) n++;
            }
          return n;
        },
      );
    for (let i = 0; i < 120; i++) {
      const at = `/reach/teams/${String(teams[pick(4)])}`;
      const member = `${at}/members/${String(people_[pick(4)])}`;
      const grant = `${at}/grants/${String(ids[pick(4)])}`;
      const what = pick(5);
      if (what < 2) await ok(seal, "PUT", member);
      else if (what === 2) await ok(seal, "DELETE", member);
      else if (what === 3)
        await ok(seal, "PUT", grant, { role: RANKS[pick(5)] });
      else await ok(seal, "DELETE", grant);
      expect(await off(), `after change ${String(i)}`).toBe(0);
      if (pick(6) === 0) {
        await drain();
        expect(await wrong(), `caught up after change ${String(i)}`).toBe(0);
      }
    }
    await drain();
    expect(await wrong()).toBe(0);
  });
});
