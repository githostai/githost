// The feed aspect's reads (event-path.md, piece C): the Tenant's events as a reader may see them, its
// head, its agents' activity, and the fed-views pull (org-views-design.md): one page of
// repositories, reviews or events for the merge, with the reader's role signature. Each is a bounded
// read: a page scans at most MAX_SCAN rows of the feed's own index, and ranks the reader by the one
// rule on at most MAX_RANKED of their repositories, each once, so an event shows only where its
// repository does.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { ZERO_OID } from "../../refs/refs.ts";
import { isAgentId } from "@githost/directory/read";
import * as DeletedIssuesSql from "../deleted-issues/deleted-issues-sql.ts";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Directory from "../directory/directory.ts";
import * as MadeOps from "../reach/made-ops.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as ReviewsOps from "../reviews/reviews-ops.ts";
import * as WikiTextOps from "../wiki-text/wiki-text-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as ViewsSql from "../views/views-sql.ts";
import * as TimelineSql from "../timeline/timeline-sql.ts";
import * as EventPermissions from "../../events/event-permissions.ts";
import * as FeedSql from "./feed-sql.ts";
import type * as Feed from "./feed.ts";
import { MAX_AGENTS, NO_SIG, REPOS_COUNTED } from "./feed.ts";

/** Most rows one page scans for a reader who sees few: a short page and a cursor, never more work. */
const MAX_SCAN = 1000;
/** Most repositories one page ranks the reader on: each is a few rows of their access read. */
const MAX_RANKED = 50;
/** Rows read per scan step. */
const STEP = 100;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** A feed cursor: the seq the next page starts below. */
function seqOf(cursor: string): number {
  const seq = Number(cursor);
  return Number.isSafeInteger(seq) && seq > 0
    ? seq
    : contract("cursor is not one this feed gave");
}

/**
 * A push event without the ids its repository took back, for a reader who can't write there (`null`
 * in their place): of one at or before the ref's last deletion or forced update, what it moved from,
 * and unless it's that update itself, what it moved to. The feed can't ask whether a branch reaches
 * them still, so it says less than the ref log might. It goes by the reader's role, where the ref log
 * goes by can(): a writer's read-only token reads the ids here. At most two seeks.
 */
function withoutTakenBack(
  sql: SqlStorage,
  r: FeedSql.EventRow,
  payload: Feed.Item["payload"],
): Feed.Item["payload"] {
  const ref = payload["ref"];
  if (r.kind !== "refs.pushed" || typeof ref !== "string") return payload;
  if (r.rank >= ReachSql.rankOf("write")) return payload;
  const last = FeedSql.selectReplaced(sql, r.repoId, ref);
  const all = ref.startsWith(FeedSql.ALL_TAGS)
    ? FeedSql.selectReplaced(sql, r.repoId, FeedSql.ALL_TAGS)
    : 0;
  if (r.seq > last && r.seq > all) return payload;
  const hide = (oid: unknown): unknown => (oid === ZERO_OID ? oid : null);
  return {
    ...payload,
    old: hide(payload["old"]),
    new: r.seq < last || r.seq <= all ? hide(payload["new"]) : payload["new"],
  };
}

/**
 * A feed row's subject. Every event is written with one, so a row without it is damaged: a list
 * leaves it out, with a line in the log, rather than failing the whole page for one row.
 */
function subjectOf(r: {
  readonly seq: number;
  readonly subjectKind: string | null;
  readonly subjectId: string | null;
}): Feed.Item["subject"] | undefined {
  if (r.subjectKind !== null && r.subjectId !== null)
    return { kind: r.subjectKind, id: r.subjectId };
  console.warn("feed: row " + String(r.seq) + " has no subject, left out");
  return undefined;
}

function itemOf(sql: SqlStorage, r: FeedSql.EventRow): Feed.Item | null {
  const subject = subjectOf(r);
  if (subject === undefined) return null;
  const payload: unknown = JSON.parse(r.payload);
  return {
    seq: r.seq,
    at: r.at,
    repoId: r.repoId,
    actorId: r.actorId,
    kind: r.kind,
    payload:
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? withoutTakenBack(sql, r, Object.fromEntries(Object.entries(payload)))
        : {},
    subject,
    title: r.title,
  };
}

/**
 * An event as the reader is shown it, or null: its repository is theirs to read, and its kind is
 * theirs too, by their token's and grant's permissions, unless any visitor reads it.
 */
/**
 * `rows` with the reader's rank on each one's repository, read once a repository a request: `ranks`
 * carries what's read across a page's steps. A page ranks at most MAX_RANKED repositories, so a scan
 * through many that each hold an event or two costs no more: `rows` ends before the first row whose
 * repository there's no room left to rank, and `cut` says the page ends there, with a cursor.
 */
