// What the Tenant's reach routes cost in rows, on an organization with few and with many of what each
// could grow with: members, agents, teams and their members and grants, repositories, direct grants,
// agents shut out, invitations (lapsed ones too), people known and holding nothing, and an agent's keys.
// Each stays inside what its route declares (tenant-routes.ts) at both sizes, counting the Tenant's own
// rows (the homes it tells are other objects). One that answers a page grows to its page and no
// further; those that read up to a cap are read at it too.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import { segment } from "@githost/lib/creator-path";
import { expect, it } from "vitest";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const PERSON = 7301;
const ORG = 7304;
/** People the organization's invitations and grants are for, never members before. */
const NEWCOMER = 7390;
const OUTSIDER = 7391;
/** n of each: members, invitees, the repository's readers, lapsed invitees, people known and holding nothing. */
const MEMBER = 80_000;
const INVITEE = 81_000;
const READER = 82_000;
const LAPSED = 83_000;
const KNOWN = 84_000;
const AGENT = 2 ** 40 + 7300;
const REPO = 7700;
/** The teams every member is on, as far as there are teams: the most a mention expands (MAX_MENTION_TEAMS). */
const MENTIONED = 10;

const tenant = (id: number) => env.TenantDomain.getByName("t" + String(id));
const stub = () => tenant(ORG);

type Issuer = "auth" | "repo" | "api" | "web";
const RINGS: Readonly<Record<Issuer, string>> = {
  auth: TEST_KEYS.authPrivate,
  repo: TEST_KEYS.repoPrivate,
  api: TEST_KEYS.apiPrivate,
  web: TEST_KEYS.webPrivate,
};
const service = (iss: Issuer, purpose: string): Promise<string> =>
  testSeal({
    iss,
    key: RINGS[iss],
    sub: { kind: "service", purpose, anonymous: true },
  });
/** api for a site administrator. */
const admin = (purpose: string): Promise<string> =>
  testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose, for: PERSON },
  });
const personOf = (id: number, login: string): Principal => ({
  kind: "user",
  id,
  login,
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});
const signedIn = (id: number, login = "p" + String(id)): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: personOf(id, login),
  });
const owner = (): Promise<string> => signedIn(PERSON, "mona");
/** A front's seal for the owner reading. */
const on = async (iss: Issuer, purpose: string): Promise<string> =>
  testSeal({
    iss,
    key: RINGS[iss],
    sub: { kind: "service", purpose, on: await owner() },
  });

