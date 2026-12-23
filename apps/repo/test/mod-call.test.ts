// A mod's run calling its repository (the `mod` claims): what it reaches, as whom, that it ends with its
// run, that it takes its permissions from its file there now, that no route takes it unless its
// row names it, whom its writes wake, and what its calls are counted by.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import { MODS_ID } from "@githost/directory/read";
import type { ModsPermissions } from "@githost/hooks/types";
import type { State as RateState } from "@githost/lib/ratelimit";
import { describe, expect, it } from "vitest";
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as CallsSql from "../src/pushhooks/pushhooks-calls-sql.ts";
import { STOPPED } from "../src/pushhooks/pushhooks-stop.ts";
import { HOOK_CALL_LIMITS } from "../src/pushhooks/pushhooks-calls-ops.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { OBJECT_ROUTES } from "../src/routes.ts";
import { actOf } from "./fixtures/acts.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const AT = 1_765_000_000_000;
const OWNER = 11;
const RUN = 40;
const LINE =
  "mod greet in octo/demo, on issues.opened by ana · octo answers for it";
const RATE = "/push-hooks/calls/rate";

interface World {
  readonly stub: DurableObjectStub<RepoDomain>;
  readonly repoId: number;
}

const inSql = <T>(w: World, fn: (sql: SqlStorage) => T): Promise<T> =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.transactionSync(() => fn(state.storage.sql)),
  );

/** The mod triage.ts on the default branch, declaring `permissions`; its hooks hear anyone's issues. */
const register = (sql: SqlStorage, permissions: ModsPermissions | null) => {
  PushHooksSql.writeMods(
    sql,
    {
      ref: "refs/heads/main",
      mods: [
        {
          file: "triage.ts",
          bundle: "e".repeat(40),
          permissions,
          hooks: (["issues", "issue_comment"] as const).map((event) => ({
            name: "triage/hear_" + event,
            event,
            ref: null,
            paths: null,
            content: false,
            partial: false,
            work: false,
            catches: false,
            from: "anyone" as const,
          })),
          code: "export default 1;",
        },
      ],
    },
    {
      act: actOf(OWNER, null, { login: "octo" }),
      ref: "refs/heads/main",
      old: "0".repeat(40),
      new: "a".repeat(40),
      pull: null,
    },
    AT,
  );
};

const begin = (sql: SqlStorage, run = RUN, hook = "triage/greet", now = AT): number =>
  CallsSql.begin(
    sql,
    {
      run,
      hook,
      landing: ActsSql.put(sql, actOf(OWNER, null, { login: "octo" })),
      cause: ActsSql.put(sql, actOf(12, null, { login: "ana" })),
      line: LINE,
    },
    now,
  );

let made = 0;

const seal = (
  w: World,
  over: { repoId?: number; run?: number; attempt?: number } = {},
): Promise<string> =>
  testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    aud: ["api", "repo"],
    sub: {
      kind: "mod",
      repoId: over.repoId ?? w.repoId,
      run: over.run ?? RUN,
      attempt: over.attempt ?? 1,
    },
  });

async function ask<T = Record<string, unknown>>(
  w: World,
  bearer: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly body: T }> {
  const r = await w.stub.fetch("https://repo" + path, {
    method,
    headers: { authorization: "Bearer " + bearer },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return {
    status: r.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

const owner = (): Promise<string> =>
  testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });

async function world(
  permissions: ModsPermissions | null = { issues: "write" },
  visibility: "private" | "public" = "private",
): Promise<World> {
  const repoId = 8_400 + made++;
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  const created = await stub.fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + (await owner()) },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "mod-" + String(repoId),
      visibility,
    }),
  });
  expect(created.status).toBe(201);
  const w = { stub, repoId };
  await inSql(w, (sql) => {
    register(sql, permissions);
    begin(sql);
  });
  return w;
}

/** An issue somebody else wrote. */
async function theirs(w: World): Promise<void> {
  const job = await ask(w, await seal(w), "POST", "/issues", {
    title: "Theirs",
    body: "Their words",
  });
  expect(job.status, JSON.stringify(job.body)).toBe(201);
  await inSql(w, (sql) =>
    sql
      .exec("UPDATE issues SET author_id = ?, author_owner_id = NULL", OWNER)
      .toArray(),
  );
}

