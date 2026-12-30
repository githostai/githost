// The runner-queue aspect's table: the one runner this queue is. Only this module writes it.
import { type AgentFolders, agentFoldersOf } from "@githost/lib/agent-folders";
import { type CannotStart, cannotStartOf } from "@githost/lib/cannot-start";
import type { SqlStorage } from "@cloudflare/workers-types";
import queued0001 from "../../migrations/runner-queue/runner-queued/0001-state.sql";
import migration0008 from "../../migrations/runner-queue/runner/0008-tables.sql";
import versions0001 from "../../migrations/runner-queue/runner-versions/0001-columns.sql";
import update0001 from "../../migrations/runner-queue/runner-update/0001-columns.sql";
import base0001 from "../../migrations/runner-queue/runner-base/0001-column.sql";
import workflows0001 from "../../migrations/runner-queue/workflows/0001-tables.sql";
import said0001 from "../../migrations/runner-queue/runner-said/0001-columns.sql";
import said0002 from "../../migrations/runner-queue/runner-said/0002-cannot-start.sql";
import folders0001 from "../../migrations/runner-queue/runner-folders/0001-table.sql";
import disk0001 from "../../migrations/runner-queue/runner-disk/0001-low-since.sql";
import lost0001 from "../../migrations/runner-queue/runner-lost/0001-agents.sql";
import type { AgentImage } from "@githost/lib/agent-image";
import type { AgentSize } from "@githost/lib/agent-size";
import type { MachineState } from "@githost/lib/machine-state";
import type { Migration } from "@githost/lib/migrate";
import {
  updateOf,
  type RunnerUpdate,
  type RunnerVersions,
} from "@githost/lib/runner-versions";
import * as RunnerQueue from "./runner-queue.ts";

const runnerMigrations: readonly Migration[] = [
  { aspect: "runner-queue", version: 8, name: "tables", sql: migration0008 },
  // The runner's machine column remade to hold `Queued`: an aspect of its own, since runner-queue's numbers
  // start at 8, folded from older ones, and an object's record may hold a higher one than any file here.
  { aspect: "runner-queued", version: 1, name: "state", sql: queued0001 },
  // What a self-hosted runner runs, as it reports it: an aspect of its own for the same reason.
  { aspect: "runner-versions", version: 1, name: "columns", sql: versions0001 },
  { aspect: "runner-update", version: 1, name: "columns", sql: update0001 },
  { aspect: "runner-base", version: 1, name: "column", sql: base0001 },
  // What it does with workflow jobs (githost#463): its columns here, and its table, workflows-sql.ts's.
  { aspect: "workflows", version: 1, name: "tables", sql: workflows0001 },
  // The agents a computer's going stopped (link-actor.ts): an aspect of its own for the same reason.
  { aspect: "runner-lost", version: 1, name: "agents", sql: lost0001 },
  // What it says of itself for its owner's list (said-actor.ts): an aspect of its own for the same reason.
  { aspect: "runner-said", version: 1, name: "columns", sql: said0001 },
  { aspect: "runner-said", version: 2, name: "cannot-start", sql: said0002 },
  // What agents' folders on a person's computer hold: an aspect of its own for the same reason.
  { aspect: "runner-folders", version: 1, name: "table", sql: folders0001 },
  // Since when its container's disk is low (disk-ops.ts): an aspect of its own for the same reason.
  { aspect: "runner-disk", version: 1, name: "low-since", sql: disk0001 },
];

type RunnerRow = {
  readonly runnerId: string;
  readonly ownerId: number;
  readonly ownerType: "User" | "Organization";
  readonly name: string;
  readonly kind: RunnerQueue.RunnerKind;
  readonly capacity: number;
  readonly agentId: number | null;
  readonly createdAt: number;
  readonly revokedAt: number | null;
  readonly seenAt: number | null;
  readonly askedAt: number | null;
  readonly diskFree: number | null;
  readonly budgets: number | null;
  readonly size: AgentSize | null;
  readonly image: AgentImage | null;
  readonly leftAt: number | null;
  readonly leftHow: RunnerQueue.LeftHow | null;
  readonly conditions: string | null;
  readonly machineState: MachineState | null;
  readonly machineIdleMinutes: number | null;
  readonly runnerVersion: string | null;
  readonly runnerInstalledVersion: string | null;
  readonly claudeCodeVersion: string | null;
  readonly canUpdate: number | null;
  readonly updateAskedAt: number | null;
  readonly updates: string | null;
  readonly os: RunnerQueue.WorkflowOs | null;
  readonly arch: RunnerQueue.WorkflowArch | null;
  readonly workflowsRefused: string | null;
  readonly claudeSignedIn: number | null;
  readonly cannotStart: string | null;
  readonly saidTold: string | null;
};

