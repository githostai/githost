// The github-import aspect's types: a GitHub repository's labels, milestones, issues and their comments,
// its pull requests with their line comments and reviews, and its releases, copied into a repository here that
// has no issues or pull requests of its own (githost#605).
import type * as Repo from "../repo/repo.ts";
import type { List, Refusal, SiteHost } from "./github-read.ts";

/** What it reads: GitHub's lists, and which threads of a pull request's line comments were resolved (github-threads-ops.ts). */
type GithubImportList = List | "threads";

/**
 * The order it reads them in: what an issue names is there before it, and so is the pull request it's part of.
 * Releases name nothing here, and take a page or two. Reviews come last, since GitHub gives one pull request's at a time.
 */
const LISTS: readonly GithubImportList[] = [
  "labels",
  "milestones",
  "pulls",
  "issues",
  "comments",
  "line-comments",
  "threads",
  "releases",
  "reviews",
];

/** What a copy reads after `list`: which threads were resolved is told only to a token. */
function listAfter(list: "threads", hasToken: boolean): GithubImportList;
function listAfter(
  list: GithubImportList,
  hasToken: boolean,
): GithubImportList | undefined;
function listAfter(
  list: GithubImportList,
  hasToken: boolean,
): GithubImportList | undefined {
  const next = LISTS[LISTS.indexOf(list) + 1];
  return next === "threads" && !hasToken ? listAfter(next, hasToken) : next;
}

/** Counts by kind, as a row keeps them: our own JSON, read back as written. */
const countsOf = <K extends string>(text: string): GithubImportCounts<K> =>
  JSON.parse(text) as GithubImportCounts<K>;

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
  | "asked"
  /** The code is larger than a repository here can be: by GitHub's word at the start, or as it arrived. */
  | "code-too-large"
  /** Whoever pays for the repository has no room left for it. */
  | "no-room"
  /** The code took longer than a fetch may. */
  | "too-long"
  /** It has more branches and tags than githost takes: `code.refs` says how many. */
  | "too-many-refs"
  /** A push of the same would be refused: `code.refused` says for what. */
  | "code-refused";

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
  /** Conversations on lines, where GitHub didn't say whether they were resolved to a copy that asked. */
  | "threads"
  /** What GitHub sent that githost couldn't read. */
  | "unread";

type GithubImportCounts<K extends string> = Readonly<
  Partial<Record<K, number>>
>;

/**
 * The code: every branch and tag, fetched before anything that hangs on them, so that a pull request open on GitHub finds
 * its branches here. Its refs land all at once or not at all: until `state` is "here", none of it is (githost#1180).
 */
interface GithubImportCode {
  /** "coming" while the copy runs and it isn't here; "missing" once a copy stopped without it. */
  readonly state: "coming" | "here" | "missing";
  /** What's being done, or was as it stopped. */
  readonly step: "asking" | "fetching" | "checking";
  /** Git's own count, as GitHub gave it, and how many of them have arrived; missing until GitHub has said. */
  readonly objects?:
    | { readonly arrived: number; readonly of: number }
    | undefined;
  /** Bytes that have arrived. */
  readonly bytes: number;
  /** When the fetch last said anything: silence is shown as silence. */
  readonly heardAt: Repo.Millis;
  /** What a push of the same would be refused for, in a sentence. */
  readonly refused?: string | undefined;
  /** How many branches and tags it has, where that's too many. */
  readonly refs?: number | undefined;
  /** As many projects as one account may have on their way are: this one's turn comes after one of them. */
  readonly inLine?: true | undefined;
  /** Only once it's here. */
  readonly here?: GithubImportCodeHere | undefined;
}

/**
 * What came of the code. It's written only after the refs here were compared with GitHub's list and each was at the
 * commit GitHub had: somebody may delete the original on the strength of it.
 */
interface GithubImportCodeHere {
  /** When GitHub gave its list of branches and tags. What's pushed there later isn't here. */
  readonly listedAt: Repo.Millis;
  readonly branches: number;
  readonly tags: number;
  /** Files kept in Git LFS whose bytes stayed on GitHub, and their size together; missing where nobody looked. */
  readonly largeFiles?:
    | { readonly count: number; readonly bytes: number }
    | undefined;
  /** Folders that are another repository (submodules), on the default branch; missing where nobody looked. */
  readonly submodules?: number | undefined;
  /** Whether it has workflows, which came and don't run until something changes here. */
  readonly workflows?: boolean | undefined;
}

/** What the project has on GitHub that a copy never brings, where GitHub says: missing, or a field missing, where it didn't. */
interface GithubImportOnlyThere {
  /** Its wiki has pages; `unsure`: it's turned on there, and whether it has any couldn't be seen. */
  readonly wiki?: boolean | "unsure" | undefined;
  readonly discussions?: boolean | undefined;
  /** How many of its branches are protected; 100 stands for that many or more. */
  readonly protectedBranches?: number | undefined;
}

