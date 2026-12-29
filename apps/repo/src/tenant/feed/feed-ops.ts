// The feed aspect's reads (event-path.md, piece C): the Tenant's events as a reader may see them, its
// head, its agents' activity, and the fed-views pull (org-views-design.md): one page of
// repositories, reviews or events for the merge, with the reader's role signature. Each is a bounded
// read: a page scans at most MAX_SCAN rows of the feed's own index, and ranks the reader by the one
// rule on at most MAX_RANKED of their repositories, each once (MAX_ACTED where it goes by repository), so an event shows only where its
// repository does.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { ZERO_OID } from "../../refs/refs.ts";
import { isAgentId } from "@githost/directory/read";
import { waitsForPlace } from "@githost/lib/machine-state";
import type { Stands } from "@githost/lib/standing";
import * as DeletedIssuesSql from "../deleted-issues/deleted-issues-sql.ts";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Directory from "../directory/directory.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as ReviewsOps from "../reviews/reviews-ops.ts";
import * as WikiTextOps from "../wiki-text/wiki-text-ops.ts";
import type * as Tenant from "../tenant.ts";
import * as ViewsSql from "../views/views-sql.ts";
import * as TimelineSql from "../timeline/timeline-sql.ts";
import * as EventPermissions from "../../events/event-permissions.ts";
import * as CreatorPath from "@githost/lib/creator-path";
import * as NeedsSql from "../needs/needs-sql.ts";
import * as ListingOps from "../listing/listing-ops.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import * as Listing from "../listing/listing.ts";
import * as Standing from "../listing/standing.ts";
import * as FeedSql from "./feed-sql.ts";
import type * as Feed from "./feed.ts";
import {
  MAX_AGENTS,
  NO_SIG,
  REPOS_COUNTED,
  SAID_SHOWN,
  untilOf,
} from "./feed.ts";

/** Most rows one page scans for a reader who sees few: a short page and a cursor, never more work. */
const MAX_SCAN = 1000;
/** Most repositories one page ranks the reader on: each is a few rows of their access read. */
const MAX_RANKED = 50;
/**
 * Most repositories an actor's events are read from: the newest made of those they acted in. Past them the
 * answer is `incomplete`. Each is a seek, and a few rows of the reader's access read. Those the reader
 * doesn't read are among the 500 too. Should anybody come near it: walk on until 500 that the reader reads
 * are found, with a higher limit on all of them.
 */
const MAX_ACTED = 500;
/**
 * How long an event may take to reach the feed and still be found by its moment. The feed is in the order
 * events came, so one that came late stands after some that are newer than it.
 */
const LATE_MS = 60_000;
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
  const shown =
    typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? withoutTakenBack(sql, r, Object.fromEntries(Object.entries(payload)))
      : {};
  return {
    seq: r.seq,
    at: r.at,
    repoId: r.repoId,
    actorId: r.actorId,
    kind: r.kind,
    payload: shown,
    subject,
    // A push's title goes with its commit's id: words somebody took back.
    title: r.kind === "refs.pushed" && shown["new"] === null ? null : r.title,
  };
}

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

/**
 * An event as the reader is shown it, or null: its repository is theirs to read, and its kind is
 * theirs too, by their token's and grant's permissions, unless any visitor reads it.
 */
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
): { readonly withheld?: readonly string[] } {
  const lacks = EventPermissions.missing(
    DirectoryOps.readerOn(context, reader, repoId),
  );
  return lacks.size === 0 ||
    (repoId !== null &&
      DirectorySql.selectRepo(context.sql, repoId)?.visibility === "public")
    ? {}
    : { withheld: [...lacks] };
}

/** An actor's events, or everybody's, here in the repositories the reader reads, one after another as the feed has them. */
interface Acted {
  /** The next of them, at most `limit`; fewer once there are no more. */
  readonly next: (limit: number) => readonly FeedSql.FeedRow[];
  readonly more: () => boolean;
  /** They're in more than MAX_ACTED repositories. */
  readonly incomplete: boolean;
}

