// An agent's sessions and the runners they run on (docs/api/runners.md) as the pages show them: their
// shapes and their words. lib/account/sessions.ts and runners.ts read and write them.
import type * as Session from "@githost/auth/session";
import type { CannotStart } from "@githost/lib/cannot-start";
import type { DeletedWith } from "@githost/lib/codespace-deleted";
import { leftOutCountOf } from "@githost/lib/inbound";
import * as Ending from "@githost/auth/ending";
import { onMachine } from "@githost/auth/machine";
import type * as Started from "@githost/auth/started";
import type { RanOn, RunsOnFrom } from "@githost/lib/agent-model";
import type {
  RemoteControlCause,
  RemoteControlLink,
} from "@githost/lib/remote-control";
import type { SessionSetup } from "@githost/lib/session-setup";
import { issuePath } from "./format";
import { usd, usdBudget, usdDown, usdExact, usdRow } from "./money";
import type { Goal } from "./goal";
import type { StartCause } from "./started";

export { usd, usdBudget, usdDown, usdExact, usdRow };
export { sessionWords } from "./session-words.ts";
export { ledgerChange, type LedgerEntry, type LedgerState } from "./ledger.ts";

export {
  GOAL_TEXT_MAX,
  goalInput,
  goalOfKey,
  goalWords,
  parseGoal,
  type Goal,
} from "./goal";

export type SessionState =
  | "starting"
  | "running"
  | "asleep"
  | "stopping"
  | "ended";
/** The agent's compact state: its live session's, `unheard` while nothing takes its deliveries, or `none`. */
export type CompactState =
  | "starting"
  | "running"
  | "unheard"
  | "asleep"
  | "stopping"
  | "none";

/** The comment or review that woke a session: what it was, on which issue or pull request, and where. */
/** One thing that woke a session, as its page says it: "a comment on ‹title›", "your message". */
export interface WokenCause {
  /** What it was, said first: "a comment on", "an assignment to", "your message". */
  words: string;
  /** What it was on, linked: its issue's or pull request's title, or `owner/name#number`; null for a message, whose words link. */
  title: string | null;
  /** Whether `title` is what someone wrote (shown quoted, so it can't read as githost's words), not a name. */
  quoted: boolean;
  href: string;
}

/** What woke a session: each cause the viewer reads, newest first, and how many there were in all. */
export interface WokenFrom {
  causes: WokenCause[];
  /** At least `causes.length`: those the viewer doesn't read are counted, not named. */
  count: number;
}

/** Why an asleep session isn't between turns (@githost/auth/ending): a refused turn, a limit, no funds. */
export type AsleepWhy = Pick<
  Ending.Ending,
  "cause" | "why" | "until" | "next" | "detail"
>;

/** A restart that failed, and left the agent in the session it had. */
export interface RestartFailed {
  readonly at: number;
  /** Its runner's own words, or githost's. */
  readonly why: string;
  readonly place: Ending.Place | null;
  /** The runner it was to start on, by id: its name is told only to whoever may see that computer. */
  readonly runner: string;
}

