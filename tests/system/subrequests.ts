// Every invocation's subrequests on a counting serve (`GITHOST_COUNT_SUBREQUESTS=1 pnpm serve:system`),
// held to its route's declared bound. Local workerd enforces no limit, so this is where a route
// that makes more calls than its table says, or a number that grows with data, shows before
// production.
//
// The count is workerd's own: with Miniflare's observability on, the runtime opens a span for each
// call an invocation makes (a fetch, a service binding, a Durable Object, D1, R2, KV, a queue send,
// the Cache API, a rate limiter), as a child of the invocation's span, and the collector keeps them
// in SQLite (scripts/workers.ts COUNT_QUERY). A Durable Object's or a callee's own calls are children
// of its own invocation, so each invocation is counted on its own, as Cloudflare counts it. A
// Durable Object's storage calls are spans too, and aren't subrequests; nor is the row meter's own
// `rows` span (packages/lib/src/row-meter.ts), which a counting serve adds to each object's
// invocation.
//
// Each invocation is matched to its Worker's route table by method and path (a Durable Object's path
// is its object route's; its class isn't in the trace, so a path several classes serve is held to
// the largest of their bounds). An alarm is held to its Domain's alarm budget; anything a table
// doesn't cover (a cron, a queue batch, an RPC, a Worker with no table) to its Worker's declared
// bound, which its `limits.subrequests` is built from.
//
// One thing the trace gets wrong: within one Durable Object, workerd parents a call its running
// alarm makes under a request the object took meanwhile, and nothing in the span (its ids, its
// attributes) tells the two apart. So a request's calls that start while an alarm of its Worker runs
// are shared: the request is held to its bound on its own calls alone, and the request and the
// alarms beside it together to the sum of their bounds. Neither can then hide a call over its
// bound, since whichever of them really made it, the pair's total exceeds theirs (#74).
//
// It does the same between two requests one object serves at once: every span of both, storage reads
// included, can be parented under one of them, and the other has none: two people's pushes, say, each
// in a trace of its own. So a request over its bound is held with the requests of its Worker, in any
// trace, that ran beside it and have no span at all, together to the sum of their bounds.

import * as Api from "../../apps/api/src/routes.ts";
import * as Auth from "../../apps/auth/src/routes.ts";
import * as Engine from "../../apps/engine/src/routes.ts";
import * as Git from "../../apps/git/src/routes.ts";
import * as Mcp from "../../apps/mcp/src/routes.ts";
import * as Ports from "../../apps/ports/src/routes.ts";
import * as Repo from "../../apps/repo/src/routes.ts";
import * as Web from "../../apps/web/src/routes.ts";
import { RESOURCES } from "../../config/all-resources.ts";
import { type Role, WORKERS } from "../../config/workers.ts";
import { COUNT_QUERY } from "../../scripts/workers.ts";

/** What the count needs of a route: lib's Route, and auth's public routes, have it. */
interface Route {
  readonly method: string;
  readonly path: string;
  readonly subrequests: number;
}

/** What a Worker's invocations are held to. */
interface Table {
  /** Its routes, a list for each Domain and one for its service scope; empty when it has no table. */
  readonly routes: readonly (readonly Route[])[];
  /** An alarm's bound, when its Domains declare one. */
  readonly alarm?: number | undefined;
}

/** The trace doesn't name an alarm's class, so each is held to its Worker's largest. */
const most = (budgets: Readonly<Record<string, number>>): number =>
  Math.max(...Object.values(budgets));

/** Each Worker's table, from its own src/routes.ts. */
const TABLES: Readonly<Record<Role, Table>> = {
  web: { routes: [Web.WEB_ROUTES] },
  api: {
    routes: [
      // What every request under a repository's path may ask beside its route, past the route's number.
      Api.API_ROUTES.map((r) => ({
        method: r.method,
        path: r.path,
        subrequests:
          r.subrequests + (Api.underRepo(r.path) ? Api.BESIDE_CALLS : 0),
      })),
    ],
  },
  mcp: {
    routes: [Mcp.MCP_ROUTES, Mcp.SESSION_ROUTES],
    alarm: most(Mcp.ALARM_BUDGETS),
  },
  auth: {
    routes: [
      Auth.ACCOUNT_ROUTES,
      [
        // Each sheds first, by the limiter its row names: a call beside those its bound counts.
        ...Auth.PUBLIC_ROUTES.map((r) => ({
          method: r.method,
          path: r.path,
          subrequests: r.subrequests + 1,
        })),
        ...Auth.SERVICE_ROUTES,
      ],
    ],
    alarm: most(Auth.ALARM_BUDGETS),
  },
  git: { routes: [Git.ROUTES] },
  repo: {
    routes: [
      ...Object.values(Repo.OBJECT_ROUTES),
      // The beacon's own invocation has its route's path too, and the trace doesn't name the
      // entrypoint: both are held to the larger bound, the entrypoint's on a miss.
      Repo.SERVICE_ROUTES.map((r) => ({
        method: r.method,
        path: r.path,
        subrequests: r.path.startsWith("/-/vis/")
          ? Repo.BEACON_SUBREQUESTS
          : r.subrequests,
      })),
    ],
    alarm: most(Repo.ALARM_BUDGETS),
  },
  engine: {
    routes: [Engine.ENGINE_ROUTES],
    alarm: most(Engine.ALARM_BUDGETS),
  },
  hooks: { routes: [] },
  ports: { routes: [Ports.ROUTES] },
};

