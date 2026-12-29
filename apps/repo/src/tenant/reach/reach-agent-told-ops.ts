// An agent told that its role here changed (githost#674), so one waiting for a role goes on once it's given,
// with nothing more typed, and one whose role was lowered or taken hears it before a refusal halfway through.
// Every way of changing an agent's own role comes through here: a direct grant (reach-told-ops.ts queue, which
// every collaborator change already calls) and "all of" an owner's repositories (reach-ops.ts putAgentAll,
// removeAgentAll). A team's grant and an organization's base role tell nothing: an agent never works through
// them. The same role again is no change, and tells nobody. Nor does a role an agent is made with (`making`):
// it's what the agent starts from, and told as news it would wake one whose first session never began.
//
// - The agent hears it in one line. It's asked to look now (`reach: "now"`) only when given or raised by
//   someone above it: its person, or an agent between them. From anyone else, and whenever it's lowered or
//   taken, the line waits for its next turn (`send`): otherwise adding somebody's agent to a repository would
//   wake it and spend its budget.
// - Its person hears it too when somebody else did it, and not one of their own agents, which asks
//   nothing of them (githost#890): they may have asked that administrator, and one press
//   on the line sets the agent going, so spending is still their choice.
//
// Queued in the change's transaction (`told/agent-role`, a lane of its own after the Tenant's other work) and
// sent from the drain: four calls at most, two of them for the makers and names this Tenant doesn't keep. A line about one
// repository names it (`repo`). The agent's own has the reason `role`, which the Inbox lets through whether or not it
// can read there now, so it hears that its role on a private repository was removed (githost#686). Its person's is held
// from them where they can't read it, and a credential narrowed to other repositories never sees the name
// (githost#674). A line about all of an owner's repositories names none. The Inbox keeps one per event, so a send
// tried again is one line. What a person's own role is told as is in reach-person-told-ops.ts.
//
// An agent its person brought (githost#648) works within that person's branches and folders as they stand, so
// when an administrator changes the person's, the agent's follow, with no change to its own row. The
// same message, with `through`, tells each such agent so in one line, never waking it and never told to its
// person, who saw their own change: "ada's access to acme/web now covers only docs/, so yours reaches no further."
// It's the line githost#686 says when such a limit is withdrawn.
import {
  agentLineage,
  agentsByIdsNow,
  isAgentId,
  namedByIds,
} from "@githost/directory/read";
import { MAX_PATH_DEPTH } from "@githost/lib/creator-path";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "../../inbox/inbox-client.ts";
import type * as Inbox from "../../inbox/inbox.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Tenant from "../tenant.ts";
import type * as Reach from "./reach.ts";
import * as AccessSetSql from "./access-set-sql.ts";
import * as ReachSql from "./reach-sql.ts";
import { within } from "./within.ts";

/** An agent's own role changed: whose, from what to what, and who did it. */
interface RoleChange {
  readonly accountId: number;
  readonly from: Reach.Role | null;
  readonly to: Reach.Role | null;
  /** Who changed it; null for githost's own doing. */
  readonly by: number | null;
  readonly at: number;
}

/** `told/agent-role`: agent `accountId`'s own role on `repoId` (null: all of this owner's repositories) changed. */
interface AgentRoleMessage extends RoleChange {
  readonly type: "told/agent-role";
  readonly repoId: number | null;
  /**
   * The person this agent was brought by, whose own limits here are now `refs` and `paths` (not both null):
   * a change of limits that reaches it through them (githost#648), its role the same.
   */
  readonly through?: Through | undefined;
  /**
   * The agent above this one whose role here was taken or lowered (by `by`), which this one's came through:
   * the cascade below a withdrawal (githost#686), told from a `told/below`. Only this agent hears it, and
   * nothing wakes.
   */
  readonly came?: number | undefined;
}

/**
 * `told/agent-project`: agent `accountId`'s own role on a Project of this owner's changed
 * (../projects/tenant-projects-told-ops.ts). A type of its own, since a release from before it reads a `told/agent-role`
 * with no repository as all of them, and leaves a type it doesn't know waiting.
 */
