// Who reads an agent's newest status in an organization's list of agents when they don't answer for it
// (src/tenant/listing/words-ops.ts, githost#670): where the issue it's about would show it to them. The
// issue's own side of the rule is collab-http.test.ts's (`GET /statuses`).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import { beforeAll, expect, it } from "vitest";
import * as ListingSql from "../src/tenant/listing/listing-sql.ts";
import type * as Listing from "../src/tenant/listing/listing.ts";
import * as StatusSql from "../src/tenant/status/status-sql.ts";
import type * as Status from "../src/tenant/status/status.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import { addRepo } from "./directory.ts";
import { ACCOUNTS as A } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const AGENT = 2 ** 40 + 700;
const SHUT = 9101;
const OPEN = 9102;
const HELD = 9103;
const AWAY = 9104;
const org = env.TenantDomain.getByName("t" + String(A.org));

const service = (purpose: string): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

const person = (
  id: number,
  token: Principal["token"] = null,
): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id,
      login: "u" + String(id),
      owner: null,
      chain: [],
      token,
      credential: { kind: "signed-in" },
      session: null,
      grantVersion: null,
    },
  });

async function send(
  method: string,
  path: string,
  seal: string,
  body: unknown = null,
): Promise<unknown> {
  const res = await org.fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  expect(res.status, path + " " + text).toBeLessThan(300);
  return text === "" ? null : JSON.parse(text);
}

const made = (id: number): unknown => ({
  stream: { kind: "account", id },
  events: [
    {
      type: "account/created",
      seq: 1,
      at: 1,
      accountId: id,
      login: "octo-org/a" + String(id),
      kind: "Bot",
      ownerId: A.org,
      name: "",
    },
    {
      type: "account/chain",
      seq: 2,
      at: 2,
      accountId: id,
      chain: [A.person],
    },
  ],
});

let clock = 100;
/** The agent says `text`, about octo-org's repository `at` unless it's null. */
const say = (
  text: string,
  at: { readonly id: number; readonly name: string } | null,
  user: Partial<Status.User> = {},
  agentId = AGENT,
): Promise<void> =>
  runInDurableObject(org, (_i: TenantDomain, state: DurableObjectState) => {
    const { sql } = state.storage;
    clock += 1;
    const kept = StatusSql.insert(sql, {
      text,
      issue:
        at === null
          ? null
          : { repoId: at.id, repo: "octo-org/" + at.name, number: 4 },
      copies: [],
      user: {
        emoji: null,
        expiresAt: null,
        limited: false,
        scope: null,
        ...user,
      },
      at: clock,
      agentId,
      creatorId: A.person,
      session: null,
      shownRepos: null,
    });
    ListingSql.setStatus(
      sql,
      agentId,
      { id: kept.id, text, issue: kept.issue, at: clock },
      clock,
    );
  });

/** What `seal` gets of it: its words, "elsewhere", or null where it's withheld. */
async function read(seal: string): Promise<string | null> {
  const { agents } = (await send(
    "GET",
    "/agents/listing?sort=status&limit=100",
    seal,
  )) as Listing.Page;
  const row = agents.find((a) => a.accountId === AGENT);
  if (row === undefined) throw new Error("not listed");
  expect(row.statusWithheld).toBe(row.status === null);
  if (row.statusElsewhere) expect(row.status).toBeNull();
  return row.statusElsewhere ? "elsewhere" : (row.status?.text ?? null);
}

const held = { id: HELD, name: "held" };
const open = { id: OPEN, name: "open" };
const shut = { id: SHUT, name: "shut" };

