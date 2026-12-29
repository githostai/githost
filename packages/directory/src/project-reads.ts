// GitHub's Projects in the directory, read (anyone's; projects.ts writes them) (migrations/directory/): which Project an owner's
// number names, an owner's and a repository's Projects by title, and the numbers given. The Project's
// own object (repo's ProjectDomain, `p<id>`) is the one writer, and decides access: these rows say
// only where a Project is and what it's called, so a list shows what the Project lets the caller see
// once the caller opens it.
import { batch, query, type Query, type Reads } from "./d1.ts";
import type { DeletedCursor } from "./read.ts";

/** Where a Project stands, as its newest status update says (GitHub's ProjectV2StatusUpdateStatus). */
export type ProjectStatus =
  | "ON_TRACK"
  | "AT_RISK"
  | "OFF_TRACK"
  | "INACTIVE"
  | "COMPLETE";

/** A Project as the directory names it. */
export interface DirectoryProject {
  readonly id: number;
  readonly ownerId: number;
  readonly ownerLogin: string;
  readonly ownerType: "User" | "Organization";
  readonly number: number;
  readonly title: string;
  readonly public: boolean;
  readonly closed: boolean;
  /** An organization's template. */
  readonly template: boolean;
  readonly shortDescription: string | undefined;
  readonly readme: string | undefined;
  /** Its items not archived, and its fields. */
  readonly items: number;
  readonly fields: number;
  /** Its newest status update's status and target date (YYYY-MM-DD); undefined where it gives none. */
  readonly status: ProjectStatus | undefined;
  readonly targetDate: string | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** The login of the agent that made it; undefined where a person did. */
  readonly makerLogin: string | undefined;
}

interface ProjectRow {
  id: number;
  owner_id: number;
  login: string;
  type: "User" | "Organization";
  number: number;
  title: string;
  public: number;
  closed: number;
  template: number;
  short_description: string | null;
  readme: string | null;
  items: number;
  fields: number;
  status: ProjectStatus | null;
  target_date: string | null;
  created_at: number;
  updated_at: number;
  maker_login: string | null;
}

/** The login of the agent `of`'s maker_id names: read only where an agent made it. */
const makerLogin = (of: string): string =>
  "(SELECT mo.login || '/' || mg.name FROM agents mg JOIN accounts mo ON mo.id = mg.owner_id WHERE mg.id = " +
  of +
  ".maker_id) AS maker_login";

const COLUMNS =
  "p.id, p.owner_id, a.login, a.type, p.number, p.title, p.public, p.closed, p.template, p.short_description, p.readme, p.items, p.fields, p.status, p.target_date, p.created_at, p.updated_at, " +
  makerLogin("p");

const project = (r: ProjectRow): DirectoryProject => ({
  id: r.id,
  ownerId: r.owner_id,
  ownerLogin: r.login,
  ownerType: r.type,
  number: r.number,
  title: r.title,
  public: r.public === 1,
  closed: r.closed === 1,
  template: r.template === 1,
  shortDescription: r.short_description ?? undefined,
  readme: r.readme ?? undefined,
  items: r.items,
  fields: r.fields,
  status: r.status ?? undefined,
  targetDate: r.target_date ?? undefined,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  makerLogin: r.maker_login ?? undefined,
});

/** The most of an owner's or a repository's Projects one page lists (GitHub's `first` ≤ 100). */
export const MAX_PROJECTS_PAGE = 100;

/** The Project an owner's login and number name. */
export function projectByNumberQuery(
  ownerLogin: string,
  number: number,
): Query<ProjectRow[]> {
  return {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM accounts a JOIN projects p ON p.owner_id = a.id WHERE a.login_lc = ? AND p.number = ?",
    params: [ownerLogin.toLowerCase(), number],
  };
}

/** The Project an owner's login and number name, or undefined. One subrequest. */
export async function projectByNumber(
  r: Reads,
  ownerLogin: string,
  number: number,
): Promise<DirectoryProject | undefined> {
  const [row] = await query(r, projectByNumberQuery(ownerLogin, number));
  return row === undefined ? undefined : project(row);
}

/** A Project as a file names it: its owner's login and its number. */
export interface ProjectName {
  readonly owner: string;
  readonly number: number;
}

/** The most Projects one projectsNamed asks for. */
const MAX_NAMED = 20;

