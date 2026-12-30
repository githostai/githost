// The goal aspect's ops, at an agent's own object: who may set its goal and who may call it, the
// claim between them, and who hears each. A set or a call is told to the agent through its live
// session's goal, which follows this one (session-ops.ts followGoal); a claim goes to whoever set the
// goal, as the agent's message, so it wakes them and passes to their heir if they've retired.
//
// Whether a goal is met is its supervisor's to say, never worked out from what landed.
import { failureLine } from "@githost/lib/failure-line";
import * as AuditSql from "@githost/lib/audit-sql";
import { isAgentId, repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "@githost/repo/inbox";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import { agentPage } from "../account/names.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as BudgetLowOps from "../budget/budget-low-ops.ts";
import * as MachineSql from "../machine/machine-sql.ts";
import * as Permission from "../question/permission.ts";
import * as PermissionOps from "../question/permission-ops.ts";
import * as PermissionSql from "../question/permission-sql.ts";
import * as GoalRepoOps from "../session/goal-repo-ops.ts";
import * as Session from "../session/session.ts";
import * as SessionSql from "../session/session-sql.ts";
import { goalAs, type Reading, readingOf } from "../session/reading.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as TellingOps from "../session/telling-ops.ts";
import * as StopOps from "../stop/stop-ops.ts";
import { signService } from "../sign.ts";
import * as AskerOps from "./asker-ops.ts";
import type * as GoalActor from "./goal-actor.ts";
import * as Goal from "./goal.ts";
import * as GoalIssueOps from "./goal-issue-ops.ts";
import * as GoalSql from "./goal-sql.ts";
import * as GoalToldOps from "./goal-told-ops.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });
const conflict = (type: string, message: string): HttpError =>
  new HttpError({ status: 409, type, message });
const noGoal = (): HttpError =>
  conflict("no-goal", "It has no goal now: set one first");

// ---- Bodies

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** PUT /goal's body. */
function parseSetBody(body: unknown): Goal.SetBody {
  if (!isRecord(body)) throw invalid("goal: the goal, or null to clear it");
  if (body.goal === null) return { goal: null };
  if (!isRecord(body.goal))
    throw invalid("goal: {sentence, body?, issue?}, or null to clear it");
  const { sentence, body: brief, issue } = body.goal;
  if (
    typeof sentence !== "string" ||
    sentence.trim() === "" ||
    sentence.length > Goal.MAX_SENTENCE
  )
    throw invalid(
      "sentence: what the goal is, at most " +
        String(Goal.MAX_SENTENCE) +
        " characters; the rest goes in body",
    );
  const text = brief ?? "";
  if (
    typeof text !== "string" ||
    new TextEncoder().encode(text).length > Goal.MAX_BODY
  )
    throw invalid("body: Markdown, at most 64 KB");
  return {
    goal: {
      sentence: sentence.trim(),
      body: text,
      issue: parseIssue(issue ?? null),
    },
  };
}

function parseIssue(value: unknown): Goal.Issue | null {
  if (value === null) return null;
  const { repository, ...at } = isRecord(value) ? value : {};
  // A session's goal names the same places, so one reader judges both.
  const read = Session.readGoal({ repo: repository, ...at });
  const issue = read === undefined ? null : Goal.ofSession(read, null).issue;
  if (issue === null)
    throw invalid('issue: {"repository": "owner/name", "number"}, or null');
  return issue;
}

function parseVersion(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw invalid("version: the goal's version this is about");
  return value;
}

/** POST /goal/claim's body. */
function parseClaimBody(body: unknown): Goal.ClaimBody {
  const list = isRecord(body) ? (body.evidence ?? []) : undefined;
  const said =
    "evidence: at most " +
    String(Goal.MAX_EVIDENCE) +
    ", each {kind: " +
    Goal.EVIDENCE_KINDS.join(" | ") +
    ", ref}";
  if (
    !isRecord(body) ||
    !Array.isArray(list) ||
    list.length > Goal.MAX_EVIDENCE
  )
    throw invalid(said);
  const items: readonly unknown[] = list;
  return {
    evidence: items.map((e) => {
      const kind = Goal.EVIDENCE_KINDS.find((k) => isRecord(e) && k === e.kind);
      const ref = isRecord(e) ? e.ref : undefined;
      if (
        kind === undefined ||
        typeof ref !== "string" ||
        ref.trim() === "" ||
        ref.length > Goal.MAX_EVIDENCE_REF
      )
        throw invalid(said);
      return { kind, ref: ref.trim() };
    }),
    version: parseVersion(body.version),
  };
}

const noReason =
  "reason: why, in at most " + String(Goal.MAX_REASON) + " characters";

/** POST /goal/calls's body. A done may say nothing here: whether it must is by who calls it (call). */
function parseCallBody(body: unknown): Goal.CallBody {
  const { verdict, reason, version, questions } = isRecord(body) ? body : {};
  if (verdict !== "done" && verdict !== "not_yet")
    throw invalid("verdict: done or not_yet");
  if (
    typeof reason !== "string" ||
    (reason.trim() === "" && verdict !== "done") ||
    reason.length > Goal.MAX_REASON
  )
    throw invalid(noReason);
  const named: unknown = questions ?? [];
  const ids: readonly unknown[] = Array.isArray(named) ? named : [null];
  if (
    ids.length > Permission.MAX_OPEN ||
    !ids.every((id): id is string => typeof id === "string")
  )
    throw invalid(
      "questions: the ids of at most " +
        String(Permission.MAX_OPEN) +
        " of its open questions, which done ends",
    );
  return {
    verdict,
    reason: reason.trim(),
    version: parseVersion(version),
    questions: ids,
  };
}

/** POST /goal/turn's body. */
function parseTurnBody(body: unknown): Goal.TurnBody {
  const nudged = isRecord(body) ? (body.nudged ?? null) : undefined;
  const live: unknown = isRecord(body) ? (body.live ?? null) : null;
  if (live !== null && (typeof live !== "number" || !Number.isInteger(live)))
    throw invalid("live: the window's generation, a whole number");
  if (nudged === null) return { nudged, live };
  if (!isRecord(nudged) || typeof nudged.usedTool !== "boolean")
    throw invalid("nudged: {usedTool}, when the turn followed a nudge");
  return { nudged: { usedTool: nudged.usedTool }, live };
}

/** POST /goal/rest's body. */
function parseRestBody(body: unknown): Goal.RestBody {
  const { as, on, what, personOnly, wakeAt, lookAt, version, said } = isRecord(
    body,
  )
    ? body
    : {};
  const of = parseVersion(version);
  if (as !== "waiting" && as !== "idle" && as !== "stalled")
    throw invalid("as: waiting, idle or stalled");
  // Idle and stalled are said of a goal. With none, it can only be waiting.
  if (of === null && as !== "waiting")
    throw invalid("version: the goal's version it rested on");
  // Kinds as the plugin names them; one a later plugin adds is still something it waits on.
  const listed: unknown = on ?? [];
  const items: readonly unknown[] = Array.isArray(listed) ? listed : [null];
  if (
    items.length > Session.MAX_REST_ON ||
    !items.every(
      (k): k is string => typeof k === "string" && /^[a-z_]{1,32}$/.test(k),
    )
  )
    throw invalid(
      "on: at most " +
        String(Session.MAX_REST_ON) +
        " kinds, such as review or check",
    );
  const kinds = [...new Set(items)];
  return {
    as,
    on: kinds,
    what: parseWhat(what),
    personOnly: personOnly === true,
    wakeAt: parseTime(wakeAt, "wakeAt: when to wake it, in ms"),
    lookAt: parseTime(lookAt, "lookAt: when to ask it to look again, in ms"),
    version: of,
    said: parseSaid(said),
  };
}

/** A status it was said to have: none where there isn't one, or it's not that shape, since a rest counts without. */
const parseSaid = (said: unknown): Goal.Said | null =>
  isRecord(said) &&
  typeof said.text === "string" &&
  said.text.trim() !== "" &&
  typeof said.at === "number"
    ? { text: said.text, at: said.at }
    : null;

/** POST /goal/asked's body. */
function parseAskedBody(body: unknown): Goal.AskedBody {
  const { what, at, asks } = isRecord(body) ? body : {};
  const all = parseWhat(what);
  const when = parseTime(at, "at: when it was written, in ms");
  const asked = all.flatMap(({ on, account, repoId, thing }) =>
    account === null ? [] : [{ on, account, repoId, thing }],
  );
  if (when === null || asked.length === 0 || asked.length !== all.length)
    throw invalid("what: whom it asked, each with an account, and at: when");
  if (typeof asks !== "boolean")
    throw invalid("asks: true, or false for a question taken back");
  return { what: asked, asks, at: when };
}

/** POST /goal/pull's body. */
function parsePullBody(body: unknown): Goal.PullBody {
  const message: unknown = isRecord(body)
    ? { ...body, kind: "pull", agentId: 1 }
    : body;
  if (!Inbound.isWakeQueueMessage(message) || message.kind !== "pull")
    throw invalid(
      "{what: merged | landed | changes, by, repoId, repo: owner/name, number, at}",
    );
  const { what, by, repoId, repo, number, at } = message;
  return { what, by, repoId, repo, number, at };
}

const isAskedOf = (v: unknown): v is readonly Goal.AskedOf[] =>
  Array.isArray(v) &&
  v.length <= Inbound.WAKE_WROTE &&
  v.every(
    (a) =>
      isRecord(a) &&
      Number.isSafeInteger(a["by"]) &&
      Number.isSafeInteger(a["at"]) &&
      (a["waits"] === undefined || a["waits"] === true),
  );

/** POST /goal/answered's body. */
function parseAnsweredBody(body: unknown): Goal.AnsweredBody {
  const { wrote, asked, goalAt } = isRecord(body) ? body : {};
  if (!Inbound.isWakeWrote(wrote))
    throw invalid("wrote: at most 20 of {by, at, on}");
  const askers: unknown = asked ?? [];
  if (!isAskedOf(askers)) throw invalid("asked: at most 20 of {by, at}");
  return {
    wrote,
    asked: askers,
    goalAt: parseTime(goalAt, "goalAt: when, in ms"),
  };
}

function parseWhat(what: unknown): Session.RestOn[] {
  const items: unknown = what ?? [];
  const id = (x: unknown): x is number | null =>
    x === null || (typeof x === "number" && Number.isSafeInteger(x) && x > 0);
  if (!Array.isArray(items) || items.length > Session.MAX_REST_ON)
    throw invalid("what: at most " + String(Session.MAX_REST_ON));
  return items.map((w: unknown) => {
    const { on, account, repoId, thing, asks } = isRecord(w) ? w : {};
    if (
      typeof on !== "string" ||
      !/^[a-z_-]{1,32}$/.test(on) ||
      !id(account) ||
      !id(repoId) ||
      (thing !== null &&
        (typeof thing !== "string" ||
          // A key's ask is an account's or a repository's: key/a5.3, key/r12.3 (repo's waiting.ts).
          !/^(?:[a-z]{1,16}\/\w{1,64}|key\/[ar]\d{1,16}\.\d{1,16})$/.test(
            thing,
          )))
    )
      throw invalid("what: {on, account, repoId, thing}");
    return { on, account, repoId, thing, ...(asks === true ? { asks } : {}) };
  });
}

function parseTime(at: unknown, says: string): number | null {
  if (at === undefined || at === null) return null;
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0)
    throw invalid(says);
  return at;
}

