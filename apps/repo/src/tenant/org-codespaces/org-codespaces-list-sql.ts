// The list's tables (migrations/org-codespaces/0002-list.sql, 0003-access-ended.sql), and the only code that reads or writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentSize } from "@githost/lib/agent-size";
import { isMachineState } from "@githost/lib/machine-state";
import type * as List from "./org-codespaces-list.ts";

type StoredRow = {
  readonly id: number;
  readonly accountId: number;
  readonly codespaceId: string;
  readonly repoId: number;
  readonly size: string;
  readonly state: string;
  readonly stateAt: number;
  readonly madeAt: number;
  readonly usedAt: number;
  readonly ahead: number | null;
  readonly uncommitted: number | null;
  readonly lookedAt: number | null;
  readonly secrets: string;
  readonly seq: number;
  readonly accessEndedAt: number | null;
};

const COLUMNS =
  "id, account_id AS accountId, codespace_id AS codespaceId, repo_id AS repoId, size, state, " +
  "state_at AS stateAt, made_at AS madeAt, used_at AS usedAt, ahead, uncommitted, looked_at AS lookedAt, secrets, seq, " +
  "access_ended_at AS accessEndedAt";

function fromRow(row: StoredRow): List.Row {
  const { ahead, uncommitted, lookedAt, size, state, secrets, ...rest } = row;
  if (!isAgentSize(size) || !isMachineState(state))
    throw new Error("org_codespaces: malformed row " + String(row.id));
  return {
    ...rest,
    size,
    state,
    secrets: JSON.parse(secrets) as string[],
    git:
      lookedAt === null
        ? null
        : { ahead: ahead ?? 0, uncommitted: uncommitted === 1, at: lookedAt },
  };
}

/** One its owners see. */
function select(sql: SqlStorage, id: number): List.Row | undefined {
  const row = sql
    .exec<StoredRow>(
      "SELECT " + COLUMNS + " FROM org_codespaces WHERE id = ? AND seen = 1",
      id,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** Last used first, past `after`: everyone's, or one person's. */
function page(
  sql: SqlStorage,
  accountId: number | null,
  after: List.After | null,
  limit: number,
): readonly List.Row[] {
  const where = [
    "seen = 1",
    ...(accountId === null ? [] : ["account_id = ?"]),
    ...(after === null ? [] : ["(used_at, id) < (?, ?)"]),
  ];
  return sql
    .exec<StoredRow>(
      "SELECT " +
        COLUMNS +
        " FROM org_codespaces " +
        "WHERE " +
        where.join(" AND ") +
        " ORDER BY used_at DESC, id DESC LIMIT ?",
      ...(accountId === null ? [] : [accountId]),
      ...(after === null ? [] : [after.usedAt, after.id]),
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** How many: everyone's as kept, or one person's, counted by their index. */
function count(sql: SqlStorage, accountId: number | null): number {
  return accountId === null
    ? sql.exec<{ n: number }>("SELECT n FROM org_codespaces_count").one().n
    : sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM org_codespaces WHERE account_id = ? AND seen = 1",
          accountId,
        )
        .one().n;
}

/** What its Account says of it now; an older word changes nothing. */
function put(
  sql: SqlStorage,
  accountId: number,
  codespaceId: string,
  t: List.Told,
  seen: boolean,
): void {
  sql.exec(
    "INSERT INTO org_codespaces (account_id, codespace_id, repo_id, size, state, state_at, made_at, used_at, " +
      "ahead, uncommitted, looked_at, secrets, seq, seen, access_ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (account_id, codespace_id) DO UPDATE SET repo_id = excluded.repo_id, " +
      "size = excluded.size, state = excluded.state, state_at = excluded.state_at, used_at = excluded.used_at, " +
      "ahead = excluded.ahead, uncommitted = excluded.uncommitted, looked_at = excluded.looked_at, " +
      "secrets = excluded.secrets, seq = excluded.seq, seen = excluded.seen, access_ended_at = excluded.access_ended_at " +
      "WHERE excluded.seq >= seq",
    accountId,
    codespaceId,
    t.repoId,
    t.size,
    t.state,
    t.stateAt,
    t.madeAt,
    t.usedAt,
    t.git?.ahead ?? null,
    t.git === null ? null : Number(t.git.uncommitted),
    t.git?.at ?? null,
    JSON.stringify(t.secrets),
    t.seq,
    seen ? 1 : 0,
    t.accessEndedAt,
  );
}

function remove(sql: SqlStorage, accountId: number, codespaceId: string): void {
  sql.exec(
    "DELETE FROM org_codespaces WHERE account_id = ? AND codespace_id = ?",
    accountId,
    codespaceId,
  );
}

/** What to look at again, and how far that got. */
type Due = {
  readonly what: string;
  readonly id: number;
  readonly after: number;
  readonly mark: number;
};

function selectDue(sql: SqlStorage): Due | undefined {
  return sql
    .exec<Due>("SELECT what, id, after, mark FROM org_codespaces_due LIMIT 1")
    .toArray()[0];
}

/** One to be told of: whose it is, and which. */
type DueRow = {
  readonly id: number;
  readonly accountId: number;
  readonly codespaceId: string;
  readonly seen: number;
};

const DUE_WHERE: Readonly<Record<string, string>> = {
  person: "account_id = ? AND ",
  repo: "repo_id = ? AND ",
};

/** The next of `due`, by id. */
function selectDueRows(
  sql: SqlStorage,
  due: Due,
  limit: number,
): readonly DueRow[] {
  const where = DUE_WHERE[due.what];
  return sql
    .exec<DueRow>(
      "SELECT id, account_id AS accountId, codespace_id AS codespaceId, seen FROM org_codespaces WHERE " +
        (where ?? "") +
        "id > ? ORDER BY id LIMIT ?",
      ...(where === undefined ? [] : [due.id]),
      due.after,
      limit,
    )
    .toArray();
}

/** Told as far as `after`, or all of them (null); nothing if it has changed again since `due` was read. */
function advance(sql: SqlStorage, due: Due, after: number | null): void {
  if (after === null)
    sql.exec(
      "DELETE FROM org_codespaces_due WHERE what = ? AND id = ? AND mark = ?",
      due.what,
      due.id,
      due.mark,
    );
  else
    sql.exec(
      "UPDATE org_codespaces_due SET after = ? WHERE what = ? AND id = ? AND mark = ?",
      after,
      due.what,
      due.id,
      due.mark,
    );
}

/** Whether owners see these now, their repository being `shut` (private or internal, and here) or not. */
function setSeen(sql: SqlStorage, ids: readonly number[], shut: boolean): void {
  sql.exec(
    "UPDATE org_codespaces SET seen = (?1 OR secrets <> '[]') " +
      "WHERE id IN (SELECT value FROM json_each(?2)) AND seen <> (?1 OR secrets <> '[]')",
    shut ? 1 : 0,
    JSON.stringify(ids),
  );
}

export {
  advance,
  count,
  page,
  put,
  remove,
  select,
  selectDue,
  selectDueRows,
  setSeen,
};
