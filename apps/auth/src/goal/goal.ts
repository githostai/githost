// The goal aspect's types: the one goal an agent has, set by whoever it answers to, claimed done by
// the agent and called done or not yet by its supervisor (docs/contributing/agents.md#the-goal). The goal is the
// agent's, so it outlives its sessions; the live session's goal follows it (session-ops.ts).
import { afterBrief } from "@githost/lib/start-words";
import type * as Inbound from "@githost/lib/inbound";
import * as Session from "../session/session.ts";

/** Most characters of a goal's sentence: what a session's goal takes. */
const MAX_SENTENCE = Session.MAX_GOAL_TEXT;
/** Most bytes of a goal's body, the brief in Markdown. */
const MAX_BODY = 64 * 1024;
/** Most characters of a call's reason. */
const MAX_REASON = 10_000;
/** Most pieces of evidence a claim names, and the characters of each. */
const MAX_EVIDENCE = 5;
const MAX_EVIDENCE_REF = 500;
/** The most of what whoever set a goal did on the agent's pull requests that's kept beside it. */
const MAX_PULLS = 10;
/** Most characters of a reason's first line, where only its lead is shown. */
const MAX_LEAD = 280;
/** A history page's most acts, and how many when none is asked. */
const MAX_HISTORY = 100;
const HISTORY_PAGE = 30;

/** The issue that carries the work. */
interface GoalIssue {
  readonly repository: string;
  readonly number: number;
}

/** A goal's words, as whoever sets it gives them. */
interface GoalWords {
  readonly sentence: string;
  /** The brief, in Markdown; '' when there's none. */
  readonly body: string;
  readonly issue: GoalIssue | null;
}

/**
 * A goal's words as a reader has them: `body` null for one who may see the goal and not its brief, and
 * `sentence` null for one who may not read its issue when the sentence was only the issue's reference.
 */
interface GoalShown extends Omit<GoalWords, "body" | "sentence"> {
  readonly sentence: string | null;
  readonly body: string | null;
}

/** `idle`: nothing pending on it and it isn't done. `done` and `cleared`: the agent has no goal now. */
const STATES = ["working", "says_done", "idle", "done", "cleared"] as const;
type GoalState = (typeof STATES)[number];

const EVIDENCE_KINDS = [
  "pull_request",
  "check_run",
  "deployment",
  "comment",
  "commit",
] as const;

interface GoalEvidence {
  readonly kind: (typeof EVIDENCE_KINDS)[number];
  /** What it is, as its reader would name it: `owner/name#12`, `owner/name@6e998f1`, or its address. */
  readonly ref: string;
}

interface GoalClaim {
  readonly at: number;
  readonly evidence: readonly GoalEvidence[];
}

type GoalVerdict = "done" | "not_yet";

/** POST /goal/pull: what became of a pull request of the agent's by somebody else, as the repository says it. */
type GoalPullBody = Omit<Inbound.PullMessage, "kind" | "agentId">;

/** What somebody else did on a pull request of the agent's: merged it, or asked for changes there. */
interface GoalOnPull {
  readonly what: "merged" | "changes";
  readonly by: number;
  readonly repoId: number;
  /** `owner/name`, as it was then. */
  readonly repo: string;
  readonly number: number;
  /** When they did, or said to (Inbound.PullMessage). */
  readonly at: number;
}

/** A call as its act says it. */
interface GoalCalled {
  readonly verdict: GoalVerdict;
  readonly reason: string;
  /** The evidence claimed when it was called. */
  readonly evidence: readonly GoalEvidence[];
  /** The act it overruled, by its number; null when it overruled none. */
  readonly overrules: number | null;
  /** Nobody pressed Done or Not yet: this is what they did on the one pull request that shows it (githost#1038). */
  readonly pull?:
    | Pick<GoalOnPull, "what" | "repo" | "number" | "at">
    | undefined;
}

interface GoalLastCall extends GoalCalled {
  /** Its act's number. */
  readonly seq: number;
  readonly by: number;
  readonly at: number;
  /** The goal's version it judged. */
  readonly version: number;
}