// ---- Who may call it

function chainOf(context: Account.Context): readonly number[] {
  return (
    AgentsSql.selectTree(context.sql, context.entity.accountId)?.chain ?? []
  );
}

/**
 * Whether `id`, who may run the agent, stands level with or above `other`, who set its goal or called
 * it: the same account, a person (whoever runs an agent as a person heads its chain or owns it), or an
 * agent further up the chain. An agent that has left the chain (retired, or the agent was handed on)
 * has nobody left to wait for, so anyone in the chain stands above it; a person never leaves it so.
 */
function standsOver(
  chain: readonly number[],
  id: number,
  other: number,
): boolean {
  if (id === other || !isAgentId(id)) return true;
  const mine = chain.indexOf(id);
  if (mine < 0 || !isAgentId(other)) return false;
  return mine > chain.indexOf(other);
}

/** The call that stands on the goal as it is: on this version, with no claim since. */
const standingCall = (goal: Goal.Val): Goal.LastCall | null =>
  goal.lastCall !== null &&
  goal.lastCall.version === goal.version &&
  goal.claim === null
    ? goal.lastCall
    : null;

/** Whether `id` may call this goal now: over who set it, and over who called it last if that stands. */
function mayCall(
  chain: readonly number[],
  id: number,
  goal: Goal.Val,
): boolean {
  if (goal.state === "cleared") return false;
  const standing = standingCall(goal);
  return (
    standsOver(chain, id, goal.setBy) &&
    (standing === null || standsOver(chain, id, standing.by))
  );
}

// ---- Routes at the agent

/**
 * GET /goal: whoever may read its sessions reads it whole, the brief as readsBrief says. Anyone else
 * in the organization that owns it (a member, or another of its agents whose person is still one)
 * reads the sentence alone, as it reads the agent's status on the organization's Agents tab: no
 * brief, which is for its chain, and no issue, claim, last call or goal met, which may be about a repository
 * it doesn't read. Everyone else, 404.
 */
async function read(access: Account.ContextAccess): Promise<Goal.Read> {
  const reading = readingOf(access);
  if (await SessionOps.isReader(access)) {
    const view = viewFor(access, reading);
    return reading.words
      ? {
          ...view,
          met: metOf(access.context),
          ...askedFor(access),
          rest: restFor(access.context),
        }
      : { ...view, asked: null, askedBefore: [], rest: null };
  }
  if (!(await isColleague(access)))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const { goal } = viewFor(access, reading);
  return {
    goal:
      goal === null
        ? null
        : {
            ...goal,
            sentence: sentenceBeyond(goal.sentence, goal.issue),
            body: null,
            issue: null,
            claim: null,
            heard: null,
          },
    lastCall: null,
    met: null,
    asked: null,
    askedBefore: [],
    mayCall: false,
    rest: null,
  };
}

/**
 * Whether its live session began with its goal as it is now, and has been heard from: the goal was in what it began
 * on, so there's no line to take. When it was heard, or undefined.
 */
