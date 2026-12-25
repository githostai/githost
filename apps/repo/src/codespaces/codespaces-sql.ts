// The codespaces aspect's DO SQL (migrations/codespaces). Only codespaces-ops writes it, but for deleteAll,
// which keys' settling calls when the repository moves to a new payer.
// A value here is always a box sealed to the engine's keys ring; nothing here opens it.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import * as KeyPlace from "@githost/lib/key-place";
import type { Migration } from "@githost/lib/migrate";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import migration0003 from "../../migrations/codespaces/0003-tables.sql";
import migration0004 from "../../migrations/codespaces/0004-givers.sql";
import migration0005 from "../../migrations/codespaces/0005-audit.sql";
import migration0007 from "../../migrations/codespaces/0007-value-saved.sql";
import * as Codespaces from "./codespaces.ts";

/**
 * Append only. `scope`: this object's own, by its name, for the audit's start: its triggers' entries say whose the
 * secrets are, and what stands already is in the log before its first change. A repository's owner is known
 * here once it has saved a key or moved; otherwise only from Repo's next word, so its secrets' entries wait for
 * that (keys-ops.ts meet).
 */
const migrations = (scope: () => Codespaces.Scope): readonly Migration[] => [
  { aspect: "codespaces", version: 3, name: "tables", sql: migration0003 },
  { aspect: "codespaces", version: 4, name: "givers", sql: migration0004 },
  { aspect: "codespaces", version: 5, name: "audit", sql: migration0005 },
  {
    aspect: "codespaces",
    version: 6,
    name: "audit-start",
    run: (storage) => {
      const at = scope();
      storage.sql.exec(
        "INSERT INTO codespaces_level (one, kind, id, used_for) VALUES (1, ?, ?, ?)",
        at.kind,
        at.kind === "repository" ? at.repoId : at.accountId,
        at.kind === "account" && at.actions === true ? "actions" : "codespaces",
      );
      const home =
        at.kind === "account" ? at.accountId : selectOwnerHeard(storage.sql);
      if (home !== undefined) startAudit(storage, home, Date.now());
    },
  },
  { aspect: "codespaces", version: 7, name: "value-saved", sql: migration0007 },
];

/** Who answers for the repository, where its keys' tables have heard: a repository's object builds those first. */
const selectOwnerHeard = (sql: SqlStorage): number | undefined =>
  sql
    .exec<{ tenantId: number }>("SELECT tenant_id AS tenantId FROM keys_home")
    .toArray()[0]?.tenantId;

/**
 * An entry for each secret here and each selection, by nobody, `already-there`: what stood when recording began,
 * with copies for the Tenant `home`.
 */
function startAudit(
  storage: DurableObjectStorage,
  home: number,
  now: number,
): void {
  const { sql } = storage;
  AuditSql.act(
    storage,
    {
      actor: Audit.NOBODY,
      now,
      from: { act: null, why: "already-there" },
      homes: [home],
    },
    () => {
      sql.exec(
        `INSERT INTO audit_entry SELECT 'secret', NULL, NULL, l.kind, l.id, NULL,
           json_object('name', s.name, 'for', l.used_for, 'version', s.version, 'visibility', s.visibility,
             'agents', s.agents, 'where', json(s.place))
         FROM codespaces_secrets s, codespaces_level l ORDER BY s.created_at`,
      );
      sql.exec(
        `INSERT INTO audit_entry SELECT 'secret-use', 'repository', c.repo_id, l.kind, l.id, NULL,
           json_object('name', c.name, 'for', l.used_for) FROM codespaces_selected c, codespaces_level l`,
      );
      sql.exec(
        `INSERT INTO audit_entry SELECT 'secret-use', 'account', a.agent_id, l.kind, l.id, NULL,
           json_object('name', a.name, 'for', l.used_for)
         FROM (SELECT DISTINCT name, agent_id FROM codespaces_agent_givings) a, codespaces_level l`,
      );
    },
  );
}

type Row = {
  readonly name: string;
  readonly box: string;
  readonly version: number;
  readonly place: string | null;
  readonly visibility: Codespaces.Visibility;
  readonly created_at: number;
  readonly updated_at: number;
  readonly updated_by: number;
  readonly value_at: number | null;
  readonly value_by: number | null;
  /** The version those are of: another one's say nothing of this value. */
  readonly value_version: number | null;
  readonly agents: Codespaces.Agents;
  /** Set with every value (putSecret), so never null. */
  readonly shape: string;
  readonly sealed_as: string | null;
};