const charge = (w: World, bearer: string, over: object = {}) =>
  ask<RateState>(w, bearer, "POST", RATE, {
    meter: {
      resource: "core",
      cost: 1,
      write: false,
      conditional: false,
      ...over,
    },
  });

/** Every route of a repository's object that names mods, as `METHOD /path`. */
const OPEN = [
  "GET /",
  "GET /issues",
  "GET /issues/:number(\\d+)",
  "GET /issues/:number(\\d+)/comments",
  "GET /issues/:number(\\d+)/events",
  "GET /issues/:number(\\d+)/timeline",
  "GET /issues/comments",
  "GET /issues/comments/:commentId(\\d+)",
  "GET /labels",
  "GET /labels/:name",
  "GET /milestones",
  "GET /milestones/:number(\\d+)",
  "GET /pulls",
  "GET /pulls/:number(\\d+)",
  "GET /pulls/:number(\\d+)/merge",
  "GET /pulls/:number(\\d+)/reviews",
  "PATCH /issues/:number(\\d+)",
  "PATCH /pulls/:number(\\d+)",
  "POST /issues",
  "POST /issues/:number(\\d+)/assignees",
  "DELETE /issues/:number(\\d+)/assignees",
  "POST /issues/:number(\\d+)/comments",
  "POST /issues/:number(\\d+)/labels",
  "PUT /issues/:number(\\d+)/labels",
  "DELETE /issues/:number(\\d+)/labels/:name",
  "POST /pulls/:number(\\d+)/requested_reviewers",
  "POST /push-hooks/calls/rate",
].sort();

