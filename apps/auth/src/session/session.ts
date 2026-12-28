// The session, usage and transcript aspects' wire types: an agent's work sessions on its owner's
// runners, what they used, and what they said. A session's job queue is its runner's RunnerQueue,
// in repo; its record is here, at the agent.

import type { CodespaceShut } from "@githost/lib/codespace-shut";
import {
  type SessionAsking,
  sessionAskingOfRow,
} from "@githost/lib/session-asking";
import {
  type SessionFailedTurn,
  sessionFailedTurnOfRow,
} from "@githost/lib/session-failed-turn";
import {
  type SessionSetup,
  sessionSetupOfRow,
} from "@githost/lib/session-setup";
import type * as Audit from "@githost/lib/audit";
import * as Started from "./started.ts";
import {
  remoteControlLinkOf,
  type RemoteControlLink,
} from "@githost/lib/remote-control";
import type { AgentImage } from "@githost/lib/agent-image";
import type { ModelChoice, RanOn, RunsOnFrom } from "@githost/lib/agent-model";
import type { AgentSize } from "@githost/lib/agent-size";
import {
  CANNOT_START,
  type CannotStart,
  cannotStartOf,
} from "@githost/lib/cannot-start";
import type { MachineState } from "@githost/lib/machine-state";
import type * as Account from "../account/account.ts";
import type * as InCodespaces from "../place/in-codespaces.ts";
import type * as Stop from "../stop/stop.ts";
import type * as Timer from "../timer/timer.ts";
import type * as Budget from "../budget/budget.ts";
import * as Inbound from "@githost/lib/inbound";
import { isCause, type Cause } from "@githost/lib/causes";
import {
  type DeletedWith,
  deletedWithOf,
} from "@githost/lib/codespace-deleted";
import { cutTo, isPlace, MAX_DETAIL, type Place } from "./ending.ts";

/** Sessions an agent keeps as rows of Session (newest); ended ones past it move to SessionPast as new ones start. */
const KEEP_SESSIONS = 200;
/** Ended sessions one start moves there, at most. */
const PRUNE_SESSIONS = 10;
/** A session list's page when none is asked, and the most it holds. */
const LIST_PAGE = 30;
const MAX_LIST_PAGE = 100;
/** Most a starter's first words (or a goal's message) may be, in characters. */
const MAX_MESSAGE = 10_000;
/** Most a goal's words may be, in characters: a sentence or a short paragraph, not a brief. */
const MAX_GOAL_TEXT = 2_000;
/** A session token lives an hour; its runner asks again. */
const SESSION_TOKEN_MS = 3_600_000;
/** A failed session/listed push is tried again after this, doubling with each failure up to the cap. */
const LISTED_RETRY_BASE_MS = 2_000;
const LISTED_RETRY_CAP_MS = 5 * 60_000;
/**
 * A stopping session still gets and verifies tokens this long after it began stopping (and a
 * retired agent's, after the retire), unless it has a time of its own (stopsBy); past it, a repeat
 * stop ends it.
 */
const LAST_HOUR_MS = 3_600_000;
/** The harness a session runs. */
const HARNESS = "claude-code";
/** Most turns one usage report carries: the plugin's backlog after failed posts. */
const MAX_TURNS = 20;
/** Most models one usage report names, across its turns. */
const MAX_MODELS = 8;
/** A prompt over this many tokens is long: a turn says what its long calls used apart (UsageTurnUse). */
const LONG_PROMPT = 100_000;
/** The goals GET /usage/goals lists when none is asked, and the most it lists. */
const GOALS_TOP = 10;
const MAX_GOALS_TOP = 50;
/** The days GET /usage/days gives when none is asked, and the most it gives. */
const DAYS = 30;
const MAX_DAYS = 92;

type SessionState = Inbound.SessionState;

/**
 * A goal: an issue (a number in a repository) or words alone, and an issue's can carry words too. A person handing
 * work on often has a sentence, not an issue, and filing one first is a step GitHub wouldn't ask; when there is an
 * issue it's the better goal, since its comments and subscribers carry corrections.
 */
type SessionGoal =
  | {
      readonly repo: string;
      readonly number: number;
      readonly text?: string | undefined;
    }
  | { readonly text: string };

/** The most kinds of thing a rest says it's waiting on (review, check, merge, mention, call, wake…). */
const MAX_REST_ON = 16;

/**
 * Who or what a rest waits on. The ids come from the agent's side, so whoever shows them looks them up
 * as the reader, and says nothing of a repository the reader can't read.
 */
interface SessionRestOn {
  /** review, check, merge, mention, message or watch. */
  readonly on: string;
  readonly account: number | null;
  readonly repoId: number | null;
  /** `issue/12`, `pull/7`, `run/41` or `commit/<sha>`, in that repository; for a question in a message, `message/<id>`. */
  readonly thing: string | null;
  /** The agent said it can't go on without this answer (`send`'s asks). Absent: it didn't say. */
  readonly asks?: true | undefined;
  /** When it asked, for what it asked: only what's written since answers it. Absent in one kept before each had its own: the rest's `at`. */
  readonly at?: number | undefined;
  /** When whom it asked wrote back since (session-ops takeAnswers): it waits for them no more. */
  readonly answeredAt?: number | undefined;
  /** What answered it was the pull request's merge (session-ops takeMerge), by `account`, who may have written nothing. */
  readonly merged?: true | undefined;
  /** What ended it was `account` closing the question, who wrote nothing (session-ops takeAnswers). */
  readonly closed?: true | undefined;
}

/**
 * A session's rest with its goal unmet: `waiting` on `on`; `idle`, nothing pending; or `stalled`,
 * nothing pending and a nudge got nothing done.
 */
interface SessionRest {
  readonly as: "waiting" | "idle" | "stalled";
  readonly on: readonly string[];
  /** Whose or what each kind is, where githost holds it, as the agent's plugin passed it on. */
  readonly what: readonly SessionRestOn[];
  /** People are all it waits for. */
  readonly personOnly: boolean;
  readonly at: number;
  /** When it asked to be woken, at the earliest; null: it didn't. */
  readonly wakeAt: number | null;
  /**
   * When what it waits on stops counting, so it's asked to look at its goal again: an hour after its
   * last word to an agent, a day after one to a person or a watch it set. null: something else will
   * move it, as a review does.
   */
  readonly lookAt: number | null;
}

/**
 * What started a session when no one asked by hand: a mod (SessionModCause) or an assignment
 * (SessionAssignmentCause). Every kind names its `repo`, so what each set off can be summed by
 * (kind, repo, hook) alike (hooks-overlap's rule-started spend).
 */
type SessionCause = SessionModCause | SessionAssignmentCause;

/**
 * Someone assigned the agent an issue or a pull request, and githost started it as them, with that as
 * its goal (program#393 journey 4). `by` is the assigner: the session's startedBy too.
 */
interface SessionAssignmentCause {
  readonly kind: "assignment";
  /** The repository the issue is in, `name` as owner/name. */
  readonly repo: { readonly repoId: number; readonly name: string };
  readonly issue: number;
  /** It's a pull request. Absent: an issue. */
  readonly pull?: true;
  readonly by: { readonly accountId: number; readonly login: string };
}

/** POST /session/program: a program's lead started for the person who pressed Start (proposal-steps.ts). */
interface SessionProgramStart {
  /** The start's id: asked again, it answers the session it began. */
  readonly id: string;
  /** The person's login, for who the session says started it. */
  readonly login: string;
  readonly goal: SessionGoal;
  readonly message: string;
  readonly role: NonNullable<SessionStartBody["role"]>;
  readonly cause: Audit.Cause;
}

/**
 * A mod whose hook called `$.start`, as its run and what set it off. Its
 * words are the session's message.
 */
interface SessionModCause {
  readonly kind: "mod";
  /** The repository the hook ran in, `name` as owner/name. */
  readonly repo: { readonly repoId: number; readonly name: string };
  /** The hook's run there (its push-hooks runs). */
  readonly run: number;
  readonly hook: string;
  /** What set it off: GitHub's event name, its subject, and whose act it was. */
  readonly event: string;
  readonly subject: { readonly type: string; readonly id: string };
  readonly by: { readonly accountId: number; readonly login: string };
  /** It came by git, whose author lines can name anyone. */
  readonly brought: boolean;
  /** It was about a pull request from a fork. Absent: it wasn't. */
  readonly fork?: boolean;
  /** Who chose the agent, when the event named it (start: {assignee} or {reviewer}). */
  readonly picker?: { readonly accountId: number; readonly login: string };
}

/** What a mod's start was answered, kept by its key: the session started, why not, or both, when it had that one already. */
interface SessionModStart {
  readonly key: string;
  readonly session: string | null;
  readonly why: string | null;
}

/** A role's guide, read from a program repository at a commit. */
interface SessionGuide {
  readonly role: string;
  /** The program's repository, `owner/name`. */
  readonly program: string;
  readonly commit: string;
  readonly text: string;
  /** It was longer than the limit, and cut. */
  readonly cut: boolean;
  /** The files it was assembled from, in order. */
  readonly files: readonly string[];
  /**
   * When it was set: the session's startedAt when it came with the start, else in ms and strictly
   * later than the last (MAX(now, last + 1)), so a plugin that says each setAt once says a recast
   * within the same millisecond too.
   */
  readonly setAt: number;
  readonly setBy: number;
}

/**
 * A session's guide as a reader has it (reading.ts). `text` is files of the program's repository; `program`, `commit`
 * and `files` name it and them. Each is null for a reader it's left out for: a guide always has them.
 */
interface SessionGuideSeen extends Omit<
  SessionGuide,
  "program" | "commit" | "files" | "text"
> {
  readonly program: string | null;
  readonly commit: string | null;
  readonly files: readonly string[] | null;
  readonly text: string | null;
}

/** PUT /stop's answer: the stop that stands, and the session it's ending, if the agent has one. */
interface SessionStopped {
  readonly stopped: Stop.Said;
  readonly session: {
    readonly id: string;
    readonly state: SessionState;
  } | null;
}

/** A session as the agent's record keeps it. */
/** A question open in a session as a reader sees it: its kind only to the person who may answer it. */
interface SessionAskingSeen {
  readonly for: string | null;
  readonly since: number;
}