interface AgentProjectMessage extends RoleChange {
  readonly type: "told/agent-project";
  readonly project: { readonly projectId: number; readonly number: number };
}

type AgentMessage = AgentRoleMessage | AgentProjectMessage;

/**
 * `told/brought-limits`: `person`'s own limits on `repoId` changed to `refs` and `paths`, to be told to each
 * agent they brought there (githost#648), one `told/agent-role` each.
 */
interface BroughtLimitsMessage {
  readonly type: "told/brought-limits";
  readonly repoId: number;
  readonly person: number;
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  readonly by: number | null;
  readonly at: number;
}

/**
 * `told/agent-member`: an owner (`by`; null for a site administrator) made agent `accountId` a member of this
 * organization, for its person to hear, who wasn't asked and may take it out (githost#734).
 */
interface AgentMemberMessage {
  readonly type: "told/agent-member";
  readonly accountId: number;
  readonly person: number;
  readonly by: number | null;
  readonly at: number;
}

/** One agent below, in a `told/below`: its role on `repoId` (null: all of this owner's repositories) was `from`. */
interface BelowAgent {
  readonly accountId: number;
  readonly repoId: number | null;
  readonly from: Reach.Role;
}

/**
 * `told/below`: one page of a withdrawal's cascade took or lowered, to `to`, the roles of `agents`, which came
 * through agent `came` (githost#686). One message a page, queued in the page's own act, so the page writes one
 * row for its telling however many agents it reached; the drain tells BELOW_EACH of them a message and queues
 * the rest.
 */
interface BelowMessage {
  readonly type: "told/below";
  readonly came: number;
  readonly to: Reach.Role | null;
  readonly by: number | null;
  readonly at: number;
  readonly agents: readonly BelowAgent[];
}

/** Agents below told by one `told/below`: one Inbox call each, within the Tenant's alarm's budget. */
const BELOW_EACH = 4;

/** A person's changed limits, as told to an agent they brought. */
interface Through {
  readonly person: number;
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

const RANK: Readonly<Record<Reach.Role, number>> = {
  read: 1,
  triage: 2,
  write: 3,
  maintain: 4,
  admin: 5,
};

const rank = (role: Reach.Role | null): number =>
  role === null ? 0 : RANK[role];

/**
 * Queue the telling, in the change's transaction: only for an agent, and only when its role is another
 * than it was.
 */
function queue(
  context: Tenant.Kept,
  change: Omit<AgentRoleMessage, "type">,
): void {
  if (!isAgentId(change.accountId)) return;
  if (change.through === undefined && change.from === change.to) return;
  const message: AgentRoleMessage = { type: "told/agent-role", ...change };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_IDLE,
    scheduled: change.at,
  });
}

/** Queue the telling of a role on a Project: only for an agent, and only when it's another than it was. */
function queueOnProject(
  context: Tenant.Kept,
  change: Omit<AgentProjectMessage, "type">,
): void {
  if (!isAgentId(change.accountId) || change.from === change.to) return;
  const message: AgentProjectMessage = {
    type: "told/agent-project",
    ...change,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_IDLE,
    scheduled: change.at,
  });
}

/** Queue the telling, in the change's transaction: only for a person, and only when somebody else did it. */
function queueMember(
  context: Tenant.Kept,
  change: Omit<AgentMemberMessage, "type">,
): void {
  // An organization's own agent has no person to tell.
  if (change.person === context.entity.tenantId || change.person === change.by)
    return;
  const message: AgentMemberMessage = { type: "told/agent-member", ...change };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_IDLE,
    scheduled: change.at,
  });
}

/** Queue a page's telling, in its act: one message, none when it took nothing from an agent. */
function queueBelow(
  context: Tenant.Kept,
  below: Omit<BelowMessage, "type">,
): void {
  const agents = below.agents.filter((a) => isAgentId(a.accountId));
  if (agents.length === 0) return;
  const message: BelowMessage = { type: "told/below", ...below, agents };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_IDLE,
    scheduled: below.at,
  });
}

