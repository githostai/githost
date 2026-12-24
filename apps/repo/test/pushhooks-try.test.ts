// Trying a mod (pushhooks-try.ts; githost#880), asked of a real repository object over HTTP: what each hook would
// have done about an event that happened, one made up, or its schedule; who may ask; and that nothing is left
// behind. The runtime is the sandbox's own (sandboxRuntime) and the door is the hooks Worker's (openDoor), calling
// the same object. Only the isolate around them stands in, since a test can't load one: a file's code is a
// name here, and its module is the test's. tests/system/hooks.test.ts tries real files.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import type { HooksService } from "@githost/hooks/client";
import {
  ROUTES,
  type CallRequest,
  type EventRequest,
  type PreReceiveRequest,
  type RegisterRequest,
} from "@githost/hooks/contract";
import { openDoor } from "@githost/hooks/door";
import { sandboxRuntime, type ProgramModule } from "@githost/hooks/sandbox";
import { EVENTS } from "@githost/hooks/types";
import type { Principal } from "@githost/lib/claims";
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import { STOPPED } from "../src/pushhooks/pushhooks-stop.ts";
import {
  TRIED_PER_DAY,
  type PastTrial,
  type Trial,
  type TriedHook,
} from "../src/pushhooks/pushhooks.ts";
import type { Role } from "../src/repo/actions.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { addAccount, addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const OCTO = 11;
const CY = 33;
const BO = 22;
const PEOPLE = new Map([
  ["octo", OCTO],
  ["cy", CY],
  ["bo", BO],
]);
/** Cy writes here; Bo only reads. */
const ROLES = new Map<number, Role>([
  [OCTO, "admin"],
  [CY, "write"],
  [BO, "read"],
]);
const ORIGIN = "https://githost.test";
const V3 = `${ORIGIN}/api/v3/repos/octo/web`;

interface World {
  readonly stub: DurableObjectStub<RepoDomain>;
  /** Try `mod` as `who`, answering what came back whole. */
  readonly ask: (
    who: number,
    mod: ProgramModule,
    body: Readonly<Record<string, unknown>>,
    /** The permissions of a fine-grained token; none: signed in. */
    scopes?: Scopes,
  ) => Promise<{ readonly status: number; readonly text: string }>;
  /** Try `mod` as Octo: the trial, which left nothing behind. */
  readonly tried: (
    mod: ProgramModule,
    on: Readonly<Record<string, unknown>>,
    more?: Readonly<Record<string, unknown>>,
  ) => Promise<Trial>;
  readonly send: (
    who: number,
    method: string,
    path: string,
    body?: unknown,
  ) => Promise<unknown>;
  readonly tables: () => Promise<Readonly<Record<string, string>>>;
  /** Every request a hook made of githost's API. */
  readonly asked: string[];
}

/** Every table's rows, but the ones a trial keeps: who tried, and the file's digest. */
const dump = (sql: SqlStorage): Record<string, string> =>
  Object.fromEntries(
    sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT IN ('acts', 'push_hook_tried')",
      )
      .toArray()
      .map(({ name }) => [
        name,
        JSON.stringify(sql.exec(`SELECT * FROM "${name}"`).toArray()),
      ]),
  );

type Scopes = Readonly<Record<string, "read" | "write">>;