/** The goal as it's kept. */
interface GoalVal extends GoalWords {
  readonly state: GoalState;
  readonly stateAt: number;
  readonly setBy: number;
  readonly setAt: number;
  readonly version: number;
  readonly acts: number;
  readonly claim: GoalClaim | null;
  readonly lastCall: GoalLastCall | null;
  /** What whoever set it did on the agent's pull requests since, newest first: at most MAX_PULLS. */
  readonly pulls: readonly GoalOnPull[];
  /** When the agent read it as it is now, the last Not yet it was told with it; 0: not yet; null: set before githost kept this. */
  readonly heardAt: number | null;
}

/** An act of its history: a set says the goal as set, null when it was cleared. */
type GoalActSaid =
  | { readonly kind: "set"; readonly goal: GoalWords | null }
  | { readonly kind: "claim"; readonly evidence: readonly GoalEvidence[] }
  | ({ readonly kind: "call" } & GoalCalled);

type GoalAct = GoalActSaid & {
  readonly seq: number;
  readonly at: number;
  readonly by: number;
  readonly version: number;
};

/** An act as a reader of the history has it. */
type GoalActShown =
  | Exclude<GoalAct, { readonly kind: "set" }>
  | (Omit<Extract<GoalAct, { readonly kind: "set" }>, "goal"> & {
      readonly goal: GoalShown | null;
    });

/** GET /goal/opens: whether the agent can read the repository asked about. */
interface GoalOpens {
  readonly opens: boolean;
}

/** PUT /goal: the goal set anew, or cleared. */
interface GoalSetBody {
  readonly goal: GoalWords | null;
}

/** POST /goal/claim. */
interface GoalClaimBody {
  readonly evidence: readonly GoalEvidence[];
  /** The goal's version it's about, when the agent says: refused when the goal has changed since. */
  readonly version: number | null;
}

/** POST /goal/calls. */
interface GoalCallBody {
  readonly verdict: GoalVerdict;
  readonly reason: string;
  /** The goal's version it judges, when the caller says: refused when the goal has changed since. */
  readonly version: number | null;
  /** The agent's open questions the page named beside Done, by id: done ends those (githost/githost#1075). */
  readonly questions: readonly string[];
}

/** POST /goal/turn: a turn of the agent's ended; `nudged` when it followed a nudge. */
interface GoalTurnBody {
  readonly nudged: { readonly usedTool: boolean } | null;
  /** The window's generation, as its run began (begin_session's `live`); null where it doesn't say. */
  readonly live: number | null;
}

interface GoalTurn {
  /**
   * The window that asked, by its generation, isn't the agent's live session: another took its place, or
   * it ended. Its goal isn't said then, as it isn't that window's to go on with (githost/githost#818).
   */
  readonly moved: boolean;
  readonly goal: {
    readonly sentence: string;
    readonly issue: GoalIssue | null;
    readonly version: number;
    readonly state: Exclude<GoalState, "done" | "cleared">;
    /** Who set it, and waits for it to be met; null from an Account on the release before, which doesn't say. */
    readonly setBy: number | null;
  } | null;
  /**
   * Its live session's Remote Control link is live, as its runner last said: its person can talk to it in the
   * Claude app, so it's waiting on them (githost/githost#412).
   */
  readonly remoteControlLive: boolean;
  /**
   * A step it was refused has its question on githost, and nobody has answered: it's asked already, and hears when they
   * do (githost/githost#1004).
   */
  readonly stepAsked: boolean;
  /**
   * What it asked people in comments in the last minute, unanswered. Its home hears of a comment from the repository, which can
   * be after the turn it was written in has ended (githost/githost#1026).
   */
  readonly asked: readonly GoalAskedAt[];
}

/** POST /goal/rest: it rests, its goal unmet, or with none. */
interface GoalRestBody extends Pick<
  Session.Rest,
  "as" | "on" | "what" | "personOnly" | "wakeAt" | "lookAt"
> {
  /** The goal's version it rested on; null with no goal, when `as` is waiting. */
  readonly version: number | null;
  /** Its last status, idle or stalled: whoever set the goal is told it, since it mostly says what's missing (githost#1157). */
  readonly said: GoalSaid | null;
}