/** The Projects `names` name that a list may show `seen`, in that order; one not there is left out. One subrequest. */
export async function projectsNamed(
  r: Reads,
  names: readonly ProjectName[],
  seen: ProjectsSeen,
): Promise<readonly DirectoryProject[]> {
  if (names.length === 0) return [];
  if (names.length > MAX_NAMED)
    throw new Error("projectsNamed takes at most " + String(MAX_NAMED));
  const rows = await query<ProjectRow>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM accounts a JOIN projects p ON p.owner_id = a.id WHERE (" +
      names.map(() => "(a.login_lc = ? AND p.number = ?)").join(" OR ") +
      ") AND " +
      VISIBLE,
    params: [
      ...names.flatMap((n) => [n.owner.toLowerCase(), n.number]),
      ...visibleParams(seen),
    ],
  });
  const at = (owner: string, number: number): string =>
    owner.toLowerCase() + "/" + String(number);
  const found = new Map(rows.map((row) => [at(row.login, row.number), row]));
  return [...new Set(names.map((n) => at(n.owner, n.number)))].flatMap((n) => {
    const row = found.get(n);
    return row === undefined ? [] : [project(row)];
  });
}

/** The Project by its id, or undefined. One subrequest. */
export async function projectById(
  r: Reads,
  id: number,
): Promise<DirectoryProject | undefined> {
  const [row] = await query<ProjectRow>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM projects p JOIN accounts a ON a.id = p.owner_id WHERE p.id = ?",
    params: [id],
  });
  return row === undefined ? undefined : project(row);
}

/**
 * An owner's Projects past number `after`, in order, whatever their state, deleted ones still kept for a
 * restore included: at most `limit`, by the indexes of their numbers. One subrequest.
 */
export async function projectsOwnedAfter(
  r: Reads,
  ownerId: number,
  after: number,
  limit: number,
): Promise<readonly { readonly id: number; readonly number: number }[]> {
  return query<{ id: number; number: number }>(r, {
    sql:
      "SELECT id, number FROM projects WHERE owner_id = ?1 AND number > ?2" +
      " UNION ALL SELECT id, number FROM deleted_projects WHERE owner_id = ?1 AND number > ?2" +
      " ORDER BY number LIMIT ?3",
    params: [ownerId, after, Math.min(limit, MAX_PROJECTS_PAGE)],
  });
}

/** A deleted Project, still kept for a restore. */
export interface DeletedProject {
  readonly id: number;
  readonly ownerId: number;
  readonly number: number;
  readonly title: string;
  readonly createdAt: number;
  /** When it was deleted: restorable until this plus the window (lib RESTORE_WINDOW_MS). */
  readonly deletedAt: number;
  /** Who deleted it, and their login as it is now; null once nobody has that account. */
  readonly deletedBy: number;
  readonly deletedByLogin: string | null;
  /** The login of the agent that made it; undefined where a person did. */
  readonly makerLogin: string | undefined;
}

/** An owner's deleted Projects, a page. */
export interface DeletedProjectsPage {
  readonly items: readonly DeletedProject[];
  readonly next: DeletedCursor | undefined;
}

/**
 * An owner's deleted Projects, newest deletion first, before `before`, `skip` of them passed over. These
 * titles are in no other list: whoever calls this shows them only to the owner, or an organization's
 * owners. One subrequest.
 */
export async function deletedProjects(
  r: Reads,
  ownerId: number,
  before: DeletedCursor | undefined,
  limit: number,
  skip = 0,
): Promise<DeletedProjectsPage> {
  const n = Math.min(limit, MAX_PROJECTS_PAGE);
  const at = before?.at ?? Number.MAX_SAFE_INTEGER;
  const id = before?.id ?? Number.MAX_SAFE_INTEGER;
  const rows = await query<{
    id: number;
    number: number;
    title: string;
    created_at: number;
    deleted_at: number;
    deleted_by: number;
    deleted_by_login: string | null;
    maker_login: string | null;
  }>(r, {
    sql:
      // Whoever deleted it may be an agent, which accounts never holds: its login is its owner's and its name.
      "SELECT d.id, d.number, d.title, d.created_at, d.deleted_at, d.deleted_by," +
      " coalesce(a.login, go.login || '/' || g.name) AS deleted_by_login, " +
      makerLogin("d") +
      " FROM deleted_projects d LEFT JOIN accounts a ON a.id = d.deleted_by" +
      " LEFT JOIN agents g ON g.id = d.deleted_by LEFT JOIN accounts go ON go.id = g.owner_id" +
      " WHERE d.owner_id = ? AND (d.deleted_at < ? OR (d.deleted_at = ? AND d.id < ?))" +
      " ORDER BY d.deleted_at DESC, d.id DESC LIMIT ? OFFSET ?",
    params: [ownerId, at, at, id, n + 1, skip],
  });
  const items = rows.slice(0, n).map((x) => ({
    id: x.id,
    ownerId,
    number: x.number,
    title: x.title,
    createdAt: x.created_at,
    deletedAt: x.deleted_at,
    deletedBy: x.deleted_by,
    deletedByLogin: x.deleted_by_login,
    makerLogin: x.maker_login ?? undefined,
  }));
  const last = items.at(-1);
  return {
    items,
    next:
      rows.length > n && last !== undefined
        ? { at: last.deletedAt, id: last.id }
        : undefined,
  };
}