export interface AgentSession {
  id: string;
  agent: string;
  runner: string;
  harness: string;
  /** Where it runs, githost's own container or a person's computer; null where that isn't known. */
  place: Ending.Place | null;
  state: SessionState;
  since: number;
  startedAt: number;
  startedBy: string;
  /** What started it when nobody did by hand (a rule, an assignment); null for a start by hand. */
  cause: StartCause | null;
  goal: Goal | null;
  message: string | null;
  goalSetAt: number | null;
  goalSetBy: string | null;
  /** The session this one renewed. */
  renews: string | null;
  nativeId: string | null;
  workdir: string | null;
  endedAt: number | null;
  endedWhy: string | null;
  /** Why it isn't working, as a key of the causes table (auth's Session.stopCause); null where none was named. */
  stopCause: string | null;
  /** Its codespace was deleted, and what went with it (githost#860); null for any other. */
  deletedWith: DeletedWith | null;
  /** Who asked it to end (stop, renew, retire), where the API says. */
  endedBy: string | null;
  /** Running, but nothing has taken its deliveries since then. */
  unheardSince: number | null;
  /** Asleep with something against it: why, and what starts it again; null for a plain sleep. */
  asleepWhy: AsleepWhy | null;
  /**
   * Up, and Claude refused its last turn: why, and when (githost#915). It does nothing until something begins another
   * turn. Null for no such thing, or where its computer doesn't say.
   */
  refused: (AsleepWhy & { readonly at: number }) | null;
  /** Nothing it's sent reaches it, and a restart since that began failed: when, and what its computer said (githost#981). */
  restartFailed: RestartFailed | null;
  /**
   * Asleep again after a wake that took none of what waits for it, though nothing refused it: when githost wakes it
   * next. Null for any other sleep.
   */
  wokeUnread: number | null;
  /**
   * Starting, or asked awake, while as many of its owner's agents run as may at once: it starts when one of them
   * finishes or is stopped (auth's `queued`, cause `no-place`).
   */
  queued: boolean;
  /** Who last woke it from asleep (a comment's writer, whoever messaged it, or a wake by hand), and
   *  when; null when nobody has, or when it woke itself (githost on its behalf, its own watch answered). */
  wokenBy: string | null;
  wokenAt: number | null;
  /** What woke it, as the viewer reads it (lib/account/woken-from.ts wokenFromOf); null when that's
   *  nothing it names, or only its own act. */
  wokenFrom: WokenFrom | null;
  /** Why it's on githost, or another computer, rather than on its agent's own; null otherwise. */
  overflowed: Session.Overflow | null;
  /** The role it was started in, and the guide githost read for it, pinned to a commit. */
  role: Role | null;
  /** What its harness says it used, turn by turn (docs/api/runners.md "Usage"); null before a report. */
  usage: Usage | null;
  /** A start that resumes an earlier conversation: that session, whether it did, and why not. */
  resumes: string | null;
  resumed: boolean | null;
  freshWhy: string | null;
  /** What its runner kept of its work when it ended, repository by repository; null before an end. */
  kept: Kept[] | null;
  /** It runs under Remote Control: its runner has said its link. */
  remoteControl: boolean;
  /** What it runs on, and where each came from; null for a session from before githost chose. */
  model: string | null;
  effort: string | null;
  modelFrom: RunsOnFrom | null;
  effortFrom: RunsOnFrom | null;
  /** What its newest answer really ran on, which can differ (runs-on.ts `ranWords`); null until a turn has said. */
  ran: RanOn | null;
  /** Its claude.ai/code link, given only to the person whose Claude login it runs on; null otherwise. */
  remoteControlUrl: string | null;
  /** Whether the Claude app can reach it over that link; null while it isn't running, or its runner hasn't said. */
  remoteControlLink: RemoteControlLink | null;
  /**
   * A question Claude Code has open in it, such as whether it may run a command (githost#760); null for none.
   * `for`, its kind, only for the person who may answer it. Asleep, it's one nobody answered in time.
   */
  asking: { readonly for: string | null; readonly since: number } | null;
  /** How the setup its repository asks for went on its machine; null for nothing to say. */
  setup: SessionSetup | null;
}

/** One repository's work at a session's end, as its runner kept it (or couldn't). */
export interface Kept {
  /** The repository's folder, relative to the agent's. */
  folder: string;
  /** The repository on githost, owner/name, where the runner said. */
  repository: string | null;
  /** The ended branch it was pushed to, and its commit; null when nothing was pushed. */
  ref: string | null;
  sha: string | null;
  /** Not kept: nothing to keep, skipped or failed; null when kept. */
  result: "nothing" | "skipped" | "failed" | null;
  notes: string[];
  /** How many of its files weren't saved with the rest, and are only in the agent's folder. */
  leftOut: number;
}

