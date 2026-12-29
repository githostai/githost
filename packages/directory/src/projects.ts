// GitHub's Projects in the directory, written: repo's alone (config/directory-writers.ts), from a
// Project's object and its owner's Tenant (project-reads.ts reads them).
import { write, type Query, type Writer } from "./d1.ts";
import type { ProjectStatus } from "./project-reads.ts";

/** A statement whose rows are `T`. */
const statement = <T>(q: Query<T>): Query<T> => q;

/**
 * A new Project's row: the owner's next number (never one used before, even by a deleted Project)
 * and its id, in one batch. One subrequest.
 */
export async function claimProject(
  w: Writer,
  c: {
    readonly ownerId: number;
    readonly title: string;
    /** The agent making it; undefined for a person. */
    readonly makerId: number | undefined;
    /** Its organization's members read it from the start (ProjectListing). */
    readonly membersRead: boolean;
  },
  at = Date.now(),
): Promise<{ readonly id: number; readonly number: number }> {
  const [, [made]] = await write(w, [
    statement<{ last: number }[]>({
      sql:
        "INSERT INTO project_numbers (owner_id, last) VALUES (?, 1) " +
        "ON CONFLICT (owner_id) DO UPDATE SET last = last + 1 RETURNING last",
      params: [c.ownerId],
    }),
    statement<{ id: number; number: number }[]>({
      sql:
        "INSERT INTO projects (owner_id, number, title, title_lc, created_at, updated_at, maker_id, members_read) " +
        "SELECT ?, last, ?, ?, ?, ?, ?, ? FROM project_numbers WHERE owner_id = ? RETURNING id, number",
      params: [
        c.ownerId,
        c.title,
        c.title.toLowerCase(),
        at,
        at,
        c.makerId ?? null,
        c.membersRead ? 1 : 0,
        c.ownerId,
      ],
    }),
  ] as const);
  if (made === undefined) throw new Error("project claim inserted no row");
  return made;
}

/** What the index shows of a Project, as its object last wrote it. */
export interface ProjectFacts {
  readonly title: string;
  readonly public: boolean;
  readonly closed: boolean;
  readonly shortDescription: string | undefined;
  readonly readme: string | undefined;
  /** An organization's template (markProjectV2AsTemplate). */
  readonly template: boolean;
  /** The agent that made it, by account id; undefined where a person did. */
  readonly makerId: number | undefined;
}

/**
 * The Project's title, visibility and state, as its object has them now. Never whether members read it: that's said
 * with whom it's given to, by setListing, so a row with none says the Project has yet to tell the whole. One
 * subrequest.
 */
export async function setProject(
  w: Writer,
  id: number,
  f: ProjectFacts,
  at = Date.now(),
): Promise<void> {
  await write(w, [
    statement<{ id: number }[]>({
      sql: "UPDATE projects SET title = ?, title_lc = ?, public = ?, closed = ?, short_description = ?, readme = ?, template = ?, maker_id = ?, updated_at = ? WHERE id = ? RETURNING id",
      params: [
        f.title,
        f.title.toLowerCase(),
        f.public ? 1 : 0,
        f.closed ? 1 : 0,
        f.shortDescription ?? null,
        f.readme ?? null,
        f.template ? 1 : 0,
        f.makerId ?? null,
        at,
        id,
      ],
    }),
  ] as const);
}

/** How many items (not archived) and fields the Project holds now. One subrequest. */
export async function setCounts(
  w: Writer,
  id: number,
  c: { readonly items: number; readonly fields: number },
): Promise<void> {
  await write(w, [
    statement<{ id: number }[]>({
      sql: "UPDATE projects SET items = ?, fields = ? WHERE id = ? RETURNING id",
      params: [c.items, c.fields, id],
    }),
  ] as const);
}

/** What a list shows of the Project's newest status update; undefined for none, or what it leaves out. */
export interface StatusFacts {
  readonly status: ProjectStatus | undefined;
  readonly targetDate: string | undefined;
}

