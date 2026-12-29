// Whoever a Project gives a role by name is told (githost#1175): the Project tells its owner's Tenant whose role is
// changing, and the Tenant asks it a few seconds later what they hold and sends each a line. Projects, Tenants and the
// directory are real; the Inbox's own calls are caught, so a test reads each line as it's sent.
import { reads } from "@githost/directory/d1";
import { isAgentId } from "@githost/directory/read";
import type { Principal } from "@githost/lib/claims";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as InboxClient from "../src/inbox/inbox-client.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import type * as Projects from "../src/projects/projects.ts";
import * as TenantClient from "../src/tenant/tenant-client.ts";
import * as TenantProjectsToldOps from "../src/tenant/projects/tenant-projects-told-ops.ts";
import * as ReachAgentToldOps from "../src/tenant/reach/reach-agent-told-ops.ts";
import * as ReachPersonToldOps from "../src/tenant/reach/reach-person-told-ops.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import * as TenantMessages from "../src/tenant/tenant-messages.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { rowsIn } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const OWNER = 7801;
const MEMBER = 7802;
const STRANGER = 7803;
const ORG = 7804;
/** Joins the organization and leaves it. */
const LEAVER = 7805;
/** An agent of STRANGER's. */
const AGENT = 1_073_750_801;

const person = (id: number): Principal => ({
  kind: "user",
  id,
  login: "p" + String(id),
  owner: null,
  chain: [],
  token: null,
  session: null,
  credential: { kind: "signed-in" },
  grantVersion: null,
});
const sealOf = (id: number): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: person(id) });

const tenantOf = (id: number) => env.TenantDomain.getByName("t" + String(id));
const projectOf = (id: number) => env.ProjectDomain.getByName("p" + String(id));

async function call(
  stub: { fetch(url: string, init: RequestInit): Promise<Response> },
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const res = await stub.fetch("https://do.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

async function ok(...args: Parameters<typeof call>): Promise<unknown> {
  const { status, body } = await call(...args);
  if (status >= 300)
    throw new Error(String(status) + " " + JSON.stringify(body));
  return body;
}

const numberIn = (of: unknown, key: string): number =>
  Number(Reflect.get(Object(of), key));

const fromAuth = async (
  id: number,
  path: string,
  purpose: string,
  body: unknown,
) =>
  ok(
    tenantOf(id),
    await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose, anonymous: true },
    }),
    "POST",
    path,
    body,
  );

const org = async (method: string, path: string, body?: unknown) =>
  ok(tenantOf(ORG), await sealOf(OWNER), method, path, body);

async function join(accountId: number): Promise<void> {
  const made = await org("POST", "/reach/invitations", {
    kind: "org",
    repoId: null,
    inviteeId: accountId,
    role: "member",
  });
  await ok(
    tenantOf(ORG),
    await sealOf(accountId),
    "POST",
    "/reach/invitations/" + String(numberIn(made, "inviteId")) + "/accept",
  );
}

const TITLE = "Quiet merger";
async function make(ownerId: number): Promise<Projects.ProjectVal> {
  return (await ok(
    tenantOf(ownerId),
    await sealOf(OWNER),
    "POST",
    "/projects",
    { title: TITLE, ownerLogin: ownerId === ORG ? "toldorg" : "p7801" },
  )) as Projects.ProjectVal;
}

const setAs = async (
  by: number,
  p: Projects.ProjectVal,
  sets: Readonly<Record<number, Projects.ProjectRole | "none">>,
) =>
  call(projectOf(p.id), await sealOf(by), "PUT", "/collaborators", {
    collaborators: Object.entries(sets).map(([id, role]) => ({
      id: Number(id),
      login: "p" + id,
      type: isAgentId(Number(id)) ? "Bot" : "User",
      role,
    })),
  });

const give = async (
  p: Projects.ProjectVal,
  sets: Readonly<Record<number, Projects.ProjectRole | "none">>,
) => {
  const { status, body } = await setAs(OWNER, p, sets);
  expect([status, status === 200 ? null : body]).toEqual([200, null]);
};

interface Line {
  readonly to: number;
  readonly delivery: Inbox.Delivery;
}
let caught: Line[] = [];

