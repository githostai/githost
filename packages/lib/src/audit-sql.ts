// The audit log's tables (audit.ts), in every object that holds access. `act` runs a change with who
// is making it in force; inside it, an entry comes from a trigger on the table that is the access, or
// from `entry`. With no act in force an entry can't be written, so the change fails.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import migration0001 from "../migrations/audit/0001-log.sql";
import type * as Audit from "./audit.ts";
import * as SecretPlace from "./secret-place.ts";
import type { Migration } from "./migrate.ts";

const auditMigrations: readonly Migration[] = [
  { aspect: "audit", version: 1, name: "log", sql: migration0001 },
];

/** What an act says beyond who: all but the actor may be left out. */
interface AuditActParams {
  readonly actor: Audit.Actor;
  readonly now: number;
  readonly admin?: boolean | undefined;
  readonly from?: Audit.From | undefined;
  /** The act this is part of, when it came from another object. Undefined: a new one. */
  readonly act?: string | undefined;
  /** Why a site administrator does it, in their words: kept only for an act they make as one. */
  readonly reason?: string | undefined;
  /**
   * The Tenants a copy of each entry goes to, in an object that can be purged: the owner's as it is
   * now, and for a transfer both. The object sends what's in `selectOut`, and its purge waits for
   * `drained`.
   */
  readonly homes?: readonly number[] | undefined;
}

/**
 * Run `change` in one transaction with this act in force. Inside another act it's part of that one:
 * the outer says who.
 */
function actAudited<T>(
  storage: DurableObjectStorage,
  params: AuditActParams,
  change: () => T,
): T {
  return storage.transactionSync(() => actWithin(storage.sql, params, change));
}

/** As actAudited, for a change already in its caller's transaction, which goes back whole if `change` throws. */
function actWithin<T>(
  sql: SqlStorage,
  params: AuditActParams,
  change: () => T,
): T {
  if (sql.exec("SELECT 1 FROM audit_act").toArray().length > 0) return change();
  const { by, through, login } = params.actor;
  const head: Audit.Act = {
    v: 1,
    act: params.act ?? crypto.randomUUID(),
    at: params.now,
    by,
    admin: params.admin ?? false,
    through,
    from: params.from ?? null,
  };
  sql.exec(
    "INSERT INTO audit_act (id, head, homes) VALUES (1, ?, ?)",
    JSON.stringify(head),
    JSON.stringify([...new Set(params.homes ?? [])]),
  );
  if (by !== null && login !== null)
    noteAuditName(sql, "account", by.id, login, params.now);
  if (head.admin && params.reason !== undefined)
    noteReason(sql, head.act, params.reason, params.now);
  const result = change();
  sql.exec("DELETE FROM audit_act");
  return result;
}

/** The act in force, to go with the work it causes elsewhere; null outside one. */
function currentCause(sql: SqlStorage): Audit.Cause | null {
  const row = sql
    .exec<{ readonly head: string }>("SELECT head FROM audit_act")
    .toArray()[0];
  if (row === undefined) return null;
  // Written by actAudited.
  const { act, by, admin, through } = JSON.parse(row.head) as Audit.Act;
  const reason = admin ? (selectReason(sql, act) ?? undefined) : undefined;
  return {
    act,
    by,
    admin,
    through,
    ...(reason === undefined ? {} : { reason }),
  };
}

/** Write an entry under the act in force; throws when there is none. */
function insertAuditEntry(sql: SqlStorage, def: Audit.Def): void {
  sql.exec(
    "INSERT INTO audit_entry (what, who_kind, who_id, on_kind, on_id, before, after) " +
      "VALUES (?, ?, json_extract(?, '$'), ?, json_extract(?, '$'), ?, ?)",
    def.what,
    // An id goes as JSON: a number is bound as a real, and would be written as 5.0.
    def.who?.kind ?? null,
    def.who === null ? null : JSON.stringify(def.who.id),
    def.on.kind,
    JSON.stringify(def.on.id),
    def.before === null ? null : JSON.stringify(def.before),
    def.after === null ? null : JSON.stringify(def.after),
  );
}