/** One queued message an alarm ran, as the drain noted it (lib row-meter-part.ts). */
export interface MessageRun {
  readonly type: string;
  readonly from: number;
  /** Null: it never ended. */
  readonly to: number | null;
  /** The most calls it may make: its type's `cost`, and its own lookups' retry. */
  readonly cost: number;
}

/** One invocation the serve made, with the subrequests it made. */
export interface Invocation {
  /** The Worker's local name, `githost-<role>`. */
  readonly worker: string;
  /** `GET`, `alarm`, `scheduled`, `queue`, `jsrpc`, … */
  readonly name: string;
  /** Its request's URL, for a fetch. */
  readonly url: string | null;
  /** The trace it's in: one request's from outside, and every call made for it. */
  readonly trace: string;
  /** Its child spans of every kind, storage's and the row meter's included. */
  readonly spans: number;
  readonly subrequests: number;
  /**
   * The subrequests' span names, in order, for a report; a Durable Object call's with `@` and the
   * start of its object's id, so two calls can be told apart (the trace doesn't name the class).
   */
  readonly calls: readonly string[];
  /** When each of `calls` started, in the trace's ms. */
  readonly callsAt: readonly number[];
  /** The queued messages it ran, for an alarm: each one's own calls are held to its cost. */
  readonly messages?: readonly MessageRun[] | undefined;
  /** When it started, and ended (null while running), in the trace's ms. */
  readonly start: number;
  readonly end: number | null;
}

/** An invocation over its bound, or one no table covers. */
export interface Excess {
  readonly invocation: Invocation;
  /** What it was held to, and why. */
  readonly bound: number;
  readonly by: string;
  /** For a request held with the alarms beside it: the calls that count, its own and theirs. */
  readonly counted?: number | undefined;
}

/** A request held with the alarms or requests beside it, since some of its calls may be theirs. */
export interface Shared {
  readonly invocation: Invocation;
  /** Its calls no alarm was running for, and its own bound. */
  readonly own: number;
  readonly bound: number;
  /** Its calls and those of what ran beside it, and the sum of their bounds. */
  readonly counted: number;
  readonly together: number;
  readonly alarms: number;
  /** The requests beside it with no span of their own, counted only when it's over its own bound. */
  readonly requests: number;
}

/** What a count found. */
export interface Count {
  readonly invocations: readonly Invocation[];
  readonly over: readonly Excess[];
  /** Requests some of whose calls may be those of an alarm or request beside them, over or not. */
  readonly shared: readonly Shared[];
  /** Fetches no route of their Worker's table matched (the table is missing a route). */
  readonly unrouted: readonly Invocation[];
  /** Each Worker's routes no invocation reached, `<role> <METHOD> <path>`. */
  readonly unreached: readonly string[];
}

const SQL = `
SELECT i.span_id AS id, i.service AS worker, i.name AS name,
       json_extract(i.attributes, '$."url.full"') AS url,
       i.start_ms AS start, i.duration_ms AS duration,
       i.trace_id AS trace,
       (SELECT count(*) FROM spans s WHERE s.trace_id = i.trace_id AND s.parent_id = i.span_id) AS spans,
       (SELECT group_concat(c.name || coalesce('@' ||
                 substr(json_extract(c.attributes, '$.objectId'), 1, 12), '') || '~' || c.start_ms, ' ') FROM spans c
         WHERE c.trace_id = i.trace_id AND c.parent_id = i.span_id
           AND c.name NOT LIKE 'durable_object_storage%'
           AND c.name <> 'rows') AS calls,
       (SELECT json_extract(r.attributes, '$."rows.parts"') FROM spans r
         WHERE r.trace_id = i.trace_id AND r.parent_id = i.span_id AND r.name = 'rows' LIMIT 1) AS parts
FROM spans i
WHERE json_extract(i.attributes, '$."faas.trigger"') IS NOT NULL
ORDER BY i.start_ms`;