interface SessionView {
  readonly id: string;
  readonly runner: string;
  readonly runnerOwnerId: number;
  readonly harness: string;
  readonly state: SessionState;
  readonly since: number;
  readonly startedAt: number;
  readonly startedBy: number;
  readonly goal: SessionGoal | null;
  /** It has one, which the reader's token doesn't read (reading.ts): `goal` is null, and so are its cause and what woke it and was kept. */
  readonly goalWithheld?: boolean | undefined;
  readonly message: string | null;
  /** The session this one renewed (a fresh start). */
  readonly renews: string | null;
  /** The stopped session whose conversation this one resumes. */
  readonly resumes: string | null;
  /** Whether it did: null until its runner answers, or when it resumes none. */
  readonly resumed: boolean | null;
  readonly freshWhy: string | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly endedAt: number | null;
  readonly endedWhy: string | null;
  /**
   * Why it isn't working, as a key of the causes table: why it ended, or why its last wake was
   * refused while it sleeps (`wakeRefused`). Null while nothing stands against it, or where nobody
   * named a cause; its words are read then (ending.ts).
   */
  readonly stopCause: Cause | null;
  /** Running, but nothing takes its deliveries (since when). */
  readonly unheardAt: number | null;
  /** Why its runner last refused to wake it, while it's asleep. */
  readonly wakeRefused: string | null;
  /**
   * Asleep on its owner's Claude limit until then (ms): nothing wakes it before, and githost wakes it
   * then to carry on. Null otherwise.
   */
  readonly waitsUntil: number | null;
  /**
   * When its Inbox wakes it again if nothing takes what waits (ms), as its last wake said. Null once something
   * did, or where that was the last try. Read beside `wakeRefused`: past, or with nothing refused, it says nothing.
   */
  readonly wakeAgainAt: number | null;
  /**
   * Starting, or asleep and asked awake, while as many of its owner's agents run as may at once: it goes
   * on when one finishes. Absent otherwise.
   */
  readonly queued?: boolean | undefined;
  /** Whether it runs under Remote Control: its runner has said its link. */
  readonly remoteControl: boolean;
  /**
   * Its Remote Control link (`https://claude.ai/code/…`), only for the person whose Claude login it
   * runs on, the one person it opens for (session-ops.ts withLink). Null for anyone else, or without one.
   */
  readonly remoteControlUrl: string | null;
  /**
   * Whether the Claude app can reach it over that link, since when, and why not, as its runner last
   * said. Null while it isn't running, when nothing holds a link open, and until its runner says.
   */
  readonly remoteControlLink: RemoteControlLink | null;
  /**
   * The question Claude Code has open in it, such as whether it may run a command (githost#760); null for
   * none. `for`, its kind, only for the person who may answer it, and null for anyone else (session-ops.ts
   * withLink). Asleep, it's what nobody had answered as it fell asleep, gone once it's woken.
   */
  readonly asking: SessionAskingSeen | null;
  /** How the setup its repository asks for went on its machine (devcontainer.json); null for nothing to say. */
  readonly setup: SessionSetup | null;
  /**
   * Running, and Claude refused its last turn (githost#915): it does nothing until another begins. Null for no such
   * thing, or where its runner doesn't say; left out by an Account that doesn't know of it, which is the same to a reader.
   */
  readonly failedTurn?: SessionFailedTurn | null | undefined;
  /**
   * The model it runs on and its effort, as it was started, and where each came from. Null until its
   * start is prepared, and for an ended session githost didn't record them for, which can't be known now.
   */
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelFrom: RunsOnFrom | null;
  readonly effortFrom: RunsOnFrom | null;
  /**
   * What its newest answer really ran on, which can differ: a harness may run a level it doesn't know
   * as another, and another model may answer. Null until its runner has said.
   */
  readonly ran: RanOn | null;
  readonly goalSetAt: number;
  readonly goalSetBy: number;
  readonly goalVersion: number;
  readonly endedBy: number | null;
  /** A mod's start: which, and what set it off. Null for a start by hand. */
  readonly cause: SessionCause | null;
  /** Who last woke it, and when ("Woken by …"); null until something does. */
  readonly wokenBy: number | null;
  readonly wokenAt: number | null;
  /**
   * What of theirs woke it (something they wrote, an assignment, a review request, a message); null when
   * it was nothing it can name. Its repository, or message, may be one the reader can't see: show it
   * only to someone who reads it.
   */
  readonly wokenFrom: Inbound.WakeFrom | null;
  /** What else woke it beside, when more than one thing did; null when one did. */
  readonly wokenAlso: SessionWokenAlso | null;
  /**
   * Not where it would have run first, and why: on githost, though its agent runs on a computer first; or
   * on another computer than the one its conversation was on, which was offline (githost#237). Null otherwise.
   */
  readonly overflowed: SessionOverflow | null;
  readonly kept: readonly Inbound.KeptWork[] | null;
  readonly guide: SessionGuideSeen | null;
  /** Where it runs: githost's own container, a person's codespace or their computer; null where it isn't known. */
  readonly place: Place | null;
  /**
   * Of a retired agent's in its person's codespace, or one its agent left there to go on somewhere else: what became
   * of what it hadn't pushed. `later`: it's saved as that
   * codespace next starts; one that was tried and couldn't be is asked for again a day on, and `kept` says what of.
   * `left`: it stays in the agent's folder there, as githost can't take it, and nobody asks again. `endedWhy` says
   * each in words. Null for any other session, and until its codespace has answered. On githost's own machine it's
   * only ever `later`, for the hour at most that one which had ended already has to be saved (askFolder), and
   * readers aren't told it: `endedWhy` says it.
   */
  readonly retiredWork: Inbound.RetiredWork | null;
  /**
   * The codespace it ran in was deleted, why, and what of the agent's went with it, in numbers (githost#860). Null for
   * any other session, one deleted before githost kept this included.
   */
  readonly deletedWith: DeletedWith | null;
}

/** The runner's own words, cut to MAX_DETAIL; null when there are none. */
const wordsOf = (text: string): string | null =>
  text === "" ? null : cutTo(text, MAX_DETAIL);

/**
 * Whether a live session is asleep only for want of budget: its last turn, or a wake, was refused
 * because the budget was spent (claude-ops' SPENT, as a container's turn fails on it). Funding it, or
 * starting it again once funded, wakes it where it stopped (githost#126).
 */
function waitsOnBudget(
  session: Pick<SessionVal, "state" | "wakeRefused" | "stopCause">,
): boolean {
  return (
    session.state === "asleep" &&
    session.wakeRefused !== null &&
    session.stopCause === "budget"
  );
}

/**
 * Whether a live session is asleep only for what it calls Claude with: there's no secret it can use (githost's
 * own door refused its turn: githostd's cause.rs, NoKey), Claude refused its key as its container started, or
 * Claude turned away the sign-in it had (Credential, or the one saved for Remote Control); or a message's wake since. Starting it again once that's put right wakes it where it stopped, as a message does.
 */
function waitsOnKey(
  session: Pick<SessionVal, "state" | "wakeRefused" | "stopCause">,
): boolean {
  return (
    session.state === "asleep" &&
    session.wakeRefused !== null &&
    (session.stopCause === "no-key" ||
      session.stopCause === "key-refused" ||
      session.stopCause === "sign-in-refused" ||
      session.stopCause === "credential")
  );
}

/**
 * Whether a live session is asleep because its Claude Code kept crashing in the middle of its turn, and
 * githost stopped waking it (repo's cut-ops.ts). Its page's Start it again wakes it where it stopped, and
 * so does a start by whoever may start it (githost#240).
 */
function keptCrashing(
  session: Pick<SessionVal, "state" | "wakeRefused" | "stopCause">,
): boolean {
  return (
    session.state === "asleep" &&
    session.wakeRefused !== null &&
    session.stopCause === "harness-failed"
  );
}

/**
 * Whether a live session is asleep because something stopped it, or refused to wake it, and nothing but a start, a
 * wake or a message brings it back: a start by hand goes on with it (githost#821). Not one that sleeps because its
 * turn is over, or on its owner's Claude limit.
 */
function stoppedAsleep(
  session: Pick<SessionVal, "state" | "wakeRefused" | "waitsUntil">,
): boolean {
  return (
    session.state === "asleep" &&
    session.wakeRefused !== null &&
    session.waitsUntil === null
  );
}

/** What lists show of an agent's session. */
interface SessionCompact {
  readonly state: SessionState | "unheard" | "none";
  readonly since: number | null;
  readonly session: string | null;
}

/**
 * The compact state with why its run isn't working, as its home's listing keeps it (account/run):
 * `none`, why its newest session ended (`last`); asleep, why its last wake was refused; null otherwise,
 * and where nobody named a cause. Read from the rows the compact state reads already.
 */
interface SessionRun extends SessionCompact {
  readonly cause: Cause | null;
  /** With `none`: its newest ended session, the run that ended; null otherwise, or when it has had none. */
  readonly last: string | null;
  /** That one went with its codespace before a conversation began in it, so it didn't start (githost#983). */
  readonly unbegun?: true | undefined;
}

/** The run its home was last told, with the computer its live session was on then (SessionState's told columns). */
interface SessionTold extends SessionRun {
  readonly computer: string | null;
}

/** What SessionState says its home was last told; undefined: nothing yet, or a state it doesn't know. */
function toldOf(row: SessionStateRow): SessionTold | undefined {
  const state = row.toldState;
  if (state === null) return undefined;
  if (state !== "unheard" && state !== "none" && !isSessionState(state))
    return undefined;
  return {
    state,
    since: row.toldSince,
    session: row.toldSession,
    cause: isCause(row.toldCause) ? row.toldCause : null,
    last: row.toldLast,
    computer: row.toldComputer,
  };
}

/** POST /session: start the agent's session. */
interface SessionStartBody {
  /** The runner; null: the owner's pick. */
  readonly runner: string | null;
  readonly goal: SessionGoal | null;
  readonly message: string | null;
  /**
   * The role to read from `program`; null: none. Left out, a renew and a start that goes on from a
   * stopped session keep the role that one had.
   */
  readonly role?:
    | { readonly program: string; readonly role: string }
    | null
    | undefined;
  /** The repositories the runner clones, `owner/name` each (parseRepos); left out: the goal's. */
  readonly repos?: readonly string[] | undefined;
  /** End a live session and start a new one in its folder. */
  readonly fresh: boolean;
  /** Resume the last stopped session's conversation, if it can; with `fresh`, the one it ends (githost#888). */
  readonly resume: boolean;
  /**
   * False: asleep on a computer that went offline or that its person stopped, it doesn't wait for it, and starts now
   * wherever else it may (githost#237). Left out, it waits first, unless `runner` names somewhere.
   */
  readonly wait?: boolean | undefined;
  /**
   * In githost's own container: its size from this start on (lib's agent-size.ts). Left out, it keeps
   * the size it has, the smallest for a new one. Refused for a start on a computer.
   */
  readonly size?: AgentSize | undefined;
  /**
   * In githost's own container: what it runs from this start on (lib's agent-image.ts). Left out, it
   * keeps the image it has, the standard one for a new one. Refused for a start on a computer.
   */
  readonly image?: AgentImage | undefined;
  /**
   * Whether the agent's sessions run under Remote Control, so its owner can talk to it live from the
   * Claude app, from this start on: true turns it on, false off. Left out, it keeps what it has (off
   * for a new one). Only the person whose Claude login it runs on turns it on; any person who may start
   * the agent turns it off. Such a session runs on that login rather than through githost's door, so
   * its spend is counted from its usage reports, after the fact: a turn can go past the budget before
   * it's stopped.
   */
  readonly remoteControl?: boolean | undefined;
  /**
   * The model it runs on and how hard it thinks, from this start on, in its harness's own words (lib's
   * agent-model.ts). Left out, each keeps what was chosen for it; null chooses nothing, and with
   * nothing chosen it's its role's file's, else its maker's, else githost's default.
   */
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
}

/**
 * What an agent may start agents on (#236): model names matched exactly, and the most
 * effort; null in either: any.
 */
interface SessionModelLimit {
  readonly models: readonly string[] | null;
  readonly effort: string | null;
}

/** PUT /session/model: choose either for its next session; null: choose nothing. Left out: as it was. */
interface SessionModelBody {
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
}

/** What a start or recast still has to do from the agent's queue: its role's guide to read, its runner's job to queue. */
type SessionPending = "guide" | "runner";

/** Why a computer can't run a session now: it's offline, runs as many as it may, or no agent can start there. */
type SessionShort = "offline" | "full" | CannotStart;

/**
 * What a start waits for where it went: its computer, or in its person's codespaces (program#474), one there
 * to finish, a sign-in to Claude, or its person: to let agents work there again, or, where they stopped the
 * codespace, to let this one go on. Or for a limit for the month on their cloud machines, which keeps it asleep.
 */
type SessionStartWaits =
  | SessionShort
  | InCodespaces.Waits
  | "limit"
  | "stopped";

/**
 * Why a session is on githost or another computer rather than where it would have gone: its computer
 * was offline or full or couldn't start any agent (githost#639), or was removed with none left, and nobody
 * chose where it runs (githost#237). A sign-in under way there is waited for, and never moves it.
 */
type SessionOverflow = Exclude<SessionShort, "signing-in"> | "removed";

/**
 * POST /session's answer to a person where the agent has nowhere to run (githost#870): the start waits, with all it
 * asked, and is made as them once there's a key, a computer or a codespace for it.
 */
interface SessionWaitingStart {
  readonly id: null;
  /** Since when: this start. */
  readonly waitsToStart: number;
  /** Why it can't run yet and what to do about it, and that as a word (PickRefused). */
  readonly why: string;
  readonly type: string;
}

/** POST /session/program's answer: the session; null while its start waits for somewhere to run. */
interface SessionProgramStarted {
  readonly session: string | null;
}