/** The Project's newest status update, as it is now: an update to the Project, at `at`. One subrequest. */
export async function setStatus(
  w: Writer,
  id: number,
  s: StatusFacts,
  at = Date.now(),
): Promise<void> {
  await write(w, [
    statement<{ id: number }[]>({
      sql: "UPDATE projects SET status = ?, target_date = ?, updated_at = ? WHERE id = ? RETURNING id",
      params: [s.status ?? null, s.targetDate ?? null, at, id],
    }),
  ] as const);
}

/** The Project and its links leave the index for good, deleted or not; its number stays used. One subrequest. */
export async function releaseProject(w: Writer, id: number): Promise<void> {
  await write(w, [
    statement<{ repo_id: number }[]>({
      sql: "DELETE FROM project_links WHERE project_id = ? RETURNING repo_id",
      params: [id],
    }),
    statement<{ team_id: number }[]>({
      sql: "DELETE FROM project_teams WHERE project_id = ? RETURNING team_id",
      params: [id],
    }),
    statement<{ account_id: number }[]>({
      sql: "DELETE FROM project_people WHERE project_id = ? RETURNING account_id",
      params: [id],
    }),
    statement<{ id: number }[]>({
      sql: "DELETE FROM projects WHERE id = ? RETURNING id",
      params: [id],
    }),
    statement<{ id: number }[]>({
      sql: "DELETE FROM deleted_projects WHERE id = ? RETURNING id",
      params: [id],
    }),
  ] as const);
}

/** A Project's deletion, as its object has it. */
export interface ProjectDeletion {
  readonly title: string;
  readonly deletedAt: number;
  /** Who deleted it, by account id. */
  readonly deletedBy: number;
  /** The agent that made it, by account id; undefined where a person did. */
  readonly makerId: number | undefined;
}

/**
 * The Project is deleted, and kept for a restore: its row moves out of every list (deleted_projects). Its
 * links and its teams stay, since whatever lists them joins `projects`. Its people go: "Shared with you" finds owners by
 * them alone, and a restore tells them again (setListing). Told again it changes nothing, and one the index has let go
 * for good stays gone. One subrequest.
 */
export async function setDeleted(
  w: Writer,
  id: number,
  d: ProjectDeletion,
): Promise<void> {
  await write(w, [
    statement<{ id: number }[]>({
      sql:
        "INSERT OR IGNORE INTO deleted_projects (id, owner_id, number, title, created_at, deleted_at, deleted_by, maker_id)" +
        " SELECT id, owner_id, number, title, created_at, ?, ?, maker_id FROM projects WHERE id = ? RETURNING id",
      params: [d.deletedAt, d.deletedBy, id],
    }),
    // One the index hadn't heard was restored, deleted again: as it was deleted last.
    statement<{ id: number }[]>({
      sql: "UPDATE deleted_projects SET title = ?, deleted_at = ?, deleted_by = ?, maker_id = ? WHERE id = ? RETURNING id",
      params: [d.title, d.deletedAt, d.deletedBy, d.makerId ?? null, id],
    }),
    statement<{ id: number }[]>({
      sql: "DELETE FROM projects WHERE id = ? RETURNING id",
      params: [id],
    }),
    statement<{ account_id: number }[]>({
      sql: "DELETE FROM project_people WHERE project_id = ? RETURNING account_id",
      params: [id],
    }),
  ] as const);
}

/** Link or unlink a repository. One subrequest. */
export async function setLink(
  w: Writer,
  projectId: number,
  repoId: number,
  linked: boolean,
  at = Date.now(),
): Promise<void> {
  await write(w, [
    linked
      ? statement<{ repo_id: number }[]>({
          sql: "INSERT OR IGNORE INTO project_links (project_id, repo_id, at) VALUES (?, ?, ?) RETURNING repo_id",
          params: [projectId, repoId, at],
        })
      : statement<{ repo_id: number }[]>({
          sql: "DELETE FROM project_links WHERE project_id = ? AND repo_id = ? RETURNING repo_id",
          params: [projectId, repoId],
        }),
  ] as const);
}

/** A team the Project gives a role. */
interface ProjectTeam {
  readonly teamId: number;
  readonly role: string;
}