/**
 * The id of the deleted Project `login`'s number `number` named, while it's kept: for the page at its old
 * address, which asks the Project itself whether the caller may hear of it. One subrequest.
 */
export async function deletedProjectId(
  r: Reads,
  login: string,
  number: number,
): Promise<number | undefined> {
  const [row] = await query<{ id: number }>(r, {
    sql:
      "SELECT d.id FROM accounts a JOIN deleted_projects d ON d.owner_id = a.id" +
      " WHERE a.login_lc = ? AND d.number = ?",
    params: [login.toLowerCase(), number],
  });
  return row?.id;
}

/**
 * Projects by id, at most MAX_PROJECTS_PAGE, as a query to batch: their ids and titles, deleted ones still kept
 * for a restore included, since an audit log names what was deleted.
 */
export function projectTitlesQuery(
  ids: readonly number[],
): Query<{ id: number; title: string }[]> {
  if (ids.length > MAX_PROJECTS_PAGE)
    throw new Error(
      "projectTitlesQuery takes at most " + String(MAX_PROJECTS_PAGE),
    );
  return {
    sql:
      "SELECT id, title FROM projects WHERE id IN (SELECT value FROM json_each(?1))" +
      " UNION ALL SELECT id, title FROM deleted_projects WHERE id IN (SELECT value FROM json_each(?1))",
    params: [JSON.stringify(ids)],
  };
}

/** Of `ids` (at most MAX_PROJECTS_PAGE), the Projects a list may show `seen`, by id. One subrequest. */
export async function projectsByIds(
  r: Reads,
  ids: readonly number[],
  seen: ProjectsSeen,
): Promise<ReadonlyMap<number, DirectoryProject>> {
  if (ids.length === 0) return new Map();
  if (ids.length > MAX_PROJECTS_PAGE)
    throw new Error("projectsByIds takes at most " + String(MAX_PROJECTS_PAGE));
  const rows = await query<ProjectRow>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM projects p JOIN accounts a ON a.id = p.owner_id" +
      " WHERE p.id IN (SELECT value FROM json_each(?)) AND " +
      VISIBLE,
    params: [JSON.stringify(ids), ...visibleParams(seen)],
  });
  return new Map(rows.map((row) => [row.id, project(row)]));
}

/** One of a team's Projects, with the role the team holds on it. */
export interface TeamProject {
  readonly project: DirectoryProject;
  readonly role: string;
}

/**
 * The Projects an organization's team is given a role on (project_teams) that a list may show `seen`, oldest first, a page of at
 * most `limit` (≤ MAX_PROJECTS_PAGE) after the Project id `after`. Read along the key, so a page
 * reads its own rows however many Projects the team has. One subrequest.
 */
export async function teamProjects(
  r: Reads,
  ownerId: number,
  teamId: number,
  seen: ProjectsSeen,
  page: { readonly after: number; readonly limit: number },
): Promise<{ readonly rows: readonly TeamProject[]; readonly more: boolean }> {
  const limit = Math.min(Math.max(page.limit, 1), MAX_PROJECTS_PAGE);
  const rows = await query<ProjectRow & { readonly team_role: string }>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      ", t.role AS team_role FROM project_teams t JOIN projects p ON p.id = t.project_id" +
      " JOIN accounts a ON a.id = p.owner_id" +
      " WHERE t.owner_id = ? AND t.team_id = ? AND t.project_id > ? AND " +
      VISIBLE +
      " ORDER BY t.project_id LIMIT ?",
    params: [ownerId, teamId, page.after, ...visibleParams(seen), limit + 1],
  });
  return {
    rows: rows
      .slice(0, limit)
      .map((row) => ({ project: project(row), role: row.team_role })),
    more: rows.length > limit,
  };
}

