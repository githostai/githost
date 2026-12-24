// `issues` hooks in the Workers runtime (pushhooks-events.ts, pushhooks-landing.ts): the Repo object
// with fake ports, and a hooks leaf that runs the real sandbox runtime on a register() written here,
// so a hook sees what githost sends and its effects go through every check. Covers: a comment by
// the repository's mods bot, once however often the message runs; who sets a hook off (a stranger, a
// job, no one); what stops the file's writes (its own permissions, or no one known to answer for it);
// and a landing kept when only the config changes.
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actOf, byOf } from "./fixtures/acts.ts";
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it, vi } from "vitest";
import { AGENT_IDS, MODS_ID } from "@githost/directory/read";
import type { HookChanges } from "@githost/engine/contract";
import type { HooksService } from "@githost/hooks/client";
import { sandboxRuntime } from "@githost/hooks/sandbox";
import type { Run, SandboxEventInput } from "@githost/hooks/types";
import { EVENTS, hookId } from "@githost/hooks/types";
import type { Account } from "@githost/github-shapes/users";
import { WEBHOOK_EVENTS } from "@githost/github-shapes/webhooks";
import type * as Events from "../src/events/events.ts";
import * as RecordEvent from "../src/events/record.ts";
import type { Sub } from "@githost/lib/claims";
import * as OverlapsSql from "../src/overlaps/overlaps-sql.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as IssuesAssignStart from "../src/issues/issues-assign-start.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import {
  checkReactions,
  checkRegistered,
} from "../src/pushhooks/pushhooks-check.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as PushHooksEffects from "../src/pushhooks/pushhooks-effects.ts";
import * as PushHooksEvents from "../src/pushhooks/pushhooks-events.ts";
import * as PushHooksLanded from "../src/pushhooks/pushhooks-landed.ts";
import * as PushHooksOps from "../src/pushhooks/pushhooks-ops.ts";
import { hearsRuns, routePushHooks } from "../src/pushhooks/pushhooks-http.ts";
import * as CallsSql from "../src/pushhooks/pushhooks-calls-sql.ts";
import * as PushHooksQueue from "../src/pushhooks/pushhooks-queue.ts";
import * as PushHooksRuns from "../src/pushhooks/pushhooks-runs.ts";
import * as PushHooksSchedule from "../src/pushhooks/pushhooks-schedule.ts";
import * as PushHooksSecrets from "../src/pushhooks/pushhooks-secrets.ts";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import * as PushHooksStart from "../src/pushhooks/pushhooks-start.ts";
import * as PushHooksStartable from "../src/pushhooks/pushhooks-startable.ts";
import type * as TenantListing from "../src/tenant/listing/listing.ts";
import * as Inbound from "@githost/lib/inbound";
import {
  type Landing,
  type Listing,
  ONLY_MODS,
} from "../src/pushhooks/pushhooks.ts";
import * as PushHooksJudge from "../src/pushhooks/pushhooks-judge.ts";
import * as PushHooksWrite from "../src/pushhooks/pushhooks-write.ts";
import startRefused from "../migrations/pushhooks/0014-start-refused.sql";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import { RepoDomain } from "../src/repo/repo-domain.ts";
import type { Role } from "../src/repo/actions.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { recorded } from "../src/repo/acting.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const OWNER = 11;
const STRANGER = 22;
const WRITER = 33;
const ADMIN = 44;
const FIXER = 55;
const HELPER = 66;
const OUTSIDE = 77;
/** An agent by its id's block (directory's isAgentId), as assigning-starts tells them. */
const SCOUT = 2 ** 40 + 5;
/** One by an id as they're given now. */
const MATE = AGENT_IDS + 1;

const PEOPLE: ReadonlyMap<number, Account> = new Map([
  [OWNER, { id: OWNER, login: "octo", type: "Organization" }],
  [STRANGER, { id: STRANGER, login: "sam", type: "User" }],
  [WRITER, { id: WRITER, login: "wren", type: "User" }],
  [ADMIN, { id: ADMIN, login: "ada", type: "User" }],
  [FIXER, { id: FIXER, login: "octo/fixer", type: "Bot" }],
  [HELPER, { id: HELPER, login: "octo/helper", type: "Bot" }],
  [OUTSIDE, { id: OUTSIDE, login: "ines/bot", type: "Bot" }],
  [MATE, { id: MATE, login: "octo/mate", type: "Bot" }],
  [SCOUT, { id: SCOUT, login: "octo/scout", type: "Bot" }],
]);

const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const HEAD = "3".repeat(40);
const C1 = "4".repeat(40);
const BUNDLE = "b".repeat(40);

type Register = (
  on: (event: string, a: unknown, b?: unknown) => unknown,
) => void;

/** What a hook is handed, as far as these use it. */
interface Dollar {
  comment(on: { readonly issue: number }, body: string): void;
  log(...parts: unknown[]): void;
  notify(to: string | readonly string[], text: string): void;
}
interface LabeledEvent {
  readonly event: string;
  readonly action: string;
  readonly issue: { readonly number: number; readonly title: string };
  readonly label?: { readonly name: string };
  readonly sender: { readonly login: string };
}

const onBug: Register = (on) => {
  on("issues.labeled", function triage($: Dollar, e: LabeledEvent) {
    if (e.label?.name === "bug")
      $.comment({ issue: e.issue.number }, `A bug: ${e.issue.title}`);
  });
};

interface World {
  readonly access: Repo.ContextAccess;
  readonly roles: Map<number, Reach.RoleAnswer["role"]>;
  /** Each call made outside the object, in order. */
  readonly log: string[];
  /** Make the leaf fail to answer. */
  readonly names: { down: boolean };
  readonly asked: Readonly<Record<string, unknown>>[];
  /** What a branch holds in `.githost/`, as the engine's push-hooks answers it. */
  readonly githost: { here: HookChanges["githost"] };
  /** What a push changed, as the engine's push-hooks answers it. */
  readonly changed: { refs: NonNullable<HookChanges["refs"]> };
  /** The starts put on githost-mod-start, for auth. */
  readonly sent: Inbound.ModStartMessage[];
  /** The assignments' starts put there (program#393 J4). */
  readonly assigned: Inbound.AssignStartMessage[];
  /** The runs put on githost-mod-runs. */
  readonly going: PushHooksRuns.RunMessage[];
  /** Whose homes say they're suspended. */
  readonly suspended: Set<number>;
}

let nextRepo = 8_100;

/** Run `fn` in a private repository of OWNER's, its ports faked, with `register` on its leaf. */
async function inWorld<T>(
  register: Register,
  fn: (w: World) => Promise<T>,
  visibility: Repo.Visibility = "private",
): Promise<T> {
  nextRepo += 1;
  const repoId = nextRepo;
  const stub: DurableObjectStub = env.RepoDomain.getByName(
    "r" + String(repoId),
  );
  const sub: Sub = { kind: "service", purpose: "construct", anonymous: true };
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " +
        (await testSeal({ iss: "repo", key: TEST_KEYS.repoPrivate, sub })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "flows",
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return runInDurableObject(
    stub,
    async (instance: unknown, _state: DurableObjectState) => {
      if (!(instance instanceof RepoDomain))
        throw new Error("not a RepoDomain");
      const base = instance.initContext(reads(env.directory));
      if (base === undefined) throw new Error("no repository");
      const roles = new Map<number, Reach.RoleAnswer["role"]>([
        [WRITER, "write"],
        [ADMIN, "admin"],
      ]);
      const log: string[] = [];
      const names = { down: false };
      const asked: Readonly<Record<string, unknown>>[] = [];
      const githost: World["githost"] = { here: undefined };
      const changed: World["changed"] = { refs: [] };
      const sent: Inbound.ModStartMessage[] = [];
      const assigned: Inbound.AssignStartMessage[] = [];
      const going: PushHooksRuns.RunMessage[] = [];
      const suspended = new Set<number>();
      const hooks: HooksService = {
        fetch: async (url, init) => {
          log.push("leaf");
          if (url.endsWith("/register"))
            return {
              ok: true,
              status: 200,
              json: async () => [
                {
                  ran: true,
                  ms: 1,
                  result: await sandboxRuntime(EVENTS).register({ register }),
                },
              ],
            };
          const { input } = JSON.parse(init.body) as {
            readonly input: SandboxEventInput;
          };
          const result = await sandboxRuntime(EVENTS).event(
            { register, permissions: {} },
            input,
          );
          return {
            ok: true,
            status: 200,
            json: async () => ({ ran: true, ms: 3, result: result as unknown }),
          };
        },
      };
      const context: Repo.Context = {
        ...base,
        ports: {
          ...base.ports,
          hooks,
          modRuns: {
            send: async (runs) => {
              going.push(...runs);
            },
          },
          starts: {
            send: async (message) => {
              if (message.kind === "assign-start") {
                assigned.push(message);
                return;
              }
              log.push("start");
              sent.push(message);
            },
          },
          directory: {
            ...base.ports.directory,
            codeOwners: async (_owner, names) => ({
              owner: { login: "octo", organization: true },
              ids: new Map(
                [...PEOPLE.values()].flatMap((a) =>
                  names.includes(a.login) ? [[a.login, a.id] as const] : [],
                ),
              ),
            }),
            ids: async (logins) =>
              new Map(
                [...PEOPLE.values()].flatMap((a) =>
                  logins.includes(a.login) ? [[a.login, a.id] as const] : [],
                ),
              ),
            logins: async (ids) => {
              log.push("logins");
              return new Map(
                ids.flatMap((id) => {
                  const a = PEOPLE.get(id);
                  return a === undefined ? [] : [[id, a.login] as const];
                }),
              );
            },
          },
          tenant: {
            ...base.ports.tenant,
            standing: async (_home, accountId) => ({
              accountId,
              version: 1,
              ended: false,
              stopped: suspended.has(accountId)
                ? { by: "octo", at: 0, reason: null }
                : null,
              stoppedBy: null,
              resumedAt: null,
              retiredAt: null,
            }),
            roles: async (_t, q) => ({
              roles: q.accounts.flatMap((accountId) => {
                const role = roles.get(accountId) ?? null;
                return role === null ? [] : [{ repoId, accountId, role }];
              }),
            }),
            role: async (_t, q) => {
              log.push("role " + String(q.accountId));
              const role = roles.get(q.accountId) ?? null;
              return {
                role,
                inside: role !== null,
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
              };
            },
          },
          webhooks: {
            send: async () => {},
            names: async (ids) => {
              log.push("names");
              if (names.down) throw new Error("no names now");
              return {
                people: new Map(
                  ids.flatMap((id) => {
                    const a = PEOPLE.get(id);
                    return a === undefined ? [] : [[id, a] as const];
                  }),
                ),
                forks: new Map(),
              };
            },
          },
          engine: {
            ...noEngine,
            code: async <A>(
              _granted: unknown,
              action: string,
              params: Readonly<Record<string, unknown>>,
            ) => {
              log.push("engine " + action);
              asked.push(params);
              if (action === "push-hooks")
                return {
                  ok: true as const,
                  value: {
                    refs: changed.refs,
                    githost: githost.here,
                  } as A,
                };
              return { ok: false as const, status: 503, message: "down" };
            },
          },
        },
      };
      return fn({
        access: { context, claims: undefined, iss: undefined },
        roles,
        log,
        names,
        asked,
        githost,
        changed,
        sent,
        assigned,
        going,
        suspended,
      });
    },
  );
}

const acting = (accountId: number): Issues.Acting =>
  recorded({
    actor: { accountId, ownerId: null },
    role: accountId === STRANGER ? "read" : "write",
    relation: "none",
    act: actOf(accountId, null, {
      login: PEOPLE.get(accountId)?.login ?? null,
      role: accountId === STRANGER ? "read" : "write",
    }),
  });

/** `by`, with `role` here. */
const withRole = (by: Issues.Acting, role: Role): Issues.Acting => ({
  ...by,
  role,
  act: { ...by.act, role },
});

/** `by`, with a credential that can't write contents. */
const cantPush = (by: Issues.Acting): Issues.Acting => ({
  ...by,
  act: {
    ...by.act,
    credential: { ...by.act.credential, scopes: { issues: "write" } },
  },
});

/** `who` landed it, signed in, or as `over` says. */
const landedBy = (who: number, over: Partial<Acts.Def> = {}): Landing => ({
  act: actOf(who, null, { login: PEOPLE.get(who)?.login ?? null, ...over }),
  ref: "refs/heads/main",
  old: OLD,
  new: NEW,
  pull: null,
});
const LANDED = landedBy(ADMIN);

/** Register `register` as `landing` brought it. */
async function land(
  w: World,
  register: Register,
  landing: Landing = LANDED,
  /** Its `export const permissions`. */
  permissions?: unknown,
): Promise<void> {
  const hooks = checkRegistered(
    await sandboxRuntime(EVENTS).register({ register, permissions }),
  );
  if ("error" in hooks) throw new Error(hooks.error);
  const { sql } = w.access.context;
  PushHooksSql.writeMods(
    sql,
    {
      ref: "refs/heads/main",
      mods: [
        {
          file: "triage.ts",
          bundle: BUNDLE,
          permissions: hooks.permissions,
          hooks: hooks.hooks.map((h) => ({
            ...h,
            name: hookId("triage.ts", h.name),
          })),
          code: "the test's leaf runs the function itself",
        },
      ],
    },
    landing,
    Date.now(),
  );
}

/** Open an issue as `who`, and label it `bug` if they may (a stranger may not). */
function bug(w: World, who: number): void {
  const now = Date.now();
  const issue = IssuesOps.openIssue(
    w.access,
    acting(who),
    { create: { title: "It breaks" }, mentions: [] },
    now,
  );
  if (who === STRANGER) return;
  IssuesOps.editIssue(
    w.access,
    acting(who),
    { number: issue.number, patch: { labels: ["bug"] }, mentions: [] },
    now,
  );
}

const queued = (w: World, type: string): PushHooksEvents.EventMessage[] =>
  w.access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = ? ORDER BY messageId",
      type,
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as PushHooksEvents.EventMessage);

/** Take the messages of `type` off the queue. */
function take<T>(w: World, type: string): T[] {
  const { sql } = w.access.context;
  const all = sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = ? ORDER BY messageId",
      type,
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as T);
  sql.exec("DELETE FROM actor_queue WHERE type = ?", type);
  return all;
}

/** Run every reaction queued so far, and then what the hooks asked for. */
async function react(w: World): Promise<void> {
  for (const m of take<PushHooksEvents.EventMessage>(w, "pushhooks/event"))
    await PushHooksEvents.receiveEvent(w.access, m);
  for (const m of take<PushHooksEffects.EffectsMessage>(w, "pushhooks/effects"))
    await PushHooksEffects.receiveEffects(w.access, m);
}

/** Something happened here, as its write records it. */
function happen(
  w: World,
  type: Events.Type,
  subject: Events.Subject,
  payload: Events.Def["payload"] = {},
  by: number = WRITER,
  standing: Events.Standing = "writer",
): void {
  RecordEvent.event(
    w.access.context,
    { type, actor: { accountId: by, ownerId: null }, subject, payload },
    Date.now(),
    byOf(w.access.context.sql, standing, { accountId: by, ownerId: null }),
  );
}

/** main moved from OLD to NEW, pushed by `by`. */
const push = (
  w: World,
  by: number,
  more: { readonly ref?: string; readonly old?: string } = {},
  standing?: Events.Standing,
): void => {
  const ref = more.ref ?? "refs/heads/main";
  happen(
    w,
    "refs.pushed",
    { kind: "ref", id: ref },
    { ref, old: more.old ?? OLD, new: NEW, forced: false, reason: "push" },
    by,
    standing,
  );
};

/** What opens a mod's comment: that it's automatic, who set it up, and which mod. */
const modLine = (hook: string, lander: string) =>
  `<sub>**Automatic message, set up by ${lander}** · mod [${hook}](http://127.0.0.1:8787/octo/flows/blob/${LANDED.new}/.githost/mods/triage.ts)</sub>`;

const comments = (w: World): { by: number | null; body: string }[] =>
  w.access.context.sql
    .exec<{ by: number | null; body: string }>(
      "SELECT author_id AS by, body FROM issue_comments ORDER BY comment_id",
    )
    .toArray();

const runs = (w: World) => {
  // Every run, newest first, paging past RUNS_PAGE_MAX: a test that fires one event of each kind
  // (see "everything a webhook is told") now runs more than one page's worth.
  const all: ReturnType<typeof PushHooksSql.selectRuns> = [];
  let before: number | null = null;
  for (;;) {
    const page = PushHooksSql.selectRuns(
      w.access.context.sql,
      100,
      before,
      true,
    );
    const more = page.length > 100;
    const rows = more ? page.slice(0, 100) : page;
    all.push(...rows);
    if (!more || rows.length === 0) break;
    before = rows[rows.length - 1]!.seq;
  }
  return all.map((r) => ({
    hook: r.hook,
    event: r.event,
    outcome: r.outcome,
    message: r.message,
    cause: r.cause,
  }));
};

/** The newest run of `hook`, whole: with whether a start was refused, and why. */
const runOf = (w: World, hook: string) =>
  PushHooksSql.selectRuns(w.access.context.sql, 100, null, true).find(
    (r) => r.hook === hook,
  );

