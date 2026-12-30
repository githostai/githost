// The said aspect's contract: what agents said they were on that named this repository.
// A copy of the status each keeps at its home (tenant/status), here so that whoever reads the issues
// reads it with no call to anyone's home.
import type { MergeLeft } from "@githost/lib/merge-list";
import type * as Merge from "../merge/merge.ts";
import type * as Repo from "../repo/repo.ts";
import type { Issue, Removed } from "../tenant/status/status.ts";

/** A page, at most. */
const MAX_PAGE = 100;

/** The issue a status named here. */
interface SaidIssue {
  readonly number: number;
}

/** Which status: the agent's home (its owner) and the status's id there. */
interface SaidRef {
  readonly homeId: number;
  readonly statusId: number;
}

/** `POST /statuses`'s body: the status as its home kept it. The agent is the caller. */
interface SaidDef extends SaidRef {
  readonly at: number;
  readonly text: string;
  /** The first issue here that it names; null only where `first` is in another repository. */
  readonly issue: SaidIssue | null;
  /** The issue it names first, where that's in another repository; null where that's `issue`. */
  readonly first: Issue | null;
}

/** Who can read what was just said: those with a role here, and whoever else the setting lets. */
interface SaidReaders {
  readonly visibility: "public" | "private" | "internal";
  /**
   * Whoever reads the repository reads it, not only those with a role here: publicStatuses is on, here
   * and in every other repository its words name.
   */
  readonly open: boolean;
  /**
   * Whether those with a role here are shown it as things stand (said-names-ops.ts). False says only
   * that its words name a repository not everyone can read, or one that isn't there: never which.
   */
  readonly shown: boolean;
}

interface SaidVal extends SaidRef {
  readonly agentId: number;
  readonly at: number;
  /** Empty once removed. */
  readonly text: string;
  /** Null where it names this repository and no issue in it, or was removed before it arrived. */
  readonly issue: SaidIssue | null;
  /** As in SaidDef: whoever may be shown the status may know that repository, which is public. */
  readonly first: Issue | null;
  readonly removed: Removed | null;
}

/** Which statuses: those that named one issue, one agent's here, each agent's newest, or all. */
type SaidOf =
  | { readonly kind: "issue"; readonly number: number }
  | { readonly kind: "agent"; readonly agentId: number }
  | { readonly kind: "newest" }
  | { readonly kind: "all" };

interface SaidQuery {
  readonly of: SaidOf;
  /** The last page's `next`; null for the newest. */
  readonly before: number | null;
  /** 1–100. */
  readonly limit: number;
}

interface SaidList extends Repo.Withheld {
  /** Newest first. */
  readonly statuses: readonly SaidVal[];
  readonly next: number | null;
}

/** The most agents `GET /agents/now` answers, those who spoke last. */
const NOW_AGENTS = 100;

/** `GET /agents/now`: one for each agent, whoever spoke last first. Each issue is one here. */
interface SaidNow extends Repo.Withheld {
  readonly statuses: readonly SaidVal[];
}

/** The most issues one `GET /statuses/issues` names. */
const MAX_ISSUES = 100;

/** Of those a `GET /statuses/issues?since=` names, how many say what landed for them: the first. */
const MAX_LANDED = 30;
/** Pull requests, and commits, one of them looks at. */
const LANDED_LOOK = 50;

/** Of an issue's statuses, the newest looked at for one that names it first and wasn't taken back. */
const LAST_SAID_LOOK = 5;
/** Characters of it answered, at most. */
const LAST_SAID_TEXT = 400;

/** What landed for an issue since an instant: work on the default branch that names it. */
interface SaidLanded {
  readonly pulls: number;
  readonly commits: number;
  /** Where there's more than LANDED_LOOK of either to look at, so each count is at least that many. */
  readonly more: boolean;
  /**
   * The one of those pull requests to name: the one that closed the issue, or else the first merged. Absent where
   * none merged, and where the caller may not read pull requests.
   */
  readonly pull?:
    | { readonly number: number; readonly title: string }
    | undefined;
  /**
   * With no such pull request: the last thing an agent said it was doing for the issue, where that was since then: its
   * first paragraph, LAST_SAID_TEXT of it at most. Only for a caller with a role here who reads issues and pull requests,
   * and absent where those words name another repository: never an earlier one in its place.
   */
  readonly said?:
    | { readonly by: number; readonly at: number; readonly text: string }
    | undefined;
}

/** How many agents an issue somebody may close says have it as their goal: the one whose goal is being answered, and two more. */
const MAX_GOAL_OF = 3;

/** Of the pull requests a `GET /statuses/issues?leftSince=` names, how many say what's left to do, or that the caller asked for changes: the first of each. */
const MAX_LEFT = 30;

/** And how many that are approved or conflict say whether they can be merged now. */
const MAX_MERGE_STATES = 10;

/** An approved pull request, for asking its author to mend it, or bringing it up to date, from another page. */
interface SaidMergeOf {
  readonly head: string;
  /** Its name: "main". */
  readonly base: string;
  readonly wroteByYou?: number | undefined;
}

/** An issue or pull request a status named, as it stands now. */
interface SaidIssueNow {
  readonly issue: SaidIssue;
  readonly title: string;
  readonly isPull: boolean;
  readonly state: "open" | "closed" | "merged";
  /** When it was merged, or else closed; null while it's open. */
  readonly closedAt: number | null;
  /** Only of an open issue the caller may close, by their role or as its author. */
  readonly mayClose?: true | undefined;
  /**
   * Only where it was asked for, with `mayClose`, of the first MAX_LANDED: agents whose goal it is, at most MAX_GOAL_OF, where they answer to
   * the caller (goals-held.ts): closing it would close it under them. Absent where there's none to tell.
   */
  readonly goalOf?: readonly number[] | undefined;
  /** Only where it was asked for, of an issue. */
  readonly landed?: SaidLanded | undefined;
  /** Only where it was asked for, of a pull request merged since then: the caller merged it. */
  readonly mergedByYou?: boolean | undefined;
  /** Only where that was asked for, of an open pull request: when the caller asked for changes there, while that's their review of it. */
  readonly changesByYou?: number | undefined;
  /** Only where that was asked for, of an open pull request that's approved: whether its base's rules let it be merged now, and why not. */
  readonly mergeState?: Merge.MergeableState | undefined;
  /** Only where that was asked for, of an open pull request: the caller may merge there, by their role. Whether it can be merged now is `mergeState`'s. */
  readonly mayMerge?: true | undefined;
  /** With `mergeState`: the commit it's at, the branch it goes into, and when the caller last commented there, if they did. */
  readonly mergeOf?: SaidMergeOf | undefined;
  /**
   * Of one merged since then: what its description still leaves for whoever
   * merged it, as it reads now, where the caller is one the merged card shows it to (githost#1084).
   */
  readonly left?: MergeLeft | undefined;
}

export type {
  SaidIssueNow as IssueNow,
  SaidMergeOf as MergeOf,
  SaidLanded as Landed,
  SaidIssue as Issue,
  SaidRef as Ref,
  SaidDef as Def,
  SaidReaders as Readers,
  SaidVal as Val,
  SaidOf as Of,
  SaidQuery as Query,
  SaidList as List,
  SaidNow as Now,
};
export {
  LANDED_LOOK,
  LAST_SAID_LOOK,
  LAST_SAID_TEXT,
  MAX_GOAL_OF,
  MAX_ISSUES,
  MAX_LANDED,
  MAX_LEFT,
  MAX_MERGE_STATES,
  MAX_PAGE,
  NOW_AGENTS,
};
