import type { AgentSize } from "@githost/lib/agent-size";
import { causeOfWire, type Cause } from "@githost/lib/causes";
import { asksNobody, saysToAll } from "@githost/lib/held-words";
import type { MachineState } from "@githost/lib/machine-state";
import type * as AskedFor from "../asked-for/asked-for.ts";
import type * as MachineTime from "../machine-time/machine-time.ts";
import type * as Outcomes from "../outcomes/outcomes.ts";
import type * as Spent from "../spent/spent.ts";
import type * as Status from "../status/status.ts";

// The listing aspect's contract (docs/contributing/agents.md#the-row-every-list-reads): one row per agent
// this Tenant is home to, copied from facts that arrive here anyway, and read a page at a time by
// GET /agents/listing, which the agents pages, GET /user/agents and GET /orgs/:org/agents read.

/** Most rows one page answers. */
const MAX_PAGE = 100;
/** The most agents GET /agents/listing/given names. */
const MAX_GIVEN = 10;
/**
 * How long ago a session may have ended for its agent's machine to be asked after: somebody in it keeps one on for up to
 * its longest run (the engine's container-life.ts), a day, and an hour more for the asking.
 */
const ENDED_WITHIN_MS = 25 * 60 * 60_000;

/** An agent's run as its compact state says (auth's Session.Compact), until step 5's transitions. */
type ListingRunState =
  | "starting"
  | "running"
  | "asleep"
  | "stopping"
  | "ended"
  | "unheard"
  | "none";

/** What an agent between turns waits on, as its last turn's end said. */
interface ListingRests {
  /** The kinds of thing it waits on that it didn't start, such as `review`, `check` or `message`; empty for none. */
  readonly on: readonly string[];
  /** When it wakes, where it set itself a time; null for none. */
  readonly until: number | null;
  /** What it started that still runs; null for nothing. */
  readonly started: ListingStarted | null;
  /** Whose answer or review it waits for, by account id, where that's one account; absent for several, or none. */
  readonly who?: number | undefined;
}

/**
 * Commands, helpers or watches it left running. Whether one will ever end isn't known: a test run and a web
 * server look the same.
 */
interface ListingStarted {
  readonly count: number;
  /** What they all are; null when they differ, or nobody said. */
  readonly kind: "command" | "helper" | "watch" | null;
  /** When it began, for one alone whose start was seen; null otherwise. */
  readonly since: number | null;
}

/**
 * What githost tries again by itself to start it past, since when, and when it next does: null where that's once
 * somebody has given it something to run on (githost#1194).
 */
interface ListingTrying {
  readonly cause: Cause;
  readonly since: number;
  readonly until: number | null;
}

interface ListingRun {
  readonly state: ListingRunState;
  readonly since: number | null;
  readonly session: string | null;
  /**
   * Since when a running session has been between turns, once that has lasted most of a minute (auth's
   * session/resting): a list says it's resting. Null in a turn, and for any state but running.
   */
  readonly resting: number | null;
  /**
   * While it's `resting` or asleep: what it waits on. Absent where that isn't known, which isn't a no (githost#981),
   * and in any other state. Withheld, as `asks` is, from whoever isn't told why it waits.
   */
  readonly rests?: ListingRests | undefined;
  /**
   * Why it isn't working, as a key of lib's causes table: with no live session, why its newest ended;
   * asleep, why its last wake was refused. Null otherwise, and where nobody named a cause.
   */
  readonly cause: Cause | null;
  /** With no live session (`none`): its newest ended session, the run that ended. Null otherwise. */
  readonly last: string | null;
  /**
   * That one went with its codespace before a conversation began in it, or was called off, which `cause` says, so the agent
   * didn't start. Absent where one began, and where its Account hasn't said since it could.
   */
  readonly unbegun?: true | undefined;
}

/** A stop that stands on it: when, whose login, and why in their words (absent where they gave none, or with `whyWithheld`). */
interface ListingStop {
  readonly at: number;
  readonly by: string;
  readonly why?: string | undefined;
  /** They said why, and the reader's token doesn't read what that may be about. */
  readonly whyWithheld?: true | undefined;
  /** The agent, or person, it was stopped with, by login (githost#428); absent for a stop of its own. */
  readonly top?: string | undefined;
}

/** As much of a message as a row carries, in characters: what a line shows. */
const MAX_SAID = 1_200;

/** Most incidents one answer names, the ones with most agents first. */
const MAX_INCIDENTS = 20;

/** Most agents one answer names as the caller's own to lead: the rest are on the Agents page. */
const MAX_LED = 6;

/** How many approved pull requests that only wait to be merged Home is told of. */
const MAX_TO_MERGE = 10;
/**
 * How long after its approval an agent's pull request waits for the person whose repository it's in: many agents merge
 * their own as soon as it's approved, and whether somebody else's agent means to can't be seen from here (githost#1197).
 */
const TO_MERGE_MS = 10 * 60_000;
/**
 * And where that account can see that whoever approved it and whoever opened it have stopped, and wait for nothing of
 * their own: only as long as it takes for one that sleeps to hear of the approval.
 */
const TO_MERGE_AT_REST_MS = 60_000;

/**
 * How long one that conflicts is its agent's, at rest or not: githost wakes it to mend that (githost#1197), which takes
 * it a minute or two, and nobody needs to hear of what's mended by then.
 */
const TO_MEND_MS = 5 * 60_000;

/** How long nothing has happened on an agent's change before the person whose repository it's in is told that it stands still (githost#1197). */
const STILL_MS = 60 * 60_000;
/** And how long they're told: one that nobody has wanted for a week is in the list of pull requests, and would be here for good. */
const STILL_FOR_MS = 7 * 24 * 60 * 60_000;
/** Of those, how many are named: the latest. The rest are counted. */
const MAX_STILL = 3;

/**
 * How many of those on a goal the caller set Home's read looks at for MAX_LED it hasn't shown: past MAX_LED and what
 * waits to be looked at, and with room for the ones that wait for the caller or stopped long ago, which have no row there.
 */