describe("a hook on an issue", () => {
  it("comments as the repository's mods, saying why and who answers, once however often it runs", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      bug(w, WRITER);
      const { sql } = w.access.context;
      sql.exec("DELETE FROM actor_queue WHERE type NOT LIKE 'pushhooks/%'");
      // Each message as a drain runs it, in an invocation that dies before the drain takes it off.
      const types: string[] = [];
      for (;;) {
        const { claimed } = QueueSql.claim(sql, Date.now());
        if (claimed === undefined || types.length > 5) break;
        types.push(claimed.type);
        if (claimed.type === "pushhooks/event")
          await PushHooksEvents.receiveEvent(
            w.access,
            claimed.payload as PushHooksEvents.EventMessage,
          );
        else
          await PushHooksEffects.receiveEffects(
            w.access,
            claimed.payload as PushHooksEffects.EffectsMessage,
          );
        QueueSql.unclaim(sql);
        sql.exec("DELETE FROM actor_queue WHERE type NOT LIKE 'pushhooks/%'");
      }
      const calls = w.log;
      const by = w.access.context.sql
        .exec<{ id: number }>(
          "SELECT id FROM acts WHERE hook = 'triage/triage'",
        )
        .toArray()
        .map((r) => ActsSql.select(w.access.context.sql, r.id));
      return { comments: comments(w), runs: runs(w), calls, types, by };
    });
    expect(got.comments).toEqual([
      {
        by: MODS_ID,
        body: modLine("triage/triage", "ada") + "\n\nA bug: It breaks",
      },
    ]);
    // The opening sets off no hook on `issues.labeled`.
    expect(got.runs).toEqual([
      {
        hook: "triage/triage",
        event: "issues.labeled",
        outcome: "pass",
        message: null,
        cause: {
          event: "issues.labeled",
          subject: { type: "issue", id: "1" },
          by: { accountId: WRITER, login: "wren" },
        },
      },
    ]);
    // The payload's names, the leaf: the bot's own permissions are asked of no one.
    expect(got.calls).toEqual(["names", "leaf"]);
    // Its act says which hook, what set it off, and whom it answers to.
    expect(got.by).toMatchObject([
      {
        accountId: MODS_ID,
        login: "githost-mods[bot]",
        chain: [ADMIN],
        role: "write",
        credential: { kind: "mod" },
        cause: expect.any(Number) as unknown,
      },
    ]);
    expect(got.types).toEqual(["pushhooks/event", "pushhooks/effects"]);
  });

  it("after a push names whoever landed the mod, never whoever pushed, as who answers", async () => {
    const onPush: Register = (on) => {
      on("push", function thanks($: Dollar) {
        $.comment({ issue: 1 }, "Landed");
      });
    };
    const got = await inWorld(onPush, async (w) => {
      // wren's code; ada, an admin, only pushes.
      await land(w, onPush, landedBy(WRITER));
      bug(w, WRITER);
      push(w, ADMIN);
      await react(w);
      return comments(w);
    });
    expect(got).toEqual([
      {
        by: MODS_ID,
        body: modLine("triage/thanks", "wren") + "\n\nLanded",
      },
    ]);
  });

  it("hears every action with `issues`, and what it logs is its run's message", async () => {
    const all: Register = (on) => {
      on("issues", function watch($: Dollar, e: LabeledEvent) {
        $.log(e.event, e.action, e.sender.login);
      });
    };
    const got = await inWorld(all, async (w) => {
      await land(w, all);
      bug(w, WRITER);
      await react(w);
      return { runs: runs(w).map((r) => [r.event, r.message]), log: w.log };
    });
    expect(got.runs).toEqual([
      ["issues.labeled", "watch: issues.labeled labeled wren"],
      ["issues.opened", "watch: issues.opened opened wren"],
    ]);
    // A hook that writes nothing asks about no one's access.
    expect(got.log.filter((l) => l.startsWith("role"))).toEqual([]);
  });

  it("hears a stranger only when it says from: anyone; told so once", async () => {
    const both: Register = (on) => {
      on("issues.opened", function ours($: Dollar) {
        $.log("heard");
      });
      on(
        "issues.opened",
        { from: "anyone" },
        function everyones($: Dollar, e: LabeledEvent) {
          $.comment({ issue: e.issue.number }, "Thanks");
        },
      );
    };
    const got = await inWorld(both, async (w) => {
      await land(w, both);
      bug(w, STRANGER);
      bug(w, STRANGER);
      await react(w);
      return { runs: runs(w), comments: comments(w) };
    });
    expect(got.runs.filter((r) => r.hook === "triage/ours")).toMatchObject([
      {
        outcome: "skipped",
        message: expect.stringContaining('add from: "anyone"') as unknown,
      },
    ]);
    expect(
      got.runs
        .filter((r) => r.hook === "triage/everyones")
        .map((r) => r.outcome),
    ).toEqual(["pass", "pass"]);
    expect(got.comments.map((c) => c.by)).toEqual([MODS_ID, MODS_ID]);
  });

  it("tells who it names, but whoever did it, as no one's words", async () => {
    const tells: Register = (on) => {
      on("issues.opened", function tell($: Dollar, e: LabeledEvent) {
        $.notify(["ada", "wren", "sam"], "look at #" + String(e.issue.number));
      });
    };
    const got = await inWorld(tells, async (w) => {
      await land(w, tells);
      bug(w, WRITER);
      await react(w);
      return ReplicationOps.pending(w.access.context)
        .filter(
          (r) => r.dest.startsWith("inbox:") && r.event.includes("look at"),
        )
        .map((r) => ({
          to: r.dest.split("@")[0],
          delivery: (JSON.parse(r.event) as { delivery: Inbox.Delivery })
            .delivery,
        }));
    });
    // wren opened it, and sam can't read here.
    expect(got.map((d) => d.to)).toEqual([`inbox:${String(ADMIN)}`]);
    expect(got[0]?.delivery).toMatchObject({
      reason: "hook",
      // The hook's words: no one's who set it off, which is said in their place.
      actor: null,
      reach: "send",
      state: {
        now: {
          "said:triage/tell":
            "when wren opened #1 · ada answers for it\nlook at #1",
        },
      },
    });
  });

  it("asks the agents it names to look now, but the one that set it off, 10 times an hour", async () => {
    const asks: Register = (on) => {
      on("issues.opened", function ask($: Dollar, e: LabeledEvent) {
        $.notify(["ada", "octo/mate"], "look at #" + String(e.issue.number));
        $.comment({ issue: e.issue.number }, "@scout, @octo/mate and @ada");
      });
    };
    const reached = (w: World): Record<string, (string | null)[]> => {
      const out: Record<string, (string | null)[]> = {};
      for (const r of ReplicationOps.pending(w.access.context)) {
        const { delivery } = JSON.parse(r.event) as {
          delivery: Inbox.Delivery;
        };
        const to = PEOPLE.get(Number(/^inbox:(\d+)/.exec(r.dest)?.[1]))?.login;
        if (to === undefined || delivery.look) continue;
        (out[`${to} ${delivery.reason}`] ??= []).push(delivery.reach ?? null);
      }
      ReplicationOps.forgetPending(w.access.context);
      return out;
    };
    const got = await inWorld(asks, async (w) => {
      w.roles.set(MATE, "write");
      w.roles.set(SCOUT, "write");
      await land(w, asks);
      const opened = async (who: number) => {
        bug(w, who);
        ReplicationOps.forgetPending(w.access.context);
        await react(w);
        return reached(w);
      };
      const first = await opened(WRITER);
      // Each is one ask, however often the hook names it: scout set this one off.
      const own = await opened(SCOUT);
      let last: Record<string, (string | null)[]> = {};
      // 3 so far, and 2 each: the hour's tenth is the fourth's first.
      for (let i = 0; i < 4; i += 1) last = await opened(WRITER);
      const over = await opened(WRITER);
      w.access.context.sql.exec("UPDATE push_hook_wakes SET at = at - 3600000");
      const later = await opened(WRITER);
      const runs = w.access.context.sql
        .exec<{ outcome: string; message: string | null }>(
          "SELECT outcome, message FROM push_hook_runs WHERE hook = 'triage/ask' ORDER BY seq",
        )
        .toArray();
      return { first, own, last, over, later, runs };
    });
    const now = {
      "ada hook": ["send"],
      "octo/mate hook": ["now"],
      "octo/mate mention": ["now"],
      "octo/scout mention": ["now"],
      "ada mention": ["send"],
      "wren comment": ["send"],
    };
    expect(got.first).toEqual(now);
    expect(got.own).toMatchObject({
      "octo/mate mention": ["now"],
      "octo/scout mention": ["send"],
    });
    expect(got.last).toMatchObject({
      "octo/mate hook": ["now"],
      "octo/mate mention": ["now"],
      "octo/scout mention": ["send"],
    });
    expect(got.over).toMatchObject({
      "octo/mate hook": ["send"],
      "octo/mate mention": ["send"],
      "octo/scout mention": ["send"],
    });
    expect(got.later).toEqual(now);
    // The run says who the hour held back, and passes; not that scout set the second off itself.
    const held = (who: string) => ({
      outcome: "pass",
      message: `didn't wake ${who}: a hook wakes agents at most 10 times an hour`,
    });
    const quiet = { outcome: "pass", message: null };
    expect(got.runs).toEqual([
      ...Array<typeof quiet>(5).fill(quiet),
      held("scout"),
      held("octo/mate, scout"),
      quiet,
    ]);
  });

  it("wakes no one its comment doesn't name, and says first whose comment it is", async () => {
    // An HTML comment left open hides the rest of the text, so the credit comes before it.
    const hides: Register = (on) => {
      on("issues.labeled", { name: "x<!--" }, ($: Dollar, e: LabeledEvent) => {
        $.comment({ issue: e.issue.number }, "ada says so\n\n<!--");
      });
    };
    const got = await inWorld(hides, async (w) => {
      await land(w, hides);
      bug(w, WRITER);
      ReplicationOps.forgetPending(w.access.context);
      await react(w);
      return {
        body: comments(w)[0]?.body,
        told: ReplicationOps.pending(w.access.context)
          .filter((r) => r.dest.startsWith("inbox:"))
          .map((r) => ({
            to: r.dest.split("@")[0],
            d: (JSON.parse(r.event) as { delivery: Inbox.Delivery }).delivery,
          }))
          .filter((r) => !r.d.look)
          .map((r) => [r.to, r.d.reach]),
      };
    });
    expect(got.body).toBe(
      modLine("triage/x\\<\\!--", "ada") + "\n\nada says so\n\n<!--",
    );
    expect(got.told).toEqual([[`inbox:${String(WRITER)}`, "send"]]);
  });

  it("isn't set off by githost itself or a CI job, even with from: anyone", async () => {
    const any: Register = (on) => {
      on("issues", { from: "anyone" }, function watch() {});
    };
    const got = await inWorld(any, async (w) => {
      await land(w, any);
      bug(w, -1);
      const before = queued(w, "pushhooks/event").length;
      bug(w, STRANGER);
      return [before, queued(w, "pushhooks/event").length];
    });
    expect(got).toEqual([0, 1]);
  });

  it("isn't set off by the check or status a CI job makes, which is no account's", async () => {
    const any: Register = (on) => {
      on("check_run", { from: "anyone" }, function check() {});
      on("status", { from: "anyone" }, function status() {});
    };
    const got = await inWorld(any, async (w) => {
      await land(w, any);
      const made = (actor: Events.Def["actor"]): number => {
        const record = (
          type: Events.Type,
          subject: Events.Subject,
          payload: Events.Def["payload"],
        ): number =>
          RecordEvent.event(
            w.access.context,
            { type, actor, subject, payload },
            Date.now(),
            byOf(w.access.context.sql, "writer"),
          );
        record(
          "checks.completed",
          { kind: "check", id: "1" },
          { name: "build", headOid: HEAD, conclusion: "success" },
        );
        record(
          "statuses.created",
          { kind: "status", id: "1" },
          { oid: HEAD, context: "build", state: "success" },
        );
        return queued(w, "pushhooks/event").length;
      };
      return [made(null), made({ accountId: WRITER, ownerId: null })];
    });
    expect(got).toEqual([0, 2]);
  });

  it("never sets another off with its comment", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      bug(w, WRITER);
      await react(w);
      return [comments(w).length, queued(w, "pushhooks/event").length];
    });
    expect(got).toEqual([1, 0]);
  });

  it("runs again later when the names it needs aren't there yet, and says so after the last try", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      w.names.down = true;
      bug(w, WRITER);
      await react(w);
      const [next] = queued(w, "pushhooks/event");
      const early = runs(w);
      if (next === undefined) throw new Error("not tried again");
      await PushHooksEvents.receiveEvent(w.access, { ...next, attempt: 11 });
      return { attempt: next.attempt, early, runs: runs(w) };
    });
    expect(got.attempt).toBe(2);
    expect(got.early).toEqual([]);
    expect(got.runs).toMatchObject([
      {
        outcome: "threw",
        message: expect.stringMatching(
          /^failed after 11 tries: no names now/,
        ) as unknown,
      },
    ]);
  });
});

describe("what a mod may write", () => {
  /** Label a bug with the file landed so: the run's message, and whether it commented. */
  const attempt = (
    landing: Landing,
    change: (w: World) => void = () => {},
    permissions?: unknown,
  ): Promise<{ message: string | null; commented: boolean }> =>
    inWorld(onBug, async (w) => {
      await land(w, onBug, landing, permissions);
      change(w);
      bug(w, WRITER);
      await react(w);
      const [run] = runs(w);
      return {
        message: run?.message ?? null,
        commented: comments(w).length > 0,
      };
    });
  it("doesn't change when whoever landed it leaves, on a public repository too", async () => {
    const gone = await attempt(LANDED, (w) => {
      w.roles.delete(ADMIN);
    });
    expect(gone).toEqual({ message: null, commented: true });
    // Nor when it's an agent whose manager then loses their access, or which is given another.
    const agent = AGENT_IDS + 44;
    const under = landedBy(agent, { ownerId: ADMIN, chain: [WRITER, ADMIN] });
    const reassigned = await attempt(under, (w) => {
      w.roles.clear();
      w.roles.set(WRITER, "read");
    });
    expect(reassigned.commented).toBe(true);
    const shown = await inWorld(
      onBug,
      async (w) => {
        await land(w, onBug);
        w.roles.delete(ADMIN);
        bug(w, WRITER);
        await react(w);
        return comments(w).map((c) => c.by);
      },
      "public",
    );
    expect(shown).toEqual([MODS_ID]);
  });

  it("is what its permissions declare, whatever it was landed with", async () => {
    const as = (permissions: unknown, landing: Landing = LANDED) =>
      attempt(landing, undefined, permissions);
    expect((await as(undefined)).commented).toBe(true);
    expect((await as({ issues: "write" })).commented).toBe(true);
    for (const none of [{}, { issues: "read" }, { contents: "write" }]) {
      const got = await as(none);
      expect(got.commented).toBe(false);
      expect(got.message).toContain(
        "triage.ts's permissions don't include issues:write",
      );
    }
    const token = landedBy(ADMIN, {
      credential: {
        kind: "token",
        id: "t-1",
        scopes: { contents: "write", workflows: "write" },
        refs: [],
        paths: [],
      },
    });
    expect((await as({ issues: "write" }, token)).commented).toBe(true);
  });

  it("is nothing while no one is known to answer for it", async () => {
    const got = await attempt({ ...LANDED, act: Acts.nobody });
    expect(got.commented).toBe(false);
    expect(got.message).toContain("doesn't know who put its file in place");
  });

  it("is refused as it's registered when it declares what no mod is given", async () => {
    const problem = async (permissions: unknown) => {
      const got = checkRegistered(
        await sandboxRuntime(EVENTS).register({ register: onBug, permissions }),
      );
      return "error" in got ? got.error : got.permissions;
    };
    expect(await problem({ issues: "write" })).toEqual({
      contents: "none",
      issues: "write",
      pull_requests: "none",
    });
    expect(await problem({ administration: "write" })).toContain(
      "not administration",
    );
    expect(await problem({ secrets: "read" })).toContain("not secrets");
    expect(await problem({ issues: "admin" })).toContain(
      'issues is "read", "write" or "none"',
    );
    expect(await problem("write")).toContain("permissions is an object");
  });
});

describe("a landing", () => {
  it("stays the file's own when someone changes only the config, and goes with a new one", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      const { sql } = w.access.context;
      const stored = PushHooksSql.selectMod(sql, "triage.ts");
      if (stored === null) throw new Error("nothing registered");
      const write = (bundle: string, code: string | null) => {
        PushHooksSql.writeMods(
          sql,
          {
            ref: "refs/heads/main",
            mods: [{ ...stored, bundle, code }],
          },
          landedBy(WRITER),
          Date.now(),
        );
        return PushHooksSql.selectLanding(sql, "triage.ts")?.act.login;
      };
      return [write(BUNDLE, null), write("d".repeat(40), "new")];
    });
    expect(got).toEqual(["ada", "wren"]);
  });
});

describe("making another branch the default", () => {
  const TREE = "d".repeat(40);
  /** ada, with the branch `next` at NEW and main at OLD. */
  const ready = (w: World): Repo.ContextAccess => {
    const { sql } = w.access.context;
    for (const [name, oid] of [
      ["refs/heads/main", OLD],
      ["refs/heads/next", NEW],
    ] as const)
      RefsSql.apply(
        sql,
        [{ name, old: ZERO_OID, new: oid }],
        {
          act: Acts.nobody,
          reason: "push",
          session: null,
        },
        1,
        false,
      );
    return {
      ...w.access,
      iss: "auth",
      claims: {
        kind: "user",
        id: ADMIN,
        login: "ada",
        token: null,
        owner: null,
        chain: [],
        grantVersion: null,
        credential: { kind: "signed-in" },
        session: null,
      },
    };
  };

  it("registers its mods, landed by whoever switched it", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug, landedBy(WRITER));
      const access = ready(w);
      w.githost.here = {
        ref: "refs/heads/next",
        tree: TREE,
        outside: true,
        mods: [
          {
            name: "triage.ts",
            oid: "e".repeat(40),
            source: "export function register() {}",
          },
        ],
      };
      const s = await PushHooksWrite.judgeSwitch(access, "next", 5);
      if ("refused" in s) throw new Error(s.refused);
      PushHooksWrite.commitSwitch(access, s, LANDED.act, 5);
      const { sql } = access.context;
      return {
        asked: w.asked[0],
        mods: PushHooksSql.selectMods(sql).map((m) => [m.file, m.bundle]),
        landed: PushHooksSql.selectLanding(sql, "triage.ts"),
      };
    });
    expect(got.asked).toEqual({
      commands: [["refs/heads/next", ZERO_OID, NEW]],
      head: ["refs/heads/next"],
    });
    expect(got.mods).toEqual([["triage.ts", "e".repeat(40)]]);
    expect(got.landed).toMatchObject({
      act: { accountId: ADMIN, login: "ada" },
      ref: "refs/heads/next",
      old: OLD,
      new: NEW,
    });
  });

  it("queues whether its named starts could go ahead, for whoever switched it, as the merge queue's landing does", async () => {
    const starts: Register = (on) => {
      on("issues.opened", { start: "octo/fixer" }, function fix() {});
    };
    const got = await inWorld(starts, async (w) => {
      const access = ready(w);
      w.githost.here = {
        ref: "refs/heads/next",
        tree: TREE,
        outside: true,
        mods: [
          {
            name: "triage.ts",
            oid: "e".repeat(40),
            source: "export function register() {}",
          },
        ],
      };
      const s = await PushHooksWrite.judgeSwitch(access, "next", 5);
      if ("refused" in s) throw new Error(s.refused);
      PushHooksWrite.commitSwitch(access, s, LANDED.act, 5);
      return take<PushHooksLanded.LandedMessage>(w, "pushhooks/landed");
    });
    expect(got).toEqual([
      {
        type: "pushhooks/landed",
        mods: [{ file: "triage.ts", bundle: "e".repeat(40) }],
        attempt: 1,
      },
    ]);
  });

  it("leaves no hooks when it has none, and is refused when they don't load", async () => {
    const got = await inWorld(onBug, async (w) => {
      await land(w, onBug);
      const access = ready(w);
      w.githost.here = {
        ref: "refs/heads/next",
        tree: TREE,
        outside: true,
        mods: [
          {
            name: "triage.ts",
            oid: "e".repeat(40),
            source: "export const = 1",
          },
        ],
      };
      const broken = await PushHooksWrite.judgeSwitch(access, "next", 5);
      w.githost.here = undefined;
      const s = await PushHooksWrite.judgeSwitch(access, "next", 5);
      if ("refused" in s) throw new Error(s.refused);
      PushHooksWrite.commitSwitch(access, s, LANDED.act, 5);
      return [broken, PushHooksSql.selectMods(access.context.sql)];
    });
    expect(got).toEqual([
      {
        refused: expect.stringContaining(
          "next's mods can't be registered: triage.ts",
        ) as unknown,
      },
      [],
    ]);
  });
});

