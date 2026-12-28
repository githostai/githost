// githost's plugin asks at each turn's end whether an agent whose goal isn't met goes on or rests
// (the wiki's "An agent's account and goal"). `turn_end` gives it the facts: the goal, from the agent's Account,
// and what it waits on, from its home and, with nothing pending there, the other owners it last acted in. `turn_rest` says it rests, and on what. The plugin decides;
// these never do.
import { failureLine } from "@githost/lib/failure-line";
import * as GoalClient from "@githost/auth/goal-client";
import type * as Goal from "@githost/auth/goal";
import { namedByIdsWithRepos, repoAndLogins } from "@githost/directory/read";
import * as InboxClient from "@githost/repo/inbox";
import { readable } from "@githost/repo/reads";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { readyThrough, type ReadyShape } from "@githost/rest/ready";
import { INBOX_PURPOSE, loginOf } from "./collab-kit.ts";
import {
  badArguments,
  int,
  object,
  toolResult,
  type Tool,
  type ToolContext,
} from "./tool.ts";

/** The Account's goal routes take the session front; the home's `GET /waiting` takes status's. */
const SESSION_PURPOSE = "session";
const STATUS_PURPOSE = "status";
const READS_PURPOSE = "reads";
/**
 * What others wait on the agent for and no delivery says again: it stands until it's answered, though
 * the agent has heard it. Anything else that's ready is unread, so it's still to be delivered; and an
 * assignment is usually the work the goal is.
 */
const OWED = ["review", "approval", "key"] as const;
/** At most this many of them: the newest asked, as /user/ready orders them. */
const MAX_OWED = 5;
const RESTS = ["waiting", "idle", "stalled"] as const;
/** What `on` holds at most, and each name's length: auth's MAX_REST_ON. */
const MAX_ON = 16;
const MAX_ON_NAME = 32;

const HIDDEN = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const ownAccount = (ctx: ToolContext, token: string) =>
  [
    { AccountDomain: ctx.bindings.AccountDomain, token },
    { accountId: ctx.principal.id },
  ] as const;

function notAnAgent(ctx: ToolContext): boolean {
  return ctx.principal.kind !== "agent";
}

/** Where to read the goal: its issue's page, or "" for a goal in words. */
function urlOf(ctx: ToolContext, issue: Goal.Issue | null): string {
  return issue === null
    ? ""
    : ctx.links + "/" + issue.repository + "/issues/" + String(issue.number);
}

/** An ISO 8601 time in ms; null for none, undefined for anything else. */
function timeOf(x: unknown): number | null | undefined {
  if (x === undefined || x === null) return null;
  const at = typeof x === "string" ? Date.parse(x) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}

/** What each kind is, as turn_end gave it; null when it isn't that shape. auth checks the values. */
function whatOf(x: unknown): Goal.RestBody["what"] | null {
  const items: unknown = x ?? [];
  if (!Array.isArray(items) || items.length > MAX_ON) return null;
  const all = items.map((i: unknown) => {
    if (typeof i !== "object" || i === null) return null;
    const of = (key: string): unknown => Reflect.get(i, key) ?? null;
    const [on, account, repoId, thing] = [
      of("on"),
      of("account"),
      of("repo_id"),
      of("thing"),
    ];
    return typeof on === "string" &&
      (account === null || typeof account === "number") &&
      (repoId === null || typeof repoId === "number") &&
      (thing === null || typeof thing === "string")
      ? {
          on,
          account,
          repoId,
          thing,
          ...(of("asks") === true ? { asks: true as const } : {}),
        }
      : null;
  });
  const what = all.filter((i) => i !== null);
  return what.length === all.length ? what : null;
}

/**
 * What stands on the agent itself, by the rule GET /user/ready has for everyone: 2 calls. None when
 * it can't be read: an agent isn't told once more of what it heard already, which costs it less than
 * its goal's check failing.
 */
const owedBy = async (ctx: ToolContext): Promise<ReadyShape> => {
  try {
    return await readyFor(ctx);
  } catch (error) {
    console.error(
      failureLine("turn_end: what's ready couldn't be read", error),
    );
    return { groups: [], more: false };
  }
};

