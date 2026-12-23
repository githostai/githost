// The forks aspect's typed clients (backend-client): the parent's list (one call to `r<repoId>`,
// on issues-client.ts's callRepo), and RepoService's create (one call to RepoService). A non-2xx
// answer is thrown as the HttpError it carries.
import {
  type DomainStub,
  fetchDomain,
  formatAuthorization,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { queryString as query, skipOf } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Merge from "../merge/merge.ts";
import type * as Forks from "./forks.ts";

/**
 * `GET /forks`: the direct forks the caller may see (public, or its own), newest first. `cursor`:
 * the last page's `next` (keyset on created_at and repo id), or null for the first page.
 */
async function listForks(
  access: CollabAccess,
  repoId: number,
  page: {
    readonly perPage: number;
    readonly cursor: string | null;
    readonly skip?: number | undefined;
  },
): Promise<Forks.List> {
  return (
    await callRepo(
      access,
      repoId,
      "GET",
      "/forks" +
        query({
          per_page: page.perPage,
          cursor: page.cursor,
          skip: skipOf(page),
        }),
    )
  ).json<Forks.List>();
}

/**
 * `GET /forks/going` in the deleted repository `repoId`, for whoever may restore it: the private forks that
 * go for good if it does, how many and the first few. 404 to anyone else.
 */
async function going(
  access: CollabAccess,
  repoId: number,
): Promise<Forks.Going> {
  return (
    await callRepo(access, repoId, "GET", "/forks/going")
  ).json<Forks.Going>();
}

/** `GET /forks/allowing` in fork `repoId`: the open pull requests that let its parent's maintainers push to a branch of it. Its administrators' to ask. */
async function allowing(
  access: CollabAccess,
  repoId: number,
): Promise<Forks.Allowed> {
  return (
    await callRepo(access, repoId, "GET", "/forks/allowing")
  ).json<Forks.Allowed>();
}

/** `GET /forks/above` in `repoId` (S(repo, codespace-use)): what it was forked from, and what its forks all come from; none for no fork. */
async function above(
  access: CollabAccess,
  repoId: number,
): Promise<{ readonly above: readonly number[] }> {
  return (await callRepo(access, repoId, "GET", "/forks/above")).json<{
    above: readonly number[];
  }>();
}

/**
 * `POST /forks/merge-upstream` in fork `repoId`: bring `branch` up to its parent's (GitHub's
 * merge-upstream). {mergeType: "none" | "fast-forward", branch, parentId}; 409 diverged, 422 not a
 * fork or no such branch upstream, 404 no such branch here.
 */
async function mergeUpstream(
  access: CollabAccess,
  repoId: number,
  branch: string,
): Promise<Forks.MergedUpstream> {
  return (
    await callRepo(access, repoId, "POST", "/forks/merge-upstream", { branch })
  ).json<Forks.MergedUpstream>();
}

/**
 * What a write asked of a pull request's head repository answers. One the caller can't see says no more than
 * that they can't push there, in the same words whatever hides it, and as where they have no role to: the
 * fork's own refusal says "this repository", which reads as the pull request's.
 */
async function inHead<T>(asked: Promise<T>): Promise<T> {
  try {
    return await asked;
  } catch (e) {
    if (
      e instanceof HttpError &&
      (e.status === 404 || (e.status === 403 && e.code === "role_required"))
    )
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message:
          "you can't push to this pull request's branch, in a fork (ask its author to make the change, or to allow maintainers' edits)",
        code: "role_required",
      });
    throw e;
  }
}

/**
 * `POST /forks/update-branch` in fork `repoId`: its branch brought up to a base branch elsewhere in its
 * network, as the caller's push of it.
 */
async function updateFromBase(
  access: CollabAccess,
  repoId: number,
  update: Merge.UpdateFromBase,
): Promise<Merge.UpdatedBranch> {
  return (
    await callRepo(access, repoId, "POST", "/forks/update-branch", update)
  ).json<Merge.UpdatedBranch>();
}

/**
 * `GET /forks/upstream` in fork `repoId`: how far `branch` is ahead of and behind its parent's;
 * `counts` null where the caller can't read the parent, or there's nothing to compare. 422 not a fork.
 */
async function upstreamStanding(
  access: CollabAccess,
  repoId: number,
  branch: string,
): Promise<Forks.Standing> {
  return (
    await callRepo(access, repoId, "GET", "/forks/upstream" + query({ branch }))
  ).json<Forks.Standing>();
}

/** RepoService and the front's `create` claim on the caller's seal. */
interface ForksServiceAccess {
  readonly RepoService: DomainStub;
  readonly token: string;
}

/**
 * RepoService `POST /forks`: fork `body.parent` into `body.owner` as `body.name`. 202 with the new
 * repository, with its parent's visibility (its refs past the first 1000 still copying). 422 name
 * taken, 403 another's account or over the limit, 404 no such owner or parent (or one the
 * caller can't read), 409 the parent has too many packs until its next repack (retry).
 */
async function createFork(
  access: ForksServiceAccess,
  body: Forks.CreateBody,
): Promise<Forks.Created> {
  const response = await fetchDomain(access.RepoService, "https://repo/forks", {
    method: "POST",
    headers: {
      ...formatAuthorization(access.token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return await response.json<Forks.Created>();
}

export type { ForksServiceAccess };
/** `POST /forks/owner-stands` (S(repo, roles)): its organization was deleted, or restored. No subrequest. */
async function ownerStands(
  access: CollabAccess,
  repoId: number,
  stands: Forks.OwnerStands,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/forks/owner-stands", stands);
}

export {
  ownerStands,
  above,
  allowing,
  createFork,
  going,
  inHead,
  listForks,
  mergeUpstream,
  updateFromBase,
  upstreamStanding,
};