/** A route's path as a pattern: `:name` (or `:name(\d+)`) a segment, a trailing `*` (or `*name`) the rest. */
export function pathPattern(path: string): RegExp {
  const body = path
    .replace(/\./g, "\\.")
    .replace(/:\w+\(\\d\+\)/g, "\\d+")
    .replace(/:\w+/g, "[^/]+")
    .replace(/\*\w*$/, ".*");
  return new RegExp("^" + body + "$");
}

const roleOf = (worker: string): Role | undefined =>
  WORKERS.find((w) => worker === "githost-" + w.role)?.role;

/** How many of a route's segments are literal. */
export const literals = (path: string): number =>
  path.split("/").filter((s) => s !== "" && !/^[:*]/.test(s)).length;

/**
 * The routes of `table` an invocation's method and path match: in each list the one with the most
 * literal segments, as the Workers' own matchers choose (so `/signin/out` isn't held to
 * `/signin/:provider`'s bound), and a catch-all (web's pages, `/*`) only where no other route is.
 */
function matching(table: Table, method: string, path: string): Route[] {
  const all = table.routes.flatMap((list) => {
    const taken = list.filter(
      (r) => r.method === method && pathPattern(r.path).test(path),
    );
    const most = Math.max(...taken.map((r) => literals(r.path)));
    return taken.filter((r) => literals(r.path) === most);
  });
  const exact = all.filter((r) => !r.path.endsWith("*"));
  return exact.length > 0 ? exact : all;
}

/** Read the serve's trace at `base` and hold every invocation to its bound. */
export async function countSubrequests(base: string): Promise<Count> {
  const res = await fetch(base + COUNT_QUERY, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: SQL }),
  });
  const body: unknown = await res.json();
  const rows = rowsOf(body);
  if (rows === undefined)
    throw new Error(
      `the serve's trace answered ${String(res.status)}: ${JSON.stringify(body).slice(0, 300)} (is it a counting serve, GITHOST_COUNT_SUBREQUESTS=1?)`,
    );
  const invocations: Invocation[] = rows.map((r) => {
    // Each call is `name~start`: the name has no `~`, and its start is the trace's ms.
    const each = r.calls === null || r.calls === "" ? [] : r.calls.split(" ");
    const calls = each.map((c) => c.slice(0, c.lastIndexOf("~")));
    const callsAt = each.map((c) => Number(c.slice(c.lastIndexOf("~") + 1)));
    return {
      worker: r.worker,
      name: r.name,
      url: r.url,
      trace: r.trace,
      spans: r.spans,
      subrequests: calls.length,
      calls,
      callsAt,
      messages: messagesOf(r.parts),
      start: r.start,
      end: r.duration === null ? null : r.start + r.duration,
    };
  });
  return holdCount(invocations);
}

/**
 * What else of `inv`'s Worker ran while it did, in any trace, with the calls the trace gives each: for
 * whoever reads an invocation over its bound, since one short of its own calls may say whose they were.
 */
function ranBeside(inv: Invocation, all: Iterable<Invocation>): string {
  return [...all]
    .filter(
      (o) =>
        o !== inv &&
        o.worker === inv.worker &&
        o.start <= (inv.end ?? Infinity) &&
        inv.start <= (o.end ?? Infinity),
    )
    .map(
      (o) =>
        `${o.name} ${o.url === null ? "" : new URL(o.url).pathname}: ${String(o.subrequests)} in ${String(o.spans)} spans${o.trace === inv.trace ? ", same trace" : ""}`,
    )
    .join("; ");
}

/** The messages in a `rows` span's parts: those the drain noted with a cost. */
function messagesOf(parts: string | null): MessageRun[] {
  if (parts === null) return [];
  const all: unknown = JSON.parse(parts);
  return Object.entries(Object(all) as Record<string, unknown>).flatMap(
    ([label, part]) => {
      const runs: unknown = Reflect.get(Object(part), "calls");
      return !Array.isArray(runs)
        ? []
        : runs.map((run: unknown) => {
            const to: unknown = Reflect.get(Object(run), "to");
            return {
              type: label.replace(/^message /, ""),
              from: Number(Reflect.get(Object(run), "from")),
              to: typeof to === "number" ? to : null,
              cost: Number(Reflect.get(Object(run), "cost")),
            };
          });
    },
  );
}

