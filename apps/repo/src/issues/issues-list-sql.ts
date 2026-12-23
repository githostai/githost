// Which issues or pull requests a filtered list holds, in its order, and how many are open and closed.
// A list reads so many rows at most, however many the repository has: a filter that few match is
// answered from its own index, exactly; past that, the list walks its order for LIST_WALK rows, says
// where it got to, and counts what it saw. Its caller reads the page's rows by number.
import type { SqlStorage } from "@cloudflare/workers-types";
import { pastCounting } from "@githost/lib/page-skip";
import { countItems } from "@githost/lib/row-meter-part";
import * as Acted from "../acted/acted.ts";
import type * as Issues from "./issues.ts";
import { LIST_WALK } from "./issues-routes.ts";
import { MAX_LABELS } from "./issues.ts";

/** A cursor: the sort key and number of the last item of the page before. */
type ListCursor = { readonly key: number; readonly number: number };

function encodeCursor(cursor: ListCursor): string {
  return String(cursor.key) + "." + String(cursor.number);
}

/** The cursor, or undefined for a malformed one (the route refuses it as validation). */
function decodeCursor(cursor: string): ListCursor | undefined {
  const m = /^(-?\d{1,16})\.(\d{1,16})$/.exec(cursor);
  if (m?.[1] === undefined || m[2] === undefined) return undefined;
  return { key: Number(m[1]), number: Number(m[2]) };
}

type Values = readonly (string | number)[];

/** How many of the labels asked are tried for one few enough to look among. */
const LABELS_TRIED = 3;

/** One thing a list asks of an issue. */
interface ListFilter {
  /** True of the row of `issues` named `i` when it matches. */
  readonly test: string;
  readonly values: Values;
  /**
   * Queries of numbers that hold every one that matches, each from an index of the filter's own and
   * ending where a LIMIT can follow. None when nothing indexes it.
   */
  readonly within: readonly {
    readonly query: string;
    readonly values: Values;
  }[];
}

/** What a list asks: of issues, of pull requests or of both, under `filters`. */
interface ListAsk {
  readonly of: "issues" | "pulls" | "all";
  /** These alone, when given. */
  readonly numbers?: readonly number[] | undefined;
  readonly filters: readonly ListFilter[];
  readonly state: Issues.State | "all";
  readonly sort: "created" | "updated" | "comments";
  readonly direction: "asc" | "desc";
  readonly cursor?: string | undefined;
}

interface Listed {
  readonly numbers: readonly number[];
  readonly next: string | null;
  readonly counts: Issues.Counts;
}

const SORT_KEYS = {
  created: "i.number",
  updated: "i.updated_at",
  comments: "i.comments",
} as const;

/** Whether `i` passes every filter: `1` when there's none. */
function testOf(filters: readonly ListFilter[]): {
  readonly test: string;
  readonly values: Values;
} {
  return {
    test: filters.length === 0 ? "1" : filters.map((f) => f.test).join(" AND "),
    values: filters.flatMap((f) => f.values),
  };
}

/** The filter that keeps one kind out of an order that holds both. */
function kindFilter(of: ListAsk["of"]): ListFilter[] {
  return of === "all"
    ? []
    : [
        {
          test: "i.is_pull = " + (of === "pulls" ? "1" : "0"),
          values: [],
          within: [],
        },
      ];
}

/** The numbers of what's in `state`: the index that holds them in order, and what it's asked. */
function stateIndex(
  of: ListAsk["of"],
  state: Issues.State,
): { readonly from: string; readonly values: Values } {
  return of === "all"
    ? {
        from: "issues i INDEXED BY issues_state WHERE i.state = ?",
        values: [state],
      }
    : {
        from: "issues i INDEXED BY issues_kind WHERE i.is_pull = ? AND i.state = ?",
        values: [of === "pulls" ? 1 : 0, state],
      };
}

/**
 * The numbers to look among, when a filter has at most LIST_WALK: the first that does, each asked for
 * no more than one past it. Undefined when none is that narrow.
 */
