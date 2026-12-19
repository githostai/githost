// An issue file's links to other issue files, as references to the issues they became: `#n`, or
// `owner/name#n` in another repository. The import runs an issue's and a comment's text through it
// (issues-import.ts). Pure: text in, text out.
import * as IssuesRefs from "./issues-refs.ts";

/** The number of the issue the file at `path` became, in `repo` (`owner/name`); undefined for none. */
type NumberOf = (repo: string, path: string) => number | undefined;

/** Where the text is: an issue's file, one of its comments', or no file, as a status is. */
interface Place {
  /** Its repository, `owner/name`. */
  readonly repo: string;
  /** The file's path from the repository's root, or "" for none: paths in it are from the root. */
  readonly path: string;
  /** Each reference names its repository, for text that's read outside it, as a status is. */
  readonly named?: boolean;
}

/**
 * A Markdown link, `[text](target)`, or a Markdown file's path standing alone, with any `#heading`.
 * A link is matched whole, so a path in its text is never taken for one standing alone. A path isn't
 * one inside a word, a URL or git's `commit:path`; `owner/name:path` is a file in that repository.
 */
const LINK_OR_PATH =
  /(?<!!)\[[^[\]]*\]\(([^\s()]+)(?:\s+"[^"]*")?\)|(?<![\w./@:%~-])((?:[\w-]+\/[\w.-]+:)?[\w./-]+\.md)(?:#[\w-]+)?(?![\w/-])/g;

/** A link's text that only repeats a file's path: the reference says it better. */
const ONLY_A_PATH = /^`?[\w./-]+\.md`?$/;

/** `path` from `folder`, or from the root when it starts with `/`; undefined when it climbs out. */
function from(folder: string, path: string): string | undefined {
  const out = folder === "" || path.startsWith("/") ? [] : folder.split("/");
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") out.push(part);
    else if (out.pop() === undefined) return undefined;
  }
  return out.join("/");
}

/**
 * The folders a path may be written from, in the order they're tried: the file's own, as Markdown
 * has it, the root, as most are written, then each folder above the file's, nearest first.
 */
function foldersOf(path: string): string[] {
  const above = path.split("/").slice(0, -1);
  const folders: string[] = [];
  for (; above.length > 0; above.pop()) folders.push(above.join("/"));
  const [own = "", ...rest] = folders;
  return [own, "", ...rest];
}

/** The reference `path` is to an issue, as text at `place` writes it; undefined when it's to none. */
function referenceTo(
  path: string,
  place: Place,
  numberOf: NumberOf,
): string | undefined {
  const named = /^([^:]+):(.+)$/.exec(path);
  if (named !== null) {
    const [, repo = "", file = ""] = named;
    const n = numberOf(repo, file);
    return n === undefined ? undefined : repo + "#" + String(n);
  }
  for (const folder of foldersOf(place.path)) {
    const file = from(folder, path);
    const n = file === undefined ? undefined : numberOf(place.repo, file);
    if (n !== undefined)
      return (place.named === true ? place.repo : "") + "#" + String(n);
  }
  // `owner/name/path`: a file in another repository.
  const [owner = "", name = "", ...rest] = path.split("/");
  if (owner === "" || name === "" || rest.length === 0) return undefined;
  const repo = owner + "/" + name;
  const n = numberOf(repo, rest.join("/"));
  return n === undefined ? undefined : repo + "#" + String(n);
}

/**
 * `text` with each link or path to an issue file as the issue's reference. A link keeps its words,
 * with the reference after them: `[the plan](plan.md)` is `the plan (#12)`. Code stays as written, and
 * so does a path to a file that has no number.
 */
function linkIssues(text: string, place: Place, numberOf: NumberOf): string {
  let out = "";
  let end = 0;
  // Found in the text with its code blanked, which keeps every place, and cut from the text itself.
  for (const m of IssuesRefs.prose(text).matchAll(LINK_OR_PATH)) {
    const [whole, target, path] = m;
    const to = (target ?? path ?? "").replace(/#.*$/, "");
    const ref = to === "" ? undefined : referenceTo(to, place, numberOf);
    if (ref === undefined) continue;
    const words =
      target === undefined
        ? ""
        : text.slice(m.index + 1, text.indexOf("](", m.index)).trim();
    out += text.slice(end, m.index);
    out +=
      words === "" || ONLY_A_PATH.test(words) ? ref : words + " (" + ref + ")";
    end = m.index + whole.length;
  }
  return out + text.slice(end);
}

export type { NumberOf, Place };
export { linkIssues };