// The drain waits: each test runs what's queued itself, whenever it's due.
const { look } = TenantProjectsToldOps;
const tellPerson = ReachPersonToldOps.tell;
const tellAgent = ReachAgentToldOps.tell;
const spies = [
  vi.spyOn(TenantProjectsToldOps, "look").mockResolvedValue(),
  vi.spyOn(ReachPersonToldOps, "tell").mockResolvedValue(),
  vi.spyOn(ReachAgentToldOps, "tell").mockResolvedValue(),
  vi
    .spyOn(InboxClient, "deliver")
    .mockImplementation((_access, ref, delivery) => {
      caught.push({ to: ref.accountId, delivery });
      return Promise.resolve();
    }),
];

/** Every line that's waiting in the owner's Tenant, sent: a page of accounts at a time. `pages`: how many it took. */
async function told(
  ownerId: number,
): Promise<{ readonly lines: readonly Line[]; readonly pages: number }> {
  caught = [];
  const pages = await runInDurableObject(
    tenantOf(ownerId),
    async (instance: TenantDomain, state: DurableObjectState) => {
      const { sql } = state.storage;
      const context = instance.initContext(reads(env.directory));
      if (context === undefined) throw new Error("no context");
      const take = (type: string): unknown[] => {
        const rows = sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = ?",
            type,
          )
          .toArray();
        sql.exec("DELETE FROM actor_queue WHERE type = ?", type);
        return rows.map((r): unknown => JSON.parse(r.payload));
      };
      let looked = 0;
      for (;;) {
        const waiting = take(
          "told/project",
        ) as TenantProjectsToldOps.ProjectToldMessage[];
        if (waiting.length === 0) break;
        for (const m of waiting) {
          looked++;
          const used = await rowsIn(sql, () => look(context, m, Date.now()));
          const { rows } = TenantMessages.policies["told/project"];
          const each = Math.min(m.were.length, TenantProjectsToldOps.PAGE);
          expect(used.read).toBeLessThanOrEqual(
            (rows?.read ?? 0) + each * (rows?.each?.read ?? 0),
          );
          expect(used.written).toBeLessThanOrEqual(
            (rows?.written ?? 0) + each * (rows?.each?.written ?? 0),
          );
          console.log(
            "told/project, " + String(each) + ": " + JSON.stringify(used),
          );
        }
      }
      for (const m of take("told/person"))
        await tellPerson(context, m as ReachPersonToldOps.PersonMessage);
      // The release before reads told/agent-role with no repository as all of them, so a Project's never goes in one.
      expect(take("told/agent-role")).toEqual([]);
      for (const m of take("told/agent-project"))
        await tellAgent(context, m as ReachAgentToldOps.AgentProjectMessage);
      return looked;
    },
  );
  expect(JSON.stringify(caught)).not.toContain(TITLE);
  return { lines: caught, pages };
}

/** Each line as its reader has it: whom it's for, its words, and where it leads. */
const said = async (ownerId: number) =>
  (await told(ownerId)).lines.map((l) => [
    l.to,
    l.delivery.subject.title,
    new URL(l.delivery.subject.url).pathname,
  ]);

beforeAll(async () => {
  await applyDirectory(env.directory);
  for (const id of [OWNER, MEMBER, STRANGER, LEAVER]) {
    await addAccount(env.directory, { id, login: "p" + String(id) });
    await fromAuth(id, "/", "construct", {
      tenantId: id,
      kind: "User",
      firstOwner: null,
    });
  }
  await addAccount(env.directory, { id: ORG, login: "toldorg" });
  await env.directory.batch([
    env.directory
      .prepare("UPDATE accounts SET type = 'Organization' WHERE id = ?")
      .bind(ORG),
    env.directory
      .prepare(
        "INSERT INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?, ?, 'scout', 'scout', ?)",
      )
      .bind(AGENT, STRANGER, STRANGER),
  ]);
  await fromAuth(ORG, "/", "construct", {
    tenantId: ORG,
    kind: "Organization",
    firstOwner: OWNER,
  });
  for (const [id, login, kind] of [
    [ORG, "toldorg", "Organization"],
    [OWNER, "p7801", "User"],
  ] as const)
    await fromAuth(id, "/replication/deliver", "replication", {
      stream: { kind: "account", id },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: id,
          login,
          kind,
          ownerId: null,
          name: "",
        },
      ],
    });
  await join(MEMBER);
  await told(ORG);
});