/** The repositories a Project is linked to, by id (linkProjectV2ToRepository). One subrequest. */
export async function linkedRepos(
  r: Reads,
  projectId: number,
): Promise<number[]> {
  const rows = await query<{ repo_id: number }>(r, {
    sql: "SELECT repo_id FROM project_links WHERE project_id = ? ORDER BY repo_id",
    params: [projectId],
  });
  return rows.map((row) => row.repo_id);
}

const like = (q: string): string =>
  "%" + q.toLowerCase().replace(/[\\%_]/g, (c) => "\\" + c) + "%";

/** Who is asking, for which Projects a list may show them: the public ones, and some private. */
export interface ProjectsSeen {
  /** The viewer's account; undefined for a stranger. Their own private Projects show. */
  readonly viewerId: number | undefined;
  /** The owner whose list it is, where the viewer isn't outside it; undefined where they are, or for a stranger. */
  readonly insideOf: InsideOwner | undefined;
  /**
   * Whom that owner's Projects may name, inside it or not: each that gives them a role shows. It says nothing of
   * being inside, so it opens no other Project to somebody outside. Undefined where no role by name counts.
   */
  readonly named: NamedAt | undefined;
}

/** What an owner's private Projects a list shows somebody inside it, by what its Tenant says of them. */
export interface InsideOwner {
  readonly ownerId: number;
  /** Every one: they own it, or read all of it. A member sees those open to members, and those they're given. */
  readonly all: boolean;
  /** The organization's teams they're in: a Project that gives one of these a role shows. */
  readonly teams: readonly number[];
}

/** An account a Project of `ownerId`'s may name, and since when: a role given then or before counts no more. */
export interface NamedAt {
  readonly ownerId: number;
  readonly accountId: number;
  readonly since: number;
}

/** An owner's Tenant's answer about the caller (apps/repo's GET /projects/standing), as a list reads it. */
export interface StandingWord {
  readonly standing: string;
  readonly teams: readonly number[];
  readonly named: { readonly accountId: number; readonly since: number } | null;
}

/** What `ownerId`'s Projects a list shows the caller, by its Tenant's `word`. `viewerId`: as ProjectsSeen has it. */
export const seenAt = (
  viewerId: number | undefined,
  ownerId: number,
  word: StandingWord,
): ProjectsSeen => ({
  viewerId,
  insideOf:
    word.standing === "outside"
      ? undefined
      : {
          ownerId,
          all: word.standing === "owner" || word.standing === "owner-reader",
          teams: word.teams,
        },
  named: word.named === null ? undefined : { ownerId, ...word.named },
});

/** What a list shows whoever no owner's Tenant is asked about: the public ones, and `viewerId`'s own. */
export const seenAlone = (viewerId: number | undefined): ProjectsSeen => ({
  viewerId,
  insideOf: undefined,
  named: undefined,
});

/** The Projects somebody was given a role on, themselves or through a team: for an IN, which takes one named twice once. */
const GIVEN =
  "SELECT project_id FROM project_teams WHERE owner_id = ? AND team_id IN (SELECT value FROM json_each(?))" +
  " UNION ALL SELECT project_id FROM project_people WHERE account_id = ? AND owner_id = ? AND given_at > ?";

const givenParams = ({
  insideOf,
  named,
}: ProjectsSeen): readonly (string | number | null)[] => [
  insideOf?.ownerId ?? null,
  JSON.stringify(insideOf?.teams ?? []),
  named?.accountId ?? null,
  named?.ownerId ?? null,
  named?.since ?? null,
];

/**
 * The Projects `p` a list may show `seen`, for every list there is: public ones, the viewer's own, of the owner
 * they're inside, all of them to its owners and to a member those its members read, and whichever they're given,
 * inside or not. One the directory was never told about (members_read NULL) isn't shown to a member. The Project
 * decides who opens it; this only lists.
 */
const VISIBLE =
  "(p.public = 1 OR p.owner_id = ? OR (p.owner_id = ? AND (? = 1 OR p.members_read = 1)) OR p.id IN (" +
  GIVEN +
  "))";

const visibleParams = (
  seen: ProjectsSeen,
): readonly (string | number | null)[] => [
  seen.viewerId ?? null,
  seen.insideOf?.ownerId ?? null,
  seen.insideOf?.all === true ? 1 : 0,
  ...givenParams(seen),
];

/**
 * Which way a list of Projects goes: GitHub's `sort:` qualifiers (`title-asc`, `updated-desc`, …),
 * and GraphQL's `ProjectV2Order` (NUMBER, TITLE, CREATED_AT, UPDATED_AT).
 */
export interface ListSort {
  readonly by: "updated" | "created" | "title" | "number";
  readonly dir: "asc" | "desc";
}