const COLUMNS =
  "runner_id AS runnerId, owner_id AS ownerId, owner_type AS ownerType, name, kind, capacity, " +
  "agent_id AS agentId, " +
  "created_at AS createdAt, revoked_at AS revokedAt, seen_at AS seenAt, asked_at AS askedAt, disk_free AS diskFree, budgets, size, COALESCE(base, image) AS image, left_at AS leftAt, left_how AS leftHow, " +
  "machine_state AS machineState, machine_idle_minutes AS machineIdleMinutes, conditions, " +
  "runner_version AS runnerVersion, runner_installed_version AS runnerInstalledVersion, claude_code_version AS claudeCodeVersion, " +
  "can_update AS canUpdate, update_asked_at AS updateAskedAt, updates, " +
  "os, arch, workflows_refused AS workflowsRefused, " +
  "claude_signed_in AS claudeSignedIn, cannot_start AS cannotStart, said_told AS saidTold";

const valOf = (row: RunnerRow | undefined): RunnerQueue.Val | undefined =>
  row === undefined
    ? undefined
    : {
        ...row,
        budgets: row.budgets === null ? null : row.budgets === 1,
        conditions: conditionsOf(row.conditions),
        canUpdate: row.canUpdate === 1,
        updates: updatesOf(row.updates),
        claudeSignedIn:
          row.claudeSignedIn === null ? null : row.claudeSignedIn === 1,
        cannotStart: cannotStartOf(row.cannotStart),
      };

/** The stored conditions; anything unreadable is none. */
function conditionsOf(text: string | null): readonly string[] {
  if (text === null) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed)
      ? parsed.filter((c): c is string => typeof c === "string")
      : [];
  } catch {
    return [];
  }
}

/** The stored updates; anything unreadable is none. */
function updatesOf(text: string | null): readonly RunnerQueue.KeptUpdate[] {
  if (text === null) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((v: unknown) => {
      const update = updateOf(v);
      const kept = (key: string): unknown =>
        typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined;
      const saidAt = kept("saidAt");
      if (update === undefined || typeof saidAt !== "number") return [];
      return kept("byItself") === true
        ? [{ ...update, saidAt, byItself: true as const }]
        : [{ ...update, saidAt }];
    });
  } catch {
    return [];
  }
}

/** Its person asked it to update itself, at `now`. */
function setUpdateAsked(
  sql: SqlStorage,
  now: number,
): RunnerQueue.Val | undefined {
  return valOf(
    sql
      .exec<RunnerRow>(
        "UPDATE runner SET update_asked_at = ? WHERE k = 1 RETURNING " +
          COLUMNS,
        now,
      )
      .toArray()[0],
  );
}

/** An update went as `update` says, heard at `now`: what was asked is answered. */
function addUpdate(
  sql: SqlStorage,
  update: RunnerUpdate,
  before: readonly RunnerQueue.KeptUpdate[],
  now: number,
): RunnerQueue.Val | undefined {
  const kept: readonly RunnerQueue.KeptUpdate[] = [
    { ...update, at: now, saidAt: update.at },
    ...before,
  ].slice(0, RunnerQueue.UPDATES_KEPT);
  return valOf(
    sql
      .exec<RunnerRow>(
        "UPDATE runner SET update_asked_at = NULL, updates = ? WHERE k = 1 RETURNING " +
          COLUMNS,
        JSON.stringify(kept),
      )
      .toArray()[0],
  );
}

function selectRunner(sql: SqlStorage): RunnerQueue.Val | undefined {
  return valOf(
    sql
      .exec<RunnerRow>("SELECT " + COLUMNS + " FROM runner WHERE k = 1")
      .toArray()[0],
  );
}

