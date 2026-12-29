// A person or an agent told that somebody changed the role a Project gives them by name (githost#1175). It applies at
// once, with nothing to accept, so without a line nobody given one knows to look.
//
// The Project says who is about to change, and what each held, just before it writes the change (`POST
// /projects/roles-changing`), and this owner's Tenant queues `told/project`. A few seconds later it asks the Project
// what each holds now, and queues a line for each whose role is another. So a change that's saved is told, one that was
// refused or taken straight back isn't, and the Project makes one call however many people it names. One case goes
// untold: this Tenant's answer taking longer than AFTER_MS to reach the Project, so that it's looked at before it's
// written.
//
// - A line gives the Project's number, never its title. Anybody can make a Project and give anyone a role on it, so a
//   title would let a stranger write into somebody's Notifications, and it would stay there once they'd lost the role.
// - A role given to a team, and the base role, reach a whole group at once and tell nobody. But a line says so where
//   one of those, or the Project's being public, gives more than the role by name does.
// - Whoever has left since, or is blocked, is told nothing here: their role by name doesn't count.
// - For people and agents from outside, at most OUTSIDE_A_DAY lines a day from one owner's Projects. Past it the role
//   is still given, and only the line is left out.
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ProjectsClient from "../../projects/projects-client.ts";
import type * as Projects from "../../projects/projects.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as ReachAgentToldOps from "../reach/reach-agent-told-ops.ts";
import * as ReachPersonToldOps from "../reach/reach-person-told-ops.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as TenantProjectsOps from "./tenant-projects-ops.ts";

/** `told/project`: the roles Project `projectId` gives `were` by name were about to change, at `at`. */
interface ProjectToldMessage extends Projects.RolesChanging {
  readonly type: "told/project";
  readonly at: number;
}

/** How long after the change it's looked at: long enough to be written, and for a slip to be put right. */
const AFTER_MS = 5_000;

/** The most accounts one message looks at; the rest wait in the next. */
const PAGE = 10;

/** Lines a day to those from outside, for all of an owner's Projects: as many as an organization's invitations. */
const OUTSIDE_A_DAY = 50;

/** Where those lines are counted, beside the invitations: a repository's scope is its id, and the owner's own is 0. */
const OUTSIDE_SCOPE = -1;

/** POST /projects/roles-changing: queued, and looked at once the Project has written it. */
function changing(
  context: Tenant.Kept,
  change: Projects.RolesChanging,
  now: number,
): void {
  if (change.were.length === 0) return;
  const message: ProjectToldMessage = {
    type: "told/project",
    ...change,
    at: now,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_IDLE,
    scheduled: now + AFTER_MS,
  });
}

const higher = (
  a: Projects.ProjectRole | null,
  b: Projects.ProjectRole | null,
): Projects.ProjectRole | null =>
  ReachSql.rankOf(a) >= ReachSql.rankOf(b) ? a : b;

/** What a person holds on the Project besides the role by name: as a member, through a team, or as anyone does. */
function besides(
  sql: Tenant.Kept["sql"],
  accountId: number,
  given: Projects.RolesGiven,
): Projects.ProjectRole | null {
  const open = given.public ? "read" : null;
  const member = ReachSql.selectMember(sql, accountId);
  if (member === undefined) return open;
  if (member.role === "owner") return "admin";
  const mine = new Set(
    given.teams.length === 0
      ? []
      : ReachSql.teamsAmong(
          sql,
          accountId,
          given.teams.map((t) => t.teamId),
        ),
  );
  return given.teams
    .filter((t) => mine.has(t.teamId))
    .map((t) => t.role)
    .reduce(higher, higher(open, given.base === "none" ? null : given.base));
}

/** Whether the account is this owner's own: its agent, or a member. */
const isInside = ({ sql, entity }: Tenant.Kept, accountId: number): boolean =>
  accountId === entity.tenantId ||
  ReachSql.selectMember(sql, accountId) !== undefined ||
  (isAgentId(accountId) &&
    ReachSql.selectAgentHome(sql, accountId) === entity.tenantId);

/** Whether one more line may go to somebody from outside today; noted, if so. */
function underOutsideLimit(sql: Tenant.Kept["sql"], now: number): boolean {
  if (
    ReachSql.invitationsMadeToday(sql, OUTSIDE_SCOPE, now, OUTSIDE_A_DAY) >=
    OUTSIDE_A_DAY
  )
    return false;
  ReachSql.noteInvitationMade(sql, OUTSIDE_SCOPE, now);
  return true;
}

/** What the roles are now, asked of the Project (1 call); undefined for one that's deleted, whose roles open nothing. */
async function givenNow(
  context: Tenant.Context,
  m: ProjectToldMessage,
  accountIds: readonly number[],
): Promise<Projects.RolesGiven | undefined> {
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "roles-given", anonymous: true },
    rid: crypto.randomUUID(),
  });
  try {
    return await ProjectsClient.rolesGiven(
      { ProjectDomain: context.env.ProjectDomain, token },
      m.projectId,
      accountIds,
    );
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 410)
    )
      return undefined;
    throw error;
  }
}

/** Each of `were` whose role is another now, queued as its own line. */
function queueLines(
  context: Tenant.Context,
  m: ProjectToldMessage,
  were: ProjectToldMessage["were"],
  given: Projects.RolesGiven,
  now: number,
): void {
  const { sql } = context;
  const roles = new Map(given.roles.map((r) => [r.accountId, r.role]));
  const ended = new Map(
    TenantProjectsOps.rolesEnded(
      context,
      were.map((w) => w.accountId),
    ).ended.map((e) => [e.accountId, e.at]),
  );
  for (const { accountId, from } of were) {
    const to = roles.get(accountId) ?? null;
    if (to === from || (ended.get(accountId) ?? 0) >= m.at) continue;
    // What they did themselves is no news to them.
    if (accountId === m.by) continue;
    if (!isInside(context, accountId) && !underOutsideLimit(sql, now)) continue;
    const project = { projectId: m.projectId, number: m.number };
    if (isAgentId(accountId))
      ReachAgentToldOps.queue(context, {
        repoId: null,
        project,
        accountId,
        from,
        to,
        by: m.by,
        at: m.at,
      });
    else
      ReachPersonToldOps.queue(context, {
        accountId,
        changed: {
          kind: "project",
          ...project,
          from,
          to,
          besides: besides(sql, accountId, given),
        },
        by: m.by,
        at: m.at,
      });
  }
}

/** `told/project`: one call, then a page's lines queued, and the rest as the next message. */
async function look(
  context: Tenant.Context,
  message: ProjectToldMessage,
  now: number,
): Promise<void> {
  const were = message.were.slice(0, PAGE);
  const rest = message.were.slice(PAGE);
  const given = await givenNow(
    context,
    message,
    were.map((w) => w.accountId),
  );
  if (given === undefined) return;
  context.storage.transactionSync(() => {
    queueLines(context, message, were, given, now);
    if (rest.length === 0) return;
    const next: ProjectToldMessage = { ...message, were: rest };
    QueueSql.enqueue(context.sql, next, {
      priority: Queue.PRIORITY_IDLE,
      scheduled: now,
    });
  });
}

export type { ProjectToldMessage };
export { changing, look, OUTSIDE_A_DAY, PAGE };