const sealOf = (id: number, scopes: Scopes | undefined): Promise<string> => {
  const sub: Principal = {
    kind: "user",
    id,
    login: [...PEOPLE].find(([, a]) => a === id)?.[0] ?? "nobody",
    owner: null,
    chain: [],
    token:
      scopes === undefined
        ? null
        : {
            id: "t1",
            scopes,
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
    grantVersion: null,
    credential:
      scopes === undefined
        ? { kind: "signed-in" }
        : { kind: "token", id: "t1", expiresAt: null },
    session: null,
  };
  return testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
};

let made = 9_800;

async function world(): Promise<World> {
  const repoId = made++;
  const name = `web-${String(repoId)}`;
  for (const [login, id] of PEOPLE)
    await addAccount(env.directory, { id, login });
  await addRepo(env.directory, { ownerId: OCTO, owner: "octo", repoId, name });
  // Each request's own stub: one made while another request was answered can't be called from this one.
  const object = () =>
    env.RepoDomain.getByName(
      "r" + String(repoId),
    ) as DurableObjectStub<RepoDomain>;
  const stub = object();
  const modules = new Map<string, ProgramModule>();
  const asked: string[] = [];
  const runtime = sandboxRuntime(EVENTS);
  /** githost's API as a hook reaches it: the object's own routes, whose errors say what a front's do. */
  const api = {
    async fetch(req: Request): Promise<Response> {
      const path = req.url.slice(V3.length);
      asked.push(`${req.method} ${path}`);
      return object().fetch("https://repo" + path, {
        method: req.method,
        headers: { authorization: req.headers.get("authorization") ?? "" },
        ...(req.body === null ? {} : { body: await req.text() }),
      });
    },
  };
  const hooks: HooksService = {
    async fetch(url, init) {
      const path = new URL(url).pathname;
      const req = JSON.parse(init.body) as EventRequest &
        Partial<CallRequest & RegisterRequest>;
      // Files are registered several at a time, and an event is one's.
      const mod = modules.get(req.mods?.[0]?.code ?? req.code) ?? {};
      if (path === ROUTES.register)
        return Response.json([
          { ran: true, result: await runtime.register(mod), ms: 1 },
        ]);
      if (path === ROUTES.preReceive)
        return Response.json([
          {
            ran: true,
            result: await runtime.preReceive(
              mod,
              (JSON.parse(init.body) as PreReceiveRequest).mods[0]?.input ?? {
                pusher: { name: "", kind: "user" },
                refs: [],
              },
            ),
            ms: 1,
          },
        ]);
      if (path === ROUTES.event)
        return Response.json({
          ran: true,
          result: await runtime.event(mod, req.input),
          ms: 1,
        });
      const door = openDoor({
        api,
        outside: {
          fetch: () => Promise.reject(new Error("a trial went outside")),
        },
        origin: ORIGIN,
        seal: req.seal ?? "",
        to: req.to ?? [],
        secrets: req.secrets ?? [],
        trial: req.trial,
      });
      const result = await runtime.event(mod, req.input, door);
      return Response.json({ ran: true, result, ms: 1, calls: door.calls() });
    },
  };
  await runInDurableObject(stub, (instance: RepoDomain) => {
    const ports = instance.portsOf(reads(env.directory));
    instance.ports = {
      ...ports,
      hooks,
      tenant: {
        ...ports.tenant,
        role: async (_t, q) => ({
          role: ROLES.get(q.accountId) ?? null,
          inside: ROLES.has(q.accountId),
          epoch: 1,
          refs: [],
          paths: [],
          countsAs: null,
          named: false,
          blocked: false,
          cappedBy: null,
          version: 0,
          ended: false,
          stopped: null,
          teams: [],
          shutOut: false,
          org: false,
        }),
        roles: async (_t, b) => ({
          roles: b.repos.flatMap((id) =>
            b.accounts.flatMap((accountId) => {
              const role = ROLES.get(accountId);
              return role === undefined
                ? []
                : [{ repoId: id, accountId, role }];
            }),
          ),
        }),
        expandTeams: () => Promise.resolve({ members: [], next: null }),
        deliver: async (_t, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
        audit: () => Promise.resolve(),
      },
      inbox: {
        deliver: async (_a, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
      },
    };
  });
  const built = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "construct", anonymous: true },
        })),
    },
    body: JSON.stringify({
      repoId,
      ownerId: OCTO,
      tenantId: OCTO,
      name,
      visibility: "private",
    }),
  });
  expect(built.status).toBe(201);
  const request = async (
    who: number,
    scopes: Scopes | undefined,
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const res = await stub.fetch("https://repo" + path, {
      method,
      headers: { authorization: "Bearer " + (await sealOf(who, scopes)) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, text: await res.text() };
  };
  const tables = () =>
    runInDurableObject(
      stub,
      async (_i: RepoDomain, state: DurableObjectState) => {
        // What's queued here is no trial's: it waits, so what changes from now on is the trial's own.
        await state.storage.deleteAlarm();
        return dump(state.storage.sql);
      },
    );
  const ask: World["ask"] = (who, mod, body, scopes) => {
    const code = `// ${String(modules.size)}`;
    modules.set(code, mod);
    return request(who, scopes, "POST", "/push-hooks/try", {
      code,
      ...body,
    });
  };
  return {
    stub,
    asked,
    ask,
    tables,
    async tried(mod, on, more = {}) {
      const before = await tables();
      const got = await ask(OCTO, mod, { on, ...more });
      expect(got.status, got.text).toBe(200);
      expect(await tables()).toEqual(before);
      return JSON.parse(got.text) as Trial;
    },
    async send(who, method, path, body) {
      const got = await request(who, undefined, method, path, body);
      expect(got.status, `${method} ${path}: ${got.text}`).toBeLessThan(300);
      return got.text === "" ? undefined : (JSON.parse(got.text) as unknown);
    },
  };
}

interface Seen {
  readonly event: string;
  readonly issue: {
    readonly number: number;
    readonly labels: readonly { readonly name: string }[];
  };
  readonly label?: { readonly name: string };
  readonly sender: { readonly login: string };
  readonly comment?: { readonly body: string };
  /** A push's, for a hook that judges it. */
  readonly ref: string;
  readonly pusher: { readonly name: string };
  readonly changes: readonly {
    readonly path: string;
    readonly size?: number;
    readonly new?: string;
  }[];
}
interface Handle {
  log(...parts: unknown[]): void;
  comment(on: object, body: string): void;
  notify(to: string | readonly string[], text: string, more?: object): void;
  start(what: object): void;
  fetch(url: string, init?: object): Promise<Response>;
}
type Hook = (
  $: Handle,
  e: Seen,
  next: (e: Seen) => Promise<unknown>,
) => unknown;

/** A module that registers one hook called `name`, or several. */
const one = (
  event: string,
  name: string,
  hook: Hook,
  matcher: Readonly<Record<string, unknown>> = {},
  permissions?: unknown,
): ProgramModule => several([[event, name, hook, matcher]], permissions);

const several = (
  hooks: readonly (readonly [string, string, Hook, object?])[],
  permissions?: unknown,
): ProgramModule => ({
  ...(permissions === undefined ? {} : { permissions }),
  register(on: (event: string, matcher: object, hook: Hook) => void) {
    for (const [event, name, hook, matcher] of hooks)
      on(event, { name, ...matcher }, hook);
  },
});

const sayHello: Hook = ($, e) => {
  $.log("saw", e.event, e.issue.number, "by", e.sender.login);
  $.comment({ issue: e.issue.number }, "Hello.");
};

const only = (t: Trial): TriedHook => {
  expect(t.hooks).toHaveLength(1);
  const [h] = t.hooks;
  if (h === undefined) throw new Error("no hook");
  return h;
};

describe("a trial of an event", () => {
  it("runs on the newest that happened, says what the hook would have done, and does none of it", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "First" });
    await w.send(CY, "POST", "/issues", { title: "Second" });
    const t = await w.tried(one("issues.opened", "greet", sayHello), {
      event: "issues.opened",
    });
    expect(t.on).toMatchObject({
      event: "issues.opened",
      from: "past",
      number: 2,
      title: "Second",
      writes: true,
    });
    const h = only(t);
    expect(h).toMatchObject({ ran: true, outcome: "pass", why: null });
    expect(h.logs[0]).toMatch(/^saw issues\.opened 2 by /);
    expect(h.comments).toHaveLength(1);
    expect(h.comments[0]).toMatchObject({ on: { issue: 2 }, refused: null });
    expect(h.comments[0]?.body).toMatch(
      /^<sub>mod new\/greet in \S+, on issues\.opened by \S+ · octo answers for it<\/sub>\n\nHello\.$/,
    );
    // An earlier one, by the issue it's about; and the same again, by the id a trial gave.
    const first = await w.tried(one("issues.opened", "greet", sayHello), {
      event: "issues.opened",
      number: 1,
    });
    expect(first.on).toMatchObject({ number: 1, from: "past" });
    const again = await w.tried(one("issues.opened", "greet", sayHello), {
      id: first.on.id,
    });
    expect(again.on).toEqual(first.on);
  });

  it("makes up one that hasn't happened, on an issue that's here, and asks for what only it would say", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "It stops" });
    const steps = one("issues.labeled", "needsSteps", ($, e) => {
      if (
        e.label?.name === "bug" &&
        e.issue.labels.some((l) => l.name === "bug")
      )
        $.comment({ issue: e.issue.number }, "Which steps?");
    });
    const bare = await w.ask(OCTO, steps, {
      on: { event: "issues.labeled", number: 1 },
    });
    expect([bare.status, bare.text]).toEqual([
      422,
      expect.stringContaining("a made-up one has to say which: on.payload"),
    ]);
    const t = await w.tried(steps, {
      event: "issues.labeled",
      number: 1,
      payload: { label: { name: "bug" } },
    });
    expect(t.on).toMatchObject({ from: "made-up", id: null, number: 1 });
    expect(only(t).comments.map((c) => [c.on, c.refused])).toEqual([
      [{ issue: 1 }, null],
    ]);
    const none = await w.ask(OCTO, steps, {
      on: { event: "issues.labeled", number: 9 },
    });
    expect(none.status).toBe(422);
  });

  it("is somebody else's act when it says so, heard only by the hooks that hear them", async () => {
    const w = await world();
    await w.send(OCTO, "POST", "/issues", { title: "Hello" });
    const both = several([
      ["issue_comment.created", "writers", sayHello],
      ["issue_comment.created", "anyone", sayHello, { from: "anyone" }],
    ]);
    const on = { event: "issue_comment.created", number: 1, by: "bo" };
    const t = await w.tried(both, on);
    expect(t.on.writes).toBe(false);
    expect(t.hooks.map((h) => [h.hook, h.ran])).toEqual([
      ["writers", false],
      ["anyone", true],
    ]);
    expect(t.hooks[0]?.why).toMatch(/can't write here.*from: "anyone"/);
    const cys = await w.tried(both, { ...on, by: "cy" });
    expect(cys.hooks.map((h) => h.ran)).toEqual([true, true]);
    const nobody = await w.ask(OCTO, both, { on: { ...on, by: "nope" } });
    expect([nobody.status, nobody.text]).toEqual([
      422,
      expect.stringContaining("nobody here is called nope"),
    ]);
  });

  it("says what's wrong with a push it can't make up", async () => {
    const w = await world();
    const judge = one("pre-receive", "judge", () => undefined, {}, {});
    for (const [on, says] of [
      [{ event: "pre-receive" }, "Name a branch to try pushing"],
      [{ head: "nope" }, "there's no branch nope here"],
      [{ head: "a..b" }, "on.head: the branch to push"],
      [{ head: "nope", id: 1 }, "a branch as it would be pushed"],
      [{ head: "nope", event: "issues.opened" }, "a branch as it would be"],
    ] as const) {
      const got = await w.ask(OCTO, judge, { on });
      expect([got.status, got.text]).toEqual([
        422,
        expect.stringContaining(says),
      ]);
    }
    // What a push is about is code, and the pull requests it's in.
    const token = { contents: "write" } as const;
    const unread = await w.ask(OCTO, judge, { on: { head: "nope" } }, token);
    expect([unread.status, unread.text]).toEqual([
      403,
      expect.stringContaining("trying a mod on this event takes"),
    ]);
  });

  it("judges files somebody makes up, as a push of theirs that adds them", async () => {
    const w = await world();
    const sizes: number[] = [];
    const mod = several([
      [
        "pre-receive",
        "noDrops",
        ($, e, next) => {
          const c = e.changes.find((x) => x.new?.includes("DROP") === true);
          return c === undefined
            ? next(e)
            : { refuse: `${c.path} by ${e.pusher.name} to ${e.ref}` };
        },
        { content: true, paths: ["db/**"], partial: true },
      ],
      [
        "pre-receive",
        "small",
        ($, e, next) => {
          sizes.push(...e.changes.map((c) => c.size ?? -1));
          return next(e);
        },
      ],
      ["pre-receive", "docs", () => ({ refuse: "no" }), { paths: ["docs/**"] }],
      [
        "pre-receive",
        "tags",
        () => ({ refuse: "no" }),
        { ref: "refs/heads/v*" },
      ],
      ["push", "after", () => undefined],
    ]);
    const t = await w.tried(mod, {
      files: [
        { path: "db/1.sql", text: "DROP TABLE a" },
        { path: "video.mov", size: 50_000_000 },
        { path: "a.txt", size: 3 },
      ],
    });
    expect(t.on).toMatchObject({ event: "push", from: "made-up", by: "octo" });
    expect(t.hooks.map((h) => [h.hook, h.outcome, h.message ?? h.why])).toEqual(
      [
        ["noDrops", "refuse", "db/1.sql by octo to refs/heads/main"],
        // It answers with what the one under it said.
        ["small", "refuse", "db/1.sql by octo to refs/heads/main"],
        ["docs", null, expect.stringContaining("it covers docs/**")],
        ["tags", null, expect.stringContaining("it covers refs/heads/v*")],
        ["after", null, expect.stringContaining("it hears push")],
      ],
    );
    expect(sizes).toEqual([12, 50_000_000, 3]);
    const elsewhere = await w.tried(mod, {
      files: [{ path: "a.md", text: "DROP" }],
      ref: "v2",
    });
    expect(elsewhere.hooks.map((h) => h.outcome)).toEqual([
      null,
      "not-reached",
      null,
      "refuse",
      null,
    ]);
  });

  it("says what's wrong with files it can't make a push of", async () => {
    const w = await world();
    const judge = one("pre-receive", "judge", () => undefined, {
      content: true,
    });
    const text = "x";
    for (const [on, says] of [
      [{ files: [] }, "a list of 1 to 20 files"],
      [{ files: [{ path: "../a", text }] }, "each has a path"],
      [{ files: [{ path: "a" }] }, "a has its text, or"],
      [
        { files: [{ path: "a", size: 12 }] },
        "reads what's in a, so give its text",
      ],
      [{ files: [{ path: "a", text, size: 99_999 }] }, "a has its text, or"],
      [{ files: ["a", "a"].map((path) => ({ path, text })) }, "each path once"],
      [
        { files: [{ path: "a", text: "x".repeat(262_145) }] },
        "256 KiB of text",
      ],
      [{ files: [{ path: "a", text }], number: 1 }, "and nothing else"],
      [{ files: [{ path: "a", text }], ref: "a..b" }, "on.ref"],
    ] as const) {
      const got = await w.ask(OCTO, judge, { on });
      expect([got.status, got.text]).toEqual([
        422,
        expect.stringContaining(says),
      ]);
    }
  });

  it("says what githost would refuse, and who wouldn't hear", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "One" });
    const h = only(
      await w.tried(
        one("issues.opened", "loud", ($) => {
          $.comment({ issue: 99 }, "To no issue.");
          $.notify(["bo", "nope"], "Look at this");
        }),
        { event: "issues.opened" },
      ),
    );
    expect(h.comments[0]?.refused).toMatch(/99/);
    expect(h.notices).toMatchObject([
      { to: ["bo", "nope"], text: "Look at this", unheard: ["nope"] },
    ]);
  });

  it("shows a hook's own mistake as its run would, and says why a hook that isn't its event's didn't run", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "One" });
    const t = await w.tried(
      several([
        [
          "issues.opened",
          "broken",
          () => {
            throw new TypeError("e.isue is undefined");
          },
        ],
        ["issues.closed", "other", sayHello],
        ["pre-receive", "judge", sayHello],
      ]),
      { event: "issues.opened" },
    );
    expect(t.hooks.map((h) => [h.hook, h.outcome])).toEqual([
      ["broken", "threw"],
      ["other", null],
      ["judge", null],
    ]);
    expect(t.hooks[0]?.message).toContain("e.isue is undefined");
    expect(t.hooks[1]?.why).toBe(
      "it hears issues.closed, and this is issues.opened",
    );
    expect(t.hooks[2]?.why).toMatch(
      /it judges pushes, and this is issues.opened/,
    );
  });
});