/** The runner as registered; undefined when this queue holds one already. */
function insertRunner(
  sql: SqlStorage,
  def: RunnerQueue.Def & {
    readonly agentId?: number | undefined;
    readonly size?: AgentSize | undefined;
    readonly image?: AgentImage | undefined;
    readonly base?: AgentImage | null | undefined;
  },
  now: number,
): RunnerQueue.Val | undefined {
  const rows = sql
    .exec<RunnerRow>(
      "INSERT INTO runner (k, runner_id, owner_id, owner_type, name, kind, capacity, agent_id, size, image, base, created_at) " +
        "VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (k) DO NOTHING RETURNING " +
        COLUMNS,
      def.runnerId,
      def.ownerId,
      def.ownerType,
      def.name,
      def.kind,
      def.capacity,
      def.agentId ?? null,
      def.size ?? null,
      def.image ?? null,
      def.base ?? null,
      now,
    )
    .toArray();
  return valOf(rows[0]);
}

/** Revoke: the first time only, so revokedAt says when. */
function revokeRunner(
  sql: SqlStorage,
  now: number,
): RunnerQueue.Val | undefined {
  sql
    .exec<RunnerRow>(
      "UPDATE runner SET revoked_at = ? WHERE k = 1 AND revoked_at IS NULL RETURNING " +
        COLUMNS,
      now,
    )
    .toArray();
  return selectRunner(sql);
}

/** What it's called on githost, once its owner said (auth tells it). */
function setName(sql: SqlStorage, name: string): RunnerQueue.Val | undefined {
  sql.exec("UPDATE runner SET name = ? WHERE k = 1", name);
  return selectRunner(sql);
}

function setCapacity(
  sql: SqlStorage,
  capacity: number,
): RunnerQueue.Val | undefined {
  const rows = sql
    .exec<RunnerRow>(
      "UPDATE runner SET capacity = ? WHERE k = 1 RETURNING " + COLUMNS,
      capacity,
    )
    .toArray();
  return valOf(rows[0]);
}

/** A container's size from its next start on, as a start chose it. */
function setSize(sql: SqlStorage, size: AgentSize): void {
  sql.exec("UPDATE runner SET size = ? WHERE k = 1", size);
}

/** A container's image from its next start on, as a start chose it, in place of a base its repository's file asked for. */
function setImage(sql: SqlStorage, image: AgentImage): void {
  sql.exec("UPDATE runner SET image = ?, base = NULL WHERE k = 1", image);
}

/** The base its repository's devcontainer.json asks for, from its next start on; null when it asks for none. */
function setBase(sql: SqlStorage, base: AgentImage | null): void {
  sql.exec("UPDATE runner SET base = ? WHERE k = 1", base);
}

/** What a report says of the runner beyond its sessions and folders, as `seen` writes it. */
interface Said {
  readonly diskFree: number | null;
  readonly budgets: boolean;
  readonly conditions: readonly string[];
  readonly versions: RunnerVersions;
  /** Left out: neither is known. */
  readonly platform: RunnerQueue.ReportPlatform | undefined;
  /** Why it takes no workflow jobs, or null when it said it does. */
  readonly workflowsRefused: string | null;
  /** Whether Claude Code is signed in there, or null where it isn't said. */
  readonly claudeSignedIn: boolean | null;
  /** What stops every agent from starting there, or null. */
  readonly cannotStart: CannotStart | null;
}

/**
 * The runner reported in: when, its free disk, whether it can keep a budget, what stands on it, what
 * it runs, whether Claude Code is signed in there, what stops agents from starting, and what it is and does with workflow jobs.
 */
