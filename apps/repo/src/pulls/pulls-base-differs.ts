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
  readonly files: readonly { readonly path: string }[] | null;
  readonly totalFiles?: number | null | undefined;
  readonly totalFilesCapped?: boolean | undefined;
}

interface PullBaseDiffers {
  readonly text: string;
  /** It can't be told apart, or not all of it: the whole change is what to read. */
  readonly whole: boolean;
}

/** Files named; the rest are counted. */
const NAMED_FILES = 5;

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
  if (total === 0)
    return {
      text: at.sameCommits
        ? "Its commits are the same, and merging it changes exactly what it did before."
        : "Merging it changes exactly what it did before.",
      whole: false,
    };
  const names = files.slice(0, NAMED_FILES).map((f) => f.path);
  const more = total - names.length;
  const count = `${String(total)}${compared.totalFilesCapped === true ? " or more files" : total === 1 ? " file" : " files"}`;
  const listed = `${names.join(", ")}${more > 0 ? `, and ${String(more)} more` : ""}`;
  return {
    text:
      `${at.sameCommits ? "Its commits are the same, but merging" : "Merging"} it now does something else in ${count}: ${listed}.` +
      (since.fromStart === true
        ? ` It conflicts with ${at.onto}, so some of that may be there already.`
        : ""),
    whole: false,
  };
}

export { cantTell, differs };
export type { PullBaseCompared as Compared, PullBaseDiffers as Differs };
