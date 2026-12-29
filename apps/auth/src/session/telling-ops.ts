// What people and agents are told about an agent's session: what each line says, whom it goes to, and sending it.
// Whether to tell is decided where the session's state changes (session-ops.ts), in the same step as the write, so
// nothing here changes a session. What somebody has to put right is kept until it's over by owed-ops.ts, which sends it
// with deliverAbout. A line that didn't arrive is said again from the agent's queue (tellAbout).
import { failureLine } from "@githost/lib/failure-line";
import { modelLabel } from "@githost/lib/agent-model";
import * as Ending from "./ending.ts";
import { type Cause } from "@githost/lib/causes";
import { isAgentId } from "@githost/directory/read";
import * as QueueSql from "@githost/lib/queue-sql";
import { type RemoteControlCause } from "@githost/lib/remote-control";
import * as Queue from "@githost/lib/queue";
import * as InboxClient from "@githost/repo/inbox";
import * as Inbound from "@githost/lib/inbound";
import type * as Account from "../account/account.ts";
import { agentPage } from "../account/names.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as EndingOps from "../credential/ending-ops.ts";
import { signService } from "../sign.ts";
import * as TenantClient from "@githost/repo/tenant";
import * as OwedOps from "./owed-ops.ts";
import * as Session from "./session.ts";
import * as SessionSql from "./session-sql.ts";
import * as SessionOps from "./session-ops.ts";
import * as Starting from "./starting.ts";

/**
 * The line githost writes as an assignment's start's first words: what it was given, and the draft
 * pull request that links back to it, as an assigned coding agent opens on GitHub.
 */
function assignLine(c: Session.AssignmentCause): string {
  const it = c.repo.name + "#" + String(c.issue);
  return (
    c.by.login +
    " assigned you " +
    (c.pull === true ? "pull request " : "") +
    it +
    ", and githost started you with it as your goal." +
    (c.pull === true
      ? ""
      : " When you first push work for it, open a draft pull request that says `Fixes " +
        it +
        "`, so it links back to the issue.")
  );
}

/** The line githost writes above a mod's words: which hook started the session, and on what. */
function modLine(c: Session.ModCause): string {
  return (
    "The mod " +
    c.hook +
    " in " +
    c.repo.name +
    " started you, on " +
    c.event +
    " (" +
    (c.fork === true
      ? "a fork's pull request " + c.subject.id
      : c.subject.type + " " + c.subject.id) +
    ") by " +
    c.by.login +
    (c.brought ? ", who brought it by git" : "") +
    (c.picker === undefined
      ? ""
      : ", and " + c.picker.login + " chose you there") +
    "."
  );
}