describe("a trial on the past", () => {
  /** Every page of `mod` on the last month, and that each left nothing behind. */
  const month = async (w: World, mod: ProgramModule): Promise<PastTrial[]> => {
    const pages: PastTrial[] = [];
    const before = await w.tables();
    let next: number | undefined;
    do {
      const got = await w.ask(OCTO, mod, {
        on: { past: next === undefined ? {} : { before: next } },
      });
      expect(got.status, got.text).toBe(200);
      const page = JSON.parse(got.text) as PastTrial;
      pages.push(page);
      next = page.next ?? undefined;
    } while (next !== undefined && pages.length < 20);
    expect(await w.tables()).toEqual(before);
    return pages;
  };

  it("counts a push whose commits are gone, and goes on past it", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "Before" });
    const ref = "refs/heads/main";
    const GONE = "1".repeat(40);
    await runInDurableObject(
      w.stub,
      (instance: RepoDomain, state: DurableObjectState) => {
        const ports = instance.ports ?? instance.portsOf(reads(env.directory));
        instance.ports = {
          ...ports,
          engine: {
            ...ports.engine,
            // What the engine answers where one of a push's two commits isn't stored any longer.
            code: <T>(_: unknown, action: string): Promise<Engine.Answer<T>> =>
              Promise.resolve(
                action === "push-hooks"
                  ? ({
                      ok: true,
                      value: {
                        refs: [{ ref, changes: [], cut: [0, 1], gone: true }],
                      },
                    } as Engine.Answer<T>)
                  : { ok: false, status: 404, message: "missing object" },
              ),
          },
        };
        EventsSql.append(
          state.storage.sql,
          {
            type: "refs.pushed",
            actor: { accountId: CY, ownerId: null },
            subject: { kind: "ref", id: ref },
            payload: { ref, old: GONE, new: "2".repeat(40), forced: true },
          },
          Date.now(),
          undefined,
        );
      },
    );
    await w.send(CY, "POST", "/issues", { title: "After" });
    for (const event of ["pre-receive", "push"]) {
      const mod = several([
        ["issues.opened", "greet", sayHello],
        [event, "code", () => undefined, { paths: ["src/**"] }],
      ]);
      const pages = await month(w, mod);
      expect(
        pages.flatMap((p) => p.events.map((e) => e.on.title)),
        event,
      ).toEqual(["After", "Before"]);
      expect(pages.map((p) => p.gone)).toEqual([1]);
      const alone = await w.ask(OCTO, mod, { on: { event: "push" } });
      expect([alone.status, alone.text]).toEqual([
        422,
        expect.stringContaining("commits aren't kept here any longer"),
      ]);
    }
  });

  it("goes a few events at a time, newest first, over each that a hook would have heard, once", async () => {
    const w = await world();
    for (let n = 1; n <= 9; n++)
      await w.send(n === 5 ? BO : CY, "POST", "/issues", {
        title: `Issue ${String(n)}`,
      });
    await w.send(CY, "PATCH", "/issues/3", { state: "closed" });
    const pages = await month(
      w,
      several(
        [
          ["issues.opened", "greet", sayHello],
          [
            "issues.closed",
            "bye",
            ($, e) => {
              $.comment({ issue: e.issue.number }, "Bye.");
            },
          ],
          ["schedule", "daily", sayHello, { every: "day" }],
          ["issues.opened", "calls", sayHello, CALLS],
        ],
        MAY,
      ),
    );
    // Bo can't write here, so greet doesn't hear issue 5: it takes no event's place in a page.
    expect(
      pages.map((p) =>
        p.events.map((e) => [e.on.number, ...e.hooks.map((h) => h.hook)]),
      ),
    ).toEqual([
      [
        [3, "bye"],
        [9, "greet"],
        [8, "greet"],
        [7, "greet"],
      ],
      [
        [6, "greet"],
        [4, "greet"],
        [3, "greet"],
        [2, "greet"],
      ],
      [[1, "greet"]],
    ]);
    expect(pages[0]?.events[1]?.hooks[0]?.comments[0]).toMatchObject({
      on: { issue: 9 },
      refused: null,
    });
    expect(pages[0]?.hooks.map((h) => h.why)).toEqual([
      null,
      null,
      expect.stringContaining('{"schedule": true}'),
      expect.stringContaining("it calls out"),
    ]);
  });

  it("goes back no further than it's asked, and says so when it comes back empty", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "Old" });
    await w.send(CY, "POST", "/issues", { title: "New" });
    await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE repo_events SET at = at - ? WHERE subject_id = '1'",
          40 * 86_400_000,
        );
      },
    );
    const pages = await month(w, one("issues.opened", "greet", sayHello));
    expect(pages.map((p) => p.events.map((e) => e.on.number))).toEqual([[2]]);
    const none = await month(w, one("issues.closed", "greet", sayHello));
    expect(none).toMatchObject([{ events: [], next: null, gone: 0 }]);
    const far = await w.ask(OCTO, one("issues.opened", "greet", sayHello), {
      on: { past: { days: 91 } },
    });
    expect(far.status).toBe(422);
  });

  it("leaves out what has been deleted since, and counts it", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "One" });
    const said: string[] = [];
    for (const body of ["Kept", "Deleted"]) {
      const c = await w.send(CY, "POST", "/issues/1/comments", { body });
      said.push(String(Reflect.get(Object(c), "commentId")));
    }
    await w.send(OCTO, "DELETE", `/issues/comments/${said[1] ?? ""}`);
    const hear = one("issue_comment", "hear", ($, e) => {
      $.log(e.event, e.comment?.body);
    });
    const pages = await month(w, hear);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.events.map((e) => e.hooks[0]?.logs)).toEqual([
      ["issue_comment.created Kept"],
    ]);
    // The one it was written in, and the one it was deleted in.
    expect(pages[0]?.gone).toBe(2);
    // Nor one at a time: neither by name nor by the event's own id are its words read out.
    const newest = await w.tried(hear, { event: "issue_comment.created" });
    expect(only(newest).logs).toEqual(["issue_comment.created Kept"]);
    const ids = await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ seq: number }>(
            "SELECT seq FROM repo_events WHERE subject_id = ? AND type LIKE '%comment%'",
            said[1] ?? "",
          )
          .toArray()
          .map((r) => r.seq),
    );
    expect(ids.length).toBeGreaterThan(1);
    for (const id of ids) {
      const got = await w.ask(OCTO, hear, { on: { id } });
      expect([got.status, got.text.includes("Deleted")]).toEqual([422, false]);
    }
  });

  it("reads out nothing of a comment whose text was taken out of its history too, as a secret's would be", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "One" });
    const c = await w.send(CY, "POST", "/issues/1/comments", {
      body: "the-secret",
    });
    const id = String(Reflect.get(Object(c), "commentId"));
    await w.send(OCTO, "DELETE", `/issues/comments/${id}`);
    const thing = `comment/${id}`;
    const { items } = (await w.send(
      OCTO,
      "GET",
      `/issues/versions?thing=${encodeURIComponent(thing)}`,
    )) as { readonly items: readonly { readonly version: number }[] };
    expect(items.length).toBeGreaterThan(0);
    for (const { version } of items)
      await w.send(OCTO, "POST", "/issues/versions/delete", {
        thingId: thing,
        version,
      });
    const hear = one("issue_comment", "hear", ($, e) => {
      $.log(e.comment?.body);
    });
    expect(JSON.stringify(await month(w, hear))).not.toContain("the-secret");
    const got = await w.ask(OCTO, hear, {
      on: { event: "issue_comment.created" },
    });
    expect(got.text).not.toContain("the-secret");
  });

  it("goes on past an issue deleted since, to the newest that's here", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "Here" });
    await w.send(CY, "POST", "/issues", { title: "Gone" });
    await w.send(OCTO, "DELETE", "/issues/2");
    const greet = one("issues.opened", "greet", sayHello);
    const t = await w.tried(greet, { event: "issues.opened" });
    expect(t.on.title).toBe("Here");
    expect(
      (await month(w, greet)).map((p) => [p.events.length, p.gone]),
    ).toEqual([[1, 1]]);
  });

  it("takes reading what each hook hears, whether or not any of it happened", async () => {
    const w = await world();
    const mod = one("status", "say", () => undefined, {}, { contents: "read" });
    const on = { past: { days: 30 } };
    expect((await w.ask(CY, mod, { on }, { contents: "write" })).status).toBe(
      403,
    );
    expect(
      (await w.ask(CY, mod, { on }, { contents: "write", checks: "read" }))
        .status,
    ).toBe(200);
  });
});