/** Say what `id` is called now. The same name again changes nothing. */
function noteAuditName(
  sql: SqlStorage,
  kind: Audit.Named,
  id: number | string,
  name: string,
  now: number,
): void {
  sql.exec(
    "INSERT INTO audit_name (kind, id, name, at) VALUES (?, ?, ?, ?)",
    kind,
    // As text: a number is bound as a real, and would be kept as 5.0.
    String(id),
    name,
    now,
  );
}

/** Keep why act `act` was made. The first said stands: no later word changes a record. */
function noteReason(
  sql: SqlStorage,
  act: string,
  reason: string,
  now: number,
): void {
  if (!selectAuditNamed(sql, "reason", act))
    noteAuditName(sql, "reason", act, reason, now);
}

/** Why a site administrator made act `act`, in their words; null when none is kept. */
const selectReason = (sql: SqlStorage, act: string): string | null =>
  selectAuditName(sql, "reason", act, Number.MAX_SAFE_INTEGER);

/** Remove every name `id` had, leaving when and why. Its entries stay. */
function removeAuditNames(
  sql: SqlStorage,
  kind: Audit.Named,
  id: number | string,
  why: "account-deleted",
  now: number,
): void {
  sql.exec(
    "UPDATE audit_names SET name = NULL, gone_at = ?, gone_why = ? WHERE kind = ? AND id = ? AND name IS NOT NULL",
    now,
    why,
    kind,
    String(id),
  );
}

/**
 * Remove every email of how somebody signed in, and every reason given for stepping into their account, as
 * removeAuditNames does a name: in the Tenant of the person themselves, the one place besides their Account
 * that keeps any.
 */
function removeSignInNames(
  sql: SqlStorage,
  why: "account-deleted",
  now: number,
): void {
  sql.exec(
    "UPDATE audit_names SET name = NULL, gone_at = ?, gone_why = ? WHERE kind IN ('sign-in', 'reason') AND name IS NOT NULL",
    now,
    why,
  );
}

/** An account's latest name: null once it was removed. */
type AuditNamedRow = {
  readonly id: string;
  readonly name: string | null;
  readonly since: number;
};

/** The accounts named here, by id as text after `after`, at most `limit`: a removed name's too. */
function selectNamedAccounts(
  sql: SqlStorage,
  after: string,
  limit: number,
): AuditNamedRow[] {
  return sql
    .exec<AuditNamedRow>(
      "SELECT id, name, since FROM audit_names " +
        "WHERE kind = 'account' AND id > ? AND until IS NULL ORDER BY id LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

interface AuditRow {
  readonly seq: number;
  readonly entry: Audit.Entry;
}

/** Entries after `after`, oldest first, at most `limit`. */
function selectAuditAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): AuditRow[] {
  return sql
    .exec<{ readonly seq: number; readonly entry: string }>(
      "SELECT seq, entry FROM audit_log WHERE seq > ? ORDER BY seq LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => ({
      seq: r.seq,
      // Written by the audit_entry trigger from an Act and a Def.
      entry: JSON.parse(r.entry) as Audit.Entry,
    }));
}

/** The entries act `act` made, copies too, as they came, at most `limit`: by the index on acts. */
function selectActEntries(
  sql: SqlStorage,
  act: string,
  limit: number,
): Audit.Entry[] {
  return sql
    .exec<{ readonly entry: string }>(
      "SELECT entry FROM audit_log WHERE json_extract(entry, '$.act') = ? ORDER BY seq LIMIT ?",
      act,
      limit,
    )
    .toArray()
    .map((r) => JSON.parse(r.entry) as Audit.Entry);
}

/**
 * The latest entry of `what` on `on` that took something away (its `after` is null), this object's own: by the
 * index on `on`, newest first, so it reads that thing's entries back only as far as the last one.
 */
function selectLastEnded(
  sql: SqlStorage,
  on: Audit.On,
  what: Audit.What,
): Audit.Entry | undefined {
  const row = sql
    .exec<{ readonly entry: string }>(
      "SELECT entry FROM audit_log WHERE json_extract(entry, '$.on.kind') = ? " +
        "AND json_extract(entry, '$.on.id') = ? AND origin IS NULL " +
        "AND json_extract(entry, '$.what') = ? AND json_type(entry, '$.after') = 'null' " +
        "ORDER BY seq DESC LIMIT 1",
      on.kind,
      on.id,
      what,
    )
    .toArray()[0];
  return row === undefined ? undefined : (JSON.parse(row.entry) as Audit.Entry);
}