/**
 * Of the agents a secret is selected for, the first two (codespaces_agent_givings' key orders them by agent), so a
 * list says none, one or more without reading every one.
 */
const SELECTED_AGENTS = `(SELECT COUNT(*) FROM (SELECT DISTINCT a.agent_id FROM codespaces_agent_givings a WHERE a.name = s.name LIMIT ${String(2)})) AS selected_agents`;

/** Whether any repository is selected for it: with none, a "selected" secret goes nowhere. */
const HAS_REPOS =
  "EXISTS (SELECT 1 FROM codespaces_selected c WHERE c.name = s.name) AS has_repos";

/** A stored place was checked when it was written, so one that doesn't read is a damaged row. */
function placeOf(text: string | null): KeyPlace.Place | null {
  if (text === null) return null;
  const place = KeyPlace.readPlace(JSON.parse(text));
  if (typeof place === "string") throw new Error("codespaces secret: " + place);
  return place;
}

const secretOf = (r: Row): Codespaces.SecretVal => ({
  name: r.name,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  updatedBy: r.updated_by,
  ...(r.value_version === r.version
    ? { valueAt: r.value_at ?? undefined, valueBy: r.value_by ?? undefined }
    : {}),
  version: r.version,
  visibility: r.visibility,
  place: placeOf(r.place),
  agents: r.agents,
});

/** A stored shape was made by keyShapeOf as the value was set; one that doesn't read says nothing of the key. */
function shapeOf(text: string): Codespaces.StandInShape {
  const v: unknown = JSON.parse(text);
  const r =
    typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  return typeof r["prefix"] === "string" &&
    typeof r["length"] === "number" &&
    (r["alphabet"] === "base64url" ||
      r["alphabet"] === "base62" ||
      r["alphabet"] === "hex")
    ? { prefix: r["prefix"], length: r["length"], alphabet: r["alphabet"] }
    : Codespaces.UNKNOWN_SHAPE;
}

function selectSecret(
  sql: SqlStorage,
  name: string,
): Codespaces.SecretVal | undefined {
  const [row] = sql
    .exec<Row>("SELECT * FROM codespaces_secrets WHERE name = ?", name)
    .toArray();
  return row === undefined ? undefined : secretOf(row);
}

function selectSecrets(
  sql: SqlStorage,
  limit: number,
  offset: number,
): Codespaces.SecretListed[] {
  return sql
    .exec<
      Row & { readonly selected_agents: 0 | 1 | 2; readonly has_repos: 0 | 1 }
    >(
      `SELECT s.*, ${SELECTED_AGENTS}, ${HAS_REPOS} FROM codespaces_secrets s ORDER BY s.name LIMIT ? OFFSET ?`,
      limit,
      offset,
    )
    .toArray()
    .map((r) => ({
      ...secretOf(r),
      selectedAgents: r.selected_agents === 2 ? "several" : r.selected_agents,
      forNoRepo: r.visibility === "selected" && r.has_repos === 0,
    }));
}

const countSecrets = (sql: SqlStorage): number =>
  sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM codespaces_secrets").one()
    .n;

interface NewValue {
  readonly box: string;
  readonly shape: Codespaces.StandInShape;
}

interface Write {
  readonly name: string;
  /** A new value: its box, and what a stand-in for it looks like. Undefined: the one kept, with its shape. */
  readonly value: NewValue | undefined;
  readonly place: KeyPlace.Place | null;
  readonly visibility: Codespaces.Visibility;
  readonly agents: Codespaces.Agents;
  readonly now: number;
  readonly by: number;
}

