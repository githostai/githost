// The viewer's watches, as Settings → Watching reads and ends them: their Inbox's copies of their
// watches (repo's InboxClient, on the viewer's seal), each named by the directory; ending one is the
// repository's to do (repo's watches client), which takes the Inbox's copy away on its stream. The
// Inbox lists them by (repository, watch id), a page at a time; the page groups each page's by
// repository, those whose repository is gone last.
//
// Bounds, in subrequests: myWatches 3 (the Inbox's page of watches and, on the first, the
// repositories watched whole; then the directory's names for both, at most 2 × WATCH_PAGE in one
// batch); unwatch and unwatchRepo 1.

import * as InboxClient from "@githost/repo/inbox";
import * as SubscriptionsClient from "@githost/repo/subscriptions-client";
import * as WatchesClient from "@githost/repo/watches-client";
import { reposByIds } from "@githost/directory/read";
import { onRepo } from "../repo/collab";
import { inboxAccess, viewerInbox } from "./notifications";
import type { Services } from "../services/request";

/** How many watches a page lists (at most MAX_LOOKUP, so one directory read names them). */
export const WATCH_PAGE = 50;

/** The one thing a watch waits on, as the page shows it. */
export interface WaitsOn {
  readonly words: string;
  /** Its page, under its repository's. */
  readonly path: string;
  readonly why: string;
  readonly expiresAt: number;
}

/** A thing (`run/41`) in words, with its page. */
function waitsOn(once: {
  readonly thing: string;
  readonly why: string;
  readonly expiresAt: number;
}): WaitsOn {
  const [kind = "", id = "", oid = ""] = once.thing.split("/", 3);
  const rest = { why: once.why, expiresAt: once.expiresAt };
  switch (kind) {
    case "run":
      return {
        words: `Build ${id} to finish`,
        path: `actions/runs/${id}`,
        ...rest,
      };
    case "commit":
      return {
        words: `Builds of ${id.slice(0, 7)} to finish`,
        path: `commit/${id}`,
        ...rest,
      };
    case "live":
      return {
        words: `${oid.slice(0, 7)} to go out to ${decodeURIComponent(id)}`,
        path: `commit/${oid}`,
        ...rest,
      };
    case "pull":
      return {
        words: `Pull request #${id} to merge or close`,
        path: `pull/${id}`,
        ...rest,
      };
    default:
      return { words: `Issue #${id} to close`, path: `issues/${id}`, ...rest };
  }
}

/** A watch as the page shows it. */
export interface MyWatch {
  readonly id: string;
  /** Its repository, which holds the watch (Unwatch goes there). */
  readonly repoId: number;
  /** Its repository's `owner/name`; null when the directory no longer has it. */
  readonly repo: string | null;
  readonly paths: readonly string[];
  /** What it waits on, once, in place of paths: in words, with its page; null: it watches paths. */
  readonly once: WaitsOn | null;
  /** The branch it follows, as given; null: the default branch, whichever it is. */
  readonly ref: string | null;
  /** When its thread last turned unread; null: never. */
  readonly lastRangAt: number | null;
}

/** A page of watches: the key the next page starts after (null on the last). */
export interface WatchPage {
  readonly items: readonly MyWatch[];
  readonly next: string | null;
  /** The repositories watched whole, on the first page only, at most WATCH_PAGE. */
  readonly repos: readonly MyRepo[];
  /** There are more of them than that. */
  readonly moreRepos: boolean;
}

/** A repository the viewer watches: they hear what's said in its issues and pull requests. */
export interface MyRepo {
  readonly repoId: number;
  readonly name: string;
  readonly since: number;
}

/** A paging key, as the Inbox mints it: `<repository id>:<watch id>`. */
export const watchKey = (k: string): boolean =>
  /^\d{1,15}:[\w.~-]{1,100}$/.test(k);

/** A page of the viewer's watches, after watch `after`. */
export async function myWatches(
  s: Services,
  after: string | null,
): Promise<WatchPage> {
  const ref = viewerInbox(s);
  const [answer, whole] = await s.withSeal(async (on) => {
    const access = await inboxAccess(s, on);
    s.budget.spend("inbox watches");
    if (after === null) s.budget.spend("inbox subscriptions");
    return Promise.all([
      InboxClient.watches(access, ref, { cursor: after, limit: WATCH_PAGE }),
      after === null
        ? InboxClient.subscriptions(access, ref, {
            cursor: null,
            limit: WATCH_PAGE,
          })
        : null,
    ]);
  });
  s.budget.spend("directory repos by id");
  const repos = await reposByIds(await s.directory(), [
    ...new Set([
      ...answer.watches.map((w) => w.repoId),
      ...(whole?.subscriptions ?? []).map((r) => r.repoId),
    ]),
  ]);
  const named = (id: number): string | null => {
    const r = repos.get(id);
    return r === undefined ? null : `${r.owner}/${r.name}`;
  };
  return {
    items: answer.watches.map((w) => ({
      id: w.watchId,
      repoId: w.repoId,
      repo: named(w.repoId),
      paths: w.paths,
      once: w.once === undefined ? null : waitsOn(w.once),
      ref: w.ref,
      lastRangAt: w.lastRangAt,
    })),
    next: answer.next,
    // A deleted repository is left out: nothing more is said there, and its watch goes with it.
    repos: (whole?.subscriptions ?? []).flatMap((r) => {
      const name = named(r.repoId);
      return name === null ? [] : [{ repoId: r.repoId, name, since: r.at }];
    }),
    moreRepos: whole !== null && whole.next !== null,
  };
}

/** Stops watching repository `repoId` whole; what it already sent stays. */
export async function unwatchRepo(s: Services, repoId: number): Promise<void> {
  viewerInbox(s);
  await onRepo(s, "repo unwatch all", (a) =>
    SubscriptionsClient.unsubscribe(a, repoId),
  );
}

/** Ends the viewer's watch `id` in repository `repoId`: the repository's to do. */
export async function unwatch(
  s: Services,
  repoId: number,
  id: string,
): Promise<void> {
  viewerInbox(s);
  await onRepo(s, "repo unwatch", (a) =>
    WatchesClient.deleteWatch(a, repoId, id),
  );
}