/**
 * The entry selectLastEnded finds and this object's others on the same thing from the same act, newest first, among the
 * `limit` entries of the thing from that one back: an act writes a thing's entries together, however many it writes on others.
 */
function selectEndedTogether(
  sql: SqlStorage,
  on: Audit.On,
  what: Audit.What,
  limit: number,
): Audit.Entry[] {
  const entries = sql
    .exec<{ readonly entry: string }>(
      "SELECT entry FROM audit_log WHERE json_extract(entry, '$.on.kind') = ?1 " +
        "AND json_extract(entry, '$.on.id') = ?2 AND origin IS NULL AND seq <= (" +
        "SELECT seq FROM audit_log WHERE json_extract(entry, '$.on.kind') = ?1 " +
        "AND json_extract(entry, '$.on.id') = ?2 AND origin IS NULL " +
        "AND json_extract(entry, '$.what') = ?3 AND json_type(entry, '$.after') = 'null' " +
        "ORDER BY seq DESC LIMIT 1) ORDER BY seq DESC LIMIT ?4",
      on.kind,
      on.id,
      what,
      limit,
    )
    .toArray()
    .map((r) => JSON.parse(r.entry) as Audit.Entry);
  const act = entries[0]?.act;
  return entries.filter(
    (e) => e.act === act && e.what === what && e.after === null,
  );
}

/** The entries of one thing selectLast looks through. */
const LAST_SCAN = 50;

/** The latest entry of `what` on `on`, this object's own, among that thing's newest LAST_SCAN: its history has no end. */
function selectLast(
  sql: SqlStorage,
  on: Audit.On,
  what: Audit.What,
): Audit.Entry | undefined {
  const row = sql
    .exec<{ readonly entry: string }>(
      "SELECT entry FROM (SELECT seq, origin, entry FROM audit_log WHERE json_extract(entry, '$.on.kind') = ? " +
        "AND json_extract(entry, '$.on.id') = ? ORDER BY seq DESC LIMIT ?) " +
        "WHERE origin IS NULL AND json_extract(entry, '$.what') = ? ORDER BY seq DESC LIMIT 1",
      on.kind,
      on.id,
      LAST_SCAN,
      what,
    )
    .toArray()[0];
  return row === undefined ? undefined : (JSON.parse(row.entry) as Audit.Entry);
}

/** The entry of `what` that act `act` made in this object, if it made one: by the index on acts. */
function selectOfAct(
  sql: SqlStorage,
  act: string,
  what: Audit.What,
): Audit.Entry | undefined {
  const row = sql
    .exec<{ readonly entry: string }>(
      "SELECT entry FROM audit_log WHERE json_extract(entry, '$.act') = ? AND origin IS NULL " +
        "AND json_extract(entry, '$.what') = ? ORDER BY seq LIMIT 1",
      act,
      what,
    )
    .toArray()[0];
  return row === undefined ? undefined : (JSON.parse(row.entry) as Audit.Entry);
}

/** A page's entries, at most. */
const MAX_PAGE = 100;
/** The rows one page reads, at most, filtered or not: a filter that matches little gives a short page and `next`. */
const PAGE_SCAN = 1000;

interface AuditPageQuery {
  /** Entries that happened before the one of this seq; undefined: from the newest. */
  readonly before: number | undefined;
  readonly limit: number;
  /** Only what this account did, by its id, or what followed from it elsewhere: an entry keeps whoever began it. */
  readonly by: number | undefined;
  /** Only this kind of change. */
  readonly what: string | undefined;
  /** Only what followed from this (`from.why`), as `repository-made`. */
  readonly why: string | undefined;
  /** Only what happened to this saved key, by the id it has everywhere (`r12.3`), removed or not. */
  readonly key: string | undefined;
  /** Only what happened to this secret, and to who gets it. With it, `key` isn't looked at. */
  readonly secret: SecretPlace.Place | undefined;
}