function narrow(sql: SqlStorage, ask: ListAsk): readonly number[] | undefined {
  if (ask.numbers !== undefined) return ask.numbers;
  for (const { query, values } of ask.filters.flatMap((f) => f.within)) {
    countItems(LIST_WALK);
    const found = sql
      .exec<{ number: number }>(query + " LIMIT ?", ...values, LIST_WALK + 1)
      .toArray();
    if (found.length <= LIST_WALK) return found.map((r) => r.number);
  }
  return undefined;
}

type Place = ListCursor & { readonly state: string };

/** Those of `numbers` that match, whatever their state. */
function matching(
  sql: SqlStorage,
  ask: ListAsk,
  numbers: readonly number[],
): Place[] {
  countItems(LIST_WALK);
  const { test, values } = testOf([...kindFilter(ask.of), ...ask.filters]);
  // From the numbers to their rows, never from an index of another filter.
  return sql
    .exec<Place>(
      "SELECT i.number AS number, " +
        SORT_KEYS[ask.sort] +
        " AS key, i.state AS state FROM json_each(?) n CROSS JOIN issues i ON i.number = n.value WHERE " +
        test,
      JSON.stringify([...new Set(numbers)]),
      ...values,
    )
    .toArray();
}

/** The page of `places`, every one that matches: put in order here, so no query sorts. */
function pageOf(
  ask: ListAsk,
  places: readonly Place[],
  limit: number,
  skip: number,
): Omit<Listed, "counts"> {
  const cursor =
    ask.cursor === undefined ? undefined : decodeCursor(ask.cursor);
  const way = ask.direction === "desc" ? -1 : 1;
  const compare = (a: ListCursor, b: ListCursor): number =>
    way * (a.key === b.key ? a.number - b.number : a.key - b.key);
  const after = places
    .filter(
      (p) =>
        (ask.state === "all" || p.state === ask.state) &&
        (cursor === undefined || compare(p, cursor) > 0),
    )
    .sort(compare);
  const page = after.slice(skip, skip + limit);
  const last = page[page.length - 1];
  return {
    numbers: page.map((p) => p.number),
    next:
      last !== undefined && after.length > skip + limit
        ? encodeCursor(last)
        : null,
  };
}

/**
 * The page found by walking the list's own order from its cursor, as far as it takes to fill it and
 * LIST_WALK rows at most past those skipped. `short` when it stopped there with the page unfilled:
 * `next` is then the last row it looked at, for the caller to go on from.
 */