beforeAll(async () => {
  for (const [repoId, name] of [
    [SHUT, "shut"],
    [OPEN, "open"],
    [HELD, "held"],
  ] as const)
    await addRepo(env.directory, {
      ownerId: A.org,
      owner: "octo-org",
      repoId,
      name,
    });
  await addRepo(env.directory, {
    ownerId: A.stranger,
    owner: "elsewhere",
    repoId: AWAY,
    name: "thing",
  });
  await send("DELETE", "/", await service("delete"));
  await send("POST", "/", await service("construct"), {
    tenantId: A.org,
    kind: "Organization",
    firstOwner: A.person,
  });
  const replication = await service("replication");
  await send("POST", "/replication/deliver", replication, {
    stream: { kind: "account", id: A.org },
    events: [
      {
        type: "account/created",
        seq: 1,
        at: 1,
        accountId: A.org,
        login: "octo-org",
        kind: "Organization",
        ownerId: null,
        name: "",
      },
    ],
  });
  await send("POST", "/replication/deliver", replication, made(AGENT));
  for (const [repoId, name, visibility] of [
    [SHUT, "shut", "private"],
    [OPEN, "open", "public"],
    [HELD, "held", "private"],
  ] as const)
    await send("POST", "/replication/deliver", replication, {
      stream: { kind: "repo", id: repoId },
      events: [
        {
          type: "repo/created",
          seq: 1,
          at: 1,
          repoId,
          name,
          ownerId: A.org,
          visibility,
        },
      ],
    });
  // The member has a role on `held` alone.
  await runInDurableObject(
    org,
    (_i: TenantDomain, state: DurableObjectState) => {
      AuditSql.act(
        state.storage,
        { actor: Audit.NOBODY, now: Date.now() },
        () => {
          const { sql } = state.storage;
          sql.exec(
            "INSERT OR REPLACE INTO members (account_id, role) VALUES (?, 'member')",
            A.member,
          );
          sql.exec("DELETE FROM base");
          sql.exec(
            "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'read')",
            HELD,
            A.member,
          );
        },
      );
    },
  );
});

it("shows a member what an agent said about a repository they have a role in, and keeps its spend and goal", async () => {
  await say("On octo-org/held#4.", held);
  const seal = await person(A.member);
  expect(await read(seal)).toBe("On octo-org/held#4.");
  const { agents } = (await send(
    "GET",
    "/agents/listing/rows?ids=" + String(AGENT),
    seal,
  )) as Listing.Rows;
  expect(agents).toMatchObject([
    {
      statusWithheld: false,
      spendWithheld: true,
      spend: null,
      held: null,
      heldWithheld: true,
    },
  ]);
});

it("withholds one about a public repository they have no role in, and one they can't read", async () => {
  const seal = await person(A.member);
  await say("On octo-org/open#4.", open);
  expect(await read(seal)).toBeNull();
  await say("On octo-org/shut#4.", shut);
  expect(await read(seal)).toBeNull();
  // Whoever answers for it reads each.
  expect(await read(await person(A.person))).toBe("On octo-org/shut#4.");
});

it("asks for every repository the words name, and withholds a name that leads nowhere", async () => {
  const seal = await person(A.member);
  const shown = "On octo-org/held#4, after octo-org/open#2.";
  await say(shown, held);
  expect(await read(seal)).toBe(shown);
  await say("On octo-org/held#4, after octo-org/shut#2.", held);
  expect(await read(seal)).toBeNull();
  await say("On octo-org/held#4, after octo-org/gone#2.", held);
  expect(await read(seal)).toBeNull();
  await say("On octo-org/held#4, after elsewhere/thing#2.", held);
  expect(await read(seal)).toBe("elsewhere");
  // Another owner's repository says nothing of one they can't read here.
  await say("On octo-org/shut#4, after elsewhere/thing#2.", shut);
  expect(await read(seal)).toBeNull();
  await say("Thinking it over.", null);
  expect(await read(seal)).toBeNull();
});

it("goes by the credential: one for other repositories, or without issues and pull requests, reads none of it, and one with either alone is sent to the repository", async () => {
  await say("On octo-org/held#4.", held);
  const read4 = {
    issues: "read",
    pull_requests: "read",
    metadata: "read",
  } as const;
  for (const [repos, scopes, shown] of [
    [[HELD], read4, "On octo-org/held#4."],
    [[OPEN], read4, null],
    [[HELD], { metadata: "read" }, null],
    // Which kind #4 is, only its repository knows.
    [[HELD], { issues: "read" }, "elsewhere"],
    [[HELD], { pull_requests: "read" }, "elsewhere"],
    [[OPEN], { issues: "read" }, null],
  ] as const)
    expect(
      await read(
        await person(A.member, {
          id: "t1",
          repos,
          scopes,
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        }),
      ),
      JSON.stringify([repos, scopes]),
    ).toBe(shown);
});

