// The reach aspect's queued work: filling and refreshing members' logins (reach-logins-ops.ts),
// one bounded step at a time behind member_logins_state's mark; and telling auth a member left, so
// the credentials they made for the organization's agents end; and an invitation's
// notice to the Inbox of whoever answers it (reach-invited-ops.ts); and deleting what a removed team
// left, a page a step (ReachOps.teamGone); and keeping team_ranks caught up (TeamRanksOps.step).
import { MAX_LOOKUP } from "@githost/directory/read";
import type {
  MemberLeftMessage,
  OwnerDemotedMessage,
} from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as AuditNames from "../audit-names.ts";
import * as TenantProjectsToldOps from "../projects/tenant-projects-told-ops.ts";
import type * as Tenant from "../tenant.ts";
import { TOLD_AT_ONCE } from "./reach-askers.ts";
import * as AccessSetOps from "./access-set-ops.ts";
import * as OwnersOps from "./owners-ops.ts";
import * as ReachAskersOps from "./reach-askers-ops.ts";
import * as ReachInvitedOps from "./reach-invited-ops.ts";
import * as ReachLoginsOps from "./reach-logins-ops.ts";
import * as ReachOps from "./reach-ops.ts";
import * as ReachSql from "./reach-sql.ts";
import * as ReachPersonToldOps from "./reach-person-told-ops.ts";
import * as ReachAgentToldOps from "./reach-agent-told-ops.ts";
import * as ReachToldOps from "./reach-told-ops.ts";
import * as TeamRanksOps from "./team-ranks-ops.ts";

interface ReachLoginsMessage {
  readonly type: "reach/logins";
}

/** A member left at `at`: auth hears it on `githost-member-left`. Queued with the removal. */
interface ReachMemberLeftMessage {
  readonly type: "reach/member-left";
  readonly memberId: number;
  readonly at: number;
}

/** An owner became a member at `at`: auth hears it on `githost-member-left`. Queued with the change. */
interface ReachOwnerDemotedMessage {
  readonly type: "reach/owner-demoted";
  readonly memberId: number;
  readonly at: number;
}

/** A role changed: the repositories holding an older answer are told, a page a message. */
interface ReachForgetMessage {
  readonly type: "reach/forget";
}

/** The owners changed: the directory's copy of them is written. */
interface ReachOwnersMessage {
  readonly type: "reach/owners";
}

type ReachMessage =
  | ReachLoginsMessage
  | AuditNames.Message
  | ReachMemberLeftMessage
  | ReachOwnerDemotedMessage
  | ReachForgetMessage
  | AccessSetOps.WithdrawnMessage
  | AccessSetOps.MadeCopyMessage
  | AccessSetOps.LimitedMessage
  | AccessSetOps.MovedMessage
  | AccessSetOps.RetiredMessage
  | ReachOps.TeamGoneMessage
  | ReachOps.BroughtEndedMessage
  | ReachOps.BlockedRolesMessage
  | TeamRanksOps.Message
  | ReachOwnersMessage
  | ReachInvitedOps.InvitedMessage
  | ReachInvitedOps.InviteOverMessage
  | ReachToldOps.ToldMessage
  | ReachAgentToldOps.AgentMemberMessage
  | ReachAgentToldOps.AgentRoleMessage
  | ReachAgentToldOps.AgentProjectMessage
  | ReachAgentToldOps.BelowMessage
  | ReachAgentToldOps.BroughtLimitsMessage
  | ReachPersonToldOps.PersonMessage
  | TenantProjectsToldOps.ProjectToldMessage;