function walk(
  sql: SqlStorage,
  ask: ListAsk,
  limit: number,
  skip: number,
): Omit<Listed, "counts"> & { readonly short: boolean } {
  const stateAlone =
    ask.sort === "created" && ask.state !== "all" ? ask.state : undefined;
  // Pull requests of every state have a table of their own: none of the issues between them.
  const pullsAlone =
    ask.of === "pulls" && ask.sort === "created" && ask.state === "all";
  const key = SORT_KEYS[ask.sort];
  let from: string;
  const where: string[] = [];
  const values: (string | number)[] = [];
  const filters = [...ask.filters];
  if (stateAlone !== undefined) {
    const index = stateIndex(ask.of, stateAlone);
    from = index.from;
    values.push(...index.values);
  } else {
    from = pullsAlone
      ? "pulls i"
      : ask.sort === "created"
        ? "issues i"
        : "issues i INDEXED BY issues_" + ask.sort;
    if (!pullsAlone) filters.push(...kindFilter(ask.of));
    if (ask.state !== "all")
      filters.push({ test: "i.state = ?", values: [ask.state], within: [] });
  }
  const cursor =
    ask.cursor === undefined ? undefined : decodeCursor(ask.cursor);
  const past = ask.direction === "desc" ? " < " : " > ";
  if (cursor !== undefined) {
    // One comparison of both, which seeks an index: the same thing spelled with OR reads every row before it.
    if (ask.sort === "created") {
      where.push("i.number" + past + "?");
      values.push(cursor.number);
    } else {
      where.push("(" + key + ", i.number)" + past + "(?, ?)");
      values.push(cursor.key, cursor.number);
    }
  }
  const order = ask.direction === "desc" ? " DESC" : " ASC";
  const { test, values: tested } = testOf(filters);
  // With nothing to test every row it reads is one of the list's.
  const most = skip + (filters.length === 0 ? limit + 1 : LIST_WALK);
  countItems(most);
  const numbers: number[] = [];
  let last: ListCursor | undefined;
  let looked: ListCursor | undefined;
  let walked = 0;
  let matched = 0;
  // Row by row, so a page that fills early reads no further.
  for (const row of sql.exec<ListCursor & { readonly hit: number }>(
    "SELECT i.number AS number, " +
      key +
      " AS key, (" +
      test +
      ") AS hit FROM " +
      from +
      (where.length === 0
        ? ""
        : (stateAlone !== undefined ? " AND " : " WHERE ") +
          where.join(" AND ")) +
      " ORDER BY " +
      (ask.sort === "created" ? "" : key + order + ", ") +
      "i.number" +
      order +
      " LIMIT ?",
    ...tested,
    ...values,
    most,
  )) {
    walked += 1;
    looked = { key: row.key, number: row.number };
    if (row.hit !== 1) continue;
    matched += 1;
    if (matched <= skip) continue;
    if (numbers.length === limit)
      return {
        numbers,
        next: last === undefined ? null : encodeCursor(last),
        short: false,
      };
    numbers.push(row.number);
    last = looked;
  }
  // The order's end, unless the walk was stopped: then there may be more past the last row it saw.
  if (walked < most || looked === undefined)
    return { numbers, next: null, short: false };
  return {
    numbers,
    next: encodeCursor(looked),
    short: numbers.length < limit,
  };
}

/** How many of the newest LIST_WALK in `state` match: all there are, when there are no more than that. */
function countNewest(
  sql: SqlStorage,
  ask: ListAsk,
  state: Issues.State,
): number {
  countItems(LIST_WALK);
  const { test, values } = testOf(ask.filters);
  const index = stateIndex(ask.of, state);
  return (
    sql
      .exec<{ n: number | null }>(
        "SELECT SUM(hit) AS n FROM (SELECT (" +
          test +
          ") AS hit FROM " +
          index.from +
          " ORDER BY i.number DESC LIMIT ?)",
        ...values,
        ...index.values,
        LIST_WALK,
      )
      .toArray()[0]?.n ?? 0
  );
}

/**
 * The repository's open and closed counts as kept (issue_state_counts' triggers): its issues', its
 * pull requests', or both together. Two rows at most, whatever the repository holds.
 */
function selectStateCounts(
  sql: SqlStorage,
  of: ListAsk["of"],
): { readonly open: number; readonly closed: number } {
  const row = sql
    .exec<{ open: number | null; closed: number | null }>(
      "SELECT SUM(open) AS open, SUM(closed) AS closed FROM issue_state_counts WHERE is_pull BETWEEN ? AND ?",
      of === "pulls" ? 1 : 0,
      of === "issues" ? 0 : 1,
    )
    .toArray()[0];
  return { open: row?.open ?? 0, closed: row?.closed ?? 0 };
}

/** A walked list's counts: the kept ones with no filter, else what matches among each state's newest. */
function countsOf(
  sql: SqlStorage,
  ask: ListAsk,
  kept: { readonly open: number; readonly closed: number },
): Issues.Counts {
  if (ask.filters.length === 0) return kept;
  const atLeast = (["open", "closed"] as const).filter(
    (state) => kept[state] > LIST_WALK,
  );
  return {
    open: kept.open === 0 ? 0 : countNewest(sql, ask, "open"),
    closed: kept.closed === 0 ? 0 : countNewest(sql, ask, "closed"),
    ...(atLeast.length === 0 ? {} : { atLeast }),
  };
}