function beganOn(
  live: Session.Val | undefined,
  goal: Goal.Val,
): number | undefined {
  return live !== undefined &&
    live.doing !== null &&
    live.startedAt >= Goal.asOf(goal)
    ? live.doing.activitySince
    : undefined;
}

/** Whether it has read its goal as it is now: kept as a delivery hands it over or a turn ends, else from its live session. */
function heardOf(
  context: Account.Context,
  goal: Goal.Val,
): { readonly at: number | null } | null {
  if (goal.heardAt === null) return null;
  if (goal.heardAt > 0) return { at: goal.heardAt };
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  return { at: beganOn(live, goal) ?? null };
}

/** Whether the agent has ever had a session here: its newest always stay rows of Session. */
const everRan = ({ sql, entity }: Account.Context): boolean =>
  SessionSql.selectNewest(sql, entity.accountId) !== undefined;

/**
 * The goal its last done met, for whoever may read its sessions, who read it whole while it was held: null
 * while it has one. Only a read says it: the answer to a set or a call goes to whoever may make one, a site
 * administrator too, and clearing a goal already done would read them its words with nothing recorded.
 */
function metOf(context: Account.Context): Goal.View["met"] {
  const goal = GoalSql.select(context.sql, context.entity.accountId);
  return goal?.state === "done"
    ? { sentence: goal.sentence, issue: goal.issue }
    : null;
}

/** What the reader asked of it themself: the last that isn't its goal now, unless that one is theirs, and those before it. */
function askedFor(
  access: Account.ContextAccess,
): Pick<Goal.Read, "asked" | "askedBefore"> {
  const { sql, entity } = access.context;
  const reader = AccountOps.principalOf(access)?.id;
  const goal = GoalSql.select(sql, entity.accountId);
  if (reader === undefined || goal === undefined)
    return { asked: null, askedBefore: [] };
  const over = Goal.askedBy(
    GoalSql.selectLastActs(sql, entity.accountId, Goal.ASKED_AMONG),
    reader,
    Goal.ASKED_BEFORE + 1,
  );
  if (Goal.isHeld(goal.state) && goal.setBy === reader)
    return { asked: null, askedBefore: over.slice(0, Goal.ASKED_BEFORE) };
  const [asked = null, ...askedBefore] = over;
  return { asked, askedBefore };
}

/**
 * Why its live session rests, for whoever may read its sessions. With no goal, only what it said since it
 * had none (githost/githost#653): a goal's own rest goes when the goal is settled.
 */
function restFor(context: Account.Context): Session.Rest | null {
  const { sql, entity } = context;
  const goal = GoalSql.select(sql, entity.accountId);
  const live = SessionSql.selectLive(sql, entity.accountId);
  if (live === undefined) return null;
  const rest = GoalSql.selectRest(sql, live);
  if (goal === undefined || Goal.isHeld(goal.state)) return rest;
  return rest !== null && rest.at >= goal.stateAt ? rest : null;
}

/**
 * A goal's sentence for someone who isn't told its issue: without the issue's reference where the
 * sentence is that reference or starts with it (a goal set as an issue alone, or by assigning one, has
 * it for its sentence), so a repository they may not read isn't named to them; null when nothing else
 * is left. Words someone wrote that mention a repository elsewhere stay as written.
 */
function sentenceBeyond(
  sentence: string | null,
  issue: Goal.Issue | null,
): string | null {
  if (sentence === null || issue === null) return sentence;
  const ref = Session.goalKey({
    repo: issue.repository,
    number: issue.number,
  }).toLowerCase();
  const said = sentence.trim();
  if (!said.toLowerCase().startsWith(ref)) return sentence;
  const rest = said.slice(ref.length);
  // `owner/name#3` doesn't lead `owner/name#34`.
  if (rest !== "" && !/^[\s:;,.!?)\]—–-]/.test(rest)) return sentence;
  const words = rest.replace(/^[\s:;,.!?)\]—–-]+/, "").trim();
  return words === "" ? null : words;
}

/**
 * Whether the caller is in the organization that owns this agent: a person who is a member of it, or
 * one of its agents whose person is (1 call to its Tenant, none for anyone else). A token that doesn't read
 * what's said of an agent's work (session/reading.ts) isn't, as it reads no agent's statuses at the agent's home.
 */
async function isColleague(access: Account.ContextAccess): Promise<boolean> {
  const { entity } = access.context;
  const p = AccountOps.principalOf(access);
  if (entity.type !== "Bot" || p === undefined || !readingOf(access).words)
    return false;
  const person =
    p.kind === "agent"
      ? p.owner === entity.ownerId
        ? p.chain.find((id) => !isAgentId(id))
        : undefined
      : p.id;
  if (person === undefined) return false;
  return (await AccountOps.orgStandingOf(access, entity.ownerId, person))
    .member;
}

/** Its goal as this caller reads it. */
const viewFor = (access: Account.ContextAccess, reading: Reading): Goal.View =>
  goalAs(wholeFor(access), reading);

function wholeFor(access: Account.ContextAccess): Goal.View {
  const { context } = access;
  const { accountId } = context.entity;
  const goal = GoalSql.select(context.sql, accountId);
  if (goal === undefined)
    return { goal: null, lastCall: null, met: null, mayCall: false };
  const id = AccountOps.principalOf(access)?.id;
  const { sentence, body, issue, state, claim } = goal;
  return {
    goal:
      state === "done" || state === "cleared"
        ? null
        : {
            sentence,
            body: SessionOps.readsBrief(access, goal.setBy, goal.setAt)
              ? body
              : null,
            issue,
            state,
            stateAt: goal.stateAt,
            setBy: goal.setBy,
            setAt: goal.setAt,
            version: goal.version,
            claim,
            started: everRan(context),
            heard: heardOf(context, goal),
          },
    // Cleared, the last call is said only when it judged that goal, not one set before it.
    lastCall:
      state === "cleared" && goal.lastCall?.version !== goal.version
        ? null
        : goal.lastCall,
    met: null,
    mayCall:
      id !== undefined &&
      id !== accountId &&
      mayCall(chainOf(context), id, goal),
  };
}

/** GET /goal/history?before=&limit=, or ?set_at=&limit= for the page with the goal set then first. */
async function history(
  access: Account.ContextAccess,
  url: URL,
): Promise<Goal.History> {
  const reading = await SessionOps.requireReader(access);
  if (!reading.words)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "What was said of an agent's goal can be about any issue or pull request: this takes a token for every repository, with issues:read and pull_requests:read",
    });
  const before = url.searchParams.get("before");
  const limit = Number(
    url.searchParams.get("limit") ?? String(Goal.HISTORY_PAGE),
  );
  if (
    (before !== null && !/^\d{1,15}$/.test(before)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > Goal.MAX_HISTORY
  )
    throw invalid(
      "before: an act's number; limit: 1 to " + String(Goal.MAX_HISTORY),
    );
  const { sql, entity } = access.context;
  const setAt = url.searchParams.get("set_at");
  if (setAt !== null && (!/^\d{1,15}$/.test(setAt) || before !== null))
    throw invalid("set_at: when a goal was set, in ms, and no before");
  const from =
    setAt !== null
      ? GoalSql.selectAfterGoal(sql, entity.accountId, Number(setAt))
      : before === null
        ? null
        : Number(before);
  const rows = GoalSql.selectActs(sql, entity.accountId, from, limit + 1);
  const acts = rows.slice(0, limit);
  return {
    // A goal's body is the brief its session hears first: read as the session's message is.
    acts: acts.map((act) =>
      act.kind !== "set" ||
      act.goal === null ||
      SessionOps.readsBrief(access, act.by, act.at)
        ? act
        : { ...act, goal: { ...act.goal, body: null } },
    ),
    newest: from === null,
    next: rows.length > limit ? (acts.at(-1)?.seq ?? null) : null,
  };
}