/**
 * POST /session's and PUT /session/role's answer: the session, what's still `pending` for it (none
 * once it's all done), and whether this was the same start asked again (`again`), answered with the
 * session it started.
 */
interface SessionStarted extends SessionView {
  readonly pending: readonly SessionPending[];
  readonly again: boolean;
  /** Why it isn't running yet: what it waits for where it went, which has it then. */
  readonly waits?: SessionStartWaits;
  /** The place it went, to whoever started it just now; absent for a start asked again. */
  readonly on?: SessionOn;
  /**
   * It left a codespace its person had stopped, and what it hadn't pushed is still there: its name, null to
   * anyone but that person (githost/program#474).
   */
  readonly filesIn?: { readonly name: string | null };
}

/** Where a start went, in what a person calls it (githost#583). */
interface SessionOn {
  readonly kind: "computer" | "codespace" | "githost";
  /** Null for githost's container, and for a codespace to anyone but its person. */
  readonly name: string | null;
  /**
   * The codespace, to its person alone: its address, whether it's asleep, and whether Claude is signed in there as it
   * last said (null: it hasn't said). A sign-in can end while it's asleep, so only one that's up is sure.
   */
  readonly codespace?: {
    readonly name: string;
    readonly asleep: boolean;
    readonly signedIn: boolean | null;
  };
  /** While it waits: where else its starter could start it now. */
  readonly others: readonly {
    readonly name: string;
    /** `githost`: its own container, for one that waits where its conversation is, in a new one. */
    readonly kind: "computer" | "codespace" | "githost";
  }[];
}

/** PUT /session/goal. */
interface SessionGoalBody {
  readonly goal: SessionGoal | null;
  readonly message: string | null;
}

/** PUT /session/role. */
interface SessionRoleBody {
  readonly role: { readonly program: string; readonly role: string } | null;
}

/**
 * GET /session/reach, at the agent: what a comment box needs of it, by id (a front resolves
 * logins, the viewer's and the agent's roles on the comment's repository, and the goal's title).
 */
interface SessionReach {
  readonly ownerId: number;
  /** The account that made it (a person, an org's member, or an agent); null if unknown. */
  readonly creatorId: number | null;
  /** Its chain, creator first. */
  readonly chain: readonly number[];
  /** Its live session's state and goal, and whether it's on a person's own machine; null when none is live. */
  readonly session: {
    readonly state: SessionState;
    readonly goal: SessionGoal | null;
    readonly machine: boolean;
  } | null;
  /** Someone stopped it: it stays so until it's started again. False where it simply isn't running. */
  readonly halted: boolean;
  /**
   * What the viewer addresses to it now starts it again (wakeCanceled): its last session was ended by somebody, and it
   * answers to them. False while it has a live session, was stopped or never ran, and to anyone else.
   */
  readonly startsAgain: boolean;
  /** What its start or its wake waits on its person for; null: nothing, or the viewer may not read its sessions. */
  readonly held: SessionListHeld | null;
  /**
   * When the Claude usage limit it sleeps on resets (ms), and it goes on by itself; null: it isn't waiting on one, or
   * the viewer may not read its sessions.
   */
  readonly limitedUntil: number | null;
  /**
   * Since when (ms) it runs with nothing taking what's sent to it (Session.unheardAt); null: it takes messages, or
   * the viewer may not read its sessions.
   */
  readonly unheardAt: number | null;
  /** It waits for an answer to a question of its own, and reads nothing before; false too where the viewer may not read its sessions. */
  readonly asks: boolean;
  /** Its budget is spent: nothing reaches it until it's funded. */
  readonly exhausted: boolean;
  /** The viewer is its person owner or in its chain: they may start and fund it. */
  readonly manage: boolean;
  /**
   * The viewer may read its sessions, so how it stands is theirs to know from any repository. Where
   * false, a front shows it only on a repository the agent works in.
   */
  readonly sees: boolean;
}

/**
 * A line the agent hears in its Inbox:
 * its live session's goal or role set anew by someone else. One delivery, reason `goal`, subject the
 * session; its event id makes a retried send land once.
 */
type SessionLine =
  | {
      readonly kind: "goal";
      readonly session: string;
      /** The goal's version after the change: the event's and the slot state's. */
      readonly version: number;
      /** The goal now and before, as goalKey says them ("" for none). */
      readonly now: string;
      readonly was: string;
      /**
       * It has no goal now, and no words came with that: news for its next turn, which wakes nobody (githost#819).
       * Absent: it's told at once.
       */
      readonly over?: true | undefined;
      readonly by: number;
      readonly at: number;
    }
  | {
      readonly kind: "role";
      readonly session: string;
      /** The role set; null when it was cleared. */
      readonly role: string | null;
      /** `role@commit` now ("" for none), and the role before ("" for none). */
      readonly now: string;
      readonly was: string;
      readonly by: number;
      readonly at: number;
    }
  | {
      /**
       * Nobody answered what it rested on: look at the goal again (goal/look). githost's own nudge, so
       * no one's act: a wake for it names no one, not whoever set the goal.
       */
      readonly kind: "look";
      readonly session: string;
      readonly goal: string;
      readonly at: number;
    };

/** GET /session/list?before=&limit=. */
/** What one session used, and is doing. */
interface SessionUsage {
  readonly activity: UsageActivity;
  /** Since when it has been doing that. */
  readonly activitySince: number;
  /** Its latest turn's own time. */
  readonly activityAt: number;
  /** Between turns, what it still has going of its own; null otherwise. */
  readonly waits: UsageWaits | null;
  /** What it started that still runs, where its plugin counted it. */
  readonly started: Started.Started | null;
  /** When it set itself to look again, if it did. */
  readonly wakeAt: number | null;
  readonly models: readonly UsageModelTokens[];
}

/** The session that renewed another (a fresh start from it). */
type SessionRenewedBy = {
  readonly id: string;
  readonly startedAt: number;
  readonly startedBy: number;
  /**
   * When and why it ended; null while it hasn't. Where the one it renewed is at work, its start failed, and this is
   * what a page says of that restart (githost#981). Left out by an auth on the version before, and by sessions past.
   */
  readonly ended?:
    | { readonly at: number; readonly why: string }
    | null
    | undefined;
};

/**
 * A session with its usage (null until it reports) and the session that renewed it (null: none):
 * GET /session/:id, and each in GET /session/list.
 */
interface SessionDetail extends SessionView {
  readonly usage: SessionUsage | null;
  readonly renewedBy: SessionRenewedBy | null;
}

/** One session read by its id, with who deleted its transcript for good and when; null where nobody did. */
interface SessionById extends SessionDetail {
  readonly transcriptDeleted: {
    readonly at: number;
    readonly by: number;
  } | null;
}

/**
 * A starting session held on its person, or on its organization's computer, as a list of its sessions says
 * it (session-ops' heldOf).
 */
interface SessionListHeld {
  /** The person, or the organization whose computer it is, by account id. */
  readonly person: number;
  readonly on: "codespace" | "computer";
  readonly reason: MachineAskReason;
  /** Which codespace or computer: a person's to them alone, null to anyone else; an organization's to all. */
  readonly machine: {
    readonly name: string;
    readonly displayName: string;
  } | null;
  /** Since when, in ms. */
  readonly since: number;
  /** Its computer is offline and a person asked for it, so it waits however long that takes. Absent: it ends after 15 minutes (githost#1156). */
  readonly lasts?: true | undefined;
}

/** What holds a start, as its machine's `starting` answer says it to whoever opened the page. */
interface SessionMachineHeld extends Pick<
  SessionListHeld,
  "on" | "reason" | "machine" | "lasts"
> {
  /** It waits on them: their codespace, or their computer. */
  readonly mine: boolean;
}

/** A session asleep because its computer went offline (githost#237), as a list of its sessions says it. */
interface SessionLost {
  /** Whose it is, by account id: a person's, or an organization's. Null where nobody has said, and then it's named. */
  readonly account: number | null;
  /** Its name; null as SessionOffline's is. */
  readonly computer: string | null;
  /** When githost found it offline, in ms. */
  readonly since: number;
  /**
   * Something woke the agent, and it starts somewhere else then, in ms, if it may and the computer isn't back;
   * null: nothing has, so it only waits for the computer.
   */
  readonly movesAt: number | null;
}

/** The Claude Code window a session is asleep in, on somebody's own computer, which githost can't open (githost#981). */
interface SessionWindow {
  /** Whose computer it is, by account id. */
  readonly account: number;
  /** What that person calls it; null to anyone else. */
  readonly computer: string | null;
}

/** What a start by hand asked, while it waits for somewhere to run (githost#870). */
interface SessionWaitsOn {
  readonly goal: SessionGoal | null;
  readonly message: string | null;
}

interface SessionTasks {
  readonly count: number;
  /** Those at work the longest, a few of them, in the words the agent started each with. */
  readonly longest: readonly {
    /** The call that started it, a step of the session's conversation. */
    readonly callId: string;
    readonly words: string;
    readonly at: number;
  }[];
}

/** The computer an agent sleeps or works on, while it's offline (githost#926). */
interface SessionOffline {
  /** Whose it is, by account id: a person's, or an organization's. Null where nobody has said, and then it's named. */
  readonly account: number | null;
  /** Its name; null to anyone but the person whose own it is (session-ops.ts mayName). An organization's is told to all. */
  readonly computer: string | null;
  /** Since when, in ms. */
  readonly since: number;
}

interface SessionList {
  /**
   * It sleeps on a computer that's offline now, as that computer's queue says. Null: it doesn't, or githost couldn't
   * ask. `lost` is for one the computer's going stopped, or something has woken since.
   */
  readonly offline: SessionOffline | null;
  /** Its live session waits for a computer that's offline; null when it doesn't. */
  readonly lost: SessionLost | null;
  /** The window its live session is asleep in, whether that's closed or only quiet; null when it isn't in one. */
  readonly window: SessionWindow | null;
  readonly sessions: readonly SessionDetail[];
  /** The model and effort chosen for it, which its next session starts on; null where nobody chose. */
  readonly chosen: ModelChoice;
  /**
   * Whether its next start runs on the caller's own Claude login: Remote Control is on, and they turned it on. Said
   * to that person alone; false for anyone else, who reads nothing of whose login it is.
   */
  readonly yourLogin: boolean;
  /**
   * Whether it has been at work, here or anywhere else: a session of its is open or began a conversation, or its
   * own credential has been used. While it hasn't, a message from someone who may start it does (githost#813).
   */
  readonly begun: boolean;
  /**
   * Its next start begins a new conversation where it would have gone on with its last: somebody has taken the agent
   * over since that one began, and can't read it (githost#835).
   */
  readonly afresh: boolean;
  /** What its starting session waits on its person for; null when nothing holds it (program#474). */
  readonly held: SessionListHeld | null;
  /** The next of the timers it set itself, null with none to come (githost#861). */
  readonly timer: Timer.Next | null;
  /** The subagents at work in its session now, to those who read its conversation; null for none (githost#884). */
  readonly tasks: SessionTasks | null;
  /**
   * It starts by itself once there's somewhere for it to run (githost#870): when what it starts on was written or
   * assigned, null when nothing waits.
   */
  readonly waitsToStart: number | null;
  /**
   * What the start by hand that waits asked, so its page shows that it was kept; null when none does. Its words are
   * null for whoever couldn't read them on the session it starts.
   */
  readonly waitsOn: SessionWaitsOn | null;
  /**
   * The owners of its organization have been told that it can't start until it has a way to use Claude. False when
   * nothing waits, for a person's agent, and until the notice has reached every owner.
   */
  readonly ownersTold: boolean;
  /** What the reader wrote or assigned was to start the agent, and couldn't; absent where nothing of theirs stands so. */
  readonly unstarted?: SessionUnstarted;
  readonly next: number | null;
}

/** A start that somebody's message or assignment asked for, and that was refused. */
interface SessionUnstarted {
  /** When it was refused. */
  readonly at: number;
  /** Why, in the words they were sent; null where the reader's token doesn't read what's said to an agent. */
  readonly said: string | null;
  /** What it waits for, where the agent starts by itself once it's there: a budget with something left. */
  readonly waits?: "budget" | undefined;
}