function seen(
  sql: SqlStorage,
  now: number,
  said: Said,
): RunnerQueue.Val | undefined {
  const { versions, platform } = said;
  const rows = sql
    .exec<RunnerRow>(
      "UPDATE runner SET seen_at = ?, disk_free = ?, budgets = ?, conditions = ?, " +
        "runner_version = ?, runner_installed_version = ?, claude_code_version = ?, can_update = ?, claude_signed_in = ?, cannot_start = ?, " +
        "os = ?, arch = ?, workflows_refused = ? WHERE k = 1 RETURNING " +
        COLUMNS,
      now,
      said.diskFree,
      said.budgets ? 1 : 0,
      JSON.stringify(said.conditions),
      versions.running ?? null,
      versions.installed ?? null,
      versions.claude ?? null,
      versions.updates === true ? 1 : 0,
      said.claudeSignedIn === null ? null : said.claudeSignedIn ? 1 : 0,
      said.cannotStart,
      platform?.os ?? null,
      platform?.arch ?? null,
      said.workflowsRefused,
    )
    .toArray();
  return valOf(rows[0]);
}

/** The runner asked for work (POST /jobs/take) at `now`. */
function asked(sql: SqlStorage, now: number): void {
  sql.exec("UPDATE runner SET asked_at = ? WHERE k = 1", now);
}

/**
 * The runner's socket closed with none left, at `now` and `how`: once per going offline. Its row in
 * memory follows, so the watch and the view read it without another read.
 */
function left(
  sql: SqlStorage,
  now: number,
  how: RunnerQueue.LeftHow,
): RunnerQueue.Val | undefined {
  const rows = sql
    .exec<RunnerRow>(
      "UPDATE runner SET left_at = ?, left_how = ? WHERE k = 1 RETURNING " +
        COLUMNS,
      now,
      how,
    )
    .toArray();
  return valOf(rows[0]);
}

/** The end of the container started at `start` is heard: false if it, or a later one's, was already. */
function endedFirst(sql: SqlStorage, start: number): boolean {
  return (
    sql
      .exec(
        "UPDATE runner SET ended_start = ? WHERE k = 1 AND (ended_start IS NULL OR ended_start < ?) RETURNING k",
        start,
        start,
      )
      .toArray().length > 0
  );
}

type DiskTold = {
  /** The mark its container's free disk was last told past. */
  readonly told: number;
  /** Since when it's low and whoever made the agent hasn't heard. */
  readonly lowSince: number | null;
};

function selectDiskTold(sql: SqlStorage): DiskTold {
  return (
    sql
      .exec<DiskTold>(
        "SELECT disk_told AS told, disk_low_since AS lowSince FROM runner WHERE k = 1",
      )
      .toArray()[0] ?? { told: 0, lowSince: null }
  );
}

function setDiskTold(sql: SqlStorage, disk: DiskTold): void {
  sql.exec(
    "UPDATE runner SET disk_told = ?, disk_low_since = ? WHERE k = 1",
    disk.told,
    disk.lowSince,
  );
}

/** Its machine as its agent's Account has now been told. */
function setMachine(
  sql: SqlStorage,
  state: MachineState,
  idleMinutes: number | null,
): RunnerQueue.Val | undefined {
  return valOf(
    sql
      .exec<RunnerRow>(
        "UPDATE runner SET machine_state = ?, machine_idle_minutes = ? WHERE k = 1 RETURNING " +
          COLUMNS,
        state,
        idleMinutes,
      )
      .toArray()[0],
  );
}

/** What its owner's Account was last told it says of itself (said-actor.ts). */
function setSaidTold(
  sql: SqlStorage,
  told: string,
): RunnerQueue.Val | undefined {
  const rows = sql
    .exec<RunnerRow>(
      "UPDATE runner SET said_told = ? WHERE k = 1 RETURNING " + COLUMNS,
      told,
    )
    .toArray();
  return valOf(rows[0]);
}

/** Whether its owner's Account was last told it's online; undefined: never told. */
function selectLinkTold(sql: SqlStorage): boolean | undefined {
  const told = sql
    .exec<{ readonly told: number | null }>(
      "SELECT link_told AS told FROM runner WHERE k = 1",
    )
    .toArray()[0]?.told;
  return told === null || told === undefined ? undefined : told === 1;
}

function setLinkTold(sql: SqlStorage, online: boolean): void {
  sql.exec("UPDATE runner SET link_told = ? WHERE k = 1", online ? 1 : 0);
}