function ranked(
  sql: SqlStorage,
  step: readonly FeedSql.FeedRow[],
  rank: ReachSql.RankSql,
  ranks: Map<number, FeedSql.RepoRank>,
): { readonly rows: FeedSql.EventRow[]; readonly cut: boolean } {
  const unread = [...new Set(step.map((r) => r.repoId))].filter(
    (id) => !ranks.has(id),
  );
  const room = Math.max(0, MAX_RANKED - ranks.size);
  const read = FeedSql.repoRanks(sql, unread.slice(0, room), rank);
  for (const id of unread.slice(0, room)) ranks.set(id, read.get(id) ?? GONE);
  const rows: FeedSql.EventRow[] = [];
  for (const r of step) {
    const held = ranks.get(r.repoId);
    if (held === undefined) return { rows, cut: true };
    rows.push({ ...r, ...held });
  }
  return { rows, cut: false };
}

/** A repository no longer here: nobody's, and not open. */
const GONE: FeedSql.RepoRank = { rank: 0, open: 0 };

function shown(
  sql: SqlStorage,
  r: FeedSql.EventRow,
  granted: readonly number[] | null,
  lacks: ReadonlySet<EventPermissions.ReadPermission>,
): Feed.Item | null {
  if (!DirectoryOps.readerSees(r, granted)) return null;
  const item = itemOf(sql, r);
  if (item === null || lacks.size === 0 || r.open === 1) return item;
  return EventPermissions.needed(item.kind, item.payload).some((p) =>
    lacks.has(p),
  )
    ? null
    : item;
}

/** The permissions whose events a read leaves out for the reader, as an answer says them once. */
function withheldFrom(
  context: Tenant.Context,
  reader: Directory.Reader,
  repoId: number | null,
  now: number,
): { readonly withheld?: readonly string[] } {
  const lacks = EventPermissions.missing(
    DirectoryOps.readerOn(context, reader, repoId, now),
  );
  return lacks.size === 0 ||
    (repoId !== null &&
      DirectorySql.selectRepo(context.sql, repoId)?.visibility === "public")
    ? {}
    : { withheld: [...lacks] };
}

/**
 * `GET /feed/events`: the events the reader sees, newest first, a page of at most `limit`. The
 * cursor resumes below the last row scanned (null once the feed is done); one from before the
 * window is 410 `cursor-gone`, so a reader knows it missed what was pruned.
 */
function events(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: Feed.EventsQuery,
  now: number,
): Feed.EventsAnswer {
  let before = q.cursor === null ? null : seqOf(q.cursor);
  if (before !== null && before <= FeedSql.selectLowSeq(context.sql))
    throw new HttpError({
      status: 410,
      type: "cursor-gone",
      message:
        "That page of the feed is older than its window; start again from the newest.",
    });
  const as = DirectoryOps.readerOn(context, reader, q.repoId, now);
  const rank = DirectoryOps.readerRank(as, q.repoId !== null);
  const granted = DirectoryOps.readerGrants(as, now);
  const lacks = EventPermissions.missing(as);
  const ranks = new Map<number, FeedSql.RepoRank>();
  const out: Feed.Item[] = [];
  let scanned = 0;
  while (out.length < q.limit && scanned < MAX_SCAN) {
    const step = FeedSql.eventsPage(context.sql, {
      before,
      actorId: q.actorId,
      repoId: q.repoId,
      limit: STEP,
    });
    const { rows, cut } = ranked(context.sql, step, rank, ranks);
    const there = new Set(DeletedIssuesSql.without(context.sql, rows));
    for (const r of rows) {
      scanned++;
      before = r.seq;
      // One about a deleted issue is passed over, as one the reader can't see is.
      const item = there.has(r) ? shown(context.sql, r, granted, lacks) : null;
      if (item !== null) out.push(item);
      if (out.length === q.limit) break;
    }
    if (cut) break;
    if (step.length < STEP && out.length < q.limit)
      return { events: out, cursor: null };
  }
  return { events: out, cursor: before === null ? null : String(before) };
}

/**
 * The tail for the merge: the events after `after` the reader sees, oldest first, at most `limit`,
 * scanning at most MAX_SCAN rows. `head` is where the next tail resumes: the last row scanned, or
 * the feed's newest once none is left, so a filter that matches nothing doesn't hold a reader's
 * position back until the window passes it.
 * `cursor` is non-null only when it stopped with more to read. A position below the window is 410
 * `cursor-gone`: what was pruned in between is lost to this reader.
 */
