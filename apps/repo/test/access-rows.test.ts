// What agents' access costs in rows, on a Tenant with many agents and repositories: a permission check by
// an agent at each depth, the routes that give and take, and the queue's pages. Each stays inside what its
// route or message declares (tenant-routes.ts, reach-actor.ts).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import { segment } from "@githost/lib/creator-path";
import { beforeEach, expect, it } from "vitest";
import * as Messages from "../src/tenant/tenant-messages.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const PERSON = 7201;
const ORG = 7204;
const AGENT = 2 ** 40 + 7200;
/** Each below the one before: the deepest chain there is. */
const LINE = Array.from({ length: 7 }, (_, i) => AGENT + i);
/** As many again as fill a page, each made by the first of LINE. */
const MANY = Array.from({ length: 60 }, (_, i) => AGENT + 100 + i);
const REPO = 7600;
const REPOS = 60;

const chainOf = (id: number): readonly number[] =>
  id >= AGENT + 100
    ? [AGENT, PERSON]
    : [...LINE.slice(0, id - AGENT).reverse(), PERSON];
const pathOf = (id: number): string =>
  [ORG, ...[...chainOf(id)].reverse().slice(1), id].map(segment).join("");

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
const used = (act: () => Promise<unknown>): Promise<Rows> =>
  rowsOf(stub(), act);

const KINDS =
  "('reach/withdrawn', 'reach/limited', 'reach/made-copy', 'reach/moved', 'reach/retired')";