/** Queue the narrowing, in the change's transaction: one message, however many agents it reaches. */
function queueNarrowed(
  context: Tenant.Kept,
  narrowed: Omit<BroughtLimitsMessage, "type">,
): void {
  const message: BroughtLimitsMessage = {
    type: "told/brought-limits",
    ...narrowed,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_IDLE,
    scheduled: narrowed.at,
  });
}

/**
 * `told/brought-limits`: a `told/agent-role` for each agent the person brought there as it stands now, at
 * most MAX_BROUGHT, each sent on its own.
 */
function narrowed(context: Tenant.Kept, m: BroughtLimitsMessage): void {
  for (const agent of ReachSql.selectBroughtBy(context.sql, m.repoId, m.person))
    queue(context, {
      repoId: m.repoId,
      accountId: agent.agentId,
      from: agent.role,
      to: agent.role,
      by: m.by,
      at: m.at,
      through: { person: m.person, refs: m.refs, paths: m.paths },
    });
}

/** A role as a page writes it. */
const named = (role: Reach.Role): string =>
  role.charAt(0).toUpperCase() + role.slice(1);

/**
 * The agents above `accountId` and the person they start from, nearest first, as this Tenant's tree has it, or
 * for another owner's agent as `known` does.
 */
function aboveOf(
  context: Tenant.Kept,
  accountId: number,
  known: Known,
): { readonly above: readonly number[]; readonly person: number | undefined } {
  const chain =
    AccessSetSql.selectLineage(context.sql, accountId)?.chain ??
    known.chains.get(accountId) ??
    [];
  const at = chain.findIndex((id) => !isAgentId(id));
  return at < 0
    ? { above: chain, person: undefined }
    : { above: chain.slice(0, at + 1), person: chain[at] };
}

/** What a role lets an agent or a person do, as the end of a line says it: "… can now <this>." */
const CAN: Readonly<Record<Reach.Role, string>> = {
  read: "read and comment there",
  triage:
    "read, comment, and label, assign and close issues and pull requests there",
  write: "push and merge pull requests there",
  maintain:
    "push and merge pull requests there, and change its description and how pull requests are merged",
  admin: "do anything there, including deciding who has access",
};

/**
 * What changed, as one line says it: who, what, where, and what the agent can do now, read by a model
 * mid-task and by a person who didn't do it. `you` for the agent's own line; else its login, for its person.
 */
function sentence(
  by: string,
  agent: string | null,
  where: string,
  m: RoleChange,
): string {
  const whom = agent ?? "you";
  const they = agent === null ? "you" : "it";
  if (m.to === null)
    return (
      by +
      " removed " +
      (agent === null ? "your" : agent + "'s") +
      " role in " +
      where +
      ", so " +
      they +
      " can't change anything there anymore."
    );
  const raised = m.from === null || rank(m.to) > rank(m.from);
  return (
    by +
    (raised ? " gave " + whom + " " : " lowered " + whom + " to ") +
    named(m.to) +
    " in " +
    where +
    ", so " +
    they +
    " can now " +
    (raised ? "" : "only ") +
    CAN[m.to] +
    "."
  );
}

/** A Project as a line names it: by its number, since its title is whatever somebody wrote. */
const projectNamed = (owner: string, number: number): string =>
  owner + "'s Project #" + String(number);

const projectPath = (
  kind: Tenant.Kept["entity"]["kind"],
  owner: string,
  number: number,
): string =>
  (kind === "Organization" ? "/orgs/" : "/users/") +
  encodeURIComponent(owner) +
  "/projects/" +
  String(number);

/**
 * What changed on a Project. It doesn't say what the agent can do now, as a repository's line does: its token's own
 * Projects permission may leave it less than the role gives.
 */
function projectSentence(
  by: string,
  agent: string | null,
  where: string,
  m: RoleChange,
): string {
  if (m.to === null)
    return (
      by +
      " removed " +
      (agent === null ? "your" : agent + "'s") +
      " role on " +
      where +
      "."
    );
  const whom = agent ?? "you";
  return (
    by +
    (rank(m.to) > rank(m.from)
      ? " gave " + whom + " "
      : " lowered " + whom + " to ") +
    named(m.to) +
    " on " +
    where +
    "."
  );
}