const ASKED_SCAN = 40;

/** How many of the agents a caller leads Home's read looks at to pick MAX_LED: one point read each. */
const LED_SCAN = 20;

/** How many of the agents below one, of those with a session up, Home's read looks at for whether any is at work. */
const TEAM_LOOK = 30;
/**
 * How long after its turn a command an agent left running counts as its work, to whoever it answers to. A test run and a
 * web server look the same, and a server left up all night would keep its lead from ever reading as having left off: a
 * lead said to have stopped once too often costs a look, and one never said to costs the night (githost#1130). It's as long
 * as githost's own machines keep an app up (WAITING_SECS in crates/githostd/src/harness.rs).
 */
const LEFT_RUNNING_MS = 30 * 60_000;
/** Agents stopped with their goal not done whose teams one page of rows is told of: each reads at most TEAM_LOOK + 2 rows. */
const TEAMS_LISTED = 20;

/** How long an agent not at work and asking nobody has been still before Home folds it into a count. */
const QUIET_MS = 24 * 3_600_000;

/** How long one that rests on its person's word keeps its place there: "next week" is as far as most put a thing off. */
const RESTS_ON_WORD_MS = 7 * QUIET_MS;

/** How long one whose goal a merge made done may still have something of it for its person to do. */
const KEEPS_FINISHED_MS = 7 * QUIET_MS;

/**
 * Past LED_SCAN, how many of those last written to about their goal Home's read looks at for the few that rest on that
 * word. One already at work when it was written to keeps the time of it while it works on, and the index can't leave
 * those out, since one that only answered rests with its goal still "working" (restsOnWord).
 */
const ANSWERED_SCAN = 40;

/** Of what somebody did last in a repository, how much is looked through for the comment an agent rests on. */
const WORDS_SCAN = 20;

/** How many of the newest calls on the owner's goals Home's read looks at for those: one row each. */
const FINISHED_SCAN = 40;

/** Whether a stored value is a run's state. */
const isRunState = (v: unknown): v is ListingRunState =>
  v === "starting" ||
  v === "running" ||
  v === "asleep" ||
  v === "stopping" ||
  v === "ended" ||
  v === "unheard" ||
  v === "none";

/** Whether a run is live: starting, at work or between turns, asleep. */
const isLiveRun = (state: ListingRunState): boolean =>
  state === "starting" || state === "running" || state === "asleep";

/**
 * What stopped an agent that nobody chose: auth's cause (session/ending.ts), the one thing that would
 * put it right (`account:<id>` or `runner:<id>`), since when, and when it ends by itself if that's known.
 */
interface ListingIncident {
  readonly cause: string;
  readonly about: string;
  readonly since: number;
  readonly until: number | null;
}

/** GET /agents/incidents's answer: every agent stopped by one cause about one thing is one of them. */
interface ListingIncidents {
  readonly incidents: readonly (ListingIncident & {
    readonly agents: number;
    /** The login of the account it's about; null for a machine, or an account this Tenant lacks. */
    readonly login: string | null;
    /** One of the agents it stopped, by its name in this Tenant (the part after the owner's). */
    readonly agent: string | null;
    /**
     * Whether they're asleep, so what they lacked brings them back, or ended, for someone to start again;
     * null where some are each.
     */
    readonly asleep: boolean | null;
  })[];
  /** All of them, those past MAX_INCIDENTS included, and the agents they stopped. */
  readonly total: { readonly incidents: number; readonly agents: number };
}

/**
 * The agents nothing limits (githost#1134): made by a person, with no budget. Those they made spend without a limit
 * too, unless they have a budget of their own.
 */
interface ListingNoLimit {
  readonly agents: number;
  /** There are more than that. */
  readonly more: boolean;
  /** The few that spent most lately, by their name in this Tenant. */
  readonly who: readonly {
    readonly accountId: number;
    readonly login: string;
    /** It's stopped, and those it made weren't stopped with it. */
    readonly stopped: boolean;
  }[];
}

/** How the team's spending ends, in micro-dollars. */
interface ListingBudgets {
  /** What's left of the budgets its agents hold; null when none holds one. */
  readonly left: number | null;
  readonly noLimit: ListingNoLimit;
}

/** GET /agents/spend's answer, in micro-dollars. */
interface ListingSpending extends ListingBudgets {
  /** The team's spend in each of the reader's days asked. */
  readonly days: readonly number[];
  /** The team's spend in the hour to now: its pace. */
  readonly lastHour: number;
  /** When counting began; null before anything was heard. */
  readonly since: number | null;
  readonly leads: readonly {
    readonly accountId: number;
    readonly login: string;
    readonly days: readonly number[];
    readonly left: number | null;
  }[];
}

/** GET /agents/home's answer: what the agents spent, and what got done since, in one call. */
interface ListingHome {
  readonly spend: ListingSpending;
  /** What they spent on each of the days `?month=` bounds, today's last: a usual day comes from more than a week. */
  readonly month: readonly number[];
  /** The issues closed as done since `since`, the newest the caller may read (outcomes-ops.ts). */
  readonly done: Outcomes.Done;
  /** What the caller asked for themselves that was called done since `since` (asked-for-ops.ts doneFor). */
  readonly askedFor: AskedFor.DoneJobs;
  /** What there is to try, from the issues closed as done since `since` (outcomes-ops.ts toTry). */
  readonly toTry: Outcomes.ToTry;
  /** What the account's cloud machines cost this month, as its Usage page has it (machine-time). */
  readonly machines: Pick<MachineTime.State, "period" | "usedMicros">;
  /**
   * The account's repositories, by id, whose default branch is failing, whether or not anybody's words name them: the
   * latest pushed first, and none that nobody has pushed to for a while (spend-ops.ts home).
   */
  readonly failing: readonly number[];
}