/** A kept entry from the API (`kept` on a session), or null when it isn't one. */
export function keptOf(v: unknown): Kept | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.repo !== "string") return null;
  const result =
    o.result === "nothing" || o.result === "skipped" || o.result === "failed"
      ? o.result
      : null;
  return {
    folder: o.repo,
    repository: str(o.repository),
    ref: str(o.ref),
    sha: str(o.sha),
    result,
    notes: Array.isArray(o.notes)
      ? o.notes.filter((n): n is string => typeof n === "string")
      : [],
    leftOut: leftOutCountOf(o.leftOut) ?? 0,
  };
}

/** A session's kept work from the API: null when it has none to say. */
export function keptListOf(v: unknown): Kept[] | null {
  if (!Array.isArray(v)) return null;
  return v.flatMap((k) => {
    const one = keptOf(k);
    return one === null ? [] : [one];
  });
}

/** What happened to one repository's work, in a few words, beside its branch when it has one. */
export function keptWords(k: Kept): string {
  if (k.result === "nothing")
    return k.leftOut === 0
      ? "nothing to keep: all of it was pushed"
      : "nothing kept";
  if (k.result === "skipped") return "not kept";
  // Its branch was never made, so it isn't named: the notes say where the work is instead.
  if (k.result === "failed") return "couldn't be saved to githost";
  return "kept on";
}

export interface Role {
  role: string;
  /** The program's repository, owner/name. */
  program: string;
  commit: string;
  /** The files the guide was read from, the role's own first. */
  files: string[];
}

/** Token sums by model. */
export interface Usage {
  /** The latest turn's state: working, or idle (waiting for its next message). */
  activity: "working" | "idle" | null;
  activitySince: number | null;
  reportedAt: number | null;
  /** Resting with something of its own still going (a background task or a wake it set, githost#470); null otherwise. */
  waits: "started" | null;
  /** What it started that still runs, where its plugin counted it (how many, and which kind). */
  started: Started.Started | null;
  /** When it said it wakes itself, while it waits on something it started; null otherwise. */
  wakeAt: number | null;
  models: {
    model: string;
    /** Read afresh or written to the cache: input's price and up. */
    uncached: number;
    /** Read from the cache. */
    cached: number;
    output: number;
  }[];
}

export interface Compact {
  state: CompactState;
  since: number | null;
  session: string | null;
}

/**
 * An agent's budget (docs/api/runners.md "Budgets"), in notional US dollars priced from what its
 * sessions reported: githost bills nobody for it. `budget` null: it has none, and may spend freely.
 */
export interface Budget {
  budget: number | null;
  spent: number;
  /** What it handed down to the agents it made. */
  allotted: number;
  headroom: number | null;
  exhausted: boolean;
  exhaustedAt: number | null;
  /** Models it couldn't price, priced at the dearest it knows. */
  unpriced: string[];
  /** Running low, as auth calls it (Budget.View's lowAt), and what an hour of its work costs; null: it isn't, or the page didn't ask. */
  low: { perHour: number } | null;
  /** What of `spent` was other agents', which spent it from this budget; 0: none, or the page didn't ask. */
  spentBelow: number;
  /**
   * What every agent below it spent in the days Its team counts, whichever budget it came from; `since`: when counting
   * began, where that's later. Null: the page didn't ask, or its owner's home couldn't say.
   */
  below: { spent: number; since: number | null } | null;
  /** What its agents haven't spent is being taken back to it, and its number isn't set yet (githost#1139). */
  gathering?: Gathering | undefined;
  /** What that number was set without, since it couldn't be taken back; absent when nothing. */
  gatheredWithout?: GatheredWithout | undefined;
}

/** Money a team's one number was set without: it may still be spent on top. */
export interface GatheredWithout {
  /** In dollars, and of how many agents. */
  readonly usd: number;
  readonly agents: number;
  /** One of them, by login; null where nobody has a name for it. */
  readonly login: string | null;
}