/** Queue the agent's line for its Inbox (session/line). Call it in the transaction of the change. */
function enqueueLine(context: Account.Context, line: Session.Line): void {
  QueueSql.enqueue(
    context.sql,
    { type: "session/line", line },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * The line as the agent's Inbox takes it: the gateway's goal and role deliveries (events/goal.ts,
 * sessions-routes.ts setRole), reason `goal`, its subject the session, settled on facet `goal` or
 * `role`. The goal's event is per goal version, the role's per its setAt, so a repeat lands once.
 * The goal's subject carries the session's id, which keys its slot: its version counts from 0 in
 * each session, and a slot shared by the agent's sessions would take a later session's version 1
 * for news already heard, and drop it unsaid. The role's setAt only grows, so its slot is the agent's.
 */
function lineDelivery(
  agent: Account.BotDef,
  line: Session.Line,
): InboxClient.Delivery {
  const page = agentPage(agent.login);
  // A look is githost's own: no one did it, so a wake for it names no one.
  const actor: InboxClient.ActorRef | null =
    line.kind === "look"
      ? null
      : {
          accountId: line.by,
          kind: isAgentId(line.by) ? "Bot" : "User",
          ownerId: isAgentId(line.by) ? agent.ownerId : null,
        };
  const common = {
    repo: null,
    reason: "goal" as const,
    involved: null,
    actor,
    retiredMentionId: null,
    watch: null,
    look: false,
    admin: false,
    at: line.at,
  };
  if (line.kind === "goal")
    return {
      ...common,
      // `goal` is ready for the agent, and wakes it; a change of state waits for its next turn.
      reason: line.over === true ? "state_change" : "goal",
      event: "goal:" + line.session + ":" + String(line.version),
      subject: {
        type: "Session",
        id: line.session,
        title:
          line.now === ""
            ? "Goal cleared"
            : line.over === true
              ? "Goal " + line.now
              : "Goal: " + line.now,
        url: page,
      },
      state: {
        v: line.version,
        now: { goal: line.now },
        was: { goal: line.was },
      },
    };
  // A thread of its own, versioned by its time: the goal's counts from 0. What it says holds that
  // time, or a second look at the same goal would be no news.
  if (line.kind === "look")
    return {
      ...common,
      event: "look:" + line.session + ":" + String(line.at),
      subject: {
        type: "Session",
        id: "look:" + line.session,
        title: "Goal: " + line.goal,
        url: page,
      },
      state: {
        v: line.at,
        now: {
          goal:
            "not met yet, and no answer by " + new Date(line.at).toISOString(),
        },
        was: { goal: "" },
      },
    };
  return {
    ...common,
    event: "role:" + line.session + ":" + String(line.at),
    subject: {
      type: "Session",
      title: line.role === null ? "Role cleared" : "Role: " + line.role,
      url: page + "#role",
    },
    state: { v: line.at, now: { role: line.now }, was: { role: line.was } },
  };
}

/**
 * Whoever made the agent is to hear that it stays asleep, and why: what it's waiting for is on its
 * runner, which only they can put right.
 */
function oweWakeRefused(
  context: Account.Context,
  agent: Account.BotDef,
  session: string,
  ending: Stopped,
  now: number,
): void {
  oweMaker(
    context,
    agent,
    session,
    failure(context, agent, "wake", ending),
    "wake-refused",
    now,
  );
}

/**
 * Whoever made the agent hears, once a wait begins, that it sleeps on its owner's Claude limit and
 * carries on by itself when the limit resets (1). A courtesy, as tellWakeRefused is. No moment in
 * the words: a person reads times in their own zone, and the agent's page says when, in theirs.
 */
async function tellWaiting(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  until: number,
  now: number,
): Promise<void> {
  await tellMaker(
    access,
    agent,
    agent.login +
      " is waiting for its owner's Claude usage limit to reset, and carries on by itself then",
    "waiting",
    now,
    // Every agent waiting on the same reset: one line for them all.
    {
      incident: "limit:" + String(until),
      many: "{n} of your agents are waiting for their owner's Claude usage limit to reset, and carry on by themselves then",
    },
  );
}

/**
 * One cause that many agents' notices share, and how its one line reads for more than one
 * (`{n}`): a person's Inbox folds them into one thread (threads-sql.ts foldNotice), so thirty agents a
 * lost machine stopped are one line, not thirty (program#393 journey 6). An agent hears each its own.
 */
type Fold = Session.Fold;

/** The line an end shares with the others of its incident, or undefined: it's told on its own. */
function foldOf(
  cause: Cause,
  /** Before it ever ran: only a computer's removal is told of several starts as one. */
  starting: boolean,
  incident: string | undefined,
): Fold | undefined {
  if (incident === undefined) return undefined;
  // A computer taken off githost ended everything on it, what was still starting too.
  if (cause === "computer-removed")
    return {
      incident,
      many: "{n} of your agents ended: their computer was removed",
      uncounted: "Some of your agents ended: their computer was removed",
    };
  // One runner's report that ended several sessions at once.
  return !starting
    ? {
        incident,
        many: "{n} of your agents stopped at once, without being asked: githost couldn't keep them running",
      }
    : undefined;
}

/** When the computer left whose going an incident is (link-actor.ts asleepBy); undefined for any other, or none. */
function lostAt(incident: string | null | undefined): number | undefined {
  const at = /^runner-lost:.+:(\d{1,15})$/.exec(incident ?? "")?.[1];
  return at === undefined ? undefined : Number(at);
}

/**
 * A computer gone past its grace, with agents running on it: the one line its agents' makers hear is the
 * computer's, naming it, since the computer is the cause (githost#229). Keyed by the incident
 * (`runner-lost:<runner>:<left at>`), so the line is one however many agents it stopped, and its owner's
 * Account turns it to "back online" when the computer connects again (runner-ops.ts linkRunner). Undefined
 * for any other sleep. A computer nothing was running on stops nobody, and nobody hears of it here: its
 * page and the list of computers say it's offline.
 */
function lostFold(
  why: string,
  incident: string | undefined,
): { readonly computer: string; readonly fold: Fold } | undefined {
  const computer = Starting.LOST_WHY.exec(why)?.[1];
  if (computer === undefined || incident?.startsWith("runner-lost:") !== true)
    return undefined;
  return {
    computer,
    fold: {
      incident,
      many: computer + " went offline. {n} of your agents go on when it's back",
      uncounted:
        computer + " went offline. Some of your agents go on when it's back",
    },
  };
}

/**
 * Whose computer the agent runs on, where that's a person: undefined for an organization's. A computer runs only its
 * own owner's agents, so it's the agent's owner, a person where that's who the agent answers to.
 */
function computersPerson(
  context: Account.Context,
  agent: Account.BotDef,
): number | undefined {
  return SessionOps.personOf(context, agent) === agent.ownerId
    ? agent.ownerId
    : undefined;
}

/**
 * The computer a session was on went offline and cut something off: whoever made the agent is told, and the person
 * whose computer it is, who can turn it on again (githost#229), each in one line with every other agent of the
 * incident. An organization's computer has its person told by its Account instead (runner-ops.ts tellComputersPerson).
 */
function oweLost(
  context: Account.Context,
  agent: Account.BotDef,
  session: Pick<Session.Val, "id" | "runner">,
  lost: { readonly computer: string; readonly fold: Fold },
  now: number,
): void {
  const title =
    lost.computer + " went offline. " + agent.login + " goes on when it's back";
  oweMaker(context, agent, session.id, title, "lost", now, lost.fold);
  const person = computersPerson(context, agent);
  if (
    person === undefined ||
    person === AgentsSql.selectTree(context.sql, agent.accountId)?.creatorId
  )
    return;
  OwedOps.owe(
    context,
    {
      to: person,
      as: "above",
      kind: "lost",
      session: session.id,
      title,
      url: "/settings/runners/" + encodeURIComponent(session.runner),
      fold: {
        ...lost.fold,
        many: lost.computer + " went offline. {n} agents go on when it's back",
        uncounted:
          lost.computer + " went offline. Some agents go on when it's back",
      },
    },
    now,
  );
}

/** The page a folded line opens: the person's agents, where each one's state is. */
const AGENTS_PAGE = "/agents";

function makerHasLine(context: Account.Context): boolean {
  const maker = AgentsSql.selectTree(
    context.sql,
    context.entity.accountId,
  )?.creatorId;
  return maker !== undefined && OwedOps.hasLine(context, maker);
}

/** Whoever made the agent has something to put right about it (OwedOps.owe). Nothing awaited since it was written. */
function oweMaker(
  context: Account.Context,
  agent: Account.BotDef,
  session: string,
  said: string | Line,
  kind: Session.Owed["kind"],
  now: number,
  fold?: Fold,
): void {
  const to = AgentsSql.selectTree(context.sql, agent.accountId)?.creatorId;
  if (to === undefined) return;
  const line =
    typeof said === "string"
      ? { title: said, url: agentPage(agent.login) }
      : said;
  OwedOps.owe(context, { to, as: "maker", kind, session, ...line, fold }, now);
}

/** One delivery to whoever made the agent, about where it stands (1); a failure is logged. */
async function tellMaker(
  access: SessionOps.RunnerAccess,
  agent: Account.BotDef,
  title: string | Line,
  kind: string,
  now: number,
  fold?: Fold,
): Promise<void> {
  const to = AgentsSql.selectTree(
    access.context.sql,
    agent.accountId,
  )?.creatorId;
  if (to === undefined) return;
  await tellAbout(access, agent, to, title, kind, now, fold);
}

/** One delivery to the person who answers for the agent (1); a failure is logged. */
async function tellPerson(
  access: SessionOps.RunnerAccess,
  agent: Account.BotDef,
  title: string,
  kind: string,
  now: number,
): Promise<void> {
  await tellAbout(
    access,
    agent,
    SessionOps.personOf(access.context, agent),
    title,
    kind,
    now,
  );
}

/** The most repositories a line names; the rest are counted. */
const LEFT_NAMED = 3;

/**
 * Work an ended session left that its runner couldn't push, said once as it ends; undefined when
 * there's none. `skipped` alone isn't said: a clone that was never githost's to push is left where it
 * is by design. Why each failed is on its session (`kept`), and never in the line.
 */
function leftLine(
  agent: Account.BotDef,
  kept: readonly Inbound.KeptWork[] | null,
): string | undefined {
  const failed = (kept ?? []).filter((k) => k.result === "failed");
  if (failed.length === 0) return undefined;
  const unpushed = failed.filter((k) => k.repo !== Inbound.WHOLE_FOLDER);
  const folderLost = unpushed.length < failed.length;
  // Nothing refused a push: what's only in the folder may be a clone githost was never asked to take.
  if (unpushed.length === 0)
    return (
      agent.login +
      "'s session ended and its folder couldn't be saved, so anything it hadn't pushed may be lost"
    );
  const names = unpushed.flatMap((k) => {
    const name = k.repository ?? (k.repo === "." ? undefined : k.repo);
    return name === undefined ? [] : [name];
  });
  const more = names.length - LEFT_NAMED;
  const where =
    names.length === 0
      ? ""
      : " in " +
        names.slice(0, LEFT_NAMED).join(", ") +
        (more > 0 ? " and " + String(more) + " more" : "");
  return (
    agent.login +
    "'s session ended with work" +
    where +
    " that couldn't be pushed" +
    (folderLost
      ? ", and its folder couldn't be saved, so that work may be lost"
      : ": it's only in the agent's folder where it ran")
  );
}

/** A session left on a computer that didn't come back within a day (leaveLost), as its person reads it. */
function lostLeftLine(agent: Account.BotDef, session: Session.Val): string {
  const computer = Starting.goneComputer(session) ?? "its old computer";
  return (
    agent.login +
    "'s session on " +
    computer +
    " ended without pushing what it hadn't pushed, since " +
    computer +
    " didn't come back within a day: that work is only in the agent's folder there"
  );
}

/** What tellAbout says that asks nothing of a person: it arrives read already. */
const INFORMATION: ReadonlySet<string> = new Set(["resumed", "waiting"]);

/** A line about an agent, and the page its one act is on, when that isn't the agent's page. */
interface Line {
  readonly title: string;
  readonly url: string;
}

/**
 * What went wrong, told to whoever answers for the agent: one line in plain words, opening its one
 * act (program#393). "scout can't use your Claude login" opens where it's signed in again;
 * "scout ran out of budget", its fund box; a cause of githost's own, or one nobody named, "planner
 * didn't start: githost couldn't run it just now", its start. The runner's own text never reaches
 * the line: it stays on the agent's session.
 */
function failure(
  context: Account.Context,
  agent: Account.BotDef,
  /** What it was doing, for a cause with no words of its own. */
  what: "start" | "wake" | "stopped",
  ending: Stopped,
  /** What brought on the start, when it wasn't by hand: "hook triage in mona/site asked". */
  brought?: string,
  /** What a start that failed leaves as it was, once more of it is to say (stillOn). */
  still = "",
): Line {
  // Which cause it is, and what a person is told of it, are the causes table's (ending.ts).
  const told = Ending.toldOf(ending, what === "wake");
  const page = agentPage(agent.login);
  const url =
    told.act === "login"
      ? claudeSignInPage(context, agent)
      : told.act === "saved-login"
        ? SAVED_LOGIN_PAGE
        : told.act === "fund"
          ? page + "?tab=sessions&fund=1#fund"
          : told.act === "billing"
            ? "/settings/billing"
            : told.act === "look"
              ? page + "?tab=sessions"
              : told.act === "renew"
                ? page + "?tab=sessions&confirm=renew#renew"
                : page + "?tab=sessions&start=1";
  const asked = brought === undefined ? "" : " (" + brought + ")";
  if (told.words !== null)
    return { title: agent.login + " " + told.words + asked + still, url };
  const title =
    what === "stopped"
      ? agent.login + " stopped without being asked"
      : agent.login +
        (what === "start" ? " didn't start" : " didn't wake") +
        asked +
        ": githost couldn't run it just now" +
        still;
  return { title, url };
}

/**
 * `session` was to go on from the one it renews on another model, and didn't start: what the agent is on still, to end
 * the line that says so, since whoever asked for a smaller one would think that it's on that (githost#1185). "" where
 * that isn't so, or the old one has ended.
 */
function stillOn(context: Account.Context, session: Session.Val): string {
  if (session.renews === null || session.model === null) return "";
  const was = SessionSql.select(context.sql, {
    accountId: session.accountId,
    id: session.renews,
  });
  if (was === undefined || was.state === "ended" || was.model === session.model)
    return "";
  return (
    ". It's still on " +
    (was.model === null ? "the model it had" : modelLabel(was.model))
  );
}

/** Where a person saves their Claude sign-in for Remote Control: one of their own Codespaces secrets. */
const SAVED_LOGIN_PAGE = "/settings/codespaces";

/**
 * Where what the agent calls Claude with is put right: under Remote Control in githost's own container, the
 * sign-in its person saved; else its person's Runners, with their computers and a way to the secret it runs on.
 * An organization's only its owners may open, and whoever hears this may not be one, so for its agent it's the agent's
 * start form, which says who may set the secret.
 */
function claudeSignInPage(
  context: Account.Context,
  agent: Account.BotDef,
): string {
  if (
    SessionSql.selectRemoteControl(context.sql, agent.accountId) &&
    SessionSql.selectOpen(context.sql, agent.accountId)?.place === "githost"
  )
    return SAVED_LOGIN_PAGE;
  return EndingOps.personOf(context, agent) === agent.ownerId
    ? "/settings/runners"
    : agentPage(agent.login) + "?tab=sessions&start=1";
}

/** How long a line about the agent that didn't arrive is tried again: past this it's old news. */
const ABOUT_TRIED_MS = 3_600_000;

/**
 * One delivery to `to` about the agent: its maker, or the agent itself (1). One that fails is logged, and tried again
 * from the agent's queue (session/about) unless it was refused for good.
 */
async function tellAbout(
  access: SessionOps.RunnerAccess,
  agent: Account.BotDef,
  to: number,
  said: string | Line,
  kind: string,
  now: number,
  fold?: Fold,
  /** As deliverAbout's: the same however late it's said again. */
  key: number = now,
): Promise<void> {
  try {
    await deliverAbout(access, agent, to, said, kind, now, fold, key);
  } catch (error) {
    console.error(failureLine(`session: telling of the agent ${kind}`, error));
    if (SessionOps.isFinalRefusal(error)) return;
    const line =
      typeof said === "string"
        ? { title: said, url: agentPage(agent.login) }
        : said;
    sayAgain(access.context, {
      ...line,
      to,
      kind,
      at: now,
      key,
      fold,
      attempt: 1,
    });
  }
}

/**
 * One line about the agent, to say from its queue at once. Call it in the step that writes what it's about: said after
 * that step instead, it's lost where the request stops in between, since whoever sent it finds the step taken when it
 * tries again (githost#1092).
 */
function queueAbout(
  context: Account.Context,
  about: Omit<Session.About, "attempt">,
): void {
  QueueSql.enqueue(
    context.sql,
    { type: "session/about", about: { ...about, attempt: 0 } },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: Date.now() },
  );
}

/** Work that's left where a session ended and nowhere else (leftLine, lostLeftLine), to the agent's person. */
function queueUnsaved(
  context: Account.Context,
  agent: Account.BotDef,
  title: string,
  at: number,
  fold?: Fold,
): void {
  queueAbout(context, {
    to: SessionOps.personOf(context, agent),
    title,
    url: agentPage(agent.login),
    kind: "unsaved",
    at,
    fold,
  });
}

function sayAgain(context: Account.Context, about: Session.About): void {
  QueueSql.enqueue(
    context.sql,
    { type: "session/about", about },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + Session.listedRetryMs(about.attempt - 1),
      failing: true,
    },
  );
}