// Each test's own lines only, and the day's count of those to people outside from nothing.
beforeEach(async () => {
  for (const id of [ORG, OWNER])
    await runInDurableObject(
      tenantOf(id),
      (_: TenantDomain, { storage }: DurableObjectState) => {
        storage.sql.exec("DELETE FROM invitations_made");
      },
    );
});

afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});

describe("whoever a Project gives a role by name is told (githost#1175)", () => {
  it("somebody outside: given, raised, lowered and removed, by its number and never its title", async () => {
    const p = await make(ORG);
    await ok(projectOf(p.id), await sealOf(OWNER), "PUT", "/base-role", {
      role: "none",
    });
    const it_ = "toldorg's Project #" + String(p.number);
    const at = "/orgs/toldorg/projects/" + String(p.number);
    await give(p, { [STRANGER]: "read" });
    const { lines } = await told(ORG);
    expect(lines).toMatchObject([
      {
        to: STRANGER,
        delivery: {
          repo: null,
          reason: "access",
          reach: "list",
          subject: {
            type: "AccountNotice",
            title: `p7801 gave you Read on ${it_}, so you can now read it.`,
          },
          actor: { accountId: OWNER },
        },
      },
    ]);
    const id = lines[0]?.delivery.subject.id;
    expect(id).toContain("access-project-" + String(p.id));
    await give(p, { [STRANGER]: "admin" });
    const raised = (await told(ORG)).lines;
    // The same line, saying what's so now.
    expect(raised.map((l) => l.delivery.subject.id)).toEqual([id]);
    expect(raised[0]?.delivery.subject.title).toBe(
      `p7801 gave you Admin on ${it_}, so you can now change everything in it, including who has access.`,
    );
    await give(p, { [STRANGER]: "write" });
    expect(await said(ORG)).toEqual([
      [
        STRANGER,
        `p7801 lowered you to Write on ${it_}, so you can now only change its items.`,
        at,
      ],
    ]);
    // The same again changes nothing.
    await give(p, { [STRANGER]: "write" });
    expect(await said(ORG)).toEqual([]);
    await give(p, { [STRANGER]: "none" });
    expect(await said(ORG)).toEqual([
      [
        STRANGER,
        `p7801 removed your role on ${it_}. If you still need it, ask p7801.`,
        "/toldorg",
      ],
    ]);
  });

  it("nothing of a role taken straight back, of a change that was refused, or of a Project deleted since", async () => {
    const p = await make(ORG);
    await give(p, { [STRANGER]: "write" });
    await give(p, { [STRANGER]: "none" });
    // Never announced as given: only that there's none now.
    expect(await said(ORG)).toEqual([
      [STRANGER, expect.stringContaining(" removed your role on "), "/toldorg"],
    ]);
    // Too many: refused after the Tenant heard of it.
    const many = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [70_000 + i, "read" as const]),
    );
    expect((await setAs(OWNER, p, many)).status).toBe(422);
    expect(await said(ORG)).toEqual([]);
    // Somebody who may not change it reaches nobody.
    expect((await setAs(STRANGER, p, { [MEMBER]: "read" })).status).toBe(404);
    expect((await told(ORG)).pages).toBe(0);
    await give(p, { [STRANGER]: "write" });
    await ok(projectOf(p.id), await sealOf(OWNER), "DELETE", "/");
    expect(await said(ORG)).toEqual([]);
  });

  it("a member, with what the base role or a team still gives them, and nobody of their own doing", async () => {
    const p = await make(ORG);
    const owner = await sealOf(OWNER);
    const P = projectOf(p.id);
    await ok(P, owner, "PUT", "/base-role", { role: "read" });
    await give(p, { [MEMBER]: "write" });
    await told(ORG);
    await give(p, { [MEMBER]: "none" });
    const removed = `p7801 removed your role on toldorg's Project #${String(p.number)}.`;
    const at = "/orgs/toldorg/projects/" + String(p.number);
    expect(await said(ORG)).toEqual([
      [MEMBER, removed + " You still have Read there.", at],
    ]);
    const team = numberIn(
      await org("POST", "/reach/teams", { slug: "told", name: "Told" }),
      "teamId",
    );
    await org("PUT", `/reach/teams/${String(team)}/members/${String(MEMBER)}`);
    await told(ORG);
    await ok(P, owner, "PUT", "/collaborators/teams", {
      teams: [{ teamId: team, role: "admin" }],
    });
    // A team's role on it reaches everybody on the team at once.
    expect(await said(ORG)).toEqual([]);
    await give(p, { [MEMBER]: "write" });
    expect(await said(ORG)).toEqual([
      [
        MEMBER,
        `p7801 gave you Write on toldorg's Project #${String(p.number)}. You still have Admin there.`,
        at,
      ],
    ]);
    // An admin of it who lowers themselves knows.
    expect((await setAs(MEMBER, p, { [MEMBER]: "read" })).status).toBe(200);
    expect(await said(ORG)).toEqual([]);
  });

  it("nobody who's blocked since, or whose role had ended already", async () => {
    const p = await make(ORG);
    await give(p, { [STRANGER]: "write" });
    await org("PUT", "/blocks/" + String(STRANGER));
    expect(await said(ORG)).toEqual([]);
    await org("DELETE", "/blocks/" + String(STRANGER));
  });

  it("both of two changes at once, one to somebody who had left, whose new role stands", async () => {
    const p = await make(ORG);
    await join(LEAVER);
    await give(p, { [LEAVER]: "read" });
    await org("DELETE", "/reach/members/" + String(LEAVER));
    await told(ORG);
    // The second comes while the first, which has read that they left, waits for the Tenant.
    const { rolesChanging } = TenantClient;
    const between = vi
      .spyOn(TenantClient, "rolesChanging")
      .mockImplementationOnce(async (...args) => {
        await rolesChanging(...args);
        await give(p, { [LEAVER]: "write" });
      });
    try {
      await give(p, { [STRANGER]: "read" });
      expect(between).toHaveBeenCalledTimes(2);
    } finally {
      between.mockRestore();
    }
    const access = await ok(
      projectOf(p.id),
      await sealOf(OWNER),
      "GET",
      "/access",
    );
    expect(Reflect.get(Object(access), "collaborators")).toMatchObject([
      { person: { id: OWNER }, role: "admin" },
      { person: { id: STRANGER }, role: "read" },
      { person: { id: LEAVER }, role: "write" },
    ]);
    const { lines } = await told(ORG);
    expect(new Set(lines.map((l) => l.to))).toEqual(
      new Set([STRANGER, LEAVER]),
    );
  });

  it("nobody of somebody leaving by themselves, who keeps what they hold another way", async () => {
    const p = await make(ORG);
    const P = projectOf(p.id);
    const leave = async (token: string) =>
      call(P, token, "DELETE", "/collaborators/me");
    const [owner, stranger, member] = await Promise.all(
      [OWNER, STRANGER, MEMBER].map(sealOf),
    );
    if (owner === undefined || stranger === undefined || member === undefined)
      throw new Error("no seals");
    // Given nothing by name: there's nothing to leave, and somebody outside isn't told there's a Project.
    expect((await leave(stranger)).status).toBe(404);
    expect((await leave(member)).status).toBe(404);
    await ok(P, owner, "PUT", "/base-role", { role: "read" });
    await give(p, { [STRANGER]: "read", [MEMBER]: "write" });
    await told(ORG);
    // Not by a token that's narrower than they are.
    const narrow = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...person(MEMBER),
        token: {
          id: "t1",
          scopes: { organization_projects: "write" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    expect((await leave(narrow)).status).toBe(403);
    expect(await leave(stranger)).toEqual({ status: 204, body: null });
    expect((await leave(member)).status).toBe(204);
    const opens = async (token: string) =>
      (await call(P, token, "GET", "/")).status;
    expect([await opens(stranger), await opens(member)]).toEqual([404, 200]);
    expect(
      (await call(P, member, "POST", "/drafts", { title: "x" })).status,
    ).toBe(403);
    expect(await said(ORG)).toEqual([]);
    // The directory's lists have let them go too.
    const { results } = await env.directory
      .prepare(
        "SELECT account_id AS id, made FROM project_people WHERE project_id = ?",
      )
      .bind(p.id)
      .all();
    // Whoever made it has it from that, which nobody shared with them.
    expect(results).toEqual([{ id: OWNER, made: 1 }]);
  });

  it("an agent whose person leaves and takes it off too, and no agent of anybody else's", async () => {
    const p = await make(ORG);
    const P = projectOf(p.id);
    const [owner, stranger, member] = await Promise.all(
      [OWNER, STRANGER, MEMBER].map(sealOf),
    );
    if (owner === undefined || stranger === undefined || member === undefined)
      throw new Error("no seals");
    const held = async () => {
      const { results } = await env.directory
        .prepare(
          "SELECT account_id AS id FROM project_people WHERE project_id = ? AND account_id != ? ORDER BY account_id",
        )
        .bind(p.id, OWNER)
        .all<{ id: number }>();
      return results.map((r) => r.id);
    };
    await give(p, { [STRANGER]: "read", [MEMBER]: "read", [AGENT]: "write" });
    await told(ORG);
    // It's STRANGER's: a member who says the same takes off only themselves.
    expect(
      (await call(P, member, "DELETE", "/collaborators/me?agents=1")).status,
    ).toBe(204);
    expect(await held()).toEqual([STRANGER, AGENT]);
    // Left without saying so, it keeps its role.
    expect(
      (await call(P, stranger, "DELETE", "/collaborators/me")).status,
    ).toBe(204);
    expect(await held()).toEqual([AGENT]);
    expect(await said(ORG)).toEqual([]);
    await give(p, { [STRANGER]: "read" });
    await told(ORG);
    expect(
      (await call(P, stranger, "DELETE", "/collaborators/me?agents=1")).status,
    ).toBe(204);
    expect(await held()).toEqual([]);
    expect(await said(ORG)).toEqual([
      [
        AGENT,
        `p${String(STRANGER)} removed your role on toldorg's Project #${String(p.number)}.`,
        `/orgs/toldorg/projects/${String(p.number)}`,
      ],
    ]);
  });

  it("an agent, waking it only for somebody above it, and its person where somebody else did it", async () => {
    const p = await make(OWNER);
    const where = "p7801's Project #" + String(p.number);
    await give(p, { [AGENT]: "write", [STRANGER]: "admin" });
    const { lines } = await told(OWNER);
    const of = (to: number, reason: string) =>
      lines.filter((l) => l.to === to && l.delivery.reason === reason);
    expect(of(AGENT, "role")).toMatchObject([
      {
        delivery: {
          reach: "send",
          subject: { title: `p7801 gave you Write on ${where}.` },
        },
      },
    ]);
    const theirs = of(STRANGER, "access").map((l) => l.delivery);
    expect(new Set(theirs.map((d) => d.subject.title))).toEqual(
      new Set([
        `p7801 gave scout Write on ${where}.`,
        `p7801 gave you Admin on ${where}, so you can now change everything in it, including who has access.`,
      ]),
    );
    expect(theirs.map((d) => d.reach)).toEqual(["list", "list"]);
    // Neither takes the other's place.
    expect(new Set(theirs.map((d) => d.subject.id)).size).toBe(2);
    expect(lines).toHaveLength(3);
    expect(new URL(theirs[0]?.subject.url ?? "").pathname).toBe(
      "/users/p7801/projects/" + String(p.number),
    );
    // Its own person, an admin there now: it may start on it at once, and they know what they did.
    expect((await setAs(STRANGER, p, { [AGENT]: "admin" })).status).toBe(200);
    expect((await told(OWNER)).lines).toMatchObject([
      { to: AGENT, delivery: { reach: "now", reason: "role" } },
    ]);
  });

  it("a page at a time, and no more than so many a day to those outside, who are given the role all the same", async () => {
    const p = await make(ORG);
    const n = TenantProjectsToldOps.OUTSIDE_A_DAY + 5;
    const ids = Array.from({ length: n }, (_, i) => 71_000 + i);
    await give(p, {
      [MEMBER]: "admin",
      ...Object.fromEntries(ids.map((id) => [id, "read" as const])),
    });
    const first = await told(ORG);
    expect(first.pages).toBe(Math.ceil((n + 1) / TenantProjectsToldOps.PAGE));
    const outside = first.lines.filter((l) => l.to !== MEMBER);
    expect(outside).toHaveLength(TenantProjectsToldOps.OUTSIDE_A_DAY);
    expect(first.lines).toHaveLength(outside.length + 1);
    const access = await ok(
      projectOf(p.id),
      await sealOf(OWNER),
      "GET",
      "/access",
    );
    expect(Reflect.get(Object(access), "collaborators")).toHaveLength(n + 2);
    // Another of the owner's Projects doesn't start the count again; a member is told whatever it is.
    const q = await make(ORG);
    await give(q, { [STRANGER]: "read", [MEMBER]: "admin" });
    expect((await told(ORG)).lines.map((l) => l.to)).toEqual([MEMBER]);
  });
});