/** GET /agents/said's answer: the agents' newest words, and the agents the caller leads, in one call. */
interface ListingSaid {
  readonly said: Status.LatestPage;
  readonly led: ListingLed;
  /**
   * Only to the person whose account this is: the agents' pull requests in their repositories, whoever's agents those are,
   * that are approved and wait for nothing but a Merge, the latest approved first, at most MAX_TO_MERGE (githost#1197).
   * Absent from an answer by a release before it.
   */
  readonly toMerge?: readonly ListingToMerge[] | undefined;
  /** To the same person: what stands still in their repositories, whoever it waits for (githost#1197). */
  readonly still?: ListingStillAll | undefined;
}

/** The agents' changes that nobody has moved for STILL_MS and whose next step is nobody's at work: the latest MAX_STILL, and how many more. */
interface ListingStillAll {
  readonly pulls: readonly ListingStill[];
  readonly more: number;
}

/** One of them; `accountId` opened it. */
interface ListingStill extends ListingUnasked {
  /** What it waits for: a review, its author, who has something to do on it, or a merge that nobody in particular would do. */
  readonly waits: "review" | "author" | "merge";
  /** Whose review, by account id: none where nobody was asked. */
  readonly on: readonly number[];
  /** With `author`: it conflicts with its base, and it was asked for changes. Absent where not. */
  readonly inConflict?: true | undefined;
  readonly sentBack?: true | undefined;
}

/** An agent's pull request that's approved and waits to be merged; `accountId` opened it. */
interface ListingToMerge extends ListingUnasked {
  /** None named with `conflicts`. */
  readonly approvers: readonly number[];
  /**
   * It conflicts with its base since it was handed over, so it waits for its author to mend that, `since` then: approved,
   * or with the owner only asked for a review.
   */
  readonly conflicts?: "approved" | "asked" | undefined;
}

/** The agents that answer to the caller directly, whoever spoke last first. */
interface ListingLed {
  readonly agents: readonly ListingListed[];
  /** It leads more than these. */
  readonly more: boolean;
  /** Of those looked at, how many are stopped or done and have been still a day or more: not shown. */
  readonly quiet: number;
  /** Which those are, by account id. */
  readonly quietIds: readonly number[];
  /** Every agent it leads is in `agents` or `quietIds`. */
  readonly whole: boolean;
  /** Of `agents` and `quietIds`, those that agents answer to, and whether any of theirs is at work (githost#157). */
  readonly teams: readonly ListingTeam[];
  /**
   * Of those looked at, the ones asleep on a computer that has been offline a day or more, with something of the
   * caller's waiting there: a goal still open, or a message they haven't read (githost#944).
   */
  readonly away: readonly ListingAway[];
  /**
   * Whichever agent leads them, and however long ago each last spoke, the newest MAX_LED not in `agents` whose goal the
   * caller set or called done, and a merge made done within KEEPS_FINISHED_MS: what that merge still leaves to do is the repository's to say (githost#1084).
   */
  readonly finished: readonly ListingListed[];
  /**
   * Whichever agent leads them, the newest MAX_LED not in `agents` that the caller said "not yet" to, however long ago, and
   * that haven't said they're done since: nothing waits for the caller, who would otherwise find no trace of what they sent back (githost#1142). Absent from an answer by a release before it.
   */
  readonly sentBack?: readonly ListingListed[] | undefined;
  /**
   * Whichever agent leads them, the newest MAX_LED not in `agents` or `sentBack` on a goal the caller set, a person, that isn't
   * done yet: where they answer to another agent, nothing said that what the caller asked for was being worked on (githost#1130).
   * None that has been still longer than KEEPS_FINISHED_MS. Those that last asked the caller something come after the
   * rest: whether that's answered, the reader's own Inbox knows. Absent from an answer by a release before it.
   */
  readonly asked?: readonly ListingListed[] | undefined;
  /** Of `agents`, what each that has never said anything has opened here, where the caller may read it. */
  readonly opened: readonly ListingOpened[];
  /**
   * What at most MAX_LED that have done what they could for now have left open with nobody asked to look at it: the
   * caller's to judge, however old (githost#1113). They're in `agents` too, past the MAX_LED others there, so none takes a place from one at work. Absent from an answer by a release before it.
   */
  readonly unasked?: readonly ListingUnasked[] | undefined;
  /**
   * Of `agents`, the pull request each last merged itself, or else its newest push, where it says its goal is done and gave
   * nothing that shows it, and the caller may call it done: made since it was last asked, whatever it was for (githost#1114).
   * And of `agents` and `sentBack`, what each that the caller said "not yet" to has made since they did (githost#1142). Absent from an answer by a release before it.
   */
  readonly pushed?: readonly ListingPushed[] | undefined;
  /**
   * What each of those looked at that waits for the caller, and isn't in `agents`, was asked for: a page names it by that,
   * since people remember what they asked for and not which agent has it (githost#1124). Absent from an answer by a release before it.
   */
  readonly askedFor?: readonly ListingAskedFor[] | undefined;
}

/** The goal an agent was set, in the words it was set in. */
interface ListingAskedFor {
  readonly accountId: number;
  readonly sentence: string;
  /** When the caller set it, where they did. Absent from an answer by a release before it too. */
  readonly youSetAt?: number | undefined;
}

/** Whether any agent below `accountId` is in a turn, starting, or for LEFT_RUNNING_MS after a turn with a command or helper of its own still running; null where none is among the TEAM_LOOK looked at, of more with a session up. */
interface ListingTeam {
  readonly accountId: number;
  readonly working: boolean | null;
}

/** The pull request an agent last merged itself, or what it last pushed to a branch. */
interface ListingPushed {
  readonly accountId: number;
  readonly repoId: number;
  readonly on:
    | { readonly pull: number }
    /** The branch's own name, without refs/heads/. */
    | { readonly branch: string; readonly oid: string };
  /** The pull request's, or what the commit says it did; null where that isn't kept. */
  readonly title: string | null;
  readonly at: number;
}