/** What it last said it was on, and when. */
interface GoalSaid {
  readonly text: string;
  readonly at: number;
}

/**
 * POST /goal/asked: whom it just said it can't go on without (`send`'s or `comment`'s asks), its turn going on, or
 * whom it can after all.
 */
interface GoalAskedBody {
  /** Each a message or a mention, named as its home names it (`GET /waiting`). */
  readonly what: readonly GoalAsk[];
  /** False: it takes back what it had asked them there (githost#886). */
  readonly asks: boolean;
  /** When the message or the comment was written: an answer may come before this does. */
  readonly at: number;
}

interface GoalAsk extends Pick<Session.RestOn, "on" | "repoId" | "thing"> {
  readonly account: number;
}

/** One of those, and when it was asked. */
interface GoalAskedAt extends GoalAsk {
  readonly at: number;
}

/** One that asked an agent, and when. */
interface GoalAskedOf {
  readonly by: number;
  readonly at: number;
  /** It only named the agent, and never said that it needs an answer: hearing that the agent stopped can wait for its next turn. */
  readonly waits?: true | undefined;
}

/** POST /goal/answered: what others wrote that a delivery just handed the agent. */
interface GoalAnsweredBody {
  readonly wrote: readonly Inbound.WakeWrote[];
  /** Who asked something of the agent itself in it, by name or by assigning it, and when; written or not (githost#1198). */
  readonly asked: readonly GoalAskedOf[];
  /** When the newest change of its goal that the delivery tells it of was made; null where it tells of none. */
  readonly goalAt: number | null;
}

/** GET /goal/awaits, at an agent: whether it wants to hear that one it wrote to has stopped. */
interface GoalAwaits {
  readonly wants: boolean;
  /** Whose agent it is, where it does: only an agent of the same owner is told why the other stopped. */
  readonly ownerId: number | null;
}

/** When its agent read a goal as it is now: null for not yet. */
interface GoalHeard {
  readonly at: number | null;
}

/** GET /goal. */
interface GoalView {
  /** Null when it has none now: never set, cleared, or called done. */
  readonly goal:
    | (GoalShown & {
        readonly state: Exclude<GoalState, "done" | "cleared">;
        readonly stateAt: number;
        readonly setBy: number;
        readonly setAt: number;
        readonly version: number;
        readonly claim: GoalClaim | null;
        /** The agent has had a session here. False: its goal is set, and nothing works on it yet. */
        readonly started: boolean;
        /** Whether the agent has read it as it is now, and when. Null: not known, or not this reader's to know. */
        readonly heard: GoalHeard | null;
      })
    | null;
  /** The last call; with no goal now, only one that judged the goal it last had. */
  readonly lastCall: GoalLastCall | null;
  /** Called done, with no goal set since: the goal that was met, in its words. Null in the answer to a set or a call. */
  readonly met: Pick<GoalWords, "sentence" | "issue"> | null;
  /** Whether the reader may call it done or not yet now. */
  readonly mayCall: boolean;
  /**
   * The reader's token doesn't read what's said of an agent's work (session/reading.ts), so its goal's sentence,
   * issue and claim are left out, and its last call and what was met: null says nothing of them.
   */
  readonly withheld?: true | undefined;
}

/** When an agent hears a goal set just now: running, it does now; asleep, it's waking to it; else at its next start. */
type GoalHears = "now" | "waking" | "at-start";

/** PUT /goal: the goal as set, and when its agent hears it. */
interface GoalSetView extends GoalView {
  readonly hears: GoalHears;
}

/** What a reader asked of the agent themself that it isn't on any more, and how that ended. */
interface GoalAsked extends Pick<GoalWords, "sentence" | "issue"> {
  readonly setAt: number;
  readonly version: number;
  /** When the agent last said it was done; null: it never did. */
  readonly claimedAt: number | null;
  /** The last answer to that. */
  readonly call: Pick<
    GoalLastCall,
    "verdict" | "reason" | "by" | "at" | "pull"
  > | null;
  readonly ended: "done" | "replaced" | "taken-away";
  /** The reader ended it themself. */
  readonly byYou: boolean;
  readonly endedAt: number;
}