/**
 * One page of a list, at most `limit` past the first `skip`. A page may come back short, or empty,
 * with a `next`: it looked as far as it may and there's more to look through. A numbered page that
 * can't be counted to is refused (pastCounting), since a short one would read as the end. A
 * malformed cursor reads as the first page: the route validates cursors before calling.
 */
function selectListed(
  sql: SqlStorage,
  ask: ListAsk,
  limit: number,
  skip: number,
): Listed {
  const few = narrow(sql, ask);
  if (few !== undefined) {
    const places = matching(sql, ask, few);
    const open = places.filter((p) => p.state === "open").length;
    return {
      ...pageOf(ask, places, limit, skip),
      counts: { open, closed: places.length - open },
    };
  }
  const kept = selectStateCounts(sql, ask.of);
  const counts = countsOf(sql, ask, kept);
  const { short, ...page } = walk(sql, ask, limit, skip);
  if (!short) return { ...page, counts };
  // The order is long, but the state asked for may be short enough to read whole.
  if (ask.state !== "all" && kept[ask.state] <= LIST_WALK) {
    countItems(LIST_WALK);
    const index = stateIndex(ask.of, ask.state);
    const places = matching(
      sql,
      ask,
      sql
        .exec<{ number: number }>(
          "SELECT i.number AS number FROM " + index.from,
          ...index.values,
        )
        .toArray()
        .map((r) => r.number),
    );
    return { ...pageOf(ask, places, limit, skip), counts };
  }
  if (skip > 0) throw pastCounting();
  return { ...page, counts };
}

/**
 * The labels' ids, one for each name, or undefined when nothing can have them all: a name is no
 * label's here, or they're more than an issue holds.
 */
function labelIds(
  sql: SqlStorage,
  names: readonly string[],
): number[] | undefined {
  const asked = [...new Set(names.map((n) => n.toLowerCase()))];
  if (asked.length > MAX_LABELS) return undefined;
  const found = sql
    .exec<{ id: number }>(
      "SELECT l.label_id AS id FROM json_each(?) q CROSS JOIN labels l ON l.name = q.value WHERE l.deleted_at IS NULL",
      JSON.stringify(asked),
    )
    .toArray();
  return found.length < asked.length ? undefined : found.map((r) => r.id);
}