/** An agent's newest open pull request that's ready to be looked at, with nobody asked. */
interface ListingUnasked {
  readonly accountId: number;
  readonly repoId: number;
  readonly number: number;
  readonly title: string;
  /** Since when it has waited for somebody to look. */
  readonly since: number;
}

/** An issue or a pull request an agent opened: its newest open pull request, or else the newest it opened. */
interface ListingOpened {
  readonly accountId: number;
  readonly repoId: number;
  readonly number: number;
  readonly kind: "issue" | "pull";
  readonly title: string;
  readonly at: number;
}

/** The window an agent is asleep in: whose computer it's on, by account id, and that computer's name. */
interface ListingWindowKept {
  readonly account: number;
  readonly computer: string;
}

/** The same as a reader hears it: the name is null to anyone but whose computer it is (windowHeardBy). */
interface ListingWindow {
  readonly account: number;
  readonly computer: string | null;
}

/** The computer an agent waits for while that's offline, and since when. */
interface ListingOffline {
  /** Whose it is, by account id: a person's, or an organization's. Null where its Account hasn't said. */
  readonly account: number | null;
  /** Its name; null to a reader who isn't told it (offlineHeardBy). */
  readonly computer: string | null;
  readonly since: number;
}

/** An agent asleep on a computer that's offline, as its reader hears it, and since when. */
interface ListingAway {
  readonly accountId: number;
  readonly account: number | null;
  readonly computer: string | null;
  readonly since: number;
}

/** Its spend, in micro-dollars: budget null is unlimited. */
interface ListingSpend {
  readonly spent: number;
  readonly budget: number | null;
  readonly allotted: number;
  readonly exhaustedAt: number | null;
}

/** What an Account tells of it (account/spend). */
interface ListingSpendTold extends ListingSpend {
  /** What it spent itself, wherever charged, as a running total. */
  readonly own: number;
  /** When that total began; null: nothing spent since. */
  readonly ownSince: number | null;
  /** When it last used Claude; absent where that isn't known. */
  readonly usedAt?: number | undefined;
  /** What it spent since it last told, by what for (ingest.ts). */
  readonly on: readonly Spent.On[];
}

/** The model and effort chosen for it, and the most it may choose: null where nobody chose. */
interface ListingChoice {
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelsAllowed: readonly string[] | null;
  readonly effortMax: string | null;
}

/** Where its goal stands: `idle` is unmet with nothing pending; `done` and `cleared`, it has none now. */
type ListingGoalState = "working" | "says_done" | "idle" | "done" | "cleared";

interface ListingEvidence {
  readonly kind:
    | "pull_request"
    | "check_run"
    | "deployment"
    | "comment"
    | "commit";
  readonly ref: string;
}

/** The agent's word that it's done, not called yet. */
interface ListingGoalClaim {
  readonly at: number;
  readonly evidence: readonly ListingEvidence[];
}

/** The last call on its goal: the reason's first line. */
interface ListingGoalCall {
  readonly verdict: "done" | "not_yet";
  readonly by: number;
  readonly at: number;
  readonly reason: string;
  readonly evidence: readonly ListingEvidence[];
  /** Nobody pressed Done or Not yet: this is what they merged, or asked for changes on (githost#1038). */
  readonly pull?:
    | { readonly repo: string; readonly number: number }
    | undefined;
  /** Of a Not yet it was told, while that stands: when it read it, null while it hasn't (githost#1142). Absent where that isn't known. */
  readonly read?: { readonly at: number | null } | undefined;
}

/** The goal it was last set (account/goal). */
interface ListingGoal {
  readonly state: ListingGoalState;
  readonly sentence: string;
  readonly setBy: number;
  readonly setAt: number;
  readonly claim: ListingGoalClaim | null;
  readonly lastCall: ListingGoalCall | null;
  /**
   * The goal's version at its Account, which a call names so it never answers a goal set since; null
   * where the row was told before facts carried it, until the goal next changes.
   */
  readonly version: number | null;
  /**
   * The session that was under way when it was set, while that one hasn't read it, so it's still on something else
   * (githost#1130). Absent once it has, where a session began with it, and where that isn't known. Another session since makes it old news.
   */
  readonly unreadIn?: string | undefined;
}

/** Its goal as its row holds it. */
interface ListingHeldGoal extends ListingGoal {
  /**
   * Since when it has been stopped with this goal not done, nothing in its way, and nobody it answers to having
   * written to it (needs.ts `idle`); null where that isn't what it needs.
   */
  readonly idleSince: number | null;
  /**
   * When whom it answers to last wrote to it, where that's why it rests with its goal not done and needs nobody: it read
   * that and stopped, or waits for more to be said (githost#1067). Absent where it isn't so, and in an answer from before this was said.
   */
  readonly answeredAt?: number | undefined;
}

/**
 * Its machine (program#394: a codespace, in GitHub's terms; account/machine): the container githost
 * runs it in, which only an agent that has run in githost's own container has.
 */
interface ListingMachine {
  /** Its container's size, as its last start left it. */
  readonly size: AgentSize;
  /** Its state as last told (a transition's, never asked for): Starting from its first start. */
  readonly state: MachineState;
  /** When that state began, ms. */
  readonly since: number;
  /** The idle timeout githostd runs it with, in minutes: 0 never shuts for idleness; null: not said. */
  readonly idleMinutes: number | null;
  /** The repository its last start in a container was for; null: a goal in words. */
  readonly repoId: number | null;
  /** Whose Claude login it runs on (Remote Control): only they may open it. Null: nobody's. */
  readonly loginOf: number | null;
}

/** Its machine as a reader sees it: whose login it runs on said only as whether they may open it. */
interface ListingMachineListed extends Omit<ListingMachine, "loginOf"> {
  /** It runs on no one's Claude login, or on the reader's: the agent's Account still decides. */
  readonly mayOpen: boolean;
}

/** Its newest status here: its words, the issue they name, when. */
interface ListingStatus {
  readonly id: number;
  readonly text: string;
  readonly issue: {
    readonly repo: string;
    readonly repoId: number;
    readonly number: number;
  } | null;
  readonly at: number;
}