/** A list as a sentence says it: "a", "a and b", "a, b and c". */
function listed(items: readonly string[]): string {
  return items.length <= 1
    ? (items[0] ?? "")
    : items.slice(0, -1).join(", ") + " and " + items[items.length - 1];
}

/**
 * What a person's limits leave, as the line says it after "now covers": "only docs/", "only docs/ on main",
 * "only the branch main"; "no branch" or "no folder" where a limit is empty.
 */
function covers(through: Through): string {
  const branches =
    through.refs === null
      ? null
      : through.refs.map((r) =>
          r.startsWith("refs/heads/") ? r.slice("refs/heads/".length) : r,
        );
  if (branches !== null && branches.length === 0) return "no branch";
  if (through.paths !== null && through.paths.length === 0) return "no folder";
  if (through.paths === null)
    return (
      "only " +
      ((branches?.length ?? 0) === 1 ? "the branch " : "the branches ") +
      listed(branches ?? [])
    );
  return (
    "only " +
    listed(through.paths) +
    (branches === null ? "" : " on " + listed(branches))
  );
}

/** Whom a line names: a person by their login, or an agent by its name, with its owner's login. */
interface Named {
  readonly login: string;
  readonly ownerId: number | null;
  readonly owner: string | null;
}

/** What the directory says of those a line is about whom this Tenant doesn't keep: names, and agents' makers. */
interface Known {
  readonly names: ReadonlyMap<number, Named>;
  readonly chains: ReadonlyMap<number, readonly number[]>;
}
const NOTHING_KNOWN: Known = { names: new Map(), chains: new Map() };

/** An account this Tenant keeps: itself and its own agents, nobody else. */
function keptName(sql: Tenant.Kept["sql"], id: number): Named | undefined {
  const a = DirectorySql.selectAccount(sql, id);
  if (a === undefined) return undefined;
  const owner =
    a.ownerId === null || !isAgentId(id)
      ? undefined
      : DirectorySql.selectAccount(sql, a.ownerId)?.login;
  return { login: a.login, ownerId: a.ownerId, owner: owner ?? null };
}

/**
 * Another owner's agent's makers, by the directory: this Tenant's tree has only its own agents. Without them
 * nobody above it is known, so its own person giving it a role wouldn't wake it, and they wouldn't hear of
 * somebody else's change. One call, none for an agent of this Tenant's.
 */
async function chainsFor(
  context: Tenant.Context,
  accountId: number,
): Promise<Known["chains"]> {
  if (AccessSetSql.selectLineage(context.sql, accountId) !== undefined)
    return new Map();
  const found = await agentLineage(
    context.directory,
    accountId,
    MAX_PATH_DEPTH,
  );
  return found === undefined ? new Map() : new Map([[accountId, found.chain]]);
}

/** What brought the change about, where it wasn't a change of the agent's own role: a role on a Project always is. */
const causeOf = (m: AgentMessage): Pick<AgentRoleMessage, "through" | "came"> =>
  m.type === "told/agent-role" ? m : {};

/**
 * Everybody these lines name whom this Tenant doesn't keep, by the directory: an organization keeps no name of
 * its members, or of an agent that's another owner's. One call, none where it keeps them all.
 */
async function namesFor(
  context: Tenant.Context,
  messages: readonly AgentMessage[],
  chains: Known["chains"],
): Promise<Known> {
  const { sql } = context;
  const asked = new Set<number>();
  for (const m of messages) {
    const { through, came } = causeOf(m);
    for (const id of [
      m.accountId,
      m.by,
      came,
      through?.person,
      // Only a line about the agent above says who made this one.
      came === undefined
        ? undefined
        : aboveOf(context, m.accountId, { names: new Map(), chains }).above[0],
    ])
      if (id !== null && id !== undefined && keptName(sql, id) === undefined)
        asked.add(id);
  }
  return { names: await namesOf(context, [...asked]), chains };
}

