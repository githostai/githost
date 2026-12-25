// The keys Domain's DO SQL (migrations/keys).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import * as KeyPlace from "@githost/lib/key-place";
import migration0014 from "../../migrations/keys/0014-tables.sql";
import migration0015 from "../../migrations/keys/0015-users-count.sql";
import migration0016 from "../../migrations/keys/0016-send-failed.sql";
import migration0017 from "../../migrations/keys/0017-accounts.sql";
import migration0018 from "../../migrations/keys/0018-asked.sql";
import migration0019 from "../../migrations/keys/0019-asks.sql";
import migration0020 from "../../migrations/keys/0020-nearer.sql";
import migration0021 from "../../migrations/keys/0021-asks-tell.sql";
import migration0022 from "../../migrations/keys/0022-count-out.sql";
import * as Inbound from "@githost/lib/inbound";
import type { Shape } from "@githost/lib/known-keys";
import { MAX_ASKS_OVER } from "./keys.ts";
import type * as Keys from "./keys.ts";

/** Append only. */
const migrations: readonly Migration[] = [
  { aspect: "keys", version: 14, name: "tables", sql: migration0014 },
  { aspect: "keys", version: 15, name: "users-count", sql: migration0015 },
  { aspect: "keys", version: 16, name: "send-failed", sql: migration0016 },
  { aspect: "keys", version: 17, name: "accounts", sql: migration0017 },
  { aspect: "keys", version: 18, name: "asked", sql: migration0018 },
  { aspect: "keys", version: 19, name: "asks", sql: migration0019 },
  { aspect: "keys", version: 20, name: "nearer", sql: migration0020 },
  { aspect: "keys", version: 21, name: "asks-tell", sql: migration0021 },
  { aspect: "keys", version: 22, name: "count-out", sql: migration0022 },
];

type KeyRow = {
  readonly number: number;
  readonly name: string;
  readonly about: string;
  readonly box: string;
  readonly place: string;
  readonly shape: string;
  readonly version: number;
  readonly savedBy: number;
  readonly savedAt: number;
  readonly saverHome: number | null;
  readonly changedBy: number;
  readonly changedAt: number;
  readonly sealedAs: string | null;
};

type UserRow = {
  readonly number: number;
  readonly agentId: number;
  readonly fromId: number;
  readonly ownerId: number;
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
  readonly mayPassOn: number;
  readonly thereAt: number | null;
  readonly notThere: string | null;
};

const KEY_COLUMNS =
  "number, name, about, box, place, shape, version, saved_by AS savedBy, saved_at AS savedAt, " +
  "saver_home AS saverHome, changed_by AS changedBy, changed_at AS changedAt, sealed_as AS sealedAs";
const USER_COLUMNS =
  "number, agent_id AS agentId, from_id AS fromId, owner_id AS ownerId, " +
  "given_by AS givenBy, given_at AS givenAt, until, may_pass_on AS mayPassOn, " +
  "there_at AS thereAt, there AS notThere";

/** A stored place was checked when it was written, so one that doesn't read is a damaged row. */
function fromKeyRow(row: KeyRow): Keys.Val {
  const place = KeyPlace.readPlace(JSON.parse(row.place));
  if (typeof place === "string") throw new Error("key row: " + place);
  return {
    ...row,
    place,
    shape: JSON.parse(row.shape) as Shape,
    sealedAs: row.sealedAs ?? undefined,
  };
}

const fromUserRow = ({ thereAt, notThere, ...row }: UserRow): Keys.UserVal => ({
  ...row,
  mayPassOn: row.mayPassOn !== 0,
  there:
    thereAt === null
      ? null
      : { at: thereAt, notSet: Inbound.keyNotSetOf(notThere) ?? null },
});

type OwnerRow = { readonly tenantId: number; readonly generation: number };

/** Who answers for the agents here; undefined before the first key. */
function selectOwner(sql: SqlStorage): Keys.Owner | undefined {
  return sql
    .exec<OwnerRow>(
      "SELECT tenant_id AS tenantId, generation FROM keys_home WHERE one = 1",
    )
    .toArray()[0];
}

/** `scope`: the first part of its keys' ids, which the audit log's triggers name them by. */
function putOwner(sql: SqlStorage, owner: Keys.Owner, scope: string): void {
  sql
    .exec(
      "INSERT INTO keys_home (one, tenant_id, generation, next, scope) VALUES (1, ?, ?, 1, ?) " +
        "ON CONFLICT (one) DO UPDATE SET tenant_id = excluded.tenant_id, " +
        "generation = excluded.generation, scope = excluded.scope RETURNING one",
      owner.tenantId,
      owner.generation,
      scope,
    )
    .toArray();
}

/** The next key's number, taken whether or not the key is then saved. */
function takeNumber(sql: SqlStorage): number {
  return sql
    .exec<{ taken: number }>(
      "UPDATE keys_home SET next = next + 1 WHERE one = 1 RETURNING next - 1 AS taken",
    )
    .one().taken;
}

function countKeys(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM keys_saved").one()
    .n;
}