/** The session/about message (must not be lost; never throws): the same line, with the time it was first said. */
async function tellAboutAgain(
  context: Account.Context,
  about: Session.About,
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const { to, title, url, kind, at, key, fold, settled } = about;
  try {
    await deliverAbout(
      { context, rid: crypto.randomUUID() },
      agent,
      to,
      { title, url },
      kind,
      at,
      fold,
      key,
      { settled },
    );
  } catch (error) {
    console.error(failureLine(`session/about: failed ${kind}`, error));
    if (!SessionOps.isFinalRefusal(error) && Date.now() < at + ABOUT_TRIED_MS)
      sayAgain(context, { ...about, attempt: about.attempt + 1 });
  }
}

/**
 * What tellAbout says that someone has to act on: to an agent it's `delegated`, ready for it, so it
 * wakes a supervisor that's asleep. `machine-limit` is to the agent itself, while it runs: it goes into
 * the turn it's in, the last one before its container stops. The rest reaches an agent in its next turn.
 */
const ACT_NEEDED: ReadonlySet<string> = new Set([
  "ended",
  "wake-refused",
  "lost",
  // What that agent wrote or assigned was to start one of its own, and couldn't: it may be resting, sure it was heard
  // (githost#1117).
  "not-started",
  "unheard",
  "machine-limit",
  "repo-deleted",
  "key-asked",
]);