/**
 * One actor's events past `from`, or everybody's (null), for one reader. The repositories they acted in come first, and the reader's
 * rank on each: only the events of those the reader reads are walked. So nothing in the answer, a cursor
 * or a short page included, rests on what they did anywhere else.
 */
function actedBy(
  context: Tenant.Context,
  q: {
    readonly actorId: number | null;
    readonly repoId: number | null;
    readonly from: number | null;
    readonly way: FeedSql.Way;
  },
  rank: ReachSql.RankSql,
  granted: readonly number[] | null,
  ranks: Map<number, FeedSql.RepoRank>,
): Acted {
  const { sql } = context;
  const { actorId, way } = q;
  const acted =
    q.repoId !== null
      ? [q.repoId]
      : FeedSql.actorRepos(sql, actorId, MAX_ACTED + 1);
  // Everybody's are read some other way where they're in too many, so nobody's rank is asked for.
  if (actorId === null && acted.length > MAX_ACTED)
    return { incomplete: true, more: () => false, next: () => [] };
  for (const [id, held] of FeedSql.repoRanks(
    sql,
    acted.slice(0, MAX_ACTED),
    rank,
  ))
    if (DirectoryOps.readerSees({ ...held, repoId: id }, granted))
      ranks.set(id, held);
  // Where each repository's next event is, the one that comes first at the end.
  const comesLater = (
    a: { readonly seq: number },
    b: { readonly seq: number },
  ): number => (way === "older" ? a.seq - b.seq : b.seq - a.seq);
  const heads = FeedSql.actorHeads(sql, {
    actorId,
    repoIds: [...ranks.keys()],
    from: q.from,
    way,
  }).sort(comesLater);
  return {
    incomplete: acted.length > MAX_ACTED,
    more: () => heads.length > 0,
    next: (limit) => {
      const rows: FeedSql.FeedRow[] = [];
      while (rows.length < limit) {
        const head = heads.pop();
        if (head === undefined) break;
        const run = FeedSql.actorRun(sql, {
          actorId,
          repoId: head.repoId,
          from: head.seq,
          until: heads.at(-1)?.seq ?? null,
          way,
          limit: limit - rows.length,
        });
        rows.push(...run);
        const [after] = FeedSql.actorHeads(sql, {
          actorId,
          repoIds: [head.repoId],
          from: run.at(-1)?.seq ?? head.seq,
          way,
        });
        if (after === undefined) continue;
        const at = heads.findIndex((h) => comesLater(h, after) > 0);
        heads.splice(at === -1 ? heads.length : at, 0, after);
      }
      return rows;
    },
  };
}

/**
 * `GET /feed/events`: the events the reader sees, newest first, a page of at most `limit`. The
 * cursor resumes below the last row scanned (null once the feed is done, or, of one actor's, once nothing
 * older is left where the reader reads); one from before the
 * window is 410 `cursor-gone`, so a reader knows it missed what was pruned. A cursor at a moment
 * (Feed.untilCursor) starts at the newest event before it: none, where that's before the window.
 */
