// The github-import aspect's types: a GitHub repository's labels, milestones, issues and their comments,
// its pull requests with their line comments and reviews, and its releases, copied into a repository here that
// has no issues or pull requests of its own (githost#605).
import type * as Repo from "../repo/repo.ts";
import type { List, Refusal, SiteHost } from "./github-read.ts";

/**
 * The order it reads them in: what an issue names is there before it, and so is the pull request it's part of.
 * Releases name nothing here, and take a page or two. Reviews come last, since GitHub gives one pull request's at a time.
 */
const LISTS: readonly List[] = [
  "labels",
  "milestones",
  "pulls",
  "issues",
  "comments",
  "line-comments",
  "releases",
  "reviews",
];

/** The most pull requests still open on GitHub that a copy names, of those that didn't come. */
const MAX_ELSEWHERE = 100;

/** Why it stopped. It goes on from where it was once someone asks. */
type GithubImportStopped =
  | Refusal
  /** The repository here holds as much as a copy may bring it to. */
  | "full"
  /** GitHub answered with trouble of its own, again and again. */
  | "trouble"
  /** Whoever began it doesn't administer this repository now, or it's another owner's. */
  | "access"
  /** Someone stopped it. */
  | "asked";

/** What didn't come, by kind. */
type GithubImportMissed =
  /** All of them, in a copy made before they came. */
  | "pull-requests"
  /** Still open on GitHub, and their branches aren't here. */
  | "open-pull-requests"
  /** GitHub's commits of an open one that came: its branch is at another commit here. */
  | "other-commits"
  /** What was said on the ones that didn't come. */
  | "pull-request-comments"
  /** Attached to releases: they stay on GitHub, and each release links to its own. */
  | "release-files"
  /** Of releases that came: a release's tag isn't here. */
  | "tags"
  /** Releases nobody has published. */
  | "draft-releases"
  | "assignees"
  | "reactions"
  /** An issue whose number, or a release whose tag, something made here had taken. */
  | "taken"
  /** Comments whose issue isn't here: it was deleted, or its number was taken. */
  | "no-issue"
  /** What GitHub sent that githost couldn't read. */
  | "unread";

type GithubImportCounts<K extends string> = Readonly<
  Partial<Record<K, number>>
>;

interface GithubImportView {
  /** `owner/name` on github.com. */
  readonly repository: string;
  readonly state: "running" | "stopped" | "done";
  /** Who began it, or last had it go on: the account here that answers for the text being here. */
  readonly by: Repo.AccountId | null;
  readonly startedAt: Repo.Millis;
  readonly endedAt: Repo.Millis | null;
  /** What it's reading now, or was as it stopped. */
  readonly list: List;
  /** Until when GitHub asked it to wait. */
  readonly waitUntil: Repo.Millis | null;
  readonly stopped: GithubImportStopped | null;
  readonly came: GithubImportCounts<List>;
  readonly missed: GithubImportCounts<GithubImportMissed>;
  /**
   * Whether its pull requests were read; false for a copy that can go on for them. This and the two below are
   * missing from what a repository's object answers until it has the code that copies them.
   */
  readonly pulls?: boolean | undefined;
  /** Whether its releases were read; false, or missing, for a copy that can go on for them. */
  readonly releases?: boolean | undefined;
  /** How many pull requests' reviews were read, of those that came. */
  readonly reviewed?: number | undefined;
  /**
   * What puts its website online on GitHub's side, where GitHub's record of deployments says; missing where it doesn't,
   * and where it's private there and anybody may read it here.
   */
  readonly site?: GithubImportSite | undefined;
  /** Those still open on GitHub that didn't come: the first MAX_ELSEWHERE. */
  readonly elsewhere?: readonly GithubImportElsewhere[] | undefined;
}

/** What puts a repository's website online from GitHub, and when it last did. */
interface GithubImportSite {
  readonly host: SiteHost;
  readonly at: Repo.Millis;
  /** Whether the repository is private on GitHub; undefined where it didn't say. */
  readonly private?: boolean | undefined;
  /** Whether a mirror here passes changes on to it. Only its administrators are told; missing for anyone else. */
  readonly mirrored?: boolean | undefined;
}

/** As the repository's own answer has it, which reading its metadata opens: no pull request's title. */
type GithubImportStanding = Omit<GithubImportView, "elsewhere">;

interface GithubImportElsewhere {
  readonly number: number;
  readonly title: string;
}

/** POST /github-import. */
interface GithubImportStart {
  readonly repository: string;
  readonly token?: string | undefined;
}

export type {
  GithubImportCounts as Counts,
  GithubImportElsewhere as Elsewhere,
  GithubImportMissed as Missed,
  GithubImportSite as Site,
  GithubImportStanding as Standing,
  GithubImportStart as Start,
  GithubImportStopped as Stopped,
  GithubImportView as View,
};
export { LISTS, MAX_ELSEWHERE };