/** How else a line is said. */
interface How {
  /** What the line said is over: it's marked done, and none is made where there was none. To an agent, `now` is when that was said. */
  readonly settled?: boolean | undefined;
  /** To a person's phone too, under this heading (the Inbox's Delivery). */
  readonly push?: string | undefined;
}

/** One delivery to `to` about the agent (1), its event `kind` at `now`; throws when it fails. */
async function deliverAbout(
  access: SessionOps.RunnerAccess,
  agent: Account.BotDef,
  to: number,
  said: string | Line,
  kind: string,
  now: number,
  fold?: Fold,
  /** What tells this event from another of its kind: when it's said again, the same one. */
  key: number | string = now,
  { settled = false, push }: How = {},
): Promise<void> {
  const { context } = access;
  const toAgent = isAgentId(to);
  const { title, url } =
    typeof said === "string"
      ? { title: said, url: agentPage(agent.login) }
      : said;
  {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: to },
      rid: access.rid,
    });
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: to },
      {
        event: kind + ":" + String(agent.accountId) + ":" + String(key),
        repo: null,
        subject:
          toAgent || fold === undefined
            ? { type: toAgent ? "Session" : "AccountNotice", title, url }
            : {
                type: "AccountNotice",
                id: fold.incident,
                title,
                url,
                ...(fold.many === undefined
                  ? {}
                  : {
                      many: {
                        title: fold.many,
                        url: AGENTS_PAGE,
                        ...(fold.uncounted === undefined
                          ? {}
                          : { uncounted: fold.uncounted }),
                      },
                    }),
              },
        // A failure is ready for the person who answers for it; being back at work, or waiting on
        // a limit it carries on from by itself, is only for their information (program#393).
        reason: INFORMATION.has(kind)
          ? "state_change"
          : toAgent
            ? ACT_NEEDED.has(kind)
              ? "delegated"
              : "state_change"
            : "account",
        involved: null,
        // To the agent itself, githost is the one speaking. Named as its own act, the line would wait for its next
        // turn: an agent isn't woken for what it did itself (repo's wake-ops.ts isNews, githost#757).
        actor:
          to === agent.accountId
            ? null
            : {
                accountId: agent.accountId,
                kind: "Bot",
                ownerId: agent.ownerId,
              },
        retiredMentionId: null,
        watch: null,
        state: toAgent
          ? {
              v: now,
              now: {
                wake: settled
                  ? ""
                  : (kind === "wake-refused" ? "refused" : kind) +
                    "@" +
                    String(now),
              },
              was: { wake: "" },
            }
          : null,
        look: false,
        // An agent has no line that folds: what it was told is held as seen, and rings nobody.
        ...(toAgent ? (settled ? { quiet: true } : {}) : { settled }),
        ...(push === undefined ? {} : { push }),
        // Nothing for a person to do, so it's there for whoever looks back and asks for no look (githost#821).
        ...(INFORMATION.has(kind) && !toAgent ? { quiet: true } : {}),
        admin: false,
        at: now,
      },
    );
  }
}

