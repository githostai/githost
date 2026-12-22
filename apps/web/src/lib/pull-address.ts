// GitHub's addresses under a pull request that aren't pages here: what `gh pr checks --web` and GitHub's own
// pages open, and what people paste. The pages they lead to say what's there and who may see it.
import { commitPath, comparePath, pullFilesPath, pullPath } from "./format";

const OID = /^[0-9a-f]{7,64}$/i;

/**
 * Where `/<owner>/<repo>/pull/<n>/<rest>` leads, or null when it's nothing GitHub has:
 * - `checks`: the pull request's checks, on its conversation;
 * - `changes`, GitHub's newer name for `files`, with its query (`?w=1`);
 * - `commits/<sha>`, and `files/<sha>` or `changes/<sha>`: that commit, named with its pull request, since
 *   one from a fork is only there until it's merged;
 * - `files/<a>..<b>`: what changed between two of its commits.
 */
export function pullAddress(
  repo: string,
  n: string,
  rest: string,
  query: URLSearchParams,
): string | null {
  if (!/^[1-9]\d{0,8}$/.test(n)) return null;
  const [tab = "", at = "", ...more] = rest.split("/");
  if (more.length > 0) return null;
  if (tab === "checks" && at === "") return `${pullPath(repo, n)}#checks`;
  if (tab === "changes" && at === "") {
    const q = query.toString();
    return `${pullFilesPath(repo, n)}${q === "" ? "" : `?${q}`}`;
  }
  if (tab !== "commits" && tab !== "files" && tab !== "changes") return null;
  if (OID.test(at)) return `${commitPath(repo, at.toLowerCase())}?pull=${n}`;
  const [from = "", to = "", ...others] = at.split("..");
  return tab !== "commits" &&
    others.length === 0 &&
    OID.test(from) &&
    OID.test(to)
    ? comparePath(repo, from.toLowerCase(), to.toLowerCase())
    : null;
}