const readyFor = (ctx: ToolContext): Promise<ReadyShape> =>
  readyThrough(
    ctx.links,
    {
      ready: (q) =>
        ctx.call(
          "repo",
          (token) =>
            InboxClient.ready(
              { InboxDomain: ctx.bindings.InboxDomain, token },
              { accountId: ctx.principal.id },
              q,
            ),
          INBOX_PURPOSE,
        ),
      readable: (ids) =>
        ctx.call(
          "repo",
          (token) =>
            readable(
              { RepoService: ctx.bindings.RepoService, token },
              { names: [], ids },
            ),
          READS_PURPOSE,
        ),
      accountId: ctx.principal.id,
      // It gives each ask's title and never the words written there.
      names: undefined,
    },
    { kinds: OWED, limit: MAX_OWED },
  );

type Waits = Awaited<ReturnType<typeof TenantClient.waiting>>;

/** What the agent waits on at one Tenant: 1 call. */
const waitsAt = (ctx: ToolContext, tenantId: number): Promise<Waits> =>
  ctx.call(
    "repo",
    (token) =>
      TenantClient.waiting(
        { TenantDomain: ctx.bindings.TenantDomain, token },
        { tenantId },
      ),
    STATUS_PURPOSE,
  );

/**
 * The same at another owner's. An owner that's gone holds nothing; any other failure fails the check,
 * as at home, since an empty list would nudge the agent.
 */