/** Insert or update; the caller checked the box is given for a new one. */
function putSecret(sql: SqlStorage, w: Write): void {
  const place = w.place === null ? null : JSON.stringify(w.place);
  if (w.value === undefined)
    sql.exec(
      "UPDATE codespaces_secrets SET place = ?, visibility = ?, agents = ?, updated_at = ?, updated_by = ? WHERE name = ?",
      place,
      w.visibility,
      w.agents,
      w.now,
      w.by,
      w.name,
    );
  else
    sql.exec(
      `INSERT INTO codespaces_secrets (name, box, version, place, visibility, agents, shape, created_at, updated_at, updated_by,
         value_at, value_by, value_version)
       VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, ?7, ?7, ?8, ?7, ?8, 1)
       ON CONFLICT (name) DO UPDATE SET box = excluded.box, version = version + 1, place = excluded.place,
         visibility = excluded.visibility, agents = excluded.agents, shape = excluded.shape,
         sealed_as = NULL, updated_at = excluded.updated_at, updated_by = excluded.updated_by,
         value_at = excluded.value_at, value_by = excluded.value_by, value_version = version + 1`,
      w.name,
      w.value.box,
      place,
      w.visibility,
      w.agents,
      JSON.stringify(w.value.shape),
      w.now,
      w.by,
    );
}

/** Every secret's name, and when its value was last saved and by whom, where that's known: at most MAX_SECRETS. */
const selectNames = (
  sql: SqlStorage,
): { name: string; at: number | null; byId: number | null }[] =>
  sql
    .exec<{ name: string; at: number | null; byId: number | null }>(
      "SELECT name, iif(value_version = version, value_at, NULL) AS at, " +
        "iif(value_version = version, value_by, NULL) AS byId FROM codespaces_secrets ORDER BY name",
    )
    .toArray();

/**
 * A holder's write-back (a refreshed login): the box replaced, its version kept, and only while it is still
 * `version`. Whether it was. Nobody saved a value, so value_at stands.
 */
function writeBack(
  sql: SqlStorage,
  name: string,
  version: number,
  box: string,
  now: number,
): boolean {
  return (
    sql.exec(
      "UPDATE codespaces_secrets SET box = ?, updated_at = ? WHERE name = ? AND version = ?",
      box,
      now,
      name,
      version,
    ).rowsWritten > 0
  );
}

/** Whether there was one; its selections go with it, after it, so its own entry stands for theirs. */
function deleteSecret(sql: SqlStorage, name: string): boolean {
  const gone =
    sql
      .exec(
        "DELETE FROM codespaces_secrets WHERE name = ? RETURNING name",
        name,
      )
      .toArray().length > 0;
  sql.exec("DELETE FROM codespaces_selected WHERE name = ?", name);
  sql.exec("DELETE FROM codespaces_agent_givings WHERE name = ?", name);
  return gone;
}

/**
 * Every secret here and its selections: the repository moved to a new payer, whose people set their own, or
 * it's purged.
 */
function deleteAll(sql: SqlStorage): void {
  sql.exec("DELETE FROM codespaces_secrets");
  sql.exec("DELETE FROM codespaces_selected");
  sql.exec("DELETE FROM codespaces_agent_givings");
}

function selectSelected(
  sql: SqlStorage,
  name: string,
  limit: number,
  offset: number,
): number[] {
  return sql
    .exec<{ repo_id: number }>(
      "SELECT repo_id FROM codespaces_selected WHERE name = ? ORDER BY repo_id LIMIT ? OFFSET ?",
      name,
      limit,
      offset,
    )
    .toArray()
    .map((r) => r.repo_id);
}

const countSelected = (sql: SqlStorage, name: string): number =>
  sql
    .exec<{
      n: number;
    }>("SELECT COUNT(*) AS n FROM codespaces_selected WHERE name = ?", name)
    .one().n;

/** Exactly these: only what differs is written, so each repository added or removed has its own entry. */
function setSelected(
  sql: SqlStorage,
  name: string,
  repoIds: readonly number[],
): void {
  const ids = JSON.stringify(repoIds);
  sql.exec(
    "DELETE FROM codespaces_selected WHERE name = ? AND repo_id NOT IN (SELECT value FROM json_each(?))",
    name,
    ids,
  );
  sql.exec(
    "INSERT INTO codespaces_selected (name, repo_id) SELECT ?, value FROM json_each(?) WHERE true ON CONFLICT DO NOTHING",
    name,
    ids,
  );
}

function addSelected(sql: SqlStorage, name: string, repoId: number): void {
  sql.exec(
    "INSERT INTO codespaces_selected (name, repo_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
    name,
    repoId,
  );
}

