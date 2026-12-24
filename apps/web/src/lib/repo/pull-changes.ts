// What a pull request's Files changed and Commits tabs read from git, once the pull request itself
// is read. What can't be read is said under the tab (components/collab/ChangesUnread.astro), with
// the pull request's header and tabs still there: never "Not found", since the pull request is.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../api-error.ts";
import { isChangeover } from "../changeover.ts";
import { headGoneWhy } from "../code/reads.ts";

export type Unread =
  /** Its fork was deleted and no copy is kept here: nothing to try again. */
  | { readonly why: "fork"; readonly detail: string }
  /** Its commits were removed for good, or it was copied without them (Pull.commits_gone): nothing to try again. */
  | { readonly why: "gone" }
  /** The read failed. `detail`: the engine's words, when it refused this comparison itself. */
  | { readonly why: "failed"; readonly detail: string | null };

export type Changes<T> =
  | {
      readonly read: T;
      /** Its base branch was deleted: compared with the commit kept as its base. */
      readonly baseGone: boolean;
    }
  | { readonly read: null; readonly unread: Unread };

const statusOf = (e: unknown): number | undefined =>
  e instanceof ApiError || e instanceof HttpError ? e.status : undefined;

/**
 * `read` from the pull's base: its branch as it is now while the pull is open (so work merged in
 * from the base isn't the pull's own), else the commit kept as its base. An open pull's base branch
 * may be deleted: asked only once a read answers 404 (`baseTip`, one call), and then the kept commit
 * is compared with, one read more. A refusal (403, or a session that ended) is thrown on.
 */
export async function pullChanges<T>(
  pull: {
    readonly number: number;
    readonly open: boolean;
    readonly base: { readonly ref: string; readonly oid: string };
    /** Its commits aren't here (Pulls.CommitsGone), so there's nothing to ask for. */
    readonly gone: boolean;
  },
  signedIn: boolean,
  read: (base: string) => Promise<T>,
  baseTip: () => Promise<string | undefined>,
): Promise<Changes<T>> {
  if (pull.gone) return { read: null, unread: { why: "gone" } };
  try {
    if (!pull.open) return { read: await read(pull.base.oid), baseGone: false };
    try {
      return { read: await read(pull.base.ref), baseGone: false };
    } catch (e) {
      if (statusOf(e) !== 404 || (await baseTip()) !== undefined) throw e;
      return { read: await read(pull.base.oid), baseGone: true };
    }
  } catch (e) {
    const gone = headGoneWhy(e);
    if (gone !== null)
      return { read: null, unread: { why: "fork", detail: gone } };
    const status = statusOf(e);
    if (
      status === undefined ||
      isChangeover(e) ||
      !(
        status === 404 ||
        status === 422 ||
        status >= 500 ||
        (status === 401 && !signedIn)
      )
    )
      throw e;
    const message = e instanceof Error ? e.message : "";
    console.error(
      failureLine(
        `pull request ${String(pull.number)}'s changes couldn't be read`,
        e,
      ),
    );
    return {
      read: null,
      unread: { why: "failed", detail: status === 422 ? message : null },
    };
  }
}
