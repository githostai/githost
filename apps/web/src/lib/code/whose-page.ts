// What the line above a running page says of whose it is (components/RunningPage.astro, githost/githost#773). It's all
// that tells a stranger's page from githost's own, so it claims only what githost recorded.
import type { Commit } from "../api";

/** Who pushed a change, as githost recorded it, never the name a commit gives, which anybody can type. */
const pusher = (c: Commit | undefined): string | null =>
  c?.provenance?.pushed_by?.login ?? c?.pushedBy?.agent ?? null;

/**
 * Who pushed a file's newest change, from its `changes`, newest first, and whether they made all of it: every change
 * was read (`all`), and each is recorded as theirs. Null where nobody is recorded for the newest.
 */
export function madeBy(
  changes: readonly Commit[],
  all: boolean,
): { readonly login: string; readonly alone: boolean } | null {
  const login = pusher(changes[0]);
  if (login === null) return null;
  return { login, alone: all && changes.every((c) => pusher(c) === login) };
}

/**
 * Where a version of a page stands: `version` is the branch or tag's full name where the repository lists it, else
 * what the link named. A pull request's head and a bare commit open at the repository's address and may be anybody's,
 * a fork's included, so neither is said to be in it.
 */
export function standing(
  repo: string,
  version: string,
): { readonly from: string | null; readonly place: string } {
  const pull = /^refs\/pull\/(\d+)\//.exec(version)?.[1];
  if (pull !== undefined)
    return {
      from: `From pull request #${pull}`,
      place: `not part of ${repo}`,
    };
  if (/^[0-9a-f]{4,64}$/i.test(version))
    return {
      from: `From commit ${version.slice(0, 7)}`,
      place: `maybe not part of ${repo}`,
    };
  // Any other full name opens too, whatever work is kept under it. A short one only finds a branch or a tag.
  if (/^refs\/(?!heads\/|tags\/)/.test(version))
    return { from: `From ${version}`, place: `maybe not part of ${repo}` };
  return { from: null, place: `in ${repo}` };
}