function tail(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: {
    readonly after: number;
    readonly limit: number;
    readonly actorId: number | null;
    readonly repoId: number | null;
  },
  now: number,
): { events: Feed.Item[]; cursor: string | null; head: number } {
  if (q.after < FeedSql.selectLowSeq(context.sql) - 1)
    throw new HttpError({
      status: 410,
      type: "cursor-gone",
      message:
        "Events after that position were pruned from the feed; start again from the newest.",
    });
  const as = DirectoryOps.readerOn(context, reader, q.repoId, now);
  const rank = DirectoryOps.readerRank(as, q.repoId !== null);
  const granted = DirectoryOps.readerGrants(as, now);
  const lacks = EventPermissions.missing(as);
  const ranks = new Map<number, FeedSql.RepoRank>();
  const out: Feed.Item[] = [];
  let head = q.after;
  let scanned = 0;
  while (scanned < MAX_SCAN) {
    const step = FeedSql.eventsAfter(context.sql, {
      after: head,
      actorId: q.actorId,
      repoId: q.repoId,
      limit: STEP,
    });
    const { rows, cut } = ranked(context.sql, step, rank, ranks);
    const there = new Set(DeletedIssuesSql.without(context.sql, rows));
    for (const r of rows) {
      scanned++;
      head = r.seq;
      // One about a deleted issue is passed over, as one the reader can't see is.
      const item = there.has(r) ? shown(context.sql, r, granted, lacks) : null;
      if (item !== null) out.push(item);
      if (out.length === q.limit)
        return { events: out, cursor: String(head), head };
    }
    if (cut) break;
    if (step.length < STEP)
      return {
        events: out,
        cursor: null,
        head: Math.max(head, FeedSql.selectHead(context.sql).seq),
      };
  }
  return { events: out, cursor: String(head), head };
}

/** `GET /feed/head`: the newest event, and the Tenant's epoch: what the merge's head cache holds. */
function head(context: Tenant.Context): Feed.Head {
  return { ...FeedSql.selectHead(context.sql), epoch: context.entity.epoch };
}

/**
 * `GET /feed/agents`: the owner's agents this Tenant holds (≤ MAX_AGENTS), or those among `ids`
 * (≤ MAX_AGENTS; any other account is left out), each with its latest event's and latest push's
 * times at any Tenant (its home's actor_feed, a row each), and how many repositories it holds a
 * grant on, here and at other Tenants, counted to REPOS_COUNTED: a fixed number of rows an agent.
 * Where its newest session stands only for one whose statuses the caller `reads`.
 */
function agents(
  context: Tenant.Context,
  ids: readonly number[] | null,
  reads: (agentId: number) => boolean,
): Feed.AgentsAnswer {
  const owner = context.entity.tenantId;
  const rows =
    ids === null
      ? DirectorySql.selectAgentsOf(context.sql, owner, MAX_AGENTS)
      : DirectorySql.selectAccounts(context.sql, ids).filter(
          (a) => a.kind === "Bot" && a.ownerId === owner,
        );
  return {
    agents: rows.map((a) => {
      const made = MadeOps.of(context, a.accountId);
      const from = made?.anchorId ?? a.accountId;
      const only = made?.repos ?? null;
      const here = FeedSql.grantedRepos(context.sql, from, only, REPOS_COUNTED);
      return {
        agentId: a.accountId,
        ...ViewsSql.latestActed(context.sql, a.accountId),
        repos: Math.min(
          REPOS_COUNTED,
          here +
            ViewsSql.countGrants(context.sql, from, only, REPOS_COUNTED - here),
        ),
        now: reads(a.accountId)
          ? TimelineSql.selectAgentNow(context.sql, a.accountId)
          : null,
      };
    }),
  };
}

/** teamsOf reads at most this many; a reader with as many may have more, so isn't signed. */
const SIG_TEAMS = 100;

/**
 * The reader's role signature here: a hash of every input of the rule its pages depend on, so two
 * readers with one signature see the same pages (org-views-design.md, "Pages by role signature").
 * Of the reader and the person at its chain's root, the member role and sorted teams; the org's base role; an agent grant's
 * repositories and a token's. A reader the inputs don't describe gets NO_SIG: an owner here (the
 * owner term reads the account itself), a direct grant, an expiring grant, or too many teams.
 */