/** GET /session/token's answer, to the session's runner. */
type SessionToken =
  | {
      readonly token: string;
      readonly expiresAt: number;
      /** The one ref it creates, for one that saves a retired agent's work from a codespace. */
      readonly ref?: string | undefined;
    }
  | { readonly refused: "no-session" | "ended" };

/**
 * GET /session/start-of, at the agent, for its owner's POST /runner/start-secrets: what decides which
 * codespace secrets its container's start gets (the wiki's Secrets-variables-and-the-instance).
 */
interface SessionStartOf {
  /** The person it answers to: the top of its chain, else its owner (ending-ops' personOf). */
  readonly personId: number;
  /** Who caps its role, nearest first, as its seals carry them (AgentsSql's tree). */
  readonly chain: readonly number[];
  /** The repository its open session's goal names, `owner/name`; null for words alone. */
  readonly repo: string | null;
  /** The repository its goal has it work in, for an organization's Claude credential (repo's works-in.ts); null: none. */
  readonly worksFor: string | null;
  readonly remoteControl: boolean;
  readonly remoteControlBy: number | null;
}

/**
 * What GET /session/start-of is asked about on a machine several agents share: the session has to be the agent's
 * live one, and there. Absent for an agent's own container, which holds no other.
 */
interface SessionStartOn {
  readonly session: string;
  /** The machine's runner, its asker's own. */
  readonly runner: string;
}

/** GET /session/ends's answer, to its owner's runner: since when the agent shouldn't be running, each null if it may. */
interface SessionEnds {
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
  readonly stoppedAt: number | null;
  /** Its budget ran out, and hasn't been added to since. */
  readonly spentAt: number | null;
  /**
   * Who turned its Remote Control on (SessionStartBody.remoteControl), as of now; null while it's off.
   * The Claude login store asks on every call and gives the login only when this is the login's own
   * person, so turning it off, or a login seeded by someone else, cuts it at once.
   */
  readonly remoteControlBy: number | null;
  /** Whether its Remote Control is on: `remoteControlBy !== null`. */
  readonly remoteControl: boolean;
  /**
   * The person it answers to: the top of its chain, else its owner. Its Remote Control login is that person's
   * user secret (REMOTE_CONTROL_CREDENTIALS_JSON), given only when `remoteControlBy` is this person too.
   */
  readonly personId: number;
}

/** POST /session/moved: the queue message, as the consumer passes it on. */
type SessionMovedBody = Inbound.SessionMovedMessage;

/**
 * What else woke a session beside `wokenFrom`: how many waiting lines others caused, and what it names of
 * the rest, newest first (at most Inbound.WAKE_ALSO).
 */
interface SessionWokenAlso {
  readonly count: number;
  readonly also: readonly Inbound.WakeFrom[];
}

/** POST /session/wake-check. */
interface SessionWakeCheckBody {
  /** Who caused what waits, oldest first; empty when no one did. */
  readonly authors: readonly number[];
  /** What of the first of them's it names, when it names one. */
  readonly from?: Inbound.WakeFrom | undefined;
  /** What else it names beside, newest first, and how many lines others caused when more than one. */
  readonly also?: readonly Inbound.WakeFrom[] | undefined;
  readonly count?: number | undefined;
  /** The newest its owner, or someone in its chain, addressed to it: what starts it again once canceled. */
  readonly asked?: Inbound.WakeAsked | undefined;
  /** What each of those who wrote to it wrote last, of what waits: whom it asked may be among them. */
  readonly wrote?: readonly Inbound.WakeWrote[] | undefined;
  /** When the newest of what waits happened; absent: judged as new. */
  readonly newest?: number | undefined;
  /** When its Inbox asks again if nothing takes what waits; absent: it won't. */
  readonly again?: number | undefined;
  readonly at: number;
}

/** The agent as a runner's job names it (RunnerQueue's JobAgent): its folder's name, git identity, whether it has a budget, and whether it runs under Remote Control. */
interface SessionJobAgent {
  readonly login: string;
  readonly name: string;
  readonly email: string;
  readonly budget: boolean;
  /** Its sessions run under Remote Control (SessionStartBody.remoteControl); absent: they don't. */
  readonly remote_control?: true | undefined;
  /** What its session runs on, in its harness's own words; absent: the runner's own setting. */
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** The model its harness's own small calls go to, where its session's limit leaves out the usual one. */
  readonly small_model?: string | undefined;
  /** The model its harness goes on with where its own is refused; absent: none, as where somebody chose its model. */
  readonly fallback_model?: string | undefined;
}

/** POST /session/wake-check's answer. */
type SessionWakeCheck =
  | {
      readonly wake: true;
      readonly runner: string;
      readonly session: string;
      /** The agent's owner, whom its runner's queue checks the job against. */
      readonly ownerId: number;
      /** The agent as its runner's job names it: its login and git identity. */
      readonly agent: SessionJobAgent;
    }
  | {
      readonly wake: false;
      /**
       * `running`: nothing takes its deliveries, so it's marked unheard; never woken twice.
       * `waiting`: asleep on its owner's Claude limit, until githost wakes it when that resets.
       * `tried`: asleep on what waits already, having never taken it (causes.ts needsNews).
       * `started`: its session was canceled, and a new one goes on with the conversation: its start
       * queues its own runner's job.
       */
      readonly why:
        | "no-session"
        | "budget"
        | "running"
        | "waiting"
        | "tried"
        | "started";
    };

/** POST /session/covered: the messages among the lines that wait (lib's Inbound.CoverMessage). */
interface SessionCoveredBody {
  readonly wrote?: readonly Inbound.WakeWrote[] | undefined;
}

/**
 * POST /session/covered's answer: whether a budget with something left covers the agent. Where none does, the
 * messages by owners of its organization that would start it again after a cancel, if any: only those are let in.
 */
interface SessionCovered {
  readonly covered: boolean;
  readonly messages?: readonly Inbound.WakeAsked[] | undefined;
}

/** POST /session/heard. */
interface SessionHeardBody {
  readonly at: number;
  /** Nothing has listened for a while, as of `at`; absent: something took its deliveries then. */
  readonly gone?: true | undefined;
  /** What took is the agent's live window: its session's own, so a session asleep there runs again. */
  readonly window?: true | undefined;
  /** It was woken for what waits as often as its Inbox tries, and nothing had listened by `at`. */
  readonly gaveUp?: true | undefined;
}

/**
 * PUT /session/listed, at the owner: an agent's compact state and the runner its live session is on,
 * from its own object's queue (session/listed), with the generation it was read at: for the owner's
 * RunnerPlacement alone. It retires with step 5/6, when placement moves onto run transitions; the
 * owner's lists read each agent's state from its home Tenant's listing, so no field goes back here.
 */
interface SessionListedBody {
  readonly agentId: number;
  readonly generation: number;
  readonly compact: SessionCompact;
  /** The runner its live session (starting, running, asleep) is on; null when none is live. */
  readonly runner: string | null;
  /** Whom that session was started for, a person or an agent (startsFor); null when none is live, or not told (62). */
  readonly startedBy: number | null;
}

/**
 * An agent's machine as its owner's list keeps it (program#394: a codespace, in GitHub's terms): the
 * container githost runs it in, which only an agent that has run in githost's own container has.
 */
interface SessionMachineListed {
  /** Its container's size, as its last start left it. */
  readonly size: AgentSize;
  /** Whose Claude login it runs on (Remote Control's setBy): then only they may open it. Null: nobody's. */
  readonly loginOf: number | null;
  /** The repository its last start in a container was for; null: a goal in words. */
  readonly repoId: number | null;
  /** Its state as last told (a transition's, never asked for): Starting from its first start. */
  readonly state: MachineState;
  /** When that state began, ms. */
  readonly since: number;
  /** The idle timeout githostd runs it with, in minutes: 0 never shuts for idleness; null: not said. */
  readonly idleMinutes: number | null;
}

/** An agent's machine as its own Account keeps it. */
interface SessionMachine {
  /** Null: it has no machine (never ran in githost's container, or its last start was on a computer). */
  readonly size: AgentSize | null;
  readonly state: MachineState | null;
  readonly since: number | null;
  readonly idleMinutes: number | null;
  readonly repoId: number | null;
}

/** GET /codespace, at the agent, for one who may open its machine: the machine as last told. */
interface SessionCodespace {
  readonly agentId: number;
  readonly ownerId: number;
  readonly displayName: string;
  readonly createdAt: number;
  readonly session: SessionCompact;
  readonly machine: SessionMachineListed;
  /** Its tunnel tokens, asked for (`?internal=1`, gh's connect) by one who may open it; else null. */
  readonly tunnel?: SessionCodespaceTunnel | null;
}

/** A codespace's tunnel tokens (tunnel-token.ts): for the relay, and for the management routes. */
interface SessionCodespaceTunnel {
  readonly connect: string;
  readonly ports: string;
  readonly expiresAt: number;
}

/** A port something listens on in an agent's machine, as githostd reads it (ports.rs), githost's own left out. */
interface SessionOpenPort {
  readonly port: number;
  /** The program's name; null for another user's there, which githostd can't look into. */
  readonly program: string | null;
  /** When that program started, in ms; null likewise. */
  readonly since: number | null;
}

/** POST /codespace/tunnel: a `ports` token's tunnel, whose it is now, and the ports where they were asked for. */
interface SessionOpenedTunnel {
  readonly agentId: number;
  readonly by: number;
  readonly ports: readonly SessionOpenPort[] | null;
}

/** A stop as the owner's list shows it (its home Tenant's listing): when, whose login, and why in their words (absent where they gave none). */
interface SessionListedStop {
  readonly at: number;
  readonly by: string;
  readonly why?: string | undefined;
  /** They said why, and the reader's token doesn't read it (session/reading.ts). */
  readonly whyWithheld?: true | undefined;
}

type UsageActivity = "working" | "idle";

/** What a session between turns still has going of its own, as its plugin said at the turn's end: `started`, a
 * build, a server or a time it set to look again. */
type UsageWaits = "started";

/** Token counts, by what they cost: read afresh, read from the cache, and written. */
interface UsageTokens {
  readonly uncached: number;
  readonly cached: number;
  readonly output: number;
}

interface UsageModelTokens extends UsageTokens {
  readonly model: string;
}

/** Tokens by what they cost, in the Messages API's terms. */
interface UsageTokenCounts {
  readonly input: number;
  readonly output: number;
  readonly cacheCreation: number;
  readonly cacheRead: number;
  /** The part of `cacheCreation` written to the one-hour cache, which costs more. */
  readonly cacheCreation1h: number;
}

/** One model's use in a turn or a call. */
interface UsageTurnTokens extends UsageTokenCounts {
  readonly model: string;
}

/** One model's use in a turn, which is many calls added up. */
interface UsageTurnUse extends UsageTurnTokens {
  /**
   * The part of it from calls whose prompt was over LONG_PROMPT tokens, cached ones included, which some
   * models charge more for. Absent where there was none, or where its plugin didn't say.
   */
  readonly long?: UsageTokenCounts | undefined;
}

/** What one call to Claude used, with what else sets its price: only the engine, which reads each answer, knows it. */
interface UsageCallTokens extends UsageTurnTokens {
  /** Answered in fast mode. */
  readonly fast: boolean;
  /** Run in the US alone. */
  readonly us: boolean;
  /** Web searches Claude made for it. */
  readonly searches: number;
}

/** One turn as the plugin reports it. */
interface UsageTurn {
  /** The plugin's id for the turn: a retry reuses it. */
  readonly turn: string;
  readonly state: UsageActivity;
  readonly at: number;
  readonly usage: readonly UsageTurnUse[];
  /** At an idle turn's end, what it still has going of its own. */
  readonly waits?: UsageWaits | undefined;
  /** What it started that still runs, where its plugin counted it. */
  readonly started?: Started.Started | undefined;
  /** When it set itself to look again, if it did. */
  readonly wakeAt?: number | undefined;
}