/** What the audit log says of an act on a goal: its version and state, never its words. */
function audit(
  context: Account.Context,
  before: Goal.Val | undefined,
  after: Goal.Val,
): void {
  const { accountId } = context.entity;
  const factsOf = (g: Goal.Val): { version: number; state: string } => ({
    version: g.version,
    state: g.state,
  });
  AuditSql.entry(context.sql, {
    what: "goal",
    who: { kind: "account", id: accountId },
    on: { kind: "agent", id: accountId },
    before: before === undefined ? null : factsOf(before),
    after: factsOf(after),
  });
}

/**
 * GET /goal/opens?repo=owner/name: whether the agent could be given an issue there, for a form that has something to do
 * before it starts it. Whoever may give it a goal asks, and one it can't read and one that isn't there answer alike.
 */
async function opens(
  access: Account.ContextAccess,
  repo: string | null,
): Promise<Goal.Opens> {
  await SessionOps.requireMayRun(access);
  if (repo === null || !/^[^/]+\/[^/]+$/.test(repo))
    throw invalid("repo: owner/name");
  const said = await GoalRepoOps.ask(access, repo);
  return { opens: said.opens };
}

/** An issue's name that a goal's sentence is, or begins with: `owner/name#3: only the phone`. */
const LEADING_ISSUE =
  /^([^/\s#:]+\/[^/\s#:]+)#([1-9]\d{0,14})(?=$|[\s:;,.!?)\]—–-])/;

/**
 * The goal with the issue it's on. One given is refused where the agent can't open it. One that only its sentence begins
 * with is its issue too, as somebody types it into a form, but stays words where the agent can't open it, or nobody
 * knows: they may have meant no more than to mention it (2 either way, none for words alone).
 */
async function onItsIssue(
  access: Account.ContextAccess,
  words: Goal.Words,
): Promise<Goal.Words> {
  if (words.issue !== null) {
    await GoalRepoOps.requireOpens(access, words.issue.repository);
    return words;
  }
  const [, repository, number] = LEADING_ISSUE.exec(words.sentence) ?? [];
  if (repository === undefined || number === undefined) return words;
  try {
    const { opens } = await GoalRepoOps.ask(access, repository);
    return opens
      ? { ...words, issue: { repository, number: Number(number) } }
      : words;
  } catch (error) {
    console.error(failureLine("goal: the repository its words name", error));
    return words;
  }
}

/**
 * PUT /goal: set it anew, or clear it, with a session or without one. A live session's goal follows,
 * and its agent hears it from its queue; an asleep one is woken (1).
 */
async function set(
  access: Account.ContextAccess,
  body: Goal.SetBody,
  now: number,
): Promise<Goal.SetView> {
  const by = await SessionOps.requireMayRun(access);
  const { context } = access;
  const { sql } = context;
  const { accountId } = SessionOps.refreshAgent(context);
  const words = body.goal === null ? null : await onItsIssue(access, body.goal);
  const followed = AuditActs.byCaller(access, now, () => {
    const before = GoalSql.select(sql, accountId);
    if (words === null && (before === undefined || !Goal.isHeld(before.state)))
      return undefined;
    const act = { by: by.id, now };
    const after =
      words === null
        ? GoalSql.clear(sql, accountId, act)
        : GoalSql.set(sql, accountId, words, act);
    GoalToldOps.changed(context, now);
    audit(context, before, after);
    const goal = words === null ? null : Goal.toSession(words);
    return SessionOps.followGoal(context, {
      goal,
      message: words === null ? null : Goal.briefOf(words.body),
      by: by.id,
      now,
      // Its brief alone changed: said, or the line would read as no news.
      ...(words !== null &&
      before !== undefined &&
      Goal.isHeld(before.state) &&
      Session.goalKey(goal) === Session.goalKey(Goal.toSession(before))
        ? { said: words.sentence + " (changed: read it again)" }
        : {}),
    });
  });
  // Cleared, it has nothing to wake for: it reads so when it next works.
  if (followed !== undefined && words !== null)
    await SessionOps.wakeIfAsleep(access, followed, by);
  return {
    ...viewFor(access, readingOf(access)),
    hears:
      followed === undefined || (words === null && followed.state === "asleep")
        ? "at-start"
        : followed.state === "asleep"
          ? "waking"
          : "now",
  };
}

/**
 * POST /goal/claim: the agent says its goal is done, with what shows it, and whoever set it hears so
 * from the agent's queue (goal/message). Claimed again before it's called, the new claim stands.
 */
function claim(
  access: Account.ContextAccess,
  body: Goal.ClaimBody,
  now: number,
): Goal.View {
  const { context } = access;
  const { sql } = context;
  if (!AccountOps.isSelf(access))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only the agent says its goal is done; its supervisor calls it",
    });
  const agent = SessionOps.refreshAgent(context);
  context.storage.transactionSync(() => {
    const goal = requireHeld(
      GoalSql.select(sql, agent.accountId),
      body.version,
    );
    const claimed = GoalSql.claim(sql, agent.accountId, body.evidence, now);
    // They merged it before the agent said so: there's nothing left to ask them.
    if (answerOnPull(context, agent.login, claimed, now)) return;
    GoalToldOps.changed(context, now);
    enqueueNews(
      context,
      goal,
      now,
      Inbound.goalSaidDone(agent.login, goal.sentence) +
        (body.evidence.length === 0
          ? isAgentId(goal.setBy)
            ? "\n\nIt named no evidence."
            : "\n\nIt didn't say how to check it. Its goal, on its page, says what it did after you asked."
          : "\n\nWhat it says shows it:\n" +
            body.evidence
              .map((e) => "- " + e.kind.replace("_", " ") + ": " + e.ref)
              .join("\n")) +
        // Whoever takes over from the one who set it reads this too, and may answer it (githost#1174).
        "\n\nIt's yours to call done or not yet, with a reason" +
        (isAgentId(goal.setBy) ? ": `answer_goal`." : "."),
    );
  });
  return viewFor(access, readingOf(access));
}

function requireHeld(
  goal: Goal.Val | undefined,
  version: number | null,
): Goal.Val {
  if (goal === undefined || !Goal.isHeld(goal.state)) throw noGoal();
  requireVersion(goal, version);
  return goal;
}

function requireVersion(goal: Goal.Val, version: number | null): void {
  if (version !== null && version !== goal.version)
    throw conflict(
      "goal-changed",
      "The goal has changed since: read it again before you answer for it",
    );
}