describe("an event's name", () => {
  it("is accepted for every event, and every action of one", async () => {
    const every: Register = (on) => {
      // A schedule says when, and nothing else does.
      for (const e of EVENTS)
        on(
          e,
          e === "schedule" ? { name: e, every: "day" } : { name: e },
          () => {},
        );
    };
    const got = checkRegistered(
      await sandboxRuntime(EVENTS).register({ register: every }),
    );
    expect("error" in got ? got.error : got.hooks.map((h) => h.event)).toEqual([
      ...EVENTS,
    ]);
  });

  it("names the agent a hook starts in its matcher, and never from inside it", async () => {
    const starts = (matcher: object, ask: unknown): Register =>
      ((on) => {
        on("issues.labeled", matcher, function go($: Starts) {
          $.start(ask);
        });
      }) satisfies Register;
    interface Starts {
      start(ask: unknown): void;
    }
    const listed = async (matcher: object) =>
      checkRegistered(
        await sandboxRuntime(EVENTS).register({
          register: starts(matcher, {}),
        }),
      );
    expect(await listed({ start: "ines/fixer" })).toMatchObject({
      hooks: [{ name: "go", start: "ines/fixer" }],
    });
    expect(JSON.stringify(await listed({}))).not.toContain("start");
    for (const start of ["fixer", "", 7, ["ines/fixer"]])
      expect(JSON.stringify(await listed({ start }))).toContain("whole login");
    const asked = async (matcher: object, ask: unknown) => {
      const got = await sandboxRuntime(EVENTS).event(
        { register: starts(matcher, ask) },
        { event: "issues.labeled", key: "#7", payload: {}, hooks: [0] },
      );
      const [run] = checkReactions(got, ["go"], 1_000).runs;
      return run?.outcome === "pass" ? run.effects : run?.message;
    };
    const named = { start: "ines/fixer" };
    expect(await asked(named, { goal: 7, message: "Fix it" })).toEqual([
      { kind: "start", goal: 7, message: "Fix it" },
    ]);
    // An agent named inside is nobody's: it isn't read.
    expect(
      await asked(named, { message: "Fix it", agent: "ada/other" }),
    ).toEqual([{ kind: "start", goal: null, message: "Fix it" }]);
    expect(await asked({}, { message: "Fix it" })).toContain(
      "name the agent in the matcher",
    );
    expect(await asked(named, { goal: "7", message: "Fix it" })).toContain(
      "an issue's number",
    );
    expect(await asked(named, {})).toContain("the message");
  });

  it("says what a matcher for it can have", async () => {
    const said = async (register: Register) =>
      checkRegistered(await sandboxRuntime(EVENTS).register({ register }));
    expect(
      await said((on) => {
        on("issues.labelled", () => {});
      }),
    ).toMatchObject({
      error: expect.stringContaining("issues.labeled") as unknown,
    });
    expect(
      await said((on) => {
        on("issues.labeled", { paths: ["**"] }, () => {});
      }),
    ).toEqual({
      error:
        'matcher key "paths": a matcher for issues.labeled has from, start, fetch, name',
    });
    expect(
      await said((on) => {
        on("issues.labeled", { from: "everyone" }, () => {});
      }),
    ).toMatchObject({
      error: expect.stringContaining('from: "anyone"') as unknown,
    });
  });
});

/** One of the repository's events for each of GitHub's, as its write records it. */
const HAPPENINGS: readonly (readonly [
  Events.Type,
  Events.SubjectKind,
  Events.Def["payload"],
])[] = (() => {
  const each = (
    aspect: string,
    kind: Events.SubjectKind,
    actions: readonly string[],
    payload: Events.Def["payload"] = {},
  ) =>
    actions.map(
      (a) => [`${aspect}.${a}` as Events.Type, kind, payload] as const,
    );
  const ref = "refs/heads/new";
  const conversation = WEBHOOK_EVENTS.issues;
  return [
    ["refs.pushed", "ref", { ref, old: ZERO_OID, new: NEW }],
    ["refs.pushed", "ref", { ref, old: NEW, new: ZERO_OID }],
    ["repo.forked", "repo", {}],
    ["statuses.created", "status", { oid: NEW }],
    ...each("issues", "issue", conversation),
    ...each("issues", "issue", [
      "sub_issue_added",
      "sub_issue_removed",
      "parent_issue_added",
      "parent_issue_removed",
      "blocked_by_added",
      "blocked_by_removed",
      "blocking_added",
      "blocking_removed",
    ]),
    ...each("issues", "issue-comment", [
      "comment_created",
      "comment_edited",
      "comment_deleted",
      "comment_pinned",
      "comment_unpinned",
    ]),
    ...each("pulls", "pull", [
      ...conversation,
      "ready_for_review",
      "converted_to_draft",
      "review_requested",
      "review_request_removed",
      "auto_merge_enabled",
      "auto_merge_disabled",
      "synchronized",
    ]),
    ...each("merge_queue", "pull", ["added", "removed"]),
    ...each("pulls", "review", ["review_submitted", "review_edited"]),
    ...each("pulls", "pull", ["review_dismissed"]),
    ...each("pulls", "review-comment", [
      "review_comment_created",
      "review_comment_edited",
      "review_comment_deleted",
      "thread_resolved",
      "thread_unresolved",
    ]),
    // Publishing is `published` and `released` (or `prereleased`); an edit may unpublish.
    ...each("releases", "release", ["created", "edited", "deleted"]),
    ["releases.published", "release", { was: { prerelease: false } }],
    ["releases.published", "release", { was: { prerelease: true } }],
    ["releases.edited", "release", { unpublished: true }],
    ...each("repo", "repo", [
      "created",
      "deleted",
      "restored",
      "transferred",
      "edited",
    ]),
    ["repo.edited", "repo", { renamedFrom: "old" }],
    [
      "repo.edited",
      "repo",
      { visibilityFrom: "private", visibility: "public" },
    ],
    [
      "repo.edited",
      "repo",
      { visibilityFrom: "public", visibility: "private" },
    ],
    ...each("runs", "run", WEBHOOK_EVENTS.workflow_run),
    ...each("jobs", "job", WEBHOOK_EVENTS.workflow_job),
    ...each("suites", "suite", WEBHOOK_EVENTS.check_suite),
    ...each("checks", "check", WEBHOOK_EVENTS.check_run),
    ["budget.spent", "budget", { issue: 1 }],
    ...each(
      "issues",
      "label",
      WEBHOOK_EVENTS.label.map((a) => "label_" + a),
    ),
    ...each(
      "issues",
      "milestone",
      WEBHOOK_EVENTS.milestone.map((a) => "milestone_" + a),
    ),
    ...each("protection", "protection", WEBHOOK_EVENTS.branch_protection_rule),
    ...each("members", "member", WEBHOOK_EVENTS.member, {
      from: "read",
      to: "write",
    }),
    [
      "provenance.session_attached",
      "commit",
      { session: "https://claude.ai/code/session_01Hook", commits: [NEW] },
    ],
  ];
})();

describe("everything a webhook is told", () => {
  it("reaches a hook, under the same name: an event added for webhooks must be added here", async () => {
    const all: Register = (on) => {
      for (const e of Object.keys(WEBHOOK_EVENTS))
        on(e, { name: e }, ($: Dollar, x: { readonly event: string }) => {
          $.log(x.event);
        });
    };
    const got = await inWorld(all, async (w) => {
      await land(w, all);
      for (const [type, kind, payload] of HAPPENINGS)
        happen(w, type, { kind, id: "1" }, payload);
      await react(w);
      return runs(w).map((r) => [r.event, r.outcome, r.message]);
    });
    // Every event without an action, and every action of the rest.
    const names = Object.entries(WEBHOOK_EVENTS).flatMap(([e, actions]) =>
      actions.length === 0 ? [e] : actions.map((a) => `${e}.${a}`),
    );
    expect(new Set(got.map(([event]) => event))).toEqual(new Set(names));
    for (const [event, outcome, message] of got)
      expect([outcome, message]).toEqual([
        "pass",
        `${String(event).split(".")[0] ?? ""}: ${String(event)}`,
      ]);
  });

  it("says who and what in a comment, whatever it was about", async () => {
    const says: Register = (on) => {
      for (const e of ["issue_comment", "pull_request", "create", "push"])
        on(e, { name: e }, ($: Dollar) => {
          $.comment({ issue: 1 }, "Noted");
        });
    };
    const got = await inWorld(says, async (w) => {
      await land(w, says);
      bug(w, WRITER);
      IssuesOps.commentOn(
        w.access,
        acting(WRITER),
        { number: 1, body: "Me too", mentions: [] },
        Date.now(),
      );
      push(w, WRITER, { ref: "refs/heads/new", old: ZERO_OID });
      await react(w);
      return {
        said: comments(w)
          .slice(1)
          .map((c) => c.body.split("\n")[0]),
        // Its own comments set nothing off.
        after: queued(w, "pushhooks/event").length,
      };
    });
    expect(got.said).toEqual([
      modLine("triage/issue\\_comment", "ada"),
      modLine("triage/push", "ada"),
      modLine("triage/create", "ada"),
    ]);
    expect(got.after).toBe(0);
  });
});

describe("a push", () => {
  const onPaths: Register = (on) => {
    on(
      "push",
      { ref: "refs/heads/main", paths: ["docs/**"], content: true },
      function docs(
        $: Dollar,
        e: {
          readonly after: string;
          readonly pulls: readonly unknown[];
          readonly changes: readonly { path: string; new?: string }[];
        },
      ) {
        $.log(
          e.after.slice(0, 4),
          e.pulls.length,
          ...e.changes.map((c) => c.path + "=" + String(c.new)),
        );
      },
    );
  };
  const change = (path: string, m: number[]) => ({
    path,
    status: "M" as const,
    m,
    new: "text",
  });

  it("is seen by a hook on its branch and paths, with only those changes", async () => {
    const got = await inWorld(onPaths, async (w) => {
      await land(w, onPaths);
      w.changed.refs = [
        {
          ref: "refs/heads/main",
          changes: [change("docs/a.md", [0]), change("src/a.ts", [])],
        },
      ];
      push(w, WRITER);
      push(w, WRITER, { ref: "refs/heads/side" });
      const waiting = queued(w, "pushhooks/event").length;
      await react(w);
      const heard = runs(w);
      w.changed.refs = [
        { ref: "refs/heads/main", changes: [change("src/a.ts", [])] },
      ];
      push(w, WRITER);
      await react(w);
      return { waiting, heard, after: runs(w).length };
    });
    expect(got.waiting).toBe(1);
    expect(got.heard.map((r) => [r.outcome, r.message, r.cause])).toEqual([
      ["pass", "docs: 2222 0 docs/a.md=text", undefined],
    ]);
    expect(got.after).toBe(1);
  });

  it("too large to see whole is said, not half shown, unless the hook takes part of one", async () => {
    const part: Register = (on) => {
      onPaths(on);
      on(
        "push",
        { paths: ["**"], partial: true },
        function some($: Dollar, e: { readonly truncated: boolean }) {
          $.log("truncated", e.truncated);
        },
      );
    };
    const got = await inWorld(part, async (w) => {
      await land(w, part);
      w.changed.refs = [
        {
          ref: "refs/heads/main",
          changes: [change("docs/a.md", [0, 1])],
          cut: [0, 1],
        },
      ];
      push(w, WRITER);
      await react(w);
      return runs(w).map((r) => [r.hook, r.outcome, r.message]);
    });
    expect(got).toEqual([
      ["triage/some", "pass", "some: truncated true"],
      [
        "triage/docs",
        "cut",
        expect.stringContaining("couldn't see all of this push") as unknown,
      ],
    ]);
  });
});

describe("an event no hook would run on", () => {
  const onSource: Register = (on) => {
    on("push", { paths: ["src/**"] }, function built() {});
  };

  it("queues nothing for a push whose every changed path is known and none is the hook's", async () => {
    const got = await inWorld(onSource, async (w) => {
      await land(w, onSource);
      const pushed = (changed: readonly string[] | undefined): number => {
        const { sql } = w.access.context;
        const actor = { accountId: WRITER, ownerId: null };
        RecordEvent.event(
          w.access.context,
          {
            type: "refs.pushed",
            actor,
            subject: { kind: "ref", id: "refs/heads/main" },
            payload: {
              ref: "refs/heads/main",
              old: OLD,
              new: NEW,
              forced: false,
              reason: "push",
            },
          },
          Date.now(),
          { ...byOf(sql, "writer", actor), changed },
        );
        return take(w, "pushhooks/event").length;
      };
      return [
        pushed(["README.md", "docs/src/a.ts"]),
        pushed(["README.md", "src/a.ts"]),
        pushed([]),
        // Moved out of src/: it's at both its paths.
        pushed(["lib/a.ts", "src/a.ts"]),
        // Unknown: the reaction asks the engine.
        pushed(undefined),
      ];
    });
    expect(got).toEqual([0, 1, 0, 1, 1]);
  });

  it("queues a stranger's act once for a hook that doesn't hear strangers, and nothing after it has said so", async () => {
    const onOpened: Register = (on) => {
      on("issues.opened", function greet() {});
    };
    const got = await inWorld(onOpened, async (w) => {
      await land(w, onOpened);
      const tried: number[] = [];
      for (let i = 0; i < 3; i++) {
        bug(w, STRANGER);
        tried.push(queued(w, "pushhooks/event").length);
        await react(w);
      }
      bug(w, WRITER);
      tried.push(queued(w, "pushhooks/event").length);
      return { tried, runs: runs(w).map((r) => r.outcome) };
    });
    expect(got).toEqual({ tried: [1, 0, 0, 1], runs: ["skipped"] });
  });
});

describe("whether a hook's globs may cover a push's paths", () => {
  const { mayCover } = PushHooksJudge;

  it("agrees with the engine's glob (owners.rs), and says yes to what it won't work out", () => {
    for (const [glob, path, covers] of [
      ["*.rs", "main.rs", true],
      ["*.rs", "src/main.rs", false],
      ["src/**/*.rs", "src/main.rs", true],
      ["src/**/*.rs", "src/a/b/main.rs", true],
      ["src/**/*.rs", "src/a/b/main.ts", false],
      ["**", "a/b/c", true],
      ["a/?.txt", "a/b.txt", true],
      ["a/?.txt", "a/bc.txt", false],
      ["a?b", "a/b", false],
      ["/src/**", "src/a", true],
      ["src/**", "src", false],
      ["**/AGENTS.md", "AGENTS.md", true],
      ["**/AGENTS.md", "a/b/AGENTS.md", true],
      ["**/AGENTS.md", "a/xAGENTS.md", false],
      ["src", "src/a", false],
    ] as const)
      expect([glob, path, mayCover([glob], [path])]).toEqual([
        glob,
        path,
        covers,
      ]);
    expect(mayCover(null, ["a"])).toBe(true);
    expect(mayCover(["b"], [])).toBe(false);
    expect(
      mayCover(
        ["b".repeat(2_000)],
        Array.from({ length: 200 }, () => "a".repeat(100)),
      ),
    ).toBe(true);
  });
});

describe("a build", () => {
  const onBuilt: Register = (on) => {
    on("workflow_job.completed", function built($: Dollar) {
      $.notify("wren", "done");
    });
  };
  /** Jobs of run 1 that finished, begun by WRITER. */
  const finish = (w: World, jobs: number, standing: Events.Standing): void => {
    for (let i = 0; i < jobs; i++)
      happen(
        w,
        "jobs.completed",
        { kind: "job", id: String(i + 1) },
        {
          workflow_job: { id: i + 1, run_id: 1, head_sha: HEAD, name: "test" },
          sender: { login: "wren" },
        },
        WRITER,
        standing,
      );
  };
  const told = (w: World): string[] =>
    ReplicationOps.pending(w.access.context)
      .filter((r) => r.dest.startsWith("inbox:") && r.event.includes("done"))
      .map((r) => r.dest.split("@")[0] ?? "");

  it("tells whoever began it, which another act of theirs wouldn't", async () => {
    const got = await inWorld(onBuilt, async (w) => {
      await land(w, onBuilt);
      finish(w, 1, "writer");
      await react(w);
      return { told: told(w), runs: runs(w) };
    });
    expect(got.told).toEqual([`inbox:${String(WRITER)}`]);
    expect(got.runs[0]?.cause).toEqual({
      event: "workflow_job.completed",
      subject: { type: "workflow_job", id: "1" },
      by: { accountId: WRITER, login: "wren" },
    });
  });

  it("of a stranger's code reaches only hooks that hear anyone, and a hook's own reaches none", async () => {
    const got = await inWorld(onBuilt, async (w) => {
      await land(w, onBuilt);
      finish(w, 1, "mod");
      const mod = queued(w, "pushhooks/event").length;
      finish(w, 2, "stranger");
      await react(w);
      return { mod, told: told(w), runs: runs(w) };
    });
    expect(got.mod).toBe(0);
    expect(got.told).toEqual([]);
    expect(got.runs).toMatchObject([
      {
        outcome: "skipped",
        message: expect.stringContaining(
          "runs code from someone who can't write here",
        ) as unknown,
      },
    ]);
  });

  it("has one limit on what a hook does, over all its jobs", async () => {
    const got = await inWorld(onBuilt, async (w) => {
      await land(w, onBuilt);
      finish(w, 51, "writer");
      await react(w);
      return runs(w).map((r) => [r.outcome, r.message]);
    });
    expect(got).toHaveLength(51);
    expect(got.filter(([o]) => o === "pass")).toHaveLength(50);
    expect(got[0]).toEqual([
      "threw",
      expect.stringContaining("at most 50 times about one commit's builds"),
    ]);
  });
});