function events(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: Feed.EventsQuery,
): Feed.EventsAnswer {
  const until = q.cursor === null ? undefined : untilOf(q.cursor);
  let before =
    until !== undefined
      ? FeedSql.seqFrom(context.sql, until + LATE_MS)
      : q.cursor === null
        ? null
        : seqOf(q.cursor);
  const low = FeedSql.selectLowSeq(context.sql);
  if (until !== undefined && before !== null && before <= low)
    return { events: [], cursor: null };
  if (before !== null && before <= low)
    throw new HttpError({
      status: 410,
      type: "cursor-gone",
      message:
        "That page of the feed is older than its window; start again from the newest.",
    });
  const as = DirectoryOps.readerOn(context, reader, q.repoId);
  const rank = DirectoryOps.readerRank(as, q.repoId !== null);
  const granted = DirectoryOps.readerGrants(as);
  const lacks = EventPermissions.missing(as);
  let ranks = new Map<number, FeedSql.RepoRank>();
  const out: Feed.Item[] = [];
  const kinds = q.kinds === undefined ? null : new Set(q.kinds);
  let scanned = 0;
  let last: number | undefined;
  /** Whether the scan met a repository the reader doesn't read. */
  let unread = false;
  let acted =
    q.actorId === null
      ? null
      : actedBy(
          context,
          { actorId: q.actorId, repoId: q.repoId, from: before, way: "older" },
          rank,
          granted,
          ranks,
        );
  const said = acted?.incomplete === true ? { incomplete: true as const } : {};
  /**
   * From here on, only the repositories the reader reads are walked: the scan came up short for what's in the
   * others, which a page would otherwise be blank for (githost#869). False where they're too many to know.
   */
  const byRepository = (): boolean => {
    if (q.repoId !== null) return false;
    const held = new Map<number, FeedSql.RepoRank>();
    const only = actedBy(
      context,
      { actorId: null, repoId: null, from: before, way: "older" },
      rank,
      granted,
      held,
    );
    if (only.incomplete) return false;
    ranks = held;
    acted = only;
    scanned = 0;
    return true;
  };
  while (out.length < q.limit) {
    if (scanned >= MAX_SCAN) {
      if (acted !== null || !unread || !byRepository()) break;
      continue;
    }
    const step: readonly FeedSql.FeedRow[] =
      acted === null
        ? FeedSql.eventsPage(context.sql, {
            before,
            repoId: q.repoId,
            limit: STEP,
          })
        : acted.next(scanned === 0 ? q.limit : STEP);
    const { rows, cut } = ranked(context.sql, step, rank, ranks);
    const there = new Set(DeletedIssuesSql.without(context.sql, rows));
    for (const r of rows) {
      scanned++;
      before = r.seq;
      last = r.at;
      unread ||= !DirectoryOps.readerSees(r, granted);
      // One about a deleted issue is passed over, as one the reader can't see is, and one of another kind.
      const item =
        there.has(r) &&
        (kinds === null || kinds.has(r.kind)) &&
        (until === undefined || r.at < until)
          ? shown(context.sql, r, granted, lacks)
          : null;
      if (item !== null) out.push(item);
      if (out.length === q.limit) break;
    }
    if (acted !== null) {
      if (before === (step.at(-1)?.seq ?? before) && !acted.more())
        return { events: out, cursor: null, ...said };
      continue;
    }
    if (cut) {
      if (out.length === q.limit || !byRepository()) break;
      continue;
    }
    if (step.length < STEP && out.length < q.limit)
      return { events: out, cursor: null };
  }
  return {
    events: out,
    cursor: before === null ? null : String(before),
    ...(last === undefined ? {} : { readTo: last }),
    ...said,
  };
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
): Feed.TailAnswer {
  if (q.after < FeedSql.selectLowSeq(context.sql) - 1)
    throw new HttpError({
      status: 410,
      type: "cursor-gone",
      message:
        "Events after that position were pruned from the feed; start again from the newest.",
    });
  const as = DirectoryOps.readerOn(context, reader, q.repoId);
  const rank = DirectoryOps.readerRank(as, q.repoId !== null);
  const granted = DirectoryOps.readerGrants(as);
  const lacks = EventPermissions.missing(as);
  const ranks = new Map<number, FeedSql.RepoRank>();
  const out: Feed.Item[] = [];
  let head = q.after;
  let scanned = 0;
  const newest = FeedSql.selectHead(context.sql).seq;
  // Asked again and again while nothing happens: then an actor's repositories needn't be looked for.
  if (q.actorId !== null && newest <= q.after)
    return { events: out, cursor: null, head };
  const acted =
    q.actorId === null
      ? null
      : actedBy(
          context,
          { actorId: q.actorId, repoId: q.repoId, from: q.after, way: "newer" },
          rank,
          granted,
          ranks,
        );
  const said = acted?.incomplete === true ? { incomplete: true as const } : {};
  while (scanned < MAX_SCAN) {
    const step =
      acted === null
        ? FeedSql.eventsAfter(context.sql, {
            after: head,
            repoId: q.repoId,
            limit: STEP,
          })
        : acted.next(scanned === 0 ? q.limit : STEP);
    const { rows, cut } = ranked(context.sql, step, rank, ranks);
    const there = new Set(DeletedIssuesSql.without(context.sql, rows));
    for (const r of rows) {
      scanned++;
      head = r.seq;
      // One about a deleted issue is passed over, as one the reader can't see is.
      const item = there.has(r) ? shown(context.sql, r, granted, lacks) : null;
      if (item !== null) out.push(item);
      if (out.length === q.limit) break;
    }
    if (acted !== null && head === (step.at(-1)?.seq ?? head) && !acted.more())
      return {
        events: out,
        cursor: null,
        head: Math.max(head, newest),
        ...said,
      };
    if (cut || out.length === q.limit) break;
    if (acted === null && step.length < STEP)
      return { events: out, cursor: null, head: Math.max(head, newest) };
  }
  return { events: out, cursor: String(head), head, ...said };
}

