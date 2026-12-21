// A Project's export, for the instance's backup (githost/githost#190): the repository's snapshot
// (export/export-sql.ts) over a Project's own tables, read a page at a time while people go on
// working in it. api's S(api, admin) alone, for a site administrator or the scheduled backup acting
// for one: a Project's own admins have no export.
//
// Beside its tables it holds two lists, so a restore elsewhere can tell who and what its ids name,
// and only the ids its own rows hold: `people` (account id → login), `repositories` (id →
// owner/name, and whether the Project is linked to it) and `teams` (its organization's team id →
// slug, as a restore gives teams ids of its own). An issue's or pull request's text isn't in
// it: it's its repository's, in that repository's export. A draft's is, since it's nowhere else.
//
// The snapshot ends with the backup's DELETE, or by the object's alarm once unread for HOLD_MS.
import type { Manifest as ProjectManifest } from "./projects-backup.ts";
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Reads } from "@githost/directory/d1";
import { linkedRepos } from "@githost/directory/project-reads";
import { MAX_LOOKUP, reposByIds } from "@githost/directory/read";
import { requireService, type OpenedClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { hasTable, type Migration, migrationKeys } from "@githost/lib/migrate";
import type { Env } from "../cloudflare.ts";
import * as ExportSql from "../export/export-sql.ts";
import {
  API_ADMIN,
  EXPORT_FORMAT,
  HOLD_MS,
  PEOPLE,
  PEOPLE_PAGE,
  type IdKind,
  type Page,
  type Snapshot,
  type Table,
} from "../export/export.ts";
import { PROJECT_TABLES } from "../export/owner-tables.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import { directoryPort } from "../repo/ports.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import type { TeamsWhichAnswer } from "../tenant/reach/reach.ts";
import * as ProjectsExportSql from "./projects-export-sql.ts";
import { REPOSITORIES, TEAMS } from "./projects-export-sql.ts";
import * as ProjectsSql from "./projects-sql.ts";

/** The most teams named in one Tenant call (reach.ts MAX_WHICH), and so in a page of `teams`. */
const MAX_TEAMS_NAMED = 100;

/**
 * An organization's teams by id or slug, as its Tenant has them now (1): repo's service claim, as
 * ports.ts asks it. A user's Tenant has none.
 */
async function teamsNamed(
  env: Env,
  orgId: number,
  asked:
    | { readonly ids: readonly number[] }
    | { readonly slugs: readonly string[] },
): Promise<TeamsWhichAnswer["teams"]> {
  const ref = { tenantId: orgId };
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "teams", anonymous: true },
    rid: crypto.randomUUID(),
  });
  return (
    await TenantClient.teamsWhich(
      { TenantDomain: env.TenantDomain, token },
      ref,
      asked,
    )
  ).teams;
}

const isProjectManifest = (m: Snapshot): m is ProjectManifest => "project" in m;

/** Each exported table's id columns. Ids inside JSON are PEOPLE_IN's and projects-restore.ts's. */
const EXPORTED: Readonly<Record<string, Readonly<Record<string, IdKind>>>> = {
  project: { owner_id: "account" },
  fields: {},
  field_options: {},
  field_iterations: {},
  items: { repo_id: "repo" },
  item_values: {},
  item_states: {},
  state_log: {},
  removed_tree: {},
  item_ids: {},
  views: {},
  collaborators: { account_id: "account" },
  // A team's id is its organization's, mapped by the `teams` list's slug (projects-restore.ts).
  team_collaborators: {},
  workflows: { by_id: "account" },
  charts: {},
  status_updates: {},
  auto_adds: { repo_id: "repo", by_id: "account" },
  auto_archive: {},
  auto_archive_kept: {},
};

