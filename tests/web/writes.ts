// What opening a page writes. A GET should change nothing that somebody goes by, but for the two pages whose opening
// means something (InboxDomain's, below), which answer nobody who hasn't opened them (apps/web/src/lib/fetched-ahead.ts).
// The web suite opens every page on a counting serve (GITHOST_COUNT_SUBREQUESTS=1), where each Durable Object says what a
// request to it wrote (packages/lib/src/row-meter.ts). So a page that starts writing fails that run until what it writes
// is listed here, with why opening a page may write it.
//
// It sees Durable Objects' storage alone: not D1, KV or R2, nor what an alarm or a Queue does later. A request that also
// ran its object's migrations is left out, so a page that writes only on an object's first request isn't caught.
import { COUNT_QUERY } from "../../scripts/workers.ts";

/** One request to a Durable Object that wrote something, made while web answered a GET. */
export interface PageWrite {
  /** The page's path. */
  readonly page: string;
  /** `<class> <METHOD> <path>`. */
  readonly by: string;
  /** What it wrote (`written`): each table, and `kv.put` or `storage.setAlarm` for a key or an alarm. */
  readonly tables: readonly string[];
  /** Rows it wrote that no statement in the trace accounts for: a trace names only a request's costliest. */
  readonly unnamed: number;
}

/** What a request to an object may write while a page is opened. */
interface Listed {
  /** `<class> <METHOD> <path>`, where `*` is anything within the path. */
  readonly by: string;
  readonly tables: readonly string[];
  readonly why: string;
}

/** What a wiki takes from its repository, by asking it or by being told. */
const WIKI_COPY: readonly string[] = [
  "audit_act",
  "repo.name",
  "repo.owner_id",
  "repo.tenant_id",
  "repo.visibility",
  "repo.state",
  "repo.settings",
  "repo.wiki_synced",
  "repo.version",
  "repo.updated_at",
];

export const LISTED: readonly Listed[] = [
  {
    by: "AccountDomain POST /verify*",
    tables: ["Token.lastUsedAt", "CredentialUsed"],
    why: "when a credential was last used, whatever it was used for",
  },
  {
    by: "EngineDomain POST /code/*",
    tables: ["kv.put"],
    why: "an answer about code, kept to be given again",
  },
  {
    by: "EngineDomain POST /jobs",
    tables: ["kv.put", "storage.setAlarm"],
    why: "the engine's record of a job it's running, such as a search index",
  },
  {
    by: "RepoDomain POST /code/*",
    tables: ["code_front"],
    why: "an answer about code, kept to be given again",
  },
  {
    by: "RepoDomain POST /code/search",
    tables: ["actor_queue", "code_index", "pack_work", "storage.setAlarm"],
    why: "the first search of a repository asks for its index",
  },
  {
    by: "RepoDomain GET /wiki/search",
    tables: ["actor_queue", "storage.setAlarm", "wiki_indexed", "wiki_pages"],
    why: "the first search of a wiki fills its index",
  },
  {
    by: "RepoDomain GET /issues/*/page",
    tables: ["issue_types_held", "issue_types_read"],
    why: "a copy of the organization's issue types, read again when it's old",
  },
  {
    by: "RepoDomain GET /",
    tables: WIKI_COPY,
    why: "a wiki's copy of what its repository is, visibility included, brought up to date",
  },
  {
    by: "RepoDomain POST /wiki/sync",
    tables: WIKI_COPY,
    why: "a wiki's copy of what its repository is, brought up to date by the repository when it's read",
  },
  {
    by: "RepoDomain GET /ci/secrets/public-key",
    tables: ["ci_secrets_key"],
    why: "the key secrets are sealed to, made when it's first asked for",
  },
  {
    by: "KeysDomain GET /codespaces/public-key",
    tables: ["codespaces_key"],
    why: "the key secrets are sealed to, made when it's first asked for",
  },
  {
    by: "RepoDomain POST /ci/runs/*/logs/*",
    tables: ["ci_logs_zips"],
    why: "a run's logs, made into one file the first time somebody downloads them",
  },
  {
    by: "RepoDomain POST /releases/assets/*/download",
    tables: ["release_assets", "releases"],
    why: "how many times a release's file was downloaded",
  },
  {
    by: "RepoDomain POST /push-hooks/try",
    tables: ["acts", "push_hook_calls", "push_hook_runs", "push_hook_tried"],
    why: "a mod's page shows what the mod would do: its run is undone, and what's left counts the day's trials",
  },
  {
    by: "TenantDomain GET /reach/role",
    tables: ["access.creator_path"],
    why: "an agent's place under who made it, filled in where a grant doesn't have it",
  },
  {
    by: "TenantDomain GET /reach/invitations",
    tables: ["agent_homes"],
    why: "a copy of where an agent belongs",
  },
  {
    by: "TenantDomain POST /usage/settle",
    tables: ["reservations", "reserved_totals", "usage", "usage_repos"],
    why: "what the page's own work used",
  },
  {
    by: "InboxDomain GET /threads/count",
    tables: ["chain"],
    why: "a copy of who an agent answers to",
  },
  {
    by: "InboxDomain POST /visit",
    tables: ["marks"],
    why: "when somebody was last on Home, which says what's new since",
  },
  {
    by: "InboxDomain POST /threads/*/read",
    tables: ["slots", "threads"],
    why: "a notification that's opened is read",
  },
];

/** Requests that carry an earlier change on to another object: a page can be open while one runs, and causes none. */
const CARRIED: readonly string[] = [
  "TenantDomain POST /replication/deliver",
  "InboxDomain POST /replication/deliver",
  "TenantDomain POST /audit/copies",
];