/** A call on `goal` by whoever may make it, and everyone it concerns told. In the transaction of its act; the session after. */
function callAs(
  context: Account.Context,
  login: string,
  before: Goal.Val,
  said: Pick<Goal.Called, "verdict" | "reason" | "pull">,
  by: number,
  now: number,
  /** What else done ended, as the agent hears it in the same line. */
  also = "",
): Session.Val | undefined {
  const { sql } = context;
  const { verdict, reason, pull } = said;
  const standing = standingCall(before);
  const after = GoalSql.call(
    sql,
    context.entity.accountId,
    before,
    {
      verdict,
      reason,
      evidence: before.claim?.evidence ?? standing?.evidence ?? [],
      overrules: standing?.seq ?? null,
      ...(pull === undefined ? {} : { pull }),
    },
    { by, now },
  );
  GoalToldOps.changed(context, now);
  audit(context, before, after);
  if (standing !== null && standing.by !== by)
    enqueueMessage(context, {
      to: standing.by,
      from: by,
      at: now,
      text:
        "Your call on " +
        login +
        "'s goal was overruled, " +
        verdictSaid(verdict) +
        (reason === "" ? "." : ": " + reason),
    });
  const done = verdict === "done";
  // Whoever calls it has read what they were told of it and what it wrote them on its issue, and by done has
  // answered what it asked. Whoever answered on the pull request may never have opened that issue: only what they were
  // told of the goal is read.
  if (!isAgentId(by))
    QueueSql.enqueue<GoalActor.GoalAnswered>(
      sql,
      {
        type: "goal/answered",
        to: by,
        issue: pull === undefined ? before.issue : null,
        at: now,
        ...(done && pull === undefined ? {} : { notYet: true as const }),
      },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  if (done) BudgetLowOps.settleDone(context, now);
  // Its session has the goal still, and the review that asks for changes reaches it by itself, whole, and wakes it.
  if (pull !== undefined && before.state === "says_done" && !done)
    return undefined;
  return SessionOps.followGoal(context, {
    goal: done ? null : Goal.toSession(before),
    message: done ? null : Goal.notYetWords(reason, null),
    by,
    now,
    said: done
      ? Goal.doneWords(reason, login) + also
      : before.sentence + " (called not yet: " + Goal.leadOf(reason) + ")",
  });
}

/**
 * What whoever set the goal did on the pull request that shows it done is the answer they'd be asked for (githost#1038):
 * merging it is Done, and asking for changes Not yet. Whether it was one. Only a person's: done is a lead's to judge. They
 * may have handed the agent on since, and nothing of theirs came with what they did, so it's asked that they still have
 * it: whoever has it now, or a site administrator who set the goal, is asked as ever. In the caller's transaction.
 */
function answerOnPull(
  context: Account.Context,
  login: string,
  goal: Goal.Val,
  now: number,
): boolean {
  if (isAgentId(goal.setBy)) return false;
  const did = Goal.answeredOn(goal, context.env.PUBLIC_ORIGIN);
  if (did === undefined) return false;
  const { what, by, repo, number, at } = did;
  const chain = chainOf(context);
  if (
    (context.entity.ownerId !== by && !chain.includes(by)) ||
    !mayCall(chain, by, goal)
  )
    return false;
  const name = repo + "#" + String(number) + ".";
  AuditActs.within(
    context,
    now,
    {
      by: { kind: "user", id: by, owner: null, chain: [] },
      through: null,
      login: null,
    },
    what === "merged" ? "merged" : "changes-asked",
    () =>
      callAs(
        context,
        login,
        goal,
        {
          ...(what === "merged"
            ? { verdict: "done", reason: "Merged " + name }
            : { verdict: "not_yet", reason: "Asked for changes on " + name }),
          pull: { what, repo, number, at },
        },
        by,
        now,
      ),
  );
  return true;
}

/**
 * POST /goal/pull (the wake consumer): somebody else merged a pull request the agent opened, or asked for changes there.
 * Merged, it waits for a review of that one no more, whoever did, or however its commits landed. What whoever set the goal did is kept beside it, since
 * it may answer the goal now or once the agent says it's done (answerOnPull). A repeat changes nothing. Nobody is woken
 * for it, a goal given back included: what a merge or a review wakes for is the Inbox's.
 */
function onPull(
  access: Account.ContextAccess,
  did: Goal.PullBody,
  now: number,
): void {
  const { context } = access;
  const { accountId } = context.entity;
  SessionOps.requireActingFor(access, accountId);
  if (context.entity.type !== "Bot" || did.by === accountId) return;
  const { login } = SessionOps.refreshAgent(context);
  context.storage.transactionSync(() => {
    const { what, ...act } = did;
    if (what !== "changes") SessionOps.takeMerge(context, act, now);
    if (what === "landed") return;
    const goal = GoalSql.select(context.sql, accountId);
    if (
      goal === undefined ||
      goal.state === "cleared" ||
      did.by !== goal.setBy ||
      did.at <= goal.setAt ||
      goal.pulls.some(
        (p) =>
          p.what === what &&
          p.by === did.by &&
          p.repoId === did.repoId &&
          p.number === did.number &&
          p.at === did.at,
      )
    )
      return;
    const kept = GoalSql.setPulls(
      context.sql,
      accountId,
      [{ what, ...act }, ...goal.pulls]
        .toSorted((a, b) => b.at - a.at)
        .slice(0, Goal.MAX_PULLS),
    );
    answerOnPull(context, login, kept, now);
  });
}

/**
 * POST /goal/calls: its supervisor, or anyone above them, calls it done (the agent has no goal then)
 * or not yet (it keeps it), with a reason the agent hears. Over a call that stands, it overrules it,
 * and whoever made that one hears so. Not yet, its live session is told so with the reason, not its
 * brief again (githost#828); with none live, the next start tells it (startSession). An asleep session is woken to hear a goal it still has (1).
 */
async function call(
  access: Account.ContextAccess,
  body: Goal.CallBody,
  now: number,
): Promise<Goal.View> {
  const by = await SessionOps.requireMayRun(access);
  // A person has looked, and needn't prove it (githost#1142). An agent answers for what it judged, so it says why.
  if (body.reason === "" && isAgentId(by.id)) throw invalid(noReason);
  const { context } = access;
  const { sql } = context;
  const agent = SessionOps.refreshAgent(context);
  const { accountId } = agent;
  const followed = AuditActs.byCaller(access, now, () => {
    const before = GoalSql.select(sql, accountId);
    if (before === undefined || before.state === "cleared") throw noGoal();
    requireVersion(before, body.version);
    if (!mayCall(chainOf(context), by.id, before))
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message:
          "Whoever set the goal calls it, or someone above them; a call is overruled only from above it",
      });
    // Here and not in callAs, which a merge goes through too: whoever merges may never have seen the question.
    const also =
      body.verdict === "done"
        ? PermissionOps.endedWithGoal(context, body.questions, by.id, now)
        : "";
    return callAs(context, agent.login, before, body, by.id, now, also);
  });
  // Called done, it has nothing to wake for.
  if (followed !== undefined && body.verdict === "not_yet")
    await SessionOps.wakeIfAsleep(access, followed, by);
  return viewFor(access, readingOf(access));
}

// ---- A turn's end, as githost's plugin says it

function requireSelf(access: Account.ContextAccess): void {
  if (!AccountOps.isSelf(access))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only the agent says how its own turns end",
    });
}