/** `GET /feed/head`: the newest event, and the Tenant's epoch: what the merge's head cache holds. */
function head(context: Tenant.Context): Feed.Head {
  return { ...FeedSql.selectHead(context.sql), epoch: context.entity.epoch };
}

/** The latest of these times that are known; null when none is. */
function latestOf(...times: readonly (number | null)[]): number | null {
  const at = Math.max(0, ...times.map((t) => t ?? 0));
  return at === 0 ? null : at;
}

/**
 * `GET /feed/agents`: the owner's agents this Tenant holds (≤ MAX_AGENTS), or those among `ids`
 * (≤ MAX_AGENTS; any other account is left out), each with its latest event's and latest push's
 * times at any Tenant (its home's actor_feed, a row each), and how many repositories it was added to,
 * counted to REPOS_COUNTED: its own rows here, and its grants at other Tenants. A fixed number of rows an agent.
 * Its roles too for whoever `manages` them.
 * Where its newest session stands, and what it did that left nothing on githost, only for one whose
 * statuses the caller `reads`.
 */
function agents(
  context: Tenant.Context,
  ids: readonly number[] | null,
  reads: (agentId: number) => boolean,
  manages: boolean,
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
      const here = FeedSql.ownRoles(context.sql, a.accountId, REPOS_COUNTED);
      const elsewhere = ViewsSql.countGrants(
        context.sql,
        a.accountId,
        REPOS_COUNTED,
      );
      const highest = Math.max(here.rank, elsewhere.rank);
      // Past the cap, one of those not counted may be higher.
      const known =
        highest === ReachSql.rankOf("admin") || elsewhere.n < REPOS_COUNTED;
      const told = reads(a.accountId);
      const acted = ViewsSql.latestActed(context.sql, a.accountId);
      const listed = told
        ? ListingSql.selectActed(context.sql, a.accountId)
        : undefined;
      return {
        agentId: a.accountId,
        ...acted,
        lastAt: told
          ? latestOf(acted.lastAt, listed?.actedAt ?? null)
          : acted.lastAt,
        repos: Math.min(REPOS_COUNTED, here.n + elsewhere.n),
        ...(manages
          ? {
              roles: {
                every: ReachSql.roleAt(
                  ReachSql.heldAll(context.sql, a.accountId),
                ),
                highest: known ? ReachSql.roleAt(highest) : null,
              },
            }
          : {}),
        now: told
          ? TimelineSql.selectAgentNow(
              context.sql,
              a.accountId,
              listed?.row.run,
            )
          : null,
      };
    }),
  };
}

/** An agent's words as a row of a list shows them: to SAID_SHOWN, and whether that cut them. */
function briefly(text: string): {
  readonly text: string;
  readonly cut: boolean;
} {
  if (text.length <= SAID_SHOWN) return { text, cut: false };
  // Never half of a character that takes two.
  const kept = text.slice(0, SAID_SHOWN).replace(/[\uD800-\uDBFF]$/, "");
  return { text: kept.trimEnd(), cut: true };
}

const standsFor = (
  s: Stands<number>,
  reader: number | null,
  creatorId: number | null,
): Feed.StandsSaid => ({
  // Each by name: what somebody adds to how an agent stands goes to a reader only once it's chosen here.
  is: s.is,
  since: s.since,
  need: s.need,
  cause: s.cause,
  until: s.until,
  teamWorks: s.teamWorks,
  unread: s.unread,
  waits:
    s.waits === null
      ? null
      : {
          started: s.waits.started,
          on: s.waits.on,
          // One account's answer or review, as its page says it to whoever answers for it.
          who: s.waits.started === null ? (s.waits.who ?? null) : null,
        },
  forYou: reader !== null && s.who === reader,
  madeByYou: reader !== null && creatorId === reader,
});