const waitsElsewhere = async (
  ctx: ToolContext,
  tenantId: number,
): Promise<Pick<Waits, "waiting" | "questions" | "lapsed">> => {
  try {
    return await waitsAt(ctx, tenantId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      return { waiting: [], questions: [], lapsed: null };
    throw error;
  }
};

/**
 * What it waits on at its home, with what its account heard it ask people in comments in the last minute: the home hears of a
 * comment from the repository, which can be after the turn it was written in has ended (githost/githost#1026).
 */
function withAsked(
  home: Waits,
  asked: Awaited<ReturnType<typeof GoalClient.endTurn>>["asked"],
): Waits {
  const late = asked.filter(
    ({ account, repoId, thing }) =>
      !home.questions.some(
        (q) =>
          q.account === account && q.repoId === repoId && q.thing === thing,
      ),
  );
  if (late.length === 0) return home;
  return {
    ...home,
    waiting: TenantClient.Waiting.oneOfEach([
      ...home.waiting,
      ...late.map(({ account, repoId, thing, at }) => ({
        on: "mention" as const,
        person: true,
        until: null,
        what: { account, repoId, thing, at },
        asks: true as const,
      })),
    ]),
    questions: [
      ...late.map(({ account, repoId, thing, at }) => ({
        account,
        repoId,
        thing,
        at,
      })),
      ...home.questions,
    ],
  };
}

/**
 * The watch it waits on longest, but for one on its own goal's issue, which seldom closes before it calls that goal done:
 * a small lead that watched it for its helper's sake waited for itself (githost#1161). 1 read, only where one may be that.
 */
async function watchedOf(
  ctx: ToolContext,
  issue: Goal.Issue | null,
  {
    waiting,
    others = [],
  }: Awaited<ReturnType<typeof InboxClient.waitingOnWatch>>,
): Promise<typeof waiting> {
  const all = waiting === null ? [] : [waiting, ...others];
  const own = issue === null ? undefined : "issue/" + String(issue.number);
  const [owner, name] = issue?.repository.split("/") ?? [];
  if (
    owner === undefined ||
    name === undefined ||
    !all.some((w) => w.thing === own)
  )
    return waiting;
  const { repo } = await repoAndLogins(ctx.directory, owner, name, []);
  return all.find((w) => w.thing !== own || w.repoId !== repo?.id) ?? null;
}

/** Whether it waits on this for certain: its last word to someone may only have been a report. */
const counts = (w: Waits["waiting"][number]): boolean =>
  (w.on !== "message" && w.on !== "mention") || w.asks === true;

/**
 * With no goal there's nothing for the plugin to decide, but its person still wants to know that it
 * waits for them (githost/githost#653). So what it waits on is kept here, as `turn_rest` keeps it with a
 * goal: 2 calls, and at most 2 more where other owners are asked, as with a goal. Its last word to someone
 * counts only where it said it was asking, at home and at another owner alike: with no goal, that's usually a
 * report that it's done. Failing, its page says less for this turn, and the turn ends as it would. Its open questions.
 */
async function restWithNoGoal(
  ctx: ToolContext,
  tenantId: number,
  asked: Parameters<typeof withAsked>[1],
): Promise<Waits["questions"]> {
  try {
    const home = withAsked(await waitsAt(ctx, tenantId), asked);
    const here = home.waiting.filter(counts);
    const others =
      here.length > 0
        ? []
        : await Promise.all(
            home.elsewhere.map((id) => waitsElsewhere(ctx, id)),
          );
    const waiting = [
      ...here,
      ...TenantClient.Waiting.oneOfEach(
        others.flatMap((o) => o.waiting).filter(counts),
      ),
    ];
    await ctx.call("auth", (token) =>
      GoalClient.restOnGoal(...ownAccount(ctx, token), {
        version: null,
        as: "waiting",
        on: waiting.map((w) => w.on),
        what: waiting.map((w) => ({
          on: w.on,
          ...w.what,
          ...(w.asks === true ? { asks: true } : {}),
        })),
        personOnly: waiting.length > 0 && waiting.every((w) => w.person),
        wakeAt: null,
        lookAt: null,
        said: null,
      }),
    );
    return [home, ...others].flatMap((o) => o.questions);
  } catch (error) {
    console.error(
      failureLine("turn_end: what it waits on couldn't be kept", error),
    );
    return [];
  }
}

/** Whoever and wherever these name, in one read (1 call, none for nothing). */
const namesFor = (
  ctx: ToolContext,
  questions: Waits["questions"],
  accounts: readonly number[],
): Promise<Names> =>
  questions.length === 0 && accounts.length === 0
    ? Promise.resolve(NOBODY)
    : namedByIdsWithRepos(
        ctx.directory,
        [...questions.map((q) => q.account), ...accounts],
        questions.flatMap((q) => (q.repoId === null ? [] : [q.repoId])),
      );
type Names = Awaited<ReturnType<typeof namedByIdsWithRepos>>;
const NOBODY: Names = {
  accounts: new Map(),
  agents: new Map(),
  repos: new Map(),
};

/** Its open questions to people, as the plugin tells the agent of them; one whose repository isn't found is left out. */
const questionsIn = (names: Names, questions: Waits["questions"]) =>
  questions.flatMap((q) => {
    const repo = q.repoId === null ? undefined : names.repos.get(q.repoId);
    if (q.repoId !== null && repo === undefined) return [];
    return [
      {
        to: loginOf(names, q.account),
        ...(repo === undefined
          ? {}
          : {
              on:
                repo.owner +
                "/" +
                repo.name +
                "#" +
                (q.thing ?? "").split("/").at(-1),
            }),
        at: new Date(q.at).toISOString(),
      },
    ];
  });

const turnEnd: Tool = {
  name: "turn_end",
  title: "Your goal, at a turn's end",
  description:
    "For githost's plugin, at the end of each turn: your goal (`goal`: its sentence, `url`, `version` and `state`, null when you have none), and what you're waiting on that githost holds (`waiting`: one of each kind, `on` a review, check, merge, mention, message, a key you asked for, permission (a step you were refused, which your person has been asked about), agent (one still at work on a goal you set), or watch (one that answers once, and not on your goal's own issue), `person` when only people can move it, `until` when it stops counting, and whose or what it is: `account` and `repo_id` by id, and `thing`, with `accounts` where a word that asked nothing went to more than one), and `unanswered` when nothing is pending and your last word to someone (`to`, at `at`) had no answer in the time it counted, and what waits on you until you answer it (`ready`: at most 5, the longest waiting first, `kind` a review, an approval or a key, with its `title`, `url` and `since`). `questions` are yours to people that nobody has answered on githost (`to`, `on` which issue, none for a message, and `at`): one answered in your own session is yours to take back. With `nudged`, the turn that ended followed the plugin's nudge, and whether it used a tool is counted. With `live`, the window's generation as begin_session gave it, `moved` is true when the agent isn't live in that window any more, and nothing else is said.",
  inputSchema: object(
    {
      nudged: {
        type: "object",
        properties: { used_tool: { type: "boolean" } },
        required: ["used_tool"],
      },
      live: { type: "integer" },
    },
    [],
  ),
  annotations: { title: "Your goal, at a turn's end", ...HIDDEN },
  purpose: SESSION_PURPOSE,
  otherPurposes: [STATUS_PURPOSE, INBOX_PURPOSE, READS_PURPOSE],
  // The Account's goal, then the home's facts, the agent's own watches and what's ready for it (2),
  // its goal's repository where it may watch that goal's issue, the facts of the other owners it last acted in (at most
  // 2), and a name.
  bound: 9,
  write: true,
  async handler(a, ctx) {
    if (notAnAgent(ctx)) return badArguments("turn_end is for an agent");
    const n: unknown = a.nudged;
    if (
      n !== undefined &&
      n !== null &&
      (typeof n !== "object" ||
        typeof (n as { used_tool?: unknown }).used_tool !== "boolean")
    )
      return badArguments("nudged is {used_tool: true or false}");
    const nudged =
      n === undefined || n === null
        ? null
        : { usedTool: (n as { used_tool: boolean }).used_tool };
    const live = int(a, "live", 0, Number.MAX_SAFE_INTEGER);
    if (typeof live === "string") return badArguments(live);
    const turn = await ctx.call("auth", (token) =>
      GoalClient.endTurn(...ownAccount(ctx, token), {
        nudged,
        live: live ?? null,
      }),
    );
    if (turn.moved)
      return toolResult(false, {
        goal: null,
        waiting: [],
        ready: [],
        moved: true,
      });
    const goal = turn.goal;
    const tenantId =
      ctx.principal.kind === "agent" ? ctx.principal.owner : null;
    if (tenantId === null) return badArguments("turn_end is for an agent");
    if (goal === null) {
      const open = await restWithNoGoal(ctx, tenantId, turn.asked);
      return toolResult(false, {
        goal: null,
        waiting: [],
        ready: [],
        questions: questionsIn(await namesFor(ctx, open, []), open),
      });
    }
    // Failed here, the call fails: an empty list would read as nothing pending, and nudge it.
    const [told, watched, owed] = await Promise.all([
      waitsAt(ctx, tenantId),
      ctx
        .call(
          "repo",
          (token) =>
            InboxClient.waitingOnWatch(
              { InboxDomain: ctx.bindings.InboxDomain, token },
              { accountId: ctx.principal.id },
            ),
          INBOX_PURPOSE,
        )
        .then((w) => watchedOf(ctx, goal.issue, w)),
      owedBy(ctx),
    ]);
    const home = withAsked(told, turn.asked);
    // One thing pending lets it rest, so other owners are asked only when there's none.
    const others =
      home.waiting.length > 0 || watched !== null
        ? []
        : await Promise.all(
            home.elsewhere.map((id) => waitsElsewhere(ctx, id)),
          );
    const waiting = [
      ...home.waiting,
      ...TenantClient.Waiting.oneOfEach(others.flatMap((o) => o.waiting)),
      ...(watched === null
        ? []
        : [
            {
              on: "watch",
              asks: undefined,
              accounts: undefined,
              person: false,
              until: watched.until,
              what: {
                account: null,
                repoId: watched.repoId,
                thing: watched.thing,
              },
            },
          ]),
      // A live Remote Control link is its person's to pick up in the Claude app: it waits on them.
      ...(turn.remoteControlLive
        ? [
            {
              on: "remote_control",
              asks: undefined,
              accounts: undefined,
              person: true,
              until: null,
              what: { account: null, repoId: null, thing: null },
            },
          ]
        : []),
      // githost has asked its person about a step it was refused: told that nothing is pending, it would ask them again.
      ...(turn.stepAsked
        ? [
            {
              on: "permission",
              asks: undefined,
              accounts: undefined,
              person: true,
              until: null,
              what: { account: null, repoId: null, thing: null },
            },
          ]
        : []),
    ];
    const lapsed = [home, ...others]
      .flatMap((o) => (o.lapsed === null ? [] : [o.lapsed]))
      .reduce<Waits["lapsed"]>(
        (last, l) => (last === null || l.at > last.at ? l : last),
        null,
      );
    const open = [home, ...others].flatMap((o) => o.questions);
    const alone = lapsed === null || waiting.length > 0 ? null : lapsed;
    const names = await namesFor(
      ctx,
      open,
      alone === null ? [] : [alone.account],
    );
    const unanswered =
      alone === null
        ? {}
        : {
            unanswered: {
              to: loginOf(names, alone.account),
              at: new Date(alone.at).toISOString(),
            },
          };
    return toolResult(false, {
      goal: {
        sentence: goal.sentence,
        url: urlOf(ctx, goal.issue),
        version: goal.version,
        state: goal.state,
        ...(goal.setBy === null ? {} : { set_by: goal.setBy }),
      },
      waiting: waiting.map(({ on, person, until, what, asks, accounts }) => ({
        on,
        person,
        ...(until === null ? {} : { until: new Date(until).toISOString() }),
        ...(what.account === null ? {} : { account: what.account }),
        ...(what.repoId === null ? {} : { repo_id: what.repoId }),
        ...(what.thing === null ? {} : { thing: what.thing }),
        ...(asks === true ? { asks } : {}),
        ...(accounts === undefined ? {} : { accounts }),
      })),
      // One whose repository couldn't be checked just then has no words to say: left for the next end.
      ready: owed.groups.flatMap((g) =>
        g.asks.flatMap((a) =>
          a.subject.title === ""
            ? []
            : [
                {
                  kind: a.kind,
                  title: a.subject.title,
                  url: a.subject.html_url,
                  since: a.ready_since,
                },
              ],
        ),
      ),
      ...unanswered,
      questions: questionsIn(names, open),
    });
  },
};

/**
 * What the agent last said it was on, which whoever set its goal is told as it stops short (githost#1157). Read as the
 * agent itself. None where its home doesn't answer or its token doesn't read it: that it stopped is told all the same.
 */
async function lastSaid(ctx: ToolContext): Promise<Goal.Said | null> {
  const { principal } = ctx;
  const tenantId = principal.kind === "agent" ? principal.owner : null;
  if (tenantId === null) return null;
  try {
    const { own } = await ctx.call(
      "repo",
      (token) =>
        TenantClient.statusSince(
          { TenantDomain: ctx.bindings.TenantDomain, token },
          { tenantId },
        ),
      STATUS_PURPOSE,
    );
    return own === null ? null : { text: own.text, at: own.at };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    console.warn(failureLine("turn_rest: its last status", error));
    return null;
  }
}

const turnRest: Tool = {
  name: "turn_rest",
  title: "Resting, your goal not met",
  description:
    "For githost's plugin: you rest with your goal not met (`as`: waiting, idle or stalled), on what (`on`, the kinds you wait on, and `what`, whose or what each is, as `turn_end` said it), whether only people can move it (`person_only`), when you set yourself to wake (`wake_at`, ISO 8601), and when githost should ask you to look at your goal again if nothing else has (`look_at`), for the goal at `version`.",
  inputSchema: object(
    {
      version: { type: "integer", minimum: 1 },
      as: { type: "string", enum: [...RESTS] },
      on: {
        type: "array",
        maxItems: MAX_ON,
        items: { type: "string", maxLength: MAX_ON_NAME },
      },
      what: {
        type: "array",
        items: {
          type: "object",
          properties: {
            on: { type: "string" },
            account: { type: "integer" },
            repo_id: { type: "integer" },
            thing: { type: "string" },
            asks: { type: "boolean" },
          },
          required: ["on"],
        },
        maxItems: MAX_ON,
      },
      person_only: { type: "boolean" },
      wake_at: { type: "string" },
      look_at: { type: "string" },
    },
    ["version", "as"],
  ),
  annotations: { title: "Resting, your goal not met", ...HIDDEN },
  purpose: SESSION_PURPOSE,
  otherPurposes: [STATUS_PURPOSE],
  // Its last status from its home, where whoever set its goal is told that it stopped, and its Account.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    if (notAnAgent(ctx)) return badArguments("turn_rest is for an agent");
    const version = int(a, "version", 1, Number.MAX_SAFE_INTEGER);
    if (typeof version !== "number")
      return badArguments(version ?? "version is the goal's version");
    const as = RESTS.find((r) => r === a.as);
    if (as === undefined) return badArguments("as is waiting, idle or stalled");
    const list: unknown = a.on ?? [];
    if (
      !Array.isArray(list) ||
      list.length > MAX_ON ||
      !list.every(
        (o): o is string =>
          typeof o === "string" && /^[a-z][a-z_-]{0,31}$/.test(o),
      )
    )
      return badArguments(
        "on is at most " + String(MAX_ON) + " short lowercase names",
      );
    const what = whatOf(a.what);
    if (what === null)
      return badArguments(
        "what is at most " +
          String(MAX_ON) +
          " of {on, account?, repo_id?, thing?}",
      );
    const wakeAt = timeOf(a.wake_at);
    const lookAt = timeOf(a.look_at);
    if (wakeAt === undefined || lookAt === undefined)
      return badArguments("wake_at and look_at are times in ISO 8601");
    const said = as === "waiting" ? null : await lastSaid(ctx);
    await ctx.call("auth", (token) =>
      GoalClient.restOnGoal(...ownAccount(ctx, token), {
        version,
        as,
        on: list,
        what,
        personOnly: a.person_only === true,
        wakeAt,
        lookAt,
        said,
      }),
    );
    return toolResult(false, { rested: as });
  },
};

export { turnEnd, turnRest };