/** GET /goal: the goal, and why the agent rests with it unmet. */
interface GoalRead extends GoalView {
  /**
   * What the reader last asked of it themself, where that isn't its goal now, for their own words to come first on its
   * page (githost#1130). null: nothing among its last ASKED_AMONG acts, or the reader may not read its sessions.
   */
  readonly asked: GoalAsked | null;
  /**
   * What they asked of it before that (or before its goal now, where that's theirs), newest first, ASKED_BEFORE at most:
   * whoever asked one agent for two things would take the first shown for all of it (githost#1130).
   */
  readonly askedBefore: readonly GoalAsked[];
  /**
   * The last rest its live session said, kept while a later turn runs: say it only of a session with
   * no turn under way. null: none, or the reader may not read its sessions.
   */
  readonly rest: Session.Rest | null;
}

/** GET /goal/history: newest first; `next` is the `before` of the next page. */
interface GoalHistory {
  readonly acts: readonly GoalActShown[];
  readonly next: number | null;
  /** The page begins with the last act there is: nothing was set after its first goal. */
  readonly newest: boolean;
}

/** GET and POST /goal/told: whether its home is still being told every goal it was given. */
interface GoalTelling {
  readonly telling: boolean;
}

/** How many of an agent's last acts are looked through for what a reader asked of it. */
const ASKED_AMONG = 50;

/** How many of those a reader is given beside the one that comes first. */
const ASKED_BEFORE = 3;

/** The goals `reader` set among `acts` (both newest first) that have ended, `most` at most, and how each did. */
function askedBy(
  acts: readonly GoalAct[],
  reader: number,
  most: number,
): GoalAsked[] {
  const asked: GoalAsked[] = [];
  for (const [at, set] of acts.entries()) {
    if (asked.length === most) break;
    if (set.kind !== "set" || set.goal === null || set.by !== reader) continue;
    const since = acts.slice(0, at);
    const next = since.findLast((a) => a.kind === "set");
    const of = since.filter((a) => a.version === set.version);
    const call = of.find((a) => a.kind === "call") ?? null;
    const ended =
      call?.verdict === "done"
        ? {
            ended: "done" as const,
            byYou: call.by === reader,
            endedAt: call.at,
          }
        : next === undefined
          ? null
          : {
              ended:
                next.goal === null
                  ? ("taken-away" as const)
                  : ("replaced" as const),
              byYou: next.by === reader,
              endedAt: next.at,
            };
    if (ended === null) continue;
    asked.push({
      sentence: set.goal.sentence,
      issue: set.goal.issue,
      setAt: set.at,
      version: set.version,
      claimedAt: of.find((a) => a.kind === "claim")?.at ?? null,
      call:
        call === null
          ? null
          : {
              verdict: call.verdict,
              reason: call.reason,
              by: call.by,
              at: call.at,
              pull: call.pull,
            },
      ...ended,
    });
  }
  return asked;
}

/** Whether the agent has this goal now. */
const isHeld = (state: GoalState): boolean =>
  state !== "done" && state !== "cleared";

/** Whether the agent still has its goal and hasn't said it's done; one called not yet is open again. */
const isOpen = (state: GoalState): boolean =>
  isHeld(state) && state !== "says_done";

/** The goal as a session holds it, and what a session's goal says as the agent's. */
function toSession(words: GoalWords): Session.Goal {
  const { sentence, issue } = words;
  if (issue === null) return { text: sentence };
  const { repository, ...at } = issue;
  const named: Session.Goal = { repo: repository, ...at };
  // Named by its issue alone, it has no words of its own.
  return sentence === Session.goalKey(named)
    ? named
    : { ...named, text: sentence };
}

function ofSession(goal: Session.Goal, message: string | null): GoalWords {
  const issue: GoalIssue | null =
    "repo" in goal ? { repository: goal.repo, number: goal.number } : null;
  return {
    sentence: goal.text ?? Session.goalKey(goal),
    body: message ?? "",
    issue,
  };
}

/** A reason's first line with words, cut to MAX_LEAD. */
function leadOf(reason: string): string {
  const line = reason.trim().split("\n")[0]?.trim() ?? "";
  return line.length <= MAX_LEAD
    ? line
    : line.slice(0, MAX_LEAD - 1).trimEnd() + "…";
}

