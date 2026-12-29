// The github-import aspect's table (migrations/github-import): one row, the copy made here.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/github-import/0001-tables.sql";
import migration0002 from "../../migrations/github-import/0002-pulls.sql";
import migration0003 from "../../migrations/github-import/0003-releases.sql";
import migration0004 from "../../migrations/github-import/0004-site.sql";
import migration0005 from "../../migrations/github-import/0005-code.sql";
import type * as GithubImport from "./github-import.ts";
import type { List } from "./github-read.ts";

const githubImportMigrations: readonly Migration[] = [
  { aspect: "github-import", version: 1, name: "tables", sql: migration0001 },
  { aspect: "github-import", version: 2, name: "pulls", sql: migration0002 },
  { aspect: "github-import", version: 3, name: "releases", sql: migration0003 },
  { aspect: "github-import", version: 4, name: "site", sql: migration0004 },
  { aspect: "github-import", version: 5, name: "code", sql: migration0005 },
];

type Row = {
  readonly run: string;
  readonly repository: string;
  readonly act: number;
  readonly ownerId: number;
  readonly token: string | null;
  readonly state: "running" | "stopped" | "done";
  readonly list: List;
  readonly next: string | null;
  readonly waitUntil: number | null;
  readonly failed: number;
  readonly stopped: GithubImport.Stopped | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly came: string;
  readonly missed: string;
  readonly pulls: number;
  readonly releases: number;
  readonly reviewed: number;
  readonly elsewhere: string;
  /** 1 or 0: whether it's private on GitHub; null where a copy didn't find out. */
  readonly therePrivate: number | null;
  /** GithubImport.Site, as JSON. */
  readonly site: string | null;
  /** GithubImport.Code, as JSON. */
  readonly code: string | null;
  /** GithubImport.OnlyThere, as JSON. */
  readonly onlyThere: string | null;
};

function select(sql: SqlStorage): Row | undefined {
  return sql
    .exec<Row>(
      "SELECT run, repository, act, owner_id AS ownerId, token, state, list, next, wait_until AS waitUntil, failed, " +
        "stopped, started_at AS startedAt, ended_at AS endedAt, came, missed, pulls, releases, reviewed, elsewhere, there_private AS therePrivate, site, code, only_there AS onlyThere FROM github_import WHERE id = 1",
    )
    .toArray()[0];
}

/** Begun, or going on from where it stopped with a new run, act and token. */
function putRun(
  sql: SqlStorage,
  run: Pick<Row, "run" | "repository" | "act" | "ownerId" | "token">,
  first: List,
  now: number,
): void {
  sql.exec(
    "INSERT INTO github_import (id, run, repository, act, owner_id, token, state, list, started_at) " +
      "VALUES (1, ?, ?, ?, ?, ?, 'running', ?, ?) ON CONFLICT (id) DO UPDATE SET run = excluded.run, act = excluded.act, " +
      "owner_id = excluded.owner_id, token = excluded.token, state = 'running', wait_until = NULL, failed = 0, " +
      "stopped = NULL, ended_at = NULL",
    run.run,
    run.repository,
    run.act,
    run.ownerId,
    run.token,
    first,
    now,
  );
}

/** Back to the first list, to read everything again: what came stays counted, and what didn't is counted anew. */
function again(sql: SqlStorage, first: List): void {
  sql.exec(
    "UPDATE github_import SET list = ?, next = NULL, missed = '{}', elsewhere = '[]', reviewed = 0 WHERE id = 1",
    first,
  );
}

/** On to releases alone, in a copy made before they came: the rest is here, and stays counted as it was. */
function onToReleases(sql: SqlStorage): void {
  sql.exec(
    "UPDATE github_import SET list = 'releases', next = NULL WHERE id = 1",
  );
}

/** Where run `run` is after a page: `from` is the page it read, so one that another step passed changes nothing. */
function advance(
  sql: SqlStorage,
  run: string,
  from: Pick<Row, "list" | "next">,
  to: Pick<
    Row,
    | "list"
    | "next"
    | "came"
    | "missed"
    | "pulls"
    | "releases"
    | "reviewed"
    | "elsewhere"
  >,
): boolean {
  return (
    sql
      .exec(
        "UPDATE github_import SET list = ?, next = ?, came = ?, missed = ?, pulls = ?, releases = ?, reviewed = ?, elsewhere = ?, wait_until = NULL, failed = 0 " +
          "WHERE id = 1 AND run = ? AND state = 'running' AND list = ? AND next IS ? RETURNING id",
        to.list,
        to.next,
        to.came,
        to.missed,
        to.pulls,
        to.releases,
        to.reviewed,
        to.elsewhere,
        run,
        from.list,
        from.next,
      )
      .toArray().length > 0
  );
}

/** Whether it's private on GitHub, and what puts its website online there, as a page's step found them. */
function setPrivate(sql: SqlStorage, isPrivate: boolean | undefined): void {
  sql.exec(
    "UPDATE github_import SET there_private = ? WHERE id = 1",
    isPrivate === undefined ? null : Number(isPrivate),
  );
}

function setSite(sql: SqlStorage, site: GithubImport.Site | undefined): void {
  sql.exec(
    "UPDATE github_import SET site = ? WHERE id = 1",
    site === undefined ? null : JSON.stringify(site),
  );
}

/** What's only on GitHub, as far as run `run` has found out: `more` joins what was known. */
function addOnlyThere(
  sql: SqlStorage,
  run: string,
  more: GithubImport.OnlyThere,
): void {
  sql.exec(
    "UPDATE github_import SET only_there = json_patch(COALESCE(only_there, '{}'), ?) WHERE id = 1 AND run = ?",
    JSON.stringify(more),
    run,
  );
}

function wait(
  sql: SqlStorage,
  run: string,
  until: number,
  failed: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE github_import SET wait_until = ?, failed = ? WHERE id = 1 AND run = ? AND state = 'running' RETURNING id",
        until,
        failed,
        run,
      )
      .toArray().length > 0
  );
}

/** Over, for `why` or because everything came (null). The token goes with it. → whether it was running. */
function end(
  sql: SqlStorage,
  run: string,
  why: GithubImport.Stopped | null,
  now: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE github_import SET state = ?, stopped = ?, ended_at = ?, token = NULL, wait_until = NULL " +
          "WHERE id = 1 AND run = ? AND state = 'running' RETURNING id",
        why === null ? "done" : "stopped",
        why,
        now,
        run,
      )
      .toArray().length > 0
  );
}

export type { Row };
export {
  addOnlyThere,
  advance,
  again,
  end,
  githubImportMigrations as migrations,
  onToReleases,
  putRun,
  select,
  setPrivate,
  setSite,
  wait,
};