/** What its agents' folders hold, as last said, if `personId` is who they're for (1 R). */
function selectFoldersFor(
  sql: SqlStorage,
  personId: number,
): AgentFolders | undefined {
  const row = sql
    .exec<{ readonly folders: string }>(
      "SELECT folders FROM runner_folders WHERE k = 1 AND person_id = ?",
      personId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : agentFoldersOf(JSON.parse(row.folders));
}

/** Kept for `personId`, in place of the last; nothing is written where it's the same (1 R, 1 W). */
function setFolders(
  sql: SqlStorage,
  personId: number,
  folders: AgentFolders,
): void {
  sql.exec(
    "INSERT INTO runner_folders (k, person_id, folders) VALUES (1, ?, ?) " +
      "ON CONFLICT (k) DO UPDATE SET person_id = excluded.person_id, folders = excluded.folders " +
      "WHERE person_id <> excluded.person_id OR folders <> excluded.folders",
    personId,
    JSON.stringify(folders),
  );
}

/** The computer was removed: nobody's shown them again (1 W). */
function deleteFolders(sql: SqlStorage): void {
  sql.exec("DELETE FROM runner_folders");
}

export type { Said };
/** In the caller's transaction: `agentId` was stopped by the computer's leaving at `leftAt` (1 W). */
function insertLost(sql: SqlStorage, leftAt: number, agentId: number): void {
  sql.exec(
    "INSERT OR IGNORE INTO link_lost (left_at, agent_id) VALUES (?, ?)",
    leftAt,
    agentId,
  );
}

/** Whether `agentId` was told that the computer left at `leftAt` (1 R). */
const isLost = (sql: SqlStorage, leftAt: number, agentId: number): boolean =>
  sql
    .exec(
      "SELECT 1 FROM link_lost WHERE left_at = ? AND agent_id = ?",
      leftAt,
      agentId,
    )
    .toArray().length > 0;

/** The first `limit` agents its going stopped, oldest leaving first. */
function selectLost(
  sql: SqlStorage,
  limit: number,
): { readonly leftAt: number; readonly agentId: number }[] {
  return sql
    .exec<{ leftAt: number; agentId: number }>(
      "SELECT left_at AS leftAt, agent_id AS agentId FROM link_lost ORDER BY left_at, agent_id LIMIT ?",
      limit,
    )
    .toArray();
}

/**
 * The agents one leaving stopped, as its computer's person hears them: how many, the first
 * `limit` of them, and that leaving's time; the newest leaving with any when `leftAt` is undefined.
 */
function selectLostAt(
  sql: SqlStorage,
  leftAt: number | undefined,
  limit: number,
):
  | {
      readonly leftAt: number;
      readonly count: number;
      readonly agents: readonly number[];
    }
  | undefined {
  const at =
    leftAt ??
    sql
      .exec<{ at: number | null }>("SELECT max(left_at) AS at FROM link_lost")
      .one().at;
  if (at === null) return undefined;
  const count = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM link_lost WHERE left_at = ?",
      at,
    )
    .one().n;
  if (count === 0) return undefined;
  const agents = sql
    .exec<{ agentId: number }>(
      "SELECT agent_id AS agentId FROM link_lost WHERE left_at = ? ORDER BY agent_id LIMIT ?",
      at,
      limit,
    )
    .toArray()
    .map((r) => r.agentId);
  return { leftAt: at, count, agents };
}

/** Those told it's back: each row up to and including `last`, in selectLost's order. */
function deleteLostThrough(
  sql: SqlStorage,
  last: { readonly leftAt: number; readonly agentId: number },
): void {
  sql.exec(
    "DELETE FROM link_lost WHERE left_at < ? OR (left_at = ? AND agent_id <= ?)",
    last.leftAt,
    last.leftAt,
    last.agentId,
  );
}

export {
  deleteFolders,
  selectFoldersFor,
  setFolders,
  deleteLostThrough,
  insertLost,
  isLost,
  selectLost,
  selectLostAt,
  runnerMigrations as migrations,
  asked,
  endedFirst,
  left,
  selectDiskTold,
  selectLinkTold,
  setLinkTold,
  setSaidTold,
  setDiskTold,
  insertRunner as insert,
  revokeRunner as revoke,
  seen,
  selectRunner as select,
  setCapacity,
  setName,
  setUpdateAsked,
  addUpdate,
  setSize,
  setImage,
  setBase,
  setMachine,
};
