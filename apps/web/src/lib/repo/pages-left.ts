// The web pages a change leaves changed or new, for who came to look at them and not at their code (githost#1114).
import { isWebPage } from "./file-names.ts";
import type { WordsChanged } from "./words-changed.ts";

/** Their paths, those that `words` puts first before the rest: the likeliest to have lost something. */
export function pagesLeft(
  files: readonly { readonly path: string; readonly status: string }[],
  words: WordsChanged | "unread" | undefined,
): string[] {
  const first =
    words === undefined || words === "unread"
      ? []
      : words.pages.map((p) => p.path);
  const at = (path: string): number => {
    const i = first.indexOf(path);
    return i === -1 ? first.length : i;
  };
  return files
    .filter(
      (f) =>
        f.status !== "deleted" && f.status !== "removed" && isWebPage(f.path),
    )
    .map((f) => f.path)
    .toSorted((a, b) => at(a) - at(b));
}