/**
 * POST /goal/turn: a turn of the agent's ended. Its goal as it stands, for the plugin to decide on (0
 * rows written), and a nudge counted (1). A goal it's idle on stays so after a turn that only answered a
 * message; one as long as TAKEN_UP_MS took it up again, as work of its own to wait on does (`rest`), so the
 * agent is asked once more to go on, and whoever set the goal hears if it stops (githost#834).
 *
 * A window says its generation, and is told here when the agent's live session isn't its own. The Inbox
 * can't always tell it: a session started or stopped from githost has no generation to be newer by.
 */
function turn(
  access: Account.ContextAccess,
  body: Goal.TurnBody,
  now: number,
): Goal.Turn {
  requireSelf(access);
  const { context } = access;
  const { sql } = context;
  const { accountId } = SessionOps.refreshAgent(context);
  return context.storage.transactionSync(() => {
    const live = SessionSql.selectLive(sql, accountId);
    if (
      body.live !== null &&
      (live === undefined ||
        MachineSql.selectLive(sql, accountId, live.id) !== body.live)
    )
      return {
        goal: null,
        moved: true,
        remoteControlLive: false,
        stepAsked: false,
        asked: [],
      };
    if (body.nudged !== null && live !== undefined)
      GoalSql.countNudge(sql, live, body.nudged.usedTool);
    const remoteControlLive = live?.remoteControlLink?.live === true;
    const asked = live === undefined ? [] : justAsked(sql, live, now);
    const goal = GoalSql.select(sql, accountId);
    if (goal === undefined || goal.state === "done" || goal.state === "cleared")
      return {
        goal: null,
        moved: false,
        remoteControlLive,
        stepAsked: false,
        asked,
      };
    if (goal.heardAt === 0) {
      const began = beganOn(live, goal);
      if (began !== undefined) GoalToldOps.heard(context, goal, began, now);
    }
    const { sentence, issue, version } = goal;
    const takenUp =
      goal.state === "idle" &&
      body.nudged === null &&
      workedSince(live, goal.stateAt, now) >= TAKEN_UP_MS;
    if (takenUp) {
      GoalSql.setState(sql, accountId, "working", now);
      GoalToldOps.changed(context, now);
    }
    return {
      goal: {
        sentence,
        issue,
        version,
        state: takenUp ? "working" : goal.state,
        setBy: goal.setBy,
      },
      moved: false,
      remoteControlLive,
      stepAsked: PermissionSql.someUnanswered(sql),
      asked,
    };
  });
}

/** How long its home may take to hear of what it asked in a comment: by then, the home's word alone counts. */
const HOME_HEARS_MS = 60_000;

/**
 * What it asked people in comments since then that nobody has answered (`asked` above keeps it, and drops what it takes
 * back). Not what it asked an agent: that one may be retired by now, and only its home knows (githost#878).
 */
function justAsked(
  sql: Account.Context["sql"],
  live: Session.Ref,
  now: number,
): Goal.AskedAt[] {
  const rest = GoalSql.selectRest(sql, live);
  if (rest === null || rest.as !== "waiting") return [];
  return rest.what.flatMap(
    ({ on, account, repoId, thing, asks, at, answeredAt }) =>
      asks === true &&
      answeredAt === undefined &&
      on === "mention" &&
      account !== null &&
      !isAgentId(account) &&
      at !== undefined &&
      at > now - HOME_HEARS_MS
        ? [{ on, account, repoId, thing, at }]
        : [],
  );
}

/** How long one turn is before an idle goal counts as taken up again in it: a quick answer is shorter. */
const TAKEN_UP_MS = 10 * 60_000;

/**
 * How long the turn that ends now has worked since `since`; 0 between turns. From when the goal went idle where
 * that's later: an agent asked to go on does so within the same turn, and that was one spell of work.
 */
function workedSince(
  live: Session.Val | undefined,
  since: number,
  now: number,
): number {
  const doing = live?.doing ?? null;
  return doing === null || doing.activity !== "working"
    ? 0
    : now - Math.max(doing.activitySince, since);
}

/**
 * What an agent waits on that only work of its own brings: a review it asked for, a check on its pull
 * request, its place in the merge queue, a watch that answers once, an agent at work on a goal it set. A mention or a message isn't one,
 * since a "thanks" counts as waiting too.
 */
const OWN_WORK: ReadonlySet<string> = new Set([
  "review",
  "check",
  "merge",
  "watch",
  "agent",
]);
const isOwnWork = (on: string): boolean => OWN_WORK.has(on);

/**
 * POST /goal/asked: it asked somebody, and its turn goes on (githost#157). The question is kept beside what
 * its last turn's end said it waits on, the newest first, so whoever reads that has it from the moment it's
 * asked; the next turn's end says all of it anew. One it takes back goes from there.
 */
function asked(
  access: Account.ContextAccess,
  body: Goal.AskedBody,
  now: number,
): void {
  requireSelf(access);
  const { context } = access;
  context.storage.transactionSync(() => {
    const live = SessionSql.selectLive(context.sql, context.entity.accountId);
    if (live === undefined) return;
    const last = restFor(context);
    const before = last !== null && last.as === "waiting" ? last : null;
    const at = Math.min(body.at, now);
    if (!body.asks) {
      if (before === null) return;
      const what = before.what.filter(
        (w) =>
          !body.what.some(
            (a) =>
              SessionOps.sameWait({ ...a }, w) ||
              // In a message, all it had asked them in one.
              (a.on === "message" &&
                w.on === "message" &&
                a.account === w.account),
          ),
      );
      // The kinds it still names, and those it was never told whose they are.
      const gone = new Set(body.what.map((a) => a.on));
      if (what.length < before.what.length)
        SessionOps.setRest(context, live, {
          ...before,
          on: before.on.filter(
            (on) => !gone.has(on) || what.some((w) => w.on === on),
          ),
          what,
        });
      return;
    }
    const fresh = body.what.map((a): Session.RestOn => ({
      ...a,
      asks: true,
      at,
    }));
    const kinds = [...fresh.map((a) => a.on), ...(before?.on ?? [])];
    SessionOps.setRest(context, live, {
      as: "waiting",
      on: [...new Set(kinds)].slice(0, Session.MAX_REST_ON),
      what: [
        ...fresh,
        ...(before?.what ?? []).filter(
          (w) => !fresh.some((a) => SessionOps.sameWait(a, w)),
        ),
      ].slice(0, Session.MAX_REST_ON),
      personOnly:
        (before?.personOnly ?? true) &&
        body.what.every((a) => !isAgentId(a.account)),
      wakeAt: before?.wakeAt ?? null,
      lookAt: before?.lookAt ?? null,
      at: before?.at ?? at,
    });
  });
}

/**
 * POST /goal/answered: a delivery handed it what others wrote: whom it had asked, it waits for no more. One that tells
 * it of its goal says of when, so one set again since, or told Not yet, still waits to be read.
 */
function answered(
  access: Account.ContextAccess,
  body: Goal.AnsweredBody,
): void {
  requireSelf(access);
  const { context } = access;
  const { accountId } = context.entity;
  SessionOps.takeAnswers(context, body.wrote);
  context.storage.transactionSync(() => AskerOps.note(context, body.asked));
  if (body.goalAt === null) return;
  const { goalAt } = body;
  context.storage.transactionSync(() => {
    const goal = GoalSql.select(context.sql, accountId);
    const now = Date.now();
    if (goal?.heardAt === 0 && goalAt >= Goal.asOf(goal))
      GoalToldOps.heard(context, goal, now, now);
  });
}

