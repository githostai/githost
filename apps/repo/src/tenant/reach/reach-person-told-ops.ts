// A person told that somebody else changed what they may do here (githost#1175): a role on a repository given, raised,
// lowered or removed; made an owner, or a member again; put on a team or taken off; removed from the organization; a role on a Project
// (queued by ../projects/tenant-projects-told-ops.ts).
// What a person must accept reaches them as an invitation (reach-invited-ops.ts). These apply at once, and told them
// nothing. An agent's own role is told in reach-agent-told-ops.ts.
//
// Told only of what's theirs by name. A role given to a team they're already on, or a new base role, reaches a whole
// group at once and tells nobody. Nor does what they did themselves, or a role they accepted. Each act that tells calls
// `queue` itself, never the shared told/role: blocking somebody goes through that too, for their roles on deleted
// repositories, and says nothing to them.
//
// - The words never hold a name the reader could lose the right to see. A repository's line carries the repository
//   (`repo`), so the Inbox shows it only to a reader who can read it now. When they no longer can, the line is another
//   one, with no repository, that names only its owner. A team is never named, and its link goes by its id, since its
//   slug is its name.
// - It says how things stand as it's sent, not as they were when it was queued: a role given and taken back before
//   then is never announced as given, and one a team still gives more than isn't said to be all they can do.
// - One line for each repository, team and organization, by the subject's `id`: the newest change takes its place. The
//   one that says they lost a repository is apart, so it's settled once they're back there, however they came back.
// - Its reason is `access`, which asks nothing of them, and `reach: "list"` keeps it off their phone.
//
// Queued in the change's transaction (`told/person`) and sent from the drain: three calls at most, one for the name of
// whoever did it, where this Tenant doesn't keep it, the line, and the settling of the one it ends.
import { isAgentId } from "@githost/directory/read";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Inbox from "../../inbox/inbox.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import type { ProjectRole } from "../../projects/projects.ts";
import type * as Tenant from "../tenant.ts";
import * as ReachAgentToldOps from "./reach-agent-told-ops.ts";
import * as ReachSql from "./reach-sql.ts";
import type * as Reach from "./reach.ts";

/** What of theirs changed, and what they held there before: null, nothing. */
type Changed =
  | {
      readonly kind: "repo";
      readonly repoId: number;
      readonly from: Reach.Role | null;
    }
  | {
      readonly kind: "team";
      readonly teamId: number;
      readonly from: Reach.TeamRole | null;
    }
  | {
      readonly kind: "project";
      readonly projectId: number;
      readonly number: number;
      readonly from: ProjectRole | null;
      /** As the Project said a moment before (tenant-projects-told-ops.ts): this Tenant keeps no Project's roles. */
      readonly to: ProjectRole | null;
      /** The most they hold there without it: as a member, through a team, or as anyone does. */
      readonly besides: ProjectRole | null;
    }
  | {
      readonly kind: "org";
      readonly from: Reach.MemberRole | null;
      /** Removed, and kept on the repositories they were given directly. */
      readonly kept?: boolean | undefined;
    };

/** `told/person`: somebody else changed what person `accountId` may do here. */
interface PersonMessage {
  readonly type: "told/person";
  readonly accountId: number;
  readonly changed: Changed;
  /** Who changed it; null for githost's own doing. */
  readonly by: number | null;
  readonly at: number;
}

/** The most repositories a line counts for a team; past it, "more than". */
const COUNTED = 20;

/** The line that says they were removed from the repository, once they can't read it. */
const repoGone = (repoId: number): string => "access-repo-" + String(repoId);

/** The organization's one line. */
const ORG_LINE = "access-org";

/**
 * Queue the telling, in the change's transaction: only for a person, and only when somebody else did it. What they
 * accepted or gave themselves tells them nothing, but ends a line that said they were removed (`backLine`).
 */
function queue(
  context: Tenant.Kept,
  change: Omit<PersonMessage, "type">,
): void {
  if (isAgentId(change.accountId)) return;
  const { from, kind } = change.changed;
  if (
    change.accountId === change.by &&
    (from !== null || kind === "team" || kind === "project")
  )
    return;
  const message: PersonMessage = { type: "told/person", ...change };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_IDLE,
    scheduled: change.at,
  });
}

/** What a line says and opens, and the repository it's about where its reader can read it. */
interface Line {
  readonly title: string;
  readonly path: string;
  readonly id: string;
  readonly repo: Inbox.RepoRef | null;
}

/** " If you still need it, ask ada.": nothing where githost itself did it, since there's nobody to ask. */
const askThem = (by: string, m: PersonMessage): string =>
  m.by === null ? "" : " If you still need it, ask " + by + ".";

const pathOf = (...parts: readonly string[]): string =>
  "/" + parts.map(encodeURIComponent).join("/");