/** The accounts its JSON names: who made the Project, its items and views, and an item's people. */
const PEOPLE_IN: readonly string[] = [
  "SELECT creator ->> '$.id' AS id FROM project",
  "SELECT creator ->> '$.id' AS id FROM items",
  "SELECT creator ->> '$.id' AS id FROM views",
  "SELECT creator ->> '$.id' AS id FROM status_updates",
  "SELECT facts ->> '$.author.id' AS id FROM items",
  "SELECT a.value ->> '$.id' AS id FROM items, json_each(items.facts, '$.assignees') a",
];

const CLASSES: ExportSql.Classes = {
  exported: EXPORTED,
  notExported: { ...PROJECT_TABLES.missing, ...PROJECT_TABLES.leftOut },
  peopleIn: PEOPLE_IN,
};

const noSuchExport = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such export: it may have expired",
  });
};

/** A site administrator's, through api, acting for them: nobody else exports or restores a Project. */
function requireAdministrator(opened: OpenedClaims | undefined): void {
  const c = requireService(opened, API_ADMIN);
  if (c.acting.kind !== "for")
    throw new HttpError({
      status: 403,
      type: "service-refused",
      message: "An administrator's export acts for the administrator",
    });
}

/** Set the object's alarm for `at`, unless it already goes off sooner. */
async function wakeBy(
  storage: DurableObjectStorage,
  at: number,
): Promise<void> {
  const set = await storage.getAlarm();
  if (set === null || set > at) await storage.setAlarm(at);
}

/**
 * The tables in the order a restore takes them: who and what the rows name, then the Project, which
 * its collaborators' entries in the audit log are on, then the rest.
 */
function inOrder(tables: readonly Table[]): Table[] {
  const first = [PEOPLE, REPOSITORIES, TEAMS, "project"];
  const at = (t: Table): number =>
    first.includes(t.name) ? first.indexOf(t.name) : first.length;
  return [...tables].sort((a, b) => at(a) - at(b));
}

/**
 * Snapshot the Project and describe it; replaces any snapshot open. The directory for the
 * repositories it's linked to and its owner's login (2).
 */
