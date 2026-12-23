// A hook's `$.start`: the agent its matcher names, asked of auth (docs/using/mods.md "Start an
// agent"). The repository never calls auth, so the start goes by Workers Queue, `githost-mod-start`,
// and auth answers on POST /push-hooks/start-answer.
//
// Before anything is queued, in the transaction that records the run and with no call (`planStart`):
// the act was a writer's, register.ts was landed with a credential that could start an agent by hand
// (PushHooksLanding.cannotStart), and the hook is under STARTS_PER_HOUR here. Then
// `pushhooks/start`, its own message: the agent's and the repository owner's logins (directory 2),
// and the send (1). auth checks the rest at the agent: whoever landed the file could start it by
// hand, it has a budget with some left, and nobody stopped it. Its answer is recorded on the run once,
// however often it comes. One that has a session already isn't started: it's told the hook's words
// (`Words`, kept with the start until its answer), as a notice of the hook's (pushhooks-effects.ts).
//
// A matcher may name no agent but where to find one: `start: {assignee: globs}` or `{reviewer: globs}`
// (docs/contributing/mods.md, "Starting and waking agents"). Then `planStart` reads the subject's
// assignees or requested reviewers, with who assigned or asked for each and what they were here as
// then, from this repository's own tables; `receiveStart` names them in the same two directory calls
// and picks the one agent the globs match that a writer other than itself chose. auth then refuses
// it if its own chain chose it.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { type StartPick, startGlobMatches } from "@githost/hooks/types";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { againAt, messageOf, TRIES } from "./pushhooks-events.ts";
import type { After } from "./pushhooks-after.ts";
import * as PushHooksEffects from "./pushhooks-effects.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";

/** The most agents one hook starts in a repository in an hour: what keeps a mod from running away with itself. */
const STARTS_PER_HOUR = 10;
const HOUR_MS = 3_600_000;

/** Someone the event's subject names, as its row keeps them: assigned, or asked to review. */
interface Candidate {
  readonly id: number;
  /** The act that chose them; Acts.NOBODY where githost doesn't know who did. */
  readonly act: Acts.Id;
}

/** A start whose agent the event names (StartPick): what `receiveStart` picks from. */
interface Pick {
  readonly by: "assignee" | "reviewer";
  readonly globs: readonly string[];
  /** The one `$.start({agent})` chose; null: the only one there is. */
  readonly agent: string | null;
  /** The issue's or pull request's number. */
  readonly number: number;
  readonly candidates: readonly Candidate[];
}

/** One hook's start, off the transaction that recorded its run. */
interface StartMessage {
  readonly type: "pushhooks/start";
  readonly run: number;
  readonly hook: string;
  /** The agent's login, as the hook's matcher names it (owner/agent); for a pick, "an agent". */
  readonly agent: string;
  /** Present when the matcher names where to find the agent instead of the agent. */
  readonly pick?: Pick;
  readonly goal: number | null;
  readonly message: string;
  readonly cause: Inbound.ModStartMessage["cause"];
  /** The act that landed register.ts. */
  readonly landing: Acts.Id;
  readonly at: number;
  readonly attempt: number;
}

/** What one hook asked to start, as the run recorded it. */
interface StartAsk {
  readonly run: number;
  readonly hook: string;
  /** The hook's matcher's `start`; undefined when it has none, which the check has refused already. */
  readonly start: string | StartPick | undefined;
  /** `$.start({agent})`: which of the agents a StartPick finds; undefined: the only one. */
  readonly agent?: string | undefined;
  readonly goal: number | null;
  readonly message: string;
}

/** What a start asked for, as an agent already at work is told it. */
interface Words {
  readonly from: Omit<
    After,
    "quiet" | "build" | "cause" | "standing" | "sender" | "brought"
  >;
  readonly goal: number | null;
  readonly message: string;
  /** It was about a pull request from a fork. */
  readonly fork: boolean;
}

/**
 * The answer's body: auth's, once it has checked at the agent. Both `session` and `why`: that session
 * was its own already, and nothing started.
 */
