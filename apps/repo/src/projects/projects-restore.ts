// A Project brought back from a backup (githost/githost#190), under the number it had and an id of
// this instance's: a site administrator's alone, through api, as its export is (projects-export.ts).
//
// - start: RepoService numbers it in the directory (projects-service.ts) and names this new object,
//   which keeps the manifest and nothing else. Until the commit it's no Project: every other route
//   answers 404.
// - rows: each page staged with its ids made this instance's. `people` come first, by login as a
//   repository's are, then `repositories`, by the name each was restored under.
// - commit: a bounded step a call, asked until done: the object built at the export's migrations,
//   then the rows put in a page at a time; then the rest of the migrations run over them, as on any
//   object's start, and the directory's row written. Sent again, it does what's left.
// - repository: one restored repository told which of its issues are items here, and linked again. The
//   client asks for each, so no request's calls grow with how many there are.
// - drop, or the alarm a day on: a restore not committed is given up, its number in the directory too.
//
// What changes on the way: it comes back private, whoever could see it before, for its owner to open
// again. Its collaborators and base role come back. An item of a repository that isn't here keeps
// its place and values, its repository's id moved past any this instance gives (ELSEWHERE), so it
// names none here and shows as one the reader can't see.
import type {
  DurableObjectStorage,
  SqlStorage,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import type { Reads, Writer } from "@githost/directory/d1";
import * as DirectoryProjects from "@githost/directory/projects";
import { reposByNames, MAX_LOOKUP } from "@githost/directory/read";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import {
  applyAspectMigrations,
  hasTable,
  type Migration,
} from "@githost/lib/migrate";
import type { Env } from "../cloudflare.ts";
import {
  EXPORT_FORMAT,
  KEEP_MS,
  PAGE_ROWS,
  PEOPLE,
  SEQUENCES,
} from "../export/export.ts";
import { ELSEWHERE, GHOST_ID } from "../export/restore-remap.ts";
import * as RestoreSql from "../export/restore-sql.ts";
import * as ProjectItemsClient from "../project-items/project-items-client.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import { directoryPort } from "../repo/ports.ts";
import * as ProjectsAudit from "./projects-audit.ts";
import { wakeBy } from "./projects-export.ts";
import { REPOSITORIES, TEAMS } from "./projects-export-sql.ts";
import { MAX_TEAMS_NAMED, teamsNamed } from "./projects-export.ts";
import * as ProjectsRestoreSql from "./projects-restore-sql.ts";
import type * as Projects from "./projects.ts";
import * as ProjectsSql from "./projects-sql.ts";

/** Who a restored Project belongs to here. */
interface RestoredOwner {
  readonly id: number;
  readonly login: string;
  readonly type: "User" | "Organization";
}

/** What starts a restore: the id and owner the directory has for it, and the export's manifest. */
interface RestoreStart {
  readonly id: number;
  readonly owner: RestoredOwner;
  readonly manifest: unknown;
}

/** A restore in progress, as its object keeps it. */
interface Restoring extends RestoreStart {
  readonly number: number;
  readonly migrations: readonly string[];
  /** The tables its rows may be for. */
  readonly tables: readonly string[];
}

const invalid = (status: number, message: string): never => {
  throw new HttpError({ status, type: "validation", message });
};

const noSuchRestore = (): never =>
  invalid(404, "no such restore: it may have expired");

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** What RepoService needs of a manifest to number the Project: whose it was, and its number. */
function projectOf(manifest: unknown): {
  readonly owner: string;
  readonly number: number;
  readonly title: string;
  readonly createdAt: number;
} {
  const p = isObject(manifest) ? manifest.project : undefined;
  if (
    !isObject(manifest) ||
    !isObject(p) ||
    typeof p.owner !== "string" ||
    typeof p.number !== "number" ||
    !Number.isSafeInteger(p.number) ||
    p.number < 1 ||
    typeof p.title !== "string" ||
    typeof p.created_at !== "number"
  )
    return invalid(400, "the manifest isn't a Project's export");
  if (manifest.format !== EXPORT_FORMAT)
    return invalid(
      400,
      `the export's format isn't ${String(EXPORT_FORMAT)}, which this githost restores`,
    );
  return {
    owner: p.owner,
    number: p.number,
    title: p.title,
    createdAt: p.created_at,
  };
}

/** The tables and migrations of the manifest, or why this githost can't restore it. */
function shapeOf(
  manifest: unknown,
  list: readonly Migration[],
): { readonly migrations: string[]; readonly tables: string[] } {
  if (
    !isObject(manifest) ||
    !isStrings(manifest.migrations) ||
    !Array.isArray(manifest.tables)
  )
    return invalid(400, "the manifest isn't a Project's export");
  const tables = manifest.tables.flatMap((t: unknown) =>
    isObject(t) && typeof t.name === "string" && t.unknown !== true
      ? [t.name]
      : [],
  );
  const refused = RestoreSql.versionRefusal(
    {
      migrations: manifest.migrations,
      tables: tables
        .filter((t) => t !== REPOSITORIES && t !== TEAMS)
        .map((name) => ({ name, ids: {} })),
    },
    list,
  );
  return refused === undefined
    ? { migrations: manifest.migrations, tables }
    : invalid(409, refused);
}

/** The directory's writer, through `directory`: the unit of work's Reads. */
const directoryWriter = (directory: Reads): Writer => ({
  reads: directory,
  expected: DIRECTORY_MIGRATIONS,
});

// ---- staging ----

/** The restore in progress here, if any; with `id`, only that one. */
function selectRestore(
  sql: SqlStorage,
  id?: string,
): { readonly restoring: Restoring; readonly until: number } | undefined {
  const row = ProjectsRestoreSql.selectRestore(sql);
  if (row === undefined || (id !== undefined && row.id !== id))
    return undefined;
  // Written by start() from a checked RestoreStart.
  return { restoring: JSON.parse(row.body) as Restoring, until: row.until };
}

const restoringOf = (sql: SqlStorage, id: string): Restoring =>
  (selectRestore(sql, id) ?? noSuchRestore()).restoring;

/** Begin a restore in this new object: nothing is the Project's until the commit. */
async function start(
  storage: DurableObjectStorage,
  s: RestoreStart,
  list: readonly Migration[],
): Promise<{ readonly id: string }> {
  const { sql } = storage;
  const { number } = projectOf(s.manifest);
  const restoring: Restoring = {
    id: s.id,
    owner: s.owner,
    number,
    manifest: null,
    ...shapeOf(s.manifest, list),
  };
  const id = crypto.randomUUID();
  const until = Date.now() + KEEP_MS;
  storage.transactionSync(() => {
    ProjectsRestoreSql.createStaging(sql, id, JSON.stringify(restoring), until);
  });
  await wakeBy(storage, until);
  return { id };
}

// ---- ids ----

interface Maps {
  readonly person: (id: number) =>
    | {
        readonly target: number;
        readonly login: string;
        readonly live: boolean;
      }
    | undefined;
  readonly repo: (id: number) => number | undefined;
  readonly team: (id: number) => number | undefined;
}

function mapsOf(sql: SqlStorage): Maps {
  const people = new Map(
    ProjectsRestoreSql.selectPeople(sql).map((p) => [p.source, p]),
  );
  const repos = new Map(
    ProjectsRestoreSql.selectRepos(sql).map((r) => [r.source, r.target]),
  );
  const teams = new Map(
    ProjectsRestoreSql.selectTeams(sql).map((t) => [t.source, t.target]),
  );
  return {
    person: (id) => people.get(id),
    repo: (id) => repos.get(id),
    team: (id) => teams.get(id),
  };
}

/** A person as JSON keeps one, as this instance knows them: the ghost when it doesn't. */
function personHere(maps: Maps, v: unknown): unknown {
  if (!isObject(v)) return v;
  const here = typeof v.id === "number" ? maps.person(v.id) : undefined;
  return here === undefined
    ? { ...v, id: GHOST_ID, login: "ghost" }
    : { ...v, id: here.target, login: here.login };
}

const repoHere = (maps: Maps, id: number): number =>
  maps.repo(id) ?? ELSEWHERE + id;

/** An item's facts: its repository, and everyone in them. */
function factsHere(maps: Maps, text: string): string {
  const facts: unknown = JSON.parse(text);
  if (!isObject(facts)) return text;
  const out: Record<string, unknown> = { ...facts };
  if (typeof facts.repoId === "number")
    out.repoId = repoHere(maps, facts.repoId);
  if ("author" in facts) out.author = personHere(maps, facts.author);
  if (Array.isArray(facts.assignees))
    out.assignees = facts.assignees.map((a: unknown) => personHere(maps, a));
  return JSON.stringify(out);
}

/** One row as this instance has it; undefined for one that doesn't come across. */
function rowHere(
  maps: Maps,
  to: Restoring,
  table: string,
  columns: readonly string[],
  row: readonly unknown[],
): readonly unknown[] | undefined {
  const is = Object.fromEntries(columns.map((c, i) => [c, row[i]]));
  const set: Record<string, unknown> = {};
  if (typeof is["creator"] === "string")
    set["creator"] = JSON.stringify(
      personHere(maps, JSON.parse(is["creator"]) as unknown),
    );
  if (table === "project") {
    set["id"] = to.id;
    set["owner_id"] = to.owner.id;
    set["owner_login"] = to.owner.login;
    set["owner_type"] = to.owner.type;
    set["number"] = to.number;
    set["public"] = 0;
  } else if (table === "items") {
    if (typeof is["repo_id"] === "number")
      set["repo_id"] = repoHere(maps, is["repo_id"]);
    if (typeof is["facts"] === "string")
      set["facts"] = factsHere(maps, is["facts"]);
  } else if (table === "collaborators") {
    const id = is["account_id"];
    const who = typeof id === "number" ? maps.person(id) : undefined;
    // Nobody here by that login: no role is given.
    if (who === undefined || who.target === GHOST_ID || !who.live)
      return undefined;
    set["account_id"] = who.target;
    set["login"] = who.login;
  } else if (table === "team_collaborators") {
    // Its organization's team of the same slug here; none, or a Project a person owns, gives no role.
    const team =
      typeof is["team_id"] === "number" ? maps.team(is["team_id"]) : undefined;
    if (team === undefined || to.owner.type !== "Organization")
      return undefined;
    set["team_id"] = team;
  } else if (table === "auto_adds") {
    // An auto-add takes a repository's new issues: one whose repository didn't come back has
    // nothing to take from. Who set it up is the ghost when nobody here is them.
    const repo =
      typeof is["repo_id"] === "number" ? maps.repo(is["repo_id"]) : undefined;
    if (repo === undefined) return undefined;
    set["repo_id"] = repo;
    const by =
      typeof is["by_id"] === "number" ? maps.person(is["by_id"]) : undefined;
    set["by_id"] = by?.target ?? GHOST_ID;
    set["by_login"] = by?.login ?? "ghost";
  }
  return columns.map((c, i) => (c in set ? set[c] : row[i]));
}

/**
 * Stage a page of `people` (the directory, 3), of `repositories` (the directory, 1), of `teams` (the
 * owner's Tenant, 1: each team by its slug there) or of one of the Project's tables. A `repositories` row is one the client restored, by the name it has here.
 * That it did is the client's word: nothing here can tell a repository this restore put back from
 * another of the same name, whose issues the Project's items would then show. So a caller sends only
 * the ones it restored (scripts/backup-projects.ts), and only a site administrator can call this.
 */
async function rows(
  env: Env,
  directory: Reads,
  storage: DurableObjectStorage,
  id: string,
  table: string,
  columns: readonly string[],
  page: readonly (readonly unknown[])[],
): Promise<{
  readonly staged: number;
  /** People or repositories, by a login or name the page gives, that aren't here (#475). */
  readonly unfound?: number | undefined;
}> {
  const { sql } = storage;
  const to = restoringOf(sql, id);
  if (!to.tables.includes(table))
    return invalid(404, "no such table in this restore's manifest");
  // Once its commit begins, a page could be for a table whose turn is past, and never go in.
  if (ProjectsRestoreSql.phaseOf(sql) !== "staged")
    return invalid(409, "this restore's commit has begun");
  const most =
    table === REPOSITORIES
      ? MAX_LOOKUP
      : table === TEAMS
        ? MAX_TEAMS_NAMED
        : PAGE_ROWS * 2;
  if (page.length > most)
    return invalid(400, `a page of ${table} is at most ${String(most)} rows`);
  const cell = (row: readonly unknown[], c: string): unknown =>
    row[columns.indexOf(c)];
  if (table === PEOPLE) {
    const asked = page.flatMap((r) => {
      const source = cell(r, "id");
      const login = cell(r, "login");
      return typeof source === "number" && typeof login === "string"
        ? [{ source, login: login.toLowerCase() }]
        : [];
    });
    if (asked.length === 0) return { staged: 0 };
    const port = directoryPort(env, directory);
    const logins = asked.map((a) => a.login);
    // Retired agents too: an item's history names whoever acted.
    const [all, live] = await Promise.all([
      port.ids(logins, "retired-too"),
      port.ids(logins),
    ]);
    const named = await port.logins([...new Set(all.values())]);
    return storage.transactionSync(() => {
      let staged = 0;
      let unfound = 0;
      for (const { source, login } of asked) {
        const target = all.get(login);
        if (target === undefined) {
          unfound++;
          continue;
        }
        ProjectsRestoreSql.putPerson(sql, {
          source,
          target,
          login: named.get(target) ?? login,
          live: live.has(login),
        });
        staged++;
      }
      return { staged, unfound };
    });
  }
  if (table === REPOSITORIES) {
    const asked = page.flatMap((r) => {
      const source = cell(r, "id");
      const full = cell(r, "full_name");
      const [owner, name, more] =
        typeof full === "string" ? full.split("/") : [];
      return typeof source === "number" &&
        owner !== undefined &&
        name !== undefined &&
        more === undefined
        ? [{ source, owner, name, linked: cell(r, "linked") === 1 }]
        : [];
    });
    const found = await reposByNames(directory, asked);
    return storage.transactionSync(() => {
      let staged = 0;
      let unfound = 0;
      asked.forEach((a, i) => {
        const repo = found[i];
        // An old name's repository isn't the one restored under it.
        if (repo === undefined || repo.redirected) {
          unfound++;
          return;
        }
        ProjectsRestoreSql.putRepo(sql, {
          source: a.source,
          target: repo.id,
          linked: a.linked,
        });
        staged++;
      });
      return { staged, unfound };
    });
  }
  if (table === TEAMS) {
    const asked = page.flatMap((r) => {
      const source = cell(r, "id");
      const slug = cell(r, "slug");
      return typeof source === "number" && typeof slug === "string"
        ? [{ source, slug }]
        : [];
    });
    // A team deleted before the export has no slug: it's counted with those that aren't here.
    const nameless = page.length - asked.length;
    // A person's Project has no teams: none of them is anyone's here.
    if (to.owner.type !== "Organization" || asked.length === 0)
      return { staged: 0, unfound: page.length };
    const found = new Map(
      (
        await teamsNamed(env, to.owner.id, {
          slugs: asked.map((a) => a.slug),
        })
      ).map((t) => [t.slug, t.teamId]),
    );
    return storage.transactionSync(() => {
      let staged = 0;
      let unfound = nameless;
      for (const a of asked) {
        const target = found.get(a.slug);
        if (target === undefined) {
          unfound++;
          continue;
        }
        ProjectsRestoreSql.putTeam(sql, a.source, target);
        staged++;
      }
      return { staged, unfound };
    });
  }
  return storage.transactionSync(() => {
    const maps = mapsOf(sql);
    const kept = page.flatMap((r) => {
      const row =
        table === SEQUENCES ? r : rowHere(maps, to, table, columns, r);
      return row === undefined ? [] : [row];
    });
    RestoreSql.insertRows(sql, table, columns, kept);
    return { staged: kept.length };
  });
}

/** What a restored repository is told: the issues and pulls that are items here, and their Status. */
interface RestoredItems {
  readonly items: readonly {
    readonly number: number;
    readonly itemId: number;
    readonly status: Projects.ItemStatus;
  }[];
}

/** What one call of the commit may write: as a repository's (export/restore-ops.ts CALL). */
const CALL: RestoreSql.Budget = { rows: 2_000, bytes: 4 << 20 };

/**
 * One bounded step of making the staged rows the Project, recorded in its audit log as the
 * administrator's; the client asks until it's done. The first builds the object at the export's
 * migrations, empty. Each after puts in at most CALL's rows, a table after the tables it references
 * and item_values after the fields, options and iterations they name: a value whose field, option or
 * iteration the export doesn't have is left out, as it was going when the export was taken, and a
 * multi-select's keeps the options the export has. The last
 * counts the items, drops the staging, brings the object up to this githost's migrations and writes
 * the directory's row (4). Until then the object's schema is held (lib's Schema `held`), so nothing else
 * reads or migrates it. Answers the repositories still to be told (repository()), by id here, once done. Safe
 * to repeat: the rows go in once.
 */
async function commit(
  directory: Reads,
  storage: DurableObjectStorage,
  id: string,
  params: {
    readonly actor: Audit.Actor;
    /** Every migration the object takes, the audit log's first. */
    readonly list: readonly Migration[];
    readonly auditList: readonly Migration[];
    readonly build: () => void;
  },
): Promise<{
  readonly done: boolean;
  readonly rows: number;
  readonly repositories: number[];
}> {
  const { sql } = storage;
  const now = Date.now();
  const step = storage.transactionSync((): { done: boolean; rows: number } => {
    const to = restoringOf(sql, id);
    // Committed already: asked again, it's only the directory's row that may be behind.
    if (!ProjectsRestoreSql.staging(sql)) return { done: true, rows: 0 };
    if (ProjectsRestoreSql.phaseOf(sql) === "staged") {
      // The export's githost's tables, the audit log's among them whatever it had: it records this.
      const had = new Set(to.migrations);
      applyAspectMigrations(storage, [
        ...params.auditList,
        ...params.list.filter(
          (m) =>
            !params.auditList.includes(m) &&
            had.has(m.aspect + "/" + String(m.version)),
        ),
      ]);
      ProjectsRestoreSql.setPhase(sql, "rows");
      return { done: false, rows: 0 };
    }
    const tables = RestoreSql.restoredTables({
      tables: to.tables
        .filter((t) => t !== REPOSITORIES && t !== TEAMS)
        .map((name) => ({ name, ids: {} })),
    });
    const ordered = RestoreSql.insertOrder(sql, tables);
    const order = [
      ...ordered.filter((t) => t !== VALUES),
      ...ordered.filter((t) => t === VALUES),
    ];
    return ProjectsAudit.act(
      storage,
      {
        actor: params.actor,
        ownerId: to.owner.id,
        now,
        from: { act: null, why: "restored" },
      },
      () => {
        const out = RestoreSql.moveSome(sql, order, CALL, (t, cols, vals) =>
          t === VALUES ? valueHere(sql, cols, vals) : vals,
        );
        if (out.dangling !== undefined)
          return invalid(
            409,
            `a row of ${out.dangling} names one the export doesn't have`,
          );
        if (out.left) return { done: false, rows: out.moved };
        if (ProjectsSql.selectProject(sql) === undefined)
          return invalid(409, "the export has no Project row");
        // The export brought its counts, and its items went in through the triggers that count them
        // too: set them from the items (at most MAX_ITEMS).
        ProjectsSql.recountItems(sql);
        ProjectsRestoreSql.dropRows(sql);
        ProjectsRestoreSql.setPhase(sql, "done");
        return { done: true, rows: out.moved };
      },
    );
  });
  if (!step.done) return { ...step, repositories: [] };
  // This githost's own from here, as any object comes on its next start.
  params.build();
  await tellDirectory(directory, sql);
  return {
    done: true,
    rows: step.rows,
    repositories: ProjectsRestoreSql.selectRepos(sql).map((r) => r.target),
  };
}

const VALUES = "item_values";

/**
 * An item's value as this Project takes it: undefined when its field, option or iteration isn't here,
 * as an export may have been taken while they were going a page at a time. A multi-select's keeps the
 * options that are here, and goes when none is. Its keys' rows, by index.
 */
function valueHere(
  sql: SqlStorage,
  cols: readonly string[],
  vals: readonly SqlStorageValue[],
): readonly SqlStorageValue[] | undefined {
  const at = cols.indexOf("text");
  const field = vals[cols.indexOf("field_id")];
  const kind = vals[cols.indexOf("kind")];
  const text = vals[at];
  const has = (query: string, ...args: SqlStorageValue[]): boolean =>
    sql.exec(query, ...args).toArray().length > 0;
  if (
    field === undefined ||
    !has("SELECT 1 FROM fields WHERE field_id = ?", field)
  )
    return undefined;
  const option = (id: SqlStorageValue): boolean =>
    has(
      "SELECT 1 FROM field_options WHERE field_id = ? AND option_id = ?",
      field,
      id,
    );
  if (kind === "option") return option(text ?? null) ? vals : undefined;
  if (kind === "options") {
    if (typeof text !== "string") return undefined;
    const held = (JSON.parse(text) as string[]).filter(option);
    return held.length === 0
      ? undefined
      : vals.map((v, i) => (i === at ? JSON.stringify(held) : v));
  }
  if (kind === "iteration")
    return has(
      "SELECT 1 FROM field_iterations WHERE field_id = ? AND iteration_id = ?",
      field,
      text ?? null,
    )
      ? vals
      : undefined;
  return vals;
}

/**
 * Whether a restore's commit is underway here: begun and not done. Then the object holds the export's
 * tables, partly filled, and isn't a Project yet (projects-domain.ts's Schema `held`).
 */
const committing = (sql: SqlStorage): boolean =>
  ProjectsRestoreSql.phaseOf(sql) === "rows";

/** The directory's row as the Project now is: what lists show of it, its counts, its status and its teams (4). */
async function tellDirectory(directory: Reads, sql: SqlStorage): Promise<void> {
  const p = ProjectsSql.selectProject(sql) ?? noSuchRestore();
  const w = directoryWriter(directory);
  await DirectoryProjects.setProject(
    w,
    p.id,
    {
      title: p.title,
      public: p.public,
      closed: p.closedAt !== null,
      shortDescription: p.shortDescription ?? undefined,
      readme: p.readme ?? undefined,
      template: p.template,
    },
    p.updatedAt,
  );
  await DirectoryProjects.setCounts(w, p.id, {
    items: ProjectsSql.countOpenItems(sql),
    fields: ProjectsSql.countFields(sql),
  });
  await DirectoryProjects.setStatus(
    w,
    p.id,
    ProjectsSql.newestStatus(sql),
    p.updatedAt,
  );
  // A team's page lists the Projects that give it a role.
  if (hasTable(sql, "team_collaborators"))
    await DirectoryProjects.setTeams(
      w,
      p.id,
      p.ownerId,
      ProjectsSql.selectTeamCollaborators(sql),
    );
}

/**
 * One restored repository: told its issues that are items here, so it tells this Project when they
 * change, and linked to the Project again if it was. The Repo (1), the directory (1). Safe to repeat.
 */
async function repository(
  env: Env,
  directory: Reads,
  storage: DurableObjectStorage,
  id: string,
  repoId: number,
): Promise<void> {
  const { sql } = storage;
  restoringOf(sql, id);
  const project =
    (hasTable(sql, "project") ? ProjectsSql.selectProject(sql) : undefined) ??
    invalid(409, "commit the restore first");
  const linked = ProjectsRestoreSql.selectLinked(sql, repoId);
  if (linked === undefined)
    return invalid(404, "no such repository in this restore");
  await ProjectItemsClient.restored(
    {
      RepoDomain: env.RepoDomain,
      token: await mintRepoSeal(env.SERVICE_KEYS, {
        sub: {
          kind: "service",
          purpose: "project-restored",
          anonymous: true,
        },
        rid: crypto.randomUUID(),
      }),
    },
    repoId,
    project.id,
    {
      items: ProjectsRestoreSql.selectItemsOf(sql, repoId),
      // Mapped to this repository by the restore's rows (rowHere); one left out isn't here.
      autoAdd: ProjectsSql.selectAutoAdds(sql).some(
        (a) => a.repoId === repoId && a.enabled,
      ),
    },
  );
  if (linked)
    await DirectoryProjects.setLink(
      directoryWriter(directory),
      project.id,
      repoId,
      true,
    );
}

/**
 * End restore `id`: what it staged goes, and for one never committed, its number in the directory (1)
 * and the whole object.
 */
async function drop(
  directory: Reads,
  storage: DurableObjectStorage,
  id: string,
  built: boolean,
): Promise<void> {
  const found = selectRestore(storage.sql, id);
  if (found === undefined) return;
  if (built) {
    storage.transactionSync(() => {
      ProjectsRestoreSql.dropStaging(storage.sql);
    });
    return;
  }
  await DirectoryProjects.releaseProject(
    directoryWriter(directory),
    found.restoring.id,
  );
  await storage.deleteAlarm();
  await storage.deleteAll();
}

/** The alarm's: a restore a day old ends as drop() ends it; a younger one is looked at again then. */
async function expire(
  directory: Reads,
  storage: DurableObjectStorage,
  built: boolean,
): Promise<void> {
  const { sql } = storage;
  const open = ProjectsRestoreSql.selectRestore(sql);
  if (open === undefined) return;
  if (open.until > Date.now()) return wakeBy(storage, open.until);
  await drop(directory, storage, open.id, built);
}

/** RepoService's POST body for this object (projects-service.ts). */
function parseStart(v: unknown): RestoreStart {
  const owner = isObject(v) ? v.owner : undefined;
  if (
    !isObject(v) ||
    !isObject(owner) ||
    typeof v.id !== "number" ||
    typeof owner.id !== "number" ||
    typeof owner.login !== "string" ||
    (owner.type !== "User" && owner.type !== "Organization")
  )
    return invalid(400, "a restore starts with {id, owner, manifest}");
  return {
    id: v.id,
    owner: { id: owner.id, login: owner.login, type: owner.type },
    manifest: v.manifest,
  };
}

/** A page of rows: {columns, rows}. */
function parseRows(v: unknown): {
  readonly columns: string[];
  readonly rows: (readonly unknown[])[];
} {
  const isRows = (x: unknown): x is (readonly unknown[])[] =>
    Array.isArray(x) && x.every((r) => Array.isArray(r));
  if (!isObject(v) || !isStrings(v.columns) || !isRows(v.rows))
    return invalid(400, "a page is {columns, rows}");
  return { columns: v.columns, rows: v.rows };
}

export type { RestoreStart, RestoredItems, RestoredOwner };
export {
  commit,
  committing,
  drop,
  expire,
  parseRows,
  parseStart,
  projectOf,
  repository,
  rows,
  selectRestore,
  start,
};