/** Why an agent isn't working, as its maker is told it: the cause, and the runner's words. */
type Stopped = Pick<Ending.Ending, "cause" | "detail">;

/** The agent hears what became of what it left on a machine githost runs, in its next turn: it wakes nobody. In the step that notes it. */
function queueSaved(
  context: Account.Context,
  agent: Account.BotDef,
  session: Session.Val,
  work: Inbound.RetiredWork,
  kept: readonly Inbound.KeptWork[] | null,
): void {
  queueAbout(context, {
    to: agent.accountId,
    title: savedLine(
      session.place === "codespace",
      movedOffComputer(session),
      work,
      kept,
    ),
    url: agentPage(agent.login),
    kind: "left-work",
    at: Date.now(),
  });
}

/** The computer `session` was left on when its agent went on somewhere else (leaveLost), by name; undefined for any other. */
function movedOffComputer(session: Session.Val): string | undefined {
  return session.stopsBy === null || session.place === "codespace"
    ? undefined
    : (Starting.goneComputer(session) ?? "your old computer");
}

/** The one line a person has about `session`'s agent going on somewhere else: where it went, then where its work is. */
const movedFold = (session: Session.Val): Fold => ({
  incident: "moved-off:" + session.id,
});

/**
 * The computer an agent was moved off is back, and `session` ended there: its person's line about the move says
 * where what it hadn't pushed is, and opens the session that keeps the branch's name. With nothing to save, the
 * line has nothing left to say, and is done. In the step that ends it.
 */