/** Whom an agent asks, since when, and on what. */
interface ListingAsks {
  readonly account: number;
  readonly at: number;
  /** message, mention, review…, as its rest said; null where it didn't say. */
  readonly on: string | null;
  /** The repository it asked in, by id; null for a message. */
  readonly repoId: number | null;
  /**
   * `issue/12` or `pull/7` in that repository; null for a message. For a start held on its person (on
   * "codespace" or "computer"), its reason: runner, sign-in, offline, stopped, setup, full or a CannotStart; null to a
   * reader who isn't told which machine (asksHeardBy), but for "full" and "setup", which everyone is told.
   */
  readonly thing: string | null;
  /** The machine a held start waits on: its name (the link's) and the name it shows. Null otherwise. */
  readonly machine: string | null;
  readonly machineName: string | null;
  /** The start waits for that computer however long it takes; absent where it ends by itself after a while (githost/githost#1156). */
  readonly lasts?: true | undefined;
  /** With `lasts`: how what that person asked for begins, in their own words. Told to them alone (asksHeardBy). */
  readonly words?: string | undefined;
}

/** Whoever it asked having written back, before it has gone on: whom, and when. */
interface ListingWroteBack {
  readonly account: number;
  readonly at: number;
}

/** Whether an ask is a start held on its person, on their codespace or computer, rather than words. */
const isHeldOn = (on: string | null): boolean =>
  on === "codespace" || on === "computer";

/** A stop for a reader whose token doesn't read why: without the reason, and saying so where one was given. */
const stopUnsaid = <S extends { readonly why?: string | undefined }>(
  stop: S,
): Omit<S, "why"> & {
  readonly why?: undefined;
  readonly whyWithheld?: true;
} => ({
  ...stop,
  why: undefined,
  ...(stop.why === undefined || stop.why === "" ? {} : { whyWithheld: true }),
});

/**
 * Whom an agent waits on, as `reader` hears it, who is already told why it waits (null: a service, which
 * judges its own readers). `organization` is the agents' owner, where that's one. A start held on a person
 * says to them alone which machine and why (githost/program#474); anyone else hears that it's held, and on
 * whom, or that it waits for room, which asks nothing of them. One held on the organization's own computer says so whole to them all: nobody's in particular (githost#763).
 * What the person asked for goes to them alone, whoever else hears the rest, and only where `words` says that the
 * reader reads what's said to an agent, which takes a full credential: a service gets none (githost/githost#1156).
 */
function asksHeardBy(
  asks: ListingAsks | null,
  reader: number | null,
  organization: number | null,
  words: boolean,
): ListingAsks | null {
  if (asks === null) return null;
  const heard =
    words && reader === asks.account ? asks : { ...asks, words: undefined };
  return !isHeldOn(asks.on) ||
    reader === null ||
    reader === asks.account ||
    asks.account === organization
    ? heard
    : {
        ...heard,
        thing: saysToAll(asks.thing) ? asks.thing : null,
        machine: null,
        machineName: null,
        lasts: undefined,
      };
}

/**
 * The window an agent is asleep in, as `reader` hears it, who is already told why it waits (null: a service, which
 * judges its own readers). Everyone hears whose computer it's on; what they call it is told to them alone, as
 * asksHeardBy does.
 */
const windowHeardBy = (
  window: ListingWindow | undefined,
  reader: number | null,
): ListingWindow | undefined =>
  window === undefined || reader === null || reader === window.account
    ? window
    : { account: window.account, computer: null };

/**
 * The computer an agent waits for, as `reader` hears it, who is already told why it waits (null: a service, which
 * judges its own readers). A person's own is named to them alone, as asksHeardBy does; an organization's, to
 * everyone. Where nobody has said whose it is, it's named to nobody.
 */
const offlineHeardBy = (
  offline: ListingOffline | null,
  reader: number | null,
  organization: number | null,
): ListingOffline | null =>
  offline === null ||
  reader === null ||
  (offline.account !== null &&
    (offline.account === reader || offline.account === organization))
    ? offline
    : { ...offline, computer: null };

/** Whether it waits for `reader` to do or answer something: not for room or a setup, on whoever's machine it is. */
const asksOf = (asks: ListingAsks | null, reader: number | null): boolean =>
  asks !== null &&
  asks.account === reader &&
  !(isHeldOn(asks.on) && asksNobody(asks.thing));