describe("a collaborator's change", () => {
  const onMember =
    (from: "anyone" | undefined): Register =>
    (on) => {
      const seen = ($: Dollar, e: { readonly action: string }) => {
        $.log(e.action);
      };
      if (from === undefined) on("member", { name: "seen" }, seen);
      else on("member", { name: "seen", from }, seen);
    };
  const told = (
    from: "anyone" | undefined,
    permissions?: unknown,
  ): Promise<{ readonly all: unknown[]; readonly listed: number }> =>
    inWorld(onMember(from), async (w) => {
      await land(w, onMember(from), LANDED, permissions);
      happen(
        w,
        "members.added",
        { kind: "member", id: String(WRITER) },
        { from: null, to: "read" },
        WRITER,
        // As members-ops.ts records it: nobody's act.
        "stranger",
      );
      await react(w);
      return {
        all: runs(w).map((r) => [r.outcome, r.message, r.cause?.subject.id]),
        // What a reader who can't write is listed.
        listed: PushHooksSql.selectRuns(w.access.context.sql, 100, null, false)
          .length,
      };
    });

  it("has its runs listed only for those who can write, naming nobody it's about", async () => {
    expect(await told("anyone")).toEqual({
      all: [["pass", "seen: added", ""]],
      listed: 0,
    });
  });

  it("names nobody in what its hook writes", async () => {
    const says: Register = (on) => {
      on("member", { name: "tell", from: "anyone" }, ($: Dollar) => {
        $.comment({ issue: 1 }, "Noted");
      });
    };
    const said = await inWorld(says, async (w) => {
      await land(w, says);
      bug(w, WRITER);
      happen(
        w,
        "members.added",
        { kind: "member", id: String(WRITER) },
        { from: null, to: "read" },
        WRITER,
        "stranger",
      );
      await react(w);
      return comments(w).map((c) => c.body);
    });
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Noted");
    expect(said[0]).not.toContain("wren");
  });

  it("says why a hook that hears only writers didn't hear it, to those who can write", async () => {
    expect(await told(undefined)).toEqual({
      all: [["skipped", expect.stringContaining('add from: "anyone"'), ""]],
      listed: 0,
    });
  });

  it("leaves nothing for other readers where a hook skips it either", async () => {
    expect(await told("anyone", { issues: "write" })).toEqual({
      all: [
        [
          "skipped",
          expect.stringContaining("permissions don't include contents: write"),
          "",
        ],
      ],
      listed: 0,
    });
  });
});

describe("a draft release", () => {
  const onRelease: Register = (on) => {
    on("release", function seen($: Dollar, e: { readonly action: string }) {
      $.log(e.action);
    });
  };
  const draft = (w: World, is: boolean): void => {
    happen(
      w,
      "releases.created",
      { kind: "release", id: "1" },
      { tag: "v1", was: { draft: is } },
    );
  };
  const heard = (permissions: unknown, is: boolean) =>
    inWorld(onRelease, async (w) => {
      await land(w, onRelease, LANDED, permissions);
      draft(w, is);
      await react(w);
      return runs(w).map((r) => [r.outcome, r.message]);
    });

  it("is heard only by mods that may write here, as who else sees one", async () => {
    expect(await heard(undefined, true)).toEqual([["pass", "seen: created"]]);
    expect(await heard({ issues: "write" }, true)).toEqual([
      [
        "skipped",
        expect.stringContaining("permissions don't include contents: write"),
      ],
    ]);
    // Published, anyone who reads the repository sees it.
    expect(await heard({ issues: "write" }, false)).toEqual([
      ["pass", "seen: created"],
    ]);
  });

  it("has its runs listed only for those who can write, and no tag in its hook's words", async () => {
    const says: Register = (on) => {
      on("release", function tell($: Dollar) {
        $.notify("ada", "look");
      });
    };
    const got = await inWorld(
      says,
      async (w) => {
        await land(w, says);
        draft(w, true);
        await react(w);
        const listed = async (who: number): Promise<number> => {
          const response = await routePushHooks(
            {
              ...w.access,
              iss: "auth",
              claims: {
                kind: "user",
                id: who,
                login: PEOPLE.get(who)?.login ?? "",
                owner: null,
                chain: [],
                token: null,
                grantVersion: null,
                credential: { kind: "signed-in" },
                session: null,
              },
            },
            {
              env,
              url: new URL("https://repo/push-hooks"),
              path: "/push-hooks",
              request: new Request("https://repo/push-hooks"),
            },
          );
          expect(response.status).toBe(200);
          return (await response.json<Listing>()).runs.length;
        };
        return {
          stranger: await listed(STRANGER),
          writer: await listed(WRITER),
          said: ReplicationOps.pending(w.access.context)
            .filter(
              (r) => r.dest.startsWith("inbox:") && r.event.includes("look"),
            )
            .map((r) => r.event),
        };
      },
      "public",
    );
    expect(got.stranger).toBe(0);
    expect(got.writer).toBe(1);
    expect(got.said).toHaveLength(1);
    expect(got.said[0]).toContain("when wren created a draft release");
    expect(got.said[0]).not.toContain("v1");
  });
});

describe("a hook that starts an agent", () => {
  const onBugStart: Register = (on) => {
    on(
      "issues.labeled",
      { start: "octo/fixer" },
      function fix($: Starts, e: Labeled) {
        if (e.label?.name === "bug")
          $.start({ goal: e.issue.number, message: "Find the cause." });
      },
    );
  };
  interface Starts {
    start(ask: { goal: number; message: string }): void;
  }
  interface Labeled {
    readonly label?: { readonly name: string };
    readonly issue: { readonly number: number };
  }
  /** Run the starts queued so far: each to auth's queue. */
  const starting = async (w: World): Promise<void> => {
    for (const m of take<PushHooksStart.StartMessage>(w, "pushhooks/start"))
      await PushHooksStart.receiveStart(w.access, m);
  };

  it("asks auth to start the agent its matcher names, and records auth's answer on the run once", async () => {
    await inWorld(onBugStart, async (w) => {
      await land(w, onBugStart);
      bug(w, WRITER);
      await react(w);
      await starting(w);
      expect(w.sent).toHaveLength(1);
      const [sent] = w.sent;
      expect(sent).toMatchObject({
        kind: "mod-start",
        agentId: FIXER,
        repo: { name: "octo/flows" },
        hook: "triage/fix",
        lander: { id: ADMIN, kind: "user", login: "ada" },
        goal: 1,
        message: "Find the cause.",
        cause: {
          event: "issues.labeled",
          by: { accountId: WRITER, login: "wren" },
          brought: false,
        },
      });
      expect(Inbound.isModStartMessage(sent)).toBe(true);
      if (sent === undefined) return;
      const now = Date.now();
      PushHooksStart.answerStart(
        w.access.context,
        { key: sent.key, session: "s1", why: null },
        now,
      );
      // A repeat, or a different answer to the same key, changes nothing.
      PushHooksStart.answerStart(
        w.access.context,
        { key: sent.key, session: null, why: "no budget" },
        now,
      );
      expect(runs(w).find((r) => r.hook === "triage/fix")).toMatchObject({
        outcome: "pass",
        message: "asked githost to start octo/fixer (session s1)",
      });
    });
  });

  it("says on the run why auth refused", async () => {
    await inWorld(onBugStart, async (w) => {
      await land(w, onBugStart);
      bug(w, WRITER);
      await react(w);
      await starting(w);
      const key = w.sent[0]?.key ?? "";
      PushHooksStart.answerStart(
        w.access.context,
        { key, session: null, why: "octo/fixer has no budget" },
        Date.now(),
      );
      // Why is kept apart: it tells of the agent, so only whoever could start it by hand reads it.
      expect(runOf(w, "triage/fix")).toMatchObject({
        message: "didn't start octo/fixer",
        startRefused: true,
        refusal: { agent: "octo/fixer", why: "octo/fixer has no budget" },
      });
    });
  });

  describe("that's at work already", () => {
    const long = "Find the cause. ".repeat(200);
    const startsMate: Register = (on) => {
      on(
        "issues.labeled",
        { start: "octo/mate" },
        function fix($: Starts, e: Labeled) {
          $.start({ goal: e.issue.number, message: long });
        },
      );
    };
    /** What octo/mate hears of `opened` starts, each answered twice as at work, and what the runs say. */
    const atWork = (
      arrange: (w: World) => void,
      opened: readonly number[] = [WRITER],
    ) =>
      inWorld(startsMate, async (w) => {
        arrange(w);
        await land(w, startsMate);
        for (const who of opened) bug(w, who);
        await react(w);
        await starting(w);
        ReplicationOps.forgetPending(w.access.context);
        for (const { key } of w.sent)
          for (let i = 0; i < 2; i += 1)
            PushHooksStart.answerStart(
              w.access.context,
              { key, session: "s1", why: "octo/mate is already at work" },
              Date.now(),
            );
        await react(w);
        const told = ReplicationOps.pending(w.access.context)
          .filter((r) => r.dest.startsWith(`inbox:${String(MATE)}`))
          .map(
            (r) =>
              (JSON.parse(r.event) as { delivery: Inbox.Delivery }).delivery,
          );
        const kept = w.access.context.sql
          .exec<{ words: string | null }>("SELECT words FROM push_hook_starts")
          .toArray();
        return { told, kept, run: runOf(w, "triage/fix") };
      });

    it("tells it the hook's words whole, once, and wakes it, each start a thread of its own", async () => {
      const got = await atWork(
        (w) => w.roles.set(MATE, "write"),
        [WRITER, WRITER],
      );
      expect(got.told.map((d) => [d.reason, d.reach])).toEqual([
        ["hook", "now"],
        ["hook", "now"],
      ]);
      expect(new Set(got.told.map((d) => d.subject.id)).size).toBe(2);
      expect(got.told[0]?.state?.now["said:triage/fix"]).toBe(
        "when wren labeled #1 · ada answers for it\n" +
          "This would have started you on octo/flows#1, but you were already at work, so your goal is still the one you had\n\n" +
          long,
      );
      expect(got.run).toMatchObject({
        outcome: "pass",
        message:
          "octo/mate was already at work, so it was told instead of started",
        startRefused: false,
      });
      expect(got.kept).toEqual([{ words: null }, { words: null }]);
    });

    it("tells it without waking it when its own act asked", async () => {
      const got = await atWork((w) => w.roles.set(MATE, "write"), [MATE]);
      expect(got.told.map((d) => d.reach)).toEqual(["send"]);
    });

    it("tells it nothing of a repository it can't read, and keeps why as a refusal's", async () => {
      const got = await atWork(() => undefined);
      expect(got.told).toEqual([]);
      expect(got.run).toMatchObject({
        message: "didn't start octo/mate",
        refusal: {
          agent: "octo/mate",
          why: "octo/mate is already at work, and can't read this repository, so it wasn't told",
        },
      });
    });
  });

  it("never starts one for someone whose credential can't push, though the hook hears them", async () => {
    await inWorld(onBugStart, async (w) => {
      await land(w, onBugStart);
      const now = Date.now();
      const limited = cantPush(acting(WRITER));
      const issue = IssuesOps.openIssue(
        w.access,
        limited,
        { create: { title: "It breaks" }, mentions: [] },
        now,
      );
      IssuesOps.editIssue(
        w.access,
        limited,
        { number: issue.number, patch: { labels: ["bug"] }, mentions: [] },
        now,
      );
      await react(w);
      expect(queued(w, "pushhooks/start")).toEqual([]);
      // Noted on the run, which passed: the hook did what it should.
      expect(runs(w).find((r) => r.hook === "triage/fix")).toMatchObject({
        outcome: "pass",
        message:
          "didn't start octo/fixer: wren can't push here, and only someone who can sets off a start",
      });
    });
  });

  /** What starts when the file landed so: the starts queued, and the run's message. */
  const startedBy = (
    credential: Partial<Acts.Credential>,
    over: Partial<Acts.Def> = {},
  ) =>
    inWorld(onBugStart, async (w) => {
      await land(
        w,
        onBugStart,
        landedBy(ADMIN, {
          ...over,
          credential: { ...LANDED.act.credential, ...credential },
        }),
      );
      bug(w, WRITER);
      await react(w);
      const run = runs(w).find((r) => r.hook === "triage/fix");
      return {
        starts: queued(w, "pushhooks/start").length,
        outcome: run?.outcome,
        message: run?.message ?? "",
      };
    });
  const anAgents = { ownerId: OWNER, chain: [OWNER] };
  const granted = {
    scopes: { contents: "write", issues: "write", workflows: "write" },
  } as const;

  it.each([
    ["signed in", {}, {}],
    ["a full-access token", { kind: "token", id: "t", limited: false }, {}],
    // An app a person connected is that person (githost#583).
    ["an app they connected", { kind: "connector", id: "app" }, {}],
    ["an agent's session", { kind: "session", ...granted }, anAgents],
    [
      "an agent's full token, whatever its grant",
      { kind: "token", id: "t", limited: false, ...granted },
      anAgents,
    ],
  ] as const)("starts it when its file was landed with %s", async (...c) => {
    const got = await startedBy(c[1], c[2]);
    expect([got.starts, got.outcome]).toEqual([1, "pass"]);
    expect(got.message).not.toContain("didn't start");
  });

  it.each([
    [
      "a fine-grained token, whatever it may write",
      { kind: "token", id: "t", limited: true, ...granted },
      {},
      "a fine-grained token",
    ],
    [
      "an agent's fine-grained token",
      { kind: "token", id: "t", limited: true, ...granted },
      anAgents,
      "a fine-grained token",
    ],
    [
      "a token limited to some branches",
      { kind: "token", id: "t", limited: true, refs: [["docs/*"]] },
      {},
      "a fine-grained token",
    ],
    ["a CI job's token", { kind: "job" }, {}, "no one's own credential"],
    [
      "no one githost knows",
      {},
      { accountId: null, login: null },
      "doesn't know who put its file in place",
    ],
  ] as const)(
    "starts nothing when its file was landed with %s, and the run says why",
    async (_, credential, over, why) => {
      const got = await startedBy(credential, over);
      // The hook did what it should, so its run passes.
      expect([got.starts, got.outcome]).toEqual([0, "pass"]);
      expect(got.message).toContain("didn't start octo/fixer: ");
      expect(got.message).toContain(why);
    },
  );

  it("starts at most 10 an hour from one hook", async () => {
    await inWorld(onBugStart, async (w) => {
      await land(w, onBugStart);
      for (let i = 0; i <= PushHooksStart.STARTS_PER_HOUR; i += 1)
        bug(w, WRITER);
      await react(w);
      expect(queued(w, "pushhooks/start")).toHaveLength(
        PushHooksStart.STARTS_PER_HOUR,
      );
      expect(
        runs(w)
          .filter((r) => r.message?.startsWith("didn't start") === true)
          .map((r) => r.message),
      ).toEqual([
        "didn't start octo/fixer: a hook starts at most 10 agents an hour here",
      ]);
    });
  });

  it("keeps what the hook logged and its other effects when its start is refused, saying so first", async () => {
    const onBugLog: Register = (on) => {
      on(
        "issues.labeled",
        { start: "octo/fixer" },
        function fix(
          $: Starts & {
            log(line: string): void;
            notify(to: string, text: string): void;
          },
          e: Labeled,
        ) {
          $.log("asking for a fixer");
          $.notify("ada", "a bug");
          $.start({ goal: e.issue.number, message: "Find the cause." });
        },
      );
    };
    await inWorld(onBugLog, async (w) => {
      await land(w, onBugLog);
      bug(w, WRITER);
      await react(w);
      await starting(w);
      PushHooksStart.answerStart(
        w.access.context,
        {
          key: w.sent[0]?.key ?? "",
          session: null,
          why: "octo/fixer has no budget",
        },
        Date.now(),
      );
      expect(runOf(w, "triage/fix")).toMatchObject({
        outcome: "pass",
        message: "didn't start octo/fixer; fix: asking for a fixer",
        refusal: {
          agent: "octo/fixer",
          why: "octo/fixer has no budget",
        },
      });
      // The notice went all the same.
      expect(
        ReplicationOps.pending(w.access.context).filter(
          (r) => r.dest.startsWith("inbox:") && r.event.includes("a bug"),
        ),
      ).toHaveLength(1);
    });
  });

  it("says so when its matcher names nobody githost knows", async () => {
    const onBugNobody: Register = (on) => {
      on(
        "issues.labeled",
        { start: "octo/nobody" },
        function fix($: Starts, e: Labeled) {
          $.start({ goal: e.issue.number, message: "Hello" });
        },
      );
    };
    await inWorld(onBugNobody, async (w) => {
      await land(w, onBugNobody);
      bug(w, WRITER);
      await react(w);
      await starting(w);
      expect(w.sent).toEqual([]);
      expect(runOf(w, "triage/fix")).toMatchObject({
        message: "didn't start octo/nobody",
        refusal: { agent: "octo/nobody", why: "there's no such agent" },
      });
    });
  });
});