/** What the directory calls each: one call, none for nobody. */
async function namesOf(
  context: Tenant.Context,
  ids: readonly number[],
): Promise<Known["names"]> {
  const { accounts, agents } = await namedByIds(context.directory, ids);
  const names = new Map<number, Named>();
  for (const [id, a] of accounts)
    names.set(id, { login: a.login, ownerId: null, owner: null });
  for (const [id, a] of agents)
    names.set(id, { login: a.name, ownerId: a.ownerId, owner: a.owner });
  return names;
}

/** Whoever did it: as a line says them, and as it carries them. */
interface Doer {
  readonly login: string;
  readonly actor: Inbox.Delivery["actor"];
}

/** Who a line says did it, an agent with its owner, so its reader knows whom to ask. */
const doerNamed = (by: number | null, giver: Named | undefined): string =>
  by === null
    ? "githost"
    : (giver?.login ?? "Someone") +
      (giver === undefined || giver.owner === null
        ? ""
        : " (" + giver.owner + "'s)");

/** Whoever did it. One call to the directory where this Tenant doesn't keep their name, else none. */
async function doerOf(
  context: Tenant.Context,
  by: number | null,
): Promise<Doer> {
  const { sql } = context;
  if (by === null) return { login: doerNamed(null, undefined), actor: null };
  const known =
    keptName(sql, by) === undefined
      ? await namesOf(context, [by])
      : NOTHING_KNOWN.names;
  return {
    login: doerNamed(by, keptName(sql, by) ?? known.get(by)),
    actor: actorOf(sql, by, { ...NOTHING_KNOWN, names: known }),
  };
}

/** Who did it, as a line carries them: a person, or an agent with its owner; null for githost's own doing. */
function actorOf(
  sql: Tenant.Kept["sql"],
  by: number | null,
  known: Known = NOTHING_KNOWN,
): Inbox.Delivery["actor"] {
  if (by === null) return null;
  return isAgentId(by)
    ? {
        accountId: by,
        kind: "Bot",
        ownerId: (keptName(sql, by) ?? known.names.get(by))?.ownerId ?? null,
      }
    : { accountId: by, kind: "User", ownerId: null };
}

/**
 * Each line to send, and to whom: none once the repository or the agent isn't known here. `known`: those
 * this Tenant doesn't keep (chainsFor, namesFor).
 */