/** The Project's teams replaced; none for a Project the index has let go. */
const teamStatements = (
  projectId: number,
  ownerId: number,
  teams: readonly ProjectTeam[],
) =>
  [
    statement<{ team_id: number }[]>({
      sql: "DELETE FROM project_teams WHERE project_id = ? RETURNING team_id",
      params: [projectId],
    }),
    statement<{ team_id: number }[]>({
      sql:
        "INSERT INTO project_teams (owner_id, team_id, project_id, role)" +
        " SELECT ?, t.value ->> '$.teamId', ?, t.value ->> '$.role' FROM json_each(?) t" +
        " WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?) RETURNING team_id",
      params: [ownerId, projectId, JSON.stringify(teams), projectId],
    }),
  ] as const;

/** Somebody the Project gives a role by name. */
interface ProjectPerson {
  readonly accountId: number;
  /** When the Project gave it, never when it's told here: a role given before they last left counts no more. */
  readonly givenAt: number;
  /** They have it from making the Project: nobody shared it with them. */
  readonly made: boolean;
}

/** The people the Project names, replaced; none for a Project the index has let go. */
const peopleStatements = (
  projectId: number,
  ownerId: number,
  people: readonly ProjectPerson[],
) =>
  [
    statement<{ account_id: number }[]>({
      sql: "DELETE FROM project_people WHERE project_id = ? RETURNING account_id",
      params: [projectId],
    }),
    statement<{ account_id: number }[]>({
      sql:
        "INSERT INTO project_people (account_id, owner_id, project_id, given_at, made)" +
        " SELECT x.value ->> '$.accountId', ?, ?, x.value ->> '$.givenAt', x.value ->> '$.made' FROM json_each(?) x" +
        " WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?) RETURNING account_id",
      params: [ownerId, projectId, JSON.stringify(people), projectId],
    }),
  ] as const;

/** Everything the index keeps of a Project but its links, as its object has it at `updatedAt`. */
export interface ProjectListing extends ProjectFacts, StatusFacts {
  /** Its base role lets its organization's members read it: with none, a list shows it only to whom it's given. */
  readonly membersRead: boolean;
  readonly items: number;
  readonly fields: number;
  readonly updatedAt: number;
  readonly teams: readonly ProjectTeam[];
  readonly people: readonly ProjectPerson[];
}

/**
 * The Project's whole row, its teams and its people, as its object has them now: what a telling that failed left
 * behind, put right in one. One restored comes back under its number (setDeleted). A
 * Project the index has let go for good stays gone. One subrequest.
 */
export async function setListing(
  w: Writer,
  id: number,
  ownerId: number,
  l: ProjectListing,
): Promise<void> {
  await write(w, [
    statement<{ id: number }[]>({
      sql:
        "INSERT OR IGNORE INTO projects (id, owner_id, number, title, title_lc, created_at, updated_at)" +
        " SELECT id, owner_id, number, title, title, created_at, created_at FROM deleted_projects WHERE id = ? RETURNING id",
      params: [id],
    }),
    statement<{ id: number }[]>({
      sql: "DELETE FROM deleted_projects WHERE id = ? RETURNING id",
      params: [id],
    }),
    statement<{ id: number }[]>({
      sql:
        "UPDATE projects SET title = ?, title_lc = ?, public = ?, closed = ?, short_description = ?, readme = ?, template = ?, maker_id = ?, members_read = ?," +
        " items = ?, fields = ?, status = ?, target_date = ?, updated_at = ? WHERE id = ? RETURNING id",
      params: [
        l.title,
        l.title.toLowerCase(),
        l.public ? 1 : 0,
        l.closed ? 1 : 0,
        l.shortDescription ?? null,
        l.readme ?? null,
        l.template ? 1 : 0,
        l.makerId ?? null,
        l.membersRead ? 1 : 0,
        l.items,
        l.fields,
        l.status ?? null,
        l.targetDate ?? null,
        l.updatedAt,
        id,
      ],
    }),
    ...teamStatements(id, ownerId, l.teams),
    ...peopleStatements(id, ownerId, l.people),
  ] as const);
}
