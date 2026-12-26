// The Tenant's outcomes aspect (githost/githost#218): each issue closed as done here, written in the
// transaction that applies its `issues.closed` feed event (ingest-ops.ts applyEvent), and read for Home
// inside GET /agents/home. Rows: a write per issue closed as done, and a read of at most DONE_SCAN closings
// and their repositories (at most SCAN each).
import { isAgentId } from "@githost/directory/read";
import type * as FeedIngest from "../ingest/ingest.ts";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as MadeOps from "../reach/made-ops.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import type * as Reviews from "../reviews/reviews.ts";
import type { Done, Offered, ToTry } from "./outcomes.ts";
import * as OutcomesSql from "./outcomes-sql.ts";

/** How long a closing is kept: Home reaches back a week at most, and a day or two more for a weekend. */
const KEEP_MS = 9 * 86_400_000;
/** The closings Home hears of an owner: more than it lists, so that its count is one a reader can check (githost#1086). */
const DONE = 8;
/** What there is to try that it hears of an owner. */
const SHOWN = 3;
/** The newest closings read to find DONE the reader may see; past them, the answer says there's more. */
const DONE_SCAN = 10;
/** And of what there is to try, to find SHOWN. */
const SCAN = 6;
/**
 * The rows GET /agents/home reads for them, at most: 68 measured where both tables are full and each of the DONE_SCAN closings is
 * in a private repository of its own (reads.test, "reads a few rows"), each ranked for the reader, an
 * owner (the route is the Tenant's owners'), plus a fifth, and a pull request's title for
 * each of the DONE shown.
 */
const READ_ROWS = 82 + 2 * DONE;
/**
 * And for what there is to try: the reader's own SCAN and anybody's, at most as many repositories
 * ranked and issues looked up.
 */
const TRY_ROWS = 100;

/**
 * A feed event, as it's applied: an issue closed as done is one outcome, where a merge or a push did it (its payload
 * names the pull request or the commit) or an agent closed it by itself; one opened again takes its outcome away. Anything
 * else, nothing: a person who closed one by hand knows that they did (githost/githost#1114).
 */
function applied(context: Tenant.Context, e: FeedIngest.FeedEvent): void {
  if (e.subject.kind !== "issue") return;
  const issue = Number(e.subject.id);
  if (!Number.isSafeInteger(issue)) return;
  if (e.kind === "issues.reopened") {
    OutcomesSql.reopened(context.sql, e.repoId, issue);
    return;
  }
  if (e.kind !== "issues.closed") return;
  // Closed, but not done: there's nothing to see or to try.
  const { stateReason } = e.payload;
  if (stateReason === "not_planned" || stateReason === "duplicate") {
    OutcomesSql.removeOffer(context.sql, e.repoId, issue);
    return;
  }
  const { pull, commitOid } = e.payload;
  const byPull = typeof pull === "number";
  const byPush = !byPull && typeof commitOid === "string";
  if (!byPull && !byPush && (e.actorId === null || !isAgentId(e.actorId)))
    return;
  OutcomesSql.insert(context.sql, {
    repoId: e.repoId,
    issue,
    pull: byPull ? pull : null,
    ...(byPush ? { commit: commitOid } : {}),
    title: e.title ?? "",
    closedAt: e.at,
  });
}

/**
 * What got done here since `since`, for the reader: the newest DONE they may read now, by the
 * Tenant's own roles on its repositories (one moved away or deleted ranks nothing), and whether more
 * closed since. Never a count. A private issue's title never leaves the Tenant for someone who can't read it.
 */
function done(access: Tenant.ContextAccess, since: number, now: number): Done {
  const reader = TenantAuth.readerOf(access);
  const { rows, scanned } = OutcomesSql.newest(access.context.sql, {
    since: Math.max(since, now - KEEP_MS),
    scan: DONE_SCAN,
    rank: DirectoryOps.readerRank(reader, false),
    least: ReachSql.rankOf("read"),
    granted: DirectoryOps.readerGrants(reader),
  });
  const closed = rows.toSorted((a, b) => b.closedAt - a.closedAt);
  return {
    closed: closed.slice(0, DONE).map((o) => ({
      ...o,
      pullTitle:
        o.pull === null
          ? undefined
          : OutcomesSql.pullTitle(access.context.sql, o.repoId, o.pull),
    })),
    more: closed.length > DONE || scanned === DONE_SCAN,
  };
}

/**
 * What a closed issue offers to try, as its last comments stand (githost/githost#716): the newest by
 * an agent that may write in the repository. The repository sends it as the issue closes, so that's
 * judged then, by the roles here, and again when a comment there changes. An offer is a button on
 * somebody's Home, so nobody who can only read there may put one up, or point one somewhere else: an
 * agent whose offer is up and that can't write there any more may reword it, or take it back.
 */
function offered(
  context: Tenant.Context,
  entry: Pick<
    Reviews.Entry,
    "repoId" | "number" | "title" | "authorId" | "closedAt"
  >,
  offers: readonly Offered[],
): void {
  const { sql } = context;
  const { repoId, number, closedAt } = entry;
  const up = OutcomesSql.selectOffer(sql, repoId, number);
  if (closedAt === null) return;
  for (const o of offers) {
    const writes =
      MadeOps.rankOn(context, repoId, o.authorId, {
        public: false,
        direct: true,
      }) >= ReachSql.rankOf("write");
    if (!writes && (o.authorId !== up?.authorId || o.href !== up.href))
      continue;
    // Its picture is part of what it put up: the one that was there, or none.
    const image = writes || o.image?.src === up?.image?.src ? o.image : null;
    OutcomesSql.putOffer(sql, {
      ...o,
      image,
      repoId,
      issue: number,
      title: entry.title,
      openedBy: entry.authorId,
      closedAt,
    });
    return;
  }
  if (up !== undefined) OutcomesSql.removeOffer(sql, repoId, number);
}

/**
 * What there is to try here, for the reader: at most SHOWN from the issues closed since `since` that they
 * may read now, those they opened first, then the newest, and whether there's more.
 */
function toTry(
  access: Tenant.ContextAccess,
  since: number,
  now: number,
): ToTry {
  const reader = TenantAuth.readerOf(access);
  const { rows, whole } = OutcomesSql.toTry(access.context.sql, {
    reader: TenantAuth.principalOf(access).id,
    since: Math.max(since, now - KEEP_MS),
    scan: SCAN,
    rank: DirectoryOps.readerRank(reader, false),
    least: ReachSql.rankOf("read"),
    granted: DirectoryOps.readerGrants(reader),
  });
  return { offers: rows.slice(0, SHOWN), more: rows.length > SHOWN || !whole };
}

/** A page of closings older than the 9 days: how many went. */
const prune = (context: Tenant.Context, now: number, limit: number): number =>
  OutcomesSql.prune(context.sql, now - KEEP_MS, limit);

export {
  applied,
  done,
  DONE,
  DONE_SCAN,
  KEEP_MS,
  offered,
  prune,
  READ_ROWS,
  SCAN,
  SHOWN,
  toTry,
  TRY_ROWS,
};