function repoLine(
  context: Tenant.Kept,
  m: PersonMessage,
  c: Extract<Changed, { kind: "repo" }>,
  owner: string,
  by: string,
): Line | undefined {
  const { sql } = context;
  const repo = DirectorySql.selectRepo(sql, c.repoId);
  if (repo === undefined) return undefined;
  const to = ReachSql.selectAccess(sql, c.repoId, m.accountId)?.role ?? null;
  if (to === c.from) return undefined;
  // By every way in: a team, the organization's base role, or its being public.
  const held = ReachSql.roleAt(
    ReachSql.rankOn(sql, c.repoId, m.accountId, {
      public: true,
      direct: true,
    }),
  );
  if (held === null)
    return {
      title:
        by +
        " removed you from a " +
        (repo.visibility === "private" ? "private " : "") +
        "repository of " +
        owner +
        "'s." +
        askThem(by, m),
      path: pathOf(owner),
      id: repoGone(c.repoId),
      repo: null,
    };
  const where = owner + "/" + repo.name;
  const named = ReachAgentToldOps.named;
  const more = ReachSql.rankOf(held) > ReachSql.rankOf(to);
  const still = more ? " You still have " + named(held) + " there." : "";
  const raised = ReachSql.rankOf(to) > ReachSql.rankOf(c.from);
  return {
    title:
      to === null
        ? by + " removed your role in " + where + "." + still
        : by +
          (raised ? " gave you " : " lowered you to ") +
          named(to) +
          " in " +
          where +
          (more
            ? "." + still
            : ", so you can now " +
              (raised ? "" : "only ") +
              ReachAgentToldOps.CAN[to] +
              "."),
    path: pathOf(owner, repo.name),
    id: "access",
    repo: {
      repoId: c.repoId,
      tenantId: context.entity.tenantId,
      visibility: repo.visibility,
    },
  };
}

/** ", which opens 3 repositories": nothing where the team opens none. */
function opens(sql: Tenant.Kept["sql"], teamId: number): string {
  const n = ReachSql.countTeamRepos(sql, teamId, COUNTED + 1);
  if (n === 0) return "";
  if (n > COUNTED)
    return ", which opens more than " + String(COUNTED) + " repositories";
  return (
    ", which opens " + String(n) + (n === 1 ? " repository" : " repositories")
  );
}

function teamLine(
  { sql }: Tenant.Kept,
  m: PersonMessage,
  c: Extract<Changed, { kind: "team" }>,
  org: string,
  by: string,
): Line | undefined {
  const to = ReachSql.selectTeamMemberRole(sql, c.teamId, m.accountId) ?? null;
  if (to === c.from) return undefined;
  const team = "a team of " + org + "'s";
  const id = "access-team-" + String(c.teamId);
  if (to === null)
    return {
      title: by + " took you off " + team + "." + askThem(by, m),
      path: pathOf(org),
      id,
      repo: null,
    };
  const people = " add and remove its people";
  return {
    title:
      c.from === null
        ? by +
          " put you on " +
          team +
          opens(sql, c.teamId) +
          "." +
          (to === "maintainer" ? " You can" + people + "." : "")
        : to === "maintainer"
          ? by +
            " made you a maintainer of " +
            team +
            ", so you can now" +
            people +
            "."
          : by +
            " made you a member of " +
            team +
            " again, so you can no longer" +
            people +
            ".",
    path: pathOf("orgs", org, "teams", "id", String(c.teamId)),
    id,
    repo: null,
  };
}

/** What a role on a Project lets a person do, as the end of a line says it. */
const ON_PROJECT: Readonly<Record<ProjectRole, string>> = {
  read: "read it",
  write: "change its items",
  admin: "change everything in it, including who has access",
};

/** Said by its number, never its title, which is whatever somebody wrote (tenant-projects-told-ops.ts). */
function projectLine(
  { entity }: Tenant.Kept,
  m: PersonMessage,
  c: Extract<Changed, { kind: "project" }>,
  owner: string,
  by: string,
): Line {
  const { from, to, besides } = c;
  const { named } = ReachAgentToldOps;
  const where = ReachAgentToldOps.projectNamed(owner, c.number);
  const more = ReachSql.rankOf(besides) > ReachSql.rankOf(to);
  const still =
    more && besides !== null
      ? " You still have " + named(besides) + " there."
      : "";
  const raised = ReachSql.rankOf(to) > ReachSql.rankOf(from);
  return {
    title:
      to === null
        ? by +
          " removed your role on " +
          where +
          "." +
          (more ? still : askThem(by, m))
        : by +
          (raised ? " gave you " : " lowered you to ") +
          named(to) +
          " on " +
          where +
          (more
            ? "." + still
            : ", so you can now " +
              (raised ? "" : "only ") +
              ON_PROJECT[to] +
              "."),
    // Once they've lost it, the Project's own page may not open.
    path:
      to === null && !more
        ? pathOf(owner)
        : ReachAgentToldOps.projectPath(entity.kind, owner, c.number),
    id: "access-project-" + String(c.projectId),
    repo: null,
  };
}