function queueMovedSaved(
  context: Account.Context,
  agent: Account.BotDef,
  session: Session.Val,
  computer: string,
  kept: readonly Inbound.KeptWork[] | null,
): void {
  const branches = branchesOf(kept);
  const leftOut = Inbound.leftOutOf(kept);
  queueAbout(context, {
    to: EndingOps.personOf(context, agent),
    title:
      computer +
      " is back, and " +
      (branches !== undefined
        ? "what " +
          agent.login +
          " hadn't pushed there is saved, and not merged anywhere: " +
          branches +
          (leftOut === 0 ? "" : ". " + onlyThere(leftOut, "its"))
        : leftOut > 0
          ? onlyThere(leftOut, agent.login + "'s")
          : agent.login + " had left nothing to save there"),
    url: agentPage(agent.login) + "/sessions/" + session.id,
    kind: "moved-saved",
    at: Date.now(),
    fold: movedFold(session),
    key: session.id,
    settled: branches === undefined && leftOut === 0,
  });
}

/** The files a save left out, too large or too many, and where they are: in `whose` folder on that machine. */
const onlyThere = (files: number, whose: string): string =>
  (files === 1
    ? "1 file couldn't be saved, and is"
    : String(files) + " files couldn't be saved, and are") +
  " only in " +
  whose +
  " folder there";

/** The branches an end saved work on, each with its repository; undefined for none. */
function branchesOf(
  kept: readonly Inbound.KeptWork[] | null,
): string | undefined {
  const saved = (kept ?? []).filter((k) => k.result === null && k.ref !== null);
  if (saved.length === 0) return undefined;
  const more = saved.length - LEFT_NAMED;
  return (
    saved
      .slice(0, LEFT_NAMED)
      .map((k) => (k.ref ?? "") + " in " + (k.repository ?? k.repo))
      .join(", ") + (more > 0 ? " and " + String(more) + " more" : "")
  );
}