describe("a trial of a schedule", () => {
  it("runs it now, and only the hooks that have one", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "One" });
    const t = await w.tried(
      several([
        [
          "schedule",
          "monday",
          ($) => {
            $.comment({ issue: 1 }, "It's Monday.");
          },
          { every: "week", at: "07:00" },
        ],
        ["issues.opened", "greet", sayHello],
      ]),
      { schedule: true },
    );
    expect(t.on).toMatchObject({
      event: "schedule",
      from: "schedule",
      by: null,
    });
    expect(t.hooks.map((h) => [h.hook, h.ran, h.why])).toEqual([
      ["monday", true, null],
      ["greet", false, "it hears issues.opened, not a schedule"],
    ]);
    expect(t.hooks[0]?.comments[0]?.refused).toBeNull();
  });
});

const MAY = { issues: "write" } as const;
const CALLS = { fetch: ["githost"] };

describe("a trial of a hook that calls out", () => {
  it("reads for real, and stops at its first write, which githost says it may make and doesn't", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "One" });
    const h = only(
      await w.tried(
        one(
          "issues.opened",
          "labels",
          async ($, e) => {
            const got = await $.fetch(`${V3}/issues/${String(e.issue.number)}`);
            const issue: unknown = await got.json();
            $.log(got.status, Reflect.get(Object(issue), "title"));
            $.comment({ issue: e.issue.number }, "Labeling.");
            await $.fetch(`${V3}/issues/1/labels`, {
              method: "POST",
              body: JSON.stringify({ labels: ["bug"] }),
            });
            $.log("never said");
          },
          CALLS,
          MAY,
        ),
        { event: "issues.opened" },
      ),
    );
    expect(h.outcome).toBe("stopped");
    expect(h.logs).toEqual(["200 One"]);
    expect(h.comments).toHaveLength(1);
    expect(h.calls).toMatchObject([
      { method: "GET", status: 200, stopped: false },
      {
        method: "POST",
        status: 409,
        message: STOPPED,
        stopped: true,
        body: '{"labels":["bug"]}',
      },
    ]);
    expect(w.asked).toEqual(["GET /issues/1", "POST /issues/1/labels"]);
  });

  it("says what its permissions don't let it do, in the words a run would hear", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "One" });
    const write: Hook = ($) =>
      $.fetch(`${V3}/issues`, {
        method: "POST",
        body: JSON.stringify({ title: "Mine" }),
      });
    const h = only(
      await w.tried(
        one("issues.opened", "reader", write, CALLS, { issues: "read" }),
        { event: "issues.opened" },
      ),
    );
    expect(h.calls).toMatchObject([{ status: 403, stopped: true }]);
    expect(h.calls[0]?.message).toMatch(/issues/);
  });

  it("sends nothing to an outside address, and runs one such hook at a time", async () => {
    const w = await world();
    await w.send(CY, "POST", "/issues", { title: "One" });
    const out: Hook = ($) =>
      $.fetch("https://chat.example.com/hook", { method: "POST", body: "{}" });
    const mod = several([
      ["issues.opened", "first", out, { fetch: ["https"] }],
      ["issues.opened", "second", out, { fetch: ["https"] }],
    ]);
    const t = await w.tried(mod, { event: "issues.opened" });
    expect(t.hooks.map((h) => [h.outcome, h.ran])).toEqual([
      ["stopped", true],
      [null, false],
    ]);
    expect(t.hooks[0]?.calls[0]).toMatchObject({ to: "outside", status: null });
    expect(t.hooks[1]?.why).toContain('"hook": "second"');
    const second = await w.tried(
      mod,
      { event: "issues.opened" },
      { hook: "second" },
    );
    expect(second.hooks.map((h) => h.ran)).toEqual([false, true]);
  });
});