/** How far taking back what everyone under an agent hasn't spent has got. */
export interface Gathering {
  /** What they may spend in all once it's done, in dollars. */
  readonly more: number;
  /** Whoever pressed, by login. */
  readonly by: string;
  /** Agents found so far, and how many of them still have something to give back. */
  readonly agents: number;
  readonly waiting: number;
  /** How many keep a budget of their own. */
  readonly kept: number;
  /** The first of those that haven't answered, by login; one nobody has a name for is left out. */
  readonly silent: readonly string[];
}

/**
 * A budget in words, the same everywhere: "$12.40 spent of $50.00", then what's left ("$37.60
 * left") or, as turns overshoot, what's over ("$0.37 over"). Handed down counts as gone.
 */
export function budgetWords(b: Budget): {
  spent: string;
  rest: string;
  over: boolean;
} {
  const total = b.budget ?? 0;
  const gone = b.spent + b.allotted;
  const over = gone > total;
  return {
    spent: `${usdDown(b.spent)} spent of ${usdBudget(total)}`,
    rest: over
      ? `${usd(gone - total)} over`
      : `${usdDown(b.headroom ?? total - gone)} left`,
    over,
  };
}

const str = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : null;

/**
 * Asleep on a person's own machine, which it runs on through githost's plugin: Claude Code isn't open
 * there, and githost can't start it. Nothing wakes it, so no page offers to, and what's sent to it waits.
 */
export const closedThere = (
  s: Pick<AgentSession, "state" | "runner"> | undefined,
): boolean => s?.state === "asleep" && onMachine(s.runner);

/** What signing in to Claude where the session runs mends; starting it again doesn't. */
const SIGN_IN: ReadonlySet<RemoteControlCause> = new Set([
  "signed-out",
  "other-account",
  "no-login",
]);

/** Why the Claude app can't reach a running session, and since when, in a sentence without its end; null where it can. */
export function linkDown(s: Pick<AgentSession, "remoteControlLink">): {
  readonly why: string;
  readonly since: number;
  readonly signIn: boolean;
} | null {
  const link = s.remoteControlLink;
  if (link === null || link.live) return null;
  const signIn = SIGN_IN.has(link.cause);
  return {
    why: signIn
      ? "The Claude app can't reach it: Claude Code there isn't signed in to your Claude account"
      : "The Claude app can't reach it",
    since: link.since,
    signIn,
  };
}

/** A Remote Control link as Claude Code prints it, or null: nothing else becomes a link on the page. */
export function remoteControlUrlOf(v: unknown): string | null {
  return typeof v === "string" &&
    /^https:\/\/claude\.ai\/code\/[A-Za-z0-9_-]{1,200}$/.test(v)
    ? v
    : null;
}