/** GitHub's default for a list of Projects: recently updated first. */
export const RECENTLY_UPDATED: ListSort = { by: "updated", dir: "desc" };

/** GitHub's API's default for `projectsV2` (ProjectV2Order): newest number first. */
export const NEWEST_NUMBER: ListSort = { by: "number", dir: "desc" };

/** Whose Projects a list holds: an owner's, or those linked to a repository. */
export type ListScope =
  | { readonly owner: number; readonly repo?: undefined }
  | { readonly repo: number; readonly owner?: undefined };

/** A list of Projects: open, closed or both, titles holding `query`, in `sort`'s order. */
export interface ListQuery {
  /** Words the title must hold, without regard to case; "" for any. */
  readonly query: string;
  /**
   * The closed ones (`is:closed`) or the open ones (`is:open`), as the web's lists show one or the
   * other; undefined for both in one order, as the API's lists have them.
   */
  readonly closed: boolean | undefined;
  /** Only public (`is:public`) or only private (`is:private`) ones; undefined for both. */
  readonly visibility?: "public" | "private" | undefined;
  /** Only templates (`is:template`). */
  readonly template?: boolean | undefined;
  /** RECENTLY_UPDATED when undefined. */
  readonly sort?: ListSort | undefined;
  /** How many, ≤ MAX_PROJECTS_PAGE. */
  readonly first: number;
  /**
   * The id of the last row of the page before, or undefined for the first. The page goes on from
   * that row's place in the order (its sort key, then its id), read in the same query.
   */
  readonly after: number | undefined;
}

const IS = /(^|\s)is:(open|closed|public|private|template)(?=\s|$)/gi;

/**
 * A search of Projects as GitHub's `projectsV2(query:)`, REST's `q` and the web's box write it:
 * `is:open` or `is:closed`, `is:public` or `is:private`, `is:template`, and words for the title. A
 * later qualifier of a kind wins over an earlier one.
 */
export function listSearchOf(
  text: string,
): Pick<ListQuery, "query" | "closed" | "visibility" | "template"> {
  let closed: boolean | undefined;
  let visibility: "public" | "private" | undefined;
  let template = false;
  for (const m of text.matchAll(IS)) {
    const is = (m[2] ?? "").toLowerCase();
    if (is === "public" || is === "private") visibility = is;
    else if (is === "template") template = true;
    else closed = is === "closed";
  }
  return {
    query: text.replace(IS, " ").replace(/\s+/g, " ").trim(),
    closed,
    visibility,
    template,
  };
}

export interface ListPage {
  readonly projects: readonly DirectoryProject[];
  /** How many the query matches, open and closed, of those the caller may see. */
  readonly open: number;
  readonly closed: number;
  /** The `after` of the page after this one; undefined on the last. */
  readonly next: number | undefined;
}

const SORT_COLUMN = {
  updated: "p.updated_at",
  created: "p.created_at",
  title: "p.title_lc",
  number: "p.number",
} as const;

/**
 * A list of Projects as GitHub's lists have them (an organization's or a person's Projects, a
 * repository's Projects tab, and the API's `projectsV2`): open, closed or both with both counts, a
 * search by title, sorted by update, creation, title or number, only those the caller may see
 * (VISIBLE). The page and the counts in one batch: one
 * subrequest, however many there are.
 *
 * Rows read: an owner's counts are one kept row (project_counts) unless the list searches titles or
 * shows only templates, which that row doesn't count apart; those counts, and a repository's, read
 * every row they count (the owner's, or the links). An
 * owner's page walks the index for its order (projects_owner_number, _updated, _created, _title:
 * owner_id, the column, then the rowid) from the cursor, so it reads about the page in any order. A repository's page sorts its linked Projects in a
 * temporary b-tree: a repository links few, so no index holds those orders.
 */