/** POST /session/usage. */
interface UsageBody {
  readonly session: string;
  readonly turns: readonly UsageTurn[];
}

/** POST /session/usage's answer. */
interface UsageRecorded {
  /** The budget the agent spends from, after the report. */
  readonly budget: Budget.State;
  /** Who last lowered it, and when; null when nobody has. */
  readonly lowered: Budget.Lowered | null;
  /** The session it's for has ended: a window still at work in it learns so here (githost#818). */
  readonly ended: boolean;
}

/** What an agent spent on one goal (goalKey), in micro-dollars: each turn credited when reported. */
interface UsageGoalSpend {
  /** `owner/name#12`. */
  readonly goal: string;
  readonly microUsd: number;
  readonly firstAt: number;
  readonly lastAt: number;
}

/**
 * GET /usage/goals?limit=: the agent's spend by what its sessions were set on, the top `limit`, and the
 * rest summed. A turn counts for the goal its session had when it was reported: one changed mid-turn
 * counts for the new one. What it spent with no goal is `notSaid`: nobody said what it was for.
 */
interface UsageGoals {
  /** The goals it spent most on, most first. */
  readonly goals: readonly UsageGoalSpend[];
  /** What it spent on every goal after those. */
  readonly others: number;
  /** What it spent with no goal set. */
  readonly notSaid: number;
  /** All it spent, as its turns were priced. */
  readonly total: number;
}

/** What an agent used and spent on a day (UTC, `YYYY-MM-DD`). */
interface UsageDay {
  readonly day: string;
  readonly microUsd: number;
  readonly models: readonly UsageModelTokens[];
}

/** GET /usage/days?days=: the days with any use among the last `days`, newest first. */
interface UsageDays {
  readonly days: readonly UsageDay[];
}

/** What an owner's list shows of an agent's usage, and of its live session. */
interface UsageListed {
  readonly tokens: UsageTokens;
  readonly activity: UsageActivity | null;
  readonly activitySince: number | null;
}

/** PUT /transcripts/:session: where a part would start. */
interface TranscriptCheckBody {
  readonly start: number;
  readonly length: number;
}

/**
 * Why a part isn't taken. `not-chosen`: the agent's own session on a person's machine, whose person
 * hasn't said its transcripts go to githost (requirements §7); it stays on the machine. `changed`: it
 * names another yes than the one that stands, or none (githost/githost#657).
 */
type TranscriptRefusal =
  | "closed"
  | "too-big"
  | "no-session"
  | "not-chosen"
  | "changed"
  /** A person deleted it for good: nothing more of it is taken. */
  | "deleted";

/**
 * PUT's answer: go ahead, or the bytes already held. Going ahead with the agent's own session on a
 * person's machine, `earlier` says whether what was said there before the person's yes may go too
 * (githost/githost#479), and `yes` which yes it is, for the parts to name; a runner's sends all of it,
 * and has neither.
 */
type TranscriptCheck =
  | {
      readonly ok: true;
      readonly earlier?: boolean | undefined;
      /** The pictures its agent looks at there may go too (githost/githost#764). */
      readonly pictures?: boolean | undefined;
      /** What its subagents do there may go too (githost/githost#612). */
      readonly subagents?: boolean | undefined;
      readonly yes?: string | undefined;
    }
  | { readonly have: number }
  | { readonly refused: TranscriptRefusal };

/** POST /transcripts/:session?start=&final= takes the part's bytes as the body; its answer. */
type TranscriptAppended =
  | { readonly bytes: number; readonly final: boolean }
  | { readonly have: number }
  | { readonly refused: TranscriptRefusal };

/** A file an agent changed and hasn't pushed: its name and how many lines, never what they say. */
interface ChangedFile {
  /** From its clone. */
  readonly path: string;
  /** Its old name, where it was only renamed; null otherwise. */
  readonly was: string | null;
  /** Null, like `deleted`, where lines aren't counted: a binary file, or a very large one. */
  readonly added: number | null;
  readonly deleted: number | null;
  readonly gone: boolean;
  readonly new: boolean;
}

/** A clone in an agent's folder, with what isn't pushed from it. */
interface ChangedClone {
  /** From the agent's folder. */
  readonly path: string;
  /** Null where it's on no branch. */
  readonly branch: string | null;
  /** How many commits aren't pushed. */
  readonly commits: number;
  /** How many files aren't, `files` cut or not. */
  readonly total: number;
  /** There was too much to compare, so some of them may be as they were: `total` is then the most it can be. */
  readonly unsure: boolean;
  readonly files: readonly ChangedFile[];
}

/** GET /transcripts/:session/changes: what its runner last saw, and when; `at` null where it never looked. */
interface SessionChanges {
  readonly at: number | null;
  readonly clones: readonly ChangedClone[];
}

/** PUT /transcripts/:session/changes' answer. */
type ChangesTaken =
  | { readonly at: number }
  | { readonly refused: TranscriptRefusal };

/**
 * PUT /transcripts/:session/pictures/:sha256's answer. `not-a-picture`: its first bytes are none of the
 * kinds githost shows. A refusal is for good, and the conversation goes without it.
 */
type PictureTaken =
  | { readonly kept: true }
  | { readonly refused: TranscriptRefusal | "not-a-picture" };

/** How a subagent ended: with its answer, or because its session ended first. */
type SubagentState = "finished" | "cut-off";

/** PUT /transcripts/:session/subagents/:call's answer. `full`: its session has as many as githost keeps. */
type SubagentTaken =
  | { readonly kept: true }
  | { readonly refused: TranscriptRefusal | "full" };

/** The header that says, of what a subagent did, how it ended. */
const SUBAGENT_STATE = "x-githost-subagent-state";
/** Its 404's type where it may still come: the subagent hasn't finished. */
const SUBAGENT_NOT_YET = "subagent-not-yet";
/**
 * Its 404's type where it stays on a person's computer, as their yes doesn't cover subagents: told apart for
 * the person whose yes it is, who can change it.
 */
const SUBAGENT_NOT_CHOSEN = "subagent-not-chosen";
const SUBAGENT_YOURS = "subagent-yours-to-choose";
/** The type of the 404 for one that isn't kept, told only to who may read the conversation. */
const SUBAGENT_NOT_KEPT = "no-subagent";

/** GET /transcripts/:session?from=: a page of the transcript, as JSON lines. */
interface TranscriptPage {
  readonly from: number;
  readonly text: string;
  /** The `from` for the next page; null: the end so far. */
  readonly next: number | null;
  /** The `before` for the page that ends where this one starts; null: nothing earlier is kept. */
  readonly before: number | null;
  readonly final: boolean;
  /**
   * The rest isn't here because githost's plugin, on the person's computer it ran on, is too old for
   * githost to take what it sends (githost/githost#752).
   */
  readonly pluginOld: boolean;
}

/** Most messages one GET /answers asks about, a page's newest: each may take two reads from R2, and a route has 17 calls. */
const MAX_ANSWERS = 8;

/** A message its agent was given: the session that took it in, and the delivery it came in (a message's `heard`). */
interface AnswerAsk {
  readonly session: string;
  readonly delivery: string;
}

/** What the agent said, in its own words. */
interface AnswerWords {
  /** Its beginning: at most 1,200 characters. */
  readonly text: string;
  /** There's more of it in the session. */
  readonly cut: boolean;
  /** When it said it, by the clock where it runs; null where its line doesn't say. */
  readonly at: number | null;
  /** The byte its line starts at in the transcript: GET /transcripts/:session's `from`. */
  readonly from: number;
}

/** The pictures the agent's tools gave it between a message and its last words after it, that are still kept. */
interface AnswerPictures {
  /** The last few, oldest first: GET /transcripts/:session/pictures/:id, and its size where that's known. */
  readonly newest: readonly {
    readonly id: string;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
  }[];
  /** How many came before them; 0 too where one of these is gone, since the ones before went first. */
  readonly more: number;
}

/**
 * What the agent answered to a message from a person (GET /answers, githost/githost#874). With neither `first` nor
 * `last`, it has read it and said nothing: yet, or at all once `over`.
 */
interface AnswerView extends AnswerAsk {
  /** What it said first after reading it, before it used a tool. */
  readonly first?: AnswerWords | undefined;
  /** The last it said in the turn that read it, as far as it has arrived, once the agent rests and where that isn't `first`. */
  readonly last?: AnswerWords | undefined;
  /** What it looked at in that turn, once it rests and has said something (githost/githost#1145). Left out: none that githost knows of. */
  readonly pictures?: AnswerPictures | undefined;
  /** The turn that read it, or its session, has ended, and what it said has had time to arrive: no more comes. */
  readonly over: boolean;
  /**
   * After what's here, the conversation stayed on the computer it runs on (githost/githost#987): anything more it said
   * in that turn is there. What stayed may begin with the next message, so there may be no more.
   */
  readonly keptBack?: true | undefined;
  /**
   * githost has no line of the message, and between these times the conversation stayed on its computer, still
   * where `to` is null: one read then has its answer there. For one read at any other time, this says nothing.
   */
  readonly keptBackIn?:
    | { readonly from: number; readonly to: number | null }
    | undefined;
}

/**
 * One for each asked about that there's something to say of, in the order asked. One left out was read before
 * githost kept this, or is in a conversation that isn't kept, or that this reader may not read: which, isn't said.
 */
interface Answers {
  readonly answers: readonly AnswerView[];
  /** The last thing it said in the session asked for, where there is one this reader may read. */
  readonly last?: LastWords | undefined;
}

/** What the agent said last in a session, to whomever: where it stopped, it may say why. */
interface LastWords extends AnswerWords {
  readonly session: string;
  /** How they end, where they're `cut`: what's between the two is in the session. */
  readonly end?: string | undefined;
  /** When githost asked for its status or about its goal, after these words: a status since is part of the same ending. */
  readonly remindedAt?: number | undefined;
}

/**
 * Where a session's whole transcript stands (GET /transcripts/:session/whole, program#390): ready to
 * read (its bytes from `from` to `to`, of a transcript that ends at `now`; `objectKey` null when it has none), or being assembled, `done`
 * of `of` bytes so far, or failed.
 */
type TranscriptWholeState =
  | {
      readonly ready: true;
      readonly objectKey: string | null;
      readonly from: number;
      readonly to: number;
      readonly now: number;
      readonly final: boolean;
    }
  | {
      readonly ready: false;
      readonly done: number;
      readonly of: number;
      readonly failed: string | null;
    };

/** A session's address: its agent and its id. */
interface SessionRef {
  readonly accountId: number;
  readonly id: string;
}

/** What a start records: the session, starting, and who started it with what. */
interface SessionDef extends SessionRef {
  readonly runner: string;
  readonly runnerOwnerId: number;
  readonly startedBy: number;
  readonly goal: SessionGoal | null;
  readonly message: string | null;
  /** Who said `message`, where that isn't its starter: a start with nothing to say keeps an earlier one's words. */
  readonly saidBy?: number | undefined;
  readonly renews: string | null;
  readonly resumes: string | null;
  /** A mod's start; left out, by hand. */
  readonly cause?: SessionCause | null | undefined;
  readonly place: Place;
  /** githost's own door counts its calls to Claude. */
  readonly metered: boolean;
  /** On githost because the computer its agent runs on was offline or full. */
  readonly overflowed?: SessionOverflow | undefined;
  /** What was chosen for it; what wasn't is filled in as its start is prepared (fillRunsOn). */
  readonly chosen?: ModelChoice | undefined;
  /** What its starter may start agents on, which every call it makes at githost's door is held to. */
  readonly limit?: SessionModelLimit | undefined;
  /** What a start by hand was asked (session-ops.ts startKey), so the same one asked again answers it. */
  readonly startKey?: string | undefined;
}