function orgLine(
  { sql }: Tenant.Kept,
  m: PersonMessage,
  c: Extract<Changed, { kind: "org" }>,
  org: string,
  by: string,
): Line | undefined {
  const to = ReachSql.selectMember(sql, m.accountId)?.role ?? null;
  if (to === c.from) return undefined;
  const manage = " manage its people, teams and settings.";
  const common = { id: ORG_LINE, repo: null };
  if (to === null)
    return {
      ...common,
      title:
        by +
        " removed you from " +
        org +
        "." +
        (c.kept === true
          ? " You keep the repositories you were given directly."
          : askThem(by, m)),
      path: pathOf(org),
    };
  return {
    ...common,
    title:
      to === "owner"
        ? by + " made you an owner of " + org + ", so you can now" + manage
        : c.from === null
          ? by + " made you a member of " + org + "."
          : by +
            " made you a member of " +
            org +
            " again, so you can no longer" +
            manage,
    path: pathOf("orgs", org, "people"),
  };
}

/**
 * What a line that said they were removed says once they're back, so it isn't left beside what's so now: settled,
 * read, and only where they have one. Undefined where they aren't back. A repository they'd lost is still not named.
 */
function backLine(
  { sql }: Tenant.Kept,
  m: PersonMessage,
  owner: string,
): Line | undefined {
  const c = m.changed;
  if (c.from !== null) return undefined;
  if (c.kind === "repo") {
    if (ReachSql.selectAccess(sql, c.repoId, m.accountId) === undefined)
      return undefined;
    return {
      title: "You have a role again in a repository of " + owner + "'s.",
      path: pathOf(owner),
      id: repoGone(c.repoId),
      repo: null,
    };
  }
  // The organization's own line is replaced by the next one; only what they accepted themselves sends none.
  if (c.kind !== "org" || m.by !== m.accountId) return undefined;
  if (ReachSql.selectMember(sql, m.accountId) === undefined) return undefined;
  return {
    title: "You're a member of " + owner + " again.",
    path: pathOf(owner),
    id: ORG_LINE,
    repo: null,
  };
}

/**
 * What to send, as things stand now: the line, and the one that said they were removed, settled (`backLine`). None
 * where nothing is left to say. `by`: whoever did it, as a line says them.
 */
function deliveriesOf(
  context: Tenant.Kept,
  m: PersonMessage,
  by: ReachAgentToldOps.Doer,
): readonly Inbox.Delivery[] {
  const { tenantId } = context.entity;
  const owner = DirectorySql.selectAccount(context.sql, tenantId)?.login;
  if (owner === undefined) return [];
  const c = m.changed;
  const line =
    m.by === m.accountId
      ? undefined
      : c.kind === "repo"
        ? repoLine(context, m, c, owner, by.login)
        : c.kind === "team"
          ? teamLine(context, m, c, owner, by.login)
          : c.kind === "project"
            ? projectLine(context, m, c, owner, by.login)
            : orgLine(context, m, c, owner, by.login);
  const back = backLine(context, m, owner);
  const delivery = (l: Line, settled: boolean): Inbox.Delivery => ({
    event: [
      settled ? "access-back" : "access",
      tenantId,
      l.id,
      l.repo?.repoId ?? 0,
      m.accountId,
      m.at,
    ].join("-"),
    repo: l.repo,
    subject: {
      type: "AccountNotice",
      // Kept apart from another owner's of the same number.
      id: l.repo === null ? l.id + "-" + String(tenantId) : l.id,
      title: l.title,
      url: context.env.PUBLIC_ORIGIN + l.path,
    },
    reason: "access",
    involved: null,
    // Settled for whoever removed them, who needn't be whoever let them back: with an actor, only that one's would be.
    actor: settled ? null : by.actor,
    retiredMentionId: null,
    watch: null,
    state: null,
    look: false,
    admin: false,
    reach: "list",
    ...(settled ? { settled } : {}),
    // Somebody they've blocked can't put a role somewhere new in front of them, and can't change one they have unheard.
    ...(c.from !== null || c.kind === "team" ? { yours: true } : {}),
    at: m.at,
  });
  return [
    ...(line === undefined ? [] : [delivery(line, false)]),
    ...(back === undefined ? [] : [delivery(back, true)]),
  ];
}

/** `told/person`: each sent, one call, after at most one for the name of whoever did it. */
async function tell(
  context: Tenant.Context,
  message: PersonMessage,
): Promise<void> {
  const { accountId, by } = message;
  const doer = await ReachAgentToldOps.doerOf(
    context,
    by === accountId ? null : by,
  );
  await ReachAgentToldOps.send(
    context,
    deliveriesOf(context, message, doer).map((delivery) => ({
      to: accountId,
      delivery,
    })),
  );
}

export type { Changed, PersonMessage };
export { COUNTED, deliveriesOf, queue, tell };