export async function listedProjects(
  r: Reads,
  scope: ListScope,
  seen: ProjectsSeen,
  q: ListQuery,
): Promise<ListPage> {
  const first = Math.min(Math.max(q.first, 0), MAX_PROJECTS_PAGE);
  const sort = q.sort ?? RECENTLY_UPDATED;
  // A repository's page sorts its linked Projects (few) in a temporary b-tree; the DO SQL plan
  // check doesn't see D1, so this is said here rather than checked there.
  const from =
    scope.repo !== undefined
      ? "project_links l JOIN projects p ON p.id = l.project_id"
      : "projects p";
  const visible =
    q.visibility === "public"
      ? " AND p.public = 1"
      : q.visibility === "private"
        ? " AND p.public = 0"
        : "";
  const templates = q.template === true ? " AND p.template = 1" : "";
  const where =
    (scope.repo !== undefined ? "l.repo_id = ?" : "p.owner_id = ?") +
    " AND p.title_lc LIKE ? ESCAPE '\\' AND " +
    VISIBLE +
    visible +
    templates;
  const params = [
    scope.repo ?? scope.owner,
    like(q.query),
    ...visibleParams(seen),
  ];
  const counted: Query<{ n: number; closed: number }[]> =
    scope.owner !== undefined && q.query === "" && q.template !== true
      ? keptCounts(scope.owner, seen, q.visibility)
      : // One aggregate row, not GROUP BY closed: a group needs a temporary b-tree, billed as its
        // rows again. A repository links few; a title search, or templates, counts what it matches.
        {
          sql:
            "SELECT count(*) AS n, coalesce(sum(p.closed), 0) AS closed FROM " +
            from +
            " WHERE " +
            where,
          params,
        };
  const col = SORT_COLUMN[sort.by];
  const past = sort.dir === "desc" ? "<" : ">";
  const dir = sort.dir === "desc" ? "DESC" : "ASC";
  const after = q.after;
  const paged: Query<ProjectRow[]> = {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM " +
      from +
      " JOIN accounts a ON a.id = p.owner_id WHERE " +
      where +
      (q.closed === undefined ? "" : " AND p.closed = ?") +
      // A row value, so an owner's page seeks its order's index (owner_id, the column, then the
      // rowid) to the cursor rather than reading every row before it.
      (after === undefined
        ? ""
        : ` AND (${col}, p.id) ${past} (SELECT ${col}, p.id FROM projects p WHERE p.id = ?)`) +
      ` ORDER BY ${col} ${dir}, p.id ${dir} LIMIT ?`,
    params: [
      ...params,
      ...(q.closed === undefined ? [] : [q.closed ? 1 : 0]),
      ...(after === undefined ? [] : [after]),
      first + 1,
    ],
  };
  const [counts, rows] = await batch(r, [counted, paged]);
  const n = counts[0]?.n ?? 0;
  const closed = counts[0]?.closed ?? 0;
  const last = rows.slice(0, first).at(-1);
  return {
    projects: rows.slice(0, first).map(project),
    open: n - closed,
    closed,
    next: rows.length > first && last !== undefined ? last.id : undefined,
  };
}

/** Owners a page of sharedProjects holds: each one's Tenant is asked whether the roles still count, so few. */
export const SHARED_OWNERS = 5;
/** Projects it shows of each, those given last; the rest are in that owner's own list. */
export const SHARED_EACH = 3;
/** The most owners looked through to find who gave a role last. Past it, those with the highest ids aren't found. */
const SHARED_LOOKED = 500;

/** Where the page after goes on: the last owner of the one before, and when they last gave a role. */
export interface SharedCursor {
  readonly at: number;
  readonly ownerId: number;
}

/** An owner who gave somebody a role by name, and the last few of their Projects that did, as the directory has it. */
export interface SharedFrom {
  readonly ownerId: number;
  readonly login: string;
  readonly type: DirectoryProject["ownerType"];
  readonly projects: readonly {
    readonly project: DirectoryProject;
    /** When the role was given: one given before whoever holds it last left counts no more (NamedAt.since). */
    readonly givenAt: number;
    /** The account's own agents that it names too, by name. */
    readonly agents: readonly string[];
  }[];
}

type SharedRow = {
  /** Whose Project it is, whether or not there's one here. */
  readonly from_id: number;
  readonly last_at: number;
} & (
  | (ProjectRow & { readonly given_at: number; readonly agents: string })
  | { readonly id: null }
);

/**
 * `o` goes from one owner to the next by a seek each, never through an owner's Projects, so nobody makes the page read
 * more by giving more: a few rows for each owner, and SHARED_LOOKED of them at most. Each owner of the page has a row,
 * with no Project in it where the directory has none of theirs any more, so the page after still follows.
 */