/** "1.2 M", "50 k", "312": a token count as a person reads it. */
export function tokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)} k`;
  return String(n);
}

/** Use in words, by what it costs: "180 k tokens in, 6.1 M from the cache, 50 k out". */
export function usageWords(
  used: readonly { uncached: number; cached: number; output: number }[],
): string {
  const sum = (k: "uncached" | "cached" | "output") =>
    used.reduce((a, m) => a + m[k], 0);
  return `${tokens(sum("uncached"))} tokens in, ${tokens(sum("cached"))} from the cache, ${tokens(sum("output"))} out`;
}

/** What a runner is, in a person's words. */
export const RUNNER_KIND: Readonly<Record<string, string>> = {
  local: "Computer",
  container: "Machine on githost",
};

/** Runners (the owner's: a person's or an organization's). */
export interface Runner {
  id: string;
  name: string;
  /** What githost-runner there calls it, where its owner gave it another name; null where that's its name. */
  callsItself: string | null;
  kind: string;
  capacity: number;
  owner: string;
  createdAt: number | null;
  createdBy: string | null;
  lastUsedAt: number | null;
  /** Whether githost can reach it now. */
  online: boolean;
  /** The detail's: when it last reported. */
  seenAt: number | null;
  diskFree: number | null;
  /** What stands on it, as githostd last said it, a sentence each: a permission mode it replaced, say. */
  conditions: string[];
  /** Whether Claude Code is signed in there, as it last said; null: it hasn't. */
  claudeSignedIn: boolean | null;
  /** What stops every agent from starting there, as it last said; null: nothing it knows of, or it hasn't said. */
  cannotStart: CannotStart | null;
  /** What it runs, as githost-runner last reported it: null where it hasn't said. */
  runnerVersion: string | null;
  runnerInstalledVersion: string | null;
  claudeCodeVersion: string | null;
  sessions: {
    id: string;
    agentId: number;
    agent: string;
    state: string;
    since: number | null;
    why: string | null;
  }[];
  folders: { agent: string; bytes: number; at: number | null }[];
  jobs: {
    id: string;
    kind: string;
    agent: string;
    session: string | null;
    state: string;
    tries: number;
    createdAt: number | null;
    doneAt: number | null;
    error: string | null;
  }[];
}

/** Where a goal's issue is; null for one in words alone, which has no page. */
export const goalHref = (g: Goal): string | null =>
  "repo" in g ? issuePath(g.repo, g.number) : null;

/** What an agent spent on each goal, in dollars, as its Sessions tab lists it. */
export interface GoalSpend {
  goal: Goal;
  spent: number;
  lastAt: number;
}

/**
 * The state a session shows: an ended one that never started reads "failed to start"; a live one
 * whose agent has spent its budget, "exhausted" (it waits for funds, the cause a supervisor acts
 * on); a running one nothing hears, "unheard".
 */
export function shownState(s: AgentSession, budget?: Budget | null): string {
  if (s.state === "ended" && s.endedWhy?.startsWith("failed") === true)
    return "failed";
  if (
    budget?.exhausted === true &&
    (s.state === "running" || s.state === "asleep" || s.state === "starting")
  )
    return "exhausted";
  if (s.state === "running" && s.unheardSince !== null) return "unheard";
  return s.state;
}

/**
 * Where it ran, after "on": githost, its computer by the name the viewer may read, or a computer; a session somebody
 * runs in their own Claude Code is on no computer that's registered. Never an id.
 */
export function ranOn(s: AgentSession, runner: string | null): string {
  if (s.place === "githost") return "githost";
  if (runner !== null) return runner;
  if (onMachine(s.runner)) return "a person's own computer";
  if (s.place === "codespace") return "a codespace";
  return s.place === "computer" ? "a computer" : "its machine";
}

/**
 * How it ended, in a person's words (@githost/auth/ending): "Ended by ines", "Lost contact with
 * its codespace", "Couldn't fetch its repository". Never the runner's text: that's `endedDetail`.
 * `renewedBy`: who started the session that renewed it (its newer session's started_by). `viewer`:
 * who's reading, told as "you" where they ended or renewed it, as "started by you" is.
 */
export function endedWords(
  s: AgentSession,
  renewedBy: string | null,
  viewer?: string,
): string {
  const you = (l: string | null): string | null =>
    l !== null && l === viewer ? "you" : l;
  const why =
    Ending.endedOf(
      s.endedWhy,
      you(s.endedBy),
      you(renewedBy),
      s.place,
      s.stopCause,
    )?.why ?? "ended";
  return why.charAt(0).toUpperCase() + why.slice(1);
}

/** Bytes in words: "182 GB", "412 MB". */
export function bytesWords(n: number): string {
  const u = ["bytes", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1000 && i < u.length - 1) {
    v /= 1000;
    i++;
  }
  return i === 0
    ? `${n} bytes`
    : `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")} ${u[i]}`;
}

/** What its machine said of how it ended, for whoever asks; null when it said nothing more. */
export function endedDetail(s: AgentSession): string | null {
  if (s.state !== "ended") return null;
  return (
    Ending.endedOf(s.endedWhy, s.endedBy, null, s.place, s.stopCause)?.detail ??
    null
  );
}
