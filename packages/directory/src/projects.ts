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
  c: { readonly ownerId: number; readonly title: string },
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
        "INSERT INTO projects (owner_id, number, title, title_lc, created_at, updated_at) " +
        "SELECT ?, last, ?, ?, ?, ? FROM project_numbers WHERE owner_id = ? RETURNING id, number",
      params: [c.ownerId, c.title, c.title.toLowerCase(), at, at, c.ownerId],
    }),
  ] as const);
  if (made === undefined) throw new Error("project claim inserted no row");
  return made;
}

/**
 * A restored Project's row, under the number it had: private, and closed to nobody's list until its
 * object says the rest (setProject). The owner's numbers go on from past it. Undefined, and nothing
 * made, when the owner has a Project by that number already. One subrequest.
 */
export async function claimProjectNumber(
  w: Writer,
  c: {
    readonly ownerId: number;
    readonly number: number;
    readonly title: string;
    readonly createdAt: number;
  },
): Promise<{ readonly id: number } | undefined> {
  const [, [made]] = await write(w, [
    statement<{ last: number }[]>({
      sql:
        "INSERT INTO project_numbers (owner_id, last) VALUES (?, ?) " +
        "ON CONFLICT (owner_id) DO UPDATE SET last = max(last, excluded.last) RETURNING last",
      params: [c.ownerId, c.number],
    }),
    statement<{ id: number }[]>({
      sql:
        "INSERT INTO projects (owner_id, number, title, title_lc, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (owner_id, number) DO NOTHING RETURNING id",
      params: [
        c.ownerId,
        c.number,
        c.title,
        c.title.toLowerCase(),
        c.createdAt,
        c.createdAt,
      ],
    }),
  ] as const);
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
}

/** The Project's title, visibility and state, as its object has them now. One subrequest. */
export async function setProject(
  w: Writer,
  id: number,
  f: ProjectFacts,
  at = Date.now(),
): Promise<void> {
  await write(w, [
    statement<{ id: number }[]>({
      sql: "UPDATE projects SET title = ?, title_lc = ?, public = ?, closed = ?, short_description = ?, readme = ?, template = ?, updated_at = ? WHERE id = ? RETURNING id",
      params: [
        f.title,
        f.title.toLowerCase(),
        f.public ? 1 : 0,
        f.closed ? 1 : 0,
        f.shortDescription ?? null,
        f.readme ?? null,
        f.template ? 1 : 0,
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

/** The Project and its links leave the index; its number stays used. One subrequest. */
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
    statement<{ id: number }[]>({
      sql: "DELETE FROM projects WHERE id = ? RETURNING id",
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

/**
 * The teams of its organization the Project gives a role, as it has them now (≤ its 100): the rows
 * it had are replaced. One subrequest.
 */
export async function setTeams(
  w: Writer,
  projectId: number,
  ownerId: number,
  teams: readonly ProjectTeam[],
): Promise<void> {
  await write(w, teamStatements(projectId, ownerId, teams));
}

/** Everything the index keeps of a Project but its links, as its object has it at `updatedAt`. */
export interface ProjectListing extends ProjectFacts, StatusFacts {
  readonly items: number;
  readonly fields: number;
  readonly updatedAt: number;
  readonly teams: readonly ProjectTeam[];
}

/**
 * The Project's whole row and its teams, as its object has them now: what a telling that failed left
 * behind, put right in one. A Project the index has let go stays gone. One subrequest.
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
        "UPDATE projects SET title = ?, title_lc = ?, public = ?, closed = ?, short_description = ?, readme = ?, template = ?," +
        " items = ?, fields = ?, status = ?, target_date = ?, updated_at = ? WHERE id = ? RETURNING id",
      params: [
        l.title,
        l.title.toLowerCase(),
        l.public ? 1 : 0,
        l.closed ? 1 : 0,
        l.shortDescription ?? null,
        l.readme ?? null,
        l.template ? 1 : 0,
        l.items,
        l.fields,
        l.status ?? null,
        l.targetDate ?? null,
        l.updatedAt,
        id,
      ],
    }),
    ...teamStatements(id, ownerId, l.teams),
  ] as const);
}