/** One agent as its owner's listing keeps it. */
interface ListingRow {
  readonly accountId: number;
  /** Its name, without the owner. */
  readonly login: string;
  readonly name: string;
  readonly createdAt: number | null;
  /** Its creator path (@githost/lib/creator-path): the tree's order and its cursor. */
  readonly path: string;
  /** How many of the owner's agents are above it. */
  readonly depth: number;
  /** Who made it: a person, or one of the owner's agents; null when its chain isn't known. */
  readonly creatorId: number | null;
  /** The person its chain starts from (null until its chain arrives). */
  readonly headId: number | null;
  /** How many live agents it made. */
  readonly created: number;
  readonly revokedAt: number | null;
  /** When it retired: status order alone lists those, with their last words. Null for a live one. */
  readonly retiredAt: number | null;
  readonly run: ListingRun;
  /**
   * Whom it can't go on without, by account id, and since when: its rest said so (`send`'s asks), and it's
   * between turns or asleep. Null otherwise; withheld, like its stop, from whoever isn't told why it waits.
   */
  readonly asks: ListingAsks | null;
  /**
   * Whom it asked has written back, and it hasn't gone on: it waits for them no more (`asks` is null).
   * Nothing says it's the answer. Withheld as `asks` is.
   */
  readonly wroteBack: ListingWroteBack | null;
  /** What its live session is on (`owner/name#12`), or the issue it was started on, while that start waits for a way to run (githost#1194); or null. */
  readonly goal: string | null;
  /** The goal it was set, with its claim and last call; null when none ever was. */
  readonly held: ListingHeldGoal | null;
  readonly stop: ListingStop | null;
  /** What stopped it that nobody chose, counted or not (a stop may stand on it as well). */
  readonly incident: ListingIncident | null;
  /**
   * The computer it's asleep on that's offline, by name, and since when, where nothing else holds it: it goes on when
   * the computer is back, or somewhere else, so nothing stopped it (`incident` is null). Withheld as `incident` is, and its name as offlineHeardBy says.
   */
  readonly offline: ListingOffline | null;
  /**
   * Asleep on something that may pass, which githost tries again by itself at `until`, or started with nothing to run
   * on yet (githost#1194): it hasn't stopped, so
   * `incident` is null. Absent where it isn't so, or isn't known. Withheld as `incident` is.
   */
  readonly trying?: ListingTrying | undefined;
  /**
   * Asleep in a window on somebody's own computer, which githost can't open: what's sent waits until Claude Code is
   * open and connected there. It may be open now and cut off, which githost can't tell (githost#167). Absent where it
   * isn't so, or isn't known. Withheld as `incident` is, and its computer's name from anyone but whose it is.
   */
  readonly window?: ListingWindow | undefined;
  readonly spend: ListingSpend | null;
  readonly choice: ListingChoice;
  /** Its machine; null while it has none. */
  readonly machine: ListingMachine | null;
  readonly status: ListingStatus | null;
  /** When its run, stop, spent budget, goal or readiness last changed. */
  readonly changedAt: number;
  /** When it last spoke: its newest status's time, or when it was made while it has none. */
  readonly saidAt: number;
  /** Suspended for a cause its owner can undo: a stop stands, or its budget is spent. */
  readonly readyForYou: boolean;
}

/** A message on a row: its text to MAX_SAID, and whether that cut it. */
interface ListingMessage {
  readonly at: number;
  readonly text: string;
  readonly cut: boolean;
}

/**
 * The reader's own conversation with a row's agent, and who else reads it. Only ever the reader's:
 * an owner of the organization outside the agent's chain has their own here, and nobody else's.
 */
interface ListingWithMe {
  /**
   * Everyone above the agent now, nearest first, as its home keeps it: who reads what it's sent. Null
   * where its home has none yet.
   */
  readonly chain: readonly number[] | null;
  /** The newest message the reader sent it, and when its session heard that; null when there's none. */
  readonly last:
    | (ListingMessage & {
        /** Null while it waits, and for one taken in by something other than a session. */
        readonly heardAt: number | null;
      })
    | null;
  /** The first message it sent the reader after that one. Nothing says it's an answer to it. */
  readonly next: ListingMessage | null;
  /**
   * Where it's waiting for the reader (`asks`), the newest message it sent them: what it asked. Null
   * where it isn't waiting for them, or sent them nothing. `id` is the message's, so an answer can say
   * which one it answers (githost#730).
   */
  readonly asked: (ListingMessage & { readonly id: string }) | null;
}

/** GET /agents/listing's question. */
interface ListingQuery {
  /**
   * `tree`: path order; `changed`: newest change first; `status`: the live ones, and the
   * retired that said something, the one that spoke last first; `incident`: those one incident counts;
   * `machine`: those with a machine, by id (a person's codespaces); `machine-ended`: those whose session has ended and
   * whose machine may still be on, the newest end first, on one page; `machine-off`: those whose session has ended and
   * whose machine is off, the last to go off first, on one page; `stopped`: the live ones that ran here,
   * or were stopped, and aren't at work, newest change first.
   */
  readonly sort:
    | "tree"
    | "changed"
    | "status"
    | "incident"
    | "machine"
    | "machine-ended"
    | "machine-off"
    | "stopped";
  /** The incident whose agents these are: `incident` order only, and required there. */
  readonly incident: Pick<ListingIncident, "cause" | "about"> | null;
  /** Those below this agent (by id or name), without it. Tree order only. */
  readonly below: number | string | null;
  /** Also what they all spent since then, a quarter hour's start: `spent`. Tree order only. */
  readonly spentSince?: number | undefined;
  /** Only those ready for their owner. Changed order only. */
  readonly ready: boolean;
  /** The live ones this agent (by id or name) made itself. Status and stopped order only. */
  readonly creator: number | string | null;
  /** Only machines last started for this repository, by id. Machine order only. */
  readonly repo: number | null;
  /** Since when their session ended, ms, at most ENDED_WITHIN_MS ago: `machine-ended` order only, and required there. */
  readonly endedSince?: number | undefined;
  /** Since when their machine is off, ms, at most ENDED_WITHIN_MS ago: `machine-off` order only, and required there. */
  readonly offSince?: number | undefined;
  /** Each row with the reader's own conversation with it (`withMe`). */
  readonly withMe: boolean;
  /** The previous page's `next`. */
  readonly after: string | null;
  readonly limit: number;
}

