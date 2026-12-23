// A copy from GitHub in words: what came, what didn't and why, and why one stopped.
import type * as GithubImport from "@githost/repo/github-import";

const NUMBER = new Intl.NumberFormat("en-US");

/** "1 issue", "1,319 issues". */
export const count = (n: number, one: string, many = one + "s"): string =>
  `${NUMBER.format(n)} ${n === 1 ? one : many}`;

type List = GithubImport.View["list"];

const CAME: Readonly<Record<List, readonly [string, string]>> = {
  issues: ["issue", "issues"],
  comments: ["comment", "comments"],
  labels: ["label", "labels"],
  milestones: ["milestone", "milestones"],
};

/** What came, the most telling first, leaving out what there was none of. */
export const cameWords = (came: GithubImport.View["came"]): readonly string[] =>
  (["issues", "comments", "labels", "milestones"] as const).flatMap((list) => {
    const n = came[list] ?? 0;
    return n === 0 ? [] : [count(n, ...CAME[list])];
  });

/** What it's reading now: "Reading comments". */
export const readingWords = (list: List): string => `Reading ${CAME[list][1]}`;

/** Something that didn't come: how much of it, and why. */
export interface Missed {
  readonly what: string;
  readonly why: string;
}

const MISSED: Readonly<
  Record<GithubImport.Missed, readonly [one: string, many: string, why: string]>
> = {
  "pull-requests": [
    "pull request",
    "pull requests",
    "githost can't copy these yet, or their reviews. Their numbers are kept for them.",
  ],
  "pull-request-comments": [
    "comment on a pull request",
    "comments on pull requests",
    "They belong with the pull requests, which didn't come.",
  ],
  "no-issue": [
    "comment without its issue",
    "comments without their issues",
    "The issue was deleted on GitHub, or didn't come.",
  ],
  taken: [
    "issue or milestone",
    "issues or milestones",
    "Something made here had the number or the title first.",
  ],
  unread: [
    "thing githost couldn't read",
    "things githost couldn't read",
    "GitHub's answer was missing a number, an author's id or a date.",
  ],
  assignees: [
    "assignment",
    "assignments",
    "The people assigned are on GitHub, and githost doesn't guess who they are here.",
  ],
  reactions: [
    "reaction",
    "reactions",
    "The people who reacted are on GitHub, and githost doesn't guess who they are here.",
  ],
};

/** What didn't come, whole things first and what hangs on them after. */
export const missedWords = (
  missed: GithubImport.View["missed"],
): readonly Missed[] =>
  (
    [
      "pull-requests",
      "pull-request-comments",
      "no-issue",
      "taken",
      "unread",
      "assignees",
      "reactions",
    ] as const
  ).flatMap((kind) => {
    const n = missed[kind] ?? 0;
    const [one, many, why] = MISSED[kind];
    return n === 0 ? [] : [{ what: count(n, one, many), why }];
  });

/** That something didn't come, in a line, by the most telling of it: undefined where all of it came. */
export const missingLine = (
  missed: GithubImport.View["missed"],
): string | undefined => {
  const [first, ...rest] = missedWords(missed);
  if (first === undefined) return undefined;
  return `${first.what}${rest.length > 0 ? " and more" : ""} didn't come.`;
};

/** The order it reads them in (GithubImport.LISTS). */
const ORDER: readonly List[] = ["labels", "milestones", "issues", "comments"];

/** What a copy that stopped hadn't read yet: the rest of what it was reading, and what comes after. */
export const unreadYet = (
  copied: Pick<GithubImport.View, "came" | "list" | "stopped">,
): Missed => {
  const lists = ORDER.slice(ORDER.indexOf(copied.list)).map(
    (list) => CAME[list][1],
  );
  const all = new Intl.ListFormat("en-US").format(lists);
  const begun = (copied.came[copied.list] ?? 0) > 0;
  return {
    what: begun
      ? `The rest of the ${all}`
      : all.charAt(0).toUpperCase() + all.slice(1),
    why:
      copied.stopped === "too-large"
        ? "It stopped before them, and can't go on past that page yet."
        : "It stopped before them. Going on brings them.",
  };
};

/** Why it stopped, and what going on takes. */
export const STOPPED: Readonly<
  Record<NonNullable<GithubImport.View["stopped"]>, string>
> = {
  token:
    "GitHub stopped accepting the token. It may have ended or been revoked. Going on takes another.",
  forbidden:
    "GitHub refused to show githost this repository's issues. Going on takes a token that may read them.",
  "not-found":
    "GitHub no longer shows that repository. If it's private now, going on takes a token that may read it.",
  gone: "The repository's issues were turned off on GitHub.",
  "too-large":
    "The next page from GitHub is over 12 MB, more than githost reads at once, and it can't go on past that page yet.",
  unreadable: "GitHub gave an answer that githost couldn't read.",
  trouble: "GitHub had trouble answering for several hours.",
  access:
    "Whoever began it no longer administers this repository. Someone who does can have it go on.",
  full: "This repository's issues take all the room a copy may use.",
  asked: "Someone stopped it.",
};
