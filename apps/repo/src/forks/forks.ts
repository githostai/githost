// The forks aspect's contract: a fork's creation from its parent's snapshot, the refs
// copy that pages the rest, and the parent's list of its direct forks. Objects aren't copied: a
// fork's packs table lists its parent's keys, and the network's ledger (NetworkDomain) says who
// borrows them.
import type * as Acts from "../acts/acts.ts";
import type { Principal } from "@githost/lib/claims";
import type * as Pulls from "../pulls/pulls.ts";
import type * as Repo from "../repo/repo.ts";
import {
  HEAD_GONE_STEP,
  MAX_ALLOWING,
  MAX_LENT_PACKS,
  MAX_REFS_PAGE,
} from "./forks-routes.ts";

/** Most forks one list page answers. */
const MAX_FORKS_PAGE = 100;

/** A ref as a snapshot carries it. */
interface ForkRef {
  readonly name: string;
  readonly oid: string;
  readonly peeled: string | null;
}

/** A pack a fork borrows: the parent's row, under the parent's (or an ancestor's) prefix. */
interface ForkPack {
  readonly key: string;
  readonly objects: number;
  readonly bytes: number;
  readonly duplicates: number;
  /** It may hold commits no ref of the lender's reaches (packs-sql.ts PackDef): nor then one of the borrower's. */
  readonly stray: boolean;
}

/** The parent's `POST /forks/snapshot` body: the fork RepoService has claimed. */
interface ForkSnapshotRequest {
  readonly fork: {
    readonly repoId: number;
    readonly ownerId: number;
    readonly name: string;
  };
  /** Copy the default branch only (GitHub's default_branch_only). */
  readonly defaultBranchOnly: boolean;
}

/** A page of the parent's refs (heads and tags), and its live packs as they stand. */
interface ForkRefsPage {
  readonly refs: readonly ForkRef[];
  /** The last ref name this page looked at: the next page starts after it. Null: no more. */
  readonly after: string | null;
  readonly packs: readonly ForkPack[];
}

/** The parent's answer: what the fork is constructed with. */
interface ForkSnapshot extends ForkRefsPage {
  readonly networkId: number;
  readonly parentId: number;
  readonly defaultBranch: string;
  readonly description: string | null;
  /** The parent's: a fork has its parent's visibility, and keeps it. */
  readonly visibility: Repo.Visibility;
}

/** What construction takes beside the repository's own definition (RepoService's fork). */
interface ForkInit {
  readonly networkId: number;
  readonly refs: readonly ForkRef[];
  readonly after: string | null;
  readonly packs: readonly ForkPack[];
}

/** POST /forks/lend's body: who borrows, in which network, and for what. */
interface ForkLoan {
  readonly base: number;
  readonly networkId: number;
  /** The borrower's: a loan to a repository more widely read than the lender is refused. */
  readonly visibility: Repo.Visibility;
  /** A branch a pull is opening from, which the lender records for its pushes (synchronize). */
  readonly track: string | null;
  /** A branch whose tip the loan answers too (merge-upstream). */
  readonly ref: string | null;
  /**
   * Whom the loan reads for: merge-upstream's caller, or a pull's author (who offered its head to
   * the base's readers). The lender lends only while they can read it here.
   */
  readonly reader: Acts.Def;
  /**
   * The reader's own claims when the loan reads for its caller now (merge-upstream, opening a pull
   * from a fork): the lender decides as them, token, grant version and chain included. Null for a
   * pull's author read later, who isn't the caller (the account's role as it stands, within what
   * `reader` was let do).
   */
  readonly caller: Principal | null;
}

/** An open pull request that lets its base's maintainers push to a branch of a fork. */
interface ForkAllowing {
  readonly number: number;
  readonly branch: string;
}

/** GET /forks/allowing's answer, newest first; `more`: there were more to look through. */
interface ForkAllowed {
  readonly pulls: readonly ForkAllowing[];
  readonly more: boolean;
}

/** The repository a loan is for: its id and its visibility, which the lender checks. */
interface ForkBorrower {
  readonly repoId: number;
  readonly visibility: Repo.Visibility;
}

/** POST /forks/lend's answer: the head's live pack keys, for one call's grant at the base. */
interface ForkLent {
  readonly keys: readonly string[];
  /** When the loan named a branch (`ref`): its tip here, or null when there's no such branch. */
  readonly tip?: Repo.Oid | null | undefined;
  /** When a pull opens or reopens from a branch (`track`): who last moved it there, for a pull that follows it. */
  readonly tipBy?: Acts.Told | undefined;
  /** When the loan named a branch: the packs whole, which a fork lists for good (merge-upstream). */
  readonly packs?: readonly ForkPack[] | undefined;
  /**
   * When a pull opens from a branch (`track`): whether its author may let the borrower's maintainers push
   * to it (can.ts throughPull): the borrower is this fork's parent, no organization owns the fork, and
   * the branch isn't its default one.
   */
  readonly takesMaintainers?: boolean | undefined;
}