const reachPolicies: Queue.Policies<ReachMessage> = {
  "reach/logins": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Scheduled: a new member's login waits for it, and the daily sweep is how a rename reaches the order. The receiver never throws: a failed directory read queues its own successor a minute on, and a mark whose message was lost stops blocking after a day.",
    cost: 1,
    rows: {
      read: 18,
      // 4 of them queue the day's check of the audit log's names (audit-names.ts), when none waits.
      written: 12,
      each: { read: 6, written: 3, most: ReachLoginsOps.LOGINS_STEP },
    },
  },
  "reach/audit-names": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "The only way a deleted account's name leaves the audit log when the account was never a member here. A failed directory read throws, and the drain tries it again; the last page queues the next day's walk.",
    cost: 1,
    // Its items are the names it checks: 1 read each, and a renamed or deleted one's rows besides.
    rows: {
      read: 12,
      written: 6,
      each: { read: 4, written: 3, most: AuditNames.NAMES_STEP },
    },
  },
  "reach/member-left": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued in the removal's transaction: the only way auth hears that the tokens this member made for the organization's agents must end. A failed send throws, and the drain tries it again.",
    cost: 1,
    rows: { read: 20, written: 4 },
  },
  "reach/owner-demoted": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued in the role change's transaction: the only way auth hears that the tokens this owner made for the organization's agents must end. A failed send throws, and the drain tries it again.",
    cost: 1,
    rows: { read: 20, written: 4 },
  },
  "reach/forget": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued in the change's transaction, one page of repositories a message: until a repository is told, a removed member's reads of it go on for up to a minute. A failed call throws, and the drain tries it again.",
    cost: TOLD_AT_ONCE,
    rows: { read: 20, written: 4 },
  },
  "reach/withdrawn": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Queued with the withdrawal mark, one page of its subtree a message: until the cascade clears the mark, the rows below it stay, refused by the mark but listed at their agents' homes. A step that throws leaves its cursor where it was, and the drain tries it again. Before the first page, it asks the directory for the paths of rows that lack one, at most PATHS_PAGE reads a message.",
    cost: AccessSetOps.PATHS_PAGE,
    // CASCADE_PAGE (50) rows a page, a step taking one kind of page (removals-paged.test.ts, 2026-12-21):
    // - agents below, audited as one entry and told in one message (githost#686): about 5 written and 18
    //   read an agent, its role row's delete with its logins count and the shut_out that keeps it out;
    //   931 read and 266 written for a full page. Their triggers' reads stay: they keep logins, reach marks
    //   and codespaces due right for every write, worth more than the reads (≤ 6 written and ≤ 20 read an
    //   agent, held in removals-paged.test.ts);
    // - a person's own rows as they leave, each audited as itself: 994 read and 607 written for a full
    //   page (a page of their invitations is a step of its own);
    // - a page of their places on teams: 469 read and about 456 written.
    rows: { read: 1200, written: 650 },
  },
  "reach/team-gone": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Queued with a team's removal, one page of what it left a message: lost, its memberships and grants would stay, refused by every reader (the team is gone) but never deleted, and the team's note with them. The page and the next message are one transaction, so a step that throws runs again.",
    cost: 0,
    // TEAM_GONE_PAGE (50) rows a page, each with its indexes, its audit entry and reach/0033's triggers,
    // which note each person's and repository's ranks to be worked out again (about 3 more reads a row):
    // measured 465 read and 457 written for a full page of a team's 120 members and 120 grants, 101 and 98
    // for the whole of one with 5 of each (reach-rows.test.ts), the message's own dispatch included.
    rows: { read: 600, written: 500 },
  },
  "reach/brought-ended": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Queued with an organization's no to people bringing their own agents (githost#648), one page of the rows it ended a message: they stand no more from the no itself, but lost, they'd stay listed as collaborators and the agents below them would keep their rows. The page and the next message are one transaction, so a step that throws runs again.",
    cost: 0,
    // BROUGHT_ENDED_PAGE (20) rows a page, each with its path, its indexes and audit entry, a told message
    // and a withdrawal mark queued for the agents below, and its views. Worked out from the code, not
    // measured yet: about 25 read and 18 written a row.
    rows: { read: 600, written: 450 },
  },
  "reach/blocked-roles": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Queued with a block of somebody with more roles on deleted repositories than its act takes away (BLOCKED_ROLES_PAGE), one page a message: lost, restoring one of the rest would give a blocked person's role back. The page and the next message are one transaction, so a step that throws runs again.",
    cost: 0,
    // As reach/brought-ended: BLOCKED_ROLES_PAGE (20) rows a page, each with its indexes and audit entry, a told
    // message and its views. Not measured yet.
    rows: { read: 600, written: 450 },
  },
  "reach/team-ranks": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued in the act that changes a team's place or grant, one page of one change a message: lost, someone added to a team, or a team granted a repository, wouldn't hold what it gives until another change there queues it again (a removal is exact from its act whatever this does, read from the person's places until then). The page and the next message are one transaction, so a step that throws runs again.",
    cost: 0,
    // STEP_WORK (50): that many rows raised, or as many written again as read about 500 rows (READS_A_WORK
    // 10 a work). A step may pass that by its last call, and each call reads at most one page of a person's
    // places (TeamRanksSql.refresh, PLACES_PAGE 25: the page, its grants' seeks and the write, about 110),
    // however many teams they're on (#685). So 500 + 110 and the message's own: 650. Measured 275 read and
    // 48 written for people on 5 teams, 522 and 56 on 120 (reach-rows.test.ts).
    rows: { read: 650, written: 200 },
  },
  "reach/limited": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued with an agent's new branch or path limits, one page of the rows below it a message: lost, an agent it made would be free of them once it retires. The rows and the next page are one transaction, so a step that throws runs again. Before the first page it learns missing paths, as reach/withdrawn does.",
    cost: AccessSetOps.PATHS_PAGE,
    // CASCADE_PAGE (50) rows a page: 9 written a row, or 15 where "all of" takes a row of its own there.
    // Read: about 24 a row (measured 1214 for a page of "all of" rows that each take a row of their own).
    rows: { read: 1400, written: 800 },
  },
  "reach/made-copy": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "Queued as an agent another agent made first appears at its home, one page or one other owner's Tenant a message: lost, the agent lacks what its maker would have given it until someone gives it by hand. A failed call throws, and the drain tries it again.",
    cost: 1,
    // COPY_PAGE (25) rows a page, as POST /reach/agents/:accountId/like.
    rows: { read: 850, written: 400 },
  },
  "reach/moved": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Queued as an agent's chain changes, one other Tenant it has a place at a message: lost, what's withdrawn there from its new maker wouldn't reach it until its next request there names its makers. A failed call throws, and the drain tries it again. Told twice, it changes nothing.",
    // Its path read from the directory, where this Tenant's copy of its tree has gone, and the other Tenant told.
    cost: 2,
    rows: { read: 600, written: 420 },
  },
  "reach/retired": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Queued as an agent's retirement arrives, one page of its rows a message: they give it nothing, since it stays retired, but a repository would go on listing it as a collaborator. The rows and the next page are one transaction, so a step that throws runs again.",
    cost: 0,
    // CASCADE_PAGE (50) rows a page, each with its indexes and audit entry, whose trigger first looks whether
    // a withdrawal's page stands it aside (access-set 0004): measured 628 read and 456 written for a full page (access-rows).
    rows: { read: 680, written: 500 },
  },
  "reach/owners": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Queued with a change of owners: until it runs, a revoke may not say it leaves this organization without one. The receiver never throws: a failed write queues the next try a minute on, and one that was lost is queued again when the object next wakes.",
    cost: 1,
    // Its items are the page of owners it sends (OwnersSql.selectOwnerIds): 111 and 2 at a full one.
    rows: {
      read: 12,
      written: 4,
      each: { read: 2, written: 0, most: MAX_LOOKUP },
    },
  },
  "told/invited": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued in the invitation's transaction: the only way the invitee, or an invited agent's person, hears of it in their Inbox (it still lists, unannounced, if lost). A failed call throws, and the drain tries it again; the Inbox keeps one per event.",
    cost: 1,
    // At most six rows, each by its key, and the queue's own. Worked out from the code, not measured.
    rows: { read: 12, written: 2 },
  },
  "told/invite-over": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued in the transaction that ends an invitation, and as one is made for when it runs out: without it the invitation stays ready for whoever answers it. A failed call throws, and the drain tries it again; the Inbox keeps the newest.",
    cost: 1,
    // The invitation, by its key, and the queue's own. Worked out from the code, not measured.
    rows: { read: 5, written: 2 },
  },
  "told/role": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued in a direct grant's transaction: the only way the repository's webhooks hear that a collaborator was added, changed or removed. A failed call throws, and the drain tries it again; the repository records one.",
    cost: 1,
    // One call, with what to say in the message: the Tenant's own tables aren't read.
    rows: { read: 5, written: 2 },
  },
  "told/agent-role": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued in the transaction that changed an agent's own role: the only way the agent, and its person where somebody else changed it, hear of it (githost#674). A failed call throws, and the drain tries it again; the Inbox keeps one per event.",
    // The makers of another owner's agent; the names this Tenant doesn't keep, in one; the agent; its person.
    cost: 4,
    // The owner, the repository, the agent, who did it and the agent's tree, each by its key, those named twice
    // (which names to ask for, then the line), and the queue's own. Worked out from the code, not measured.
    rows: { read: 20, written: 2 },
  },
  "told/agent-project": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued as told/project is worked through: the only way an agent, and its person where somebody else changed it, hear of a role on a Project (githost#1175). A failed call throws, and the drain tries it again; the Inbox keeps one per event.",
    // As told/agent-role, without a repository to read.
    cost: 4,
    rows: { read: 20, written: 2 },
  },
  "told/agent-member": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued in the transaction that made somebody's agent a member of this organization: the only way its person, who wasn't asked, hears of it and that they can take it out (githost#734). A failed call throws, and the drain tries it again; the Inbox keeps one per event.",
    cost: 2,
    // The organization and the agent's member row, each by its key, and the queue's own. Worked out from the
    // code, not measured.
    rows: { read: 8, written: 2 },
  },
  "told/person": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued in the transaction that changed what a person may do here: the only way they hear of it, since it applies at once with nothing for them to accept (githost#1175). A failed call throws, and the drain tries it again; the Inbox keeps one per event.",
    // The name of whoever did it, where this Tenant doesn't keep it, and the person's Inbox twice.
    cost: 3,
    // The owner, whoever did it and theirs, each by its key; then the most any one takes: a repository, the
    // person's row there and every way in (rankOn), or a team, their place on it and COUNTED + 1 of its
    // repositories, each with its listing. And the queue's own. The largest is a large team's (tenant-domain.test.ts).
    rows: { read: 60, written: 2 },
  },
  "told/project": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued just before a Project of this owner's changes the roles it gives by name: the only way those people and agents hear of it (githost#1175). A failed call throws with nothing queued, and the drain tries it again; the Inbox keeps one line per event.",
    // The Project, asked what it gives them now.
    cost: 1,
    // For each of a page: whether they left or are blocked, their membership, and which of the Project's teams
    // they're in; then a line queued, and one counted for somebody from outside. Worked out from the code, not measured.
    rows: {
      read: 10,
      written: 4,
      each: { read: 280, written: 6, most: TenantProjectsToldOps.PAGE },
    },
  },
  "told/below": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued in the act of one page of a withdrawal's cascade: the only way the agents below whose roles it took or lowered hear why (githost#686). A failed call throws with nothing more queued, and the drain tries it again; the Inbox keeps one line per event.",
    // One call each, and one for the names this Tenant doesn't keep, whoever they're for.
    cost: ReachAgentToldOps.BELOW_EACH + 1,
    // For each of BELOW_EACH agents, told/agent-role's reads (the owner, the repository, the agent, who did
    // it, the one above and the agent's tree, each by its key, those named twice); the queue's own, and the rest
    // queued as one row. Worked out from the code, not measured.
    rows: { read: 24 * ReachAgentToldOps.BELOW_EACH + 2, written: 4 },
  },
  "told/brought-limits": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "Queued in the transaction that narrowed a person's branches or folders on a repository: the only way the agents they brought there hear that their own work there narrowed with it (githost#648). It only queues one told/agent-role each, so it can't fail halfway.",
    cost: 0,
    // The person's brought rows, at most MAX_BROUGHT by the index, and a told/agent-role queued for each (its
    // row, its index entry), and the queue's own. Worked out from the code, not measured.
    rows: {
      read: 5,
      written: 2,
      each: { read: 1, written: 3, most: ReachSql.MAX_BROUGHT },
    },
  },
};