type AuditPageRow = {
  readonly seq: number;
  readonly origin: string | null;
  readonly entry: string;
};

/**
 * Entries by when they happened, latest first, each read only as it's asked for: those of `after`'s own
 * moment and a lower seq, then every earlier one. Two seeks of the Tenant's index on when, or of its index on who
 * and when for one account's (repo's audit-read), as many entries can share one moment and a single range would read
 * them all again. They name it, so a log without it fails rather than being read whole. A page that stops early leaves its cursor
 * open until it's collected: rows are written as ever meanwhile, but a table can't be dropped.
 */
function* latestFirst(
  sql: SqlStorage,
  after: { readonly at: number; readonly seq: number } | undefined,
  by: number | undefined,
): Generator<AuditPageRow> {
  const [from, whose] =
    by === undefined
      ? ["audit_log INDEXED BY audit_log_when WHERE ", []]
      : [
          "audit_log INDEXED BY audit_log_by WHERE json_extract(entry, '$.by.id') = ? AND ",
          [by],
        ];
  if (after !== undefined)
    yield* sql.exec<AuditPageRow>(
      `SELECT seq, origin, entry FROM ${from}json_extract(entry, '$.at') = ? AND seq < ? ` +
        "ORDER BY seq DESC LIMIT ?",
      ...whose,
      after.at,
      after.seq,
      PAGE_SCAN + 1,
    );
  yield* sql.exec<AuditPageRow>(
    `SELECT seq, origin, entry FROM ${from}json_extract(entry, '$.at') < ? ` +
      "ORDER BY json_extract(entry, '$.at') DESC, seq DESC LIMIT ?",
    ...whose,
    after?.at ?? Number.MAX_SAFE_INTEGER,
    PAGE_SCAN + 1,
  );
}

/**
 * One saved key's entries, latest first, by the log's index on what each is on: however far back they are, nothing else
 * is read. By seq alone, as one object writes all of a key's entries and sends its copies in order.
 */
function keyLatestFirst(
  sql: SqlStorage,
  before: number | undefined,
  key: string,
): Iterable<AuditPageRow> {
  return sql.exec<AuditPageRow>(
    "SELECT seq, origin, entry FROM audit_log INDEXED BY audit_log_on WHERE json_extract(entry, '$.on.kind') = 'key' " +
      "AND json_extract(entry, '$.on.id') = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
    key,
    before ?? Number.MAX_SAFE_INTEGER,
    PAGE_SCAN + 1,
  );
}

/**
 * One secret's entries, latest first, by a Tenant's index on them (repo's audit-read), and by seq for the reason a key's
 * are. Those of another secret with its name in the same place, an environment's or one for something else, are read too
 * and left to isOf.
 */
function secretLatestFirst(
  sql: SqlStorage,
  before: number | undefined,
  { on, name }: SecretPlace.Place,
): Iterable<AuditPageRow> {
  return sql.exec<AuditPageRow>(
    "SELECT seq, origin, entry FROM audit_log INDEXED BY audit_log_secret " +
      "WHERE json_extract(entry, '$.what') IN ('secret', 'secret-use') " +
      "AND coalesce(json_extract(entry, '$.after.name'), json_extract(entry, '$.before.name')) = ? " +
      "AND json_extract(entry, '$.on.kind') = ? AND json_extract(entry, '$.on.id') = ? AND seq < ? " +
      "ORDER BY seq DESC LIMIT ?",
    name,
    on.kind,
    on.id,
    before ?? Number.MAX_SAFE_INTEGER,
    PAGE_SCAN + 1,
  );
}

/**
 * A page of a Tenant's entries, the latest to happen first, with the names each needs; null when `before`
 * is no entry of its. It reads at most PAGE_SCAN rows and one more, so a filter that matches few answers
 * a short page, and `next` says where to read on.
 */
