// What merging a pull request does now that it didn't when somebody read it on another base, in words: the same ones
// wherever it's said, whether an approval is refused for it (pulls-base-read.ts), its page says it beside Approve, or
// the comparison itself does (apps/web).

/** What the engine's `compare` answers with `wasOnto` (engine.ts CodeActions), as far as the words need it. */
interface PullBaseCompared {
  readonly since?:
    | {
        readonly carried: boolean;
        readonly fromStart?: boolean | undefined;
        readonly why?: "conflict" | "large" | "unrelated" | null | undefined;
      }
    | null
    | undefined;
  readonly files:
    | readonly { readonly path: string; readonly status: string }[]
    | null;
  readonly totalFiles?: number | null | undefined;
  readonly totalFilesCapped?: boolean | undefined;
}

interface PullBaseDiffers {
  readonly text: string;
  /** There's no difference to show, or none that can be told: the whole change is what there is to read. */
  readonly whole: boolean;
}

/** Files named each by itself, in at most so many characters: past either, they're counted, with where they are. */
const NAMED_FILES = 3;
const NAMED_LENGTH = 50;

const WHY = {
  conflict: (onto: string) => `it conflicts with ${onto}`,
  large: () => "it's too large to compare",
  unrelated: (onto: string) => `it shares no history with ${onto}`,
  gone: () => "what its old base held then isn't known any more",
  unanswered: () => "comparing the two didn't work just now",
} satisfies Record<string, (onto: string) => string>;

/** That it can't be told, and why: `gone`, nothing says where the old base was; `unanswered`, the engine didn't say. */
function cantTell(why: keyof typeof WHY, onto: string): PullBaseDiffers {
  return {
    text: `githost can't tell what merging it does differently now, because ${WHY[why](onto)}.`,
    whole: true,
  };
}

/** What `compared` found, in a sentence or two. */
function differs(
  compared: PullBaseCompared,
  at: {
    /** The branch it goes into now. */
    readonly onto: string;
    /** The commit they read is still its newest. */
    readonly sameCommits: boolean;
  },
): PullBaseDiffers {
  const { since, files, totalFiles: total } = compared;
  // An engine from before `wasOnto` answers another question, without `fromStart`.
  if (since?.fromStart === undefined) return cantTell("unanswered", at.onto);
  if (
    since.carried !== true ||
    files === null ||
    total === null ||
    total === undefined
  )
    return cantTell(since.why ?? "unanswered", at.onto);
  const lead = at.sameCommits ? "Nothing was pushed since, " : "";
  if (total === 0)
    return {
      text: said(
        lead === "" ? "" : `${lead}and `,
        "merging it does just what it did before.",
      ),
      whole: true,
    };
  // Only a file that's added says by its status what became of it: one that's deleted may be deleted by merging now, or
  // no longer be added. Where it conflicts, the base may have any of them already.
  const added =
    since.fromStart !== true &&
    files.length === total &&
    files.every((f) => f.status === "added");
  const capped = compared.totalFilesCapped === true;
  const listed = named(
    files.map((f) => f.path),
    total,
    capped,
  );
  return {
    text:
      said(
        lead === "" ? "" : `${lead}but `,
        added
          ? `merging it now also adds ${listed}.`
          : `merging it now comes out differently in ${listed}.`,
      ) +
      (since.fromStart === true
        ? ` It conflicts with ${at.onto}, so some of that may be there already.`
        : ""),
    whole: false,
  };
}

/** `rest` after `lead`, or as the sentence's start. */
const said = (lead: string, rest: string): string =>
  lead === "" ? rest.charAt(0).toUpperCase() + rest.slice(1) : lead + rest;

/** The deepest folder that holds all of `paths`; "" where only the repository does. */
function folderOf(paths: readonly string[]): string {
  const [folders = [], ...rest] = paths.map((p) => p.split("/").slice(0, -1));
  const same = folders.findIndex((f, i) => rest.some((r) => r[i] !== f));
  return (same < 0 ? folders : folders.slice(0, same)).join("/");
}

/** "a.ts and b.ts"; or, where that's long, "12 files in src/tides", or "12 files, such as a.ts". */
function named(
  paths: readonly string[],
  total: number,
  capped: boolean,
): string {
  const [first = ""] = paths;
  if (total === 1 && paths.length === 1) return first;
  const all = `${paths.slice(0, -1).join(", ")} and ${paths.at(-1) ?? ""}`;
  const whole = paths.length === total;
  if (whole && total <= NAMED_FILES && all.length <= NAMED_LENGTH) return all;
  const count = `${total.toLocaleString("en-US")}${capped ? " or more" : ""} files`;
  const folder = whole ? folderOf(paths) : "";
  if (folder !== "") return `${count} in ${folder}`;
  return first === "" ? count : `${count}, such as ${first}`;
}

export { cantTell, differs };
export type { PullBaseCompared as Compared, PullBaseDiffers as Differs };
