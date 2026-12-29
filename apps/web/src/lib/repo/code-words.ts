// The code of a project brought from GitHub, in words (githost#1180): how far it is, what came, and what's only there.
// People may delete the original on the strength of these, so each says no more than the copy knows.
import type * as GithubImport from "@githost/repo/github-import";
import { formatBytes } from "@githost/lib/plan-config";
import { count, type Missed } from "./github-import-words.ts";

/** Said nothing for this long, a fetch may be stuck: its page says since when. */
const QUIET_MS = 3 * 60_000;

/** How far the step is, in whole hundredths: never 100, since the code isn't here until it has been checked and put in place. */
export const shareOf = ({
  step,
  objects,
}: Pick<GithubImport.Code, "step" | "objects">): number | undefined =>
  step === "asking" || objects === undefined || objects.of <= 0
    ? undefined
    : Math.min(99, Math.floor((objects.arrived / objects.of) * 100));

/** What's being done about the code now, as a heading and a sentence. */
export const comingWords = (
  code: Pick<GithubImport.Code, "step" | "objects" | "bytes" | "inLine">,
): { readonly now: string; readonly more: string } => {
  const share = shareOf(code);
  const size = code.bytes > 0 ? formatBytes(code.bytes) : undefined;
  if (code.inLine === true)
    return {
      now: "Waiting for its turn",
      more: "As many of this account's projects as githost copies at once are on their way. This one begins after one of them.",
    };
  switch (code.step) {
    case "asking":
      return {
        now: "Asking GitHub for the code",
        more: "It answers in a moment with how much there is.",
      };
    case "fetching":
      return {
        now:
          share === undefined
            ? "The code is arriving"
            : `${String(share)}% of the code has arrived`,
        more: `${size === undefined ? "" : `${size} so far. `}You can use it once all of it is here.`,
      };
    case "checking":
      return {
        now:
          share === undefined
            ? "Checking the code"
            : `Checking the code: ${String(share)}%`,
        more: `All of it has arrived${size === undefined ? "" : `, ${size}`}. githost checks it before you can use it, which takes longer for a large project.`,
      };
  }
};

/** Since when nothing was heard of a fetch that should be moving; undefined while it is. */
export const quietSince = (
  {
    state,
    heardAt,
    inLine,
  }: Pick<GithubImport.Code, "state" | "heardAt" | "inLine">,
  now: number,
): number | undefined =>
  state === "coming" && inLine !== true && now - heardAt > QUIET_MS
    ? heardAt
    : undefined;

/** "14 branches and 32 tags". */
export const hereWords = ({
  branches,
  tags,
}: Pick<GithubImport.CodeHere, "branches" | "tags">): string =>
  `${count(branches, "branch", "branches")}${tags === 0 ? "" : ` and ${count(tags, "tag")}`}`;

/** What of the code itself isn't here. */
export const codeMissed = (
  here: GithubImport.CodeHere | undefined,
): readonly Missed[] => {
  if (here === undefined) return [];
  const { largeFiles } = here;
  return [
    ...(largeFiles === undefined
      ? [
          {
            what: "Files kept in Git LFS, if it has any",
            short: "files kept in Git LFS",
            isUnsure: true as const,
            why: "githost couldn't look for them. If the project has any, often photos, video or data, they're only on GitHub.",
          },
        ]
      : largeFiles.count === 0
        ? []
        : [
            {
              what: `${count(largeFiles.count, "file")} kept in Git LFS, ${formatBytes(largeFiles.bytes)}`,
              short: `${count(largeFiles.count, "file")} kept in Git LFS`,
              why: "GitHub keeps them apart from the code, as it often does with photos, video and data. Only a small stand-in for each came, so none of them opens here. Bring them from a computer, with git lfs.",
            },
          ]),
  ];
};

/** How much of it is here, as its page's heading: never the whole of it while some of its files aren't. */
export const hereTitle = (
  here: Pick<GithubImport.CodeHere, "largeFiles">,
  done: boolean,
): string => {
  const what = done ? "The project is here" : "The code is here";
  const without = here.largeFiles?.count ?? 0;
  return without === 0
    ? what
    : `${what}, without ${count(without, "of its files", "of its files")}`;
};

/** Folders of the project that were never in it: each is another repository, which a copy leaves where it is. */
export const submodulesLeft = (
  here: Pick<GithubImport.CodeHere, "submodules"> | undefined,
): readonly Missed[] => {
  const submodules = here?.submodules;
  return [
    ...(submodules === undefined || submodules === 0
      ? []
      : [
          {
            what: count(
              submodules,
              "folder that's another repository",
              "folders that are other repositories",
            ),
            why: "Each is a submodule, and still leads to where it was.",
          },
        ]),
  ];
};

/** What this project has on GitHub that no copy brings, where GitHub says so. */
export const onlyThereWords = (
  there: GithubImport.OnlyThere | undefined,
): readonly Missed[] => [
  ...(there?.wiki === true
    ? [
        {
          what: "Its wiki",
          short: "its wiki",
          why: "It has pages, and they're only on GitHub.",
        },
      ]
    : there?.wiki === "unsure"
      ? [
          {
            what: "Its wiki, if it has pages",
            short: "its wiki",
            isUnsure: true as const,
            why: "It's turned on, and githost couldn't see whether anything is in it. Any pages are only on GitHub.",
          },
        ]
      : []),
  ...(there?.discussions === true
    ? [
        {
          what: "Its discussions",
          short: "its discussions",
          why: "They're only on GitHub.",
        },
      ]
    : []),
  ...((there?.protectedBranches ?? 0) > 0
    ? [
        {
          what: `The rules on ${there?.protectedBranches === 100 ? "100 or more protected branches" : count(there?.protectedBranches ?? 0, "protected branch", "protected branches")}`,
          why: "Here, whoever can write can push to any branch until you set rules in Settings, under Branches.",
        },
      ]
    : []),
];