/**
 * POST /goal/rest: it rests with its goal unmet. What it rests on is kept on its live session, with
 * the wake it asked for. With nothing pending the goal is idle, and whoever set it hears so once, until
 * the agent waits on work of its own (OWN_WORK), which says it took the goal up again. Said of a goal
 * that has changed since, it's old news and changes nothing; the same rest again writes nothing.
 *
 * With no goal (`version` null), only what it waits on is kept, so its page can say it waits for its
 * person (githost/githost#653). `on` empty says it waits on nothing now, which ends an earlier wait and
 * is written only where there was one. There's no goal to look at again, and nobody who set one to tell.
 */
function rest(
  access: Account.ContextAccess,
  body: Goal.RestBody,
  now: number,
): void {
  requireSelf(access);
  const { context } = access;
  const { sql } = context;
  const agent = SessionOps.refreshAgent(context);
  context.storage.transactionSync(() => {
    const goal = GoalSql.select(sql, agent.accountId);
    const held = goal !== undefined && Goal.isHeld(goal.state);
    const live = SessionSql.selectLive(sql, agent.accountId);
    const { as, on, what, personOnly, wakeAt } = body;
    if (body.version === null) {
      if (held || live === undefined) return;
      const before = GoalSql.selectRest(sql, live);
      if (on.length === 0 && before === null) return;
      const said = {
        as,
        on,
        what,
        personOnly,
        wakeAt,
        lookAt: null,
        at: now,
      };
      // The same as its last goal's is still said anew, or it would go with that goal (restFor).
      if (goal !== undefined && before !== null && before.at < goal.stateAt)
        SessionOps.setRest(context, live, said);
      else SessionOps.keepRest(context, live, said);
      return;
    }
    if (!held || goal.version !== body.version) return;
    const ownWork = as === "waiting" && on.some(isOwnWork);
    // Idle already, it has had its nudge for this spell of work, so there's nothing to look again for
    // until work of its own moves. What it left running counts for a time all the same (lookAgain).
    const lookAt =
      as === "waiting" &&
      (goal.state === "working" || ownWork || on.includes("background"))
        ? body.lookAt
        : null;
    // Read before this rest takes the place of the one it answers.
    const putOff =
      as === "idle" && live !== undefined && justAnswered(sql, live, goal, now);
    if (live !== undefined)
      SessionOps.keepRest(context, live, {
        as,
        on,
        what,
        personOnly,
        wakeAt,
        lookAt,
        at: now,
      });
    if (ownWork && goal.state === "idle") {
      GoalSql.setState(sql, agent.accountId, "working", now);
      GoalToldOps.changed(context, now);
      return;
    }
    if (as === "waiting" || goal.state !== "working") return;
    GoalSql.setState(sql, agent.accountId, "idle", now);
    GoalToldOps.changed(context, now);
    if (putOff) return;
    enqueueNews(
      context,
      goal,
      now,
      agent.login +
        (as === "idle"
          ? " stopped with its goal still open, and nothing it's waiting on: "
          : " ended its turn again when asked to go on, and got nothing done. Its goal is still open: ") +
        goal.sentence,
      saidWords(goal.setAt, body.said, now),
    );
  });
}

/** How much of a status such a message carries: the rest is on its page. */
const SAID_SHOWN = 1_000;

/**
 * What it last said it was on, for whoever is told that it stopped: mostly what keeps it, which they'd have to look up
 * otherwise (githost#1157). Nothing said before `since`, as the goal was set or they wrote to it, which is of something else. Whether they may read
 * it is asked as the message goes (readsWhatItSays).
 */
function saidWords(since: number, said: Goal.Said | null, now: number): string {
  if (said === null || said.at < since) return "";
  const minutes = Math.floor((now - said.at) / 60_000);
  const before =
    minutes < 1
      ? "just before"
      : minutes < 120
        ? `${String(minutes)} ${minutes === 1 ? "minute" : "minutes"} before`
        : `${String(Math.floor(minutes / 60))} hours before`;
  const text = said.text.trim();
  const words =
    text.length > SAID_SHOWN ? text.slice(0, SAID_SHOWN).trimEnd() + "…" : text;
  return `\n\nIts last status, said ${before}:\n${words
    .split("\n")
    .map((line) => "> " + line)
    .join("\n")}`;
}

/** An agent that stops this soon after its person's answer stopped for it, as their Home has it (repo's listing-sql.ts). */
const ANSWERS_WITHIN_MS = 10 * 60_000;

/**
 * The person who set its goal has just answered what it asked them, and it stopped: "tomorrow, I'll tell you then" is
 * such an answer, so they aren't told that it has nothing it's waiting on (githost/githost#1067). An agent that set the
 * goal always is, since it has to know that its report stopped.
 */
function justAnswered(
  sql: Account.Context["sql"],
  live: Session.Ref,
  goal: Goal.Val,
  now: number,
): boolean {
  if (isAgentId(goal.setBy)) return false;
  const word = SessionOps.answeredOf(GoalSql.selectRest(sql, live));
  return (
    word !== null &&
    word.account === goal.setBy &&
    word.at >= goal.stateAt &&
    now - word.at < ANSWERS_WITHIN_MS
  );
}

/**
 * goal/look: what the agent rested on has stopped counting. Still on that rest, its goal unmet, it's
 * asked to look again: a line to its Inbox, as a changed goal is, which a listening session takes and
 * an asleep one is woken for. Its plugin asks githost afresh and gives it the nudge it was due, or,
 * with a turn under way, leaves it to that turn's end. Anything since that ended in a newer rest, a
 * call or a stop makes this one say nothing.
 *
 * Asleep, it isn't woken for what it had left running alone: that stopped with its machine, and it would start the same
 * server again and rest on it, time after time (githost#984). Where its computer is only offline, a wake would start it
 * somewhere else. It's idle, and whoever set its goal hears.
 *
 * Its goal idle already, it isn't asked and nobody is told: both have been. It only no longer reads as going on by
 * itself, which a server left running would have it do for good (githost#1155).
 */
function lookAgain(
  context: Account.Context,
  message: GoalActor.GoalLook,
): void {
  const { sql, entity } = context;
  const live = SessionSql.selectLive(sql, entity.accountId);
  const goal = GoalSql.select(sql, entity.accountId);
  const rest = live === undefined ? null : GoalSql.selectRest(sql, live);
  if (
    entity.type !== "Bot" ||
    live === undefined ||
    live.id !== message.session ||
    (goal?.state !== "working" && goal?.state !== "idle") ||
    StopOps.markOf(context) !== undefined ||
    rest?.lookAt !== message.at
  )
    return;
  if (goal.state === "idle") {
    context.storage.transactionSync(() => {
      SessionOps.setRest(context, live, {
        ...rest,
        as: "idle",
        on: [],
        lookAt: null,
      });
      SessionOps.recordNow(context);
    });
    return;
  }
  const gone =
    live.state === "asleep" &&
    rest.on.length > 0 &&
    rest.on.every((k) => k === "background");
  context.storage.transactionSync(() => {
    if (gone) {
      const now = Date.now();
      GoalSql.setState(sql, entity.accountId, "idle", now);
      GoalToldOps.changed(context, now);
      enqueueNews(
        context,
        goal,
        now,
        entity.login +
          " is asleep with its goal still open. It was waiting only for something it had left running: " +
          goal.sentence,
      );
      return;
    }
    TellingOps.enqueueLine(context, {
      kind: "look",
      session: live.id,
      goal: goal.sentence,
      at: message.at,
    });
    // Asleep, it's woken as for a wake-up of its own (session/rested), which has the checks and tries.
    if (live.state === "asleep")
      SessionOps.enqueueRestedWake(context, live, message.at);
  });
}