/** POST /forks/maintained's body: may `caller` push to `branch` of `fork`, as a maintainer here. */
interface ForkMaintainedAsk {
  readonly fork: number;
  /** Its name under refs/heads/. */
  readonly branch: string;
  readonly caller: Principal;
}

/**
 * Its answer: the open pull request from that branch whose author lets this repository's maintainers push
 * to it, and the act that let them; null when there's none, or the caller isn't one.
 */
interface ForkMaintained {
  readonly pull: { readonly number: number; readonly act: Acts.Def } | null;
}

/** POST /forks/merge-upstream's answer: what moved the fork's branch to its parent's. */
interface ForkMergedUpstream {
  /**
   * "none": the branch already has the parent's. "fast-forward": it moved to the parent's tip.
   * "merge": it had diverged, and a merge commit of the two is its tip now.
   */
  readonly mergeType: "none" | "fast-forward" | "merge";
  readonly branch: string;
  readonly parentId: number;
}

/**
 * GET /forks/upstream's answer, in a fork: how its branch stands against the same branch of its
 * parent. `counts` is null where there's nothing to compare: the caller can't read the parent, is
 * signed out, or either side has no such branch.
 */
interface ForkStanding {
  readonly parentId: number;
  readonly branch: string;
  readonly counts: { readonly ahead: number; readonly behind: number } | null;
  /**
   * The branch's rule refuses the caller what a sync adds: it's locked, takes pull requests alone, or asks for
   * checks a commit made by the sync can't have passed. Absent where it doesn't.
   */
  readonly held?: true | undefined;
}

/** POST /forks/synchronized's body, from a head repository whose branch moved, to a base. */
interface ForkSynchronized {
  readonly head: number;
  readonly ref: string;
  readonly before: Repo.Oid;
  readonly after: Repo.Oid;
  readonly forced: boolean;
  /** Who pushed, as the head recorded them, and what set that off. */
  readonly act: Acts.Told;
  /** The comments on a pull of the base whose suggestions `after` holds, by the head's word. */
  readonly applies?: Pulls.Applies | undefined;
}

/** The most readers one POST /forks/readers asks about (the Tenant's MAX_ROLES_ACCOUNTS). */
const MAX_READERS = 64;

/**
 * POST /forks/readers's body: the accounts a base asks whether they read the head here, and
 * `branch`, the branch (its name under refs/heads/) whose push the base follows.
 */
interface ForkReadersBody {
  readonly readers: readonly Repo.Actor[];
  readonly branch?: string;
}

/**
 * Its answer: those of them who read it here now, and `branch`'s tip now (null when it's gone), so a
 * base never follows a push the branch has since moved past.
 */
interface ForkReadersAnswer {
  readonly readers: readonly Repo.AccountId[];
  readonly tip?: Repo.Oid | null;
}

/** Its answer: how many of the base's open pulls the branch heads (0: the head forgets the base). */
interface ForkSynchronizedAnswer {
  readonly open: number;
}

/** What a head repository tells a base of itself: deleted, or `live` again. */
interface ForkHeadGone {
  readonly head: number;
  readonly live: boolean;
  /** Its own event that did it: a base that heard a later one ignores this. */
  readonly seq: number;
  /** A deleted one's packs, but the base's own: what its pulls there are adopted from. */
  readonly packs: readonly ForkPack[];
  /** Who did it; null: not known. */
  readonly by: Repo.Actor | null;
  /** false: told as its parent only, with no pulls here to mark. Absent: a base. */
  readonly pulls?: false;
}

/** POST /forks/head-gone's answer: pulls marked now; `more` when the base has others to mark. */
interface ForkHeadGoneAnswer {
  readonly marked: number;
  readonly more: boolean;
}

/** A parent as a fork heard of it: deleted, restored since, or gone for good. */
type ForkParentStands = "deleted" | "restored" | "purged";

/** What becomes of a fork by its parent's deletion (migrations/forks/0011-with-parent.sql). */
type ForkFate = "stays" | "with" | "own";

/** What a fork last heard of its parent, and who had work open here as it went. */
interface ForkParentHeard {
  readonly seq: number;
  readonly stands: ForkParentStands;
  readonly fate: ForkFate;
  readonly people: readonly Repo.AccountId[];
}

/** What a repository that isn't public tells each of its forks as it's deleted, restored or purged. */
interface ForkParentTold {
  readonly parentId: number;
  /** Its owner and name, for the notices the fork's people get. */
  readonly ownerId: Repo.AccountId;
  readonly name: string;
  readonly stands: ForkParentStands;
  /** The telling's number (forks-ops.ts tellForks): a fork that heard a later one ignores this. */
  readonly seq: number;
  /** When a deleted one's window ends: its forks' windows end then too. */
  readonly until: number;
  /** Its organization, when that's what was deleted, restored or removed (githost/githost#862), not it alone. */
  readonly org?: ForkParentOrg | undefined;
}

