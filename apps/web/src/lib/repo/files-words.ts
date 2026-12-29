// What a copy's page says of the files GitHub keeps in Git LFS, often photos, video and data (githost#1193). What the default
// branch shows today comes by itself, after the code. What only older commits or other branches use comes when somebody asks:
// each download counts against the allowance of the project's owner on GitHub. Pure.
import { formatBytes } from "@githost/lib/plan-config";
import { count, type Missed } from "./github-import-words.ts";

/** Why some didn't come. */
export type FilesWhy =
  | "gone"
  | "too-large"
  | "too-many"
  | "refused"
  | "allowance"
  | "no-room"
  | "trouble";

/** How many of them there are, and how many are here. */
export interface FilesTally {
  readonly files: number;
  readonly bytes: number;
  readonly came: number;
  readonly cameBytes: number;
}

/** How these files stand, as the copy keeps it. */
export interface Files {
  /** "missing": it's over, and some that were to come didn't. */
  readonly state: "coming" | "here" | "missing";
  readonly today: FilesTally;
  /** `wanted`: somebody asked for them. Until then `state` is of today's alone. */
  readonly older: FilesTally & { readonly wanted: boolean };
  /** When the step under way began; undefined between two. */
  readonly stepAt?: number | undefined;
  readonly left: Readonly<
    Partial<
      Record<FilesWhy, { readonly today: number; readonly older: number }>
    >
  >;
  /** Up to three paths of today's that didn't come. */
  readonly names: readonly string[];
}

const LIST = new Intl.ListFormat("en-US", { type: "conjunction" });

/** Each reason, the ones somebody can do something about first; and whether trying again could bring them. */
const WHY: readonly (readonly [
  why: FilesWhy,
  said: string,
  mayCome: boolean,
])[] = [
  [
    "no-room",
    "There's no storage left for them here. Make room, and try again.",
    true,
  ],
  [
    "allowance",
    "The project's owner has used up what GitHub lets them download from Git LFS this month. Try again once it's renewed.",
    true,
  ],
  [
    "refused",
    "GitHub refused to give them, and didn't say why. Its owner may have used up what GitHub lets them download from Git LFS this month. Try again later.",
    true,
  ],
  [
    "trouble",
    "GitHub had trouble giving them, several times. Try again.",
    true,
  ],
  [
    "too-large",
    "Each is larger than githost takes. Keep a copy of them somewhere else.",
    false,
  ],
  [
    "too-many",
    "The project has more of these files than githost brings. Bring them from a computer, with git lfs.",
    false,
  ],
  ["gone", "GitHub no longer has them, so they were missing there too.", false],
];

const missing = ({ files, came }: FilesTally): number =>
  Math.max(0, files - came);

/** How many of the files the project shows today aren't here: 0 once it's whole. */
export const todayMissing = (files: Files | undefined): number =>
  files === undefined ? 0 : missing(files.today);

/** While today's come, how many are here, as a heading and a sentence; undefined once they've come or were given up on. */
export const filesComing = (
  files: Files | undefined,
):
  | { readonly now: string; readonly more: string; readonly share: number }
  | undefined => {
  if (files?.state !== "coming" || missing(files.today) === 0) return undefined;
  const { files: all, bytes, came, cameBytes } = files.today;
  return {
    now:
      came === 0
        ? `Its ${count(all, "large file is", "large files are")} on ${all === 1 ? "its" : "their"} way`
        : `${count(came, "of its large files", "of its large files")} ${came === 1 ? "is" : "are"} here, of ${count(all, "", "").trim()}`,
    more: `${formatBytes(cameBytes)} of ${formatBytes(bytes)}. GitHub keeps them apart from the code, as it often does with photos, video and data. Until one is here, it doesn't open.`,
    // By size: one video can be most of it.
    share: Math.min(
      99,
      Math.floor((bytes === 0 ? came / all : cameBytes / bytes) * 100),
    ),
  };
};

/** Today's that didn't come: a line for each reason, the first with a few names. */
export const filesLeft = (files: Files | undefined): readonly Missed[] => {
  if (files?.state !== "missing") return [];
  const whys = WHY.flatMap(([why, said]) => {
    const n = files.left[why]?.today ?? 0;
    return n === 0 ? [] : [{ n, said }];
  });
  const all = whys.reduce((sum, { n }) => sum + n, 0);
  const named = files.names.slice(0, 3);
  return whys.map(({ n, said }, i) => {
    const what = `${count(n, "large file")} the project shows today`;
    // The names aren't told apart by reason, so they're said once, of all of them.
    const names =
      i > 0 || named.length === 0
        ? ""
        : all <= named.length
          ? ` ${whys.length === 1 ? (all === 1 ? "It's" : "They're") : "Those that didn't come are"} ${LIST.format(named)}.`
          : ` ${whys.length === 1 ? "Among them" : "Among those that didn't come"}: ${LIST.format(named)}.`;
    return { what, short: count(n, "large file"), why: `${said}${names}` };
  });
};

/** The older ones that aren't here: how many, and that they're lost with the original. Undefined for none. */
export const olderLeft = (files: Files | undefined): Missed | undefined => {
  if (files === undefined || files.state === "coming") return undefined;
  const n = missing(files.older);
  if (n === 0) return undefined;
  const size = formatBytes(
    Math.max(0, files.older.bytes - files.older.cameBytes),
  );
  const [main] = WHY.filter(([why]) => (files.left[why]?.older ?? 0) > 0);
  return {
    what: `${count(n, "older large file")}, ${size}`,
    short: count(n, "older large file"),
    why:
      files.older.wanted && main !== undefined
        ? `Only earlier commits or other branches use them. ${main[1]}`
        : "Only earlier commits or other branches use them. Bring them before you delete the project there. They count toward your storage here, and toward the project owner's monthly allowance at GitHub.",
  };
};

/** The older ones on their way, once somebody asked for them; undefined for none. */
export const olderComing = (files: Files | undefined): string | undefined =>
  files?.state !== "coming" ||
  !files.older.wanted ||
  missing(files.older) === 0 ||
  missing(files.today) > 0
    ? undefined
    : `${count(files.older.files, "older large file is", "older large files are")} coming too: ${formatBytes(files.older.cameBytes)} of ${formatBytes(files.older.bytes)} so far.`;

/** What a press could still bring: today's before the older ones. Undefined where none could come. */
export const mayBring = (
  files: Files | undefined,
): "today" | "older" | undefined => {
  if (files === undefined || files.state === "coming") return undefined;
  const could = (which: "today" | "older"): boolean =>
    WHY.some(
      ([why, , mayCome]) => mayCome && (files.left[why]?.[which] ?? 0) > 0,
    );
  if (could("today")) return "today";
  return missing(files.older) > 0 && (!files.older.wanted || could("older"))
    ? "older"
    : undefined;
};