async function call(
  id: number,
  seal: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<unknown> {
  const res = await tenant(id).fetch("https://tenant.local" + path, {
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
const ok = (
  seal: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<unknown> => call(ORG, seal, method, path, body);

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

interface Rows {
  readonly read: number;
  readonly written: number;
}

const ids = (from: number, n: number): number[] =>
  Array.from({ length: n }, (_, i) => from + i);
const pathOf = (agent: number): string => segment(ORG) + segment(agent);
/** Rows of literals as one statement's VALUES. */
const values = (rows: readonly (readonly (number | string | null)[])[]) =>
  rows
    .map(
      (row) =>
        "(" +
        row
          .map((v) =>
            v === null ? "NULL" : typeof v === "number" ? String(v) : `'${v}'`,
          )
          .join(", ") +
        ")",
    )
    .join(", ");
const people = (from: number, n: number, prefix: string) =>
  `INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES ${values(
    ids(from, n).map((id) => [id, prefix + String(id), "User", "", null, null]),
  )}`;

/** The people a change here is told to, at home: each a person's Tenant. */
const HOMES = [
  PERSON,
  NEWCOMER,
  OUTSIDER,
  MEMBER,
  MEMBER + 1,
  READER,
  READER + 1,
  INVITEE,
  INVITEE + 1,
];

/**
 * An organization with `n` of each: members, every one on the first MENTIONED teams and the first of
 * them on every team; teams, each granted REPO, the first every repository; repositories; the
 * organization's agents, each a member with a row on REPO and shut out of the next, the first with a
 * row and a key on every repository; readers of REPO; invitations, each invitee to the organization and
 * to a repository of its own, and as many lapsed; and people known here who hold nothing.
 */
async function world(n: number): Promise<void> {
  await applyDirectory(env.directory);
  for (const id of HOMES) {
    await addAccount(env.directory, {
      id,
      login: id === PERSON ? "mona" : "p" + String(id),
    });
    await call(id, await service("auth", "delete"), "DELETE", "/");
    await call(id, await service("auth", "construct"), "POST", "/", {
      tenantId: id,
      kind: "User",
      firstOwner: null,
    });
  }
  await ok(await service("auth", "delete"), "DELETE", "/");
  await ok(await service("auth", "construct"), "POST", "/", {
    tenantId: ORG,
    kind: "Organization",
    firstOwner: PERSON,
  });
  const members = ids(MEMBER, n);
  const invitees = ids(INVITEE, n);
  const readers = ids(READER, n);
  const agents = ids(AGENT, n);
  const repos = ids(REPO, n);
  const teams = ids(1, n);
  await put(
    `INSERT OR IGNORE INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (${String(ORG)}, 'octo-org', 'Organization', '', NULL, NULL)`,
    people(MEMBER, n, "p"),
    people(READER, n, "p"),
    // Before everyone else by login, so the Users list reads past them first.
    people(KNOWN, n, "k"),
    `INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES ${values(
      agents.map((id) => [
        id,
        "octo-org/a" + String(id),
        "Bot",
        "",
        ORG,
        JSON.stringify([PERSON]),
      ]),
    )}`,
    `INSERT INTO agent_grants (account_id, version, limits) VALUES ${values(
      agents.map((id) => [id, 1, null]),
    )}`,
    `INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES ${values(
      repos.map((id) => [id, "r" + String(id), ORG, "private"]),
    )}`,
    `INSERT INTO members (account_id, role) VALUES ${values(
      [...members, ...agents].map((id) => [id, "member"]),
    )}`,
    `INSERT INTO teams (team_id, slug, name) VALUES ${values(
      // And one more with no members and no grants.
      [...teams, n + 1].map((id) => [
        id,
        "t" + String(id),
        "Team " + String(id),
      ]),
    )}`,
    `UPDATE team_ids SET last = ${String(n + 1)}`,
    `INSERT INTO team_members (team_id, account_id, role) VALUES ${values([
      ...teams
        .slice(0, MENTIONED)
        .flatMap((team) => members.map((id) => [team, id, "member"])),
      ...teams.slice(MENTIONED).map((team) => [team, MEMBER, "member"]),
    ])}`,
    `INSERT INTO team_grants (repo_id, team_id, role) VALUES ${values([
      ...repos.slice(1).map((id) => [id, 1, "read"]),
      ...teams.map((id) => [REPO, id, "read"]),
    ])}`,
    `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES ${values(
      [
        ...readers.map((id) => [REPO, id, "read", null, 1]),
        ...agents.map((id) => [REPO, id, "write", pathOf(id), 1]),
        ...repos.slice(1).map((id) => [id, AGENT, "write", pathOf(AGENT), 1]),
      ],
    )}`,
    `INSERT INTO shut_out (repo_id, account_id) VALUES ${values(
      agents.map((id) => [REPO + 1, id]),
    )}`,
    `INSERT INTO agent_keys (agent_id, repo_id) VALUES ${values(
      repos.map((id) => [AGENT, id]),
    )}`,
    // Ids 1 to n to the organization, n + 1 to 2n each to a repository; then the lapsed.
    `INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at) VALUES ${values(
      [
        ...invitees.map((id, i) => [
          i + 1,
          "org",
          null,
          id,
          "member",
          PERSON,
          1,
          9e12,
        ]),
        ...invitees.map((id, i) => [
          n + i + 1,
          "repo",
          REPO + i,
          id,
          "read",
          PERSON,
          1,
          9e12,
        ]),
        ...ids(LAPSED, n).map((id, i) => [
          2 * n + i + 1,
          "org",
          null,
          id,
          "member",
          PERSON,
          1,
          2,
        ]),
      ],
    )}`,
  );
  // What filling it queued is run once, by a first request.
  await ok(await owner(), "GET", "/reach/members");
}

/** What each use measured, at each size, and the batch items it carried. */
interface Measured {
  readonly method: string;
  readonly path: string;
  readonly at: Map<number, Rows>;
  readonly items: number;
}
const measured = new Map<string, Measured>();

async function measure(
  n: number,
  use: Use,
  name: string = use.method + " " + use.path,
): Promise<void> {
  const rows = await ownRowsOf(stub(), use.act);
  const had = measured.get(name) ?? {
    method: use.method,
    path: use.path,
    at: new Map<number, Rows>(),
    items: use.items ?? 0,
  };
  had.at.set(n, rows);
  measured.set(name, had);
}

interface Use {
  readonly method: string;
  readonly path: string;
  readonly act: () => Promise<unknown>;
  /** The batch items it carries, for a route that declares `each`. */
  readonly items?: number;
}
const use = (
  method: string,
  path: string,
  act: () => Promise<unknown>,
  items?: number,
): Use => ({ method, path, act, ...(items === undefined ? {} : { items }) });

/** Every reach route this file holds, at size `n`: reads first, then what changes. */
async function routes(n: number): Promise<void> {
  const seal = await owner();
  const get =
    (path: string, as: string = seal) =>
    () =>
      ok(as, "GET", path);
  const R = String(REPO);
  const A = String(AGENT);
  const P = String(PERSON);
  const O = String(ORG);
  const authorize = await service("repo", "authorize");
  const reads: readonly Use[] = [
    use(
      "GET",
      "/reach/agent-keys/:accountId",
      get(`/reach/agent-keys/${A}`, await service("auth", "reach")),
    ),
    use(
      "GET",
      "/reach/agent-keys/:accountId/uses",
      get(`/reach/agent-keys/${A}/uses`),
    ),
    use("GET", "/reach/assignable", get(`/reach/assignable?repoId=${R}`)),
    use("GET", "/reach/invitations", get("/reach/invitations")),
    use(
      "GET",
      "/reach/key-grant",
      get(`/reach/key-grant?repoId=${R}&accountId=${A}&homeId=${O}`, authorize),
    ),
    use(
      "GET",
      "/reach/key-saver",
      get(`/reach/key-saver?accountId=${A}&above=${P}`, authorize),
    ),
    use(
      "GET",
      "/reach/key-standing",
      get(
        `/reach/key-standing?repoId=${R}&accountId=${A}&homeId=${O}`,
        authorize,
      ),
    ),
    use("GET", "/reach/members", get("/reach/members")),
    use(
      "GET",
      "/reach/mentioned",
      get(
        `/reach/mentioned?repoId=${R}&agentId=${A}&chain=${P}`,
        await on("web", "reach"),
      ),
    ),
    use("GET", "/reach/repos/:repoId/grants", get(`/reach/repos/${R}/grants`)),
    use(
      "GET",
      "/reach/repos/:repoId/shut-out",
      get(`/reach/repos/${String(REPO + 1)}/shut-out`),
    ),
    use("GET", "/reach/repos/:repoId/teams", get(`/reach/repos/${R}/teams`)),
    use(
      "GET",
      "/reach/team-slugs/:slug/grants/:repoId",
      get(`/reach/team-slugs/t1/grants/${R}`),
    ),
    use(
      "GET",
      "/reach/team-slugs/:slug/repos",
      get("/reach/team-slugs/t1/repos"),
    ),
    use("GET", "/reach/teams", get("/reach/teams")),
    use("GET", "/reach/teams/:teamId/members", get("/reach/teams/1/members")),
    use(
      "GET",
      "/reach/teams/by-slug/:slug",
      get(`/reach/teams/by-slug/t1?account=${String(MEMBER)}`),
    ),
    use("GET", "/reach/users", get("/reach/users")),
    use("POST", "/reach/teams/expand", async () =>
      ok(await service("repo", "teams"), "POST", "/reach/teams/expand", {
        slugs: ids(1, MENTIONED).map((t) => "t" + String(t)),
        actorId: PERSON,
      }),
    ),
  ];
  for (const u of reads) await measure(n, u);
  // A member sees the invitations to the repositories it administers: each repository is asked once.
  await measure(
    n,
    use(
      "GET",
      "/reach/invitations",
      get("/reach/invitations", await signedIn(MEMBER + 2)),
    ),
    "GET /reach/invitations, a member",
  );

  const api = await admin("admin");
  const acceptance = await service("api", "acceptance");
  const changes: readonly (readonly [string, Use])[] = [
    [
      "",
      use("PUT", "/reach/agent-keys/:accountId", () =>
        ok(authorize, "PUT", `/reach/agent-keys/${A}`, { repoId: REPO + 500 }),
      ),
    ],
    [
      "",
      use("PUT", "/reach/restore/base", () =>
        ok(api, "PUT", "/reach/restore/base", {
          base: "read",
          why: "restored",
        }),
      ),
    ],
    [
      "",
      use("PUT", "/reach/members/:accountId/restore", () =>
        ok(api, "PUT", `/reach/members/${String(READER)}/restore`, {
          role: "member",
        }),
      ),
    ],
    [
      ", a person's grant",
      use("PUT", "/reach/restore/:repoId/:accountId", () =>
        ok(api, "PUT", `/reach/restore/${String(REPO + 1)}/${String(READER)}`, {
          role: "read",
          refs: null,
          paths: null,
          giverRoot: null,
        }),
      ),
    ],
    [
      ", an agent shut out",
      use("PUT", "/reach/restore/:repoId/:accountId", () =>
        ok(
          api,
          "PUT",
          `/reach/restore/${String(REPO + 2)}/${String(AGENT + 2)}`,
          { role: null },
        ),
      ),
    ],
    [
      "",
      use("PUT", "/reach/teams/:teamId", () =>
        ok(seal, "PUT", "/reach/teams/2", { slug: "t2b", name: "Two" }),
      ),
    ],
    [
      "",
      use("PUT", "/reach/teams/:teamId/grants/:repoId", () =>
        ok(seal, "PUT", `/reach/teams/2/grants/${String(REPO + 1)}`, {
          role: "write",
        }),
      ),
    ],
    [
      "",
      use("DELETE", "/reach/teams/:teamId/grants/:repoId", () =>
        ok(seal, "DELETE", `/reach/teams/2/grants/${String(REPO + 1)}`),
      ),
    ],
    [
      "",
      use("DELETE", "/reach/team-slugs/:slug/grants/:repoId", () =>
        ok(seal, "DELETE", `/reach/team-slugs/t3/grants/${R}`),
      ),
    ],
    [
      "",
      use("DELETE", "/reach/invitations/:inviteId", () =>
        ok(seal, "DELETE", "/reach/invitations/1"),
      ),
    ],
    [
      "",
      use("POST", "/reach/invitations", () =>
        ok(seal, "POST", "/reach/invitations", {
          kind: "repo",
          repoId: REPO,
          inviteeId: NEWCOMER,
          role: "write",
        }),
      ),
    ],
    [
      ", to a repository",
      use("POST", "/reach/invitations/:inviteId/accept", async () =>
        ok(
          await signedIn(NEWCOMER),
          "POST",
          `/reach/invitations/${String(3 * n + 1)}/accept`,
        ),
      ),
    ],
    [
      ", to the organization",
      use("POST", "/reach/invitations/:inviteId/accept", async () =>
        ok(await signedIn(INVITEE + 1), "POST", "/reach/invitations/2/accept"),
      ),
    ],
    [
      ", a role",
      use("PUT", "/reach/members/:accountId", () =>
        ok(seal, "PUT", `/reach/members/${String(MEMBER + 1)}`, {
          role: "owner",
        }),
      ),
    ],
    [
      ", an invitation",
      use("PUT", "/reach/members/:accountId", () =>
        ok(seal, "PUT", `/reach/members/${String(OUTSIDER)}`, {
          role: "member",
        }),
      ),
    ],
    [
      "",
      use("PUT", "/reach/access/:repoId/:accountId", () =>
        ok(
          seal,
          "PUT",
          `/reach/access/${String(REPO + 2)}/${String(AGENT + 1)}`,
          { role: "write" },
        ),
      ),
    ],
    [
      ", a person's",
      use("PUT", "/reach/access/:repoId/:accountId", () =>
        ok(seal, "PUT", `/reach/access/${R}/${String(READER + 3)}`, {
          role: "write",
        }),
      ),
    ],
    [
      ", one grant",
      use(
        "POST",
        "/reach/access/:repoId",
        () =>
          ok(acceptance, "POST", `/reach/access/${String(REPO + 3)}`, {
            grants: [{ id: READER + 1, role: "read" }],
          }),
        1,
      ),
    ],
    [
      ", a hundred",
      use(
        "POST",
        "/reach/access/:repoId",
        () =>
          ok(acceptance, "POST", `/reach/access/${String(REPO + 4)}`, {
            grants: ids(READER + 2, 100).map((id) => ({ id, role: "write" })),
          }),
        100,
      ),
    ],
    [
      ", five agents",
      use(
        "POST",
        "/reach/access/:repoId",
        () =>
          ok(acceptance, "POST", `/reach/access/${String(REPO + 5)}`, {
            grants: ids(AGENT, 5).map((id) => ({ id, role: "write" })),
          }),
        5,
      ),
    ],
    [
      ", an agent's",
      use("DELETE", "/reach/access/:repoId/:accountId", () =>
        ok(seal, "DELETE", `/reach/access/${R}/${A}`),
      ),
    ],
    [
      ", a person's",
      use("DELETE", "/reach/access/:repoId/:accountId", () =>
        ok(seal, "DELETE", `/reach/access/${R}/${String(READER + 1)}`),
      ),
    ],
    [
      ", a member on every team",
      use("DELETE", "/reach/members/:accountId", () =>
        ok(seal, "DELETE", `/reach/members/${String(MEMBER)}`),
      ),
    ],
    [
      ", a member on no team",
      use("DELETE", "/reach/members/:accountId", () =>
        ok(seal, "DELETE", `/reach/members/${String(READER)}`),
      ),
    ],
    [
      ", an agent",
      use("DELETE", "/reach/members/:accountId", () =>
        ok(seal, "DELETE", `/reach/members/${String(AGENT + 3)}`),
      ),
    ],
    [
      ", an empty team",
      use("DELETE", "/reach/teams/:teamId", () =>
        ok(seal, "DELETE", `/reach/teams/${String(n + 1)}`),
      ),
    ],
    [
      ", the team every member is on",
      use("DELETE", "/reach/teams/:teamId", () =>
        ok(seal, "DELETE", "/reach/teams/1"),
      ),
    ],
  ];
  for (const [what, u] of changes)
    await measure(n, u, u.method + " " + u.path + what);
}

const SIZES = [5, 120] as const;

for (const n of SIZES)
  it(`each reach route, with ${String(n)} of everything`, async () => {
    await world(n);
    await routes(n);
  });

/**
 * Each use that reads up to a cap, read at it: the Users list past PEOPLE_WINDOW people who hold nothing;
 * who may be assigned, past MAX_ASSIGNABLE_SCANNED readers; and the invitations, at MAX_INVITATIONS live
 * ones, each to a repository of its own, with the lapsed besides.
 */
const CAPPED = "at its cap";
it("each use that reads up to a cap, at it", async () => {
  await world(5);
  const many = 1_100;
  // 10 live already (world(5)): two short of MAX_INVITATIONS, so two more are let in.
  const live = 988;
  const repos = ids(REPO + 100, live);
  await put(
    people(85_000, many, "j"),
    people(87_000, 2 * many, "x"),
    `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES ${values(
      ids(87_000, 2 * many).map((id) => [REPO, id, "read", null, 1]),
    )}`,
    `INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES ${values(
      repos.map((id) => [id, "r" + String(id), ORG, "private"]),
    )}`,
    `INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at) VALUES ${values(
      repos.map((id, i) => [
        1_000 + i,
        "repo",
        id,
        90_000 + i,
        "read",
        PERSON,
        1,
        9e12,
      ]),
    )}`,
  );
  const seal = await owner();
  const get =
    (path: string, as: string = seal) =>
    () =>
      ok(as, "GET", path);
  for (const [what, u] of [
    ["", use("GET", "/reach/users", get("/reach/users"))],
    [
      "",
      use(
        "GET",
        "/reach/assignable",
        get(`/reach/assignable?repoId=${String(REPO)}`),
      ),
    ],
    ["", use("GET", "/reach/invitations", get("/reach/invitations"))],
    [
      ", a member",
      use(
        "GET",
        "/reach/invitations",
        get("/reach/invitations", await signedIn(MEMBER + 2)),
      ),
    ],
    [
      "",
      use("POST", "/reach/invitations", () =>
        ok(seal, "POST", "/reach/invitations", {
          kind: "repo",
          repoId: REPO,
          inviteeId: NEWCOMER,
          role: "write",
        }),
      ),
    ],
    [
      ", an invitation",
      use("PUT", "/reach/members/:accountId", () =>
        ok(seal, "PUT", `/reach/members/${String(OUTSIDER)}`, {
          role: "member",
        }),
      ),
    ],
  ] as const) {
    const rows = await ownRowsOf(stub(), u.act);
    capped.set(u.method + " " + u.path + what, { use: u, rows });
  }
});
const capped = new Map<string, { readonly use: Use; readonly rows: Rows }>();

/** What a use may take: its route's rows, and its `each` for the items it carried. */
function ceilingOf(method: string, path: string, items: number): Rows {
  const rows = TENANT_ROUTES.find(
    (r) => r.method === method && r.path === path,
  )?.rows;
  if (rows === undefined) throw new Error(`${method} ${path} declares no rows`);
  const n = Math.min(items, rows.each?.most ?? 0);
  return {
    read: rows.read + n * (rows.each?.read ?? 0),
    written: rows.written + n * (rows.each?.written ?? 0),
  };
}

function within(name: string, rows: Rows | undefined, most: Rows): void {
  expect.soft(rows?.read, name + ": read").toBeLessThanOrEqual(most.read);
  expect
    .soft(rows?.written, name + ": written")
    .toBeLessThanOrEqual(most.written);
}

/**
 * The uses that grow with what's here, with no cap (tests/system/rows.json's `grows` says why): held at
 * the small size where it's true, or not at all where a use beside it, with none of what it grows
 * with, is held instead.
 */
const GROWS: ReadonlyMap<string, "small" | "beside"> = new Map([
  ["GET /reach/agent-keys/:accountId", "small"],
  ["DELETE /reach/members/:accountId, a member on every team", "beside"],
  ["DELETE /reach/teams/:teamId, the team every member is on", "beside"],
]);
/** The uses that grow, by design, to a page or a cap: held to their route's rows at each size. */
const PAGED: ReadonlySet<string> = new Set([
  "GET /reach/agent-keys/:accountId/uses",
  "GET /reach/assignable",
  "GET /reach/invitations",
  "GET /reach/invitations, a member",
  "GET /reach/members",
  "GET /reach/repos/:repoId/grants",
  "GET /reach/repos/:repoId/shut-out",
  "GET /reach/repos/:repoId/teams",
  "GET /reach/team-slugs/:slug/repos",
  "GET /reach/teams",
  "GET /reach/teams/:teamId/members",
  "GET /reach/users",
  "POST /reach/teams/expand",
  "POST /reach/invitations",
  "PUT /reach/members/:accountId, an invitation",
]);

it("each stays inside what its route declares, at both sizes and at its cap", () => {
  const [small, large] = SIZES;
  const lines: string[] = [];
  for (const [name, m] of measured) {
    const most = ceilingOf(m.method, m.path, m.items);
    const a = m.at.get(small);
    const b = m.at.get(large);
    lines.push(
      `${name}: ${String(a?.read)}/${String(a?.written)} → ${String(b?.read)}/${String(b?.written)}, held to ${String(most.read)}/${String(most.written)}`,
    );
    const grows = GROWS.get(name);
    if (grows !== "beside") within(`${name}, ${String(small)}`, a, most);
    if (grows !== undefined) continue;
    within(`${name}, ${String(large)}`, b, most);
    if (PAGED.has(name) || m.items > 0) continue;
    // Neither grows with how much is here.
    expect.soft(b?.read, name + ": read at both sizes").toBe(a?.read);
    expect.soft(b?.written, name + ": written at both sizes").toBe(a?.written);
  }
  for (const [name, { use: u, rows }] of capped) {
    const most = ceilingOf(u.method, u.path, 0);
    lines.push(
      `${name}, ${CAPPED}: ${String(rows.read)}/${String(rows.written)}, held to ${String(most.read)}/${String(most.written)}`,
    );
    within(`${name}, ${CAPPED}`, rows, most);
  }
  console.log(lines.join("\n"));
  expect(measured.size).toBeGreaterThan(30);
});