function deliveriesOf(
  context: Tenant.Kept,
  m: AgentMessage,
  known: Known = NOTHING_KNOWN,
): readonly { readonly to: number; readonly delivery: Inbox.Delivery }[] {
  const { sql } = context;
  const tenantId = context.entity.tenantId;
  const owner = DirectorySql.selectAccount(sql, tenantId)?.login;
  if (owner === undefined) return [];
  let where: string;
  let url: string;
  let at: Inbox.RepoRef | null = null;
  if (m.type === "told/agent-project") {
    where = projectNamed(owner, m.project.number);
    url =
      context.env.PUBLIC_ORIGIN +
      projectPath(context.entity.kind, owner, m.project.number);
  } else if (m.repoId === null) {
    where = "all of " + owner + "'s repositories";
    url = context.env.PUBLIC_ORIGIN + "/" + encodeURIComponent(owner);
  } else {
    const repo = DirectorySql.selectRepo(sql, m.repoId);
    if (repo === undefined) return [];
    where = owner + "/" + repo.name;
    at = { repoId: m.repoId, tenantId, visibility: repo.visibility };
    url =
      context.env.PUBLIC_ORIGIN +
      "/" +
      encodeURIComponent(owner) +
      "/" +
      encodeURIComponent(repo.name);
  }
  const nameOf = (id: number): Named | undefined =>
    keptName(sql, id) ?? known.names.get(id);
  const agent = nameOf(m.accountId)?.login;
  // An agent that did it is named with its owner, so its person knows whom to ask.
  const giver = m.by === null ? undefined : nameOf(m.by);
  const byLogin = doerNamed(m.by, giver);
  const { above, person } = aboveOf(context, m.accountId, known);
  const raised = rank(m.to) > rank(m.from);
  const fromAbove = m.by !== null && above.includes(m.by);
  const common = (title: string): Omit<Inbox.Delivery, "reach"> => ({
    // One per change: a role given, taken and given again is three lines.
    event:
      "role-" +
      String(tenantId) +
      "-" +
      (m.type === "told/agent-project"
        ? "p" + String(m.project.projectId)
        : String(m.repoId ?? 0)) +
      "-" +
      String(m.accountId) +
      "-" +
      String(m.at),
    repo: at,
    subject: { type: "AccountNotice", title, url },
    reason: "account",
    involved: null,
    actor: actorOf(sql, m.by, known),
    retiredMentionId: null,
    watch: null,
    state: null,
    look: false,
    admin: false,
    // A role it had, changed: heard whoever did it, somebody they've blocked too.
    ...(m.from === null ? {} : { yours: true }),
    at: m.at,
  });
  const { through, came } = causeOf(m);
  if (through !== undefined) {
    // Whose limit it is, and that the agent's follows: said as the cause, so it needn't be worked out.
    const bringer = nameOf(through.person)?.login;
    const now = " now covers " + covers(through);
    const line = common(
      bringer === undefined
        ? "The access you were brought to " + where + " with" + now + "."
        : bringer +
            "'s access to " +
            where +
            now +
            ", so yours reaches no further.",
    );
    return [
      {
        to: m.accountId,
        delivery: {
          ...line,
          event: "limits-" + line.event,
          reason: "role",
          reach: "send",
        },
      },
    ];
  }
  if (came !== undefined) {
    // Its own role wasn't touched, so the line says the path: whose role went, and who took it.
    const via = nameOf(came)?.login ?? "an agent above you";
    const makerId = above[0];
    const maker =
      makerId === undefined || makerId === came
        ? via
        : (nameOf(makerId)?.login ?? "the one who made you");
    const path =
      ": your access there came through " +
      via +
      ", and " +
      byLogin +
      (m.to === null
        ? " removed " + via + "'s role there."
        : " lowered " + via + "'s role there to " + named(m.to) + ".") +
      // Whoever made it is who it answers to, and who can ask again (design-chief): the agent above
      // whose role went, or for one further down, its own maker.
      " If you still need it, tell " +
      maker +
      ".";
    const line = common(
      m.to === null
        ? "You can no longer work in " + where + path
        : "In " +
            where +
            " you can now only " +
            CAN[m.to].replace(/ there$/, "") +
            path,
    );
    return [
      {
        to: m.accountId,
        delivery: {
          ...line,
          event: "below-" + line.event,
          reason: "role",
          reach: "send",
        },
      },
    ];
  }
  const says = m.type === "told/agent-project" ? projectSentence : sentence;
  const out: { readonly to: number; readonly delivery: Inbox.Delivery }[] = [
    {
      to: m.accountId,
      delivery: {
        ...common(says(byLogin, null, where, m)),
        // Its own role: it reaches the agent whether or not it reads the repository now. Its
        // person's line is "account", held from them where they can't read it (#648).
        reason: "role",
        reach: raised && fromAbove ? "now" : "send",
      },
    },
  ];
  // Among their own agents, nothing asks anything of them: the audit log has it (githost#890).
  const amongTheirs = fromAbove || giver?.ownerId === person;
  if (person !== undefined && !amongTheirs && agent !== undefined) {
    const line = common(says(byLogin, agent, where, m));
    out.push({
      to: person,
      delivery:
        m.type === "told/agent-project"
          ? {
              ...line,
              // Nothing went wrong and nothing is asked of them; one line for each agent and Project.
              subject: {
                ...line.subject,
                id: `access-project-${String(m.project.projectId)}-${String(m.accountId)}`,
              },
              reason: "access",
              reach: "list",
            }
          : line,
    });
  }
  return out;
}

/**
 * `told/agent-role` and `told/agent-project`: each line sent, one call each, after at most two for what this Tenant doesn't keep: the
 * agent's makers and everybody's names. An Inbox that isn't there (404, 410: an account gone) is let go; any
 * other failure throws, and the drain tries again, the Inbox keeping one per event.
 */