/**
 * The messages of an alarm that made more calls than their type's cost. An alarm runs one at a time, so a call that
 * began while one ran is its own. Times are whole ms, though, and a queue send can be over within one: a call in the ms
 * where one message ended and the next began may be either's. It's the earlier one's while that has room, and the next
 * one's after, so only what neither has room for is over. The trace may leave out some of an alarm's calls, never add
 * one, so what's found here is real.
 */
function overCost(alarm: Invocation): Excess[] {
  const messages = (alarm.messages ?? []).toSorted((a, b) => a.from - b.from);
  let left = alarm.callsAt.map(Math.floor).toSorted((a, b) => a - b);
  return messages.flatMap((m, i) => {
    const to = m.to ?? Infinity;
    const next = messages[i + 1]?.from ?? Infinity;
    const later: number[] = [];
    let made = 0;
    for (const t of left) {
      if (t > to) later.push(t);
      else if (t < m.from) continue;
      else if (made < m.cost) made += 1;
      else if (t >= next) later.push(t);
      else if (t < to) made += 1;
    }
    left = later;
    return made <= m.cost
      ? []
      : [
          {
            invocation: alarm,
            bound: m.cost,
            by: `the cost ${m.type}'s policy declares; that message made ${String(made)}. Calls at ${alarm.callsAt.join(", ")}; ran ${messages.map((o) => `${o.type} ${String(o.from)}-${String(o.to)}`).join(", ")}`,
          },
        ];
  });
}

/** Hold each invocation to its bound: the count's judgment, apart from reading the trace. */
export function holdCount(invocations: readonly Invocation[]): Count {
  const over: Excess[] = [];
  const shared: Shared[] = [];
  const unrouted: Invocation[] = [];
  const reached = new Set<Route>();
  /** Each counted invocation's bound, and why. */
  const held = new Map<Invocation, { bound: number; by: string }>();
  for (const inv of invocations) {
    const role = roleOf(inv.worker);
    if (role === undefined) continue; // Miniflare's own services
    const table = TABLES[role];
    const declared = RESOURCES[role]("local").subrequests;
    let bound = declared;
    let by = `${role}'s declared bound`;
    if (inv.url !== null && table.routes.length > 0) {
      const path = new URL(inv.url).pathname;
      const routes = matching(table, inv.name, path);
      if (routes.length === 0) {
        unrouted.push(inv);
        continue;
      }
      for (const r of routes) reached.add(r);
      bound = Math.max(...routes.map((r) => r.subrequests));
      by = routes.map((r) => `${r.method} ${r.path}`).join(" | ");
    } else if (inv.name === "alarm" && table.alarm !== undefined) {
      bound = table.alarm;
      by = `${role}'s alarm budget`;
    }
    held.set(inv, { bound, by });
  }
  const alarms = invocations.filter((i) => i.name === "alarm" && held.has(i));
  for (const alarm of alarms) over.push(...overCost(alarm));
  for (const [inv, { bound, by }] of held) {
    // An alarm's calls are its own: the trace never parents a request's under it. Beside means an
    // alarm of the same Worker, not of the same object: workerd mis-parents only within one
    // Durable Object, but nothing in the trace names an alarm's object (no call reached it), so a
    // request shares with every alarm of its Worker running then, and its slack is the sum of their budgets. `shared` reports each such request,
    // so one that keeps living on that slack shows.
    const beside =
      inv.name === "alarm"
        ? []
        : alarms.filter(
            (a) =>
              a.worker === inv.worker &&
              a.start <= (inv.end ?? Infinity) &&
              inv.start <= (a.end ?? Infinity),
          );
    const during = (t: number): boolean =>
      beside.some((a) => a.start <= t && t <= (a.end ?? Infinity));
    const own = inv.callsAt.filter((t) => !during(t)).length;
    // Over its own bound, some of its calls may be those of a request beside it left with no span.
    const requests =
      own > bound && inv.name !== "alarm"
        ? [...held.keys()].filter(
            (o) =>
              o !== inv &&
              o.worker === inv.worker &&
              o.name !== "alarm" &&
              o.spans === 0 &&
              o.start <= (inv.end ?? Infinity) &&
              inv.start <= (o.end ?? Infinity),
          )
        : [];
    if (own > bound && requests.length === 0) {
      over.push({ invocation: inv, bound, by });
      continue;
    }
    if (own === inv.subrequests && requests.length === 0) continue;
    // Some of its calls may be another's: together, the request and what ran beside it.
    const others = [...beside, ...requests];
    const counted =
      inv.subrequests + others.reduce((n, o) => n + o.subrequests, 0);
    const together =
      bound + others.reduce((n, o) => n + (held.get(o)?.bound ?? 0), 0);
    shared.push({
      invocation: inv,
      own,
      bound,
      counted,
      together,
      alarms: beside.length,
      requests: requests.length,
    });
    if (counted > together)
      over.push({
        invocation: inv,
        bound: together,
        by: `${by}, with ${String(beside.length)} alarm(s) and ${String(requests.length)} request(s) of ${inv.worker} beside it (${ranBeside(inv, held.keys())})`,
        counted,
      });
  }
  const unreached: string[] = [];
  for (const [role, table] of Object.entries(TABLES))
    for (const r of table.routes.flat())
      if (!reached.has(r)) unreached.push(`${role} ${r.method} ${r.path}`);
  return { invocations, over, shared, unrouted, unreached };
}