interface StartAnswer {
  readonly key: string;
  /** The session started; null when it was refused. */
  readonly session: string | null;
  /** Why it was refused, a sentence the run shows; null when started. */
  readonly why: string | null;
}

/** What auth knows a start by, and answers it with. */
const keyOf = (repoId: number, run: number): string =>
  `r${String(repoId)}.${String(run)}`;

/** The run a key names here; undefined: not one of this repository's. */
function runOf(repoId: number, key: string): number | undefined {
  const run = Number(key.slice(key.indexOf(".") + 1));
  return Number.isSafeInteger(run) && keyOf(repoId, run) === key
    ? run
    : undefined;
}

/**
 * A start's first checks, inside the transaction that records the run: refused on the run in words,
 * else counted and queued. A refusal is noted first on the run, which keeps its outcome, what it
 * logged and its other effects: the hook did what it should, and something it asked for wasn't done. Only a
 * start githost couldn't get an answer to fails the run. `cause` is null for a push, whose run has none of its own.
 */
function planStart(
  context: Repo.Context,
  ask: StartAsk,
  act: Omit<After, "quiet" | "build">,
  now: number,
): void {
  const { sql } = context;
  const got = startOf(context, ask, act, now);
  if ("why" in got) {
    PushHooksSql.headRun(
      sql,
      ask.run,
      `didn't start ${namedBy(ask.start)}: ${got.why}`,
    );
    return;
  }
  const { start, words } = got;
  PushHooksSql.insertStart(
    sql,
    {
      hook: ask.hook,
      run: ask.run,
      agent: start.agent,
      words: JSON.stringify(words),
    },
    now,
  );
  QueueSql.enqueue<StartMessage>(
    sql,
    { type: "pushhooks/start", run: ask.run, ...start, attempt: 1 },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/** Whom a matcher's `start` names, as a run says it. */
const namedBy = (start: StartAsk["start"]): string =>
  typeof start === "string" ? start : "an agent";

/** A start as it's queued, before it's any run's. */
type Asked = Omit<StartMessage, "type" | "attempt" | "run">;

/** What planStart queues for a start, or why it's refused: reads alone, and no call. */
function startOf(
  context: Repo.Context,
  ask: Omit<StartAsk, "run">,
  act: Omit<After, "quiet" | "build">,
  now: number,
): { readonly start: Asked; readonly words: Words } | { readonly why: string } {
  const { sql, entity } = context;
  const { landing } = act;
  const named = namedBy(ask.start);
  const refuse = (why: string): { readonly why: string } => ({ why });
  if (ask.start === undefined) return refuse("its matcher names no agent");
  if (act.standing !== "writer")
    return refuse(
      `${act.sender} can't push here, and only someone who can sets off a start`,
    );
  const cannot = PushHooksLanding.cannotStart(ActsSql.select(sql, landing));
  if (cannot !== null) return refuse(cannot);
  const { subject } = act.cause;
  const number = /^[1-9][0-9]*$/.test(subject.id) ? Number(subject.id) : null;
  const onPull = subject.type === "pull_request" && number !== null;
  let pick: Pick | undefined;
  if (typeof ask.start !== "string") {
    const by = "assignee" in ask.start ? "assignee" : "reviewer";
    const globs =
      "assignee" in ask.start ? ask.start.assignee : ask.start.reviewer;
    if (number === null || (subject.type !== "issue" && !onPull))
      return refuse(
        `start: {${by}} takes its agent from an issue or a pull request, and this was about ${subject.type} ${subject.id}`,
      );
    if (by === "reviewer" && !onPull)
      return refuse(
        `#${String(number)} is an issue, and only a pull request has review requests`,
      );
    pick = {
      by,
      globs,
      agent: ask.agent ?? null,
      number,
      candidates:
        by === "reviewer"
          ? PullsSql.selectRequested(sql, number).map((r) => ({
              id: r.accountId,
              act: r.act,
            }))
          : IssuesSql.selectAssigned(sql, number).map((a) => ({
              id: a.accountId,
              act: a.act,
            })),
    };
  }
  if (PushHooksSql.startsSince(sql, ask.hook, now - HOUR_MS) >= STARTS_PER_HOUR)
    return refuse(
      `a hook starts at most ${String(STARTS_PER_HOUR)} agents an hour here`,
    );
  // A fork's pull request is said so in the line githost writes above the hook's words.
  const head = onPull ? PullsSql.selectRow(sql, number)?.headRepoId : undefined;
  const fork = head !== undefined && head !== entity.repoId;
  const words: Words = {
    goal: ask.goal,
    message: ask.message,
    fork,
    from: {
      url: act.url,
      credit: act.credit,
      mod: act.mod,
      landing,
      by: act.by,
    },
  };
  return {
    words,
    start: {
      hook: ask.hook,
      agent: named,
      ...(pick === undefined ? {} : { pick }),
      goal: ask.goal,
      message: ask.message,
      cause: {
        ...act.cause,
        brought: act.brought,
        ...(fork ? { fork: true } : {}),
      },
      landing,
      at: now,
    },
  };
}

/** Where a start goes: the port's, else the queue auth consumes. */
function sender(context: Repo.Context): {
  readonly send: Repo.StartsPort["send"];
} {
  return (
    context.ports.starts ?? {
      async send(message) {
        await context.env.ModStartQueue.send(message);
      },
    }
  );
}

/** A candidate named: by id and login, once the directory has said both. */
interface Named {
  readonly id: number;
  readonly login: string;
  readonly by: Acts.Def;
}

/**
 * The agent a pick starts, or why none: of the candidates, the agents the globs match; of those, the
 * ones a writer chose who isn't the agent itself. `$.start({agent})` chooses among several.
 */
function picked(
  p: Pick,
  named: readonly Named[],
  loginOf: (id: number) => string,
): Named | { readonly why: string } {
  const n = `#${String(p.number)}`;
  const set = p.globs.join(", ");
  const matched = named.filter(
    (c) =>
      c.login.includes("/") &&
      p.globs.some((g) => startGlobMatches(g, c.login)),
  );
  const assigned = p.by === "assignee";
  if (matched.length === 0)
    return {
      why: assigned
        ? `no agent matching ${set} is assigned to ${n}`
        : `no agent matching ${set} is asked to review ${n}`,
    };
  /** Why `c` doesn't count, or null when it does. */
  const why = (c: Named): string | null => {
    if (c.by.accountId === null)
      return assigned
        ? `githost doesn't know who assigned ${c.login} to ${n}: assign it again`
        : `githost doesn't know who asked ${c.login} to review ${n}: ask again`;
    if (c.by.accountId === c.id)
      return `${c.login} ${assigned ? "assigned itself" : "asked itself to review"}, and a mod doesn't start an agent that picked itself`;
    if (Acts.standingOf(c.by) !== "writer")
      return `${c.login} was ${assigned ? "assigned" : "asked to review"} by ${loginOf(c.by.accountId)}, who can't push here, and only someone who can picks the agent a mod starts`;
    return null;
  };
  if (p.agent !== null) {
    const chosen = matched.find(
      (c) => c.login.toLowerCase() === p.agent?.toLowerCase(),
    );
    if (chosen === undefined)
      return {
        why: `${p.agent} isn't an agent matching ${set} ${assigned ? "assigned to" : "asked to review"} ${n}`,
      };
    const no = why(chosen);
    return no === null ? chosen : { why: no };
  }
  const counted = matched.filter((c) => why(c) === null);
  const [only] = counted;
  if (only !== undefined && counted.length === 1) return only;
  if (counted.length > 1)
    return {
      why: `more than one agent matching ${set} is ${assigned ? "assigned to" : "asked to review"} ${n} (${counted.map((c) => c.login).join(", ")}): say which with $.start({agent})`,
    };
  return { why: matched.map((c) => why(c)).join("; ") };
}

/** Whom a start is of, once named, and who's behind it; or why it's of nobody. */
type Whom =
  | {
      readonly agentId: number;
      readonly agent: string;
      readonly picker: Inbound.ModStartPerson | undefined;
      readonly owner: string;
      /** Undefined: whoever put register.ts in place no longer has an account. */
      readonly lander: Inbound.ModStartPerson | undefined;
    }
  | {
      readonly why: string;
      /** The reason tells of the agent itself, so it's only for who could start it. */
      readonly about: boolean;
    };

/**
 * The directory's two calls for a start: the named agent's login to its id, then ids to logins (the owner,
 * whoever landed the file, and the candidates and who chose them). Throws when one fails.
 */
async function whomOf(
  context: Repo.Context,
  m: Asked,
): Promise<Whom> {
  const { sql, entity } = context;
  const { pick } = m;
  const ids =
    pick === undefined
      ? await context.ports.directory.ids([m.agent.toLowerCase()])
      : new Map<string, number>();
  const landerId = ActsSql.select(sql, m.landing).accountId;
  const acts = ActsSql.selectMany(
    sql,
    (pick?.candidates ?? []).map((c) => c.act),
  );
  const candidates = (pick?.candidates ?? []).map(({ id, act }) => ({
    id,
    by: acts.get(act) ?? Acts.nobody,
  }));
  const logins = await context.ports.directory.logins([
    ...new Set([
      entity.ownerId,
      ...(landerId === null ? [] : [landerId]),
      ...candidates.flatMap(({ id, by }) =>
        by.accountId === null ? [id] : [id, by.accountId],
      ),
    ]),
  ]);
  const owner = logins.get(entity.ownerId);
  if (owner === undefined)
    throw new Error("the repository's owner has no login");
  const landed = landerId === null ? undefined : logins.get(landerId);
  const lander: Inbound.ModStartPerson | undefined =
    landerId === null || landed === undefined
      ? undefined
      : {
          id: landerId,
          kind: landed.includes("/") ? "agent" : "user",
          login: landed,
        };
  if (pick === undefined) {
    const id = ids.get(m.agent.toLowerCase());
    return id === undefined
      ? { why: "there's no such agent", about: true }
      : { agentId: id, agent: m.agent, picker: undefined, owner, lander };
  }
  const got = picked(
    pick,
    candidates.flatMap((c) => {
      const login = logins.get(c.id);
      return login === undefined ? [] : [{ ...c, login }];
    }),
    (id) => logins.get(id) ?? "someone githost no longer knows",
  );
  if ("why" in got) return { why: got.why, about: false };
  return {
    agentId: got.id,
    agent: got.login,
    picker:
      got.by.accountId === null
        ? undefined
        : {
            id: got.by.accountId,
            kind: Acts.kindOf(got.by),
            login: logins.get(got.by.accountId) ?? "",
          },
    owner,
    lander,
  };
}

/** pushhooks/start: the agent's id and the repository's owner/name, then the start, to auth. */
async function receiveStart(
  access: Repo.ContextAccess,
  m: StartMessage,
): Promise<void> {
  const { context } = access;
  const { sql, entity } = context;
  const key = keyOf(entity.repoId, m.run);
  /**
   * Refused here: answered, so auth's late answer changes nothing, and said on the run. `about`: the
   * reason tells of the agent itself, so the run names it and keeps why apart (refuseStart).
   */
  const refuse = (agent: string, why: string, about = false): void =>
    context.storage.transactionSync(() => {
      PushHooksSql.answerStart(sql, m.run, Date.now());
      if (about) PushHooksSql.refuseStart(sql, m.run, agent, why);
      else PushHooksSql.headRun(sql, m.run, `didn't start ${agent}: ${why}`);
      QueueSql.finish(sql);
    });
  try {
    const got = await whomOf(context, m);
    if ("why" in got) return refuse(m.agent, got.why, got.about);
    const { agentId, agent, picker, owner, lander } = got;
    if (m.pick !== undefined)
      context.storage.transactionSync(() => {
        PushHooksSql.setStartAgent(sql, m, agent);
      });
    if (lander === undefined)
      return refuse(
        agent,
        "whoever put register.ts in place no longer has an account",
      );
    await sender(context).send({
      kind: "mod-start",
      key,
      agentId,
      repo: {
        repoId: entity.repoId,
        tenantId: entity.tenantId,
        name: `${owner}/${entity.name}`,
      },
      run: m.run,
      hook: m.hook,
      lander,
      ...(picker === undefined ? {} : { picker }),
      goal: m.goal,
      message: m.message,
      cause: m.cause,
      at: m.at,
    });
  } catch (error) {
    context.storage.transactionSync(() => {
      if (m.attempt < TRIES)
        QueueSql.enqueue<StartMessage>(
          sql,
          { ...m, attempt: m.attempt + 1 },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: againAt(m.attempt),
            failing: true,
          },
        );
      else {
        PushHooksSql.answerStart(sql, m.run, Date.now());
        PushHooksSql.failRun(
          sql,
          m.run,
          `didn't start ${m.agent}: failed after ${String(TRIES)} tries: ${messageOf(error)}`,
        );
      }
      QueueSql.finish(sql);
    });
  }
}

/** POST /push-hooks/start-answer: auth's answer, on the run, once per key; a repeat changes nothing. */
function answerStart(
  context: Repo.Context,
  answer: StartAnswer,
  now: number,
): void {
  const { sql, entity } = context;
  const run = runOf(entity.repoId, answer.key);
  if (run === undefined) return;
  context.storage.transactionSync(() => {
    const asked = PushHooksSql.answerStart(sql, run, now);
    if (asked === undefined) return;
    const { agent } = asked;
    if (answer.session !== null && answer.why !== null && asked.words !== null)
      return tell(sql, asked, JSON.parse(asked.words) as Words, now);
    // Accepted, not yet running: its guide is read and its runner's job queued after (auth's 202).
    if (answer.session !== null && answer.why === null)
      PushHooksSql.noteRun(
        sql,
        run,
        `asked githost to start ${agent} (session ${answer.session})`,
      );
    else
      PushHooksSql.refuseStart(
        sql,
        run,
        agent,
        answer.why ?? "auth refused it",
      );
  });
}

/**
 * An agent that has a session is told what the hook would have started it with, and keeps its goal: a
 * thread of its own for each run, since a later notice in one takes the earlier one's place.
 */
function tell(
  sql: Repo.Context["sql"],
  { hook, run, agent }: { hook: string; run: number; agent: string },
  { goal, message, fork, from }: Words,
  now: number,
): void {
  const about = goal === null ? "" : ` on ${from.mod.repo}#${String(goal)}`;
  PushHooksEffects.askEffects(
    sql,
    {
      ...from,
      run,
      hook,
      effects: [
        {
          kind: "notify",
          to: [agent],
          key: `start.${String(run)}`,
          text: `This would have started you${about}, but you were already at work, so your goal is still the one you had${fork ? ", and it's about a fork's pull request" : ""}\n\n${message}`,
        },
      ],
      // An agent whose own act asked is told too, since it's work, but isn't woken for it (wakesOf).
      quiet: null,
      told: agent,
    },
    null,
    now,
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The answer's body, or null when it isn't one. */
function parseAnswer(body: unknown): StartAnswer | null {
  if (!isRecord(body)) return null;
  const { key, session, why } = body;
  if (typeof key !== "string" || key.length > 100) return null;
  if (session !== null && typeof session !== "string") return null;
  if (why !== null && typeof why !== "string") return null;
  if (session === null && why === null) return null;
  return { key, session, why: why === null ? null : why.slice(0, 500) };
}

const startPolicies: Queue.Policies<StartMessage> = {
  "pushhooks/start": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A hook's start, off the transaction that recorded its run: the agent's and the owner's logins, then the start on githost-mod-start for auth to check at the agent. Schedules its own retry, and marks the run after the last; never throws.",
    // The directory 2, the queue 1.
    cost: 3,
    rows: { read: 60, written: 15 },
  },
};

export type { Candidate, Pick, StartAnswer, StartAsk, StartMessage };
export {
  answerStart,
  parseAnswer,
  planStart,
  receiveStart,
  STARTS_PER_HOUR,
  startOf,
  startPolicies as policies,
  whomOf,
};
