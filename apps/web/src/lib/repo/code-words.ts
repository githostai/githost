// The code of a project brought from GitHub, in words (githost#1180): how far it is, what came, and what's only there.
// People may delete the original on the strength of these, so each says no more than the copy knows.
import type * as GithubImport from "@githost/repo/github-import";
import { formatBytes } from "@githost/lib/plan-config";
import { todayMissing } from "./files-words.ts";
import { count, type Missed } from "./github-import-words.ts";

/** What only the machine that fetches the code knows, as it says it now (./github-import.ts codeNow). */
export type CodeNow = Pick<
  GithubImport.Code,
  "step" | "objects" | "bytes" | "heardAt"
>;

/** The machine's own word in `seen`: undefined where that only repeats what's `kept`, from when the fetch began, since then the machine hasn't answered. */
export const saidNow = (
  kept: Pick<GithubImport.Code, "heardAt">,
  seen: GithubImport.Code | undefined,
): CodeNow | undefined =>
  seen?.state !== "coming" || seen.heardAt === kept.heardAt
    ? undefined
    : {
        step: seen.step,
        objects: seen.objects,
        bytes: seen.bytes,
        heardAt: seen.heardAt,
      };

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

/** What's being done about the code now, as a heading and a sentence. `code`: as its machine says it; undefined where nobody can say. */
export const comingWords = (
  code: Omit<CodeNow, "heardAt"> | undefined,
  inLine = false,
): { readonly now: string; readonly more: string } => {
  if (inLine)
    return {
      now: "Waiting for its turn",
      more: "As many of this account's projects as githost copies at once are on their way. This one begins after one of them.",
    };
  if (code === undefined)
    return {
      now: "The code is on its way",
      more: "You can use it once all of it is here.",
    };
  const share = shareOf(code);
  const size = code.bytes > 0 ? formatBytes(code.bytes) : undefined;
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

/** Since when a fetch that should be moving hasn't, by its machine's own word; undefined while it is, or where nobody can say. */
export const quietSince = (
  code: Pick<CodeNow, "heardAt"> | undefined,
  now: number,
): number | undefined =>
  code !== undefined && now - code.heardAt > QUIET_MS
    ? code.heardAt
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
  files?: GithubImport.Files,
): string => {
  const what = done ? "The project is here" : "The code is here";
  // While they come it's the panel under it that says how many are here.
  const without =
    files === undefined
      ? (here.largeFiles?.count ?? 0)
      : done
        ? todayMissing(files)
        : 0;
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