/** What queueSaved says: where its work is now, and that nobody merged it. `computer`: it was left on that one. */
function savedLine(
  codespace: boolean,
  computer: string | undefined,
  work: Inbound.RetiredWork,
  kept: readonly Inbound.KeptWork[] | null,
): string {
  const there = codespace
    ? "the codespace you worked in before"
    : (computer ?? "githost's machine") + ", where you worked before,";
  if (work === "gone")
    return (
      there.slice(0, 1).toUpperCase() +
      there.slice(1) +
      " was deleted before what you hadn't pushed there was saved"
    );
  if (work === "none")
    return "Your folder in " + there + " is gone, so nothing was saved from it";
  const branches = branchesOf(kept);
  const on = codespace ? "in " + there : "on " + there;
  const leftOut = Inbound.leftOutOf(kept);
  if (work === "saved" && branches === undefined)
    return leftOut === 0
      ? "There was nothing left to save " + on.replace(/,$/, "")
      : "Not everything you had " +
          on +
          " is saved. " +
          onlyThere(leftOut, "your");
  if (work === "saved")
    return (
      "What you hadn't pushed " +
      on +
      " is saved, and not merged anywhere: " +
      (branches ?? "") +
      (leftOut === 0 ? "" : ". " + onlyThere(leftOut, "your"))
    );
  return (
    "Some of what you hadn't pushed " +
    on +
    " couldn't be saved, and is still in your folder there" +
    (branches === undefined ? "" : ". The rest is saved: " + branches)
  );
}

/** What its person reads once an agent on computer `gone` starts again elsewhere: on githost, in a codespace of theirs, or on another computer. */
function movedWords(
  login: string,
  gone: string,
  kind: Session.On["kind"] | undefined,
): string {
  const where =
    kind === "githost"
      ? "on githost"
      : kind === "codespace"
        ? "in one of your codespaces"
        : "on another of your computers";
  return (
    `${login} runs ${where} now, since ${gone} went offline, ` +
    `in a new conversation. What it hadn't pushed is saved when ${gone} is back with githost-runner running.`
  );
}

/**
 * What a person can do about a down link, and why it's down where that's theirs to know. `renew`: a new
 * session may well connect. `sign-in`: only signing in to Claude mends it. `look`: a new session would
 * meet it again, so none is offered for the work it would end.
 */
const LINK_DOWN: Readonly<
  Record<
    RemoteControlCause,
    {
      readonly act: "renew" | "sign-in" | "look";
      readonly why: string | null;
    }
  >
> = {
  disconnected: { act: "renew", why: null },
  unreachable: { act: "renew", why: null },
  "did-not-start": { act: "renew", why: null },
  other: { act: "renew", why: null },
  "signed-out": { act: "sign-in", why: "Claude Code there is signed out" },
  "no-login": { act: "sign-in", why: "Claude Code there isn't signed in" },
  "other-account": {
    act: "sign-in",
    why: "Claude Code there is signed in to a different Claude account",
  },
  refused: { act: "look", why: "Claude refused the connection" },
  "asked-consent": {
    act: "look",
    why: "Claude Code there is asking whether to turn Remote Control on",
  },
  "refused-settings": {
    act: "look",
    why: "Claude Code there didn't take its settings",
  },
  "not-a-subscription": {
    act: "look",
    why: "Claude Code there isn't using a Claude subscription",
  },
  "org-policy": {
    act: "look",
    why: "the Claude organization it's signed in to doesn't allow it",
  },
  "base-url": {
    act: "look",
    why: "Claude Code there is set to call Claude at another address",
  },
  "nonessential-traffic": {
    act: "look",
    why: "Claude Code there has nonessential traffic turned off",
  },
};

/** The line about a down link, and the page its act is on. */
function linkDownLine(
  context: Account.Context,
  agent: Account.BotDef,
  cause: RemoteControlCause,
): Line {
  const { act, why } = LINK_DOWN[cause];
  const page = agentPage(agent.login);
  return {
    title:
      agent.login +
      "'s Remote Control link is down" +
      (why === null
        ? ": the Claude app can't reach it"
        : ", so the Claude app can't reach it: " + why),
    url:
      act === "sign-in"
        ? claudeSignInPage(context, agent)
        : act === "renew"
          ? page + "?tab=sessions&confirm=renew#renew"
          : page + "?tab=sessions",
  };
}

/**
 * What `to` wrote or assigned was to start the agent, and couldn't: `line` says why. It's theirs until the
 * agent is started (OwedOps.owe). Said once (1), and settled by nothing, where they've nothing to put right
 * (`once`: it isn't theirs to start, or is gone for good), or where their line says something that a start
 * wouldn't settle (OwedOps.stands). Nothing awaited since, but by the caller for what's said once.
 * `key`: when they wrote it, where the same words may be judged again. What's said once isn't kept, so only
 * their Inbox, which takes an event once, can tell that they've heard (githost#902).
 */