describe("a hook that starts the agent the event names", () => {
  interface Starts {
    start(ask: { goal?: number; message: string; agent?: string }): void;
  }
  interface Labeled {
    readonly label?: { readonly name: string };
    readonly issue: { readonly number: number };
  }
  /** "Assign an agent and move the card to doing." */
  const onDoing =
    (agent?: string): Register =>
    (on) => {
      on(
        "issues.labeled",
        { start: { assignee: "octo/*" } },
        function go($: Starts, e: Labeled) {
          if (e.label?.name === "doing")
            $.start({
              goal: e.issue.number,
              message: "It's yours: go.",
              ...(agent === undefined ? {} : { agent }),
            });
        },
      );
    };
  const starting = async (w: World): Promise<void> => {
    for (const m of take<PushHooksStart.StartMessage>(w, "pushhooks/start"))
      await PushHooksStart.receiveStart(w.access, m);
  };
  /** An issue `by` assigned to `assignees`, then labeled doing by wren. */
  const assigned = (
    w: World,
    by: Issues.Acting,
    assignees: readonly number[],
  ): number => {
    const now = Date.now();
    const { number } = IssuesOps.openIssue(
      w.access,
      acting(WRITER),
      { create: { title: "Do it" }, mentions: [] },
      now,
    );
    IssuesOps.editIssue(
      w.access,
      by,
      { number, patch: { assignees: [...assignees] }, mentions: [] },
      now,
    );
    return number;
  };
  const doing = (w: World, number: number): void => {
    IssuesOps.editIssue(
      w.access,
      acting(WRITER),
      { number, patch: { labels: ["doing"] }, mentions: [] },
      Date.now(),
    );
  };
  /** What the run says after the start is planned and picked, and what went to auth. */
  const outcome = async (
    register: Register,
    arrange: (w: World) => void,
  ): Promise<{
    readonly message: string | null | undefined;
    readonly sent: readonly Inbound.ModStartMessage[];
  }> =>
    inWorld(register, async (w) => {
      await land(w, register);
      arrange(w);
      await react(w);
      await starting(w);
      return {
        message: runs(w).find((r) => r.hook === "triage/go")?.message,
        sent: w.sent,
      };
    });

  it("starts the one agent a writer assigned, saying who chose it, and records auth's answer as that agent's", async () => {
    await inWorld(onDoing(), async (w) => {
      await land(w, onDoing());
      doing(w, assigned(w, acting(WRITER), [FIXER, WRITER, OUTSIDE]));
      await react(w);
      await starting(w);
      const [sent] = w.sent;
      expect(sent).toMatchObject({
        agentId: FIXER,
        picker: { id: WRITER, kind: "user", login: "wren" },
        goal: 1,
        message: "It's yours: go.",
      });
      expect(Inbound.isModStartMessage(sent)).toBe(true);
      PushHooksStart.answerStart(
        w.access.context,
        { key: sent?.key ?? "", session: "s1", why: null },
        Date.now(),
      );
      expect(runs(w).find((r) => r.hook === "triage/go")?.message).toBe(
        "asked githost to start octo/fixer (session s1)",
      );
    });
  });

  it("refuses, saying why, when the assignment isn't a writer's other than the agent's own", async () => {
    const cases: [string, (w: World) => void][] = [
      [
        "didn't start an agent: no agent matching octo/* is assigned to #1",
        (w) => doing(w, assigned(w, acting(WRITER), [WRITER, OUTSIDE])),
      ],
      [
        // Triage may assign; it can't push, so it doesn't pick what a mod starts.
        "didn't start an agent: octo/fixer was assigned by sam, who can't push here, and only someone who can picks the agent a mod starts",
        (w) =>
          doing(w, assigned(w, withRole(acting(STRANGER), "triage"), [FIXER])),
      ],
      [
        "didn't start an agent: octo/fixer was assigned by sam, who can't push here, and only someone who can picks the agent a mod starts",
        (w) =>
          doing(
            w,
            assigned(w, cantPush(withRole(acting(STRANGER), "write")), [FIXER]),
          ),
      ],
      [
        "didn't start an agent: octo/fixer assigned itself, and a mod doesn't start an agent that picked itself",
        (w) =>
          doing(
            w,
            assigned(
              w,
              recorded({
                actor: { accountId: FIXER, ownerId: OWNER },
                role: "write",
                relation: "none",
                act: actOf(FIXER, OWNER),
              }),
              [FIXER],
            ),
          ),
      ],
      [
        "didn't start an agent: githost doesn't know who assigned octo/fixer to #1: assign it again",
        (w) => {
          const n = assigned(w, acting(WRITER), [FIXER]);
          w.access.context.sql.exec("UPDATE issue_assignees SET act = 0");
          doing(w, n);
        },
      ],
      [
        "didn't start an agent: more than one agent matching octo/* is assigned to #1 (octo/fixer, octo/helper): say which with $.start({agent})",
        (w) => doing(w, assigned(w, acting(WRITER), [FIXER, HELPER])),
      ],
    ];
    for (const [said, arrange] of cases) {
      const got = await outcome(onDoing(), arrange);
      expect(got.message).toBe(said);
      expect(got.sent).toEqual([]);
    }
  });

  it("takes the one $.start({agent}) names, of those the event names", async () => {
    const two = (w: World): void =>
      doing(w, assigned(w, acting(WRITER), [FIXER, HELPER]));
    expect((await outcome(onDoing("octo/helper"), two)).sent).toMatchObject([
      { agentId: HELPER },
    ]);
    expect((await outcome(onDoing("ines/bot"), two)).message).toBe(
      "didn't start an agent: ines/bot isn't an agent matching octo/* assigned to #1",
    );
  });

  it("still starts nothing for an act that isn't a writer's", async () => {
    const got = await outcome(onDoing(), (w) => {
      const n = assigned(w, acting(WRITER), [FIXER]);
      IssuesOps.editIssue(
        w.access,
        cantPush(acting(WRITER)),
        { number: n, patch: { labels: ["doing"] }, mentions: [] },
        Date.now(),
      );
    });
    expect(got.message).toBe(
      "didn't start an agent: wren can't push here, and only someone who can sets off a start",
    );
    expect(got.sent).toEqual([]);
  });

  it("is checked as it's registered: the widest set is on the page, and fits the event", async () => {
    const listed = async (event: string, start: unknown) =>
      checkRegistered(
        await sandboxRuntime(EVENTS).register({
          register: ((on) => {
            on(event, { start }, function go() {});
          }) satisfies Register,
        }),
      );
    expect(
      await listed("issues.labeled", { assignee: "octo/*" }),
    ).toMatchObject({ hooks: [{ start: { assignee: ["octo/*"] } }] });
    expect(
      await listed("pull_request", { reviewer: ["octo/*", "ines/bot"] }),
    ).toMatchObject({
      hooks: [{ start: { reviewer: ["octo/*", "ines/bot"] } }],
    });
    const refused: [string, unknown, string][] = [
      [
        "issues.labeled",
        "assignee",
        'list them, as start: {assignee: "owner/*"}',
      ],
      ["issues.labeled", { assignee: [] }, "one to 20 agents' logins"],
      ["issues.labeled", { assignee: "octo" }, "one to 20 agents' logins"],
      ["issues.labeled", { assignee: "*/*", reviewer: "*/*" }, "one of them"],
      ["issues.labeled", { reviewer: "octo/*" }, "isn't about a pull request"],
      [
        "push",
        { assignee: "octo/*" },
        "isn't about an issue or a pull request",
      ],
    ];
    for (const [event, start, said] of refused) {
      const got = await listed(event, start);
      expect("error" in got ? got.error : got).toContain(said);
    }
  });
});

describe("a push hook that hears the other work on its paths (program #360)", () => {
  interface Work {
    readonly ref: string;
    readonly branch: string | null;
    readonly pull: number | null;
    readonly by: string | null;
    readonly paths: readonly string[];
    readonly more: number;
    readonly pushed_at: string;
  }
  interface Pushed {
    readonly work?: readonly Work[];
    readonly work_truncated?: boolean;
  }
  const line = (x: Work): string =>
    [
      x.branch ?? x.ref,
      String(x.pull),
      String(x.by),
      x.paths.join(","),
      String(x.more),
    ].join(" ");
  const onMain: Register = (on) => {
    on(
      "push",
      { ref: "refs/heads/main", work: true },
      function all($: Dollar, e: Pushed) {
        $.log(String(e.work_truncated), ...(e.work ?? []).map(line));
      },
    );
    on(
      "push",
      { ref: "refs/heads/main", paths: ["src/old.ts", "src/b.ts"], work: true },
      function renamed($: Dollar, e: Pushed) {
        $.log(...(e.work ?? []).map(line));
      },
    );
    on("push", { ref: "refs/heads/main" }, function deaf($: Dollar, e: Pushed) {
      $.log(String("work" in e));
    });
  };

  /** Pushes within the week, so the work is open (Overlaps.OPEN_MS). */
  const NOW = Date.now() - 60_000;
  /** Branches that exist here, each at `oid`. */
  const branches = (w: World, names: readonly string[]): void => {
    for (const name of names)
      RefsSql.apply(
        w.access.context.sql,
        [{ name, old: ZERO_OID, new: C1 }],
        {
          act: Acts.nobody,
          reason: "push",
          session: null,
        },
        1,
        false,
      );
  };
  const rows = (
    w: World,
    ref: string,
    paths: readonly string[],
    by: number,
    at: number,
    pull: number | null = null,
  ): boolean =>
    OverlapsSql.putMeasure(w.access.context.sql, {
      ref,
      baseRef: "main",
      headOid: C1,
      paths: [...paths].toSorted(),
      wide: null,
      pull,
      pushedAt: at,
      agentId: by,
      ownerId: null,
    });

  /** An open pull request from `flow` into main. */
  const pull = (w: World): number => {
    const { entity, sql } = w.access.context;
    const number = IssuesSql.allocateNumber(sql, "pull", 1);
    IssuesSql.insert(sql, {
      repoId: entity.repoId,
      number,
      title: "Flow",
      body: "",
      author: { accountId: WRITER, ownerId: null },
      isPull: true,
      authorRelation: "none",
      act: null,
      milestone: null,
      createdAt: 1,
    });
    PullsSql.insert(sql, {
      number,
      head: { ref: "flow", oid: C1, repoId: entity.repoId },
      base: { ref: "main", oid: OLD, repoId: entity.repoId },
      draft: false,
      maintainerCanModify: false,
      waitingOn: { kind: "reviewers", accounts: [] },
      act: Acts.nobody,
      topic: null,
    });
    return number;
  };

  it("lists each other live branch and pull request on the paths it covers, newest first, never the pusher's own", async () => {
    const got = await inWorld(onMain, async (w) => {
      await land(w, onMain);
      branches(w, [
        "refs/heads/feat",
        "refs/heads/ren",
        "refs/heads/mine",
        "refs/heads/flow",
      ]);
      const n = pull(w);
      rows(w, "refs/heads/feat", ["src/a.ts", "src/c.ts"], FIXER, NOW + 100);
      rows(w, "refs/heads/ren", ["src/old.ts"], WRITER, NOW + 200);
      rows(w, "refs/heads/flow", ["src/a.ts"], WRITER, NOW + 300, n);
      // ada's own branch, which a landing from it overlaps whole.
      rows(w, "refs/heads/mine", ["src/a.ts"], ADMIN, NOW + 400);
      w.changed.refs = [
        {
          ref: "refs/heads/main",
          changes: [
            { path: "src/a.ts", status: "M", m: [0] },
            { path: "src/b.ts", from: "src/old.ts", status: "R", m: [0, 1] },
          ],
          cut: [],
        },
      ];
      push(w, ADMIN);
      w.log.splice(0);
      await react(w);
      return { n, runs: runs(w), calls: w.log };
    });
    const said = new Map(got.runs.map((r) => [r.hook, r.message]));
    // A pull request into main is exactly who should hear main moved: one line of work or not.
    expect(said.get("triage/all")).toBe(
      [
        "all: false",
        `flow ${String(got.n)} wren src/a.ts 0`,
        "ren null wren src/old.ts 0",
        "feat null octo/fixer src/a.ts 0",
      ].join(" "),
    );
    expect(said.get("triage/renamed")).toBe(
      "renamed: ren null wren src/old.ts 0",
    );
    expect(said.get("triage/deaf")).toBe("deaf: false");
    // One engine read for the paths, and one call for the logins of all the work.
    expect(got.calls.filter((c) => c === "logins")).toEqual(["logins"]);
    expect(got.calls.filter((c) => c === "engine push-hooks")).toEqual([
      "engine push-hooks",
    ]);
  });

  it("caps the paths it names, says how many more, and asks no one's login when there's no work", async () => {
    const one: Register = (on) => {
      on("push", { work: true }, function all($: Dollar, e: Pushed) {
        $.log(String(e.work_truncated), ...(e.work ?? []).map(line));
      });
    };
    const got = await inWorld(one, async (w) => {
      await land(w, one);
      const paths = Array.from(
        { length: 25 },
        (_, i) => `p/${String(i).padStart(2, "0")}`,
      );
      w.changed.refs = [
        {
          ref: "refs/heads/main",
          changes: paths.map((path) => ({
            path,
            status: "M" as const,
            m: [0],
          })),
          cut: [],
        },
      ];
      push(w, ADMIN);
      w.log.splice(0);
      await react(w);
      const before = { runs: runs(w), calls: w.log.splice(0) };
      branches(w, ["refs/heads/wide"]);
      rows(w, "refs/heads/wide", paths, WRITER, NOW + 100);
      push(w, ADMIN);
      await react(w);
      return { before, after: runs(w)[0]?.message };
    });
    expect(got.before.runs[0]?.message).toBe("all: false");
    expect(got.before.calls).not.toContain("logins");
    expect(got.after).toBe(
      `all: false wide null wren ${Array.from({ length: 20 }, (_, i) => `p/${String(i).padStart(2, "0")}`).join(",")} 5`,
    );
  });

  it("is a push hook's alone", async () => {
    const wrong: Register = (on) => {
      on("issues", { work: true }, function x() {});
    };
    expect(
      await sandboxRuntime(EVENTS).register({ register: wrong }),
    ).toMatchObject({
      error: expect.stringContaining("work") as unknown,
    });
  });
});

describe("assigning an issue to an agent", () => {
  const assign = (
    w: World,
    by: Issues.Acting,
    assignees: readonly number[],
  ): number => {
    const now = Date.now();
    const { number } = IssuesOps.openIssue(
      w.access,
      acting(WRITER),
      { create: { title: "Do it" }, mentions: [] },
      now,
    );
    IssuesOps.editIssue(
      w.access,
      by,
      { number, patch: { assignees: [...assignees] }, mentions: [] },
      now,
    );
    return number;
  };
  const starting = async (w: World): Promise<void> => {
    for (const m of take<IssuesAssignStart.Message>(w, "issues/assign-start"))
      await IssuesAssignStart.receive(w.access.context, m);
  };

  it("starts each agent a writer assigned, as them, with the issue as its goal, with no mods at all", async () => {
    await inWorld(
      () => {},
      async (w) => {
        const number = assign(w, { ...acting(WRITER), full: true }, [
          SCOUT,
          WRITER,
          FIXER,
        ]);
        await starting(w);
        expect(w.assigned).toHaveLength(1);
        const [sent] = w.assigned;
        expect(sent).toMatchObject({
          kind: "assign-start",
          agentId: SCOUT,
          repo: { name: "octo/flows" },
          issue: number,
          pull: false,
          by: { id: WRITER, kind: "user", login: "wren" },
        });
        expect(sent?.key).toMatch(/^a[0-9]+\.[0-9]+$/);
        expect(Inbound.isAssignStartMessage(sent)).toBe(true);
        // Unassigning starts nothing, and neither does assigning it again elsewhere's retry.
        IssuesOps.editIssue(
          w.access,
          acting(WRITER),
          { number, patch: { assignees: [] }, mentions: [] },
          Date.now(),
        );
        await starting(w);
        expect(w.assigned).toHaveLength(1);
      },
    );
  });

  it("tells the assigner what to do once every try to start it has failed, and not before", async () => {
    await inWorld(
      () => {},
      async (w) => {
        const number = assign(w, { ...acting(WRITER), full: true }, [SCOUT]);
        const { context } = w.access;
        const down: Repo.Context = {
          ...context,
          ports: {
            ...context.ports,
            starts: { send: () => Promise.reject(new Error("down")) },
          },
        };
        const told = () =>
          ReplicationOps.pending(context)
            .filter((r) => r.event.includes("assign-start:"))
            .map((r) => ({
              to: r.dest.split("@")[0],
              delivery: (JSON.parse(r.event) as { delivery: Inbox.Delivery })
                .delivery,
            }));
        let tries = 0;
        for (;;) {
          const [m] = take<IssuesAssignStart.Message>(w, "issues/assign-start");
          if (m === undefined) break;
          expect(told()).toEqual([]);
          tries++;
          await IssuesAssignStart.receive(down, m);
        }
        expect(tries).toBe(11);
        const got = told();
        expect(got.map((n) => n.to)).toEqual([`inbox:${String(WRITER)}`]);
        expect(got[0]?.delivery).toMatchObject({
          reason: "account",
          // What opens the issue by its repository's name.
          repo: { repoId: context.entity.repoId },
          subject: {
            type: "AccountNotice",
            title: `The agent you assigned to flows#${String(number)} wasn't started: githost tried for 3 hours. To try again, unassign the agent and assign it again`,
            url: `/repos/${String(context.entity.repoId)}/issues/${String(number)}`,
          },
        });
      },
    );
  });

  it("starts nothing for an assignment that isn't a writer's acting as themselves, or an agent's of itself", async () => {
    await inWorld(
      () => {},
      async (w) => {
        // Triage may assign, and can't push: no start.
        assign(w, { ...withRole(acting(STRANGER), "triage"), full: true }, [
          SCOUT,
        ]);
        // A writer whose credential can't push.
        assign(w, { ...cantPush(acting(WRITER)), full: true }, [SCOUT]);
        // A writer whose credential couldn't start it by hand (a fine-grained token, a connector).
        assign(w, acting(WRITER), [SCOUT]);
        // The agent assigning itself is running already.
        assign(
          w,
          {
            ...acting(SCOUT),
            full: true,
            actor: { accountId: SCOUT, ownerId: OWNER },
          },
          [SCOUT],
        );
        await starting(w);
        expect(w.assigned).toEqual([]);
      },
    );
  });
});