function selectAuditPage(
  sql: SqlStorage,
  q: AuditPageQuery,
): Audit.Page | null {
  const limit = Math.max(1, Math.min(q.limit, MAX_PAGE));
  const after =
    q.before === undefined
      ? undefined
      : sql
          .exec<{ readonly at: number; readonly seq: number }>(
            "SELECT json_extract(entry, '$.at') AS at, seq FROM audit_log WHERE seq = ?",
            q.before,
          )
          .toArray()[0];
  if (q.before !== undefined && after === undefined) return null;
  const entries: Audit.Listed[] = [];
  let last: number | undefined;
  let read = 0;
  const rows =
    q.secret !== undefined
      ? secretLatestFirst(sql, after?.seq, q.secret)
      : q.key === undefined
        ? latestFirst(sql, after, q.by)
        : keyLatestFirst(sql, after?.seq, q.key);
  for (const r of rows) {
    // One more than the page: there's more to read.
    if (last !== undefined && (entries.length === limit || read === PAGE_SCAN))
      return { entries, next: last };
    read += 1;
    last = r.seq;
    // Written by the audit_entry trigger, or kept as sent by insertCopies.
    const entry = JSON.parse(r.entry) as Audit.Entry;
    if (
      // latestFirst has read only theirs; the other two read everybody's.
      (q.by === undefined || entry.by?.id === q.by) &&
      (q.what === undefined || entry.what === q.what) &&
      (q.why === undefined || entry.from?.why === q.why) &&
      (q.secret === undefined || SecretPlace.isOf(entry, q.secret))
    ) {
      const repoId = auditRepoId(entry);
      entries.push({
        seq: r.seq,
        origin: r.origin,
        entry,
        ...accountsNamed(sql, entry),
        teams: teamsNamed(sql, entry),
        // A Project's title isn't kept here: the Tenant reads it as now (tenant/audit-read.ts).
        projects: [],
        repository:
          repoId === undefined
            ? null
            : selectAuditName(sql, "repository", repoId, entry.at),
        signIn: signInNamed(sql, entry)?.name ?? null,
        key: keyNamed(sql, entry)?.name ?? null,
        reason: entry.admin ? selectReason(sql, entry.act) : null,
      });
    }
  }
  return { entries, next: null };
}

/** Copies one call carries, at most. */
const MAX_COPIES = 100;

/** The accounts `entry` names, with what each was called then, and those that were deleted since. */
function accountsNamed(
  sql: SqlStorage,
  entry: Audit.Entry,
): Pick<Audit.Listed, "names" | "deleted"> {
  const names: Audit.NamedAccount[] = [];
  const deleted: number[] = [];
  for (const id of new Set(auditAccountIds(entry))) {
    const kept = selectAuditNameRow(sql, "account", id, entry.at);
    if (kept === undefined) continue;
    if (kept.name !== null) names.push({ id, name: kept.name });
    else if (kept.goneWhy === "account-deleted") deleted.push(id);
  }
  return { names, deleted };
}

/** The email of the identity `entry` is about, where one is known: a person's own entry about how they sign in. */
function signInNamed(
  sql: SqlStorage,
  entry: Audit.Entry,
): Audit.NamedSignIn | undefined {
  if (entry.what !== "sign-in-method") return undefined;
  const id = (entry.after ?? entry.before)?.["identity"];
  if (typeof id !== "string") return undefined;
  const name = selectAuditName(sql, "sign-in", id, entry.at);
  return name === null ? undefined : { id, name };
}

/** What the key `entry` is on is called, where that's known. */
function keyNamed(
  sql: SqlStorage,
  entry: Audit.Entry,
): Audit.NamedKey | undefined {
  if (entry.on.kind !== "key") return undefined;
  const id = String(entry.on.id);
  const name = selectAuditName(sql, "key", id, entry.at);
  return name === null ? undefined : { id, name };
}

/**
 * The repository an entry names: the one it's on, the one a secret of an account's is selected for, or the one
 * whose key it's on, from the key's id (`r12.3`). No entry names two.
 */
function auditRepoId(entry: Audit.Entry): number | string | undefined {
  const named = [entry.on, entry.who].find((x) => x?.kind === "repository");
  if (named !== undefined || entry.on.kind !== "key") return named?.id;
  return /^r(\d+)\./.exec(String(entry.on.id))?.[1];
}