/** The SQL row (migrations/session), its guide's columns joined, `g`-prefixed. */
type SessionRow = {
  readonly accountId: number;
  readonly id: string;
  readonly runner: string;
  readonly runnerOwnerId: number;
  readonly harness: string;
  readonly state: string;
  readonly since: number;
  readonly startedAt: number;
  readonly startedBy: number;
  readonly goal: string | null;
  readonly message: string | null;
  readonly renews: string | null;
  readonly resumes: string | null;
  readonly resumed: number | null;
  readonly freshWhy: string | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly endedAt: number | null;
  readonly endedWhy: string | null;
  readonly unheardAt: number | null;
  readonly goalSetAt: number;
  readonly goalSetBy: number;
  readonly goalVersion: number;
  readonly endedBy: number | null;
  readonly wokenBy: number | null;
  readonly wokenAt: number | null;
  readonly wokenFrom: string | null;
  readonly wokenAlso: string | null;
  readonly stopsBy: number | null;
  readonly overflowed: string | null;
  readonly kept: string | null;
  readonly lastMoveSeq: number;
  readonly stopCause: string | null;
  readonly wakeRefused: string | null;
  readonly cause: string | null;
  readonly waitsUntil: number | null;
  readonly wakeAgainAt: number | null;
  readonly remoteControlUrl: string | null;
  readonly remoteControlLink: string | null;
  readonly asking: string | null;
  readonly setup: string | null;
  readonly failedTurn: string | null;
  readonly questionSince: number | null;
  readonly offlineAt: number | null;
  readonly activity: string | null;
  readonly activitySince: number | null;
  readonly activityAt: number | null;
  readonly activityWaits: string | null;
  readonly activityWakeAt: number | null;
  readonly activityStarted: string | null;
  readonly metered: number;
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelFrom: string | null;
  readonly effortFrom: string | null;
  readonly ranModel: string | null;
  readonly ranEffort: string | null;
  readonly place: string | null;
  readonly retiredWork: string | null;
  readonly deletedWith: string | null;
  readonly leftAt: number | null;
  /**
   * While githost tries it before its Claude limit resets (ms, githost#1049): the reset it waited for. 0 once Claude
   * answered, until whoever made it hears that it's back. Null: no such try.
   */
  readonly earlyTry: number | null;
  /** The Claude limit's reset it slept on when it last woke before that had come, ms; null for any other wake. */
  readonly wokeFrom: number | null;
  /** When its home was last told that Claude answered it (account/answered); null: never. */
  readonly answerToldAt: number | null;
  readonly gRole: string | null;
  readonly gProgram: string | null;
  readonly gCommit: string | null;
  readonly gFiles: string | null;
  readonly gCut: number | null;
  readonly gText: string | null;
  readonly gSetAt: number | null;
  readonly gSetBy: number | null;
};

/** A session as kept: its view, and the last move seq applied to it. */
interface SessionVal extends SessionView {
  /** Whole, as it's kept: a reader's may leave some of it out. */
  readonly guide: SessionGuide | null;
  /** Always known here: null for no such thing. */
  readonly failedTurn: SessionFailedTurn | null;
  readonly accountId: number;
  /** Its Remote Control link as kept, whoever reads: the view's is only for the login's person. */
  readonly link: string | null;
  /** The question open in it, its kind too, whoever reads: the view's has that only for who may answer. */
  readonly asking: SessionAsking | null;
  readonly lastMoveSeq: number;
  /** Stopping: when it ends if its runner has not stopped it; null, an hour after it began. */
  readonly stopsBy: number | null;
  /** Since when its agent has gone on somewhere else than this, its last on a machine githost runs; null otherwise. */
  readonly leftAt: number | null;
  /**
   * While githost tries it before its Claude limit resets (ms, githost#1049): the reset it waited for. 0 once Claude
   * answered, until whoever made it hears that it's back. Null: no such try.
   */
  readonly earlyTry: number | null;
  /** The Claude limit's reset it slept on when it last woke before that had come, ms; null for any other wake. */
  readonly wokeFrom: number | null;
  /** When its home was last told that Claude answered it (account/answered); null: never. */
  readonly answerToldAt: number | null;
  /** When the computer it sleeps on for being offline left, where `wakeRefused` says that's why; null: not said. */
  readonly offlineAt: number | null;
  /** What it's doing, as last heard; null: nothing heard yet. */
  readonly doing: SessionDoing | null;
  /** githost's own door counts its calls to Claude. */
  readonly metered: boolean;
}

/** What a session is doing, since when, and as of when by its own clock. */
interface SessionDoing {
  readonly activity: UsageActivity;
  readonly activitySince: number;
  readonly activityAt: number;
  /** Between turns, what it still has going of its own; null otherwise. */
  readonly waits: UsageWaits | null;
  /** What it started that still runs, where its plugin counted it. */
  readonly started: Started.Started | null;
  /** When it set itself to look again, if it did. */
  readonly wakeAt: number | null;
}

const STATES: readonly SessionState[] = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
];

const isSessionState = (value: unknown): value is SessionState =>
  STATES.some((s) => s === value);

/** Most repositories a start names. */
const MAX_REPOS = 10;
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;

/**
 * A start's `repos`: undefined when left out, or the message why it isn't a list to clone. The runner
 * clones each into a folder of the repository's own name and skips one that's there, so two of one
 * name would leave the second out without a word: they're refused here.
 */