/**
 * `GET /feed/agents/now`, of one agent whose statuses the caller reads: its listing row, its newest run and its
 * newest event, a row each. `reader` null: a service.
 */
function agentNow(
  context: Tenant.Context,
  agentId: number,
  reader: number | null,
  /** Whether the reader's token reads what an agent says, and what it was set to do (StatusOps.lacksForWords). */
  words: boolean,
  /** Whether any agent below one that stopped with its goal not done is at work (ListingOps.teamsLooked, one for the answer). */
  teamWorksOf: ReturnType<typeof ListingOps.teamsLooked>,
): Feed.AgentsNowAnswer["agents"][number] {
  const { sql, entity } = context;
  const listed = ListingSql.selectActed(sql, agentId);
  const row = listed?.row;
  const status = row?.status ?? null;
  const held = row?.held ?? null;
  const teamWorks =
    words && row !== undefined && typeof held?.idleSince === "number"
      ? teamWorksOf(row)
      : undefined;
  const stands =
    row === undefined
      ? null
      : Standing.ofRow(
          // As a list reads for them (listedOf): what isn't told is not known, and never none.
          {
            ...row,
            held: words ? row.held : null,
            spendWithheld: !words,
            teamWorks,
          },
          Date.now(),
        );
  return {
    agentId,
    now: TimelineSql.selectAgentNow(sql, agentId, row?.run),
    waitsForPlace:
      row !== undefined &&
      waitsForPlace(row.run.state, row.machine?.state ?? null),
    asks: Listing.asksHeardBy(
      row?.asks ?? null,
      reader,
      entity.kind === "Organization" ? entity.tenantId : null,
      // What it was asked isn't said here, to anybody.
      false,
    ),
    stands:
      row === undefined || stands === null
        ? null
        : standsFor(stands, reader, row.creatorId),
    said:
      status === null || !words
        ? null
        : { ...briefly(status.text), at: status.at },
    lastActiveAt: latestOf(
      listed?.actedAt ?? null,
      ViewsSql.lastActed(sql, agentId),
    ),
    // One that's done or was cleared is no goal it has now.
    goal:
      row === undefined ||
      !words ||
      held === null ||
      held.state === "done" ||
      held.state === "cleared"
        ? null
        : {
            state: held.state,
            sentence: briefly(held.sentence).text,
            mayAnswer: ListingOps.mayCallOf(row, reader),
          },
  };
}

/** Most agents that may need the reader looked at for one answer, and most of them answered. */
const NEEDING_LOOKED = 100;
const NEEDING_SHOWN = 20;

/**
 * Those that need `reader`, below `under` (null: anywhere here), whichever page of the tree they're on (githost#1178): that
 * asked them or say to them that they're done, that stopped with a goal they set still open, or that they made and can't go
 * on. Read by the two indexes that hold only agents that need somebody. Whether one's move is the reader's in the end is
 * for whoever shows it, by the rule its page's rows have.
 */