async function tellNotStarted(
  access: SessionOps.RunnerAccess,
  agent: Account.BotDef,
  to: number,
  line: Line & Pick<Session.Owed, "waits">,
  once: boolean,
  now: number,
  key: number = now,
): Promise<void> {
  const { context } = access;
  if (once || OwedOps.stands(context, to, "unconfirmed")) {
    await tellAbout(
      access,
      agent,
      to,
      line,
      "not-started",
      now,
      undefined,
      key,
    );
    return;
  }
  OwedOps.owe(
    context,
    { to, as: "above", kind: "not-started", session: "", ...line },
    now,
  );
}

/**
 * Its stop was asked for and its runner never said it stopped, so it may still be working and
 * spending: whoever can act on it hears, found as tellUnheard finds them (at most 2). A courtesy: its
 * page says so too, so a failure is logged.
 */
async function tellStopUnconfirmed(
  access: SessionOps.RunnerAccess,
  agent: Account.BotDef,
  session: string,
  now: number,
): Promise<void> {
  try {
    const to = await hearingAbove(access, agent);
    if (to !== undefined)
      OwedOps.owe(
        access.context,
        {
          to,
          as: "above",
          kind: "unconfirmed",
          session,
          ...failure(access.context, agent, "stopped", {
            cause: "stop-unconfirmed",
            detail: null,
          }),
        },
        now,
      );
  } catch (error) {
    console.error(
      failureLine("session: telling of a stop nothing confirmed", error),
    );
  }
}

/** Run states of an agent above that take a line in: asleep, it's woken to it. */
const HEARING: ReadonlySet<string> = new Set(["running", "asleep", "starting"]);

/**
 * Whom to tell of the agent: the first up its chain who takes deliveries (a person always does), as
 * their listing rows say (1, none when it's a person's own). With no chain known, its owner.
 */
async function hearingAbove(
  access: SessionOps.RunnerAccess,
  agent: Account.BotDef,
): Promise<number | undefined> {
  const chain = AgentsSql.selectTree(
    access.context.sql,
    agent.accountId,
  )?.chain;
  // No chain known: its owner answers for it.
  if (chain === undefined || chain.length === 0) return agent.ownerId;
  const firstPerson = chain.findIndex((id) => !isAgentId(id));
  const agents = (firstPerson < 0 ? chain : chain.slice(0, firstPerson)).slice(
    0,
    MAX_CHAIN_READ,
  );
  if (agents.length === 0) return chain[0];
  const { env } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "listing",
    aud: ["repo"],
    acting: { for: agent.ownerId },
    rid: access.rid,
  });
  const rows = new Map(
    (
      await TenantClient.listingRows(
        { TenantDomain: env.TenantDomain, token },
        { tenantId: agent.ownerId },
        agents,
      )
    ).agents.map((r) => [r.accountId, r]),
  );
  const hearing = agents.find((id) => {
    const row = rows.get(id);
    return (
      row !== undefined &&
      row.retiredAt === null &&
      row.revokedAt === null &&
      !row.readyForYou &&
      HEARING.has(row.run.state)
    );
  });
  return (
    hearing ??
    (firstPerson < 0 ? undefined : chain[firstPerson]) ??
    agent.ownerId
  );
}

/** The most agents above it read: a tree is at most this deep (agents-ops.ts MAX_TREE_DEPTH). */
const MAX_CHAIN_READ = 8;

/**
 * The session/line message, at the agent: deliver its line to its own Inbox (1). Must not be lost:
 * a send that may pass later (no answer, a 5xx, 408 or 429) queues its own successor with backoff;
 * one refused for good (any other 4xx) is logged and let go. Never throws. `attempt` counts the
 * failures before it.
 */
async function tellLine(
  context: Account.Context,
  line: Session.Line,
  attempt: number,
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  let done: boolean;
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: agent.accountId },
      rid: crypto.randomUUID(),
    });
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: agent.accountId },
      lineDelivery(agent, line),
    );
    done = true;
  } catch (error) {
    done = SessionOps.isFinalRefusal(error);
    console.error(
      failureLine(
        done ? "session/line: refused" : "session/line: failed",
        error,
      ),
    );
  }
  if (done) return;
  const now = Date.now();
  context.storage.transactionSync(() => {
    QueueSql.enqueue(
      context.sql,
      { type: "session/line", line, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  });
}

export type { Fold, How, Line, Stopped };

export {
  assignLine,
  modLine,
  enqueueLine,
  oweWakeRefused,
  tellWaiting,
  foldOf,
  lostAt,
  lostFold,
  oweLost,
  AGENTS_PAGE,
  makerHasLine,
  oweMaker,
  tellNotStarted,
  tellMaker,
  tellPerson,
  leftLine,
  lostLeftLine,
  failure,
  stillOn,
  tellAbout,
  tellAboutAgain,
  deliverAbout,
  queueMovedSaved,
  queueSaved,
  queueUnsaved,
  movedFold,
  movedOffComputer,
  movedWords,
  LINK_DOWN,
  linkDownLine,
  tellStopUnconfirmed,
  hearingAbove,
  tellLine,
};