function selectKey(sql: SqlStorage, ref: Keys.Ref): Keys.Val | undefined {
  const row = sql
    .exec<KeyRow>(
      "SELECT " + KEY_COLUMNS + " FROM keys_saved WHERE number = ?",
      ref.number,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromKeyRow(row);
}

function hasName(sql: SqlStorage, name: string): boolean {
  return (
    sql.exec("SELECT number FROM keys_saved WHERE name = ?", name).toArray()
      .length > 0
  );
}

/** The key named `name`, by its name's unique index: one row. */
function selectNamed(sql: SqlStorage, name: string): Keys.Named | undefined {
  const row = sql
    .exec<{ readonly number: number; readonly version: number }>(
      "SELECT number, version FROM keys_saved WHERE name = ?",
      name,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { number: row.number, version: row.version };
}

/** Every key's number and name: at most MAX_KEYS. */
const selectNames = (
  sql: SqlStorage,
): { number: number; name: string; at: number; byId: number }[] =>
  sql
    .exec<{ number: number; name: string; at: number; byId: number }>(
      "SELECT number, name, saved_at AS at, saved_by AS byId FROM keys_saved ORDER BY name",
    )
    .toArray();

/** Every key, by name: at most MAX_KEYS. */
function selectKeys(sql: SqlStorage): readonly Keys.Val[] {
  return sql
    .exec<KeyRow>("SELECT " + KEY_COLUMNS + " FROM keys_saved ORDER BY name")
    .toArray()
    .map(fromKeyRow);
}

/** `sentDespite`: the service the value looked like the key of, when the person sent it elsewhere anyway. */
function insertKey(
  sql: SqlStorage,
  key: Keys.Def,
  sentDespite: string | null = null,
): Keys.Val {
  return fromKeyRow(
    sql
      .exec<KeyRow>(
        "INSERT INTO keys_saved (number, name, about, box, place, shape, version, saved_by, saved_at, " +
          "saver_home, changed_by, changed_at, sent_despite) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?) RETURNING " +
          KEY_COLUMNS,
        key.number,
        key.name,
        key.about,
        key.box,
        JSON.stringify(key.place),
        JSON.stringify(key.shape),
        key.savedBy,
        key.savedAt,
        key.saverHome,
        key.savedBy,
        key.savedAt,
        sentDespite,
      )
      .one(),
  );
}

/**
 * `key` as it's now to be, at its next version. A new box was sealed here, under this repository's own
 * id, so a restored key's `sealed_as` goes with the box it named. `sentDespite`: the service the new value looked like the key of,
 * when its writer sent it elsewhere anyway (in this change's audit entry); null for any other change.
 */
function updateKey(
  sql: SqlStorage,
  key: Keys.Val,
  sentDespite: string | null = null,
): Keys.Val {
  return fromKeyRow(
    sql
      .exec<KeyRow>(
        "UPDATE keys_saved SET sealed_as = iif(box IS ?, sealed_as, NULL), about = ?, box = ?, place = ?, " +
          "shape = ?, version = version + 1, saved_by = ?, saved_at = ?, saver_home = ?, changed_by = ?, " +
          "changed_at = ?, sent_despite = ? WHERE number = ? RETURNING " +
          KEY_COLUMNS,
        key.box,
        key.about,
        key.box,
        JSON.stringify(key.place),
        JSON.stringify(key.shape),
        key.savedBy,
        key.savedAt,
        key.saverHome,
        key.changedBy,
        key.changedAt,
        sentDespite,
        key.number,
      )
      .one(),
  );
}

/** Everyone's use of the key: each agent's, however it came by it, its repositories', the workflows' and the mirror's. */
function deleteUses(sql: SqlStorage, ref: Keys.Ref): void {
  for (const table of ["keys_users", "keys_repos"])
    sql
      .exec(
        "DELETE FROM " + table + " WHERE number = ? RETURNING number",
        ref.number,
      )
      .toArray();
  deleteWorkflows(sql, ref);
  deleteMirror(sql, ref);
}

/** The key and everyone's use of it. False when there was none. */
function deleteKey(sql: SqlStorage, ref: Keys.Ref): boolean {
  deleteUses(sql, ref);
  for (const table of ["keys_used", "keys_used_in"])
    sql
      .exec(
        "DELETE FROM " + table + " WHERE number = ? RETURNING number",
        ref.number,
      )
      .toArray();
  return (
    sql
      .exec(
        "DELETE FROM keys_saved WHERE number = ? RETURNING number",
        ref.number,
      )
      .toArray().length > 0
  );
}

/** Every agent given a key, in the order they were: at most MAX_USERS. */
function selectUsers(sql: SqlStorage, ref: Keys.Ref): readonly Keys.UserVal[] {
  return sql
    .exec<UserRow>(
      "SELECT " +
        USER_COLUMNS +
        " FROM keys_users WHERE number = ? ORDER BY given_at, agent_id",
      ref.number,
    )
    .toArray()
    .map(fromUserRow);
}

/**
 * An agent can have one key more than once: from a person, and from each agent that passed it on. This picks the use
 * that lasts longest, whose columns SQLite's one MAX() in a grouped select takes the rest of the row from.
 */
const LONGEST = "MAX(coalesce(until, 9e15)) AS lasts";
// Its readers write `+given_at`, which keeps SQLite off keys_users_given: by that index each use would read everybody
// the key was given to.

/**
 * What one agent may use, however it came by it, and hasn't run out: `limit` keys at most, by number, the longest use
 * of each. `endedAt`: when it was last cut off, which ended what it was given until then.
 */
function selectUsesOf(
  sql: SqlStorage,
  agentId: number,
  now: number,
  limit: number,
  endedAt: number | null = null,
): readonly Keys.UserVal[] {
  return sql
    .exec<UserRow>(
      "SELECT " +
        USER_COLUMNS +
        ", " +
        LONGEST +
        " FROM keys_users WHERE agent_id = ? AND (until IS NULL OR until > ?) AND +given_at > ? " +
        "GROUP BY number ORDER BY number LIMIT ?",
      agentId,
      now,
      endedAt ?? -1,
      limit,
    )
    .toArray()
    .map(fromUserRow);
}

/** Agent `agentId`'s longest use of a key that stands now (as selectUsesOf); `passing`: one it may pass on. */
function selectStandingUse(
  sql: SqlStorage,
  ref: Keys.Ref & { readonly agentId: number },
  now: number,
  endedAt: number | null = null,
  passing = false,
): Keys.UserVal | undefined {
  const row = sql
    .exec<UserRow>(
      "SELECT " +
        USER_COLUMNS +
        ", " +
        LONGEST +
        " FROM keys_users WHERE number = ? AND agent_id = ? AND (until IS NULL OR until > ?) AND +given_at > ? " +
        (passing ? "AND may_pass_on = 1 " : "") +
        "GROUP BY number",
      ref.number,
      ref.agentId,
      now,
      endedAt ?? -1,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromUserRow(row);
}

/**
 * What `agentId` passed on, brought back within what it has: gone when it has no use left that it may pass on, else
 * ending no later than the longest of those. And so on down, in the same act. A key has at most MAX_USERS uses, and
 * each pass goes only below its giver, so this ends.
 */
function settlePassed(sql: SqlStorage, number: number, agentId: number): void {
  const [most] = sql
    .exec<{ readonly lasts: number | null }>(
      "SELECT MAX(coalesce(until, 9e15)) AS lasts FROM keys_users WHERE number = ? AND agent_id = ? AND may_pass_on = 1",
      number,
      agentId,
    )
    .toArray();
  const lasts = most?.lasts ?? null;
  // Named, or SQLite reads by the primary key everybody the key was given to (migrations/keys 0017).
  const below = (
    lasts === null
      ? sql.exec<{ readonly id: number }>(
          "DELETE FROM keys_users INDEXED BY keys_users_passed WHERE number = ? AND from_id = ? AND from_id <> 0 RETURNING agent_id AS id",
          number,
          agentId,
        )
      : sql.exec<{ readonly id: number }>(
          "UPDATE keys_users INDEXED BY keys_users_passed SET until = ?1 WHERE number = ?2 AND from_id = ?3 AND from_id <> 0 AND coalesce(until, 9e15) > ?1 " +
            "RETURNING agent_id AS id",
          lasts,
          number,
          agentId,
        )
  )
    .toArray()
    .map((r) => r.id);
  for (const id of below) settlePassed(sql, number, id);
}

/** Whether any use `agentId` has of the key came through `from`, however far up. At most MAX_USERS uses. */
function cameThrough(
  sql: SqlStorage,
  { number, agentId }: { readonly number: number; readonly agentId: number },
  from: number,
): boolean {
  return (
    sql
      .exec(
        "WITH RECURSIVE up(id) AS (SELECT ?2 UNION SELECT u.from_id FROM up JOIN keys_users u " +
          "ON u.number = ?1 AND u.agent_id = up.id AND u.from_id <> 0) SELECT id FROM up WHERE id = ?3",
        number,
        agentId,
        from,
      )
      .toArray().length > 0
  );
}

/** A type, not an interface, for `exec`: Keys.RepoView with its key's number. */
type RepoRow = {
  readonly number: number;
  readonly repoId: number;
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
};

const REPO_COLUMNS =
  "number, repo_id AS repoId, given_by AS givenBy, given_at AS givenAt, until";

/** Each repository every key (or only `number`) was given to, by its id. */
function selectRepos(sql: SqlStorage, number?: number): readonly RepoRow[] {
  return sql
    .exec<RepoRow>(
      "SELECT " +
        REPO_COLUMNS +
        " FROM keys_repos" +
        (number === undefined ? "" : " WHERE number = ?") +
        // In the table's own order: sorting by when each was given would read every row again.
        " ORDER BY number, repo_id",
      ...(number === undefined ? [] : [number]),
    )
    .toArray();
}

/** The keys given to repositories that haven't run out, by key then repository, at most `limit`. */
function selectGivenRepos(
  sql: SqlStorage,
  now: number,
  limit: number,
): readonly Keys.GivenRepo[] {
  return sql
    .exec<{
      readonly repoId: number;
      readonly number: number;
      readonly name: string;
      readonly until: number | null;
    }>(
      "SELECT g.repo_id AS repoId, g.number, k.name, g.until FROM keys_repos g JOIN keys_saved k ON k.number = g.number " +
        "WHERE g.until IS NULL OR g.until > ? ORDER BY g.number, g.repo_id LIMIT ?",
      now,
      limit,
    )
    .toArray();
}

/** The keys given to repository `repoId` that haven't run out, by number: at most MAX_KEYS. */
function selectKeysAt(
  sql: SqlStorage,
  repoId: number,
  now: number,
): readonly number[] {
  return sql
    .exec<{ readonly number: number }>(
      "SELECT number FROM keys_repos WHERE repo_id = ? AND (until IS NULL OR until > ?) ORDER BY number",
      repoId,
      now,
    )
    .toArray()
    .map((r) => r.number);
}

/** Whether key `number` is given to repository `repoId` now. */
function isAt(
  sql: SqlStorage,
  number: number,
  repoId: number,
  now: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM keys_repos WHERE number = ? AND repo_id = ? AND (until IS NULL OR until > ?)",
        number,
        repoId,
        now,
      )
      .toArray().length > 0
  );
}

function putRepo(sql: SqlStorage, row: RepoRow): void {
  sql
    .exec(
      "INSERT INTO keys_repos (number, repo_id, given_by, given_at, until) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (number, repo_id) DO UPDATE SET given_by = excluded.given_by, given_at = excluded.given_at, " +
        "until = excluded.until RETURNING number",
      row.number,
      row.repoId,
      row.givenBy,
      row.givenAt,
      row.until,
    )
    .toArray();
}

/** Whether it was there to take away. */
function deleteRepo(sql: SqlStorage, number: number, repoId: number): boolean {
  return (
    sql
      .exec(
        "DELETE FROM keys_repos WHERE number = ? AND repo_id = ? RETURNING number",
        number,
        repoId,
      )
      .toArray().length > 0
  );
}

/** How one use stands, for the agent's home (keys_homes_out): `name` null once it's gone. */
interface HomeWord {
  readonly ownerId: number;
  readonly agentId: number;
  readonly number: number;
  readonly marks: number;
  readonly name: string | null;
  readonly until: number | null;
  /** 1: the agent asked for it (sayAsked). */
  readonly asked: number;
}

/** The agent asked for the key it was just given: its home is told so, even where it heard of the key already. */
function sayAsked(
  sql: SqlStorage,
  user: Omit<Keys.UserRef, "fromId">,
  ownerId: number,
): void {
  sql
    .exec(
      "INSERT INTO keys_homes_out (owner_id, agent_id, number, marks, asked) VALUES (?, ?, ?, 1, 1) " +
        "ON CONFLICT (owner_id, agent_id, number) DO UPDATE SET marks = marks + 1, asked = 1 RETURNING number",
      ownerId,
      user.agentId,
      user.number,
    )
    .toArray();
}

/** What the first home waiting hasn't heard, as it stands now: at most `limit`, all of that one home. */
function selectHomesOut(sql: SqlStorage, limit: number): readonly HomeWord[] {
  return sql
    .exec<{
      readonly ownerId: number;
      readonly agentId: number;
      readonly number: number;
      readonly marks: number;
      readonly name: string | null;
      readonly until: number | null;
      readonly asked: number;
    }>(
      "SELECT o.owner_id AS ownerId, o.agent_id AS agentId, o.number, o.marks, o.asked, " +
        "(SELECT k.name FROM keys_saved k WHERE k.number = o.number AND EXISTS (SELECT 1 FROM keys_users u " +
        "WHERE u.number = o.number AND u.agent_id = o.agent_id)) AS name, " +
        "(SELECT nullif(MAX(coalesce(u.until, 9e15)), 9e15) FROM keys_users u WHERE u.number = o.number " +
        "AND u.agent_id = o.agent_id) AS until " +
        "FROM keys_homes_out o WHERE o.owner_id = (SELECT owner_id FROM keys_homes_out ORDER BY owner_id LIMIT 1) " +
        "ORDER BY o.agent_id, o.number LIMIT ?",
      limit,
    )
    .toArray();
}

/** Those words arrived. One changed since stays, to be sent again. */
function ackHomesOut(sql: SqlStorage, words: readonly HomeWord[]): void {
  for (const w of words)
    sql
      .exec(
        "DELETE FROM keys_homes_out WHERE owner_id = ? AND agent_id = ? AND number = ? AND marks = ? RETURNING number",
        w.ownerId,
        w.agentId,
        w.number,
        w.marks,
      )
      .toArray();
}

const homesHeard = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM keys_homes_out LIMIT 1").toArray().length === 0;

type CountOut = {
  readonly marks: number;
  readonly keys: number;
  readonly tenantId: number;
};

/** How many keys there are and whose the repository is, both as they stand now; undefined when they've heard. */
function selectCountOut(sql: SqlStorage): CountOut | undefined {
  return sql
    .exec<CountOut>(
      "SELECT o.marks, (SELECT COUNT(*) FROM keys_saved) AS keys, h.tenant_id AS tenantId " +
        "FROM keys_count_out o JOIN keys_home h ON h.one = o.one",
    )
    .toArray()[0];
}

/** Whether they're still to hear. Asked after every request here, so it reads the mark and counts nothing. */
const countUnsaid = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM keys_count_out").toArray().length > 0;

/** They heard the count as it stood at `marks`. Changed since, it stays, to be said again. */
function ackCountOut(sql: SqlStorage, marks: number): void {
  sql
    .exec("DELETE FROM keys_count_out WHERE marks = ? RETURNING one", marks)
    .toArray();
}

/** To be said though no key was saved or removed: somebody else has the repository now. */
function markCount(sql: SqlStorage): void {
  sql
    .exec(
      "INSERT INTO keys_count_out (one, marks) VALUES (1, 1) ON CONFLICT (one) DO UPDATE SET marks = marks + 1 RETURNING one",
    )
    .toArray();
}

/** Workflows and the mirror among a key's users, whose ids are all above these. */
const WORKFLOWS_USER = 0;
const MIRROR_USER = -1;

type GivenByRow = {
  readonly number: number;
  readonly userId: number;
  readonly givenAt: number;
  readonly until: number | null;
};

const useBy = (userId: number): Keys.UseBy =>
  userId === WORKFLOWS_USER
    ? "workflows"
    : userId === MIRROR_USER
      ? "mirror"
      : userId;

/**
 * The uses `by` gave that stand, past the use (`number`, `user`), `limit` at most: agents', the workflows' and the
 * mirror's, by key, then user. It reads every use there is (at most MAX_KEYS keys of MAX_USERS agents), only when a
 * person looks over what somebody leaving gave.
 */
function selectGivenBy(
  sql: SqlStorage,
  by: number,
  after: { readonly number: number; readonly user: number },
  now: number,
  limit: number,
): readonly (Keys.GivenUse & { readonly userId: number })[] {
  const names = new Map(
    sql
      .exec<{ readonly number: number; readonly name: string }>(
        "SELECT number, name FROM keys_saved",
      )
      .toArray()
      .map((k) => [k.number, k.name]),
  );
  // Each table down its own key, and merged here: a sort of all three in SQL reads each row three times.
  const from = (uses: string): readonly GivenByRow[] =>
    sql
      .exec<GivenByRow>(
        "SELECT number, given_at AS givenAt, " +
          uses +
          " WHERE given_by = ? AND (number, userId) > (?, ?) AND (until IS NULL OR until > ?) " +
          "ORDER BY number, userId LIMIT ?",
        by,
        after.number,
        after.user,
        now,
        limit,
      )
      .toArray();
  return [
    ...from("until, agent_id AS userId FROM keys_users"),
    ...from("until, 0 AS userId FROM keys_workflows"),
    ...from("NULL AS until, -1 AS userId FROM keys_mirror"),
  ]
    .sort((a, b) =>
      a.number === b.number ? a.userId - b.userId : a.number - b.number,
    )
    .slice(0, limit)
    .flatMap((row) => {
      const name = names.get(row.number);
      return name === undefined
        ? []
        : [{ ...row, name, user: useBy(row.userId) }];
    });
}

/**
 * Each key's first `most` agents, those that still have it first and then by when they were given it, with how many
 * it has in all and how many of those have `ended`: a row a key (its count, kept by triggers), its first `most` by
 * keys_users_given (migrations/keys 0015), and the ended by keys_users_until (0017).
 */
function selectFirstUsers(
  sql: SqlStorage,
  most: number,
  now: number,
): readonly (Keys.UserVal & {
  readonly count: number;
  readonly ended: number;
})[] {
  const counts = sql
    .exec<{ readonly number: number; readonly users: number }>(
      "SELECT number, users FROM keys_saved WHERE users > 0 ORDER BY number",
    )
    .toArray();
  const over = new Map(
    sql
      .exec<{ readonly number: number; readonly ended: number }>(
        "SELECT number, COUNT(*) AS ended FROM keys_users WHERE until IS NOT NULL AND until <= ? GROUP BY number",
        now,
      )
      .toArray()
      .map((r) => [r.number, r.ended]),
  );
  return counts.flatMap(({ number, users }) => {
    const ended = over.get(number) ?? 0;
    return sql
      .exec<UserRow>(
        "SELECT " +
          USER_COLUMNS +
          " FROM keys_users WHERE number = ? ORDER BY " +
          // Only a key somebody's time ran out with reads everyone who has it.
          (ended > 0 ? "until IS NOT NULL AND until <= ?, " : "") +
          "given_at, agent_id LIMIT ?",
        number,
        ...(ended > 0 ? [now] : []),
        most,
      )
      .toArray()
      .map((row) => ({ ...fromUserRow(row), count: users, ended }));
  });
}

/** One use of a key, by whom it came from. */
function selectUser(
  sql: SqlStorage,
  ref: Keys.UserRef,
): Keys.UserVal | undefined {
  const row = sql
    .exec<UserRow>(
      "SELECT " +
        USER_COLUMNS +
        " FROM keys_users WHERE number = ? AND agent_id = ? AND from_id = ?",
      ref.number,
      ref.agentId,
      ref.fromId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromUserRow(row);
}

function upsertUser(
  sql: SqlStorage,
  user: Omit<Keys.UserVal, "there">,
): Keys.UserVal {
  return fromUserRow(
    sql
      .exec<UserRow>(
        "INSERT INTO keys_users (number, agent_id, from_id, owner_id, given_by, given_at, " +
          "until, may_pass_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (number, agent_id, from_id) DO UPDATE SET owner_id = excluded.owner_id, " +
          "given_by = excluded.given_by, given_at = excluded.given_at, until = excluded.until, " +
          "may_pass_on = excluded.may_pass_on, there_at = NULL, there = NULL RETURNING " +
          USER_COLUMNS,
        user.number,
        user.agentId,
        user.fromId,
        user.ownerId,
        user.givenBy,
        user.givenAt,
        user.until,
        user.mayPassOn ? 1 : 0,
      )
      .one(),
  );
}

/** What became of a key in the machine of an agent that was given it, however it came by it. */
function setThere(
  sql: SqlStorage,
  ref: Keys.Ref & { readonly agentId: number },
  there: Keys.There,
): void {
  sql
    .exec(
      "UPDATE keys_users SET there_at = ?, there = ? WHERE number = ? AND agent_id = ? RETURNING number",
      there.at,
      there.notSet,
      ref.number,
      ref.agentId,
    )
    .toArray();
}

/** The nearer key each agent uses in place of `number`, by agent, of those whose last start said one. */
const selectNearer = (
  sql: SqlStorage,
  number: number,
): ReadonlyMap<number, string> =>
  new Map(
    sql
      .exec<{ agentId: number; key: string }>(
        "SELECT agent_id AS agentId, key FROM keys_nearer WHERE number = ?",
        number,
      )
      .toArray()
      .map((row) => [row.agentId, row.key]),
  );

/** The nearer key one agent uses in place of `number`; null: none that it said. */
const selectNearerOf = (
  sql: SqlStorage,
  { number, agentId }: Keys.Ref & { readonly agentId: number },
): string | null =>
  sql
    .exec<{ key: string }>(
      "SELECT key FROM keys_nearer WHERE number = ? AND agent_id = ?",
      number,
      agentId,
    )
    .toArray()[0]?.key ?? null;

/** Keep `nearer`, or that there's none, for an agent that was given `number`; nothing for any other. */
function setNearer(
  sql: SqlStorage,
  { number, agentId }: Keys.Ref & { readonly agentId: number },
  nearer: string | null,
): void {
  if (nearer === null)
    sql
      .exec(
        "DELETE FROM keys_nearer WHERE number = ? AND agent_id = ? RETURNING number",
        number,
        agentId,
      )
      .toArray();
  else
    sql
      .exec(
        "INSERT INTO keys_nearer (number, agent_id, key) SELECT ?1, ?2, ?3 " +
          "WHERE EXISTS (SELECT 1 FROM keys_users WHERE number = ?1 AND agent_id = ?2) " +
          "ON CONFLICT DO UPDATE SET key = excluded.key RETURNING number",
        number,
        agentId,
        nearer,
      )
      .toArray();
}

/**
 * However the agent came by it, and what it passed on goes too. `from`: only what that agent passed to it. False when
 * it had none.
 */
function deleteUser(
  sql: SqlStorage,
  ref: Keys.Ref & { readonly agentId: number },
  from?: number,
): boolean {
  const gone = sql
    .exec(
      "DELETE FROM keys_users WHERE number = ? AND agent_id = ?" +
        (from === undefined ? "" : " AND from_id = ?") +
        " RETURNING number",
      ref.number,
      ref.agentId,
      ...(from === undefined ? [] : [from]),
    )
    .toArray();
  if (gone.length > 0) settlePassed(sql, ref.number, ref.agentId);
  return gone.length > 0;
}

function deleteUsers(sql: SqlStorage): void {
  sql.exec("DELETE FROM keys_users RETURNING number").toArray();
}

/** Jobs past their end that one write clears, at most. */
const PRUNE_JOBS = 20;

/** Job `jobId` may use exactly `numbers` until `endsAt`; what it had before is replaced. */
function putJob(
  sql: SqlStorage,
  jobId: number,
  endsAt: number,
  numbers: readonly number[],
  now: number,
): void {
  const ended = sql
    .exec<{ job_id: number }>(
      "DELETE FROM keys_jobs WHERE job_id IN (SELECT job_id FROM keys_jobs WHERE ends_at <= ? LIMIT ?) RETURNING job_id",
      now,
      PRUNE_JOBS,
    )
    .toArray()
    .map((r) => r.job_id);
  for (const id of [...ended, jobId])
    sql
      .exec("DELETE FROM keys_job_keys WHERE job_id = ? RETURNING number", id)
      .toArray();
  sql
    .exec(
      "INSERT INTO keys_jobs (job_id, ends_at) VALUES (?, ?) " +
        "ON CONFLICT (job_id) DO UPDATE SET ends_at = excluded.ends_at RETURNING job_id",
      jobId,
      endsAt,
    )
    .toArray();
  for (const number of numbers)
    sql
      .exec(
        "INSERT INTO keys_job_keys (job_id, number) VALUES (?, ?) RETURNING number",
        jobId,
        number,
      )
      .toArray();
}

/** The keys job `jobId` may use now; none once it has ended or been removed. */
function selectJobKeys(
  sql: SqlStorage,
  jobId: number,
  now: number,
): ReadonlySet<number> {
  return new Set(
    sql
      .exec<{ number: number }>(
        // Given to workflows still: taken away, the job's next use fails.
        "SELECT k.number FROM keys_jobs j JOIN keys_job_keys k ON k.job_id = j.job_id " +
          "JOIN keys_workflows w ON w.number = k.number " +
          "WHERE j.job_id = ? AND j.ends_at > ? AND (w.until IS NULL OR w.until > ?)",
        jobId,
        now,
        now,
      )
      .toArray()
      .map((r) => r.number),
  );
}

/** Job `jobId` uses nothing more. */
function deleteJob(sql: SqlStorage, jobId: number): void {
  sql
    .exec("DELETE FROM keys_job_keys WHERE job_id = ? RETURNING number", jobId)
    .toArray();
  sql
    .exec("DELETE FROM keys_jobs WHERE job_id = ? RETURNING job_id", jobId)
    .toArray();
}

/** No job uses anything: the repository changed hands. */
function deleteJobs(sql: SqlStorage): void {
  sql.exec("DELETE FROM keys_job_keys RETURNING number").toArray();
  sql.exec("DELETE FROM keys_jobs RETURNING job_id").toArray();
}

/** Every saved key, each with its entry: the repository moved to a new payer. */
function deleteSaved(sql: SqlStorage): void {
  sql.exec("DELETE FROM keys_saved RETURNING number").toArray();
}

/** Every key and every use of one, each with its entry: the repository is purged. */
function deleteKeys(sql: SqlStorage): void {
  deleteUsers(sql);
  sql.exec("DELETE FROM keys_repos RETURNING number").toArray();
  deleteAllWorkflows(sql);
  deleteAllMirror(sql);
  deleteSaved(sql);
}

type WorkflowsRow = {
  readonly number: number;
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
};

const WORKFLOWS_COLUMNS =
  "number, given_by AS givenBy, given_at AS givenAt, until";

/** Key `number` given to the repository's workflows, until `until` (null: until taken away). */
function putWorkflows(sql: SqlStorage, row: WorkflowsRow): WorkflowsRow {
  return sql
    .exec<WorkflowsRow>(
      "INSERT INTO keys_workflows (number, given_by, given_at, until) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (number) DO UPDATE SET given_by = excluded.given_by, given_at = excluded.given_at, " +
        "until = excluded.until RETURNING " +
        WORKFLOWS_COLUMNS,
      row.number,
      row.givenBy,
      row.givenAt,
      row.until,
    )
    .one();
}

/** Each key given to workflows (or only `number`'s), by number. */
function selectWorkflows(
  sql: SqlStorage,
  number?: number,
): Map<number, WorkflowsRow> {
  const rows =
    number === undefined
      ? sql.exec<WorkflowsRow>(
          "SELECT " + WORKFLOWS_COLUMNS + " FROM keys_workflows",
        )
      : sql.exec<WorkflowsRow>(
          "SELECT " +
            WORKFLOWS_COLUMNS +
            " FROM keys_workflows WHERE number = ?",
          number,
        );
  return new Map(rows.toArray().map((r) => [r.number, r]));
}

/** Whether it was there to take away. */
function deleteWorkflows(sql: SqlStorage, ref: Keys.Ref): boolean {
  return (
    sql
      .exec(
        "DELETE FROM keys_workflows WHERE number = ? RETURNING number",
        ref.number,
      )
      .toArray().length > 0
  );
}

function deleteAllWorkflows(sql: SqlStorage): void {
  sql.exec("DELETE FROM keys_workflows RETURNING number").toArray();
}

type MirrorRow = {
  readonly number: number;
  readonly givenBy: number;
  readonly givenAt: number;
};

const MIRROR_COLUMNS = "number, given_by AS givenBy, given_at AS givenAt";

/** Key `number` given to the repository's mirror, until it's taken away. */
function putMirror(sql: SqlStorage, row: MirrorRow): MirrorRow {
  return sql
    .exec<MirrorRow>(
      "INSERT INTO keys_mirror (number, given_by, given_at) VALUES (?, ?, ?) " +
        "ON CONFLICT (number) DO UPDATE SET given_by = excluded.given_by, given_at = excluded.given_at " +
        "RETURNING " +
        MIRROR_COLUMNS,
      row.number,
      row.givenBy,
      row.givenAt,
    )
    .one();
}

/** Each key given to the mirror (or only `number`'s), by number. */
function selectMirror(
  sql: SqlStorage,
  number?: number,
): Map<number, MirrorRow> {
  const rows =
    number === undefined
      ? sql.exec<MirrorRow>("SELECT " + MIRROR_COLUMNS + " FROM keys_mirror")
      : sql.exec<MirrorRow>(
          "SELECT " + MIRROR_COLUMNS + " FROM keys_mirror WHERE number = ?",
          number,
        );
  return new Map(rows.toArray().map((r) => [r.number, r]));
}

/** Whether it was there to take away. */
function deleteMirror(sql: SqlStorage, ref: Keys.Ref): boolean {
  return (
    sql
      .exec(
        "DELETE FROM keys_mirror WHERE number = ? RETURNING number",
        ref.number,
      )
      .toArray().length > 0
  );
}

function deleteAllMirror(sql: SqlStorage): void {
  sql.exec("DELETE FROM keys_mirror RETURNING number").toArray();
}

/** When a key was last sent with, by each kind of user; absent: never, or not in the record any more. */
type LastSent = Partial<Record<Keys.UsedBy["kind"], number>>;

/**
 * When each key (or only `number`) was last sent with, by any agent, CI job or mirror: the latest in the last hour
 * that kind sent anything, so it costs that hour's rows, and any refused since, not the record's 90 days.
 */
function selectLastSent(
  sql: SqlStorage,
  number?: number,
): Map<number, LastSent> {
  const sent = new Map<number, LastSent>();
  const rows = sql
    .exec<{
      readonly number: number;
      readonly kind: Keys.UsedBy["kind"];
      readonly at: number | null;
    }>(
      "SELECT k.number, w.kind, (SELECT MAX(u.last_sent_at) FROM keys_used u WHERE u.number = k.number " +
        "AND u.who_kind = w.kind AND u.last_sent_at IS NOT NULL AND u.hour = (SELECT h.hour FROM keys_used h " +
        "WHERE h.number = k.number AND h.who_kind = w.kind AND h.last_sent_at IS NOT NULL ORDER BY h.hour DESC LIMIT 1)) AS at " +
        "FROM keys_saved k CROSS JOIN (SELECT 'agent' AS kind UNION ALL SELECT 'job' UNION ALL SELECT 'mirror') w" +
        (number === undefined ? "" : " WHERE k.number = ?"),
      ...(number === undefined ? [] : [number]),
    )
    .toArray();
  for (const { number: key, kind, at } of rows)
    if (at !== null) sent.set(key, { ...sent.get(key), [kind]: at });
  return sent;
}

/** This object's name (`r7`), which its keys' ids start with; undefined before the first key. */
/** Rows of the record of use older than the cut that one new row clears, at most: more than it adds. */
const PRUNE_USED = 3;

/**
 * Count each use into its hour's row; a new row clears a few from before `keepFrom`. `repoId`: where the agent was
 * working, for an account's key, written once an hour for each agent and key.
 */
function recordUses(
  sql: SqlStorage,
  uses: readonly Keys.UseRecord[],
  now: number,
  keepFrom: number,
  repoId: number | null,
): void {
  const hour = hourOf(now);
  let added = false;
  for (const u of uses) {
    if (repoId !== null && u.by.kind === "agent")
      sql
        .exec(
          "INSERT INTO keys_used_in (number, agent_id, hour, repo_id, first_at) VALUES (?, ?, ?, ?, ?) " +
            "ON CONFLICT DO NOTHING RETURNING number",
          u.number,
          u.by.id,
          hour,
          repoId,
          now,
        )
        .toArray();
    const [row] = sql
      .exec<{ readonly asks: number }>(
        "INSERT INTO keys_used (number, who_kind, who_id, hour, host, call, sent, refused, last_at, last_sent_at, why) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (number, who_kind, who_id, hour, host, call) DO UPDATE SET " +
          "sent = sent + excluded.sent, refused = refused + excluded.refused, last_at = excluded.last_at, " +
          "last_sent_at = coalesce(excluded.last_sent_at, last_sent_at), why = coalesce(excluded.why, why) RETURNING sent + refused AS asks",
        u.number,
        u.by.kind,
        u.by.id,
        hour,
        u.host,
        u.call,
        u.why === null ? 1 : 0,
        u.why === null ? 0 : 1,
        now,
        u.why === null ? now : null,
        u.why,
      )
      .toArray();
    added ||= row?.asks === 1;
  }
  if (!added) return;
  sql
    .exec(
      "DELETE FROM keys_used WHERE rowid IN (SELECT rowid FROM keys_used WHERE hour < ? LIMIT ?) RETURNING number",
      keepFrom,
      PRUNE_USED,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM keys_used_in WHERE (number, agent_id, hour, repo_id) IN " +
        "(SELECT number, agent_id, hour, repo_id FROM keys_used_in WHERE hour < ? LIMIT ?) RETURNING number",
      keepFrom,
      PRUNE_USED,
    )
    .toArray();
}

/** Where agent `id` was working as it used key `number` in that hour, the last it began in first. */
function selectUsedIn(
  sql: SqlStorage,
  number: number,
  id: number,
  hour: number,
): readonly number[] {
  return sql
    .exec<{ readonly repoId: number }>(
      "SELECT repo_id AS repoId FROM keys_used_in WHERE number = ? AND agent_id = ? AND hour = ? ORDER BY first_at DESC",
      number,
      id,
      hour,
    )
    .toArray()
    .map((r) => r.repoId);
}

/** Of an agent's hours with a key, how many the last are looked through for where it was: a bound on what's read. */
const LOOKED_IN = 24;

/**
 * The repositories agent `id` was working in as it lately used key `number`, each once, the latest first: `most` at
 * most, from its last LOOKED_IN hours of using it. `last`: when it last sent with it, said of the latest exactly.
 */
function selectLastIn(
  sql: SqlStorage,
  number: number,
  id: number,
  most: number,
  last: number,
): readonly Keys.UsedIn[] {
  const at = new Map<number, number>();
  for (const { repoId, hour, firstAt } of sql
    .exec<{
      readonly repoId: number;
      readonly hour: number;
      readonly firstAt: number;
    }>(
      "SELECT repo_id AS repoId, hour, first_at AS firstAt FROM keys_used_in WHERE number = ? AND agent_id = ? " +
        "ORDER BY hour DESC, repo_id DESC LIMIT ?",
      number,
      id,
      LOOKED_IN,
    )
    .toArray()
    .sort((a, b) => b.firstAt - a.firstAt))
    if (!at.has(repoId) && at.size < most)
      at.set(repoId, at.size === 0 && hour === hourOf(last) ? last : firstAt);
  return [...at].map(([repoId, when]) => ({ repoId, at: when }));
}

const hourOf = (at: number): number => at - (at % 3_600_000);

/** The last request an agent sent with a key: its last hour's latest, and where the agent was working then. */
function selectLastUse(sql: SqlStorage, number: number): Keys.LastUse | null {
  const row = sql
    .exec<{ readonly id: number; readonly at: number }>(
      "SELECT who_id AS id, last_sent_at AS at FROM keys_used WHERE number = ?1 AND who_kind = 'agent' " +
        "AND last_sent_at IS NOT NULL AND hour = (SELECT hour FROM keys_used WHERE number = ?1 AND who_kind = 'agent' " +
        "AND last_sent_at IS NOT NULL ORDER BY hour DESC LIMIT 1) ORDER BY last_sent_at DESC LIMIT 1",
      number,
    )
    .toArray()[0];
  return row === undefined
    ? null
    : {
        at: row.at,
        agentId: row.id,
        repoId: selectUsedIn(sql, number, row.id, hourOf(row.at))[0] ?? null,
      };
}

type UsedRow = {
  readonly kind: Keys.UsedBy["kind"];
  readonly id: number;
  readonly hour: number;
  readonly host: string;
  readonly call: string;
  readonly sent: number;
  readonly refused: number;
  readonly lastAt: number;
  readonly lastSentAt: number | null;
  readonly why: string | null;
};

/** Where a page of the record ends: the last row's hour and its rowid. */
interface UsedCursor {
  readonly hour: number;
  readonly row: number;
}

/** One key's record, the latest hour first: `limit` rows after `after` (null: from the latest). */
function selectUsed(
  sql: SqlStorage,
  ref: Keys.Ref,
  after: UsedCursor | null,
  limit: number,
): { readonly used: Keys.Used; readonly cursor: UsedCursor }[] {
  const hour = after?.hour ?? Number.MAX_SAFE_INTEGER;
  const row = after?.row ?? Number.MAX_SAFE_INTEGER;
  return sql
    .exec<UsedRow & { readonly row: number }>(
      "SELECT rowid AS row, who_kind AS kind, who_id AS id, hour, host, call, sent, refused, last_at AS lastAt, " +
        "last_sent_at AS lastSentAt, why FROM keys_used WHERE number = ? AND (hour, rowid) < (?, ?) " +
        "ORDER BY hour DESC, rowid DESC LIMIT ?",
      ref.number,
      hour,
      row,
      limit,
    )
    .toArray()
    .map(({ row: r, kind, id, ...rest }) => ({
      used: {
        by: { kind, id },
        ...rest,
        in:
          kind === "agent" ? selectUsedIn(sql, ref.number, id, rest.hour) : [],
      },
      cursor: { hour: rest.hour, row: r },
    }));
}

/**
 * The subquery for when agent `u.agent_id` last sent a request with key `u.number`: the latest in its last hour
 * with one. An agent refused since reads past its refused hours.
 */
const AGENT_LAST_SENT =
  "(SELECT MAX(last_sent_at) FROM keys_used WHERE number = u.number AND who_kind = 'agent' AND who_id = u.agent_id " +
  "AND hour = (SELECT hour FROM keys_used WHERE number = u.number AND who_kind = 'agent' AND who_id = u.agent_id " +
  "AND last_sent_at IS NOT NULL ORDER BY hour DESC LIMIT 1))";

/** When each agent given key `number` last sent a request with it (none refused counts). */
function selectUsersLastSent(
  sql: SqlStorage,
  number: number,
): Map<number, number> {
  return new Map(
    sql
      .exec<{ readonly id: number; readonly at: number | null }>(
        "SELECT u.agent_id AS id, " +
          AGENT_LAST_SENT +
          " AS at FROM keys_users u WHERE u.number = ?",
        number,
      )
      .toArray()
      .flatMap((r) => (r.at === null ? [] : [[r.id, r.at] as const])),
  );
}

/** When agent `agentId` last sent a request with each key it was given, by key number (none refused counts). */
function selectAgentLastSent(
  sql: SqlStorage,
  agentId: number,
): Map<number, number> {
  return new Map(
    sql
      .exec<{ readonly number: number; readonly at: number | null }>(
        "SELECT u.number, " +
          AGENT_LAST_SENT +
          " AS at FROM keys_users u WHERE u.agent_id = ?",
        agentId,
      )
      .toArray()
      .flatMap((r) => (r.at === null ? [] : [[r.number, r.at] as const])),
  );
}

type AskRow = {
  readonly id: number;
  readonly agentId: number;
  readonly ownerId: number;
  readonly name: string;
  readonly place: string;
  readonly why: string;
  readonly askedAt: number;
  readonly told: string;
  readonly workRepoId: number | null;
};

const ASK_COLUMNS =
  "id, agent_id AS agentId, owner_id AS ownerId, name, place, why, asked_at AS askedAt, told, " +
  "work_repo_id AS workRepoId";

/** An ask that's over, and how. */
interface AskEnded {
  readonly ask: Keys.Ask;
  readonly over: Keys.AskOver;
  /** Null for one asked before lines were kept. */
  readonly line: Keys.AskLine | null;
}

type AskOverRow = AskRow & {
  readonly line: string | null;
  readonly overAt: number;
  readonly byId: number | null;
  readonly given: number;
  readonly because: string | null;
};

const ASK_OVER_COLUMNS =
  ASK_COLUMNS + ", line, over_at AS overAt, by_id AS byId, given, because";

const fromAskOverRow = ({
  line,
  overAt,
  byId,
  given,
  because,
  ...row
}: AskOverRow): AskEnded => ({
  ask: fromAskRow(row),
  over: { at: overAt, by: byId, given: given === 1, because },
  // Written here alone (setTold).
  line: line === null ? null : (JSON.parse(line) as Keys.AskLine),
});

/** `told` as kept: [{id, login}], written here alone. */
function toldOf(text: string): readonly Keys.Told[] {
  const v: unknown = JSON.parse(text);
  if (!Array.isArray(v)) throw new Error("ask row: told isn't a list");
  return v.map((t: unknown): Keys.Told => {
    const id: unknown = Reflect.get(Object(t), "id");
    const login: unknown = Reflect.get(Object(t), "login");
    const chain: unknown = Reflect.get(Object(t), "chain");
    if (
      typeof id !== "number" ||
      typeof login !== "string" ||
      typeof chain !== "boolean"
    )
      throw new Error("ask row: told of no known form");
    return { id, login, chain };
  });
}

function fromAskRow(row: AskRow): Keys.Ask {
  const place = KeyPlace.readPlace(JSON.parse(row.place));
  if (typeof place === "string") throw new Error("ask row: " + place);
  return { ...row, place, told: toldOf(row.told) };
}

/** An agent's ask, replacing its last for that name. */
function putAsk(sql: SqlStorage, ask: Omit<Keys.Ask, "id" | "told">): Keys.Ask {
  return fromAskRow(
    sql
      .exec<AskRow>(
        "INSERT INTO keys_asks (agent_id, owner_id, name, place, why, asked_at, work_repo_id) VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (agent_id, name) DO UPDATE SET owner_id = excluded.owner_id, place = excluded.place, " +
          "why = excluded.why, asked_at = excluded.asked_at, work_repo_id = excluded.work_repo_id RETURNING " +
          ASK_COLUMNS,
        ask.agentId,
        ask.ownerId,
        ask.name,
        JSON.stringify(ask.place),
        ask.why,
        ask.askedAt,
        ask.workRepoId,
      )
      .one(),
  );
}

function selectAsk(sql: SqlStorage, id: number): Keys.Ask | undefined {
  const row = sql
    .exec<AskRow>("SELECT " + ASK_COLUMNS + " FROM keys_asks WHERE id = ?", id)
    .toArray()[0];
  return row === undefined ? undefined : fromAskRow(row);
}

/** Every open ask, oldest first (at most MAX_ASKS). */
function selectAsks(sql: SqlStorage): Keys.Ask[] {
  return sql
    .exec<AskRow>("SELECT " + ASK_COLUMNS + " FROM keys_asks ORDER BY id")
    .toArray()
    .map(fromAskRow);
}

/** `agentId`'s open ask for `name`, which a new one would replace rather than add to, and a key it's given answers. */
function selectAskBy(
  sql: SqlStorage,
  agentId: number,
  name: string,
): Keys.Ask | undefined {
  const row = sql
    .exec<AskRow>(
      "SELECT " +
        ASK_COLUMNS +
        " FROM keys_asks WHERE agent_id = ? AND name = ?",
      agentId,
      name,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromAskRow(row);
}

/** Where an open ask's line stands (setTold). */
function selectAskLine(sql: SqlStorage, id: number): Keys.AskLine | null {
  const line = sql
    .exec<{ readonly line: string | null }>(
      "SELECT line FROM keys_asks WHERE id = ?",
      id,
    )
    .toArray()[0]?.line;
  return line == null ? null : (JSON.parse(line) as Keys.AskLine);
}

function countAsksBy(sql: SqlStorage, agentId: number): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM keys_asks WHERE agent_id = ?",
      agentId,
    )
    .one().n;
}

function countAsks(sql: SqlStorage): number {
  return sql
    .exec<{ readonly n: number }>("SELECT count(*) AS n FROM keys_asks")
    .one().n;
}

/** What an ask keeps once it's over. */
const KEPT_COLUMNS =
  "id, agent_id, owner_id, name, place, why, asked_at, told, work_repo_id, line";

/** The ask is over, and waits to be told (selectUntold). False when there was none. */
function endAsk(sql: SqlStorage, id: number, over: Keys.AskOver): boolean {
  const moved = sql
    .exec(
      "INSERT INTO keys_asks_over (" +
        KEPT_COLUMNS +
        ", over_at, by_id, given, because) SELECT " +
        KEPT_COLUMNS +
        ", ?, ?, ?, ? FROM keys_asks WHERE id = ? RETURNING id",
      over.at,
      over.by,
      over.given ? 1 : 0,
      over.because,
      id,
    )
    .toArray();
  if (moved.length === 0) return false;
  sql.exec("DELETE FROM keys_asks WHERE id = ? RETURNING id", id).toArray();
  sql
    .exec(
      "DELETE FROM keys_asks_over WHERE untold = 0 AND id <= " +
        "(SELECT id FROM keys_asks_over ORDER BY id DESC LIMIT 1 OFFSET ?) RETURNING id",
      MAX_ASKS_OVER,
    )
    .toArray();
  return true;
}

function selectAskOver(sql: SqlStorage, id: number): AskEnded | undefined {
  const row = sql
    .exec<AskOverRow>(
      "SELECT " +
        ASK_OVER_COLUMNS +
        " FROM keys_asks_over WHERE id = ? AND by_id IS NOT NULL",
      id,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromAskOverRow(row);
}

/** An ask that's over and still to be told, and what of the telling is done. */
interface AskUntold extends AskEnded {
  /** How many tries have failed. */
  readonly tries: number;
  /** The agent that was refused has heard; somebody else hasn't. */
  readonly agentTold: boolean;
}

/** The ask over that's to be told next, of those due: the alarm may have gone off for something else. */
function selectUntold(sql: SqlStorage, now: number): AskUntold | undefined {
  const row = sql
    .exec<AskOverRow & { readonly tries: number; readonly agentTold: number }>(
      "SELECT " +
        ASK_OVER_COLUMNS +
        ", tell_tries AS tries, agent_told AS agentTold" +
        " FROM keys_asks_over WHERE untold = 1 AND tell_at <= ? ORDER BY tell_at, id LIMIT 1",
      now,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const { tries, agentTold, ...ended } = row;
  return { ...fromAskOverRow(ended), tries, agentTold: agentTold === 1 };
}

/** When the next ask over is due to be told; undefined when everybody has heard. */
const nextUntold = (sql: SqlStorage): number | undefined =>
  sql
    .exec<{ at: number }>(
      "SELECT tell_at AS at FROM keys_asks_over WHERE untold = 1 ORDER BY tell_at LIMIT 1",
    )
    .toArray()[0]?.at;

/** Whether how some ask ended was tried and not told to everybody. */
const tellFailing = (sql: SqlStorage): boolean =>
  sql
    .exec(
      "SELECT 1 FROM keys_asks_over WHERE untold = 1 AND tell_tries > 0 LIMIT 1",
    )
    .toArray().length > 0;

/** Told in part, or not at all: tried again at `at`, without telling the agent twice. */
function askTellLater(
  sql: SqlStorage,
  id: number,
  at: number,
  agentTold: boolean,
): void {
  sql
    .exec(
      "UPDATE keys_asks_over SET tell_at = ?, tell_tries = tell_tries + 1, agent_told = ? WHERE id = ? RETURNING id",
      at,
      agentTold ? 1 : 0,
      id,
    )
    .toArray();
}

const anyUntold = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM keys_asks_over WHERE untold = 1 LIMIT 1").toArray()
    .length > 0;

/** One nobody answered is of no use once it's told. */
function askTold(sql: SqlStorage, id: number): void {
  sql
    .exec(
      "DELETE FROM keys_asks_over WHERE id = ? AND by_id IS NULL RETURNING id",
      id,
    )
    .toArray();
  sql
    .exec("UPDATE keys_asks_over SET untold = 0 WHERE id = ? RETURNING id", id)
    .toArray();
}

/** Who an ask's line went to, and where it stands there. */
function setTold(
  sql: SqlStorage,
  id: number,
  told: readonly Keys.Told[],
  line: Keys.AskLine,
): void {
  sql.exec(
    "UPDATE keys_asks SET told = ?, line = ? WHERE id = ?",
    JSON.stringify(told),
    JSON.stringify(line),
    id,
  );
}

/**
 * No ask stands, nor what became of one, for whoever has the keys next: the repository changed hands, or the keys went.
 * What somebody still waits to hear stays until it's told, and `because` is what the agents hear of theirs.
 */
function closeAsks(sql: SqlStorage, at: number, because: string): void {
  sql
    .exec("DELETE FROM keys_asks_over WHERE untold = 0 RETURNING id")
    .toArray();
  sql
    .exec(
      "UPDATE keys_asks_over SET by_id = NULL WHERE by_id IS NOT NULL RETURNING id",
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO keys_asks_over (" +
        KEPT_COLUMNS +
        ", over_at, given, because) SELECT " +
        KEPT_COLUMNS +
        ", ?, 0, ? FROM keys_asks WHERE true RETURNING id",
      at,
      because,
    )
    .toArray();
  sql.exec("DELETE FROM keys_asks RETURNING id").toArray();
}

export type {
  AskEnded,
  AskUntold,
  HomeWord,
  LastSent,
  MirrorRow,
  UsedCursor,
  WorkflowsRow,
};
export {
  selectNames,
  ackHomesOut,
  deleteRepo,
  homesHeard,
  hourOf,
  isAt,
  putRepo,
  sayAsked,
  selectHomesOut,
  selectGivenRepos,
  selectKeysAt,
  selectLastIn,
  selectLastUse,
  selectRepos,
  selectStandingUse,
  selectUsedIn,
  cameThrough,
  settlePassed,
  countAsks,
  countAsksBy,
  anyUntold,
  askTellLater,
  askTold,
  nextUntold,
  tellFailing,
  endAsk,
  selectAskLine,
  selectAskOver,
  selectUntold,
  setThere,
  selectNearer,
  selectNearerOf,
  setNearer,
  deleteSaved,
  setTold,
  closeAsks,
  selectAskBy,
  putAsk,
  selectAsk,
  selectAsks,
  countKeys,
  recordUses,
  selectAgentLastSent,
  selectLastSent,
  selectUsed,
  deleteAllWorkflows,
  deleteKeys,
  deleteJob,
  deleteJobs,
  putJob,
  selectJobKeys,
  deleteKey,
  selectGivenBy,
  deleteUser,
  deleteUses,
  deleteUsers,
  hasName,
  insertKey,
  markCount,
  selectCountOut,
  countUnsaid,
  ackCountOut,
  migrations,
  putOwner,
  selectFirstUsers,
  selectKey,
  selectKeys,
  selectOwner,
  selectUser,
  selectNamed,
  selectUsers,
  selectUsesOf,
  takeNumber,
  updateKey,
  upsertUser,
  putWorkflows,
  selectWorkflows,
  deleteWorkflows,
  selectUsersLastSent,
  putMirror,
  selectMirror,
  deleteMirror,
  deleteAllMirror,
};