/** Run what's queued about agents' rows until none is left: the most rows one message of each type took. */
async function drained(): Promise<Map<string, Rows>> {
  const most = new Map<string, Rows>();
  for (let i = 0; i < 400; i++) {
    let type: string | undefined;
    const rows = await used(() =>
      runInDurableObject(
        stub(),
        async (instance: TenantDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          const next = sql
            .exec<{ type: string; payload: string }>(
              "DELETE FROM actor_queue WHERE messageId = (SELECT messageId FROM actor_queue WHERE type IN " +
                KINDS +
                " ORDER BY messageId LIMIT 1) RETURNING type, payload",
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
    if (type === undefined) return most;
    const had = most.get(type);
    most.set(type, {
      read: Math.max(rows.read, had?.read ?? 0),
      written: Math.max(rows.written, had?.written ?? 0),
    });
  }
  throw new Error("the queue never emptied");
}

/** Held to what's declared. */
function within(name: string, rows: Rows | undefined, most: Rows): void {
  expect.soft(rows?.read, name + ": read").toBeLessThanOrEqual(most.read);
  expect
    .soft(rows?.written, name + ": written")
    .toBeLessThanOrEqual(most.written);
}
const route = (method: string, path: string): Rows =>
  declared(TENANT_ROUTES, method, path);
const message = (type: Messages.Message["type"]): Rows => {
  const { rows } = Messages.policies[type];
  if (rows === undefined) throw new Error(type + " declares no rows");
  return rows;
};

beforeEach(async () => {
  await applyDirectory(env.directory);
  await addAccount(env.directory, { id: PERSON, login: "mona" });
  await ok(await service("auth", "delete"), "DELETE", "/");
  await ok(await service("auth", "construct"), "POST", "/", {
    tenantId: ORG,
    kind: "Organization",
    firstOwner: PERSON,
  });
  const agents = [...LINE, ...MANY];
  const repos = Array.from({ length: REPOS }, (_, i) => REPO + i);
  await put(
    `INSERT OR IGNORE INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (${String(ORG)}, 'octo-org', 'Organization', '', NULL, NULL)`,
    ...agents.map(
      (id) =>
        `INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (${String(id)}, 'octo-org/a${String(id)}', 'Bot', '', ${String(ORG)}, '${JSON.stringify(chainOf(id))}')`,
    ),
  );
  const seal = await service("repo", "replication");
  for (const repoId of repos)
    await ok(seal, "POST", "/replication/deliver", {
      stream: { kind: "repo", id: repoId },
      events: [
        {
          type: "repo/created",
          seq: 1,
          at: 0,
          repoId,
          name: "r" + String(repoId),
          ownerId: ORG,
          visibility: "private",
        },
      ],
    });
  // Every agent has a row on the first repository; the first of LINE on each.
  const given = [
    ...agents.map((id) => [REPO, id] as const),
    ...repos.slice(1).map((repoId) => [repoId, AGENT] as const),
  ];
  await put(
    ...given.map(
      ([repoId, id]) =>
        `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES (${String(repoId)}, ${String(id)}, 'write', '${pathOf(id)}', 1)`,
    ),
    ...agents.map(
      (id) =>
        `INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (${String(id)}, 'write', '${pathOf(id)}', 1)`,
    ),
  );
  // What filling it queued (the agents' counts) is queued once, by the first request.
  await ok(await owner(), "GET", `/reach/agents/${String(AGENT)}/all`);
});

/** One agent's request's check here, by its own row (REPO) or "all of" (any other). */
const asks = async (id: number, repoId: number): Promise<Rows> => {
  const seal = await service("repo", "authorize");
  return used(async () =>
    expect(
      await ok(
        seal,
        "GET",
        `/reach/role?repoId=${String(repoId)}&accountId=${String(id)}&chain=${chainOf(id).join(",")}`,
      ),
    ).toMatchObject({ role: "write" }),
  );
};

it("a permission check, at each depth, with nothing being taken away and while something is", async () => {
  // While something is, each agent above it is looked for among the marks.
  for (const [when, n, most] of [
    // One of them is whether anyone is blocked here at all (BlocksSql.anyBlocked).
    ["", 0, { read: 23, written: 0 }],
    [", 40 marks live", 40, { read: 51, written: 0 }],
  ] as const) {
    await put(
      ...Array.from(
        { length: n },
        (_, i) =>
          `INSERT INTO withdrawals (repo_id, path, at) VALUES (${String(i % 2 === 0 ? 0 : REPO)}, '${segment(ORG) + segment(AGENT + 900 + i)}', 2)`,
      ),
    );
    for (const depth of [1, 2, 4, 7]) {
      const id = LINE[depth - 1] ?? 0;
      const name = `check, depth ${String(depth)}`;
      within(`${name}, own row${when}`, await asks(id, REPO), most);
      within(`${name}, all of${when}`, await asks(id, REPO + 1), most);
    }
  }
});

it("taking a repository away, and the pages that follow", async () => {
  const seal = await owner();
  await ok(seal, "DELETE", `/reach/access/${String(REPO)}/${String(AGENT)}`);
  const most = await drained();
  within(
    "reach/withdrawn, a repository",
    most.get("reach/withdrawn"),
    message("reach/withdrawn"),
  );
});

it("taking all of away, and the pages that follow", async () => {
  const seal = await owner();
  const path = `/reach/agents/${String(AGENT)}/all`;
  const named = "/reach/agents/:accountId/all";
  within(
    "GET all",
    await used(() => ok(seal, "GET", path)),
    route("GET", named),
  );
  within(
    "PUT all, lowered",
    await used(() => ok(seal, "PUT", path, { role: "read" })),
    route("PUT", named),
  );
  within(
    "reach/withdrawn, lowered",
    (await drained()).get("reach/withdrawn"),
    message("reach/withdrawn"),
  );
  within(
    "PUT all, raised",
    await used(() => ok(seal, "PUT", path, { role: "write" })),
    route("PUT", named),
  );
  within(
    "DELETE all",
    await used(() => ok(seal, "DELETE", path)),
    route("DELETE", named),
  );
  within(
    "reach/withdrawn, all of",
    (await drained()).get("reach/withdrawn"),
    message("reach/withdrawn"),
  );
});

it("asking who loses what with all of, where a page of agents has more repositories than are counted", async () => {
  const range = (n: number): string =>
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(n - 1)}) `;
  await put(
    `${range(110)} INSERT INTO repos (repo_id, name, owner_id, visibility) SELECT ${String(REPO + 1000)} + i, 'more' || i, ${String(ORG)}, 'private' FROM n`,
    ...MANY.map(
      (id) =>
        `${range(110)} INSERT INTO access (repo_id, account_id, role, creator_path, given_at) SELECT ${String(REPO + 1000)} + i, ${String(id)}, 'write', '${pathOf(id)}', 1 FROM n`,
    ),
  );
  const seal = await owner();
  let answer: unknown;
  const took = await used(async () => {
    answer = await ok(seal, "GET", `/reach/agents/${String(AGENT)}/all/losing`);
  });
  expect(answer).toMatchObject({ by: { more: 80, keepsMore: true } });
  // A page is full, so there's more after it.
  expect(answer).not.toMatchObject({ next: null });
  within(
    "GET losing",
    took,
    route("GET", "/reach/agents/:accountId/all/losing"),
  );
});

it("limiting an agent's branches, and the pages that follow", async () => {
  const seal = await owner();
  await ok(seal, "PUT", `/reach/access/${String(REPO)}/${String(AGENT)}`, {
    role: "write",
    refs: ["refs/heads/agent/*"],
    paths: null,
  });
  within(
    "reach/limited, rows",
    (await drained()).get("reach/limited"),
    message("reach/limited"),
  );
  await ok(seal, "PUT", `/reach/access/${String(REPO + 1)}/${String(AGENT)}`, {
    role: "write",
    refs: ["refs/heads/agent/*"],
    paths: null,
  });
  within(
    "reach/limited, all of",
    (await drained()).get("reach/limited"),
    message("reach/limited"),
  );
});

it("a page of what an agent's maker has", async () => {
  const made = AGENT + 500;
  const seal = await service("repo", "made-copy");
  const path = segment(ORG) + segment(AGENT) + segment(made);
  let after: number | null = 0;
  for (let page = 1; after !== null && page < 9; page++) {
    const from = after;
    let next: number | null = null;
    within(
      `POST like, page ${String(page)}`,
      await used(async () => {
        const answer = (await ok(
          seal,
          "POST",
          `/reach/agents/${String(made)}/like`,
          { makerId: AGENT, path, repos: null, cap: 5, after: from },
        )) as { next: number | null };
        next = answer.next;
      }),
      route("POST", "/reach/agents/:accountId/like"),
    );
    after = next;
  }
});

it("an agent that moves, or leaves", async () => {
  const moving = await service("repo", "made-copy");
  within(
    `POST path, ${String(REPOS)} repositories`,
    await used(() =>
      ok(moving, "POST", `/reach/agents/${String(AGENT)}/path`, {
        path: segment(ORG) + segment(AGENT + 800) + segment(AGENT),
      }),
    ),
    route("POST", "/reach/agents/:accountId/path"),
  );
  await put(
    `INSERT INTO members (account_id, role) VALUES (${String(AGENT)}, 'member'), (7209, 'member')`,
  );
  const seal = await owner();
  for (const id of [AGENT, 7209])
    await ok(seal, "DELETE", `/reach/members/${String(id)}`);
  within(
    "reach/withdrawn, left",
    (await drained()).get("reach/withdrawn"),
    message("reach/withdrawn"),
  );
});

it("an agent that retires, with more than a page of repositories", async () => {
  const seal = await service("auth", "replication");
  const { rows } =
    TENANT_ROUTES.find((r) => r.path === "/replication/deliver") ?? {};
  if (rows?.each === undefined) throw new Error("a delivery declares no rows");
  const budget = {
    read: rows.read + rows.each.read,
    written: rows.written + rows.each.written,
  };
  // With a session open as it retires: its rows go once that has ended (ingest-ops.ts retiredLeaves).
  const events = [
    { type: "account/retired", seq: 1, at: 5, accountId: AGENT },
    {
      type: "account/standing",
      seq: 2,
      at: 5,
      accountId: AGENT,
      version: 9,
      state: "ended",
      stopped: null,
      given: null,
    },
  ];
  for (const event of events) {
    const took = await used(() =>
      ok(seal, "POST", "/replication/deliver", {
        stream: { kind: "account", id: AGENT },
        events: [event],
      }),
    );
    within(`POST deliver, ${event.type}`, took, budget);
  }
  within(
    "reach/retired",
    (await drained()).get("reach/retired"),
    message("reach/retired"),
  );
  const left = await runInDurableObject(
    stub(),
    (_: TenantDomain, state: DurableObjectState) =>
      state.storage.sql
        .exec(
          "SELECT (SELECT COUNT(*) FROM access WHERE account_id = ?1) AS own, " +
            '(SELECT COUNT(*) FROM agent_all WHERE account_id = ?1) AS "all", ' +
            "(SELECT COUNT(*) FROM access WHERE account_id != ?1) AS others",
          AGENT,
        )
        .one(),
  );
  expect(left).toEqual({
    own: 0,
    all: 0,
    others: LINE.length - 1 + MANY.length,
  });
});
