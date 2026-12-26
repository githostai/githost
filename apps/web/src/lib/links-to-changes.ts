// Links in a pull request's description that lead to the work it changes (githost#1097). An agent writes one link, where the
// thing is once it's merged: "You can now see the winter hours on the front page". Until then that address has the old
// page, and the sentence isn't so. So while the pull request is open, a link to a file it changes, on the branch it
// merges into, opens the file with its changes. The text is never rewritten: once merged, the link is the agent's own.
import { blobPath, openPath, pullFilesPath, shortRef } from "./format.ts";
import { isWebPage } from "./repo/file-names.ts";

/** An open pull request, as its page has it. */
export interface Changing {
  readonly repo: string;
  readonly number: number;
  /** Where githost is served: a link anywhere else is left alone. */
  readonly origin: string;
  /** The branch it merges into, and whether a link that names no branch means that one. */
  readonly base: string;
  readonly toDefault: boolean;
  /** The files it changes. */
  readonly paths: readonly string[];
  /** Its newest commit, where only a fork has it: this repository has no page for a file at it. */
  readonly forkHead: string | undefined;
}

const LINK = /(<a\s(?:[^>]*?\s)?href=")([^"]*)"/g;

const plain = (s: string): string =>
  s
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
const attr = (s: string): string =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** `html`, a pull request's description as rendered, with its links to what the pull request changes opening that. */
export function linksToChanges(html: string, pull: Changing): string {
  if (pull.paths.length === 0) return html;
  return html.replace(LINK, (as, before: string, href: string) => {
    const to = changedAt(plain(href), pull);
    return to === undefined ? as : `${before}${attr(to)}"`;
  });
}

/** Where `href` opens with the changes, or undefined for a link that stays as it is. */
function changedAt(href: string, pull: Changing): string | undefined {
  const url = URL.parse(href, pull.origin);
  if (url === null || url.origin !== pull.origin) return undefined;
  const parts = decoded(url.pathname);
  const [, owner = "", name = "", kind] = parts ?? [];
  if (
    parts === undefined ||
    (kind !== "blob" && kind !== "open") ||
    `${owner}/${name}`.toLowerCase() !== pull.repo.toLowerCase()
  )
    return undefined;
  const path =
    url.searchParams.get("path") === null
      ? pathOn(parts.slice(4).join("/"), pull)
      : isBase(url.searchParams.get("ref") ?? "", pull)
        ? (url.searchParams.get("path") ?? "")
        : undefined;
  if (path === undefined || !pull.paths.includes(path)) return undefined;
  if (pull.forkHead !== undefined)
    return isWebPage(path)
      ? openPath(pull.repo, pull.forkHead, path, pull.number)
      : pullFilesPath(pull.repo, pull.number);
  const head = `refs/pull/${String(pull.number)}/head`;
  const to = new URL(
    kind === "open"
      ? openPath(pull.repo, head, path)
      : blobPath(pull.repo, head, path),
    pull.origin,
  );
  for (const [k, v] of url.searchParams)
    if (k !== "ref" && k !== "path") to.searchParams.append(k, v);
  return to.pathname + to.search + url.hash;
}

function decoded(pathname: string): string[] | undefined {
  try {
    return pathname.split("/").map(decodeURIComponent);
  } catch {
    return undefined;
  }
}

const isBase = (ref: string, pull: Changing): boolean =>
  ref === "" || ref === "HEAD" ? pull.toDefault : shortRef(ref) === pull.base;

/** GitHub's address has the branch and the path in one: the path, where the branch is the one it merges into. */
function pathOn(rest: string, pull: Changing): string | undefined {
  const refs = [
    `refs/heads/${pull.base}`,
    pull.base,
    ...(pull.toDefault ? ["HEAD"] : []),
  ];
  const ref = refs.find((r) => rest.startsWith(`${r}/`));
  return ref === undefined ? undefined : rest.slice(ref.length + 1);
}