function needing(
  context: Tenant.Context,
  reader: number,
  under: number | null,
  /** Whether the reader reads its statuses. */
  reads: (agentId: number) => boolean,
): NonNullable<Feed.AgentsNowAnswer["needing"]> {
  const { sql } = context;
  // Those it made that are stuck have the head it has; a person's own have them as theirs.
  const head = isAgentId(reader)
    ? ListingSql.selectActed(sql, reader)?.row.headId
    : reader;
  const most = NEEDING_LOOKED + 1;
  const asking = NeedsSql.selectAsking(sql, reader, most);
  const made =
    head === undefined || head === null
      ? []
      : NeedsSql.selectStuckMadeBy(sql, head, reader, most);
  const ids = [...new Set([...asking, ...made].map((r) => r.agentId))];
  const teamWorksOf = ListingOps.teamsLooked(sql);
  const agents: Feed.AgentsNowAnswer["agents"][number][] = [];
  let more = asking.length === most || made.length === most;
  for (const id of ids) {
    if (under !== null) {
      const path = ListingSql.selectActed(sql, id)?.row.path;
      if (
        id === under ||
        path === undefined ||
        !CreatorPath.idsOf(path).includes(under)
      )
        continue;
    }
    if (!reads(id)) continue;
    const one = agentNow(context, id, reader, true, teamWorksOf);
    const { stands } = one;
    if (
      stands === null ||
      stands.teamWorks === true ||
      !(stands.forYou || (stands.is === "stuck" && stands.madeByYou))
    )
      continue;
    if (agents.length === NEEDING_SHOWN) {
      more = true;
      break;
    }
    agents.push(one);
  }
  return { agents, more };
}

/** teamsOf reads at most this many; a reader with as many may have more, so isn't signed. */
const SIG_TEAMS = 100;

/**
 * The reader's role signature here: a hash of every input of the rule its pages depend on, so two
 * readers with one signature see the same pages (org-views-design.md, "Pages by role signature").
 * Of the reader and the person at its chain's root, the member role and sorted teams; the org's base role; whether it's an agent; and a
 * token's repositories. A reader the inputs don't describe gets NO_SIG: an owner here (the
 * owner term reads the account itself), a direct grant, or too many teams.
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
    // An agent's own lists leave out a public repository it has no role on (DirectoryOps.rankSql).
    agent: reader.accounts.slice(0, 1).some(isAgentId),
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
): Promise<Feed.PullAnswer> {
  const ranked = {
    sig: await signature(context, reader),
    epoch: context.entity.epoch,
  };
  switch (q.kind) {
    case "repos": {
      const only = q.repos?.affiliations;
      const as = DirectoryOps.affiliationOf(context, reader);
      if (only !== undefined && (as === undefined || !only.includes(as)))
        return { repos: [], cursor: null, ...ranked };
      const page = await DirectoryOps.listRepos(context, reader, {
        ownerId: null,
        sort: q.order?.sort ?? "name",
        direction: q.order?.direction ?? "asc",
        cursor: q.cursor,
        limit: q.limit,
        privacy: q.repos?.privacy,
      });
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
        ),
        cursor: null,
        ...ranked,
      };
    case "reviews":
    case "waiting": {
      const filter = q.filter ?? "all";
      const page = ReviewsOps.list(context, reader, {
        filter,
        state: q.state ?? "open",
        repoId: q.repoId,
        kind: q.reviewKind,
        q: q.q,
        sort: q.kind === "waiting" ? "waiting" : "updated",
        narrow: q.narrow ?? undefined,
        cursor: q.cursor,
        limit: q.limit,
      });
      // The reader's own reviews are theirs alone.
      return {
        reviews: page.reviews,
        cursor: page.cursor,
        ...(page.total === undefined ? {} : { total: page.total }),
        ...(page.withheld === undefined ? {} : { withheld: page.withheld }),
        ...(page.incomplete === true ? { incomplete: true } : {}),
        ...(page.heldTo === undefined ? {} : { heldTo: page.heldTo }),
        ...ranked,
        sig: filter === "all" ? ranked.sig : NO_SIG,
      };
    }
    case "events": {
      const withheld = withheldFrom(context, reader, q.repoId);
      if (q.after !== null) {
        const t = tail(context, reader, {
          after: q.after,
          limit: q.limit,
          actorId: q.actorId,
          repoId: q.repoId,
        });
        return { ...t, ...withheld, ...ranked };
      }
      const page = events(context, reader, {
        cursor: q.cursor,
        limit: q.limit,
        actorId: q.actorId,
        repoId: q.repoId,
        kinds: q.kinds,
      });
      return {
        ...page,
        head: FeedSql.selectHead(context.sql).seq,
        ...withheld,
        ...ranked,
      };
    }
  }
}

export {
  MAX_AGENTS,
  agentNow,
  needing,
  agents,
  events,
  head,
  pull,
  signature,
  subjectOf,
  tail,
};