export const SHARED_SQL =
  "WITH RECURSIVE o(owner_id, n) AS (" +
  "SELECT (SELECT owner_id FROM project_people WHERE account_id = ? AND made = 0 ORDER BY owner_id LIMIT 1), 1" +
  " UNION ALL SELECT (SELECT owner_id FROM project_people WHERE account_id = ? AND made = 0 AND owner_id > o.owner_id" +
  " ORDER BY owner_id LIMIT 1), o.n + 1 FROM o WHERE o.owner_id IS NOT NULL AND o.n < ?)," +
  " gave AS (SELECT o.owner_id, (SELECT given_at FROM project_people WHERE account_id = ? AND made = 0" +
  " AND owner_id = o.owner_id ORDER BY given_at DESC LIMIT 1) AS last_at FROM o WHERE o.owner_id IS NOT NULL AND o.owner_id != ?" +
  // Nothing of theirs is put in front of whoever blocks them (githost/githost#1176).
  " AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.owner_id = ? AND b.blocked_id = o.owner_id))," +
  " page AS (SELECT owner_id, last_at FROM gave WHERE ? IS NULL OR (last_at, owner_id) < (?, ?)" +
  " ORDER BY last_at DESC, owner_id DESC LIMIT ?)" +
  " SELECT " +
  COLUMNS +
  // From the Project's own people, who are few, to the agents among them that are this account's: a CROSS JOIN keeps
  // SQLite to that order, where it would go through all of the account's agents.
  ", (SELECT json_group_array(name) FROM (SELECT ag.name FROM project_people x CROSS JOIN agents ag ON ag.id = x.account_id" +
  " WHERE x.project_id = p.id AND ag.owner_id = ? AND ag.retired_at IS NULL ORDER BY ag.name_lc)) AS agents" +
  ", g.given_at, page.last_at, page.owner_id AS from_id FROM page LEFT JOIN accounts a ON a.id = page.owner_id" +
  " LEFT JOIN projects p ON a.id IS NOT NULL AND p.id IN (SELECT project_id FROM project_people" +
  " WHERE account_id = ? AND made = 0 AND owner_id = page.owner_id ORDER BY given_at DESC, project_id DESC LIMIT ?)" +
  " LEFT JOIN project_people g ON g.account_id = ? AND g.owner_id = page.owner_id AND g.project_id = p.id" +
  " ORDER BY page.last_at DESC, page.owner_id DESC, g.given_at DESC, g.project_id DESC";

/**
 * Who gave `accountId` a role by name on their Projects: SHARED_OWNERS of them, who last gave one first, each with the
 * SHARED_EACH given last. Not the Projects the account made itself, nor anything of somebody it blocks. Whether any of it still counts is each owner's
 * Tenant's to say (GET /projects/standing's `named`), so nobody is shown these unasked. One subrequest.
 */
export async function sharedProjects(
  r: Reads,
  accountId: number,
  after: SharedCursor | undefined,
): Promise<{
  readonly owners: readonly SharedFrom[];
  readonly next: SharedCursor | undefined;
}> {
  const rows = await query<SharedRow>(r, {
    sql: SHARED_SQL,
    params: [
      accountId,
      accountId,
      SHARED_LOOKED,
      accountId,
      accountId,
      accountId,
      after?.at ?? null,
      after?.at ?? null,
      after?.ownerId ?? null,
      SHARED_OWNERS + 1,
      accountId,
      accountId,
      SHARED_EACH,
      accountId,
    ],
  });
  const owners = [...Map.groupBy(rows, (row) => row.from_id).values()];
  const page = owners.slice(0, SHARED_OWNERS);
  const last = page.at(-1)?.[0];
  return {
    owners: page.flatMap((picked) => {
      const of = picked.filter((row) => row.id !== null);
      const [first] = of;
      if (first === undefined) return [];
      const { ownerId, ownerLogin, ownerType } = project(first);
      return [
        {
          ownerId,
          login: ownerLogin,
          type: ownerType,
          projects: of.map((row) => ({
            project: project(row),
            givenAt: row.given_at,
            agents: JSON.parse(row.agents) as string[],
          })),
        },
      ];
    }),
    next:
      owners.length > SHARED_OWNERS && last !== undefined
        ? { at: last.last_at, ownerId: last.from_id }
        : undefined,
  };
}

/** The most templates New project offers. */
export const MAX_TEMPLATES = 50;

/**
 * The templates an owner's New project starts from: its open ones the caller may see, by title. One
 * subrequest.
 */
export async function ownerTemplates(
  r: Reads,
  ownerId: number,
  seen: ProjectsSeen,
): Promise<readonly DirectoryProject[]> {
  const rows = await query<ProjectRow>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      " FROM projects p JOIN accounts a ON a.id = p.owner_id" +
      " WHERE p.owner_id = ? AND p.template = 1 AND p.closed = 0" +
      " AND " +
      VISIBLE +
      " ORDER BY p.title_lc, p.id LIMIT ?",
    params: [ownerId, ...visibleParams(seen), MAX_TEMPLATES],
  });
  return rows.map(project);
}