describe("which routes take a mod's run", () => {
  it("is these, in every Worker object's table", () => {
    const open = Object.entries(OBJECT_ROUTES).flatMap(([domain, routes]) =>
      routes
        .filter((r) => r.accepts.some((a) => a.kind === "mod"))
        .map(
          (r) =>
            (domain === "RepoDomain" ? "" : domain + " ") +
            r.method +
            " " +
            r.path,
        ),
    );
    expect(open.sort()).toEqual(OPEN);
  });

  it("is no other: each refuses it 403, on its own seal and on a front's claim for any purpose the route takes", async () => {
    const w = await world({
      contents: "write",
      issues: "write",
      pull_requests: "write",
    });
    const bare = await seal(w);
    const wrong: string[] = [];
    let asked = 0;
    for (const r of OBJECT_ROUTES["RepoDomain"] ?? []) {
      if (OPEN.includes(r.method + " " + r.path)) continue;
      const path = r.path.replace(/:[A-Za-z_]\w*(\(\\d\+\))?/g, "1");
      const bearers = [bare];
      for (const a of r.accepts)
        if (a.kind === "service" && a.iss.includes("api"))
          bearers.push(
            await testSeal({
              iss: "api",
              key: TEST_KEYS.apiPrivate,
              aud: ["repo"],
              sub: { kind: "service", purpose: a.purpose, on: bare },
            }),
          );
      for (const bearer of bearers) {
        asked++;
        const got = await ask<{ message?: string }>(
          w,
          bearer,
          r.method,
          path,
          r.method === "GET" ? undefined : {},
        );
        if (
          got.status !== 403 ||
          got.body.message?.startsWith("a mod can't call this") !== true
        )
          wrong.push(`${r.method} ${r.path}: ${String(got.status)}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(asked).toBeGreaterThan(300);
  });
});

describe("what a mod's run writes", () => {
  it("is the repository's bot's, under the line saying which mod and who answers for it", async () => {
    const w = await world();
    const s = await seal(w);
    const issue = await ask(w, s, "POST", "/issues", { title: "Weekly" });
    expect(issue.status, JSON.stringify(issue.body)).toBe(201);
    expect(issue.body).toMatchObject({
      author: { accountId: MODS_ID, ownerId: null },
      body: `<sub>${LINE}</sub>\n\n`,
    });
    const comment = await ask(w, s, "POST", "/issues/1/comments", {
      body: "<!-- hello",
    });
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
    expect(comment.body).toMatchObject({
      author: { accountId: MODS_ID },
      body: `<sub>${LINE}</sub>\n\n<!-- hello`,
    });
    const blank = await ask(w, s, "POST", "/issues/1/comments", { body: " " });
    expect(blank.status).toBe(422);
    const act = await inSql(w, (sql) =>
      sql
        .exec<{ hook: string; cause: number | null }>(
          "SELECT hook, cause FROM acts WHERE hook IS NOT NULL",
        )
        .toArray(),
    );
    expect(act.map((a) => [a.hook, a.cause !== null])).toEqual([
      ["triage/greet", true],
    ]);
  });

  it("is never kept without that line: a run that ends once its call is let through writes nothing", async () => {
    for (const [path, body] of [
      ["/issues", { title: "Late", body: "@octo/team" }],
      ["/issues/1/comments", { body: "@octo/team" }],
    ] as const) {
      const w = await world();
      const s = await seal(w);
      expect(
        (await ask(w, s, "POST", "/issues", { title: "First" })).status,
      ).toBe(201);
      let ended = 0;
      // Asked for between can() and the write: the run ends right there.
      await runInDurableObject(
        w.stub,
        (instance: RepoDomain, state: DurableObjectState) => {
          const ports = instance.portsOf(reads(env.directory));
          instance.ports = {
            ...ports,
            tenant: {
              ...ports.tenant,
              expandTeams: () => {
                CallsSql.end(state.storage.sql, RUN);
                ended++;
                return Promise.resolve({ members: [], next: null });
              },
            },
          };
        },
      );
      const late = await ask(w, s, "POST", path, {
        ...body,
        mentionedTeams: ["team"],
      });
      expect([path, ended, late.status]).toEqual([path, 1, 401]);
      const kept = await inSql(w, (sql) => [
        sql.exec<{ n: number }>("SELECT count(*) AS n FROM issues").one().n,
        sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM issue_comments")
          .one().n,
      ]);
      expect(kept).toEqual([1, 0]);
    }
  });

  it("closes, reopens and labels an issue, and changes nobody's words", async () => {
    const w = await world();
    await theirs(w);
    const s = await seal(w);
    for (const [method, path, body] of [
      ["PATCH", "/issues/1", { state: "closed", stateReason: "completed" }],
      ["PATCH", "/issues/1", { state: "open" }],
      ["POST", "/issues/1/labels", { labels: ["bug"] }],
      ["DELETE", "/issues/1/labels/bug", undefined],
    ] as const) {
      const r = await ask(w, s, method, path, body);
      expect([method, path, r.status, r.status === 200 ? "" : r.body]).toEqual([
        method,
        path,
        200,
        "",
      ]);
    }
    for (const patch of [
      { title: "Mine" },
      { body: "Mine" },
      { state: "closed", body: "" },
    ]) {
      const r = await ask(w, s, "PATCH", "/issues/1", patch);
      expect(r.status, JSON.stringify(patch)).toBe(403);
    }
    const now = await ask(w, s, "GET", "/issues/1");
    expect(now.body).toMatchObject({ title: "Theirs", state: "open" });
  });

  it("asks no one to look now, and sets off no hook", async () => {
    const w = await world();
    const s = await seal(w);
    const agent = 1_073_741_900;
    await ask(w, s, "POST", "/issues", {
      title: "Look",
      body: "@octo/bot",
      mentions: [agent],
    });
    await ask(w, s, "POST", "/issues/1/comments", {
      body: "@octo/bot look",
      mentions: [agent],
    });
    await ask(w, s, "PATCH", "/issues/1", { state: "closed" });
    const { events, queued } = await inSql(w, (sql) => ({
      events: sql
        .exec<{ type: string; reach: string | null }>(
          "SELECT type, payload -> '$.reach' AS reach FROM repo_events WHERE type LIKE 'issues.%'",
        )
        .toArray(),
      queued: sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM actor_queue WHERE type = 'pushhooks/event'",
        )
        .one().n,
    }));
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(events.filter((e) => e.reach !== '{"*":"send"}')).toEqual([]);
    expect(queued).toBe(0);
  });
});

/** What each write open to a mod is sent, on issue 1 and pull request 2. */
const WRITES: Readonly<
  Record<string, readonly [path: string, body?: unknown]>
> = {
  "PATCH /issues/:number(\\d+)": ["/issues/1", { state: "closed" }],
  "PATCH /pulls/:number(\\d+)": ["/pulls/2", { state: "closed" }],
  "POST /issues": ["/issues", { title: "Tried" }],
  "POST /issues/:number(\\d+)/assignees": [
    "/issues/1/assignees",
    { assignees: [OWNER] },
  ],
  "DELETE /issues/:number(\\d+)/assignees": [
    "/issues/1/assignees",
    { assignees: [OWNER] },
  ],
  "POST /issues/:number(\\d+)/comments": [
    "/issues/1/comments",
    { body: "Tried" },
  ],
  "POST /issues/:number(\\d+)/labels": [
    "/issues/1/labels",
    { labels: ["bug"] },
  ],
  "PUT /issues/:number(\\d+)/labels": ["/issues/1/labels", { labels: ["bug"] }],
  "DELETE /issues/:number(\\d+)/labels/:name": ["/issues/1/labels/kept"],
  "POST /pulls/:number(\\d+)/requested_reviewers": [
    "/pulls/2/requested_reviewers",
    { reviewers: [OWNER] },
  ],
};

describe("what a trial of a mod changes (githost#880)", () => {
  const tables = (w: World) =>
    inSql(w, (sql) =>
      Object.fromEntries(
        sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name <> 'actor_queue'",
          )
          .toArray()
          .map(({ name }) => [
            name,
            JSON.stringify(sql.exec(`SELECT * FROM "${name}"`).toArray()),
          ]),
      ),
    );
  /** A trial's hook, let do what `permissions` say, whatever the mods here say. */
  const trial = async (w: World, permissions: ModsPermissions) =>
    seal(w, {
      run: await inSql(w, (sql) =>
        CallsSql.beginTrial(
          sql,
          {
            hook: "triage/greet",
            landing: ActsSql.put(sql, actOf(OWNER, null, { login: "octo" })),
            cause: null,
            line: LINE,
          },
          permissions,
          Date.now(),
        ),
      ),
    });

  it("is nothing: every write a mod may make is answered that it's allowed, and isn't made", async () => {
    const w = await world({ issues: "write" });
    const own = await seal(w);
    await theirs(w);
    await ask(w, own, "POST", "/issues/1/labels", { labels: ["kept"] });
    const s = await trial(w, { issues: "write", pull_requests: "write" });
    const before = await tables(w);
    const writes = OPEN.filter(
      (r) => !r.startsWith("GET ") && !r.endsWith("/push-hooks/calls/rate"),
    );
    // A write opened to mods has to be here too.
    expect(Object.keys(WRITES).sort()).toEqual(writes);
    const said: unknown[] = [];
    for (const [route, [path, body]] of Object.entries(WRITES)) {
      const [method = ""] = route.split(" ");
      const r = await ask(w, s, method, path, body);
      said.push([route, r.status, r.body["message"]]);
    }
    expect(said).toEqual(Object.keys(WRITES).map((r) => [r, 409, STOPPED]));
    // Its calls aren't counted against the mods' hour either.
    expect((await charge(w, s)).status).toBe(200);
    expect(await tables(w)).toEqual(before);
  });

  it("goes by what the file being tried says, in the words a run hears", async () => {
    const w = await world({ issues: "write" });
    await theirs(w);
    const s = await trial(w, { issues: "read" });
    expect((await ask(w, s, "GET", "/issues/1")).status).toBe(200);
    const r = await ask(w, s, "POST", "/issues", { title: "Tried" });
    expect(r.status).toBe(403);
    expect(r.body["message"]).not.toBe(STOPPED);
    expect((await ask(w, s, "GET", "/pulls/2")).status).toBe(403);
  });
});

describe("what a mod's run may do", () => {
  it("is what its file declares at that moment, and nothing when it declares none or is gone", async () => {
    const w = await world({ issues: "read" });
    const s = await seal(w);
    const open = () => ask(w, s, "POST", "/issues", { title: "x" });
    expect((await ask(w, s, "GET", "/issues")).status).toBe(200);
    expect((await open()).status).toBe(403);
    await inSql(w, (sql) => {
      register(sql, { issues: "write" });
    });
    expect((await open()).status).toBe(201);
    await inSql(w, (sql) => {
      register(sql, null);
    });
    expect((await open()).status).toBe(403);
    await inSql(w, (sql) =>
      sql.exec("DELETE FROM push_hook_mods").toArray(),
    );
    expect((await open()).status).toBe(403);
  });

  it("ends with its run, inside the seal's own minute, and with a try another replaced", async () => {
    const w = await world();
    const first = await seal(w);
    const reads = async (s: string) => [
      (await ask(w, s, "GET", "/issues")).status,
      (await ask(w, s, "POST", "/issues", { title: "x" })).status,
      (await charge(w, s)).status,
    ];
    expect(await reads(first)).toEqual([200, 201, 200]);
    expect(await inSql(w, (sql) => begin(sql))).toBe(2);
    expect(await reads(first)).toEqual([401, 401, 401]);
    const second = await seal(w, { attempt: 2 });
    expect(await reads(second)).toEqual([200, 201, 200]);
    await inSql(w, (sql) => {
      CallsSql.end(sql, RUN);
    });
    expect(await reads(second)).toEqual([401, 401, 401]);
  });

  it("leaves no row for good when its run dies: a day on, the next one drops it", async () => {
    const w = await world();
    const day = 24 * 3600_000;
    const kept = (now: number, run: number) =>
      inSql(w, (sql) => {
        begin(sql, run, "triage/greet", now);
        return CallsSql.select(sql, RUN, 1) !== undefined;
      });
    expect(await kept(AT + day - 1, 41)).toBe(true);
    expect(await kept(AT + day, 42)).toBe(false);
  });

  it("on another repository, is a visitor's: a public one's to read, a private one's not found", async () => {
    const mine = await world();
    const s = await seal(mine);
    // A run of the same number goes there too: only the repository tells them apart.
    const shown = await world({ issues: "write" }, "public");
    const hidden = await world();
    expect((await ask(shown, s, "GET", "/issues")).status).toBe(200);
    expect(
      (await ask(shown, s, "POST", "/issues", { title: "x" })).status,
    ).toBe(403);
    expect((await ask(hidden, s, "GET", "/issues")).status).toBe(404);
    expect(
      (await ask(hidden, s, "POST", "/issues", { title: "x" })).status,
    ).toBe(404);
    expect((await charge(shown, s)).status).toBe(401);
  });
});

describe("what a mod's calls are counted by", () => {
  it("is the hook, so one that anyone sets off uses up only its own", async () => {
    const w = await world();
    const s = await seal(w);
    await inSql(w, (sql) => begin(sql, 41, "other"));
    const other = await seal(w, { run: 41 });
    const { perHour } = HOOK_CALL_LIMITS;
    const spent = await charge(w, s, { cost: perHour });
    expect(spent.body).toMatchObject({ refused: null, core: { remaining: 0 } });
    expect((await charge(w, s)).body.refused).toBe("primary");
    expect((await charge(w, other)).body).toMatchObject({
      refused: null,
      core: { used: 1 },
    });
  });

  it("marks a run at its first call that isn't a read, and not at a refused one", async () => {
    const w = await world();
    const s = await seal(w);
    const wrote = () => inSql(w, (sql) => CallsSql.select(sql, RUN, 1)?.wrote);
    await charge(w, s);
    expect(await wrote()).toBe(false);
    await charge(w, s, { write: true, cost: HOOK_CALL_LIMITS.perHour });
    expect(await wrote()).toBe(false);
    await charge(w, s, { write: true });
    expect(await wrote()).toBe(true);
  });
});
