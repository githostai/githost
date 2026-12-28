// The asked-for aspect's types: every goal the owner's agents were given, found by its words (githost#1126, #1127).
import type * as Listing from "../listing/listing.ts";

/** GET /agents/asked-for's question. */
interface Query {
  /** As typed. */
  readonly q: string;
  /** At most Listing.MAX_PAGE. */
  readonly limit: number;
  /** How many jobs from before each agent's present one to answer too: at most Listing.MAX_PAGE, 0 for none. */
  readonly earlier: number;
}

/**
 * Its answer: the agents whose goal has the words, of those whose goal the reader may read, whoever was asked last
 * first. Nothing in it, how many there are and their order included, depends on a goal they may not read.
 */
interface Found {
  readonly agents: readonly Listing.Listed[];
  readonly more: boolean;
  /** The goals whose row has only their start, whole, by account id: the words typed may be further on. */
  readonly whole: Readonly<Record<string, string>>;
  /** No goal they may read, earlier ones included where they're asked for, has every word: these have some, those with the most of them first. */
  readonly some?: true;
  /** Where they're asked for: goals the agents had before, those asked last first. */
  readonly earlier?: Earlier;
}

interface Earlier {
  readonly jobs: readonly Job[];
  readonly more: boolean;
}

/** How a goal stopped being its agent's. */
type Ended = "done" | "taken-away" | "replaced" | "retired";

/** A goal an agent had, as search answers it. */
interface Job {
  readonly accountId: number;
  readonly setAt: number;
  readonly setBy: number;
  /** The goal as it was asked. */
  readonly words: string;
  /** The title of the issue it is, where it's only that. */
  readonly title: string | null;
  readonly ended: Ended;
  /** Its agent has retired since. */
  readonly retired: boolean;
  readonly claim: Listing.GoalClaim | null;
  /** What was answered last. */
  readonly called: Listing.GoalCall | null;
  /** What the agent last said while it had this goal. */
  readonly said: { readonly at: number; readonly text: string } | null;
}

/** GET /agents/goals: what an agent last said during each goal it had that was set from `from` to `to`, where it said something. */
interface During {
  readonly said: readonly {
    readonly setAt: number;
    readonly at: number;
    readonly text: string;
  }[];
}

/** A goal the reader set that was called done, for Home (githost#1154). */
interface DoneJob {
  readonly accountId: number;
  readonly setAt: number;
  /** As it was asked, cut to a line's length. */
  readonly words: string;
  /** The issue it is, where it's only that. */
  readonly issue: OnIssue | null;
  /** When it was called done, by whoever did or by the merge that finished it. */
  readonly at: number;
  /** What showed it: the pull request that was merged, or else the first pull request or commit its agent gave, as `owner/name#n` or `owner/name@sha`. */
  readonly shown: {
    readonly kind: "pull_request" | "commit";
    readonly ref: string;
  } | null;
}

/** A goal the reader set that stopped being its agent's before it was done, for Home (githost#1130). */
interface LeftJob extends Pick<
  DoneJob,
  "accountId" | "setAt" | "words" | "issue"
> {
  readonly ended: Exclude<Ended, "done">;
  /** They gave its agent the goal that took this one's place, or retired it; absent where somebody else did, or nobody. */
  readonly byYou?: true | undefined;
  /** Its agent had said that it was done. */
  readonly claimed: boolean;
  /** What the agent last said while it had this goal. */
  readonly said: Job["said"];
}

/** What Home shows of them: the newest, and whether there are more. */
interface DoneJobs {
  readonly jobs: readonly DoneJob[];
  /** Those that ended without being done, set in the last week; absent for none. */
  readonly left?: readonly LeftJob[] | undefined;
  readonly more: boolean;
}

/** GET /agents/asked's question: which of its two lists, and the page of it from before `before`. */
interface OwnQuery {
  readonly list: "open" | "done";
  readonly before: Place;
  /** Not counting those the reader put aside themself, which come with the rest: up to four times as many are read. */
  readonly limit: number;
}

/** A place in one of those lists: a goal's id and, among those that are done, when it was; null where nobody knows. */
interface Place {
  readonly at: number | null;
  readonly id: number;
}

/** A goal the reader set, with what became of it. */
interface Own
  extends
    Omit<Job, "setBy" | "title" | "ended" | "retired">,
    Pick<LeftJob, "byYou">,
    Pick<DoneJob, "issue" | "shown"> {
  readonly place: Place;
  /** null: its agent is still on it, and is among `agents`. */
  readonly ended: Ended | null;
  /**
   * It isn't done, and there's nothing for the reader to find out or do: they put it aside themself, it was taken back, its
   * agent was revoked, or retired by nobody githost knows. Each would stand among what isn't done for good, and a hundred
   * of them hide the one that was forgotten. One that somebody else is known to have ended isn't: they may not know.
   */
  readonly aside?: true | undefined;
}

/** A page of what the reader asked for themselves (githost#1169). */
interface OwnPage {
  /** Fewer than asked for, or none, where some of those read aren't the reader's to see any more: `next` says whether it goes on. */
  readonly jobs: readonly Own[];
  /** The agents still on one of them, as every list has them, each with the reader's own conversation with it. */
  readonly agents: readonly Listing.Listed[];
  /**
   * On the first page of what isn't done: the agents whose start waits for the reader's own computer. What they asked for
   * as they started one is its goal only once it begins, and until then its row has how that begins (`asks.words`).
   */
  readonly starts: readonly Listing.Listed[];
  /** Where reading stopped, with more behind it; null: that was all. */
  readonly next: Place | null;
}

/** An issue as a goal names it: its owner's login in lower case. */
interface Named {
  readonly owner: string;
  readonly name: string;
  readonly number: number;
}

/** The issue a goal is, and its title as `reviews` has it. */
interface OnIssue {
  readonly repoId: number;
  readonly number: number;
  readonly title: string;
}

/** A goal as its agent's account tells it. */
interface Told {
  readonly setAt: number;
  readonly setBy: number;
  readonly words: string;
  readonly state: Listing.GoalState;
  readonly claim: Listing.GoalClaim | null;
  /** The last answer to this goal; null for none. */
  readonly called: Listing.GoalCall | null;
}

/**
 * PUT /agents/goals: every goal its account has that was set after `after` and by `until`. One kept here from between those
 * that isn't among them isn't so any more, and goes.
 */
interface ToldAgain {
  readonly accountId: number;
  readonly after: number;
  readonly until: number;
  readonly goals: readonly Told[];
}

/** The most goals one PUT /agents/goals carries. */
const MAX_TOLD = 50;

/** A goal as it's kept. */
interface Kept {
  readonly id: number;
  readonly accountId: number;
  readonly setAt: number;
  readonly setBy: number;
  readonly words: string;
  readonly repoId: number | null;
  readonly number: number | null;
  readonly title: string | null;
  readonly now: boolean;
  readonly state: Listing.GoalState;
  readonly claim: string | null;
  readonly called: string | null;
  readonly saidId: number | null;
}

export type {
  DoneJob,
  DoneJobs,
  During,
  Earlier,
  Ended,
  Found,
  Job,
  Kept,
  LeftJob,
  Named,
  OnIssue,
  Own,
  OwnPage,
  OwnQuery,
  Place,
  Query,
  Told,
  ToldAgain,
};
export { MAX_TOLD };
