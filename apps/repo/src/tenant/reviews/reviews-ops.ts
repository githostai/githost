// The reviews aspect's read: the Tenant's issues and pull requests as a
// reader may see them, newest update first. A page walks at most MAX_SCAN rows (#489), and each row's
// repository is ranked for the reader by the one rule, as the directory's listing is.
import { HttpError } from "@githost/lib/http-error";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Directory from "../directory/directory.ts";
import * as EventPermissions from "../../events/event-permissions.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as ReviewsSql from "./reviews-sql.ts";
import * as Reviews from "./reviews.ts";

const MAX_SCAN = 1000;
const STEP = 100;
/**
 * The most repositories one page takes entries from, for a reader who doesn't read every one here: the most
 * recently pushed. Past them the answer says so (`heldTo`).
 */
const MAX_READABLE = 50;
/**
 * The same where a list is about one person: of those they're in, found from their own rows (ReviewsSql.reposOf).
 * As many as an owner may have unless an administrator raises it (UsageOps.MAX_REPOSITORIES).
 */
const MAX_PERSONS = 1_000;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/**
 * What an order's cursors start with: its name, but for newest update first, whose cursors are the
 * bare keyset.
 */
const cursorHead = (order: ReviewsSql.ReviewOrder): string =>
  order === "updated" ? "" : order + ".";

/**
 * A cursor: `<updatedAt>.<repoId>.<number>` of the last row scanned, or in another order its name
 * and its own keyset (`waiting.<waitingSince>.<repoId>.<number>`); one from another order is refused.
 */
function keysetOf(
  cursor: string,
  order: ReviewsSql.ReviewOrder,
): ReviewsSql.ReviewKeyset {
  const head = cursorHead(order);
  if (!cursor.startsWith(head))
    return contract("cursor is not one this list gave");
  const [k, r, n] = cursor.slice(head.length).split(".").map(Number);
  if (
    k === undefined ||
    r === undefined ||
    n === undefined ||
    ![k, r, n].every(Number.isSafeInteger)
  )
    return contract("cursor is not one this list gave");
  return { key: k, repoId: r, number: n };
}

const cursorOf = (
  k: ReviewsSql.ReviewKeyset,
  order: ReviewsSql.ReviewOrder,
): string =>
  cursorHead(order) +
  String(k.key) +
  "." +
  String(k.repoId) +
  "." +
  String(k.number);

/** A stored pull's state, as this aspect wrote it (null for an issue, or one that doesn't parse). */
function pullOf(stored: string | null): Reviews.Pull | null {
  if (stored === null) return null;
  const v: unknown = JSON.parse(stored);
  return parsePull(v);
}

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** A count, or null: not known yet. */
const isCountOrNull = (v: unknown): v is number | null =>
  v === null || isCount(v);