describe("who may try a mod", () => {
  it("is someone who can write here, on a credential with what the file asks for and what the event is about", async () => {
    const w = await world();
    await w.send(OCTO, "POST", "/issues", { title: "One" });
    const on = { event: "issues.opened" };
    const mod = one(
      "issues.opened",
      "greet",
      sayHello,
      {},
      {
        issues: "write",
      },
    );
    expect((await w.ask(BO, mod, { on })).status).toBe(403);
    expect((await w.ask(CY, mod, { on })).status).toBe(200);
    const token = (scopes: Scopes) => w.ask(CY, mod, { on }, scopes);
    const short = await token({ contents: "write", issues: "read" });
    expect([short.status, short.text]).toEqual([
      403,
      expect.stringContaining("new.ts's permissions let its hooks"),
    ]);
    expect((await token({ contents: "write", issues: "write" })).status).toBe(
      200,
    );
  });

  it("is held to what reading a commit's status takes", async () => {
    const w = await world();
    const mod = one(
      "status",
      "say",
      ($, e) => {
        $.log(e.event);
      },
      {},
      { contents: "read" },
    );
    const on = { event: "status", payload: { state: "failure" } };
    const short = await w.ask(CY, mod, { on }, { contents: "write" });
    expect([short.status, short.text]).toEqual([
      403,
      expect.stringContaining("trying a mod on this event takes"),
    ]);
    const enough = await w.ask(
      CY,
      mod,
      { on },
      { contents: "write", checks: "read" },
    );
    expect(enough.status, enough.text).toBe(200);
  });

  it("tries a file that couldn't be registered as a push of it would be told, and so many files a day", async () => {
    const w = await world();
    await w.send(OCTO, "POST", "/issues", { title: "One" });
    const on = { event: "issues.opened" };
    const bad = await w.ask(OCTO, one("issues.oppened", "greet", sayHello), {
      on,
    });
    expect([bad.status, bad.text]).toEqual([
      422,
      expect.stringContaining("new.ts"),
    ]);
    const none = await w.ask(OCTO, {}, { on, code: undefined });
    expect([none.status, none.text]).toEqual([
      422,
      expect.stringContaining("runs no mods yet"),
    ]);
    const mod = one("issues.opened", "greet", sayHello);
    await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        for (let i = 0; i < TRIED_PER_DAY; i++)
          state.storage.sql.exec(
            "INSERT INTO push_hook_tried (day, code) SELECT max(day), ? FROM push_hook_tried",
            `f${String(i)}`,
          );
      },
    );
    expect((await w.ask(OCTO, mod, { on })).status).toBe(429);
  });
});