function parseRepos(v: unknown): readonly string[] | string | undefined {
  if (v === undefined || v === null) return undefined;
  if (
    !Array.isArray(v) ||
    v.length > MAX_REPOS ||
    !v.every(
      (r): r is string =>
        typeof r === "string" && REPO.test(r) && !r.includes(".."),
    )
  )
    return `repos is a list of at most ${String(MAX_REPOS)} repositories, each "owner/name"`;
  const folders = new Map<string, string>();
  for (const repo of v) {
    const folder = repo.slice(repo.indexOf("/") + 1).toLowerCase();
    const other = folders.get(folder);
    if (other !== undefined && other.toLowerCase() !== repo.toLowerCase())
      return `repos: ${other} and ${repo} would be cloned into one folder, so name one of them`;
    folders.set(folder, other ?? repo);
  }
  return [...folders.values()];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const OWNER_NAME = /^[^/\s]+\/[^/\s]+$/;

/** A goal as a body or a row gives it, or undefined when it isn't one. */
function readGoal(value: unknown): SessionGoal | undefined {
  // A goal that says a path is a mistake, not a goal in words.
  if (!isRecord(value) || value.path !== undefined) return undefined;
  const { repo, number, text } = value;
  if (
    text !== undefined &&
    (typeof text !== "string" ||
      text.trim() === "" ||
      text.length > MAX_GOAL_TEXT)
  )
    return undefined;
  const words = text === undefined ? {} : { text };
  if (repo === undefined && number === undefined)
    return text === undefined ? undefined : { text };
  if (typeof repo !== "string" || !OWNER_NAME.test(repo)) return undefined;
  if (typeof number === "number" && Number.isSafeInteger(number) && number >= 1)
    return { repo, number, ...words };
  return undefined;
}

/** The repository a goal names; undefined for words alone. */
const goalRepo = (goal: SessionGoal): string | undefined =>
  "repo" in goal ? goal.repo : undefined;

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

/** One kept repository's work, as lib's Inbound says it. */
function readKept(value: unknown): Inbound.KeptWork | undefined {
  if (!isRecord(value)) return undefined;
  const { repo, repository, ref, sha, result, notes } = value;
  if (
    typeof repo !== "string" ||
    !(repository === undefined || isNullableString(repository)) ||
    !isNullableString(ref) ||
    !isNullableString(sha) ||
    !(
      result === null ||
      result === "nothing" ||
      result === "skipped" ||
      result === "failed"
    ) ||
    !Array.isArray(notes)
  )
    return undefined;
  const lines = notes.filter((n): n is string => typeof n === "string");
  if (lines.length !== notes.length) return undefined;
  const leftOut = Inbound.leftOutCountOf(value["leftOut"]);
  return {
    repo,
    repository: repository ?? null,
    ref,
    sha,
    result,
    notes: lines,
    ...(leftOut === undefined ? {} : { leftOut }),
    ...(value["again"] === true ? { again: true } : {}),
  };
}

function decodeKept(text: string): Inbound.KeptWork[] {
  const value: unknown = JSON.parse(text);
  const list: readonly unknown[] = Array.isArray(value) ? value : [];
  const kept = list.flatMap((k) => {
    const read = readKept(k);
    return read === undefined ? [] : [read];
  });
  if (!Array.isArray(value) || kept.length !== list.length)
    throw new Error("session row: malformed kept");
  return kept;
}

function decodeFiles(text: string): string[] {
  const value: unknown = JSON.parse(text);
  const list: readonly unknown[] = Array.isArray(value) ? value : [];
  const files = list.filter((f): f is string => typeof f === "string");
  if (!Array.isArray(value) || files.length !== list.length)
    throw new Error("session row: malformed guide files");
  return files;
}

function guideOfRow(row: SessionRow): SessionGuide | null {
  if (
    row.gRole === null ||
    row.gProgram === null ||
    row.gCommit === null ||
    row.gFiles === null ||
    row.gCut === null ||
    row.gText === null ||
    row.gSetAt === null ||
    row.gSetBy === null
  )
    return null;
  return {
    role: row.gRole,
    program: row.gProgram,
    commit: row.gCommit,
    text: row.gText,
    cut: row.gCut !== 0,
    files: decodeFiles(row.gFiles),
    setAt: row.gSetAt,
    setBy: row.gSetBy,
  };
}

/** A row as a session; one that doesn't decode throws rather than pass for one. */
/**
 * The question open in it: its plugin's (githost#841), else its runner's word (githost#760). Two sources and one
 * answer, so neither ends the other's. The plugin's goes first, as it's told sooner and keeps its own time.
 */
function askingOfRow(row: SessionRow): SessionAsking | null {
  return row.questionSince === null
    ? sessionAskingOfRow(row.asking)
    : { for: "permission prompt", since: row.questionSince };
}

function fromSessionRow(row: SessionRow): SessionVal {
  if (!isSessionState(row.state)) throw new Error("session row: bad state");
  const goal = row.goal === null ? null : readGoal(JSON.parse(row.goal));
  if (goal === undefined) throw new Error("session row: malformed goal");
  return {
    accountId: row.accountId,
    id: row.id,
    runner: row.runner,
    runnerOwnerId: row.runnerOwnerId,
    harness: row.harness,
    state: row.state,
    since: row.since,
    startedAt: row.startedAt,
    startedBy: row.startedBy,
    goal,
    message: row.message,
    renews: row.renews,
    resumes: row.resumes,
    resumed: row.resumed === null ? null : row.resumed !== 0,
    freshWhy: row.freshWhy,
    nativeId: row.nativeId,
    workdir: row.workdir,
    endedAt: row.endedAt,
    endedWhy: row.endedWhy,
    stopCause: isCause(row.stopCause) ? row.stopCause : null,
    unheardAt: row.unheardAt,
    wakeRefused: row.wakeRefused,
    waitsUntil: row.waitsUntil,
    wakeAgainAt: row.wakeAgainAt,
    remoteControl: row.remoteControlUrl !== null,
    remoteControlUrl: null,
    remoteControlLink:
      row.state !== "running" || row.remoteControlLink === null
        ? null
        : (remoteControlLinkOf(JSON.parse(row.remoteControlLink)) ?? null),
    link: row.remoteControlUrl,
    asking: row.state === "ended" ? null : askingOfRow(row),
    setup: row.state === "ended" ? null : sessionSetupOfRow(row.setup),
    failedTurn:
      row.state === "running" ? sessionFailedTurnOfRow(row.failedTurn) : null,
    model: row.model,
    effort: row.effort,
    // The table's CHECK keeps these to RunsOnFrom.
    modelFrom: row.modelFrom as RunsOnFrom | null,
    effortFrom: row.effortFrom as RunsOnFrom | null,
    ran:
      row.ranModel === null
        ? null
        : { model: row.ranModel, effort: row.ranEffort },
    goalSetAt: row.goalSetAt,
    goalSetBy: row.goalSetBy,
    goalVersion: row.goalVersion,
    endedBy: row.endedBy,
    wokenBy: row.wokenBy,
    wokenAt: row.wokenAt,
    wokenFrom: wokenFromOf(row.wokenFrom),
    wokenAlso: wokenAlsoOf(row.wokenAlso),
    overflowed: overflowOf(row.overflowed),
    kept: row.kept === null ? null : decodeKept(row.kept),
    guide: guideOfRow(row),
    lastMoveSeq: row.lastMoveSeq,
    stopsBy: row.stopsBy,
    leftAt: row.leftAt,
    earlyTry: row.earlyTry,
    wokeFrom: row.wokeFrom,
    answerToldAt: row.answerToldAt,
    offlineAt: row.offlineAt,
    doing:
      (row.activity === "working" || row.activity === "idle") &&
      row.activitySince !== null &&
      row.activityAt !== null
        ? {
            activity: row.activity,
            activitySince: row.activitySince,
            activityAt: row.activityAt,
            waits:
              row.activity === "idle" && row.activityWaits === "started"
                ? "started"
                : null,
            started:
              row.activity === "idle" && row.activityStarted !== null
                ? (Started.parse(JSON.parse(row.activityStarted)) ?? null)
                : null,
            wakeAt: row.activity === "idle" ? row.activityWakeAt : null,
          }
        : null,
    metered: row.metered === 1,
    place: isPlace(row.place) ? row.place : null,
    retiredWork: Inbound.retiredWorkOf(row.retiredWork) ?? null,
    deletedWith:
      row.deletedWith === null
        ? null
        : (deletedWithOf(JSON.parse(row.deletedWith)) ?? null),
    cause: row.cause === null ? null : (JSON.parse(row.cause) as SessionCause),
  };
}

function overflowOf(text: string | null): SessionOverflow | null {
  if (text === "offline" || text === "full" || text === "removed") return text;
  const cannot = cannotStartOf(text);
  return cannot === "signing-in" ? null : cannot;
}

/** What a row says woke it; null for none, or for one that doesn't read. */
function wokenFromOf(text: string | null): Inbound.WakeFrom | null {
  const v: unknown = text === null ? null : JSON.parse(text);
  return Inbound.isWakeFrom(v) ? v : null;
}

/** What else a row says woke it; null for nothing, or for what doesn't read. */
function wokenAlsoOf(text: string | null): SessionWokenAlso | null {
  const v: unknown = text === null ? null : JSON.parse(text);
  return isRecord(v) &&
    typeof v["count"] === "number" &&
    Number.isSafeInteger(v["count"]) &&
    Inbound.isWakeAlso(v["also"])
    ? { count: v["count"], also: v["also"] }
    : null;
}

/** The wire view of a kept session: never its row's bookkeeping. */
function viewOfSession(session: SessionVal): SessionView {
  return {
    id: session.id,
    runner: session.runner,
    runnerOwnerId: session.runnerOwnerId,
    harness: session.harness,
    state: session.state,
    since: session.since,
    startedAt: session.startedAt,
    startedBy: session.startedBy,
    goal: session.goal,
    message: session.message,
    renews: session.renews,
    resumes: session.resumes,
    resumed: session.resumed,
    freshWhy: session.freshWhy,
    nativeId: session.nativeId,
    workdir: session.workdir,
    endedAt: session.endedAt,
    endedWhy: session.endedWhy,
    stopCause: session.stopCause,
    // Kept while it stops, for a renewal that doesn't start: until then it's stopping, and nothing else.
    unheardAt: session.state === "running" ? session.unheardAt : null,
    wakeRefused: session.wakeRefused,
    waitsUntil: session.waitsUntil,
    wakeAgainAt: session.wakeAgainAt,
    remoteControl: session.remoteControl,
    remoteControlUrl: session.remoteControlUrl,
    remoteControlLink: session.remoteControlLink,
    asking:
      session.asking === null
        ? null
        : { for: null, since: session.asking.since },
    setup: session.setup,
    failedTurn: session.failedTurn,
    model: session.model,
    effort: session.effort,
    modelFrom: session.modelFrom,
    effortFrom: session.effortFrom,
    ran: session.ran,
    goalSetAt: session.goalSetAt,
    goalSetBy: session.goalSetBy,
    goalVersion: session.goalVersion,
    endedBy: session.endedBy,
    wokenBy: session.wokenBy,
    wokenAt: session.wokenAt,
    wokenFrom: session.wokenFrom,
    wokenAlso: session.wokenAlso,
    overflowed: session.overflowed,
    kept: session.kept,
    guide: session.guide,
    cause: session.cause,
    place: session.place,
    retiredWork: session.place === "codespace" ? session.retiredWork : null,
    deletedWith: session.deletedWith,
  };
}

/** Is the session live: starting, running or asleep (the one an agent may have)? */
const isLive = (state: SessionState): boolean =>
  state === "starting" || state === "running" || state === "asleep";

/** The compact states a list shows. */
const COMPACT_STATES: readonly SessionCompact["state"][] = [
  ...STATES,
  "unheard",
  "none",
];

const isCompactState = (value: unknown): value is SessionCompact["state"] =>
  COMPACT_STATES.some((s) => s === value);

/**
 * Why a start or a wake is held on its person: githost-runner, a sign-in, their computer offline or where no
 * agent can start now (githost#639), that they stopped their codespace and haven't let it go on, or a limit on
 * their cloud machines that keeps it asleep (githost#163), or that it's shut to them (githost#851). Or it's
 * full, or still being set up, which nobody is asked to do anything about.
 */
type MachineAskReason =
  | "runner"
  | "sign-in"
  | "limit"
  | "setup"
  | "offline"
  | "stopped"
  | "full"
  | CodespaceShut
  | CannotStart;

const MACHINE_ASK_REASONS: readonly MachineAskReason[] = [
  "runner",
  "sign-in",
  "limit",
  "setup",
  "offline",
  "stopped",
  "full",
  "access-ended",
  "locked",
  ...CANNOT_START,
];

/** The longest machine name or display name an ask keeps, as the listing takes it. */
const MAX_MACHINE_NAME = 200;

/**
 * A start held on its person, as its codespace's or computer's queue says (githost/program#474): it waits
 * on them, on their machine, for `reason`. It stands for the agent's ask while its live session is starting
 * or asleep, since a session that can't run can't ask anything itself.
 */
interface SessionMachineAsk {
  /** The person, or the organization whose computer it is, by account id. */
  readonly account: number;
  readonly on: "codespace" | "computer";
  readonly reason: MachineAskReason;
  /** `name`: the codespace's address (/codespaces/<name>) or the computer's name; `displayName`: what it shows. */
  readonly runner: { readonly name: string; readonly displayName: string };
  /** Since when it has been held on them. */
  readonly at: number;
  /** Offline, and a person asked for the start, so it waits however long that takes. Absent: it ends after 15 minutes (githost#1156). */
  readonly lasts?: true | undefined;
}

const isMachineName = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= MAX_MACHINE_NAME;

/** A machine ask as JSON says it, or null for anything else. */
function machineAskOf(v: unknown): SessionMachineAsk | null {
  if (typeof v !== "object" || v === null) return null;
  const account: unknown = Reflect.get(v, "account");
  const on: unknown = Reflect.get(v, "on");
  const reason = MACHINE_ASK_REASONS.find(
    (r) => r === Reflect.get(v, "reason"),
  );
  const at: unknown = Reflect.get(v, "at");
  const runner: unknown = Reflect.get(v, "runner");
  if (
    typeof account !== "number" ||
    !Number.isSafeInteger(account) ||
    (on !== "codespace" && on !== "computer") ||
    reason === undefined ||
    typeof at !== "number" ||
    !Number.isSafeInteger(at) ||
    typeof runner !== "object" ||
    runner === null
  )
    return null;
  const name: unknown = Reflect.get(runner, "name");
  const displayName: unknown = Reflect.get(runner, "displayName");
  if (!isMachineName(name) || !isMachineName(displayName)) return null;
  // Offline, and what stops agents from starting there, are a computer's; the rest are a codespace's. Either is full.
  if (
    reason !== "full" &&
    (on === "computer") !==
      (reason === "offline" || cannotStartOf(reason) !== null)
  )
    return null;
  return {
    account,
    on,
    reason,
    runner: { name, displayName },
    at,
    ...(reason === "offline" && Reflect.get(v, "lasts") === true
      ? { lasts: true as const }
      : {}),
  };
}

/** `PUT /session/machine-ask`'s body: the ask, or null when nothing holds a start on a person now. */
interface SessionMachineAskBody {
  readonly ask: SessionMachineAsk | null;
}

/**
 * The agent's SessionState row (one per agent): its marks. Its compact state isn't kept here: it's
 * read from its sessions (session-ops.ts compactNow), so a move writes the session's row alone.
 */
type SessionStateRow = {
  readonly accountId: number;
  readonly heardAt: number;
  readonly listedGeneration: number;
  readonly listedDirty: number;
  /** What its home was last told stopped it, as JSON. */
  readonly stopped: string | null;
  /** Since when a spent budget keeps it from waking for what waits for it. */
  readonly heldAt: number | null;
  /** Since when its home was told its running session is between turns (session/resting). */
  readonly restingSince: number | null;
  /** The run its home was last told (session-ops.ts recompact): its compact state, null before any. */
  readonly toldState: string | null;
  readonly toldSince: number | null;
  readonly toldSession: string | null;
  readonly toldCause: string | null;
  readonly toldLast: string | null;
  /** The computer the live session it was told runs on (session-ops.ts runnerOf). */
  readonly toldComputer: string | null;
  /** Whom that session was started for, as the computer's owner was last told (githost#1037); null: never. */
  readonly toldStarter: number | null;
  /** Why a message would wait, as its Inbox was last told (githost#200): a cause, or null. */
  readonly toldWaits: string | null;
  /** The down Remote Control link its person was told of (JSON), until they hear it's over. */
  readonly linkTold: string | null;
  /** The start or wake held on its person (SessionMachineAsk, JSON); null for none. */
  readonly machineAsk: string | null;
  /** What somebody was told they have to put right about it (SessionOwed[], JSON); null for none. */
  readonly owed: string | null;
};

/** A line several agents share, or one said again in place. */
interface SessionFold {
  readonly incident: string;
  /** Absent, it's one agent's own line: said again in place, and marked done when it's over. */
  readonly many?: string;
  /** The same without how many, for a phone, where the number can't go on counting. */
  readonly uncounted?: string;
}

/** A line about the agent that didn't arrive, as it was said at `at` (TellingOps.tellAbout). */
interface SessionAbout {
  readonly to: number;
  readonly title: string;
  readonly url: string;
  readonly kind: string;
  readonly at: number;
  /** What tells its event from another of its kind, where that isn't `at`. */
  readonly key?: number | string | undefined;
  readonly fold?: SessionFold | undefined;
  /** What the line said is over: it's marked done, and none is made where there was none. */
  readonly settled?: boolean | undefined;
  /** Failures before this try. */
  readonly attempt: number;
}

/** What went wrong that somebody has to put right, as the line's event says it (owed-ops.ts). */
type SessionOwedKind =
  | "ended"
  /** Its stop was asked for, and nothing confirmed it: it may still be running, retired or not. */
  | "unconfirmed"
  | "wake-refused"
  | "lost"
  | "disk"
  | "removed-moved"
  /** A message or an assignment was to start it, and couldn't. */
  | "not-started"
  /** It runs, and nothing takes its messages: marked `unheardAt` at the owed's `at`. */
  | "unheard";

/** What one account is told it has to put right about the agent, until that's over (owed-ops.ts). */
interface SessionOwed {
  readonly to: number;
  /**
   * Told as whom: who made the agent, or the person it answers to, and whoever is that next takes it over;
   * `above`: whoever could hear it then, and it stays theirs.
   */
  readonly as: "maker" | "person" | "above";
  readonly kind: SessionOwedKind;
  readonly title: string;
  readonly url: string;
  /** Since when, and its event's key. */
  readonly at: number;
  /** The session it's about; "" for a start that made none. */
  readonly session: string;
  /** The line it shares with other agents of the same cause; absent, it's the agent's own. */
  readonly fold?: SessionFold | undefined;
  /** A disk's: there's room again, so it's over. */
  readonly room?: true | undefined;
  /** A start's: what it waits for, as SessionUnstarted says it. */
  readonly waits?: "budget" | undefined;
  /** It has been said. */
  readonly sent: boolean;
  /** `to` may have a line of the agent's own, to be settled once it's over. */
  readonly line: boolean;
  /** The incident of a line shared with other agents that may count this one still; null for none. */
  readonly shared: string | null;
}

/** SessionState's `owed` column. */
const owedOfRow = (kept: string | null): readonly SessionOwed[] =>
  kept === null ? [] : (JSON.parse(kept) as readonly SessionOwed[]);

/**
 * When a stopping session ends if its runner hasn't stopped it, and its token with it: LAST_HOUR_MS
 * after it began stopping, or its own time, for one left on a computer that's gone (leaveLost).
 */
function endsBy(session: SessionVal): number {
  return session.stopsBy ?? session.since + LAST_HOUR_MS;
}

/** Is it stopping, and past the time its runner had for that? Its tokens are done. */
function isOverdue(session: SessionVal, now: number): boolean {
  return session.state === "stopping" && now >= endsBy(session);
}

/**
 * Is what `session` left when it ended still to be saved (SessionOps.askFolder)? Its token may stand again for that. On
 * githost's own machine, for LAST_HOUR_MS from when it was asked for: its agent's retire, or its start somewhere else.
 * In a codespace, for as long as its agent is live, since that may next start in days; its machine is given a token
 * only as it asks. A retired agent's work there is saved by its person's own (SessionOps.saveToken).
 */
function savesAfterEnd(
  agent: Account.Val,
  session: SessionVal,
  now: number,
): boolean {
  if (agent.revokedAt !== null || session.retiredWork !== "later") return false;
  if (session.place === "codespace")
    return agent.retiredAt === null && session.leftAt !== null;
  // One still stopping as its agent went on is asked for once it has ended.
  const asked =
    agent.retiredAt ??
    (session.leftAt === null
      ? null
      : Math.max(session.leftAt, session.endedAt ?? 0));
  return (
    session.place === "githost" && asked !== null && now - asked < LAST_HOUR_MS
  );
}

/**
 * May a token stand for `session` of `agent` at `now`? While the session isn't ended: stopping still
 * may, so its runner pushes the work home with it, but only until endsBy, so a runner that never
 * finishes a stop can't mint forever. A revoked agent's may not, and a retired agent's stopping session may for LAST_HOUR_MS after the retire,
 * and so may one that ended with its work unsaved (savesAfterEnd).
 */
function mayHoldToken(
  agent: Account.Val,
  session: SessionVal | undefined,
  now: number,
): boolean {
  if (agent.type !== "Bot" || session === undefined) return false;
  if (session.state === "ended") return savesAfterEnd(agent, session, now);
  if (isOverdue(session, now)) return false;
  if (agent.retiredAt !== null)
    return session.state === "stopping" && now - agent.retiredAt < LAST_HOUR_MS;
  return agent.revokedAt === null;
}

/**
 * Since when `session` is ending, or null while it isn't: a stopping session (stopped, or left on a
 * computer it was moved off) still holds its token until endsBy, but that token may only save its work
 * (credential-ops signPrincipal: a seal `stopped`, `ending`), as the agent goes on in its next session.
 * So does one that has ended, whose token stands again only to save (savesAfterEnd).
 */
function endingSince(session: SessionVal | undefined): number | null {
  return session?.state === "stopping" || session?.state === "ended"
    ? session.since
    : null;
}

/**
 * May `session` of `agent` sign a browser in, or a browser it signed in see a page, at `now`? Only
 * while it runs: starting, running or asleep between turns. Not once it's stopping (unlike a token,
 * which pushes the work home then), ended, or its agent revoked or retired (docs/api/runners.md).
 */
function mayBrowse(
  agent: Account.Val,
  session: SessionVal | undefined,
  now: number,
): boolean {
  return (
    agent.type === "Bot" &&
    session !== undefined &&
    (session.state === "starting" ||
      session.state === "running" ||
      session.state === "asleep") &&
    agent.retiredAt === null &&
    agent.revokedAt === null &&
    mayHoldToken(agent, session, now)
  );
}

/**
 * How long a running session goes untaking its deliveries before whoever answers for it hears: a guess
 * until "session/unheard: cleared" (session-sql.ts logUnheard) has measured how long these last.
 */
const UNHEARD_TOLD_MS = 10 * 60_000;

/**
 * How long a running session's Remote Control link stays down before its person hears: a guess, past
 * the minute or so between its runner's looks, so a link that comes back by itself says nothing.
 */
const LINK_TOLD_MS = 5 * 60_000;

/**
 * How long a session has from coming up until nothing taking its messages counts against it: its plugin
 * is still starting, and a mark in that time offers a restart to someone who only has to wait. As long as
 * a page gives an agent to answer (apps/web agent-state.ts REACH.worstMs).
 */
const COMING_UP_MS = 60_000;

/**
 * How long after a message that nothing took a session on somebody's computer is looked at: by then the computer's
 * queue says whether the computer is offline (repo's link-ops.ts STALE_MS, three minutes without a word), and a restart
 * isn't offered for one that is (githost#926).
 */
const COMPUTER_SILENT_MS = 4 * 60_000;

/**
 * How long a running session is between turns before its home is told (session/resting), so lists say
 * it's resting: the short gaps of a conversation tell nobody, and the turn after one told is told
 * at once. Its own page says it as the turn ends, from the session itself.
 */
const RESTING_TOLD_MS = 45_000;

/** The wait before a session/listed push's next try, after `attempt` failures before this one. */
function listedRetryMs(attempt: number): number {
  return Math.min(
    LISTED_RETRY_BASE_MS * 2 ** Math.min(attempt, 20),
    LISTED_RETRY_CAP_MS,
  );
}

/**
 * A goal as one comparable string: `owner/name#12`, its words alone on one line in
 * double quotes (at most GOAL_KEY_TEXT inside them; no login starts with a quote, so a reader tells
 * words from a repository's key by it), or "" for none (goalKey). An issue's words don't change what
 * it's on.
 */
const goalKey = (goal: SessionGoal | null): string =>
  goal === null
    ? ""
    : "number" in goal
      ? goal.repo + "#" + String(goal.number)
      : '"' +
        goal.text.replace(/\s+/g, " ").trim().slice(0, GOAL_KEY_TEXT) +
        '"';

/** Most of a goal's words its key keeps: what a list of agents says it's on. */
const GOAL_KEY_TEXT = 200;

const NO_SESSION: SessionCompact = {
  state: "none",
  since: null,
  session: null,
};

export { owedOfRow as owedOf };
export type { SessionFold as Fold, SessionOwed as Owed };
export type {
  SessionRef as Ref,
  SessionDef as Def,
  SessionVal as Val,
  SessionRow as Row,
  SessionStateRow as StateRow,
  SessionState as State,
  SessionGoal as Goal,
  SessionCause as Cause,
  SessionModCause as ModCause,
  SessionAssignmentCause as AssignmentCause,
  SessionModStart as ModStart,
  SessionProgramStart as ProgramStart,
  SessionGuide as Guide,
  SessionStopped as Stopped,
  SessionView as View,
  SessionCompact as Compact,
  SessionRun as Run,
  SessionTold as Told,
  SessionStartBody as StartBody,
  SessionUnstarted as Unstarted,
  SessionWaitsOn as WaitsOn,
  SessionStarted as Started,
  SessionShort as Short,
  SessionStartWaits as StartWaits,
  SessionWaitingStart as WaitingStart,
  SessionProgramStarted as ProgramStarted,
  SessionOn as On,
  SessionOverflow as Overflow,
  SessionPending as Pending,
  SessionGoalBody as GoalBody,
  SessionModelBody as ModelBody,
  SessionModelLimit as ModelLimit,
  SessionRoleBody as RoleBody,
  SessionAbout as About,
  SessionLine as Line,
  SessionReach as Reach,
  SessionList as List,
  SessionLost as Lost,
  SessionOffline as Offline,
  SessionWindow as Window,
  SessionById as ById,
  SessionDetail as Detail,
  SessionRenewedBy as RenewedBy,
  SessionUsage,
  SessionDoing as Doing,
  SessionToken as Token,
  SessionEnds as Ends,
  SessionStartOf as StartOf,
  SessionStartOn as StartOn,
  SessionMovedBody as MovedBody,
  SessionWakeCheckBody as WakeCheckBody,
  SessionWokenAlso as WokenAlso,
  SessionWakeCheck as WakeCheck,
  SessionCovered as Covered,
  SessionCoveredBody as CoveredBody,
  SessionHeardBody as HeardBody,
  SessionListedBody as ListedBody,
  SessionListedStop as ListedStop,
  SessionMachine as Machine,
  SessionMachineListed as MachineListed,
  SessionCodespace as Codespace,
  SessionCodespaceTunnel as CodespaceTunnel,
  SessionOpenPort as OpenPort,
  SessionOpenedTunnel as OpenedTunnel,
  SessionJobAgent as JobAgent,
  UsageActivity as Activity,
  UsageTokens as Tokens,
  UsageModelTokens as ModelTokens,
  UsageWaits as Waits,
  UsageCallTokens as CallTokens,
  UsageTokenCounts as TokenCounts,
  UsageTurnTokens as TurnTokens,
  UsageTurnUse as TurnUse,
  UsageDay as Day,
  UsageDays as Days,
  UsageTurn as Turn,
  UsageBody,
  UsageRecorded,
  UsageGoalSpend as GoalSpend,
  UsageGoals as Goals,
  UsageListed as Listed,
  TranscriptCheckBody,
  TranscriptRefusal,
  TranscriptCheck,
  TranscriptAppended,
  PictureTaken,
  SessionTasks as Tasks,
  SubagentState,
  SubagentTaken,
  AnswerAsk,
  AnswerPictures,
  AnswerView,
  AnswerWords,
  Answers,
  LastWords,
  TranscriptPage,
  TranscriptWholeState,
  ChangedClone,
  ChangedFile,
  ChangesTaken,
  SessionChanges as Changes,
};

export type {
  SessionRest as Rest,
  SessionRestOn as RestOn,
  SessionListHeld as ListHeld,
  SessionMachineHeld as MachineHeld,
  SessionMachineAsk as MachineAsk,
  SessionMachineAskBody as MachineAskBody,
  MachineAskReason,
};
export {
  keptCrashing,
  machineAskOf,
  stoppedAsleep,
  waitsOnBudget,
  waitsOnKey,
  wordsOf,
};
export { MACHINE_ASK_REASONS, MAX_MACHINE_NAME };
export {
  MAX_REST_ON,
  NO_SESSION,
  SUBAGENT_STATE,
  SUBAGENT_NOT_KEPT,
  SUBAGENT_NOT_YET,
  SUBAGENT_NOT_CHOSEN,
  SUBAGENT_YOURS,
  fromSessionRow as fromRow,
  goalKey,
  goalRepo,
  isCompactState,
  isLive,
  isRecord,
  parseRepos,
  mayBrowse,
  endingSince,
  endsBy,
  isOverdue,
  mayHoldToken,
  isSessionState as isState,
  toldOf,
  listedRetryMs,
  COMING_UP_MS,
  COMPUTER_SILENT_MS,
  UNHEARD_TOLD_MS,
  LINK_TOLD_MS,
  RESTING_TOLD_MS,
  readGoal,
  viewOfSession as viewOf,
  GOALS_TOP,
  HARNESS,
  KEEP_SESSIONS,
  LAST_HOUR_MS,
  LIST_PAGE,
  MAX_LIST_PAGE,
  MAX_MESSAGE,
  MAX_GOAL_TEXT,
  PRUNE_SESSIONS,
  SESSION_TOKEN_MS,
  MAX_GOALS_TOP,
  DAYS,
  MAX_DAYS,
  LONG_PROMPT,
  MAX_ANSWERS,
  MAX_MODELS,
  MAX_TURNS,
};