async function signature(
  context: Tenant.Context,
  reader: Directory.Reader,
): Promise<string> {
  switch (reader.kind) {
    case "all":
      return NO_SIG;
    case "public":
      return "public";
    case "account":
      break;
  }
  const { sql } = context;
  if (reader.grant !== null && reader.grant.expiresAt !== null) return NO_SIG;
  const links: {
    readonly m: string | null;
    readonly t: readonly number[];
  }[] = [];
  for (const [i, accountId] of reader.accounts.entries()) {
    // The agents between a reader and its person cap nothing (ReachSql.lowestRank).
    if (i > 0 && isAgentId(accountId)) continue;
    if (ReachSql.ownsHere(sql, accountId) || ReachSql.hasAccess(sql, accountId))
      return NO_SIG;
    const teams = ReachSql.teamsOf(sql, accountId);
    if (teams.length >= SIG_TEAMS) return NO_SIG;
    links.push({
      m: ReachSql.selectMember(sql, accountId)?.role ?? null,
      t: teams,
    });
  }
  const sorted = (ids: readonly number[]): readonly number[] =>
    [...ids].sort((a, b) => a - b);
  const inputs = JSON.stringify({
    v: 1,
    base: ReachSql.selectBase(sql),
    links,
    grant:
      reader.grant === null
        ? null
        : reader.grant.repos === "all" || reader.grant.repos === "roles"
          ? reader.grant.repos
          : sorted(reader.grant.repos),
    token: reader.tokenRepos === null ? null : sorted(reader.tokenRepos),
    // Which events a narrowed reader is shown; the same for two who lack the same.
    lacks: [...EventPermissions.missing(reader)],
  });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(inputs),
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest).slice(0, 18)))
    .replaceAll("+", "-")
    .replaceAll("/", "_");
}

/**
 * `GET /feed/pull`: one page for the merge, ranked for the reader as its own read would rank it
 * (each scans at most 2,000 rows), with the reader's signature and the Tenant's epoch. Repositories
 * in the order asked, reviews by last update, events newest first: the orders the merge merges by.
 */
async function pull(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: Feed.PullQuery,
  now: number,
): Promise<Feed.PullAnswer> {
  const ranked = {
    sig: await signature(context, reader),
    epoch: context.entity.epoch,
  };
  switch (q.kind) {
    case "repos": {
      const page = await DirectoryOps.listRepos(
        context,
        reader,
        {
          ownerId: null,
          sort: q.order?.sort ?? "name",
          direction: q.order?.direction ?? "asc",
          cursor: q.cursor,
          limit: q.limit,
        },
        now,
      );
      return { repos: page.repos, cursor: page.next, ...ranked };
    }
    case "search": {
      // In directory-narrow.ts's order: every source keys a match the same way, so the merge
      // interleaves them exactly.
      const page = DirectoryOps.search(
        context,
        reader,
        q.q ?? "",
        q.search ?? {},
        q.cursor,
        q.limit,
        now,
      );
      return {
        repos: page.repos,
        cursor: page.cursor,
        ...(page.total === undefined ? {} : { total: page.total }),
        ...ranked,
      };
    }
    case "wikis":
      return {
        ...WikiTextOps.found(
          context,
          reader,
          q.q ?? "",
          q.wikis ?? {},
          q.limit,
          now,
        ),
        cursor: null,
        ...ranked,
      };
    case "reviews":
    case "waiting": {
      const filter = q.filter ?? "all";
      const page = ReviewsOps.list(
        context,
        reader,
        {
          filter,
          state: q.state ?? "open",
          repoId: q.repoId,
          kind: q.reviewKind,
          q: q.q,
          sort: q.kind === "waiting" ? "waiting" : "updated",
          narrow: q.narrow ?? undefined,
          cursor: q.cursor,
          limit: q.limit,
        },
        now,
      );
      // The reader's own reviews are theirs alone.
      return {
        reviews: page.reviews,
        cursor: page.cursor,
        ...(page.total === undefined ? {} : { total: page.total }),
        ...(page.withheld === undefined ? {} : { withheld: page.withheld }),
        ...(page.incomplete === true ? { incomplete: true } : {}),
        ...ranked,
        sig: filter === "all" ? ranked.sig : NO_SIG,
      };
    }
    case "events": {
      const withheld = withheldFrom(context, reader, q.repoId, now);
      if (q.after !== null) {
        const t = tail(
          context,
          reader,
          {
            after: q.after,
            limit: q.limit,
            actorId: q.actorId,
            repoId: q.repoId,
          },
          now,
        );
        return { ...t, ...withheld, ...ranked };
      }
      const page = events(
        context,
        reader,
        {
          cursor: q.cursor,
          limit: q.limit,
          actorId: q.actorId,
          repoId: q.repoId,
        },
        now,
      );
      return {
        events: page.events,
        cursor: page.cursor,
        head: FeedSql.selectHead(context.sql).seq,
        ...withheld,
        ...ranked,
      };
    }
  }
}

export { MAX_AGENTS, agents, events, head, pull, signature, subjectOf, tail };