function matches(pattern: string, by: string): boolean {
  const literal = pattern
    .split("*")
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${literal.join(".*")}$`).test(by);
}

/** What was written that LISTED doesn't have, a line each, with the first page that wrote it. */
export function unlisted(writes: readonly PageWrite[]): string[] {
  const found = new Map<string, string>();
  for (const { page, by, tables, unnamed } of writes) {
    if (CARRIED.includes(by)) continue;
    if (unnamed > 0)
      found.set(
        `${by.replace(/\d+/g, "N")} writes ${String(unnamed)} rows the trace doesn't name`,
        page,
      );
    const may = LISTED.filter((l) => matches(l.by, by)).flatMap(
      (l) => l.tables,
    );
    for (const table of tables) {
      const what = `${by.replace(/\d+/g, "N")} writes ${table}`;
      if (!may.includes(table) && !found.has(what)) found.set(what, page);
    }
  }
  return [...found].map(
    ([what, page]) =>
      `opening ${page}: ${what}, which tests/web/writes.ts doesn't list`,
  );
}

/** Tables that hold who may do what: which columns an UPDATE sets matters there, so each is named. */
const GUARDED: readonly string[] = ["access", "repo", "Token"];

/**
 * What a statement writes: its table, or `<table>.<column>` for each column an UPDATE sets in a guarded one. Its own
 * text where it isn't SQL (`kv.put`).
 */
export function written(sql: string): string[] {
  const [, verb, table] =
    /\b(INSERT(?: OR \w+)? INTO|REPLACE INTO|UPDATE(?: OR \w+)?|DELETE FROM)\s+"?(\w+)"?/i.exec(
      sql,
    ) ?? [];
  if (verb === undefined || table === undefined) return [sql];
  if (!GUARDED.includes(table)) return [table];
  // An INSERT may update what's there: its columns are those after DO UPDATE.
  const set = /\bSET\s+(.*)$/is.exec(sql)?.[1];
  const columns = set === undefined ? [] : assigned(set);
  return [
    ...(/^UPDATE/i.test(verb) && columns.length > 0 ? [] : [table]),
    ...columns.map((c) => `${table}.${c}`),
  ];
}

/** The columns set in `name = ?, state = json_set(…, …) WHERE …`: a comma inside parentheses begins none. */
function assigned(set: string): string[] {
  let flat = set.replace(/'[^']*'/g, "''");
  for (let was = ""; was !== flat;) {
    was = flat;
    flat = flat.replace(/\([^()]*\)/g, "");
  }
  return (flat.split(/\b(?:WHERE|RETURNING|FROM)\b/i)[0] ?? "")
    .split(",")
    .map((part) => part.trim().split(/[\s=]/)[0] ?? "")
    .filter((c) => c !== "");
}

/**
 * The rows spans of every GET web answered, but for an object's migrations, which it pays for once. An object that
 * answers two requests at once may have one's span filed under the other, so a span counts where the page's own trace
 * has the request it names.
 */
const SQL = `
SELECT json_extract(i.attributes, '$."url.full"') AS url,
       json_extract(r.attributes, '$."rows.class"') || ' ' || json_extract(r.attributes, '$."rows.method"')
         || ' ' || json_extract(r.attributes, '$."rows.path"') AS by,
       json_extract(r.attributes, '$."rows.top"') AS top,
       json_extract(r.attributes, '$."rows.written"') AS written
FROM spans r JOIN spans i ON i.trace_id = r.trace_id
WHERE r.name = 'rows' AND json_extract(r.attributes, '$."rows.kind"') = 'fetch'
  AND json_extract(r.attributes, '$."rows.written"') > 0
  AND coalesce(json_extract(r.attributes, '$."rows.migrated"'), 0) = 0
  AND i.parent_id IS NULL AND i.name LIKE '%GET%' AND i.service = 'githost-web'
  AND EXISTS (
    SELECT 1 FROM (
      SELECT q.name AS method, substr(json_extract(q.attributes, '$."url.full"'), 9) AS rest
      FROM spans q WHERE q.trace_id = r.trace_id AND json_extract(q.attributes, '$."url.full"') LIKE 'https://%'
    ) asked
    WHERE asked.method = json_extract(r.attributes, '$."rows.method"')
      AND substr(asked.rest || '?', instr(asked.rest, '/'), length(json_extract(r.attributes, '$."rows.path"')) + 1)
        = json_extract(r.attributes, '$."rows.path"') || '?'
  )
ORDER BY r.start_ms`;

/** What the pages opened so far on the counting serve at `base` wrote. */
export async function pageWrites(base: string): Promise<PageWrite[]> {
  const res = await fetch(base + COUNT_QUERY, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: SQL }),
  });
  const body: unknown = await res.json();
  const result: unknown = Reflect.get(Object(body), "result");
  const rows: unknown = Reflect.get(Object(result), "rows");
  if (!Array.isArray(rows))
    throw new Error(
      `the serve's trace answered ${String(res.status)}: ${JSON.stringify(body).slice(0, 300)}`,
    );
  return rows.map((row: unknown) => {
    const [url, by, top, rowsWritten] = Array.isArray(row)
      ? row.map(String)
      : [];
    if (url === undefined || by === undefined || top === undefined)
      throw new Error(`not a row: ${JSON.stringify(row).slice(0, 300)}`);
    const statements: unknown = JSON.parse(top);
    const wrote = (Array.isArray(statements) ? statements : [])
      .map((s: unknown) => ({
        sql: String(Reflect.get(Object(s), "sql")),
        rows: Number(Reflect.get(Object(s), "written")),
      }))
      .filter((s) => s.rows > 0);
    return {
      page: new URL(url).pathname,
      by,
      tables: wrote.flatMap((s) => written(s.sql)),
      unnamed: Number(rowsWritten) - wrote.reduce((n, s) => n + s.rows, 0),
    };
  });
}