async function start(
  env: Env,
  directory: Reads,
  storage: DurableObjectStorage,
  list: readonly Migration[],
): Promise<ProjectManifest> {
  const { sql } = storage;
  const project = ProjectsSql.selectProject(sql);
  if (project === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const linked = await linkedRepos(directory, project.id);
  const owner =
    (await directoryPort(env, directory).logins([project.ownerId])).get(
      project.ownerId,
    ) ?? project.ownerLogin;
  const now = Date.now();
  const until = now + HOLD_MS;
  const made = storage.transactionSync(() => {
    const { tables, tops, unlisted } = ExportSql.snapshot(sql, true, CLASSES);
    const m: ProjectManifest = {
      format: EXPORT_FORMAT,
      id: crypto.randomUUID(),
      project: {
        id: project.id,
        owner,
        number: project.number,
        title: project.title,
        created_at: project.createdAt,
      },
      exported_at: new Date(now).toISOString(),
      migrations: migrationKeys(list),
      tables: inOrder([
        ...tables,
        {
          name: REPOSITORIES,
          columns: ["id", "full_name", "linked"],
          rows: ProjectsExportSql.copyRepositories(sql, linked),
          ids: { id: "repo" },
        },
        {
          name: TEAMS,
          columns: ["id", "slug"],
          rows: ProjectsExportSql.copyTeams(sql),
          ids: {},
        },
      ]),
      packs: [],
      prefixes: [],
      not_exported: CLASSES.notExported,
      unlisted,
    };
    ExportSql.insert(
      sql,
      m,
      {
        ...tops,
        [REPOSITORIES]: "copied" as const,
        [TEAMS]: "copied" as const,
      },
      until,
    );
    return m;
  });
  await wakeBy(storage, until);
  return made;
}

/** The open snapshot `id`, held for its reader HOLD_MS again. */
function openExport(
  sql: SqlStorage,
  id: string,
): { readonly manifest: ProjectManifest; readonly open: ExportSql.OpenExport } {
  const open = ExportSql.select(sql, id) ?? noSuchExport();
  const { manifest } = open;
  if (!isProjectManifest(manifest)) return noSuchExport();
  ExportSql.hold(sql, id, Date.now() + HOLD_MS);
  return { manifest, open };
}

const manifest = (sql: SqlStorage, id: string): ProjectManifest =>
  openExport(sql, id).manifest;

/** A page of `table` as it was at the snapshot's moment, after row `after`. The directory for a list's names (1). */
async function page(
  env: Env,
  directory: Reads,
  sql: SqlStorage,
  id: string,
  table: string,
  after: number,
): Promise<Page> {
  const { manifest: m, open } = openExport(sql, id);
  const t = m.tables.find((x) => x.name === table);
  if (t === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no such table in this export",
    });
  if (table === PEOPLE) {
    const ids = ExportSql.selectPeople(sql, after, PEOPLE_PAGE);
    const logins =
      ids.length === 0
        ? new Map<number, string>()
        : await directoryPort(env, directory).logins(ids);
    return {
      columns: t.columns,
      rows: ids.map((n) => [n, logins.get(n) ?? null]),
      next: ids.length === PEOPLE_PAGE ? (ids.at(-1) ?? null) : null,
      people: [],
    };
  }
  if (table === REPOSITORIES) {
    const rows = ProjectsExportSql.selectRepositories(sql, after, MAX_LOOKUP);
    const named = await reposByIds(
      directory,
      rows.map((r) => r.repoId),
    );
    return {
      columns: t.columns,
      // One deleted since has no name: a restore has nothing to match it to.
      rows: rows.map((r) => {
        const repo = named.get(r.repoId);
        return [
          r.repoId,
          repo === undefined ? null : repo.owner + "/" + repo.name,
          r.linked,
        ];
      }),
      next: rows.length === MAX_LOOKUP ? (rows.at(-1)?.repoId ?? null) : null,
      people: [],
    };
  }
  if (table === TEAMS) {
    // At most the Project's MAX_TEAM_COLLABORATORS, so this is the list whole.
    const ids = ProjectsExportSql.selectTeams(sql, after, MAX_TEAMS_NAMED);
    const owner = ProjectsSql.selectProject(sql);
    const named =
      ids.length === 0 || owner === undefined
        ? []
        : await teamsNamed(env, owner.ownerId, { ids });
    const slugs = new Map(named.map((t) => [t.teamId, t.slug]));
    return {
      columns: t.columns,
      // One deleted since has no slug: a restore has nothing to give its role to.
      rows: ids.map((n) => [n, slugs.get(n) ?? null]),
      next: ids.length === MAX_TEAMS_NAMED ? (ids.at(-1) ?? null) : null,
      people: [],
    };
  }
  const top = open.tops[table];
  if (top === undefined) return noSuchExport();
  const { named, ...rows } = ExportSql.selectPage(sql, t, top, after);
  const logins =
    named.length === 0
      ? new Map<number, string>()
      : await directoryPort(env, directory).logins(named);
  return {
    ...rows,
    people: named.map((n) => [n, logins.get(n) ?? null] as const),
  };
}

/** End the snapshot `id`, if it's the one open. */
function drop(storage: DurableObjectStorage, id: string): void {
  storage.transactionSync(() => {
    if (ExportSql.select(storage.sql, id) !== undefined)
      ExportSql.drop(storage.sql);
  });
}

/** The alarm's: a snapshot nobody has read for HOLD_MS ends; one still read is looked at again when its hold does. */
async function expire(storage: DurableObjectStorage): Promise<void> {
  const { sql } = storage;
  if (!hasTable(sql, "exports")) return;
  const until = storage.transactionSync(() => {
    const held = ProjectsExportSql.heldUntil(sql);
    if (held === undefined || held > Date.now()) return held;
    ExportSql.drop(sql);
    return undefined;
  });
  if (until !== undefined) await wakeBy(storage, until);
}

export {
  CLASSES,
  MAX_TEAMS_NAMED,
  teamsNamed,
  drop,
  expire,
  manifest,
  page,
  requireAdministrator,
  start,
  wakeBy,
};