async function receiveReachMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: ReachMessage,
): Promise<void> {
  switch (message.type) {
    case "reach/logins":
      await ReachLoginsOps.step(access.context, Date.now());
      return;
    case "reach/audit-names":
      await AuditNames.step(access.context, message.after, Date.now());
      return;
    case "reach/forget":
      await ReachAskersOps.tellQueued(access.context);
      return;
    case "reach/withdrawn":
      await AccessSetOps.withdrawn(access.context, message, Date.now());
      return;
    case "reach/limited":
      await AccessSetOps.limited(access.context, message, Date.now());
      return;
    case "reach/made-copy":
      await AccessSetOps.copyStep(access.context, message, Date.now());
      return;
    case "reach/moved":
      await AccessSetOps.movedStep(access.context, message, Date.now());
      return;
    case "reach/retired":
      AccessSetOps.retiredStep(access.context, message);
      return;
    case "reach/team-gone":
      ReachOps.teamGone(access.context, Date.now());
      return;
    case "reach/brought-ended":
      ReachOps.broughtEnded(access.context, Date.now());
      return;
    case "reach/blocked-roles":
      ReachOps.blockedRoles(access.context, message, Date.now());
      return;
    case "reach/team-ranks":
      TeamRanksOps.step(access.context, Date.now());
      return;
    case "reach/owners":
      await OwnersOps.tellQueued(access.context, Date.now());
      return;
    case "told/invited":
      await ReachInvitedOps.tell(access.context, message);
      return;
    case "told/invite-over":
      await ReachInvitedOps.tellOver(access.context, message);
      return;
    case "told/role":
      await ReachToldOps.tell(access.context, message);
      return;
    case "told/agent-role":
    case "told/agent-project":
      await ReachAgentToldOps.tell(access.context, message);
      return;
    case "told/agent-member":
      await ReachAgentToldOps.tellMember(access.context, message);
      return;
    case "told/person":
      await ReachPersonToldOps.tell(access.context, message);
      return;
    case "told/project":
      await TenantProjectsToldOps.look(access.context, message, Date.now());
      return;
    case "told/below":
      await ReachAgentToldOps.tellBelow(access.context, message);
      return;
    case "told/brought-limits":
      ReachAgentToldOps.narrowed(access.context, message);
      return;
    case "reach/member-left": {
      const { context } = access;
      const sent: MemberLeftMessage = {
        kind: "member-left",
        orgId: context.entity.tenantId,
        memberId: message.memberId,
        at: message.at,
      };
      await context.env.MemberLeftQueue.send(sent);
      return;
    }
    case "reach/owner-demoted": {
      const { context } = access;
      const sent: OwnerDemotedMessage = {
        kind: "owner-demoted",
        orgId: context.entity.tenantId,
        memberId: message.memberId,
        at: message.at,
      };
      await context.env.MemberLeftQueue.send(sent);
      return;
    }
    default:
      return Queue.unknownMessage(message);
  }
}

export type { ReachMessage as Message };
export { reachPolicies as policies, receiveReachMessage as receive };