it("goes by the credential of whoever answers for it too", async () => {
  await say("On octo-org/held#4.", held);
  for (const [scopes, shown] of [
    [{ issues: "read", pull_requests: "read" }, "On octo-org/held#4."],
    [{ issues: "read" }, "elsewhere"],
    [{ metadata: "read" }, null],
  ] as const)
    expect(
      await read(
        await person(A.person, {
          id: "t1",
          repos: "all",
          scopes,
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        }),
      ),
      JSON.stringify(scopes),
    ).toBe(shown);
});

it("shows the goal it was set, and why it was stopped, only to a token that reads what an agent says", async () => {
  await runInDurableObject(
    org,
    (_i: TenantDomain, state: DurableObjectState) => {
      const { sql } = state.storage;
      ListingSql.setGoal(
        sql,
        AGENT,
        {
          state: "working",
          sentence: "Mend the secret door",
          setBy: A.person,
          setAt: 1,
          claim: null,
          lastCall: null,
          version: 1,
        },
        ++clock,
      );
      ListingSql.setStop(
        sql,
        AGENT,
        { at: 2, by: "mona", why: "the door is loose" },
        ++clock,
      );
    },
  );
  for (const [scopes, shown] of [
    [null, true],
    [{ issues: "read", pull_requests: "read" }, true],
    [{ issues: "read" }, false],
    [{ metadata: "read" }, false],
  ] as const) {
    const seal = await person(
      A.person,
      scopes === null
        ? null
        : {
            id: "t1",
            repos: "all",
            scopes,
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
    );
    const { agents } = (await send(
      "GET",
      "/agents/listing/rows?ids=" + String(AGENT),
      seal,
    )) as Listing.Rows;
    const at = JSON.stringify(scopes);
    expect(JSON.stringify(agents).includes("door"), at).toBe(shown);
    // That it was stopped, when and by whom is said all the same, and what it spends.
    expect(agents, at).toMatchObject([
      { stop: { at: 2, by: "mona" }, spendWithheld: false },
    ]);
    expect(agents[0]?.held?.sentence, at).toBe(
      shown ? "Mend the secret door" : undefined,
    );
    expect(agents[0]?.stop?.why, at).toBe(
      shown ? "the door is loose" : undefined,
    );
    expect(agents[0]?.stop?.whyWithheld, at).toBe(shown ? undefined : true);
  }
});

it("goes by a status's scope where it has one, and never shows one that has expired", async () => {
  const seal = await person(A.member);
  for (const [scope, shown] of [
    [{ kind: "public" }, "Away."],
    [{ kind: "org", orgId: A.org }, "Away."],
    [{ kind: "org", orgId: A.newOrg }, "elsewhere"],
  ] as const) {
    await say("Away.", null, { scope });
    expect(await read(seal), JSON.stringify(scope)).toBe(shown);
  }
  await say("Away.", null, { scope: { kind: "public" }, expiresAt: 1 });
  expect(await read(seal)).toBeNull();
});

it("costs a page of a hundred statuses what it declares", async () => {
  const replication = await service("replication");
  for (let i = 1; i < 100; i++) {
    await send("POST", "/replication/deliver", replication, made(AGENT + i));
    await say(
      "On octo-org/held#4, after octo-org/open#2 and octo-org/shut#3.",
      held,
      {},
      AGENT + i,
    );
  }
  const seal = await person(A.member);
  const ids = Array.from({ length: 100 }, (_, i) => AGENT + i).join(",");
  const used = await ownRowsOf(org, () => read(seal));
  const rows = await ownRowsOf(org, () =>
    send("GET", "/agents/listing/rows?ids=" + ids, seal),
  );
  const owner = await person(A.person);
  console.log(
    "LISTING WORDS",
    JSON.stringify({
      used,
      rows,
      answers: await ownRowsOf(org, () => read(owner)),
    }),
  );
  expect(used.read).toBeLessThanOrEqual(
    declared(TENANT_ROUTES, "GET", "/agents/listing").read,
  );
  const each = TENANT_ROUTES.find(
    (r) => r.method === "GET" && r.path === "/agents/listing/rows",
  )?.rows;
  expect(rows.read).toBeLessThanOrEqual(
    (each?.read ?? 0) + 100 * (each?.each?.read ?? 0),
  );
}, 120_000);