/** Why closed pull requests' commits, or the rest of them, stayed on GitHub. */
type GithubImportCommitsLeft =
  /** Whoever pays for the repository has no spare room for them: they would take it past 80% of its plan's storage. */
  | "no-room"
  /** With them, the repository would be larger than githost opens. */
  | "too-large"
  /** GitHub, or githost, had trouble again and again. */
  | "trouble"
  /** Somebody has had a commit removed here for good, and one of them could bring it back. */
  | "removal"
  /** Too many of them hold something that can't be taken here. */
  | "refused";

/**
 * The commits of pull requests closed or merged on GitHub (githost#1025). Each that didn't come goes on linking to its
 * changes there.
 */
interface GithubImportCommits {
  /** "missing" once it gave up on the rest, which may be all of them. */
  readonly state: "coming" | "here" | "missing";
  /** How many pull requests have their commits here because of the copy, and how many were left without. */
  readonly came: number;
  readonly left: number;
  /** What they take, of the owner's storage. */
  readonly bytes: number;
  readonly why?: GithubImportCommitsLeft | undefined;
}

/** Why a file kept in Git LFS stayed on GitHub. */
type GithubImportFilesLeft =
  /** GitHub doesn't have it. */
  | "gone"
  /** Larger than githost takes. */
  | "too-large"
  /** Past as many as the engine names. */
  | "too-many"
  /** GitHub refused it, and didn't say why. */
  | "refused"
  /** GitHub said that its owner's allowance for these is used up. */
  | "allowance"
  /** Whoever pays for the repository has no room left for it. */
  | "no-room"
  /** It broke off, or GitHub had trouble, again and again. */
  | "trouble";

interface GithubImportTally {
  readonly files: number;
  readonly bytes: number;
  readonly came: number;
  readonly cameBytes: number;
}

/**
 * The files GitHub keeps in Git LFS, which the code only points to (githost#1193). They come after the code: those the
 * default branch shows today, and the older ones, which only an earlier commit or another branch has, once somebody asks.
 */
interface GithubImportFiles {
  /** "missing" once it's over and some of those asked for didn't come. */
  readonly state: "coming" | "here" | "missing";
  readonly today: GithubImportTally;
  readonly older: GithubImportTally & { readonly wanted: boolean };
  /** When the step under way began; missing between steps. */
  readonly stepAt?: Repo.Millis | undefined;
  /** How many didn't come, for each reason. */
  readonly left: Readonly<
    Partial<
      Record<
        GithubImportFilesLeft,
        { readonly today: number; readonly older: number }
      >
    >
  >;
  /** Where the default branch has the first few that didn't come; none for somebody who may not read the code. */
  readonly names: readonly string[];
}

interface GithubImportView {
  /** `owner/name` on github.com. */
  readonly repository: string;
  readonly state: "running" | "stopped" | "done";
  /** Who began it, or last had it go on: the account here that answers for the text being here. */
  readonly by: Repo.AccountId | null;
  readonly startedAt: Repo.Millis;
  readonly endedAt: Repo.Millis | null;
  /** What it's reading now, or was as it stopped. */
  readonly list: GithubImportList;
  /** Until when GitHub asked it to wait. */
  readonly waitUntil: Repo.Millis | null;
  readonly stopped: GithubImportStopped | null;
  /** `threads`: how many were resolved there, 0 included; missing where GitHub wasn't asked, or not yet. */
  readonly came: GithubImportCounts<GithubImportList>;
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
  /** The code; missing for a copy into a repository that had its own. */
  readonly code?: GithubImportCode | undefined;
  /** Missing in a copy made before they came, and until it gets to them. */
  readonly commits?: GithubImportCommits | undefined;
  /** Missing where the project has none, and in a copy made before they came. */
  readonly files?: GithubImportFiles | undefined;
  readonly onlyThere?: GithubImportOnlyThere | undefined;
  /** Whether it's private on GitHub, for administrators and whoever began it; missing where that isn't known. */
  readonly private?: boolean | undefined;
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
  /** Bring the files in Git LFS that only older commits or other branches use, too. */
  readonly older?: boolean | undefined;
}

/** What the engine's door to GitHub is told (apps/engine github-door.ts Answer). */
type GithubImportDoor =
  | { readonly may: false }
  | {
      readonly may: true;
      /** `owner/name`. */
      readonly repository: string;
      /** The person's token, sealed to the door for this fetch alone; null: they gave none. */
      readonly box: string | null;
    };

export type {
  GithubImportList as List,
  GithubImportDoor as Door,
  GithubImportCode as Code,
  GithubImportCodeHere as CodeHere,
  GithubImportCommits as Commits,
  GithubImportCommitsLeft as CommitsLeft,
  GithubImportCounts as Counts,
  GithubImportElsewhere as Elsewhere,
  GithubImportFiles as Files,
  GithubImportFilesLeft as FilesLeft,
  GithubImportMissed as Missed,
  GithubImportOnlyThere as OnlyThere,
  GithubImportSite as Site,
  GithubImportStanding as Standing,
  GithubImportStart as Start,
  GithubImportStopped as Stopped,
  GithubImportView as View,
};
export { countsOf, listAfter, LISTS, MAX_ELSEWHERE };