/**
 * An owner's counts, kept on its project_counts row (directory 0020, 0029), so a list needn't count its rows:
 * all of them for whoever sees every private Project, the public ones for a stranger, and for anyone else what
 * whoever stands as they do sees (its members' for a member, the public ones outside) and, counted beside those, the
 * ones only they are given.
 */
function keptCounts(
  owner: number,
  seen: ProjectsSeen,
  visibility: ListQuery["visibility"],
): Query<{ n: number; closed: number }[]> {
  const inside = seen.insideOf?.ownerId === owner ? seen.insideOf : undefined;
  const of = (
    n: string,
    closed: string,
  ): Query<{ n: number; closed: number }[]> => ({
    sql: `SELECT ${n} AS n, ${closed} AS closed FROM project_counts WHERE owner_id = ?`,
    params: [owner],
  });
  if (visibility === "public") return of("public", "public_closed");
  const isPrivate = visibility === "private";
  if (seen.viewerId === owner || inside?.all === true)
    return isPrivate
      ? of("n - public", "closed - public_closed")
      : of("n", "closed");
  if (inside === undefined && seen.named?.ownerId !== owner)
    return isPrivate ? of("0", "0") : of("public", "public_closed");
  const kept = inside === undefined ? "public" : "members";
  return {
    sql:
      `SELECT c.${kept} + g.n` +
      (isPrivate ? " - c.public" : "") +
      ` AS n, c.${kept}_closed + g.closed` +
      (isPrivate ? " - c.public_closed" : "") +
      " AS closed FROM project_counts c, (SELECT count(*) AS n, coalesce(sum(p.closed), 0) AS closed FROM projects p WHERE p.id IN (" +
      GIVEN +
      // `+`: by the ids given, few, and not by the owner's index, which is every Project of theirs.
      ") AND +p.owner_id = ? AND p.public = 0" +
      (inside === undefined ? "" : " AND p.members_read IS NOT 1") +
      ") g" +
      " WHERE c.owner_id = ?",
    params: [...givenParams(seen), owner, owner],
  };
}

/**
 * A list's cursor on the API's wire (GraphQL's `after`, REST's `after`, mcp's `before`): the id of the
 * page's last row, which listedProjects goes on from, base64url and opaque as GitHub's cursors are.
 */
export const listCursor = (id: number): string =>
  btoa("I" + String(id))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** The `after` a list's cursor names; "invalid" for anything that isn't one. */
export function listAfter(cursor: string): number | "invalid" {
  let text: string;
  try {
    text = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return "invalid";
  }
  const id = Number(/^I(\d{1,15})$/.exec(text)?.[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : "invalid";
}

/** A Project a repository's Link a project menu holds: linked there now, or one it could link. */
export interface LinkChoice extends DirectoryProject {
  readonly linked: boolean;
}

/**
 * What a repository's Link a project menu offers: the Projects linked there first (closed ones too,
 * so they can be unlinked), then its owner's other open ones, each recently updated first; only those
 * the caller may see, titles holding `query`. One subrequest, at most `first` of them, with whether
 * there are more.
 */
export async function linkChoices(
  r: Reads,
  repo: { readonly id: number; readonly ownerId: number },
  seen: ProjectsSeen,
  q: { readonly query: string; readonly first: number },
): Promise<{
  readonly projects: readonly LinkChoice[];
  readonly more: boolean;
}> {
  const first = Math.min(Math.max(q.first, 0), MAX_PROJECTS_PAGE);
  const rows = await query<ProjectRow & { linked: number }>(r, {
    sql:
      "SELECT " +
      COLUMNS +
      ", l.project_id IS NOT NULL AS linked FROM projects p JOIN accounts a ON a.id = p.owner_id" +
      " LEFT JOIN project_links l ON l.project_id = p.id AND l.repo_id = ?" +
      " WHERE (l.project_id IS NOT NULL OR (p.owner_id = ? AND p.closed = 0))" +
      " AND " +
      VISIBLE +
      " AND p.title_lc LIKE ? ESCAPE '\\'" +
      " ORDER BY linked DESC, p.updated_at DESC, p.id DESC LIMIT ?",
    params: [
      repo.id,
      repo.ownerId,
      ...visibleParams(seen),
      like(q.query),
      first + 1,
    ],
  });
  return {
    projects: rows
      .slice(0, first)
      .map((row) => ({ ...project(row), linked: row.linked === 1 })),
    more: rows.length > first,
  };
}