/** A row as GET /agents/listing answers it: its status and held goal only for a reader of the agent's. */
interface ListingListed extends Omit<ListingRow, "machine"> {
  /** Its machine, its repository null for one who doesn't read the agent's statuses. */
  readonly machine: ListingMachineListed | null;
  /** The reader may not read its newest status, so `status` null doesn't mean it said nothing. */
  readonly statusWithheld: boolean;
  /**
   * Withheld only because its words name another owner's repository, which a list doesn't ask: the
   * agent's own page does, and may show them.
   */
  readonly statusElsewhere: boolean;
  /**
   * The reader doesn't answer for it, so `held` and `spend` null say nothing: what it spends, its budget
   * and the goal it was set are for the agent, those above it and the owner's owners. `held` is null too for one
   * of them whose token doesn't read what an agent's words may be about: `heldWithheld` says so, and `goalWithheld` of a
   * goal in words.
   */
  readonly spendWithheld: boolean;
  /**
   * The reader isn't told the goal it was set, so `held` null says nothing: as `spendWithheld`, or their token doesn't
   * read such words. Whether or not it has one, and absent for whoever is told.
   */
  readonly heldWithheld?: true | undefined;
  /**
   * It can't run now, and that's all this reader is told: not whether someone stopped it, its budget
   * is spent or something went wrong, nor since when (`stop`, `incident` and `run` say nothing then).
   * False for whoever reads its statuses, whom those tell.
   */
  readonly unavailable: boolean;
  /** It's on something the reader may not know of, so `goal` null doesn't mean it's on nothing. */
  readonly goalWithheld: boolean;
  /**
   * An organization's agent whose chain starts from a person who's no longer a member: stopped. Said
   * only to whoever reads its statuses, as why it's stopped is.
   */
  readonly creatorLeft: boolean;
  /**
   * Whether the reader may call its goal done or not yet now, as auth's GoalOps.mayCall judges it from
   * the chain: over whoever set it, and over a call that still stands. False with no `held`.
   */
  readonly mayCall: boolean;
  /** Absent unless it was asked for. */
  readonly withMe?: ListingWithMe | undefined;
  /**
   * Of one stopped with its goal not done (`held.idleSince`), whether any agent below it is at work, and it needs nobody
   * meanwhile (githost#1130). Null where that can't be told. Said beside `withMe`, of the first TEAMS_LISTED on a page with anybody under them, and false for one with nobody; absent otherwise.
   */
  readonly teamWorks?: boolean | null | undefined;
  /**
   * The newest message the reader sent it, once it has read it: when it did, and when it first wrote to them after
   * that message (githost#981). Said of those a person leads, on Home; absent otherwise.
   */
  readonly heardYou?: ListingHeardYou | undefined;
  /**
   * The start of what the reader wrote to it last, where it rests on that with its goal not done (`held.answeredAt`): what
   * they said they'd do is quickest told by their own words (githost#1067). As stored, their @mention of it included.
   * Said as heardYou is; absent too where those words aren't here, as of a comment in another owner's repository.
   */
  readonly youWrote?: ListingYouWrote | undefined;
  /**
   * The start of what it last wrote to the reader, and when, where it stopped there with its goal not done (standing.ts
   * `wroteTo`): whether it needs them is quickest told by its own words (githost#1129). Said as heardYou is; absent where
   * those words aren't here, or where a comment names the reader only further down.
   */
  readonly wroteYou?: ListingWroteYou | undefined;
}

/** `cut`: it went on. */
interface ListingYouWrote {
  readonly text: string;
  readonly cut: boolean;
}

interface ListingWroteYou extends ListingYouWrote {
  readonly at: number;
  /** The issue or pull request it wrote that on, and which comment; null for a message. */
  readonly on: {
    /** `owner/name`. */
    readonly repo: string;
    readonly number: number;
    readonly isPull: boolean;
    readonly comment: number | null;
  } | null;
}

/** `wroteAt`: null where it hasn't sent them anything since. It may still have answered as its turn ended. */
interface ListingHeardYou {
  readonly at: number;
  readonly wroteAt: number | null;
}

/** GET /agents/listing's answer. */
interface ListingPage {
  readonly agents: readonly ListingListed[];
  /** The cursor for the next page; null: the last. */
  readonly next: string | null;
  /** With `creator`, how many live agents it made, on every page; null otherwise. */
  readonly total: number | null;
  /**
   * With `spentSince`, what everyone in the part of the tree asked for spent since then, on every page: retired
   * and deleted ones too, whom no row is of; and what each on this page spent of it itself. Absent for a reader who doesn't answer for them all.
   */
  readonly spent?: Spent.Since | undefined;
}

/** GET /agents/listing/rows's answer: the rows of the ids asked, in their order; one it holds no row of left out. */
interface ListingRows {
  readonly agents: readonly ListingListed[];
}

/** The most agents one POST /agents/startable asks about: as many hooks as a repository's mods have. */
const MAX_STARTABLE = 64;

/** A person or an agent, as a start names them. */
interface ListingStartableWho {
  readonly id: number;
  readonly kind: "user" | "agent";
}

/** POST /agents/startable's body: whether a mod `lander` put in place could start these agents now, told to `reader`. */
interface ListingStartableBody {
  /** Whoever put the mod in place, whose standing a mod's start takes. */
  readonly lander: ListingStartableWho;
  /** Who is told; null: no one githost knows, who is told nothing. */
  readonly reader: ListingStartableWho | null;
  readonly agents: readonly number[];
}

/**
 * How a mod's start of one agent would go now. `unseen`: the reader couldn't start it by hand, so
 * nothing more is said, the same whether it's stopped, retired or not here at all. `lander`: whoever
 * put the mod in place couldn't start it by hand. An agent lander's own switch to start agents
 * isn't judged here: auth asks it when a hook starts one.
 */
type ListingStartableState =
  | "could"
  | "unseen"
  | "lander"
  | "retired"
  | "stopped"
  | "unbudgeted"
  | "spent";

/** POST /agents/startable's answer: one state for each agent asked about, in the order asked. */
interface ListingStartableAnswer {
  readonly states: readonly ListingStartableState[];
}

/** The run of an agent whose reader is told only that it isn't available. */
const RUN_WITHHELD: ListingRun = {
  state: "none",
  since: null,
  session: null,
  resting: null,
  cause: null,
  last: null,
};

/** `run` for a reader: nothing of it where all they're told is that it isn't available, and what it waits on only where they're `told` why. */
function runTo(
  { rests, ...run }: ListingRun,
  told: boolean,
  unavailable: boolean,
): ListingRun {
  if (unavailable) return RUN_WITHHELD;
  return told && rests !== undefined ? { ...run, rests } : run;
}

const RESTS_ON = /^[a-z_]{1,32}$/;
const MAX_RESTS_ON = 16;
const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const field = (v: unknown, name: string): unknown =>
  Reflect.get(Object(v), name);

