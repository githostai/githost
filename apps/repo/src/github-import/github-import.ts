// The github-import aspect's types: a GitHub repository's labels, milestones, issues and their comments,
// copied into a repository here that has none of its own (githost#605). Its pull requests, reviews and
// releases don't come yet; their numbers are kept free for them.
import type * as Repo from "../repo/repo.ts";
import type { List, Refusal } from "./github-read.ts";

/** The order it reads them in: what an issue names is there before it. */
const LISTS: readonly List[] = ["labels", "milestones", "issues", "comments"];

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
  | "pull-requests"
  | "pull-request-comments"
  | "assignees"
  | "reactions"
  /** An issue whose number something made here had taken. */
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
}

/** POST /github-import. */
interface GithubImportStart {
  readonly repository: string;
  readonly token?: string | undefined;
}

export type {
  GithubImportCounts as Counts,
  GithubImportMissed as Missed,
  GithubImportStart as Start,
  GithubImportStopped as Stopped,
  GithubImportView as View,
};
export { LISTS };
