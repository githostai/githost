// What the Tenant's reach routes cost in rows, on an organization with few and with many of what each
// could grow with: members, agents, teams and their members and grants, repositories, direct grants,
// agents shut out, invitations (lapsed ones too), people known and holding nothing, and an agent's keys.
// Each stays inside what its route declares (tenant-routes.ts) at both sizes, counting the Tenant's own
// rows (the homes it tells are other objects). One that answers a page grows to its page and no
// further; those that read up to a cap are read at it too.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import { segment } from "@githost/lib/creator-path";
import { expect, it } from "vitest";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import * as Messages from "../src/tenant/tenant-messages.ts";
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
/** Someone it blocks, whom only a site administrator can make a member. */
const BLOCKED = 7392;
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
/** A call signed out, as a stranger reads what anyone may. */
async function anonymous(method: string, path: string): Promise<unknown> {
  const res = await stub().fetch("https://tenant.local" + path, { method });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${String(res.status)} ${text}`);
  return JSON.parse(text);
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

/** A deleted repository's id. */
const GONE = REPO - 1;

/** The people a change here is told to, at home: each a person's Tenant. */
const HOMES = [
  PERSON,
  NEWCOMER,
  OUTSIDER,
  BLOCKED,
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
    `INSERT INTO blocks (blocked_id, blocked_at, by_id) VALUES (${String(BLOCKED)}, 1, ${String(PERSON)})`,
    `INSERT INTO agent_standing (account_id, version, state) VALUES ${values(
      agents.map((id) => [id, 1, "live"]),
    )}`,
    `INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES ${values(
      repos.map((id) => [id, "r" + String(id), ORG, "private"]),
    )}`,
    `INSERT INTO members (account_id, role) VALUES ${values(
      [...members, ...agents].map((id) => [id, "member"]),
    )}`,
    // Every member past the first two has made theirs public, so the public list reads a full page.
    `UPDATE members SET public = 1 WHERE account_id >= ${String(MEMBER + 2)} AND account_id < ${String(MEMBER + n)}`,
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
    // The best of them for each member, caught up (reach 0033), as the queue leaves it.
    "DELETE FROM team_ranks_due",
    "INSERT INTO team_ranks (account_id, repo_id, rank, team_id) SELECT tm.account_id, g.repo_id, 1, MIN(g.team_id) " +
      "FROM team_members tm JOIN team_grants g ON g.team_id = tm.team_id GROUP BY tm.account_id, g.repo_id",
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
    use("GET", "/reach/keys-by/:accountId", get(`/reach/keys-by/${P}`)),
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
    use("GET", "/reach/base/only", get("/reach/base/only")),
    use("GET", "/reach/people", get(`/reach/people?repoId=${R}&limit=100`)),
    use(
      "GET",
      "/reach/people",
      get(`/reach/people?repoId=${R}&affiliation=direct&limit=100`),
    ),
    use(
      "GET",
      "/reach/people/by-role",
      get(`/reach/people/by-role?repoId=${R}`),
    ),
    // GitHub's public members, to a stranger signed out.
    use("GET", "/reach/public-members", () =>
      anonymous("GET", "/reach/public-members"),
    ),
    use("GET", "/reach/public-members/:accountId", () =>
      anonymous("GET", `/reach/public-members/${String(MEMBER + 2)}`),
    ),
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
  // A deleted repository, its listing row gone and who had REPO on it too.
  await put(
    `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) SELECT ${String(GONE)}, account_id, role, creator_path, given_at FROM access WHERE repo_id = ${String(REPO)}`,
    `INSERT INTO team_grants (repo_id, team_id, role) SELECT ${String(GONE)}, team_id, role FROM team_grants WHERE repo_id = ${String(REPO)}`,
  );
  await measure(
    n,
    use(
      "GET",
      "/reach/repos/:repoId/returning",
      get(`/reach/repos/${String(GONE)}/returning`),
    ),
  );
  await put(
    `DELETE FROM access WHERE repo_id = ${String(GONE)}`,
    `DELETE FROM team_grants WHERE repo_id = ${String(GONE)}`,
  );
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
  // The members' page: each is on teams, which an agent's row doesn't read.
  await measure(
    n,
    use(
      "GET",
      "/reach/people",
      get(`/reach/people?repoId=${R}&limit=100&after=1.p`),
    ),
    "GET /reach/people, members",
  );

  const api = await admin("admin");
  const acceptance = await service("api", "acceptance");
  const named = await on("auth", "named");
  // The owner's own agents, homed at the owner's Tenant, as one just made is.
  const [own, other] = [AGENT + 90_000, AGENT + 90_001];
  await put(
    `INSERT INTO agent_homes (account_id, home_id) VALUES ${values(
      [own, other].map((id) => [id, PERSON]),
    )}`,
  );
  const naming = (what: string, many: number, agentId: number | null) =>
    [
      ", " + what,
      use(
        "POST",
        "/reach/named",
        () =>
          ok(named, "POST", "/reach/named", {
            repos: ids(REPO, many),
            role: "write",
            agentId,
            making: agentId !== null,
          }),
        many,
      ),
    ] as const;
  const changes: readonly (readonly [string, Use])[] = [
    [
      "",
      use("PUT", "/reach/agent-keys/:accountId", () =>
        ok(authorize, "PUT", `/reach/agent-keys/${A}`, { repoId: REPO + 500 }),
      ),
    ],
    [
      "",
      use("PUT", "/reach/by-admin/base", () =>
        ok(api, "PUT", "/reach/by-admin/base", { base: "read" }),
      ),
    ],
    [
      "",
      use("PUT", "/reach/by-admin/members/:accountId", () =>
        ok(api, "PUT", `/reach/by-admin/members/${String(READER)}`, {
          role: "member",
        }),
      ),
    ],
    [
      ", a member made an owner",
      use("PUT", "/reach/by-admin/members/:accountId", () =>
        ok(api, "PUT", `/reach/by-admin/members/${String(READER)}`, {
          role: "owner",
        }),
      ),
    ],
    [
      ", someone blocked made an owner",
      use("PUT", "/reach/by-admin/members/:accountId", () =>
        ok(api, "PUT", `/reach/by-admin/members/${String(BLOCKED)}`, {
          role: "owner",
        }),
      ),
    ],
    [
      ", a person's grant",
      use("PUT", "/reach/by-admin/access/:repoId/:accountId", () =>
        ok(
          api,
          "PUT",
          `/reach/by-admin/access/${String(REPO + 1)}/${String(READER)}`,
          { role: "read", refs: null, paths: null },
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
      use("PUT", "/reach/team-slugs/:slug/grants/:repoId", () =>
        ok(seal, "PUT", `/reach/team-slugs/t4/grants/${String(REPO + 1)}`, {
          role: "admin",
        }),
      ),
    ],
    [
      // Someone new to the team that every repository is granted.
      "",
      use("PUT", "/reach/teams/:teamId/members/:accountId", () =>
        ok(seal, "PUT", `/reach/teams/1/members/${String(READER)}`, {}),
      ),
    ],
    [
      "",
      use("DELETE", "/reach/teams/:teamId/members/:accountId", () =>
        ok(seal, "DELETE", `/reach/teams/1/members/${String(READER)}`),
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
    naming("a hundred asked first", 100, null),
    naming("one repository", 1, own),
    // At the small size most of them aren't there.
    naming("a hundred", 100, other),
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
      "",
      use("DELETE", "/reach/public-members/:accountId", async () =>
        ok(
          await signedIn(MEMBER + 2),
          "DELETE",
          `/reach/public-members/${String(MEMBER + 2)}`,
        ),
      ),
    ],
    [
      "",
      use("PUT", "/reach/public-members/:accountId", async () =>
        ok(
          await signedIn(MEMBER + 2),
          "PUT",
          `/reach/public-members/${String(MEMBER + 2)}`,
        ),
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

/**
 * The queued steps that finish what the removals began, the costliest of each type at size `n`: a removed
 * team's members and grants (reach/team-gone), and a leaving member's places on teams with the rest of
 * their cascade (reach/withdrawn). Each a page, whatever the size.
 */
const REMOVALS = ["reach/team-gone", "reach/withdrawn"] as const;
/**
 * What team_ranks catches up with after them, the first RANK_STEPS of it: people on every team, each row
 * written again from all of their places. A team that everyone is on takes thousands at 120, each held to
 * the same rows (TeamRanksOps.STEP_WORK).
 */
const RANKS = ["reach/team-ranks"] as const;
const RANK_STEPS = 60;
const STEPS = [...REMOVALS, ...RANKS] as const;
const steps = new Map<string, Map<number, Rows>>();

async function stepsAfter(
  n: number,
  types: readonly string[],
  most: number,
): Promise<boolean> {
  for (let i = 0; i < most; i++) {
    // The next of `types`, picked before its count starts and taken by its key, as the drain takes one:
    // finding it reads the whole queue, which the world fills with other work, and is the test's own
    // statement, not the step's (#685).
    const picked = await runInDurableObject(
      stub(),
      (_: TenantDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ type: string; payload: string }>(
            "SELECT type, payload FROM actor_queue WHERE type IN (" +
              types.map((t) => `'${t}'`).join(", ") +
              ") ORDER BY messageId LIMIT 1",
          )
          .toArray()[0],
    );
    if (picked === undefined) return true;
    let type: string | undefined;
    const rows = await ownRowsOf(stub(), () =>
      runInDurableObject(
        stub(),
        async (instance: TenantDomain, state: DurableObjectState) => {
          const next = state.storage.sql
            .exec<{ type: string; payload: string }>(
              "DELETE FROM actor_queue WHERE type = ? AND payload = ? RETURNING type, payload",
              picked.type,
              picked.payload,
            )
            .toArray()[0];
          const context = instance.initContext(reads(env.directory));
          if (next === undefined || context === undefined) return;
          type = next.type;
          await Messages.receive(
            { context },
            JSON.parse(next.payload) as Messages.Message,
          );
        },
      ),
    );
    if (type === undefined) return true;
    const at = steps.get(type) ?? new Map<number, Rows>();
    const had = at.get(n);
    at.set(n, {
      read: Math.max(rows.read, had?.read ?? 0),
      written: Math.max(rows.written, had?.written ?? 0),
    });
    steps.set(type, at);
  }
  return false;
}

const SIZES = [5, 120] as const;

for (const n of SIZES)
  it(`each reach route, with ${String(n)} of everything`, async () => {
    await world(n);
    await routes(n);
    expect(await stepsAfter(n, REMOVALS, 200), "the queue emptied").toBe(true);
    await stepsAfter(n, RANKS, RANK_STEPS);
    // What the removals left is gone once the steps ran: the team's rows, and the member's places.
    const left = await runInDurableObject(
      stub(),
      (_: TenantDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec(
            "SELECT (SELECT COUNT(*) FROM team_members WHERE team_id = 1 OR account_id = ?1) + " +
              "(SELECT COUNT(*) FROM team_grants WHERE team_id = 1) + (SELECT COUNT(*) FROM teams_gone) AS n",
            MEMBER,
          )
          .one().n,
    );
    expect(left).toBe(0);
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
  // Who has access, among 2,200 readers; then with ROLE_WINDOW agents ahead of them, each with a row of its own.
  const page = get(`/reach/people?repoId=${String(REPO)}&limit=100`);
  const byRole = get(
    `/reach/people/by-role?repoId=${String(REPO)}&ref=refs/heads/main`,
  );
  // Nobody has it in theirs, so every login is looked at.
  const found = get(`/reach/people/by-role?repoId=${String(REPO)}&find=zzzz`);
  const list = async (what: string): Promise<void> => {
    for (const u of [
      use("GET", "/reach/people", page),
      use("GET", "/reach/people/by-role", byRole),
    ])
      capped.set(u.method + " " + u.path + what, {
        use: u,
        rows: await ownRowsOf(stub(), u.act),
      });
    const u = use("GET", "/reach/people/by-role", found);
    capped.set(u.method + " " + u.path + ", found" + what, {
      use: u,
      rows: await ownRowsOf(stub(), u.act),
    });
  };
  await list("");
  const agents = ids(AGENT + 1_000, 500);
  await put(
    `INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES ${values(
      agents.map((id) => [
        id,
        "a" + String(id),
        "Bot",
        "",
        ORG,
        JSON.stringify([PERSON]),
      ]),
    )}`,
    `INSERT INTO agent_standing (account_id, version, state) VALUES ${values(
      agents.map((id) => [id, 1, "live"]),
    )}`,
    `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES ${values(
      agents.map((id) => [REPO, id, "write", pathOf(id), 1]),
    )}`,
  );
  await list(", agents");
  // Each kept to branches of its own, below an agent that's kept to some too, and somebody blocked: who can push looks at
  // every one's limit, and whether they're blocked.
  await put(
    `UPDATE access SET refs = '["refs/heads/docs/**"]' WHERE account_id IN (${agents.join(",")})`,
    `UPDATE accounts SET chain = '${JSON.stringify([agents[0], PERSON])}' WHERE account_id IN (${agents.slice(1).join(",")})`,
    `INSERT INTO blocks (blocked_id, by_id, blocked_at) VALUES (${String(NEWCOMER)}, ${String(PERSON)}, 1)`,
  );
  // People come first, so the agents are read from a cursor past them.
  const kept = use(
    "GET",
    "/reach/people/by-role",
    get(
      `/reach/people/by-role?repoId=${String(REPO)}&ref=refs/heads/main&writesRef=1&after=1.0.`,
    ),
  );
  capped.set(kept.method + " " + kept.path + ", limited agents", {
    use: kept,
    rows: await ownRowsOf(stub(), kept.act),
  });
  // Past MAX_BASE_ONLY members, each on a team whose 500 repositories were all deleted, with a deleted team's rows still going.
  await put(
    `INSERT INTO members (account_id, role) SELECT account_id, 'member' FROM accounts WHERE account_id BETWEEN 85000 AND ${String(85_000 + many - 1)}`,
    "INSERT INTO teams (team_id, slug, name) VALUES (900, 'quiet', 'quiet')",
    `INSERT INTO team_members (team_id, account_id) SELECT 900, account_id FROM accounts WHERE account_id BETWEEN 85000 AND ${String(85_000 + many - 1)}`,
    `INSERT INTO team_grants (repo_id, team_id, role) VALUES ${values(
      ids(9_000_000, 500).map((id) => [id, 900, "read"]),
    )}`,
    "INSERT INTO teams_gone (team_id) VALUES (899)",
  );
  const only = use("GET", "/reach/base/only", get("/reach/base/only"));
  capped.set("GET /reach/base/only", {
    use: only,
    rows: await ownRowsOf(stub(), only.act),
  });
  // Who loses which, at the most it works out: 100 members with something else, each with 20 roles of their own and on two
  // teams, one that gives 90 of the 100 repositories and the one whose 500 were all deleted.
  await put(
    "DELETE FROM members WHERE account_id <> " + String(PERSON),
    `DELETE FROM repos WHERE repo_id NOT IN (SELECT repo_id FROM repos WHERE owner_id = ${String(ORG)} ORDER BY repo_id LIMIT 100)`,
    `INSERT INTO members (account_id, role) SELECT account_id, 'member' FROM accounts WHERE account_id BETWEEN 85000 AND 85099`,
    "INSERT INTO teams (team_id, slug, name) VALUES (901, 'most', 'most')",
    "INSERT INTO team_members (team_id, account_id) SELECT 901, account_id FROM members WHERE role = 'member'",
    "INSERT INTO team_grants (repo_id, team_id, role) SELECT repo_id, 901, 'read' FROM repos ORDER BY repo_id LIMIT 90",
    "INSERT INTO access (repo_id, account_id, role, creator_path, given_at) SELECT r.repo_id, m.account_id, 'read', NULL, 1 " +
      "FROM members m CROSS JOIN (SELECT repo_id FROM repos ORDER BY repo_id LIMIT 20) r WHERE m.role = 'member' " +
      "ON CONFLICT DO NOTHING",
  );
  const said = (await get("/reach/base/only")()) as Reach.BaseOnlyAnswer;
  expect(said).toMatchObject({ count: 0, keep: 100, losses: { count: 100 } });
  capped.set("GET /reach/base/only, who loses which", {
    use: only,
    rows: await ownRowsOf(stub(), only.act),
  });
  // The most it reads at all: as many members as it looks at, 100 of them with more of their own than it reads to say who
  // loses which, so it stops and says only how many keep something. First 100 roles each, then 40 teams each instead.
  const stops = async (name: string): Promise<void> => {
    expect(await get("/reach/base/only")()).toMatchObject({
      count: 899,
      keep: 100,
      more: false,
      losses: null,
    });
    capped.set("GET /reach/base/only, " + name, {
      use: only,
      rows: await ownRowsOf(stub(), only.act),
    });
  };
  await put(
    "INSERT INTO access (repo_id, account_id, role, creator_path, given_at) SELECT r.repo_id, m.account_id, 'read', NULL, 1 " +
      "FROM members m CROSS JOIN repos r WHERE m.role = 'member' ON CONFLICT DO NOTHING",
    "INSERT INTO members (account_id, role) SELECT account_id, 'member' FROM accounts WHERE account_id BETWEEN 85100 AND 85998",
  );
  await stops("more roles than it reads");
  await put(
    "DELETE FROM access WHERE account_id BETWEEN 85000 AND 85099",
    `INSERT INTO teams (team_id, slug, name) VALUES ${values(
      ids(1_000, 40).map((id) => [id, "t" + String(id), "t" + String(id)]),
    )}`,
    "INSERT INTO team_members (team_id, account_id) SELECT t.team_id, a.account_id FROM teams t CROSS JOIN accounts a " +
      "WHERE t.team_id BETWEEN 1000 AND 1039 AND a.account_id BETWEEN 85000 AND 85099",
  );
  await stops("more teams than it reads");
  // Then all of it worked out, as much as it may be: those 100 with 22 roles each and their teams, and 2,500 roles of
  // 500 agents of theirs, as many as it looks up, each held only as its owner's.
  const few = ids(AGENT + 1_000, 480);
  await put(
    "DELETE FROM team_members WHERE team_id BETWEEN 1000 AND 1039",
    "INSERT INTO access (repo_id, account_id, role, creator_path, given_at) SELECT r.repo_id, m.account_id, 'read', NULL, 1 " +
      "FROM members m CROSS JOIN (SELECT repo_id FROM repos ORDER BY repo_id LIMIT 22) r WHERE m.account_id BETWEEN 85000 AND 85099",
    `DELETE FROM access WHERE account_id >= ${String(AGENT + 1_480)}`,
    ...few.flatMap((id, i) => [
      `UPDATE accounts SET chain = NULL, owner_id = ${String(85_000 + (i % 100))} WHERE account_id = ${String(id)}`,
      `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) SELECT repo_id, ${String(id)}, 'read', '${pathOf(id)}', 1 FROM repos ORDER BY repo_id DESC LIMIT 4 ON CONFLICT DO NOTHING`,
    ]),
  );
  expect(await get("/reach/base/only")()).toMatchObject({
    keep: 100,
    losses: { count: 100, agents: { count: 480 } },
  });
  capped.set("GET /reach/base/only, and which agents", {
    use: only,
    rows: await ownRowsOf(stub(), only.act),
  });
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
const GROWS: ReadonlyMap<string, "small" | "beside"> = new Map();
/** The uses that grow, by design, to a page or a cap: held to their route's rows at each size. */
const PAGED: ReadonlySet<string> = new Set([
  // Its own repositories, to a page (MAX_AGENT_KEYS + 1); whether an agent below it has a key is a seek.
  "GET /reach/agent-keys/:accountId",
  "GET /reach/agent-keys/:accountId/uses",
  "GET /reach/assignable",
  "GET /reach/invitations",
  "GET /reach/invitations, a member",
  "GET /reach/members",
  // Every member, to MAX_BASE_ONLY.
  "GET /reach/base/only",
  "GET /reach/people",
  "GET /reach/people, members",
  "GET /reach/people/by-role",
  "GET /reach/public-members",
  "GET /reach/repos/:repoId/grants",
  "GET /reach/repos/:repoId/returning",
  "GET /reach/repos/:repoId/shut-out",
  "GET /reach/repos/:repoId/teams",
  "GET /reach/team-slugs/:slug/repos",
  "GET /reach/teams",
  "GET /reach/teams/:teamId/members",
  "GET /reach/users",
  "POST /reach/teams/expand",
  // The people of the team whose best role it may now be, to RANKS_AT_ONCE (raiseRanks).
  "PUT /reach/teams/:teamId/grants/:repoId",
  "PUT /reach/team-slugs/:slug/grants/:repoId",
  // The team's repositories, to the same.
  "PUT /reach/teams/:teamId/members/:accountId",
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
  for (const type of STEPS) {
    const at = steps.get(type);
    const { rows: most } = Messages.policies[type];
    if (most === undefined) throw new Error(type + " declares no rows");
    for (const n of SIZES) {
      const rows = at?.get(n);
      lines.push(
        `message ${type}, ${String(n)}: ${String(rows?.read)}/${String(rows?.written)}, held to ${String(most.read)}/${String(most.written)}`,
      );
      expect.soft(rows, `${type} ran at ${String(n)}`).toBeDefined();
      within(`message ${type}, ${String(n)}`, rows, most);
    }
  }
  console.log(lines.join("\n"));
  expect(measured.size).toBeGreaterThan(30);
});