/** What `v` says an agent waits on, from its Account or its row; undefined where it doesn't say, or in a shape not known here. */
function restsOf(v: unknown): ListingRests | undefined {
  const on = field(v, "on");
  const until = field(v, "until") ?? null;
  if (
    !Array.isArray(on) ||
    on.length > MAX_RESTS_ON ||
    !on.every((k): k is string => typeof k === "string" && RESTS_ON.test(k)) ||
    !(until === null || isCount(until))
  )
    return undefined;
  const started = field(v, "started") ?? null;
  const by = field(v, "who");
  const who = isCount(by) ? { who: by } : {};
  if (started === null) return { on, until, started, ...who };
  const count = field(started, "count");
  const kind = field(started, "kind");
  const since = field(started, "since");
  return isCount(count) && count > 0
    ? {
        ...who,
        on,
        until,
        started: {
          count,
          kind:
            kind === "command" || kind === "helper" || kind === "watch"
              ? kind
              : null,
          since: isCount(since) ? since : null,
        },
      }
    : undefined;
}

/** What `v` says githost tries again by itself; undefined where it doesn't say, or in a shape or for a cause not known here. */
function tryingOf(v: unknown): ListingTrying | undefined {
  const cause = causeOfWire(field(v, "cause"));
  const since = field(v, "since");
  const until = field(v, "until");
  return cause !== null && isCount(since) && (until === null || isCount(until))
    ? { cause, since, until }
    : undefined;
}

/** Whether something holds it, whatever that is: a stop, a spent budget, a fault, a computer that's offline, or its creator having left. */
function isHeld(
  row: Pick<
    ListingListed,
    "stop" | "incident" | "offline" | "spend" | "creatorLeft"
  >,
): boolean {
  return (
    row.stop !== null ||
    row.incident !== null ||
    row.offline !== null ||
    row.creatorLeft ||
    (row.spend?.exhaustedAt ?? null) !== null
  );
}

/**
 * Whether an agent is at work, to whoever it answers to: starting, and not held on a machine or waiting for a place; in a
 * turn, and not on a question in its own session; or for LEFT_RUNNING_MS after a turn with a command or helper of its own
 * still running. For a page that has the rows already: ListingSql.teamOf asks the same of a team in SQL, and
 * listing.test.ts holds the two together (githost#1130).
 */
function atWork(
  a: {
    readonly run: Pick<ListingRun, "state" | "resting" | "rests">;
    readonly asks: Pick<ListingAsks, "on"> | null;
    readonly machine: Pick<ListingMachine, "state"> | null;
  },
  now: number,
): boolean {
  const { state, resting, rests } = a.run;
  const on = a.asks?.on ?? null;
  if (state === "starting")
    return (
      on !== "codespace" && on !== "computer" && a.machine?.state !== "Queued"
    );
  if (state !== "running" || on === "session") return false;
  if (resting === null) return true;
  const started = rests?.started ?? null;
  return (
    resting > now - LEFT_RUNNING_MS &&
    started !== null &&
    started.count > 0 &&
    started.kind !== "watch"
  );
}

export {
  asksHeardBy,
  atWork,
  stopUnsaid,
  windowHeardBy,
  offlineHeardBy,
  asksOf,
  isHeld,
  isHeldOn,
  isLiveRun,
  isRunState,
  restsOf,
  runTo,
  tryingOf,
};
export {
  ANSWERED_SCAN,
  ASKED_SCAN,
  WORDS_SCAN,
  FINISHED_SCAN,
  KEEPS_FINISHED_MS,
  LED_SCAN,
  LEFT_RUNNING_MS,
  QUIET_MS,
  RESTS_ON_WORD_MS,
  TEAM_LOOK,
  TEAMS_LISTED,
};
export {
  ENDED_WITHIN_MS,
  MAX_INCIDENTS,
  MAX_LED,
  MAX_TO_MERGE,
  TO_MERGE_MS,
  MAX_STILL,
  STILL_FOR_MS,
  STILL_MS,
  TO_MEND_MS,
  TO_MERGE_AT_REST_MS,
  MAX_GIVEN,
  MAX_PAGE,
  MAX_SAID,
  MAX_STARTABLE,
};
export type {
  ListingAway as Away,
  ListingAsks as Asks,
  ListingWroteBack as WroteBack,
  ListingChoice as Choice,
  ListingIncident as Incident,
  ListingIncidents as Incidents,
  ListingEvidence as Evidence,
  ListingGoal as Goal,
  ListingHeldGoal as HeldGoal,
  ListingGoalCall as GoalCall,
  ListingGoalClaim as GoalClaim,
  ListingGoalState as GoalState,
  ListingListed as Listed,
  ListingMachine as Machine,
  ListingMachineListed as MachineListed,
  ListingMessage as Message,
  ListingPage as Page,
  ListingQuery as Query,
  ListingRow as Row,
  ListingRows as Rows,
  ListingRests as Rests,
  ListingTrying as Trying,
  ListingOffline as Offline,
  ListingWindow as Window,
  ListingWindowKept as WindowKept,
  ListingRun as Run,
  ListingRunState as RunState,
  ListingSpend as Spend,
  ListingSpendTold as SpendTold,
  ListingHome as Home,
  ListingSaid as Said,
  ListingLed as Led,
  ListingOpened as Opened,
  ListingAskedFor as AskedFor,
  ListingPushed as Pushed,
  ListingStill as Still,
  ListingStillAll as StillAll,
  ListingToMerge as ToMerge,
  ListingUnasked as Unasked,
  ListingTeam as Team,
  ListingBudgets as Budgets,
  ListingNoLimit as NoLimit,
  ListingSpending as Spending,
  ListingStatus as Status,
  ListingStartableAnswer as StartableAnswer,
  ListingStartableBody as StartableBody,
  ListingStartableState as StartableState,
  ListingStartableWho as StartableWho,
  ListingStop as Stop,
  ListingHeardYou as HeardYou,
  ListingWroteYou as WroteYou,
  ListingYouWrote as YouWrote,
  ListingWithMe as WithMe,
};