/**
 * That its goal was called done, and why, as the agent's Inbox says it on one line: whole where that fits,
 * else its lead and where the rest is. githost's plugin knows the line by its first words, and gives it room
 * (register.ts lineOf; plugin.test.ts holds the two together). A person may have said nothing with it.
 */
function doneWords(reason: string, login: string): string {
  const line = reason.replace(/\s+/g, " ").trim();
  if (line === "") return "called done: with no words.";
  return (
    "called done: " +
    (line.length <= MAX_LEAD
      ? line
      : leadOf(reason) +
        " (cut here: " +
        "`gh api users/" +
        encodeURIComponent(login) +
        "/goal --jq .last_call.reason` has it whole)")
  );
}

const PULL_REF = /^([\w.-]+\/[\w.-]+)#(\d+)$/;
const PULL_PATH = /^\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)\/?$/;

/** The pull request `ref` names, as an agent gives evidence: `owner/name#12`, or its address on `origin`. */
function pullNamed(
  ref: string,
  origin: string,
): Pick<GoalOnPull, "repo" | "number"> | undefined {
  const url = URL.canParse(ref) ? new URL(ref) : null;
  // One comment there isn't the pull request.
  const at =
    PULL_REF.exec(ref) ??
    (url?.origin === origin && url.hash === ""
      ? PULL_PATH.exec(url.pathname)
      : null);
  return at?.[1] === undefined
    ? undefined
    : { repo: at[1], number: Number(at[2]) };
}

/** Whether `ref`, as an agent gives evidence, names this pull request here. */
function namesPull(
  ref: string,
  pull: Pick<GoalOnPull, "repo" | "number">,
  origin: string,
): boolean {
  const named = pullNamed(ref, origin);
  return (
    named?.repo.toLowerCase() === pull.repo.toLowerCase() &&
    named.number === pull.number
  );
}

/**
 * What answers the goal as it stands, of what whoever set it did on the one pull request the agent gave to show it done.
 * What they did last counts, in whatever order githost heard of it, a Done or Not yet they pressed among them: merged is
 * their Done, once the agent says it's done, and changes asked for since then, or since that Done, are their Not yet.
 */
function answeredOn(goal: GoalVal, origin: string): GoalOnPull | undefined {
  const { claim, lastCall, setBy, state, version } = goal;
  const called = lastCall?.version === version ? lastCall : null;
  const given =
    state === "says_done"
      ? claim?.evidence
      : state === "done"
        ? called?.evidence
        : undefined;
  const [shown, ...more] = given ?? [];
  if (shown?.kind !== "pull_request" || more.length > 0) return undefined;
  const last = goal.pulls
    .filter(
      (p) =>
        p.by === setBy &&
        // Setting a goal empties the list, but not on a release that doesn't know it.
        p.at > goal.setAt &&
        namesPull(shown.ref, p, origin),
    )
    .toSorted((a, b) => b.at - a.at)[0];
  if (last === undefined || last.at <= (called?.pull?.at ?? called?.at ?? 0))
    return undefined;
  if (last.what === "merged") return state === "says_done" ? last : undefined;
  return state === "done" || last.at > (claim?.at ?? 0) ? last : undefined;
}

/**
 * Whether merging `pull` now is `me`'s Done, as the pull request's page says it by the button (githost#1038): they set
 * the goal, the agent says it's done, and this is the one thing it gave to show that. The rule is answeredOn's.
 */
function mergeIsDone(
  { goal, mayCall }: Pick<GoalView, "goal" | "mayCall">,
  me: number,
  pull: Pick<GoalOnPull, "repo" | "number">,
  origin: string,
): boolean {
  if (goal?.state !== "says_done" || goal.setBy !== me || !mayCall)
    return false;
  const [shown, ...more] = goal.claim?.evidence ?? [];
  return (
    shown?.kind === "pull_request" &&
    more.length === 0 &&
    namesPull(shown.ref, pull, origin)
  );
}