/** The accounts an entry names: who did it, whose access, and an account or agent it's on. */
function auditAccountIds(entry: Audit.Entry): number[] {
  const ids = [
    entry.by?.id,
    entry.who?.kind === "account" ? Number(entry.who.id) : undefined,
    entry.on.kind === "account" || entry.on.kind === "agent"
      ? Number(entry.on.id)
      : undefined,
    // Who gave or saved what stood (a key's `givenBy`, `savedBy`): an account's id. A page of agents
    // below (`accounts`, role-below). And whose budget money moved between, or who passed a key on (`from`).
    ...[entry.before, entry.after].flatMap((state) =>
      state === null
        ? []
        : Object.entries(state).flatMap(([k, v]) =>
            (k.endsWith("By") ||
              (k === "from" &&
                (entry.what === "funds" || entry.what === "key-use"))) &&
            typeof v === "number"
              ? [v]
              : k === "accounts" && Array.isArray(v)
                ? v.filter((id): id is number => typeof id === "number")
                : [],
          ),
    ),
  ];
  return ids.filter(
    (id): id is number => id !== undefined && Number.isSafeInteger(id),
  );
}

/** The teams an entry names, as `who` or `on`. */
function auditTeamIds(entry: Audit.Entry): number[] {
  const ids = [
    entry.who?.kind === "team" ? Number(entry.who.id) : undefined,
    entry.on.kind === "team" ? Number(entry.on.id) : undefined,
  ];
  return ids.filter(
    (id): id is number => id !== undefined && Number.isSafeInteger(id),
  );
}

/** The teams `entry` names, with what each was called then, where a name was noted. */
function teamsNamed(sql: SqlStorage, entry: Audit.Entry): Audit.NamedAccount[] {
  return [...new Set(auditTeamIds(entry))].flatMap((id) => {
    const name = selectAuditName(sql, "team", id, entry.at);
    return name === null ? [] : [{ id, name }];
  });
}

/** The oldest copies still to send, at most `limit`, all for one Tenant. */
function selectAuditOut(sql: SqlStorage, limit: number): Audit.Copy[] {
  return sql
    .exec<{
      readonly seq: number;
      readonly home: number;
      readonly entry: string;
    }>(
      "SELECT o.seq, o.home, l.entry FROM audit_out o JOIN audit_log l ON l.seq = o.seq " +
        "WHERE o.home = (SELECT home FROM audit_out ORDER BY seq, home LIMIT 1) ORDER BY o.seq LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => {
      const entry = JSON.parse(r.entry) as Audit.Entry;
      return {
        ...r,
        names: accountsNamed(sql, entry).names,
        signIn: signInNamed(sql, entry),
        key: keyNamed(sql, entry),
        reason: entry.admin
          ? (selectReason(sql, entry.act) ?? undefined)
          : undefined,
      };
    });
}

/** `home` has its copies up to `seq`. */
function ackAuditOut(sql: SqlStorage, home: number, seq: number): void {
  sql.exec("DELETE FROM audit_out WHERE home = ? AND seq <= ?", home, seq);
}

/** Whether every copy has arrived: what a purge waits for. */
function auditDrained(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM audit_out LIMIT 1").toArray().length === 0;
}

/**
 * When what the oldest copy still to send tells of happened; undefined when every copy has arrived. That's when its
 * entry was written, but for a way to sign in, whose entry can come here later than what it tells of.
 */
function selectWaitingSince(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ readonly at: number }>(
      "SELECT json_extract(l.entry, '$.at') AS at FROM audit_out o JOIN audit_log l ON l.seq = o.seq " +
        "ORDER BY o.seq LIMIT 1",
    )
    .toArray()[0]?.at;
}

/** Whether this object has, or had and removed, a name for `id`. */
function selectAuditNamed(
  sql: SqlStorage,
  kind: Audit.Named,
  id: number | string,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM audit_names WHERE kind = ? AND id = ? LIMIT 1",
        kind,
        String(id),
      )
      .toArray().length > 0
  );
}