/**
 * Wait until no alarm has run for half a second on the counting serve at `base`, or ten seconds. A
 * test that writes just after a push (whose CI dispatch an alarm sends) waits first, so its
 * request's calls are all its own and are held to its bound alone, not shared with the alarm.
 * → whether it went quiet: false when `withinMs` ran out first.
 */
export async function alarmsQuiet(
  base: string,
  /** How long no alarm may have run for the serve to count as quiet. */
  gapMs = 500,
  /** How long to wait for that, past the gap. */
  withinMs = 10_000,
): Promise<boolean> {
  const end = Date.now() + withinMs + gapMs;
  while (Date.now() < end) {
    const { invocations } = await countSubrequests(base);
    const since = Date.now() - gapMs;
    if (
      !invocations.some(
        (i) => i.name === "alarm" && (i.end === null || i.end > since),
      )
    )
      return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/** Rows of the collector's answer: `{result: {columns, rows}}`. */
function rowsOf(body: unknown):
  | {
      worker: string;
      name: string;
      url: string | null;
      trace: string;
      spans: number;
      start: number;
      duration: number | null;
      calls: string | null;
      parts: string | null;
    }[]
  | undefined {
  const result: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "result")
      : undefined;
  const columns: unknown =
    typeof result === "object" && result !== null
      ? Reflect.get(result, "columns")
      : undefined;
  const rows: unknown =
    typeof result === "object" && result !== null
      ? Reflect.get(result, "rows")
      : undefined;
  if (!Array.isArray(columns) || !Array.isArray(rows)) return undefined;
  const at = (name: string): number => columns.indexOf(name);
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
  return rows.flatMap((row: unknown) => {
    if (!Array.isArray(row)) return [];
    const worker = str(row[at("worker")]);
    const name = str(row[at("name")]);
    if (worker === null || name === null) return [];
    return [
      {
        worker,
        name,
        url: str(row[at("url")]),
        trace: str(row[at("trace")]) ?? "",
        spans: num(row[at("spans")]) ?? 0,
        start: num(row[at("start")]) ?? 0,
        duration: num(row[at("duration")]),
        calls: str(row[at("calls")]),
        parts: str(row[at("parts")]),
      },
    ];
  });
}

/** A count as lines for a failing assertion or a report. */
export function describeCount(c: Count): string {
  const line = (i: Invocation): string =>
    `${i.worker} ${i.name} ${i.url ?? ""}: ${String(i.subrequests)} (${i.calls.join(", ")})`;
  return [
    ...c.over.map(
      (e) =>
        `over: ${line(e.invocation)}${e.counted === undefined ? "" : `, ${String(e.counted)} with those beside it`}, bound ${String(e.bound)} (${e.by})`,
    ),
    ...c.unrouted.map((i) => `in no route table: ${line(i)}`),
  ].join("\n");
}

/** Each route's most subrequests seen, and what wasn't reached: a test's diagnostics. */
export function summarizeCount(c: Count): string[] {
  const most = new Map<string, number>();
  for (const i of c.invocations) {
    const key = `${i.worker} ${i.name} ${i.url === null ? "" : new URL(i.url).pathname}`;
    most.set(key, Math.max(most.get(key) ?? 0, i.subrequests));
  }
  return [
    ...[...most].map(([k, n]) => `${k}: ${String(n)}`),
    ...c.shared.map(
      (h) =>
        `shared with ${String(h.alarms)} alarm(s) and ${String(h.requests)} request(s): ${h.invocation.worker} ${h.invocation.name} ${h.invocation.url ?? ""}: ${String(h.own)} of ${String(h.invocation.subrequests)} its own (bound ${String(h.bound)}), ${String(h.counted)} together (bound ${String(h.together)})`,
    ),
    `${String(c.unreached.length)} routes not reached`,
  ];
}