/** What GET /issues asks, as filters: each with its own index where it has one. */
function issueFilters(
  sql: SqlStorage,
  query: Issues.Query,
  now: number,
): ListFilter[] | undefined {
  const filters: ListFilter[] = [];
  if (query.labels !== undefined && query.labels.length > 0) {
    const ids = labelIds(sql, query.labels);
    if (ids === undefined) return undefined;
    filters.push({
      // Every label asked, in one parameter however many: none of them missing from the issue.
      test: "NOT EXISTS (SELECT 1 FROM json_each(?) q WHERE NOT EXISTS (SELECT 1 FROM issue_labels il WHERE il.number = i.number AND il.label_id = q.value))",
      values: [JSON.stringify(ids)],
      within: ids.slice(0, LABELS_TRIED).map((id) => ({
        query: "SELECT number FROM issue_labels WHERE label_id = ?",
        values: [id],
      })),
    });
  }
  if (query.assignee === "none")
    filters.push({
      test: "NOT EXISTS (SELECT 1 FROM issue_assignees a WHERE a.number = i.number)",
      values: [],
      within: [],
    });
  else if (query.assignee === "any")
    filters.push({
      test: "EXISTS (SELECT 1 FROM issue_assignees a WHERE a.number = i.number)",
      values: [],
      within: [],
    });
  else if (query.assignee === "quiet")
    filters.push({
      // As the mark beside the name says it (acted-sql.ts selectQuiet).
      test: "EXISTS (SELECT 1 FROM issue_assignees a JOIN agent_acted w ON w.agent_id = a.account_id WHERE a.number = i.number AND w.at <= ?)",
      values: [Acted.quietSince(now)],
      // From the quiet agents, so the issues nobody quiet is on cost nothing.
      within: [
        {
          query:
            "SELECT a.number FROM agent_acted w CROSS JOIN issue_assignees a ON a.account_id = w.agent_id WHERE w.at <= ?",
          values: [Acted.quietSince(now)],
        },
      ],
    });
  else if (query.assignee !== undefined)
    filters.push({
      test: "EXISTS (SELECT 1 FROM issue_assignees a WHERE a.number = i.number AND a.account_id = ?)",
      values: [query.assignee],
      within: [
        {
          query: "SELECT number FROM issue_assignees WHERE account_id = ?",
          values: [query.assignee],
        },
      ],
    });
  if (query.mentioned !== undefined)
    filters.push({
      test: "EXISTS (SELECT 1 FROM issue_mentions m WHERE m.number = i.number AND m.account_id = ?)",
      values: [query.mentioned],
      within: [
        {
          query: "SELECT number FROM issue_mentions WHERE account_id = ?",
          values: [query.mentioned],
        },
      ],
    });
  if (query.author !== undefined)
    filters.push({
      test: "i.author_id = ?",
      values: [query.author],
      within: [
        {
          query: "SELECT number FROM issues WHERE author_id = ?",
          values: [query.author],
        },
      ],
    });
  if (query.milestone === "none")
    filters.push({
      test: "(i.milestone IS NULL OR EXISTS (SELECT 1 FROM milestones m WHERE m.number = i.milestone AND m.deleted_at IS NOT NULL))",
      values: [],
      within: [],
    });
  else if (query.milestone === "any")
    filters.push({
      test: "EXISTS (SELECT 1 FROM milestones m WHERE m.number = i.milestone AND m.deleted_at IS NULL)",
      values: [],
      within: [],
    });
  else if (query.milestone !== undefined)
    filters.push({
      // Never null, so a count of the rows that pass isn't either.
      test: "i.milestone IS ?",
      values: [query.milestone],
      within: [
        {
          query: "SELECT number FROM issues WHERE milestone = ?",
          values: [query.milestone],
        },
      ],
    });
  // A type no longer held (deleted by its organization) is no type.
  const held =
    "EXISTS (SELECT 1 FROM issue_types_held t WHERE t.type_id = i.type_id";
  if (query.type === "none")
    filters.push({ test: "NOT " + held + ")", values: [], within: [] });
  else if (query.type === "*")
    filters.push({ test: held + ")", values: [], within: [] });
  else if (query.type !== undefined)
    filters.push({
      test: held + " AND t.name = ? COLLATE NOCASE)",
      values: [query.type],
      within: [
        {
          query:
            "SELECT number FROM issues WHERE type_id IN (SELECT type_id FROM issue_types_held WHERE name = ? COLLATE NOCASE)",
          values: [query.type],
        },
      ],
    });
  if (query.since !== undefined)
    filters.push({
      test: "i.updated_at >= ?",
      values: [query.since],
      within: [
        {
          query: "SELECT number FROM issues WHERE updated_at >= ?",
          values: [query.since],
        },
      ],
    });
  return filters;
}

/** The page of issues (and pull requests, asked for both) that `query` asks. */
function selectIssuesListed(
  sql: SqlStorage,
  query: Issues.Query,
  limit: number,
  skip: number,
  now: number,
): Listed {
  const filters = issueFilters(sql, query, now);
  if (filters === undefined)
    return { numbers: [], next: null, counts: { open: 0, closed: 0 } };
  return selectListed(
    sql,
    {
      of: query.pulls === true ? "all" : "issues",
      numbers: query.numbers,
      filters,
      state: query.state ?? "open",
      sort: query.sort ?? "created",
      direction: query.direction ?? "desc",
      cursor: query.cursor,
    },
    limit,
    skip,
  );
}

export type { ListFilter };
export {
  decodeCursor,
  encodeCursor,
  selectIssuesListed as listIssues,
  selectListed as list,
  selectStateCounts,
};