/** A pull's state from JSON (the Repo's stream, or this aspect's column); null when it isn't one. */
function parsePull(v: unknown): Reviews.Pull | null {
  if (typeof v !== "object" || v === null) return null;
  const baseRef: unknown = Reflect.get(v, "baseRef");
  const draft: unknown = Reflect.get(v, "draft");
  const reviewState: unknown = Reflect.get(v, "reviewState");
  const mergeable: unknown = Reflect.get(v, "mergeable");
  const waitingOn: unknown = Reflect.get(v, "waitingOn");
  const additions: unknown = Reflect.get(v, "additions");
  const deletions: unknown = Reflect.get(v, "deletions");
  const changedFiles: unknown = Reflect.get(v, "changedFiles");
  if (typeof waitingOn !== "object" || waitingOn === null) return null;
  const waitKind: unknown = Reflect.get(waitingOn, "kind");
  const waitAccounts: unknown = Reflect.get(waitingOn, "accounts");
  const waitTeams: unknown = Reflect.get(waitingOn, "teams");
  if (
    typeof baseRef !== "string" ||
    typeof draft !== "boolean" ||
    !(
      reviewState === "none" ||
      reviewState === "commented" ||
      reviewState === "approved" ||
      reviewState === "changes_requested"
    ) ||
    !(
      mergeable === "clean" ||
      mergeable === "conflicting" ||
      mergeable === "unknown"
    ) ||
    !(
      waitKind === "author" ||
      waitKind === "reviewers" ||
      waitKind === "merger" ||
      waitKind === "nobody"
    ) ||
    !Array.isArray(waitAccounts) ||
    !isCountOrNull(additions) ||
    !isCountOrNull(deletions) ||
    !isCountOrNull(changedFiles)
  )
    return null;
  const revision: unknown = Reflect.get(v, "revision");
  const verdicts: unknown = Reflect.get(v, "verdicts");
  const failing: unknown = Reflect.get(v, "failingRequired");
  const urls: unknown = Reflect.get(v, "failingUrls");
  const checks: unknown = Reflect.get(v, "checks");
  if (
    !isCount(revision) ||
    !Array.isArray(verdicts) ||
    !Array.isArray(failing) ||
    !Array.isArray(urls)
  )
    return null;
  return {
    baseRef,
    draft,
    reviewState,
    mergeable,
    waitingOn: {
      kind: waitKind,
      accounts: waitAccounts.filter((x): x is number => typeof x === "number"),
      ...(isCount(waitTeams) && waitTeams > 0 ? { teams: waitTeams } : {}),
    },
    additions,
    deletions,
    changedFiles,
    revision,
    verdicts: verdicts
      .slice(0, Reviews.MAX_VERDICTS)
      .map(verdictOf)
      .filter((x): x is Reviews.Verdict => x !== null),
    failingRequired: failing
      .filter((x): x is string => typeof x === "string")
      .slice(0, Reviews.MAX_FAILING_REQUIRED),
    failingUrls: urls
      .slice(0, Reviews.MAX_FAILING_REQUIRED)
      .map((x) =>
        typeof x === "string" && x.length <= Reviews.MAX_FAILING_URL ? x : null,
      ),
    checks:
      checks === "failing" || checks === "pending" || checks === "passing"
        ? checks
        : null,
  };
}

/** A verdict from JSON; null when it isn't one. */
function verdictOf(v: unknown): Reviews.Verdict | null {
  if (typeof v !== "object" || v === null) return null;
  const accountId: unknown = Reflect.get(v, "accountId");
  const state: unknown = Reflect.get(v, "state");
  const revision: unknown = Reflect.get(v, "revision");
  return typeof accountId === "number" &&
    Number.isSafeInteger(accountId) &&
    (state === "approved" ||
      state === "changes_requested" ||
      state === "dismissed") &&
    isCount(revision)
    ? { accountId, state, revision }
    : null;
}

/** A pull as its reader lists it: their own verdict (the row's, joined from review_verdicts). */
function listedPull(
  pull: Reviews.Pull | null,
  r: ReviewsSql.ReviewRow,
): Reviews.ListedPull | null {
  if (pull === null) return null;
  const { verdicts: _carried, ...rest } = pull;
  return {
    ...rest,
    myVerdict:
      r.myState === null || r.myRevision === null
        ? null
        : { state: r.myState, current: r.myRevision === pull.revision },
  };
}