function removeSelected(sql: SqlStorage, name: string, repoId: number): void {
  sql.exec(
    "DELETE FROM codespaces_selected WHERE name = ? AND repo_id = ?",
    name,
    repoId,
  );
}

/** A place for each of a start's other repositories, a few at most: read as json_each, each would be a row for each secret. */
const marks = (ids: readonly number[]): string => ids.map(() => "?").join(", ");

/**
 * Whether secret `s` applies in a repository: every one at "all", the "private" ones when it's private, and the
 * "selected" ones selected for it. The one rule for what a start gets and for what a repository is told reaches it.
 * Binds whether it's private, its id, each of `alsoIn`, and whether there's no repository.
 */
const appliesIn = (alsoIn: readonly number[]): string =>
  `(s.visibility = 'all'
          OR (s.visibility = 'private' AND ?)
          OR (s.visibility = 'selected' AND EXISTS (
                SELECT 1 FROM codespaces_selected c WHERE c.name = s.name
                  AND (c.repo_id = ? OR (c.repo_id IN (${marks(alsoIn)}) AND (? OR s.agents = 'selected'))))))`;

/** The names and dates of those that apply in `repoId`, by name: at most MAX_SECRETS, all a level keeps. */
function selectReaching(
  sql: SqlStorage,
  repoId: number,
  isPrivate: boolean,
  max: number,
): Codespaces.ReachingVal[] {
  return sql
    .exec<{ name: string; created_at: number; updated_at: number }>(
      `SELECT s.name, s.created_at, s.updated_at FROM codespaces_secrets s
       WHERE s.name <> ? AND ${appliesIn([])}
       ORDER BY s.name LIMIT ?`,
      Codespaces.LOGIN_NAME,
      isPrivate ? 1 : 0,
      repoId,
      0,
      max,
    )
    .toArray()
    .map((r) => ({
      name: r.name,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
}

/**
 * The secrets that apply to a start in `repoId`, with their boxes: every one at "all", the "private" ones
 * when it's private, and the "selected" ones selected for it. With no repository, only "all". At most
 * MAX_SECRETS, which is all a level keeps. Never the login (Codespaces.LOGIN_NAME): it's handed only to its
 * lease's holder, through the container door, and never goes in a start's answer or an environment.
 */
function selectForStart(
  sql: SqlStorage,
  repoId: number | null,
  alsoIn: readonly number[],
  isPrivate: boolean,
  agentId: number | null,
  person: boolean,
  max: number,
): Codespaces.StartSecret[] {
  return sql
    .exec<Row>(
      `SELECT * FROM codespaces_secrets s
       WHERE s.name <> ?
         AND ${appliesIn(alsoIn)}
         AND (? OR s.agents = 'all' OR EXISTS (
                SELECT 1 FROM codespaces_agent_givings a WHERE a.name = s.name AND a.agent_id = ?))
       ORDER BY s.name LIMIT ?`,
      Codespaces.LOGIN_NAME,
      isPrivate ? 1 : 0,
      repoId ?? 0,
      ...alsoIn,
      repoId === null ? 1 : 0,
      person ? 1 : 0,
      agentId ?? 0,
      max,
    )
    .toArray()
    .map((r) => {
      const place = placeOf(r.place);
      // With a place, no box leaves: the value goes only through the key door, asked per use.
      return {
        name: r.name,
        ...(place === null
          ? { box: r.box, place, shape: null }
          : { box: null, place, shape: shapeOf(r.shape) }),
        updatedAt: r.updated_at,
        ...(r.sealed_as === null ? {} : { sealedAs: r.sealed_as }),
      };
    });
}

/**
 * One secret as it applies, now, to a start in `repoId` for `agentId`: its box and place, by the same rule as
 * selectForStart. Undefined when it no longer applies (deleted, deselected, its repository or agent no longer
 * selected). The key door's per-use ask of a held-back secret (codespaces-ops useFor): a primary-key read and
 * at most two indexed probes.
 */
function selectApplying(
  sql: SqlStorage,
  name: string,
  repoId: number | null,
  alsoIn: readonly number[],
  isPrivate: boolean,
  agentId: number | null,
  person: boolean,
):
  | {
      readonly box: string;
      readonly place: KeyPlace.Place | null;
      readonly sealedAs: string | null;
    }
  | undefined {
  const [row] = sql
    .exec<{ box: string; place: string | null; sealed_as: string | null }>(
      `SELECT box, place, sealed_as FROM codespaces_secrets s
       WHERE s.name = ? AND s.name <> ?
         AND ${appliesIn(alsoIn)}
         AND (? OR s.agents = 'all' OR EXISTS (
                SELECT 1 FROM codespaces_agent_givings a WHERE a.name = s.name AND a.agent_id = ?))`,
      name,
      Codespaces.LOGIN_NAME,
      isPrivate ? 1 : 0,
      repoId ?? 0,
      ...alsoIn,
      repoId === null ? 1 : 0,
      person ? 1 : 0,
      agentId ?? 0,
    )
    .toArray();
  return row === undefined
    ? undefined
    : {
        box: row.box,
        place: placeOf(row.place),
        sealedAs: row.sealed_as,
      };
}

/**
 * The secrets for `agentId` that are chosen for repositories, `repoId` not among them, each with the first of those
 * repositories by id: one more than MAX_CHOSEN, so the caller can tell there are others.
 */
function selectChosen(
  sql: SqlStorage,
  q: Codespaces.ChosenQuery,
): {
  readonly name: string;
  readonly byName: boolean;
  readonly repoIds: number[];
}[] {
  return sql
    .exec<{ name: string; by_name: number; repo_ids: string }>(
      `SELECT s.name, s.agents = 'selected' AS by_name,
              (SELECT json_group_array(repo_id) FROM (SELECT c.repo_id FROM codespaces_selected c
                WHERE c.name = s.name ORDER BY c.repo_id LIMIT ?)) AS repo_ids
       FROM codespaces_secrets s
       WHERE s.name <> ? AND (? IS NULL OR s.name = ?) AND s.visibility = 'selected'
         AND (s.agents = 'all' OR EXISTS (
                SELECT 1 FROM codespaces_agent_givings a WHERE a.name = s.name AND a.agent_id = ?))
         AND NOT EXISTS (
                SELECT 1 FROM codespaces_selected c WHERE c.name = s.name AND c.repo_id = ?)
         AND (? IS NULL OR s.agents = 'selected')
       ORDER BY s.name LIMIT ?`,
      Codespaces.MAX_CHOSEN + 1,
      Codespaces.LOGIN_NAME,
      q.name,
      q.name,
      q.agentId,
      q.repoId ?? 0,
      q.repoId,
      Codespaces.MAX_SECRETS,
    )
    .toArray()
    .map((r) => ({
      name: r.name,
      byName: r.by_name === 1,
      repoIds: JSON.parse(r.repo_ids) as number[],
    }));
}

/**
 * The secrets at this level that `agentId` uses, whatever their repositories (access.md §5's sentence, and
 * "never more than it has" at an agent's making): every 'all' one, and those selecting it. At most
 * MAX_SECRETS rows read, plus the agent's range of the selection index.
 */
function selectForAgent(
  sql: SqlStorage,
  agentId: number,
): Codespaces.AgentSecret[] {
  return sql
    .exec<{ name: string; place: string | null }>(
      `SELECT name, place FROM codespaces_secrets s
       WHERE s.name <> ? AND (s.agents = 'all' OR EXISTS (
         SELECT 1 FROM codespaces_agent_givings a WHERE a.name = s.name AND a.agent_id = ?))
       ORDER BY s.name LIMIT ?`,
      Codespaces.LOGIN_NAME,
      agentId,
      Codespaces.MAX_SECRETS,
    )
    .toArray()
    .map((r) => ({ name: r.name, place: placeOf(r.place) }));
}

function selectSelectedAgents(
  sql: SqlStorage,
  name: string,
  limit: number,
  offset: number,
): number[] {
  return sql
    .exec<{ agent_id: number }>(
      "SELECT DISTINCT agent_id FROM codespaces_agent_givings WHERE name = ? ORDER BY agent_id LIMIT ? OFFSET ?",
      name,
      limit,
      offset,
    )
    .toArray()
    .map((r) => r.agent_id);
}

const countSelectedAgents = (sql: SqlStorage, name: string): number =>
  sql
    .exec<{
      n: number;
    }>(
      "SELECT COUNT(DISTINCT agent_id) AS n FROM codespaces_agent_givings WHERE name = ?",
      name,
    )
    .one().n;

/** Whether an agent gave the secret to one it made. */
const passedOn = (sql: SqlStorage, name: string): boolean =>
  sql
    .exec(
      "SELECT 1 FROM codespaces_agent_givings WHERE name = ? AND giver_id <> 0 LIMIT 1",
      name,
    )
    .toArray().length > 0;

/** Whether the secret was given to this agent, by anyone. */
const isGiven = (sql: SqlStorage, name: string, agentId: number): boolean =>
  sql
    .exec(
      "SELECT 1 FROM codespaces_agent_givings WHERE name = ? AND agent_id = ? LIMIT 1",
      name,
      agentId,
    )
    .toArray().length > 0;

/** Every secret this agent was given, taken back: one still being made, that gave none itself. */
function takeAll(sql: SqlStorage, agentId: number): void {
  sql.exec(
    "DELETE FROM codespaces_agent_givings WHERE agent_id = ? AND name IN (SELECT name FROM codespaces_secrets)",
    agentId,
  );
}

/**
 * Exactly these agents. One listed keeps it by whoever gave it, while that one is listed too; one left with
 * nobody who gave it is listed by the person, so it's given by them. That's written before the rest go, so it's
 * never seen to lose it.
 */
function setSelectedAgents(
  sql: SqlStorage,
  name: string,
  agentIds: readonly number[],
): void {
  const listed = JSON.stringify([...new Set(agentIds)]);
  sql.exec(
    "INSERT INTO codespaces_agent_givings (name, agent_id, giver_id) " +
      "SELECT ?, j.value, 0 FROM json_each(?) j WHERE NOT EXISTS (" +
      "SELECT 1 FROM codespaces_agent_givings a WHERE a.name = ? AND a.agent_id = j.value AND " +
      "(a.giver_id = 0 OR a.giver_id IN (SELECT value FROM json_each(?))))",
    name,
    listed,
    name,
    listed,
  );
  sql.exec(
    "DELETE FROM codespaces_agent_givings WHERE name = ? AND (" +
      "agent_id NOT IN (SELECT value FROM json_each(?)) OR " +
      "(giver_id <> 0 AND giver_id NOT IN (SELECT value FROM json_each(?))))",
    name,
    listed,
    listed,
  );
}

/** The secret is for the agents selected, whatever it was for. */
function useSelectedAgents(sql: SqlStorage, name: string): void {
  sql.exec(
    "UPDATE codespaces_secrets SET agents = 'selected' WHERE name = ?",
    name,
  );
}

/** Give the secret to an agent: by the agent that made it (`giverId`), or by the person (0). */
function addSelectedAgent(
  sql: SqlStorage,
  name: string,
  agentId: number,
  giverId: number,
): void {
  sql.exec(
    "INSERT INTO codespaces_agent_givings (name, agent_id, giver_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    name,
    agentId,
    giverId,
  );
}

/** Whether `agentId` uses the secret: it's for all of the person's agents, or given to this one. */
function usesSecret(sql: SqlStorage, name: string, agentId: number): boolean {
  return selectBoxFor(sql, name, agentId, null)?.chosen === true;
}

/**
 * Take the secret from an agent, and from each it gave it to, at every depth, but for one somebody else gave
 * it too. A level a turn, at most the depth of a chain, since an agent gives only to those it makes. Returns
 * how many givings went.
 */
function takeFrom(sql: SqlStorage, name: string, agentId: number): number {
  let gone = sql
    .exec<{ agent_id: number }>(
      "DELETE FROM codespaces_agent_givings WHERE name = ? AND agent_id = ? RETURNING agent_id",
      name,
      agentId,
    )
    .toArray().length;
  let without: readonly number[] = [agentId];
  while (without.length > 0) {
    const lost = sql
      .exec<{ agent_id: number }>(
        "DELETE FROM codespaces_agent_givings WHERE name = ? AND giver_id <> 0 AND " +
          "giver_id IN (SELECT value FROM json_each(?)) RETURNING agent_id",
        name,
        JSON.stringify(without),
      )
      .toArray()
      .map((r) => r.agent_id);
    gone += lost.length;
    without = sql
      .exec<{ id: number }>(
        "SELECT DISTINCT j.value AS id FROM json_each(?) j WHERE NOT EXISTS (" +
          "SELECT 1 FROM codespaces_agent_givings a WHERE a.name = ? AND a.agent_id = j.value)",
        JSON.stringify(lost),
        name,
      )
      .toArray()
      .map((r) => r.id);
  }
  return gone;
}

/** One secret's box, whoever it's for: the login, whose lease says which agent holds it. */
function selectBox(sql: SqlStorage, name: string): string | undefined {
  const [row] = sql
    .exec<{
      box: string;
    }>("SELECT box FROM codespaces_secrets WHERE name = ?", name)
    .toArray();
  return row?.box;
}

/**
 * One secret's box, where it may go, whether `agentId` is among the agents it's for (an organization's is for all), and
 * whether it's for every repository (`everywhere`), or for `repo` (`here`), as selectForStart has it.
 */
function selectBoxFor(
  sql: SqlStorage,
  name: string,
  agentId: number,
  repo: { readonly id: number; readonly private: boolean } | null,
):
  | {
      readonly box: string;
      readonly place: KeyPlace.Place | null;
      readonly chosen: boolean;
      readonly everywhere: boolean;
      readonly here: boolean;
    }
  | undefined {
  const [row] = sql
    .exec<{
      box: string;
      place: string | null;
      chosen: number;
      everywhere: number;
      here: number;
    }>(
      `SELECT box, place, (s.agents = 'all' OR EXISTS (
         SELECT 1 FROM codespaces_agent_givings a WHERE a.name = s.name AND a.agent_id = ?)) AS chosen,
         s.visibility = 'all' AS everywhere,
         (s.visibility = 'all' OR (s.visibility = 'private' AND ?) OR (s.visibility = 'selected' AND EXISTS (
           SELECT 1 FROM codespaces_selected c WHERE c.name = s.name AND c.repo_id = ?))) AS here
       FROM codespaces_secrets s WHERE s.name = ?`,
      agentId,
      repo?.private === true ? 1 : 0,
      repo?.id ?? 0,
      name,
    )
    .toArray();
  return row === undefined
    ? undefined
    : {
        box: row.box,
        place: placeOf(row.place),
        chosen: row.chosen === 1,
        everywhere: row.everywhere === 1,
        here: row.here === 1,
      };
}

interface KeyRow {
  readonly keyId: string;
  readonly publicKey: string;
  readonly privateKey: string;
}

function selectKey(sql: SqlStorage): KeyRow | undefined {
  const [row] = sql
    .exec<{ key_id: string; public_key: string; private_key: string }>(
      "SELECT key_id, public_key, private_key FROM codespaces_key WHERE one = 1",
    )
    .toArray();
  return row === undefined
    ? undefined
    : {
        keyId: row.key_id,
        publicKey: row.public_key,
        privateKey: row.private_key,
      };
}

function putKey(sql: SqlStorage, key: KeyRow): void {
  sql.exec(
    `INSERT INTO codespaces_key (one, key_id, public_key, private_key) VALUES (1, ?, ?, ?)
     ON CONFLICT (one) DO UPDATE SET key_id = excluded.key_id, public_key = excluded.public_key,
       private_key = excluded.private_key`,
    key.keyId,
    key.publicKey,
    key.privateKey,
  );
}

export type { KeyRow, Write };
export {
  shapeOf,
  addSelected,
  addSelectedAgent,
  countSelectedAgents,
  isGiven,
  passedOn,
  takeAll,
  takeFrom,
  usesSecret,
  selectApplying,
  selectNames,
  selectForAgent,
  selectSelectedAgents,
  setSelectedAgents,
  startAudit,
  useSelectedAgents,
  countSecrets,
  countSelected,
  deleteSecret,
  deleteAll,
  migrations,
  putKey,
  putSecret,
  removeSelected,
  selectBox,
  selectBoxFor,
  selectChosen,
  selectForStart,
  selectReaching,
  selectKey,
  selectSecret,
  selectSecrets,
  selectSelected,
  setSelected,
  writeBack,
};