/** Whether what's held under this copy's number is this copy, sent again. */
function holdsCopy(
  sql: SqlStorage,
  origin: string,
  copy: Pick<Audit.Copy, "seq" | "entry">,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM audit_log WHERE origin = ? AND origin_seq = ? AND entry = ?",
        origin,
        copy.seq,
        copy.entry,
      )
      .toArray().length > 0
  );
}

/**
 * Keep copies from the object `origin`. One that's here already changes nothing. Each account they
 * name is looked up once, however many of the copies name it: how many they are.
 */
function insertAuditCopies(
  sql: SqlStorage,
  origin: string,
  copies: readonly Omit<Audit.Copy, "home">[],
  now: number,
): number {
  const names = new Map<number, string>();
  for (const copy of copies)
    for (const { id, name } of copy.names)
      if (!names.has(id)) names.set(id, name);
  // Only for an account this object has no name for: what it heard itself is dated better.
  for (const [id, name] of names)
    if (!selectAuditNamed(sql, "account", id))
      noteAuditName(sql, "account", id, name, now);
  for (const { signIn } of copies)
    if (signIn !== undefined && !selectAuditNamed(sql, "sign-in", signIn.id))
      noteAuditName(sql, "sign-in", signIn.id, signIn.name, now);
  for (const { key } of copies)
    if (key !== undefined && !selectAuditNamed(sql, "key", key.id))
      noteAuditName(sql, "key", key.id, key.name, now);
  for (const { reason, entry } of copies)
    if (reason !== undefined)
      noteReason(sql, (JSON.parse(entry) as Audit.Entry).act, reason, now);
  for (const copy of copies) {
    const kept = sql.exec(
      "INSERT INTO audit_log (origin, origin_seq, entry) VALUES (?, ?, ?) " +
        "ON CONFLICT (origin, origin_seq) DO NOTHING RETURNING seq",
      origin,
      copy.seq,
      copy.entry,
    );
    if (kept.toArray().length === 0 && !holdsCopy(sql, origin, copy))
      console.error(
        `audit: ${origin} sent another entry as its ${String(copy.seq)}, which is held already, so it isn't kept`,
      );
  }
  return names.size;
}

/** What `id` was called at `at`; its first known name for a time before that. Null: not known, or removed. */
const selectAuditName = (
  sql: SqlStorage,
  kind: Audit.Named,
  id: number | string,
  at: number,
): string | null => selectAuditNameRow(sql, kind, id, at)?.name ?? null;

/** The same, with why it went where it was removed; undefined: never known here. */
function selectAuditNameRow(
  sql: SqlStorage,
  kind: Audit.Named,
  id: number | string,
  at: number,
):
  | { readonly name: string | null; readonly goneWhy: string | null }
  | undefined {
  return sql
    .exec<{ readonly name: string | null; readonly goneWhy: string | null }>(
      "SELECT name, gone_why AS goneWhy FROM audit_names WHERE kind = ? AND id = ? ORDER BY since <= ? DESC, " +
        "CASE WHEN since <= ? THEN -since ELSE since END, rowid DESC LIMIT 1",
      kind,
      String(id),
      at,
      at,
    )
    .toArray()[0];
}

export type {
  AuditActParams as ActParams,
  AuditRow as Row,
  AuditPageQuery as PageQuery,
};
export {
  MAX_COPIES,
  auditAccountIds as accountIds,
  auditTeamIds as teamIds,
  auditMigrations as migrations,
  actAudited as act,
  actWithin,
  currentCause,
  insertAuditEntry as entry,
  noteAuditName as noteName,
  selectReason as reasonFor,
  removeAuditNames as removeNames,
  removeSignInNames,
  selectNamedAccounts as selectNamed,
  MAX_PAGE,
  selectAuditAfter as selectAfter,
  selectAuditPage as selectPage,
  selectLast as last,
  selectLastEnded as lastEnded,
  selectEndedTogether as endedTogether,
  selectOfAct as ofAct,
  selectActEntries as entriesOf,
  selectAuditOut as selectOut,
  ackAuditOut as ackOut,
  auditDrained as drained,
  selectWaitingSince as waitingSince,
  insertAuditCopies as insertCopies,
  selectAuditName as nameAt,
};