/** A row's labels (json_group_array's), each a name and a color, by name whatever its case. */
function labelsOf(stored: string): Reviews.ListedLabel[] {
  const v: unknown = JSON.parse(stored);
  if (!Array.isArray(v)) return [];
  const out: Reviews.ListedLabel[] = [];
  for (const l of v) {
    if (typeof l !== "object" || l === null) continue;
    const name: unknown = Reflect.get(l, "name");
    const color: unknown = Reflect.get(l, "color");
    if (typeof name === "string" && typeof color === "string")
      out.push({ name, color });
  }
  const key = (l: Reviews.ListedLabel): string => l.name.toLowerCase();
  return out.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

function entryOf(
  reader: Directory.Reader,
  r: ReviewsSql.ReviewRow,
): Reviews.Listed {
  const involved: unknown = JSON.parse(r.involved);
  return {
    repoId: r.repoId,
    number: r.number,
    kind: r.kind,
    state: r.state,
    title: r.title,
    authorId: r.authorId,
    authorRelation: Reviews.relationOf(r.authorRelation),
    involved: Array.isArray(involved)
      ? involved.filter((x): x is number => typeof x === "number")
      : [],
    labels: labelsOf(r.labels),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    closedAt: r.closedAt,
    mergedAt: r.mergedAt,
    comments: r.comments,
    pull: listedPull(pullOf(r.pull), r),
    queue:
      r.queuePosition === null || r.queueState === null || r.queuedAt === null
        ? null
        : {
            position: r.queuePosition,
            state: r.queueState,
            enqueuedAt: r.queuedAt,
          },
    role: reader.kind === "account" ? ReachSql.roleAt(r.rank) : null,
    waitingSince: r.kind === "pull" ? r.waitingSince : null,
  };
}

/**
 * `GET /reviews`: `involved` (asked to review, or assigned) and `authored` are the reader's own;
 * a signed-out reader has neither. A token or grant without `issues` or `pull_requests` gets those
 * entries only where a visitor does, and `withheld` says so. The cursor resumes below the last row scanned; null when done.
 */
function list(
  context: Tenant.Context,
  asked: Directory.Reader,
  q: Reviews.Query,
): Reviews.ReviewsAnswer {
  // One public repository's, which the reader's token or grant leaves out: a visitor's page.
  const reader = DirectoryOps.readerOn(context, asked, q.repoId);
  const sorted = q.narrow?.order;
  if (sorted?.startsWith("created-") === true && q.repoId === null)
    return contract("a created order is one repository's");
  const order = q.sort === "waiting" ? q.sort : (sorted ?? "updated");
  const waiting = order === "waiting";
  const self = reader.kind === "account" ? (reader.accounts[0] ?? null) : null;
  if (q.filter !== "all" && self === null)
    return {
      reviews: [],
      cursor: null,
      ...(q.narrow?.count === true
        ? { total: totalOf({ n: 0, cut: false }) }
        : {}),
    };
  const kinds: readonly Reviews.Entry["kind"][] = waiting
    ? ["pull"]
    : q.kind === null
      ? ["issue", "pull"]
      : [q.kind];
  const lacks = EventPermissions.missing(reader);
  const closed = kinds.filter((k) =>
    lacks.has(EventPermissions.neededForEntry(k)),
  );
  const withheld =
    closed.length === 0 ||
    (q.repoId !== null &&
      DirectorySql.selectRepo(context.sql, q.repoId)?.visibility === "public")
      ? {}
      : { withheld: closed.map(EventPermissions.neededForEntry) };
  // A repository or an owner that's named is one a visitor may read too, as the directory has it.
  const visits = q.repoId !== null || q.narrow?.ownerId !== undefined;
  const rank = DirectoryOps.readerRank(reader, visits);
  const authorId = q.filter === "authored" ? self : null;
  const involvedId = q.filter === "involved" ? self : null;
  const readable = readableFor(context, reader, q, {
    kinds,
    closed,
    authorId,
    involvedId,
  });
  // More repositories than a page takes entries from: what it lists and counts isn't all there is.
  const heldTo = readable?.heldTo;
  const partial = heldTo !== undefined;
  const aside = { ...withheld, ...(partial ? { heldTo } : {}) };
  // The repositories a page is held to are within a token's already, or public where a visitor's are read.
  const granted = readable === null ? DirectoryOps.readerGrants(reader) : null;
  const within = readable?.repos.map((r) => r.repoId) ?? null;
  let after = q.cursor === null ? null : keysetOf(q.cursor, order);
  const narrow = q.narrow ?? {};
  // A title no live milestone has matches nothing: answered here, since the walk would read every entry.
  // Nor does anything where the reader reads no repository.
  if (
    within?.length === 0 ||
    (narrow.milestone !== undefined &&
      !ReviewsSql.hasMilestone(context.sql, q.repoId, narrow.milestone, within))
  )
    return {
      reviews: [],
      cursor: null,
      ...(narrow.count === true
        ? { total: totalOf({ n: 0, cut: false }) }
        : {}),
      ...aside,
    };
  const match =
    q.q === null
      ? null
      : ReviewsSql.matchOf(q.q, narrow.prefix === true, narrow.in ?? []);
  // Waiting is a pull request's, and only while it's open.
  const pulls = waiting || (q.kind === null && ReviewsSql.pullsOnly(narrow));
  const filters: ReviewsSql.ReviewFilters = {
    state: waiting ? "open" : q.state,
    repoId: q.repoId,
    kind: pulls ? "pull" : q.kind,
    authorId,
    involvedId,
    match,
    narrow,
    closed,
    within,
  };
  // One person's open pull requests, newest update first: their keys read once and sorted, then
  // the page's rows by key.
  const person =
    order !== "updated"
      ? null
      : ReviewsSql.personUpdated(context.sql, {
          ...filters,
          after,
          cap: Reviews.MAX_COUNT,
        });
  // A search whose words (or type, across repositories) name few entries: read from those alone, in
  // the page's order (#489).
  const start = after;
  const namedFrom = (people: boolean): ReviewsSql.ReviewUpdated[] | undefined =>
    // How many entries an index names would take in the kinds a token doesn't open.
    readable !== null && closed.length > 0
      ? undefined
      : ReviewsSql.namedKeys(context.sql, {
          ...filters,
          order,
          after: start,
          rank,
          granted,
          people,
        });
  // An author's or an involved person's are read so before a readable walk, which would cost more than
  // they do and may come back short.
  const named =
    person === null
      ? (namedFrom(false) ?? (readable === null ? undefined : namedFrom(true)))
      : undefined;
  // Counted on a first page only (a later page's reader already has it), once the page knows where its
  // entries come from: from an index's few, their number.
  const countOf = (
    keyed: readonly ReviewsSql.ReviewUpdated[] | undefined,
  ): Reviews.Total | undefined =>
    narrow.count === true && q.cursor === null
      ? totalOf(
          keyed !== undefined
            ? { n: keyed.length, cut: partial }
            : countedOf(
                ReviewsSql.reviewsCount(context.sql, {
                  ...filters,
                  order,
                  rank,
                  granted,
                  cap: Reviews.MAX_COUNT,
                }),
                partial,
              ),
        )
      : undefined;
  // A page read from the entries an index named, in the page's order.
  const fromNamed = (
    keyed: readonly ReviewsSql.ReviewUpdated[],
  ): Reviews.ReviewsAnswer => {
    const counted = countOf(keyed);
    const listed: Reviews.Listed[] = [];
    let last: ReviewsSql.ReviewKeyset | null = start;
    let i = 0;
    while (listed.length < q.limit && i < keyed.length) {
      const keys = keyed.slice(i, i + Math.min(STEP, q.limit - listed.length));
      const rows = ReviewsSql.reviewsByKeys(context.sql, { self, rank, keys });
      for (const r of rows) {
        i++;
        last = {
          key:
            order === "created-asc" || order === "created-desc"
              ? r.number
              : r.updatedAt,
          repoId: r.repoId,
          number: r.number,
        };
        if (DirectoryOps.readerSees(r, granted))
          listed.push(listedFor(reader, r));
        if (listed.length === q.limit) break;
      }
    }
    return {
      reviews: listed,
      cursor: i < keyed.length && last !== null ? cursorOf(last, order) : null,
      ...(counted === undefined ? {} : { total: counted }),
      ...aside,
    };
  };
  if (named !== undefined) return fromNamed(named);
  const withTotal = (): { readonly total?: Reviews.Total } => {
    const total = countOf(undefined);
    return total === undefined ? {} : { total };
  };
  const out: Reviews.Listed[] = [];
  // Theirs are counted as they were read: a count by the order would walk past others' entries.
  const personTotal = (): { readonly total?: Reviews.Total } =>
    person === null || narrow.count !== true || q.cursor !== null
      ? {}
      : {
          total: totalOf({
            n: person.keys.length,
            cut: person.capped || partial,
          }),
        };
  if (person !== null) {
    let i = 0;
    while (out.length < q.limit && i < person.keys.length) {
      const keys = person.keys.slice(
        i,
        i + Math.min(STEP, q.limit - out.length),
      );
      const rows = ReviewsSql.reviewsByKeys(context.sql, { self, rank, keys });
      for (const r of rows) {
        i++;
        after = { key: r.updatedAt, repoId: r.repoId, number: r.number };
        if (DirectoryOps.readerSees(r, granted)) out.push(listedFor(reader, r));
        if (out.length === q.limit) break;
      }
    }
    return {
      reviews: out,
      // Past the cap there's more, read again from the last row's place.
      cursor:
        (i < person.keys.length || person.capped) && after !== null
          ? cursorOf(after, order)
          : null,
      ...(readable === null ? withTotal() : personTotal()),
      ...(person.capped ? { incomplete: true } : {}),
      ...aside,
    };
  }
  if (readable !== null && order !== "waiting") {
    const page = walkedReadable(context.sql, {
      filters,
      repos: readable.repos,
      kinds,
      closed,
      order,
      after,
      limit: q.limit,
      counting: narrow.count === true && q.cursor === null,
    });
    return {
      reviews: ReviewsSql.reviewsByKeys(context.sql, {
        self,
        rank,
        keys: page.keys,
      }).map((r) => listedFor(reader, r)),
      cursor: page.next === null ? null : cursorOf(page.next, order),
      ...(page.matched === undefined
        ? {}
        : { total: totalOf({ n: page.matched, cut: page.cut || partial }) }),
      ...(page.more && page.keys.length < q.limit ? { incomplete: true } : {}),
      ...aside,
    };
  }
  let scanned = 0;
  while (out.length < q.limit && scanned < MAX_SCAN) {
    // What the page still lacks and one more, so a page whose rows the reader sees reads no more.
    const step = Math.min(STEP, q.limit - out.length + 1);
    const page: ReviewsSql.ReviewPage = {
      ...filters,
      self,
      after,
      order,
      rank,
      limit: step,
    };
    const rows = ReviewsSql.reviewsPage(context.sql, page);
    // Short of the page from a walk that stopped (#489): the next step resumes where it ended, and
    // when the walk reached the end, so has the list.
    const bounded =
      rows.length < step && ReviewsSql.walkOf(page) === ReviewsSql.WALK;
    const end = bounded
      ? ReviewsSql.walkEnd(context.sql, page, ReviewsSql.WALK)
      : undefined;
    scanned += end === undefined ? rows.length : ReviewsSql.WALK;
    for (const r of rows) {
      after = {
        key: waiting
          ? r.waitingSince
          : order === "created-asc" || order === "created-desc"
            ? r.number
            : r.updatedAt,
        repoId: r.repoId,
        number: r.number,
      };
      if (DirectoryOps.readerSees(r, granted)) out.push(listedFor(reader, r));
      if (out.length === q.limit) break;
    }
    if (end !== undefined && out.length < q.limit) after = end;
    else if (rows.length < step && out.length < q.limit)
      return {
        reviews: out,
        cursor: null,
        ...withTotal(),
        ...aside,
      };
  }
  // Short with more to walk, for author: or involves:: the person's own entries, when they're few, say
  // the rest at once (#580).
  if (out.length < q.limit) {
    const own = namedFrom(true);
    if (own !== undefined) return fromNamed(own);
  }
  // Stopped short of a full page with more to walk: what it lists isn't all there is so far. A first
  // page has then walked all that a count would (MAX_COUNT entries of the order), so what it found is
  // the count, "at least"; waiting's is counted from the person's own rows.
  const short = out.length < q.limit;
  const total =
    short && !waiting && narrow.count === true && q.cursor === null
      ? { total: totalOf({ n: out.length, cut: true }) }
      : withTotal();
  return {
    reviews: out,
    cursor: after === null ? null : cursorOf(after, order),
    ...total,
    ...(short ? { incomplete: true as const } : {}),
    ...aside,
  };
}

/** An entry as the reader's: a visitor's (no role) in a public repository their token leaves out. */
function listedFor(
  reader: Directory.Reader,
  r: ReviewsSql.ReviewRow,
): Reviews.Listed {
  const granted = DirectoryOps.readerGrants(reader);
  return entryOf(
    granted === null || granted.includes(r.repoId)
      ? reader
      : { kind: "public" },
    r,
  );
}

/** The repositories a page takes entries from, for a reader who doesn't read every one here. */
interface Readable {
  readonly repos: readonly {
    readonly repoId: number;
    readonly isPublic: boolean;
  }[];
  /** How many those are, where they read more than a page takes entries from. */
  readonly heldTo: number | undefined;
}

/**
 * What a page is held to, for a reader who doesn't read everything here: the repositories they read that
 * have a kind of entry their token opens (the one, where `repoId` names it). Null for one who does.
 * Which of the two it is rests on the reader alone.
 */
function readableFor(
  context: Tenant.Context,
  reader: Directory.Reader,
  q: Reviews.Query,
  {
    kinds,
    closed,
    authorId,
    involvedId,
  }: {
    readonly kinds: readonly Reviews.Entry["kind"][];
    readonly closed: readonly Reviews.Entry["kind"][];
    readonly authorId: number | null;
    readonly involvedId: number | null;
  },
): Readable | null {
  if (closed.length === 0 && DirectoryOps.readsAll(context, reader))
    return null;
  const archived = q.narrow?.archived ?? (q.repoId === null ? false : "any");
  // Whether they're in one the reader can't open changes nothing told: it's only looked up and left out.
  const of =
    q.repoId === null
      ? ReviewsSql.reposOf(context.sql, {
          authorId,
          involvedId,
          narrow: q.narrow ?? {},
        })
      : null;
  const limit = of === null ? MAX_READABLE : MAX_PERSONS;
  const repos = DirectoryOps.readable(context, reader, {
    ...(of === null ? {} : { of }),
    visits: q.repoId !== null || q.narrow?.ownerId !== undefined,
    ...(q.repoId === null ? {} : { only: q.repoId }),
    archived: archived === "any" ? null : archived,
    isPublic: kinds.every((k) => closed.includes(k)) ? true : null,
    limit: limit + 1,
  });
  return {
    repos: repos.slice(0, limit),
    heldTo: repos.length > limit ? limit : undefined,
  };
}

/**
 * A page of the readable repositories' entries, walked in its order (ReviewsSql.walkReadable): at most
 * MAX_SCAN of them, all of those on a page that counts.
 */
function walkedReadable(
  sql: Tenant.Context["sql"],
  q: {
    readonly filters: ReviewsSql.ReviewFilters;
    readonly repos: Readable["repos"];
    readonly kinds: readonly Reviews.Entry["kind"][];
    readonly closed: readonly Reviews.Entry["kind"][];
    readonly order: Exclude<ReviewsSql.ReviewOrder, "waiting">;
    readonly after: ReviewsSql.ReviewKeyset | null;
    readonly limit: number;
    readonly counting: boolean;
  },
): {
  readonly keys: readonly ReviewsSql.ReviewUpdated[];
  /** Whether anything matches, or may, past the page. */
  readonly more: boolean;
  /** Where the next page starts; null at the end. */
  readonly next: ReviewsSql.ReviewKeyset | null;
  /** How many matched among those walked, on a page that counts. */
  readonly matched: number | undefined;
  /** Whether the walk stopped before the end. */
  readonly cut: boolean;
} {
  const asked = q.filters.kind === null ? q.kinds : [q.filters.kind];
  const walk = ReviewsSql.walkReadable(sql, {
    streams: q.repos.flatMap(({ repoId, isPublic }) =>
      asked
        .filter((k) => isPublic || !q.closed.includes(k))
        .map((kind) => ({ repoId, kind })),
    ),
    order: q.order,
    after: q.after,
    updated: q.filters.narrow.updated,
  });
  const matched: ReviewsSql.ReviewWalked[] = [];
  let last: ReviewsSql.ReviewWalked | undefined;
  let walked = 0;
  let cut = true;
  while (walked < MAX_SCAN && (q.counting || matched.length <= q.limit)) {
    const keys: ReviewsSql.ReviewWalked[] = [];
    // What the page still lacks and one more, at least; a whole step where it's all counted.
    const step = q.counting
      ? STEP
      : Math.min(STEP, q.limit + 1 - matched.length);
    while (keys.length < Math.min(step, MAX_SCAN - walked)) {
      const { value } = walk.next();
      if (value === undefined) {
        cut = false;
        break;
      }
      keys.push(value);
    }
    walked += keys.length;
    last = keys.at(-1) ?? last;
    if (keys.length > 0)
      matched.push(...ReviewsSql.matching(sql, q.filters, keys));
    if (!cut) break;
  }
  // The last step may have ended just where the entries do.
  if (cut && walked >= MAX_SCAN) cut = walk.next().value !== undefined;
  const keys = matched.slice(0, q.limit);
  const stop = matched.length > q.limit ? keys.at(-1) : cut ? last : undefined;
  return {
    keys,
    more: stop !== undefined,
    next: stop === undefined ? null : ReviewsSql.keysetIn(q.order, stop),
    matched: q.counting ? matched.length : undefined,
    cut,
  };
}

/** A count cut short where it leaves out repositories (Readable's `heldTo`). */
const countedOf = (
  c: { readonly n: number; readonly cut: boolean },
  partial: boolean,
): { readonly n: number; readonly cut: boolean } => ({
  n: c.n,
  cut: c.cut || partial,
});

/** A count as the answer's total: past MAX_COUNT, or a walk cut short, capped. */
const totalOf = ({ n, cut }: { n: number; cut: boolean }): Reviews.Total =>
  n > Reviews.MAX_COUNT
    ? { count: Reviews.MAX_COUNT, capped: true }
    : { count: n, capped: cut };

export { list, parsePull };