/** The deleted organization a private fork goes with, and who deleted it, whom the fork's people can ask. */
interface ForkParentOrg {
  readonly id: Repo.AccountId;
  readonly by: Repo.AccountId | null;
}

/** POST /forks/owner-stands: a repository's organization was deleted, or restored, as its Tenant says. */
interface ForkOwnerStands {
  readonly org: Repo.AccountId;
  /** When, by auth's clock: one no newer than the last heard changes nothing. */
  readonly at: number;
  /** Null: restored. */
  readonly deletion: {
    readonly by: Repo.AccountId;
    readonly until: number;
  } | null;
}

/** POST /forks/parent-told's answer: whether the fork goes for good if its parent does. */
interface ForkParentToldAnswer {
  readonly goes: boolean;
}

/** GET /forks/going: the forks that go for good with a deleted repository, and who could read it. */
interface ForkGoing {
  /** The deleted repository's own, which a restore brings back. */
  readonly visibility: Repo.Visibility;
  readonly count: number;
  /** It has more forks than were looked through. */
  readonly more: boolean;
  /** The first few, by id. */
  readonly first: readonly number[];
}

/** One of a repository's direct forks, as its list answers. */
interface ForkVal {
  readonly repoId: number;
  readonly ownerId: number;
  readonly name: string;
  readonly visibility: Repo.Visibility;
  readonly createdAt: number;
}

/** What a repository knows of its forks, and of pulls elsewhere from its branches: carried over a recovery. */
interface ForkKnown {
  /** Its network (fork_network); null: none. */
  readonly network: number | null;
  /** Its direct forks, newest first. */
  readonly forks: readonly (ForkVal & {
    readonly madeBy: Repo.AccountId | null;
    readonly gone: boolean;
  })[];
  /** Its branches that head pulls elsewhere, each with a base; `tip` null: the branch is gone. */
  readonly heads: readonly {
    readonly ref: string;
    readonly base: number;
    readonly tip: Repo.Oid | null;
  }[];
  /** There were more than are carried. */
  readonly cut: boolean;
}

/** GET /forks's page, newest first; `next` is the cursor for the page after it, or null. */
interface ForkList {
  readonly forks: readonly ForkVal[];
  /** The caller owns this private repository, so it's told of every fork of it, those it can't open too. */
  readonly every: boolean;
  readonly next: string | null;
}

/** RepoService's `POST /forks` body. */
interface ForkCreateBody {
  readonly parent: { readonly id: number };
  readonly owner: { readonly id: number };
  readonly name: string;
  readonly defaultBranchOnly?: boolean | undefined;
}

/** RepoService's `POST /forks` answer: 202, the refs past the first page still copying. */
interface ForkCreated {
  readonly repoId: number;
  readonly name: string;
  readonly owner: { readonly id: number };
  readonly parentId: number;
  readonly networkId: number;
}

/** Who can read a repository of each visibility, as an order: a loan never goes up it. */
const REACH: Readonly<Record<Repo.Visibility, number>> = {
  private: 0,
  internal: 1,
  public: 2,
};

export type {
  ForkAllowed as Allowed,
  ForkAllowing as Allowing,
  ForkBorrower as Borrower,
  ForkKnown as Known,
  ForkFate as Fate,
  ForkGoing as Going,
  ForkParentHeard as ParentHeard,
  ForkParentStands as ParentStands,
  ForkParentOrg as ParentOrg,
  ForkParentTold as ParentTold,
  ForkOwnerStands as OwnerStands,
  ForkParentToldAnswer as ParentToldAnswer,
  ForkCreateBody as CreateBody,
  ForkCreated as Created,
  ForkInit as Init,
  ForkHeadGone as HeadGone,
  ForkHeadGoneAnswer as HeadGoneAnswer,
  ForkLent as Lent,
  ForkLoan as Loan,
  ForkMaintained as Maintained,
  ForkMaintainedAsk as MaintainedAsk,
  ForkMergedUpstream as MergedUpstream,
  ForkList as List,
  ForkPack as Pack,
  ForkReadersBody as ReadersBody,
  ForkReadersAnswer as ReadersAnswer,
  ForkRef as Ref,
  ForkRefsPage as RefsPage,
  ForkSnapshot as Snapshot,
  ForkSnapshotRequest as SnapshotRequest,
  ForkStanding as Standing,
  ForkSynchronized as Synchronized,
  ForkSynchronizedAnswer as SynchronizedAnswer,
  ForkVal as Val,
};
export {
  HEAD_GONE_STEP,
  MAX_ALLOWING,
  MAX_FORKS_PAGE,
  MAX_LENT_PACKS,
  MAX_READERS,
  MAX_REFS_PAGE,
  REACH,
};