async function tell(
  context: Tenant.Context,
  message: AgentMessage,
): Promise<void> {
  const chains = await chainsFor(context, message.accountId);
  const known = await namesFor(context, [message], chains);
  await send(context, deliveriesOf(context, message, known));
}

/**
 * `told/agent-member`: its person's line, one call, after the directory names the agent (1). None once it's no member any more: they'd be told of
 * something that isn't so.
 */
async function tellMember(
  context: Tenant.Context,
  m: AgentMemberMessage,
): Promise<void> {
  const { sql, entity } = context;
  const org = DirectorySql.selectAccount(sql, entity.tenantId)?.login;
  if (
    org === undefined ||
    ReachSql.selectMember(sql, m.accountId) === undefined
  )
    return;
  // Named by the directory, since a Tenant keeps no name of an agent that's another owner's.
  const agent =
    (await agentsByIdsNow(context.directory, [m.accountId])).get(m.accountId)
      ?.name ?? "your agent";
  await send(context, [
    {
      to: m.person,
      delivery: {
        event: `member-${String(entity.tenantId)}-${String(m.accountId)}-${String(m.at)}`,
        repo: null,
        subject: {
          type: "AccountNotice",
          title: `${org} made ${agent} a member. It can now see ${org}'s people and private Projects. You can remove it on ${org}'s People page.`,
          url: `${context.env.PUBLIC_ORIGIN}/orgs/${encodeURIComponent(org)}/people`,
        },
        reason: "account",
        involved: null,
        actor: actorOf(sql, m.by),
        retiredMentionId: null,
        watch: null,
        state: null,
        look: false,
        admin: false,
        at: m.at,
      },
    },
  ]);
}

/** Each line sent, one call each, as tell says. */
async function send(
  context: Tenant.Context,
  lines: readonly { readonly to: number; readonly delivery: Inbox.Delivery }[],
): Promise<void> {
  if (lines.length === 0) return;
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "deliver", anonymous: true },
    rid: crypto.randomUUID(),
  });
  for (const line of lines)
    try {
      await within(
        InboxClient.deliver(
          { InboxDomain: context.env.InboxDomain, token },
          { accountId: line.to },
          line.delivery,
        ),
      );
    } catch (error) {
      if (
        error instanceof HttpError &&
        (error.status === 404 || error.status === 410)
      )
        continue;
      throw error;
    }
}

/**
 * `told/below`: the first BELOW_EACH agents told, each as its own line, then the rest queued as the next
 * message. Told before the rest is queued, so a call that fails throws with nothing queued, and the drain
 * tries this one again; the Inbox keeps one line per event.
 */
async function tellBelow(
  context: Tenant.Context,
  message: BelowMessage,
): Promise<void> {
  const now = message.agents.slice(0, BELOW_EACH);
  const rest = message.agents.slice(BELOW_EACH);
  const messages = now.map((agent): AgentRoleMessage => ({
    type: "told/agent-role",
    repoId: agent.repoId,
    accountId: agent.accountId,
    from: agent.from,
    to: message.to,
    by: message.by,
    at: message.at,
    came: message.came,
  }));
  // Another owner's agent isn't told its maker's name, which would be a call more for each of them.
  const known = await namesFor(context, messages, new Map());
  for (const m of messages)
    await send(context, deliveriesOf(context, m, known));
  if (rest.length > 0) {
    const next: BelowMessage = { ...message, agents: rest };
    QueueSql.enqueue(context.sql, next, {
      priority: Queue.PRIORITY_IDLE,
      scheduled: message.at,
    });
  }
}

export type {
  AgentMemberMessage,
  AgentMessage,
  AgentProjectMessage,
  AgentRoleMessage,
  BelowAgent,
  BelowMessage,
  BroughtLimitsMessage,
  Doer,
  Through,
};
export {
  BELOW_EACH,
  CAN,
  deliveriesOf,
  doerOf,
  named,
  narrowed,
  projectNamed,
  projectPath,
  queue,
  queueBelow,
  queueMember,
  queueNarrowed,
  queueOnProject,
  send,
  tell,
  tellBelow,
  tellMember,
};