describe("who reads what a mod's run said", () => {
  const KEY = "sk-live-0123456789";
  const quiet: Register = (on) => {
    on("issues.labeled", { start: "octo/fixer" }, function fix() {});
  };
  const job = {
    kind: "job",
    repoId: 1,
    run: 1,
    job: 1,
    attempt: 1,
    perms: { contents: "write" },
  } as const satisfies Repo.ContextAccess["claims"];
  /** A job that's running here: its token is refused once it isn't. */
  const jobIn = (w: World): Repo.ContextAccess["claims"] => {
    const { sql, entity } = w.access.context;
    const { repoId } = entity;
    const by = { accountId: WRITER, ownerId: null };
    const headOid = NEW;
    const { workflowId } = CiRunsSql.registerWorkflow(
      sql,
      repoId,
      { path: ".githost/workflows/ci.yml", name: "CI" },
      1,
    );
    const { runId, suiteId } = CiRunsSql.insertRun(
      sql,
      repoId,
      {
        workflowId,
        title: null,
        event: "push",
        headOid,
        headBranch: "main",
        actor: by,
        triggeringActor: by,
        status: "in_progress",
        pulls: [],
        act: Acts.NOBODY,
        noSecrets: null,
      },
      1,
    );
    const { checkId } = CiSql.insertCheck(
      sql,
      repoId,
      {
        kind: "job",
        headOid,
        headBranch: "main",
        name: "build",
        creator: by,
        status: "in_progress",
        conclusion: null,
        detailsUrl: null,
        externalId: null,
        startedAt: 1,
        completedAt: null,
        output: null,
        job: { runId, suiteId, attempt: 1, key: "build", needs: [] },
      },
      1,
    );
    return { ...job, repoId, run: runId, job: checkId };
  };
  /**
   * What each of `readers` is answered, on a public repository. `fixer`: how octo/fixer's home
   * answers whether the reader could start it by hand, with each ask kept in `asked`.
   */
  const listed = async (
    claims: Repo.ContextAccess["claims"],
    role?: "read" | "triage",
    fixer: TenantListing.StartableState = "unseen",
    asked: TenantListing.StartableBody[] = [],
    /** `fix`, the hook that's registered, has failed and refused too, and gone well since. */
    failed = false,
  ) =>
    await inWorld(
      quiet,
      async (w) => {
        const by = landedBy(ADMIN);
        await land(w, quiet, {
          ...by,
          act: {
            ...by.act,
            credential: { ...by.act.credential, kind: "job" },
          },
        });
        if (role !== undefined) w.roles.set(STRANGER, role);
        const { sql } = w.access.context;
        const run = {
          cause: {
            event: "push",
            subject: { type: "ref", id: "secret-plan" },
            by: { accountId: WRITER, login: "wren" },
          },
          ref: "refs/heads/secret-plan",
          old: OLD,
          new: NEW,
          hook: "triage/noKeys",
          event: "pre-receive",
          outcome: "refuse",
          message: `config.ts:3 has a key: ${KEY}`,
          ms: 1,
          bundle: BUNDLE,
        } as const;
        PushHooksSql.insertRuns(
          sql,
          "wren",
          [
            run,
            {
              ...run,
              ref: "refs/heads/main",
              event: "push",
              outcome: "threw",
              message: `Error: ${KEY}`,
            },
            {
              ...run,
              ref: "refs/heads/main",
              event: "push",
              outcome: "pass",
              message: `fix: ${KEY}`,
            },
          ],
          1,
        );
        const passed = sql
          .exec<{
            seq: number;
          }>("SELECT seq FROM push_hook_runs WHERE outcome = 'pass'")
          .one().seq;
        PushHooksSql.refuseStart(
          sql,
          passed,
          "octo/fixer",
          "octo/fixer has no budget, and a mod starts only an agent with one",
        );
        // One that stopped partway, which is listed twice: here, and in `stopped`.
        PushHooksSql.insertRuns(
          sql,
          "wren",
          [
            {
              ...run,
              hook: "triage/out",
              outcome: "stopped",
              message: `out: ${KEY}`,
            },
          ],
          0,
        );
        sql.exec(
          "UPDATE push_hook_runs SET wrote = 1 WHERE hook = 'triage/out'",
        );
        if (failed)
          PushHooksSql.insertRuns(
            sql,
            "wren",
            [
              { ...run, hook: "triage/fix", outcome: "threw" },
              { ...run, hook: "triage/fix", outcome: "refuse" },
              { ...run, hook: "triage/fix", outcome: "pass", message: null },
              {
                ...run,
                hook: "triage/fix",
                outcome: "skipped",
                message: ONLY_MODS,
              },
            ],
            Date.now(),
          );
        const response = await routePushHooks(
          {
            ...w.access,
            context: {
              ...w.access.context,
              ports: {
                ...w.access.context.ports,
                tenant: {
                  ...w.access.context.ports.tenant,
                  startable: async (_home, body) => {
                    asked.push(body);
                    return {
                      states: body.agents.map((id) =>
                        id === FIXER ? fixer : "unseen",
                      ),
                    };
                  },
                },
              },
            },
            iss:
              claims === undefined
                ? undefined
                : claims.kind === "job"
                  ? "repo"
                  : "auth",
            claims: claims?.kind === "job" ? jobIn(w) : claims,
          },
          {
            env,
            url: new URL("https://repo/push-hooks"),
            path: "/push-hooks",
            request: new Request("https://repo/push-hooks"),
          },
        );
        expect(response.status).toBe(200);
        return await response.json<Listing>();
      },
      "public",
    );
  const person = (id: number): Repo.ContextAccess["claims"] => ({
    kind: "user",
    id,
    login: PEOPLE.get(id)?.login ?? "",
    owner: null,
    chain: [],
    token: null,
    grantVersion: null,
    credential: { kind: "signed-in" },
    session: null,
  });

  const NOTHING = { agent: "", ref: "", old: "", new: "", message: null };

  it("tells someone signed out, or with less than write, how each came out and nothing it said", async () => {
    const readers = [
      [undefined, undefined],
      [person(STRANGER), undefined],
      [person(STRANGER), "read"],
      [person(STRANGER), "triage"],
      [job, undefined],
    ] as const;
    for (const [claims, role] of readers) {
      const got = await listed(claims, role);
      expect(got.runs.map((r) => [r.hook, r.outcome, r.message])).toEqual([
        ["triage/out", "stopped", null],
        ["triage/noKeys", "pass", null],
        ["triage/noKeys", "threw", null],
        ["triage/noKeys", "refuse", null],
      ]);
      expect(got.stopped).toEqual([
        expect.objectContaining({
          hook: "triage/out",
          outcome: "stopped",
          wrote: true,
        }),
      ]);
      for (const r of [...got.runs, ...got.stopped])
        expect(r).toMatchObject({ ...NOTHING, refusal: null });
      // That a start was refused, and nothing of which agent's or why.
      expect(got.runs.map((r) => r.startRefused)).toEqual([
        false,
        true,
        false,
        false,
      ]);
      expect(JSON.stringify([got.runs, got.stopped, got.refused])).not.toMatch(
        /secret-plan|wren|cause|fixer/,
      );
      expect(JSON.stringify(got)).not.toContain(KEY);
      expect(JSON.stringify(got)).not.toContain("budget");
      expect(got.mods[0]?.landed?.startProblem).toBeNull();
      expect(got.mods[0]?.landed?.starts).toEqual([
        {
          hook: "triage/fix",
          agent: "octo/fixer",
          checked: false,
          problem: null,
        },
      ]);
    }
  });

  it("tells anyone that a push of mods alone is why a hook was skipped", async () => {
    const { runs } = await listed(
      person(STRANGER),
      undefined,
      "unseen",
      [],
      true,
    );
    expect(runs[0]).toMatchObject({
      ...NOTHING,
      hook: "triage/fix",
      outcome: "skipped",
      message: ONLY_MODS,
    });
  });

  it("lists a refusal that a later run hid, with what it said only for whoever can write here", async () => {
    const as = async (id: number) =>
      (await listed(person(id), undefined, "unseen", [], true)).refused;
    const hook = { hook: "triage/fix", outcome: "refuse" };
    expect(await as(WRITER)).toEqual([
      expect.objectContaining({
        ...hook,
        message: `config.ts:3 has a key: ${KEY}`,
      }),
    ]);
    const told = await as(STRANGER);
    expect(told).toEqual([expect.objectContaining({ ...NOTHING, ...hook })]);
    expect(JSON.stringify(told)).not.toMatch(/secret-plan|wren|cause/);
  });

  it("lists a failure that a later run hid, with what it said only for whoever can write here", async () => {
    const as = async (id: number) =>
      (await listed(person(id), undefined, "unseen", [], true)).failed;
    expect(await as(WRITER)).toEqual([
      expect.objectContaining({
        hook: "triage/fix",
        outcome: "threw",
        message: `config.ts:3 has a key: ${KEY}`,
      }),
    ]);
    const told = await as(STRANGER);
    expect(told).toEqual([
      expect.objectContaining({
        ...NOTHING,
        hook: "triage/fix",
        outcome: "threw",
      }),
    ]);
    expect(JSON.stringify(told)).not.toMatch(/secret-plan|wren|cause/);
  });

  it("keeps each registered hook's latest failure for a week, until its file changes", async () => {
    await inWorld(quiet, async (w) => {
      await land(w, quiet, landedBy(ADMIN));
      const { sql } = w.access.context;
      const registered = PushHooksSql.selectMods(sql);
      const now = Date.now();
      const run = {
        ref: "",
        old: "",
        new: "",
        hook: "triage/fix",
        event: "issues.labeled",
        outcome: "pass",
        message: null,
        ms: 1,
        bundle: registered[0]?.bundle ?? null,
      } as const;
      const put = (runs: readonly Partial<Run>[], at = now) =>
        PushHooksSql.insertRuns(
          sql,
          "wren",
          runs.map((r) => ({ ...run, ...r })),
          at,
        );
      const found = (drafts = false, at = now, r = registered) =>
        PushHooksSql.selectFailed(sql, r, drafts, at).map((x) => x.seq);
      put([
        {},
        { hook: "triage/gone", outcome: "threw" },
        { outcome: "skipped" },
      ]);
      expect(found()).toEqual([]);
      const [threw] = put([{ outcome: "threw" }, {}, {}]);
      expect(found()).toEqual([threw]);
      // A start that wasn't made counts, though the hook itself ran.
      const [unstarted] = put([
        { message: "didn't start octo/fixer: no budget" },
        {},
      ]);
      expect(found()).toEqual([unstarted]);
      // One about a draft release is for those who can write here.
      const [draft] = put([{ outcome: "timeout", draft: true }]);
      expect(found(true)).toEqual([draft]);
      expect(found()).toEqual([unstarted]);
      expect(found(true, now + 8 * 86_400_000)).toEqual([]);
      expect(
        found(
          true,
          now,
          registered.map((m) => ({ ...m, bundle: "e".repeat(40) })),
        ),
      ).toEqual([]);
      // Found by the hook, never by reading every run.
      put(Array.from({ length: 500 }, () => ({})));
      const cursor = sql.exec(
        `SELECT seq FROM push_hook_runs WHERE hook = 'triage/fix'
           AND (outcome IN ('threw', 'cut', 'timeout') OR substr(message, 1, 12) = 'didn''t start')
         ORDER BY seq DESC LIMIT 1`,
      );
      expect(cursor.toArray()).toEqual([{ seq: draft }]);
      expect(cursor.rowsRead).toBeLessThanOrEqual(2);
    });
  });

  it("keeps the last push each hook refused, past every other run it keeps", async () => {
    await inWorld(quiet, async (w) => {
      await land(w, quiet, landedBy(ADMIN));
      const { sql } = w.access.context;
      const mods = PushHooksSql.selectMods(sql);
      const run = {
        ref: "refs/heads/main",
        old: "",
        new: "",
        hook: "triage/fix",
        event: "pre-receive",
        outcome: "pass",
        message: null,
        ms: 1,
        bundle: null,
      } as const;
      const put = (...runs: readonly Partial<Run>[]) =>
        PushHooksSql.insertRuns(
          sql,
          "wren",
          runs.map((r) => ({ ...run, ...r })),
          Date.now(),
        );
      const found = () =>
        PushHooksSql.selectRefused(sql, mods).map((r) => r.seq);
      const kept = () =>
        sql
          .exec<{ seq: number }>("SELECT seq FROM push_hook_runs ORDER BY seq")
          .toArray()
          .map((r) => r.seq);
      put({}, { outcome: "threw" });
      expect(found()).toEqual([]);
      const [first, , last] = put(
        { outcome: "refuse", message: "too large" },
        {},
        { outcome: "refuse", message: "too large" },
        {},
      );
      expect(found()).toEqual([last]);
      // One of a mod that was taken out, whose words may quote the key it kept out.
      put({ hook: "gone/noKeys", outcome: "refuse" }, {});
      // Ten thousand runs on, everything else from then is gone.
      sql.exec(
        "UPDATE push_hook_runs SET seq = seq + 20000 WHERE seq = (SELECT max(seq) FROM push_hook_runs)",
      );
      put({}, {});
      expect(kept()).not.toContain(first);
      expect(kept()).toContain(last);
      expect(kept()).toHaveLength(4);
      expect(found()).toEqual([last]);
      // Found by the hook, never by reading every run.
      put(...Array.from({ length: 500 }, () => ({})));
      const cursor = sql.exec(
        `SELECT seq FROM push_hook_runs
         WHERE hook = 'triage/fix' AND outcome = 'refuse' ORDER BY seq DESC LIMIT 1`,
      );
      expect(cursor.toArray()).toEqual([{ seq: last }]);
      expect(cursor.rowsRead).toBeLessThanOrEqual(2);
    });
  });

  it("counts what a mod refused among the runs it still counts, and says since when", async () => {
    await inWorld(quiet, async (w) => {
      await land(w, quiet, landedBy(ADMIN));
      const { sql } = w.access.context;
      const mod = PushHooksSql.selectMod(sql, "triage.ts");
      if (mod === null) throw new Error("its mod isn't there");
      const put = (outcome: Run["outcome"], n: number, at: number) => {
        for (let i = 0; i < n; i++)
          PushHooksSql.insertRuns(
            sql,
            "wren",
            [
              {
                ref: "refs/heads/main",
                old: "",
                new: "",
                hook: "triage/fix",
                event: "pre-receive",
                outcome,
                message: "too large",
                ms: 1,
                bundle: null,
              },
            ],
            at,
          );
      };
      const read = () => PushHooksSql.selectRefusals(sql, mod);
      expect(read()).toEqual({
        latest: [],
        count: 0,
        more: false,
        since: null,
      });
      put("refuse", 1, 1000);
      put("pass", 1, 2000);
      put("refuse", 2, 3000);
      expect(read()).toMatchObject({ count: 3, more: false, since: 1000 });
      expect(read().latest.map((r) => r.at)).toEqual([3000, 3000, 1000]);
      // Ten thousand runs on, the latest is still listed, and what's counted starts later.
      sql.exec(
        "UPDATE push_hook_runs SET seq = seq + 20000 WHERE seq = (SELECT max(seq) FROM push_hook_runs)",
      );
      sql.exec("UPDATE push_hook_runs SET outcome = 'pass' WHERE seq > 20000");
      put("pass", 1, 5000);
      expect(read()).toMatchObject({ count: 0, since: 3000 });
      expect(read().latest.map((r) => r.at)).toEqual([3000]);
      // Past what's counted, it says there are more, and reads no further.
      put("refuse", 1100, 6000);
      expect(read()).toMatchObject({ count: 1000, more: true });
      expect(read().latest).toHaveLength(20);
      const cursor = sql.exec(
        `SELECT count(*) AS n FROM (SELECT 1 FROM push_hook_runs
           WHERE hook = 'triage/fix' AND outcome = 'refuse' AND seq >= 0 LIMIT 1001)`,
      );
      cursor.toArray();
      expect(cursor.rowsRead).toBeLessThanOrEqual(1002);
    });
  });

  it("tells a CI job or a mod nothing it said, even one whose token writes", () => {
    const mod: Repo.ContextAccess["claims"] = {
      kind: "mod",
      repoId: 1,
      run: 1,
      attempt: 1,
    };
    expect(hearsRuns({ claims: job }, true)).toBe(false);
    expect(hearsRuns({ claims: mod }, true)).toBe(false);
    expect(hearsRuns({ claims: undefined }, true)).toBe(false);
    expect(hearsRuns({ claims: person(WRITER) }, true)).toBe(true);
    expect(hearsRuns({ claims: person(WRITER) }, false)).toBe(false);
  });

  it("tells whoever can write here all of it, but why a start was refused only if they could start that agent by hand", async () => {
    const asked: TenantListing.StartableBody[] = [];
    const got = await listed(person(WRITER), undefined, "unseen", asked);
    expect(got.stopped.map((r) => [r.ref, r.message, r.wrote])).toEqual([
      ["refs/heads/secret-plan", `out: ${KEY}`, true],
    ]);
    expect(got.runs.map((r) => [r.ref, r.message])).toEqual([
      ["refs/heads/secret-plan", `out: ${KEY}`],
      ["refs/heads/main", `didn't start octo/fixer; fix: ${KEY}`],
      ["refs/heads/main", `Error: ${KEY}`],
      ["refs/heads/secret-plan", `config.ts:3 has a key: ${KEY}`],
    ]);
    expect(got.runs.map((r) => [r.startRefused, r.refusal])).toEqual([
      [false, null],
      [true, null],
      [false, null],
      [false, null],
    ]);
    expect(JSON.stringify(got)).not.toContain("budget");
    expect(got.mods[0]?.landed?.startProblem).toContain(
      "no one's own credential",
    );
    // Asked of octo's home, as a mod the reader put in place would be.
    expect(asked).toEqual([
      {
        lander: { id: WRITER, kind: "user" },
        reader: { id: WRITER, kind: "user" },
        agents: [FIXER],
      },
    ]);
    // Someone who could start octo/fixer by hand is told why, whatever state it's in.
    for (const state of ["stopped", "could"] as const) {
      const could = await listed(person(WRITER), undefined, state);
      expect(could.runs[1]?.refusal).toEqual({
        agent: "octo/fixer",
        why: "octo/fixer has no budget, and a mod starts only an agent with one",
      });
    }
  });

  it("keeps a start's reason apart from what runs kept before it said (pushhooks/14)", async () => {
    await inWorld(quiet, async (w) => {
      const { sql } = w.access.context;
      // As a run stood before: the reason first in its message, the hook's log after it.
      sql.exec("ALTER TABLE push_hook_runs DROP COLUMN refused_agent");
      sql.exec("ALTER TABLE push_hook_runs DROP COLUMN refused_why");
      const run = {
        ref: "refs/heads/main",
        old: OLD,
        new: NEW,
        hook: "triage/fix",
        event: "push",
        outcome: "pass",
        ms: 1,
        bundle: BUNDLE,
      } as const;
      PushHooksSql.insertRuns(
        sql,
        "wren",
        [
          {
            ...run,
            message:
              "didn't start octo/fixer: octo/fixer is retired; fixed it: done",
          },
          { ...run, message: "didn't start an agent: its matcher names none" },
          { ...run, message: "fine" },
        ],
        1,
      );
      sql.exec(startRefused);
      expect(
        sql
          .exec(
            "SELECT message, refused_agent, refused_why FROM push_hook_runs ORDER BY seq",
          )
          .toArray(),
      ).toEqual([
        {
          message: "didn't start octo/fixer",
          refused_agent: "octo/fixer",
          refused_why: "octo/fixer is retired; fixed it: done",
        },
        {
          message: "didn't start an agent: its matcher names none",
          refused_agent: null,
          refused_why: null,
        },
        { message: "fine", refused_agent: null, refused_why: null },
      ]);
    });
  });
});