/** A goal's body as a session's first words: whole where they fit, else its start and where the rest is. */
function briefOf(body: string): string | null {
  if (body.trim() === "") return null;
  if (body.length <= Session.MAX_MESSAGE) return body;
  const rest =
    "\n\n(Cut here, about " +
    String(Session.MAX_MESSAGE) +
    " of " +
    String(body.length) +
    " characters in. Read it whole before you begin: githost's `whoami` tool has it as `brief`.)";
  return body.slice(0, Session.MAX_MESSAGE - rest.length) + rest;
}

/** Words a session was told, with its goal's `body` whole where they have only the start of it (briefOf). */
function whole(message: string, body: string): string {
  const cut = briefOf(body);
  const at = cut === null || cut === body ? -1 : message.indexOf(cut);
  return at === -1 || cut === null
    ? message
    : message.slice(0, at) + body + message.slice(at + cut.length);
}

/** Whether a call is a Not yet that a line to the agent tells. A review that asks for changes reaches it by itself. */
const isToldNotYet = (call: GoalCalled): boolean =>
  call.verdict === "not_yet" && call.pull === undefined;

/** Since when the goal is as it is now, for whether the agent has read it: when it was set, or told Not yet since. */
function asOf(goal: GoalVal): number {
  const { lastCall, setAt, version } = goal;
  return lastCall !== null &&
    lastCall.version === version &&
    isToldNotYet(lastCall)
    ? Math.max(setAt, lastCall.at)
    : setAt;
}

/** The Not yet it still has to answer: its last call, where it hasn't said it's done or been given another since. */
function standingNotYet(goal: GoalVal): GoalLastCall | undefined {
  const { lastCall, state, version } = goal;
  return isHeld(state) &&
    state !== "says_done" &&
    lastCall?.verdict === "not_yet" &&
    lastCall.version === version
    ? lastCall
    : undefined;
}

/**
 * What the agent hears of a Not yet: that it is one, and why, in their own words. A conversation that
 * knows nothing of the goal has its brief before them, which says where somebody else wrote it.
 */
const notYetWords = (
  reason: string,
  brief: string | null,
  briefIsTheirs = false,
): string => afterBrief("Not yet: " + reason, brief, briefIsTheirs);

export type {
  GoalAct as Act,
  GoalActSaid as ActSaid,
  GoalActShown as ActShown,
  GoalAsked as Asked,
  GoalCallBody as CallBody,
  GoalCalled as Called,
  GoalClaim as Claim,
  GoalClaimBody as ClaimBody,
  GoalEvidence as Evidence,
  GoalOnPull as OnPull,
  GoalPullBody as PullBody,
  GoalHistory as History,
  GoalTelling as Telling,
  GoalIssue as Issue,
  GoalLastCall as LastCall,
  GoalRestBody as RestBody,
  GoalSaid as Said,
  GoalAsk as Ask,
  GoalAskedAt as AskedAt,
  GoalAskedBody as AskedBody,
  GoalAnsweredBody as AnsweredBody,
  GoalAskedOf as AskedOf,
  GoalAwaits as Awaits,
  GoalOpens as Opens,
  GoalSetBody as SetBody,
  GoalTurn as Turn,
  GoalTurnBody as TurnBody,
  GoalState as State,
  GoalVal as Val,
  GoalVerdict as Verdict,
  GoalRead as Read,
  GoalHeard as Heard,
  GoalHears as Hears,
  GoalSetView as SetView,
  GoalShown as Shown,
  GoalView as View,
  GoalWords as Words,
};
export {
  ASKED_AMONG,
  ASKED_BEFORE,
  EVIDENCE_KINDS,
  HISTORY_PAGE,
  MAX_BODY,
  MAX_EVIDENCE,
  MAX_EVIDENCE_REF,
  MAX_HISTORY,
  MAX_PULLS,
  MAX_REASON,
  MAX_SENTENCE,
  STATES,
  answeredOn,
  askedBy,
  briefOf,
  doneWords,
  isHeld,
  mergeIsDone,
  isOpen,
  leadOf,
  notYetWords,
  ofSession,
  pullNamed,
  asOf,
  isToldNotYet,
  standingNotYet,
  toSession,
  whole,
};
