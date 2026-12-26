// The one web page a change leaves changed or new, for who came to look at it and not at its code (githost#1114).
import { isWebPage } from "./file-names.ts";

/** Its path; undefined where there are several, none, or more files than `files` holds (`all` false). */
export function onlyPage(
  files: readonly { readonly path: string; readonly status: string }[],
  all: boolean,
): string | undefined {
  const pages = files.filter(
    (f) =>
      f.status !== "deleted" && f.status !== "removed" && isWebPage(f.path),
  );
  return all && pages.length === 1 ? pages[0]?.path : undefined;
}