const verdictSaid = (verdict: Goal.Verdict): string =>
  verdict === "done" ? "done" : "not yet";

// ---- What a supervisor hears

/** Queue a message about the goal, or the agent's to itself (timer-ops.ts). Call it in the transaction of the act it tells. */
function enqueueMessage(
  context: Account.Context,
  message: Omit<GoalActor.GoalMessage, "type" | "id" | "attempt">,
  id = crypto.randomUUID().replaceAll("-", ""),
): void {
  QueueSql.enqueue(
    context.sql,
    {
      type: "goal/message",
      id,
      ...message,
    },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * Queue what whoever set the agent's goal is told of it. Its id says it's of the goal, so their Inbox reads it once
 * they've called the goal (goal/answered). In the transaction of the act it tells.
 */
function enqueueNews(
  context: Account.Context,
  goal: Goal.Val,
  at: number,
  text: string,
  /** Its last status, as the message adds it; "" for none. */
  said = "",
): void {
  const from = context.entity.accountId;
  enqueueMessage(
    context,
    { to: goal.setBy, from, at, text, ...(said === "" ? {} : { said }) },
    Inbound.goalMessageId(from, at),
  );
}

/**
 * The agent is retired, so nothing written on its goal's issue is for it any more (githost#1131). Where it says its
 * goal is done, nobody can call that goal any more, so what whoever set it
 * was told of it is read (githost#730). What it wrote on the goal's issue is still theirs to read. In the
 * transaction that retires it.
 */
function retired(context: Account.Context, now: number): void {
  GoalIssueOps.changed(context);
  const goal = GoalSql.select(context.sql, context.entity.accountId);
  if (goal?.state !== "says_done" || isAgentId(goal.setBy)) return;
  QueueSql.enqueue<GoalActor.GoalAnswered>(
    context.sql,
    {
      type: "goal/answered",
      to: goal.setBy,
      issue: null,
      at: now,
      notYet: true,
    },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * Whether `id` may read now what the agent says, as its home judges it (repo's status-ops.ts requireAgent): somebody in its
 * chain, and for a person and an organization's agent, one who's still a member (1 call to its Tenant). Whoever set a goal
 * may have handed the agent on since, or left (githost#1157).
 */
async function readsWhatItSays(
  context: Account.Context,
  id: number,
): Promise<boolean> {
  const { ownerId } = context.entity;
  if (!chainOf(context).includes(id)) return false;
  if (ownerId === null || isAgentId(id) || id === ownerId) return true;
  try {
    const rid = crypto.randomUUID();
    return (await AccountOps.orgStandingOf({ context, rid }, ownerId, id))
      .member;
  } catch (error) {
    // Refused for good, it's a no. Any other failure has the whole message tried again.
    if (SessionOps.isFinalRefusal(error)) return false;
    throw error;
  }
}

/** goal/message: into the Inbox of who it's for (1), under its own id, so a repeat lands once; and with a status, whether they may read it (1). */
async function tellMessage(
  context: Account.Context,
  message: GoalActor.GoalMessage,
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  // Its own timer's words, said before somebody took it over: they're from a conversation that isn't theirs to read
  // (githost#835). The Inbox lets go of those it has as it hears who the agent answers to.
  if (
    message.from === message.to &&
    SessionOps.beforeItsPerson(context, message.at)
  )
    return;
  const byAgent = isAgentId(message.from);
  try {
    const { said } = message;
    const text =
      said !== undefined && (await readsWhatItSays(context, message.to))
        ? message.text + said
        : message.text;
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: message.to },
      rid: crypto.randomUUID(),
    });
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: message.to },
      {
        event: "goal-message:" + message.id,
        repo: null,
        subject: {
          type: "Message",
          id: message.id,
          title: message.text.split("\n")[0]?.slice(0, 200) ?? "",
          url: agentPage(agent.login),
        },
        reason: "message",
        involved: null,
        actor: {
          accountId: message.from,
          kind: byAgent ? "Bot" : "User",
          ownerId: byAgent ? agent.ownerId : null,
        },
        retiredMentionId: null,
        watch: null,
        state: {
          v: message.at,
          now: { message: text },
          was: { message: "" },
        },
        look: false,
        admin: false,
        at: message.at,
        ...(message.waits === true ? { reach: "send" as const } : {}),
      },
    );
  } catch (error) {
    tryAgain(context, message, error);
  }
}

/** How long after a goal was called its goal/answered tries again where the Inbox doesn't know it. */
const SETTLING_MS = 60 * 60_000;

/** goal/answered: its issue's repository, where it names one, from the directory (1), then the Inbox of whoever called it (1). */
async function tellAnswered(
  context: Account.Context,
  message: GoalActor.GoalAnswered,
): Promise<void> {
  const { issue } = message;
  const [owner = "", name = ""] = issue?.repository.split("/") ?? [];
  try {
    // Gone since, whatever was asked there went with it.
    const repo =
      issue === null
        ? undefined
        : await repoByName(context.directory, owner, name);
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: message.to },
      rid: crypto.randomUUID(),
    });
    await InboxClient.judged(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: message.to },
      {
        repoId: repo?.id ?? null,
        number: repo === undefined ? null : (issue?.number ?? null),
        from: context.entity.accountId,
        at: message.at,
        done: message.notYet !== true,
      },
    );
  } catch (error) {
    // An Inbox still on the code before this refuses it for a few minutes after a deploy.
    const settling =
      error instanceof HttpError &&
      (error.status === 404 || error.status === 400) &&
      Date.now() < message.at + SETTLING_MS;
    tryAgain(context, message, error, settling);
  }
}

/** A send that failed goes again later, unless it was refused for good. */
function tryAgain(
  context: Account.Context,
  message: GoalActor.GoalMessage | GoalActor.GoalAnswered,
  error: unknown,
  retry = false,
): void {
  const refused = !retry && SessionOps.isFinalRefusal(error);
  console.error(
    failureLine(message.type + ": " + (refused ? "refused" : "failed"), error),
  );
  if (refused) return;
  const attempt = message.attempt ?? 0;
  context.storage.transactionSync(() => {
    QueueSql.enqueue(
      context.sql,
      { ...message, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  });
}

export {
  retired,
  chainOf,
  enqueueMessage,
  isOwnWork,
  saidWords,
  lookAgain,
  call,
  claim,
  history,
  opens,
  parseCallBody,
  parseClaimBody,
  answered,
  asked,
  parseAnsweredBody,
  parsePullBody,
  onPull,
  parseAskedBody,
  parseRestBody,
  parseSetBody,
  parseTurnBody,
  read,
  rest,
  set,
  standsOver,
  tellAnswered,
  tellMessage,
  turn,
};