describe("whether a mod's named starts would be refused (githost#476)", () => {
  const names: Register = (on) => {
    on("issues.labeled", { start: "octo/fixer" }, function fix() {});
    on("issues.opened", { start: "octo/helper" }, function help() {});
    on("issues.closed", { start: "octo/ghost" }, function haunt() {});
    on("issues.labeled", { start: { assignee: "octo/*" } }, function pick() {});
  };
  /** `w`'s access, its home answering as `states` says of each agent, and each call kept in `asked`. */
  const answering = (
    w: World,
    states: ReadonlyMap<number, TenantListing.StartableState>,
    asked: TenantListing.StartableBody[],
  ): Repo.ContextAccess => ({
    ...w.access,
    context: {
      ...w.access.context,
      ports: {
        ...w.access.context.ports,
        tenant: {
          ...w.access.context.ports.tenant,
          startable: async (_home, body) => {
            asked.push(body);
            return {
              states: body.agents.map((id) =>
                body.reader === null ? "unseen" : (states.get(id) ?? "unseen"),
              ),
            };
          },
        },
      },
    },
  });
  const STATES = new Map<number, TenantListing.StartableState>([
    [FIXER, "stopped"],
    [HELPER, "could"],
  ]);

  it("tells whoever put it in place, in one call to the home, of each start that would be refused", async () => {
    await inWorld(names, async (w) => {
      await land(w, names);
      const asked: TenantListing.StartableBody[] = [];
      const access = answering(w, STATES, asked);
      const lines = await PushHooksStartable.landingLines(access, [], {
        id: ADMIN,
        kind: "user",
      });
      expect(lines).toEqual([
        "mod triage/fix won't start octo/fixer now: octo/fixer is stopped, and a mod can't start it until someone starts it again",
        "mod triage/haunt won't start octo/ghost now: there's no agent of that name that you can start, and a mod can only start agents that the person who put it in place can",
      ]);
      // One home, both agents of it at once; the one there's no such agent of isn't asked about.
      expect(asked).toEqual([
        {
          lander: { id: ADMIN, kind: "user" },
          reader: { id: ADMIN, kind: "user" },
          agents: [FIXER, HELPER],
        },
      ]);
      // The same bundle as before: nothing landed, nothing said, nothing asked.
      const again = await PushHooksStartable.landingLines(
        access,
        PushHooksSql.selectMods(w.access.context.sql),
        { id: ADMIN, kind: "user" },
      );
      expect(again).toEqual([]);
      expect(asked).toHaveLength(1);
    });
  });

  it("says nothing of an agent to a reader who couldn't start it by hand, and the same of one that isn't", async () => {
    await inWorld(
      names,
      async (w) => {
        await land(w, names);
        const asked: TenantListing.StartableBody[] = [];
        const access = answering(w, new Map(), asked);
        const shown = async (claims: Repo.ContextAccess["claims"]) => {
          const response = await routePushHooks(
            {
              ...access,
              iss: claims === undefined ? undefined : "auth",
              claims,
            },
            {
              env,
              url: new URL("https://repo/push-hooks"),
              path: "/push-hooks",
              request: new Request("https://repo/push-hooks"),
            },
          );
          expect(response.status).toBe(200);
          return (await response.json<Listing>()).mods[0]?.landed?.starts;
        };
        const quiet = [
          {
            hook: "triage/fix",
            agent: "octo/fixer",
            checked: false,
            problem: null,
          },
          {
            hook: "triage/help",
            agent: "octo/helper",
            checked: false,
            problem: null,
          },
          {
            hook: "triage/haunt",
            agent: "octo/ghost",
            checked: false,
            problem: null,
          },
        ];
        expect(
          await shown({
            kind: "user",
            id: STRANGER,
            login: "sam",
            owner: null,
            chain: [],
            token: null,
            grantVersion: null,
            credential: { kind: "signed-in" },
            session: null,
          }),
        ).toEqual(quiet);
        expect(await shown(undefined)).toEqual(quiet);
      },
      "public",
    );
  });

  it("says nothing to a fine-grained token, even of an agent its person could start", async () => {
    await inWorld(names, async (w) => {
      await land(w, names);
      const asked: TenantListing.StartableBody[] = [];
      const access = answering(w, STATES, asked);
      const shown = async (token: Repo.ContextAccess["claims"]) =>
        (
          await (
            await routePushHooks(
              { ...access, iss: "auth", claims: token },
              {
                env,
                url: new URL("https://repo/push-hooks"),
                path: "/push-hooks",
                request: new Request("https://repo/push-hooks"),
              },
            )
          ).json<Listing>()
        ).mods[0]?.landed?.starts.find((s) => s.hook === "triage/fix");
      const ada = {
        kind: "user" as const,
        id: ADMIN,
        login: "ada",
        owner: null,
        chain: [],
        grantVersion: null,
        session: null,
      };
      expect(
        await shown({
          ...ada,
          token: {
            id: "t1",
            scopes: { contents: "read" },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
          credential: { kind: "token", id: "t1", expiresAt: null },
        }),
      ).toEqual({
        hook: "triage/fix",
        agent: "octo/fixer",
        checked: false,
        problem: null,
      });
      expect(asked.map((b) => b.reader)).toEqual([null]);
      // Signed in, the same person hears it.
      const signedIn = await shown({
        ...ada,
        token: null,
        credential: { kind: "signed-in" },
      });
      expect(signedIn?.checked).toBe(true);
      expect(signedIn?.problem).toContain("octo/fixer is stopped");
    });
  });

  /** Register `names` anew, as a landing that says nothing itself does. */
  const landAs = async (
    w: World,
    landing: Landing,
    { bundle = BUNDLE, tells = false } = {},
  ): Promise<void> => {
    await land(w, names);
    const { sql } = w.access.context;
    const mod = PushHooksSql.selectMod(sql, "triage.ts");
    if (mod === null) throw new Error("nothing registered");
    sql.exec("DELETE FROM push_hook_mods");
    PushHooksOps.register(
      sql,
      {
        ref: "refs/heads/main",
        mods: [{ ...mod, bundle, code: "the test's" }],
      },
      landing,
      Date.now(),
      tells,
    );
  };
  /** The notices waiting to go out: to whom, and what they carry. */
  const noticed = (w: World) =>
    ReplicationOps.pending(w.access.context)
      .filter((r) => r.dest.startsWith("inbox:") && r.event.includes('"Hook"'))
      .map((r) => ({
        to: r.dest.split("@")[0],
        delivery: (JSON.parse(r.event) as { delivery: Inbox.Delivery })
          .delivery,
      }));
  const landed = (w: World) =>
    take<PushHooksLanded.LandedMessage>(w, "pushhooks/landed");

  it("tells whoever merged it, alone, in one notice that wakes no one (githost#577)", async () => {
    await inWorld(names, async (w) => {
      await landAs(w, { ...landedBy(WRITER), pull: 7 });
      const asked: TenantListing.StartableBody[] = [];
      const [m, ...more] = landed(w);
      if (m === undefined) throw new Error("nothing queued");
      expect(more).toEqual([]);
      const access = answering(w, STATES, asked);
      await PushHooksLanded.receiveLanded(access, m);
      const got = noticed(w);
      expect(got.map((n) => n.to)).toEqual([`inbox:${String(WRITER)}`]);
      expect(got[0]?.delivery).toMatchObject({
        reason: "hook",
        reach: "send",
        subject: {
          type: "Hook",
          title:
            "triage/fix won't start octo/fixer: octo/fixer is stopped; triage/haunt won't start octo/ghost: there's no agent of that name that you can start",
          url: expect.stringMatching(/^\/repos\/\d+\/mods$/) as unknown,
        },
        state: {
          now: {
            "said:triage/fix":
              "as #7 put triage.ts in place\nwon't start octo/fixer now: octo/fixer is stopped, and a mod can't start it until someone starts it again",
            "said:triage/haunt": expect.stringContaining(
              "there's no agent of that name that you can start",
            ) as unknown,
          },
        },
      });
      expect(asked).toHaveLength(1);
      expect(asked[0]?.reader).toEqual({ id: WRITER, kind: "user" });
    });
  });

  it("says once why no hook can start its agent, when it's the credential it landed with", async () => {
    await inWorld(names, async (w) => {
      const by = landedBy(WRITER);
      await landAs(w, {
        ...by,
        act: {
          ...by.act,
          credential: { ...by.act.credential, kind: "job" },
        },
      });
      const [m] = landed(w);
      if (m === undefined) throw new Error("nothing queued");
      const asked: TenantListing.StartableBody[] = [];
      await PushHooksLanded.receiveLanded(answering(w, STATES, asked), m);
      expect(noticed(w)[0]?.delivery.subject.title).toMatch(
        /^3 mods won't start their agents: .*with no one's own credential/,
      );
      expect(asked).toEqual([]);
    });
  });

  it("says nothing when every start could go ahead, or a newer version has landed since", async () => {
    await inWorld(names, async (w) => {
      await landAs(w, landedBy(WRITER));
      const [m] = landed(w);
      if (m === undefined) throw new Error("nothing queued");
      const asked: TenantListing.StartableBody[] = [];
      await PushHooksLanded.receiveLanded(answering(w, STATES, asked), {
        ...m,
        mods: [{ file: "triage.ts", bundle: "9".repeat(40) }],
      });
      expect(asked).toEqual([]);
      const one: Register = (on) => {
        on("issues.opened", { start: "octo/helper" }, function help() {});
      };
      await land(w, one, landedBy(WRITER));
      await PushHooksLanded.receiveLanded(answering(w, STATES, asked), m);
      expect(asked).toHaveLength(1);
      expect(noticed(w)).toEqual([]);
    });
  });

  it("queues nothing when the caller says it, or the file hasn't changed", async () => {
    await inWorld(names, async (w) => {
      await landAs(w, landedBy(WRITER), { tells: true });
      expect(landed(w)).toEqual([]);
      const { sql } = w.access.context;
      const mods = PushHooksSql.selectMods(sql).map((m) => ({
        ...m,
        code: null,
      }));
      PushHooksOps.register(
        sql,
        { ref: "refs/heads/main", mods },
        landedBy(ADMIN),
        Date.now(),
      );
      expect(landed(w)).toEqual([]);
    });
  });

  it("asks again later when an agent's home can't be reached, and says in the end that it couldn't check", async () => {
    await inWorld(names, async (w) => {
      await landAs(w, landedBy(WRITER));
      const [m] = landed(w);
      if (m === undefined) throw new Error("nothing queued");
      const base = answering(w, STATES, []);
      const access: Repo.ContextAccess = {
        ...base,
        context: {
          ...base.context,
          ports: {
            ...base.context.ports,
            tenant: {
              ...base.context.ports.tenant,
              startable: () => Promise.reject(new Error("away")),
            },
          },
        },
      };
      await PushHooksLanded.receiveLanded(access, m);
      expect(landed(w)).toEqual([{ ...m, attempt: 2 }]);
      await PushHooksLanded.receiveLanded(access, {
        ...m,
        attempt: PushHooksEvents.TRIES,
      });
      expect(landed(w)).toEqual([]);
      const got = noticed(w);
      expect(got.map((n) => n.to)).toEqual([`inbox:${String(WRITER)}`]);
      expect(got[0]?.delivery.subject).toMatchObject({
        title:
          "githost couldn't check whether the mods in flows can start their agents. Open its Mods page to check now",
        url: expect.stringMatching(/^\/repos\/\d+\/mods$/) as unknown,
      });
    });
  });

  it("reads the same past the owners it asks about whether there's such an agent or not", async () => {
    const many: Register = (on) => {
      on("issues.opened", { start: "ann/a" }, function one() {});
      on("issues.opened", { start: "bea/b" }, function two() {});
      on("issues.opened", { start: "cy/c" }, function three() {});
      on("issues.opened", { start: "dot/real" }, function real() {});
      on("issues.opened", { start: "dot/madeup" }, function madeup() {});
    };
    await inWorld(many, async (w) => {
      await land(w, many);
      const known = new Map<string, number>([
        ["ann", 901],
        ["bea", 902],
        ["cy", 903],
        ["dot", 904],
        ["ann/a", AGENT_IDS + 11],
        ["bea/b", AGENT_IDS + 12],
        ["cy/c", AGENT_IDS + 13],
        ["dot/real", AGENT_IDS + 14],
      ]);
      const looked: string[][] = [];
      const base = answering(w, new Map(), []);
      const access: Repo.ContextAccess = {
        ...base,
        context: {
          ...base.context,
          ports: {
            ...base.context.ports,
            directory: {
              ...base.context.ports.directory,
              ids: async (logins) => {
                looked.push([...logins]);
                return new Map(
                  logins.flatMap((l) => {
                    const id = known.get(l);
                    return id === undefined ? [] : [[l, id] as const];
                  }),
                );
              },
            },
          },
        },
      };
      const got = await PushHooksStartable.startsOf(
        access.context,
        [
          {
            mods: PushHooksSql.selectMods(w.access.context.sql),
            landing: LANDED.act,
          },
        ],
        { id: ADMIN, kind: "user" },
      );
      const real = got.find((s) => s.hook === "triage/real");
      const madeup = got.find((s) => s.hook === "triage/madeup");
      expect(real).toEqual({
        ...madeup,
        hook: "triage/real",
        agent: "dot/real",
      });
      expect(madeup).toMatchObject({ checked: false, problem: null });
      // Neither is even looked up.
      expect(looked.flat()).not.toContain("dot/real");
      expect(PushHooksStartable.linesOf(got).at(-1)).toContain(
        "more than 3 owners",
      );
    });
  });

  it("tells a reader who could start them how they stand now, and who put it in place", async () => {
    await inWorld(names, async (w) => {
      await land(w, names, landedBy(WRITER));
      const access = answering(
        w,
        new Map<number, TenantListing.StartableState>([
          [FIXER, "lander"],
          [HELPER, "unbudgeted"],
        ]),
        [],
      );
      const got = await PushHooksStartable.startsOf(
        access.context,
        [
          {
            mods: PushHooksSql.selectMods(w.access.context.sql),
            landing: landedBy(WRITER).act,
          },
        ],
        { id: ADMIN, kind: "user" },
      );
      expect(got).toEqual([
        {
          hook: "triage/fix",
          agent: "octo/fixer",
          checked: true,
          problem:
            "wren, who put the mod in place, can't start octo/fixer by hand, and a mod starts only an agent that whoever put it in place could",
        },
        {
          hook: "triage/help",
          agent: "octo/helper",
          checked: true,
          problem:
            "octo/helper has no budget, and a mod starts only an agent with one",
        },
        {
          hook: "triage/haunt",
          agent: "octo/ghost",
          checked: false,
          problem: null,
        },
      ]);
    });
  });
});

/** Two hooks on a label: one that may call out, which also comments, and one that may not. */
const outAndIn: Register = (on) => {
  on(
    "issues.labeled",
    { fetch: ["githost"] },
    function out($: Dollar, e: LabeledEvent) {
      $.comment({ issue: e.issue.number }, "Labeled");
    },
  );
  on("issues.labeled", function here() {});
};
const MAY = { issues: "write" };

/** What `begin` answered, which has to be a run. */
function ran(
  b: PushHooksRuns.Began,
): Extract<PushHooksRuns.Began, { state: "run" }> {
  if (b.state !== "run") throw new Error("it didn't begin: " + b.state);
  return b;
}

/** End `began` with what its hook does in the real runtime. */
async function endWith(
  w: World,
  register: Register,
  run: number,
  began: Extract<PushHooksRuns.Began, { state: "run" }>,
): Promise<void> {
  const result = await sandboxRuntime(EVENTS).event(
    { register, permissions: MAY },
    began.request.input,
  );
  PushHooksRuns.end(w.access.context, {
    run,
    attempt: began.attempt,
    hook: began.hook,
    after: began.after,
    answer: { ran: true, ms: 5, result },
  });
}

/** Set off `outAndIn`, and send its run: the message, as the queue would bring it. */
async function setOff(w: World): Promise<PushHooksRuns.RunMessage> {
  bug(w, WRITER);
  await react(w);
  for (const m of take<PushHooksRuns.RunsMessage>(w, "pushhooks/runs"))
    await PushHooksRuns.receiveRuns(w.access, m);
  const m = w.going.at(-1);
  if (m === undefined) throw new Error("no run was sent");
  return m;
}

/** As if the last try began longer ago than one can live. */
const later = (w: World): void => {
  w.access.context.sql.exec("UPDATE push_hook_calls SET at = at - 3600000");
};

/** Run `seq` as it's stored. */
const runAt = (w: World, seq: number) =>
  PushHooksSql.selectRuns(w.access.context.sql, 100, null, true).find(
    (r) => r.seq === seq,
  );

const outcomes = (w: World): string[] =>
  runs(w)
    .map((r) => `${r.hook} ${r.outcome}`)
    .toSorted();

describe("a hook that may call out", () => {
  it("runs by itself from a queue, whose message holds ids alone, and what it asks for is done once", async () => {
    await inWorld(outAndIn, async (w) => {
      await land(w, outAndIn, LANDED, MAY);
      const m = await setOff(w);
      expect(outcomes(w)).toEqual(["triage/here pass", "triage/out running"]);
      expect(w.going).toEqual([
        {
          kind: "mod-run",
          repoId: w.access.context.entity.repoId,
          run: m.run,
          hook: "triage/out",
          of: {
            kind: "event",
            seq: expect.any(Number) as unknown,
            event: "issues",
            action: "labeled",
            act: expect.any(Number) as unknown,
            foreign: false,
          },
        },
      ]);
      expect(PushHooksRuns.isRunMessage(m)).toBe(true);
      // Nothing in it is the event's own words.
      expect(JSON.stringify(m)).not.toContain("breaks");

      const began = ran(await PushHooksRuns.begin(w.access, m));
      expect(began).toMatchObject({ attempt: 1, to: ["githost"] });
      expect(began.request.input).toMatchObject({
        event: "issues.labeled",
        hooks: [0],
        payload: { issue: { title: "It breaks" }, label: { name: "bug" } },
      });
      await endWith(w, outAndIn, m.run, began);
      // Again, as a queue may: nothing more is done, and the run isn't begun again.
      await endWith(w, outAndIn, m.run, began);
      expect(await PushHooksRuns.begin(w.access, m)).toEqual({ state: "done" });
      expect(outcomes(w)).toEqual(["triage/here pass", "triage/out pass"]);
      await react(w);
      expect(comments(w).map((c) => c.body)).toEqual([
        modLine("triage/out", "ada") + "\n\nLabeled",
      ]);
    });
  });

  it("goes again when it never ended, and only while it had asked for no change", async () => {
    await inWorld(outAndIn, async (w) => {
      const { sql } = w.access.context;
      await land(w, outAndIn, LANDED, MAY);
      const m = await setOff(w);
      const first = ran(await PushHooksRuns.begin(w.access, m));
      // Delivered twice: the first may still be going.
      expect(await PushHooksRuns.begin(w.access, m)).toEqual({
        state: "later",
      });
      later(w);
      const second = ran(await PushHooksRuns.begin(w.access, m));
      expect(second.attempt).toBe(2);
      // The try it took the place of changes nothing.
      await endWith(w, outAndIn, m.run, first);
      expect(outcomes(w)).toContain("triage/out running");

      CallsSql.markWrote(sql, m.run);
      later(w);
      expect(await PushHooksRuns.begin(w.access, m)).toEqual({ state: "done" });
      const [stopped] = PushHooksSql.selectStopped(sql, false);
      expect(stopped).toMatchObject({
        seq: m.run,
        hook: "triage/out",
        outcome: "stopped",
        wrote: true,
        message: expect.stringContaining("isn't run again") as unknown,
      });
      await endWith(w, outAndIn, m.run, second);
      expect(outcomes(w)).toContain("triage/out stopped");
    });
  });

  it("never goes again when it may call outside, since what it sent there can't be seen", async () => {
    const outward: Register = (on) => {
      on(
        "issues.labeled",
        { fetch: ["https"] },
        function out($: Dollar, e: LabeledEvent) {
          $.comment({ issue: e.issue.number }, "Labeled");
        },
      );
      on("issues.labeled", function here() {});
    };
    await inWorld(outward, async (w) => {
      await land(w, outward, LANDED, MAY);
      const m = await setOff(w);
      expect(await PushHooksRuns.begin(w.access, m)).toMatchObject({
        state: "run",
        attempt: 1,
        to: ["https"],
      });
      later(w);
      expect(await PushHooksRuns.begin(w.access, m)).toEqual({ state: "done" });
      const [stopped] = PushHooksSql.selectStopped(w.access.context.sql, false);
      expect(stopped).toMatchObject({
        seq: m.run,
        hook: "triage/out",
        outcome: "stopped",
        wrote: true,
      });
    });
  });

  it("gives a run that may call outside the secrets an administrator let the mods send, and where they may go", async () => {
    const outward: Register = (on) => {
      on(
        "issues.labeled",
        { fetch: ["https"] },
        function out($: Dollar, e: LabeledEvent) {
          $.comment({ issue: e.issue.number }, "Labeled");
        },
      );
    };
    await inWorld(outward, async (w) => {
      await land(w, outward, LANDED, MAY);
      const origin = w.access.context.env.PUBLIC_ORIGIN;
      // Only an Actions secret that's there, and only to an origin a hook could call.
      await expect(async () => {
        PushHooksSecrets.grant(
          w.access,
          "TOKEN",
          { mods: ["triage.ts"], origins: ["https://api.example.com"] },
          1,
        );
      }).rejects.toMatchObject({ status: 404 });
      await CiSecretsOps.putSecret(
        w.access,
        "TOKEN",
        await CiSecretsOps.sealedFor(w.access.context, "s3cr3t"),
        1,
      );
      for (const bad of [
        ["http://api.example.com"],
        ["https://10.0.0.1"],
        ["https://api.example.com/path"],
        ["https://printer.local"],
        [origin],
        [],
      ])
        expect(() =>
          PushHooksSecrets.parseGrant(
            { mods: ["triage.ts"], origins: bad },
            origin,
          ),
        ).toThrow();
      const granted = PushHooksSecrets.parseGrant(
        {
          mods: ["triage.ts"],
          origins: ["https://api.example.com/", "https://api.example.com"],
        },
        origin,
      );
      const { origins } = granted;
      expect(granted).toEqual({
        mods: ["triage.ts"],
        origins: ["https://api.example.com"],
      });
      expect(PushHooksSecrets.grant(w.access, "TOKEN", granted, 2)).toEqual({
        created: true,
      });
      expect(PushHooksSecrets.selectGrants(w.access.context.sql)).toEqual([
        { name: "TOKEN", mods: ["triage.ts"], origins, updatedAt: 2 },
      ]);
      const m = await setOff(w);
      expect(await PushHooksRuns.begin(w.access, m)).toMatchObject({
        state: "run",
        to: ["https"],
        secrets: [{ name: "TOKEN", value: "s3cr3t", origins }],
      });
      // Another mod's run has none of it.
      expect(
        await PushHooksSecrets.forRun(w.access.context, "other.ts"),
      ).toEqual([]);
      // Taken back: the next run has nothing to send.
      expect(PushHooksSecrets.revoke(w.access, "TOKEN", 3)).toBe(true);
      expect(PushHooksSecrets.revoke(w.access, "TOKEN", 4)).toBe(false);
      expect(
        await PushHooksSecrets.forRun(w.access.context, "triage.ts"),
      ).toEqual([]);
    });
  });

  it("runs as its file is now: not without its hook, and with no way out once it doesn't say so", async () => {
    await inWorld(outAndIn, async (w) => {
      await land(w, outAndIn, LANDED, MAY);
      const kept = await setOff(w);
      const inOnly: Register = (on) => {
        on("issues.labeled", function out() {});
      };
      await land(w, inOnly, LANDED, MAY);
      expect(await PushHooksRuns.begin(w.access, kept)).toMatchObject({
        state: "run",
        to: [],
      });
      later(w);
      await land(w, onBug, LANDED, MAY);
      expect(await PushHooksRuns.begin(w.access, kept)).toEqual({
        state: "done",
      });
      expect(runs(w).find((r) => r.hook === "triage/out")).toMatchObject({
        outcome: "skipped",
        message: expect.stringContaining("has no such hook now") as unknown,
      });
    });
  });

  it("ends a run nothing else ended a day on: stopped if it asked for a change, threw if not", async () => {
    await inWorld(outAndIn, async (w) => {
      const { sql } = w.access.context;
      await land(w, outAndIn, LANDED, MAY);
      const asked = await setOff(w);
      const quiet = await setOff(w);
      const done = await setOff(w);
      const lost = take<PushHooksRuns.LostMessage>(w, "pushhooks/lost");
      expect(lost.map((m) => m.runs)).toEqual([
        [asked.run],
        [quiet.run],
        [done.run],
      ]);
      ran(await PushHooksRuns.begin(w.access, asked));
      CallsSql.markWrote(sql, asked.run);
      // Its message never came: it's running, and has no try.
      const doneBegan = ran(await PushHooksRuns.begin(w.access, done));
      await endWith(w, outAndIn, done.run, doneBegan);
      for (const m of lost) PushHooksRuns.receiveLost(w.access.context, m);
      const of = (run: number) => runAt(w, run);
      expect(of(asked.run)).toMatchObject({ outcome: "stopped", wrote: true });
      expect(of(quiet.run)).toMatchObject({
        outcome: "threw",
        wrote: false,
        message: expect.stringContaining("lost track") as unknown,
      });
      expect(of(done.run)?.outcome).toBe("pass");
      // Its try is gone with it: a seal from it calls nothing.
      expect(CallsSql.selectTry(sql, asked.run)).toBeUndefined();
      expect(PushHooksSql.selectStopped(sql, false).map((r) => r.seq)).toEqual([
        asked.run,
      ]);
    });
  });

  it("isn't given up while a try may still be going, whose own end then counts", async () => {
    await inWorld(outAndIn, async (w) => {
      await land(w, outAndIn, LANDED, MAY);
      const m = await setOff(w);
      const began = ran(await PushHooksRuns.begin(w.access, m));
      PushHooksRuns.end(w.access.context, { run: m.run, gaveUp: "gave up" });
      expect(outcomes(w)).toContain("triage/out running");
      await endWith(w, outAndIn, m.run, began);
      expect(outcomes(w)).toContain("triage/out pass");

      const next = await setOff(w);
      ran(await PushHooksRuns.begin(w.access, next));
      later(w);
      PushHooksRuns.end(w.access.context, { run: next.run, gaveUp: "gave up" });
      expect(runAt(w, next.run)).toMatchObject({
        outcome: "threw",
        message: "gave up",
      });
    });
  });

  it("keeps a running run's row however old, so a late try still knows whether it asked for a change", async () => {
    await inWorld(outAndIn, async (w) => {
      const { sql } = w.access.context;
      await land(w, outAndIn, LANDED, MAY);
      const m = await setOff(w);
      ran(await PushHooksRuns.begin(w.access, m));
      CallsSql.markWrote(sql, m.run);
      sql.exec("UPDATE push_hook_calls SET at = at - 2 * 86400000");
      ran(await PushHooksRuns.begin(w.access, await setOff(w)));
      expect(CallsSql.selectTry(sql, m.run)?.wrote).toBe(true);
      expect(await PushHooksRuns.begin(w.access, m)).toEqual({ state: "done" });
      expect(runAt(w, m.run)?.outcome).toBe("stopped");
    });
  });

  it("doesn't run once the agent who put the file in place is suspended", async () => {
    await inWorld(outAndIn, async (w) => {
      await land(w, outAndIn, landedBy(MATE, { ownerId: ADMIN }), MAY);
      const m = await setOff(w);
      w.suspended.add(MATE);
      expect(await PushHooksRuns.begin(w.access, m)).toEqual({ state: "done" });
      expect(runs(w).find((r) => r.hook === "triage/out")).toMatchObject({
        outcome: "skipped",
        message: expect.stringMatching(
          /octo\/mate, who put triage.ts in place, was stopped by octo/,
        ) as unknown,
      });
    });
  });

  it("waits while ten of the repository's are going", async () => {
    await inWorld(outAndIn, async (w) => {
      const { sql } = w.access.context;
      await land(w, outAndIn, LANDED, MAY);
      const m = await setOff(w);
      const landing = ActsSql.put(sql, LANDED.act);
      for (let i = 1; i <= PushHooksRuns.GOING_MAX; i++)
        CallsSql.begin(
          sql,
          { run: 1000 + i, hook: "triage/out", landing, cause: null, line: "" },
          Date.now(),
        );
      expect(await PushHooksRuns.begin(w.access, m)).toEqual({
        state: "later",
      });
      CallsSql.end(sql, 1001);
      ran(await PushHooksRuns.begin(w.access, m));
    });
  });

  it("runs by itself on its schedule too, whose row says how it went", async () => {
    const daily: Register = (on) => {
      on(
        "schedule",
        { every: "day", fetch: ["githost"] },
        function out($: Dollar) {
          $.log("a day on");
        },
      );
      on("schedule", { every: "day" }, function here() {});
    };
    await inWorld(daily, async (w) => {
      const { sql } = w.access.context;
      await land(w, daily, LANDED, MAY);
      const now = Date.now();
      PushHooksSchedule.plan(sql, PushHooksSql.selectMods(sql), now);
      // Due this moment: a minute ago may be yesterday, and a run never goes past its next time.
      const at = now;
      await PushHooksSchedule.receiveSchedule(w.access, {
        type: "pushhooks/schedule",
        file: "triage.ts",
        bundle: BUNDLE,
        due: [
          { hook: "triage/out", at },
          { hook: "triage/here", at },
        ],
        attempt: 1,
      });
      const last = (): (string | undefined)[] =>
        ["triage/out", "triage/here"].map(
          (hook) =>
            PushHooksSchedule.scheduled(sql).find((s) => s.hook === hook)?.last
              ?.outcome,
        );
      expect(last()).toEqual(["running", "pass"]);
      for (const m of take<PushHooksRuns.RunsMessage>(w, "pushhooks/runs"))
        await PushHooksRuns.receiveRuns(w.access, m);
      const [m] = w.going;
      if (m === undefined) throw new Error("no run was sent");
      const began = ran(await PushHooksRuns.begin(w.access, m));
      expect(began.request.input).toMatchObject({
        event: "schedule",
        each: { "0": { due_at: new Date(at).toISOString() } },
      });
      await endWith(w, daily, m.run, began);
      expect(last()).toEqual(["pass", "pass"]);
      expect(runs(w).find((r) => r.hook === "triage/out")?.message).toBe(
        "out: a day on",
      );
    });
  });
});

describe("githost-mod-runs' consumer", () => {
  const MESSAGE: PushHooksRuns.RunMessage = {
    kind: "mod-run",
    repoId: 7,
    run: 3,
    hook: "triage/out",
    of: { kind: "schedule", at: 0 },
  };
  /** One delivery, its `attempts`th: what the repository and the hooks Worker were asked, and what came of it. */
  async function deliver(
    attempts: number,
    began: unknown,
    leaf: () => Response,
    body: unknown = MESSAGE,
    /** What the repository answers an `end`: 204, or 500 to a run's own (not a give-up's). */
    endsFail = false,
  ) {
    const asked: { path: string; body: unknown }[] = [];
    const came: string[] = [];
    const message = {
      id: "m",
      timestamp: new Date(0),
      body,
      attempts,
      metadata: undefined,
      ack: () => came.push("ack"),
      retry: (o?: { delaySeconds?: number }) =>
        came.push(`retry ${String(o?.delaySeconds)}`),
    };
    await PushHooksQueue.processBatch(
      env,
      {
        queue: "githost-mod-runs",
        messages: [message],
        ackAll: () => {},
        retryAll: () => {},
        metadata: { metrics: { backlogCount: 1, backlogBytes: 1 } },
      },
      {
        domain: () => ({
          fetch: async (url, init) => {
            const { pathname } = new URL(url);
            const sent = JSON.parse(
              typeof init.body === "string" ? init.body : "null",
            ) as unknown;
            asked.push({ path: pathname, body: sent });
            const giveUp =
              typeof sent === "object" && sent !== null && "gaveUp" in sent;
            return pathname.endsWith("/begin")
              ? Response.json(began)
              : new Response(null, {
                  status: endsFail && !giveUp ? 500 : 204,
                });
          },
        }),
        hooks: {
          fetch: async (url, init) => {
            asked.push({
              path: new URL(url).pathname,
              body: JSON.parse(init.body) as unknown,
            });
            return leaf();
          },
        },
      },
    );
    return { asked, came };
  }
  const BEGAN = {
    state: "run",
    attempt: 2,
    to: ["githost"],
    secrets: [],
    request: { key: "r7", bundle: "b", code: "", input: {} },
    hook: { name: "triage/out" },
    after: {},
  };
  const answered = () =>
    Response.json({ ran: true, ms: 1, result: { runs: [], logs: [] } });

  it("begins the run, runs it under a seal of its own, and says how it went", async () => {
    const { asked, came } = await deliver(1, BEGAN, answered);
    expect(asked.map((a) => a.path)).toEqual([
      "/push-hooks/calls/begin",
      "/call",
      "/push-hooks/calls/end",
    ]);
    expect(asked[1]?.body).toMatchObject({
      key: "r7",
      seal: expect.any(String) as unknown,
      to: ["githost"],
    });
    // The seal goes to the hooks Worker, and nowhere else.
    expect(JSON.stringify(asked[2]?.body)).not.toContain("seal");
    expect(came).toEqual(["ack"]);
  });

  it("logs one line a message: the run, its hook and try, how it went and what it cost", async () => {
    const lines: unknown[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.parse(String(line)));
    });
    try {
      await deliver(1, BEGAN, answered);
    } finally {
      log.mockRestore();
    }
    expect(lines).toEqual([
      {
        queue: "githost-mod-runs",
        repo: MESSAGE.repoId,
        run: MESSAGE.run,
        hook: "triage/out",
        attempt: 2,
        tries: 1,
        outcome: "done",
        ms: expect.any(Number) as unknown,
        // The stand-ins here aren't bindings, so nothing is counted; githost.ai's lines are.
        subrequests: {},
      },
    ]);
  });

  it("makes no seal for a hook that no longer says it may call out", async () => {
    const { asked } = await deliver(1, { ...BEGAN, to: [] }, answered);
    expect(asked[1]?.path).toBe("/event");
    expect(asked[1]?.body).not.toHaveProperty("seal");
  });

  it("says on the run, after the last try, that it ran when only its end couldn't be recorded", async () => {
    const last = await deliver(
      PushHooksQueue.BACKOFF.length + 1,
      BEGAN,
      answered,
      MESSAGE,
      true,
    );
    expect(last.asked.at(-1)?.body).toEqual({
      run: 3,
      gaveUp:
        "didn't finish, after 10 tries: it ran, and githost couldn't record how it went",
    });
  });

  it("comes again when githost couldn't run it, and says so on the run after the last try", async () => {
    const down = () => new Response("down", { status: 503 });
    expect((await deliver(1, BEGAN, down)).came).toEqual(["retry 70"]);
    expect((await deliver(1, { state: "later" }, down)).came).toEqual([
      "retry 70",
    ]);
    const last = await deliver(PushHooksQueue.BACKOFF.length + 1, BEGAN, down);
    expect(last.asked.at(-1)?.body).toEqual({
      run: 3,
      gaveUp: "didn't finish, after 10 tries: githost couldn't run it",
    });
    expect(last.came).toEqual(["ack"]);
    expect((await deliver(1, { state: "done" }, down)).came).toEqual(["ack"]);
    // It ran, and its end couldn't be recorded: asked twice, then the message comes again.
    const unrecorded = await deliver(1, BEGAN, answered, MESSAGE, true);
    expect(unrecorded.asked.map((a) => a.path)).toEqual([
      "/push-hooks/calls/begin",
      "/call",
      "/push-hooks/calls/end",
      "/push-hooks/calls/end",
    ]);
    expect(unrecorded.came).toEqual(["retry 70"]);
    // One this code can't read may be a newer version's: it's kept for the code that can.
    expect((await deliver(1, BEGAN, down, { kind: "other" })).came).toEqual([
      "retry 10",
    ]);
  });
});
