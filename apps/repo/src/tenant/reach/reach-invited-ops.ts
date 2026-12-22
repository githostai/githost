// An invitation, told in the Inbox of whoever answers it: the invitee, or an invited agent's person
// (its home, as views-ops homeOf reads it), with GitHub's `invitation` reason and a
// RepositoryInvitation subject, or an OrganizationInvitation one with no repository (only a person is
// invited to an organization). Queued in the invitation's transaction (`told/invited`, a lane of its
// own, after the Tenant's other work) and sent from the drain: one call. The Inbox keeps one per event, so a send tried again is one
// notification, and somebody invited again hears it again.
//
// It's ready for them until it's answered, taken back or runs out (inbox slots/asks.ts, its `ask` facet):
// `told/invite-over` says so, queued where it ends, and from the start for when it would run out, since
// nothing sweeps one that did. Quiet: nobody is told of it.
import { isAgentId } from "@githost/directory/read";
import { invitationId } from "@githost/github-shapes/invitations";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "../../inbox/inbox-client.ts";
import type * as Inbox from "../../inbox/inbox.ts";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Tenant from "../tenant.ts";
import type * as Reach from "./reach.ts";
import * as ReachSql from "./reach-sql.ts";
import { within } from "./within.ts";

/** `told/invited`: the invitation `inviteId` was made here at `at`. */
interface InvitedMessage {
  readonly type: "told/invited";
  readonly inviteId: number;
  readonly at: number;
}

/**
 * `told/invite-over`: an invitation is nobody's to answer any more. It says all it needs, since its
 * row, and maybe its repository's, has gone by then.
 */
interface InviteOverMessage {
  readonly type: "told/invite-over";
  readonly inviteId: number;
  readonly to: number;
  readonly repo: Inbox.RepoRef | null;
  readonly url: string;
  /** When it ended. */
  readonly at: number;
  /** Said as it was made, for when it runs out: nothing to say where it was answered or renewed. */
  readonly ranOut: boolean;
}

/** An invitation, as what's told of its end needs it. */
interface Ending {
  readonly inviteId: number;
  readonly inviteeId: number;
  readonly repoId: number | null;
}

/** Queue that `i` ended, or will have at `at` (`ranOut`), in the caller's transaction. */
function over(
  context: Tenant.Context,
  i: Ending,
  at: number,
  ranOut = false,
): void {
  const { sql } = context;
  const to = hearerOf(context, i.inviteeId);
  if (to === null) return;
  const repo =
    i.repoId === null ? null : DirectorySql.selectRepo(sql, i.repoId);
  const url = urlOf(context, i.inviteId, i.repoId);
  if (repo === undefined || url === null) return;
  const message: InviteOverMessage = {
    type: "told/invite-over",
    inviteId: i.inviteId,
    to,
    repo:
      repo === null
        ? null
        : {
            repoId: repo.repoId,
            tenantId: context.entity.tenantId,
            visibility: repo.visibility,
          },
    url,
    at,
    ranOut,
  };
  QueueSql.enqueue(sql, message, {
    priority: Queue.PRIORITY_IDLE,
    scheduled: at,
  });
}

/** The invitation's address, which its line is known by; null where the organization's name isn't known here. */
function urlOf(
  context: Tenant.Context,
  inviteId: number,
  repoId: number | null,
): string | null {
  const { tenantId } = context.entity;
  const api = context.env.PUBLIC_ORIGIN + "/api/v3/user/";
  if (repoId !== null)
    return (
      api + "repository_invitations/" + String(invitationId(tenantId, inviteId))
    );
  const owner = DirectorySql.selectAccount(context.sql, tenantId)?.login;
  return owner === undefined
    ? null
    : api + "memberships/orgs/" + encodeURIComponent(owner);
}

/**
 * Queue the Inbox notice for an invitation just written, in its transaction. `replaced`: the one it
 * takes the place of, whose line ends where it had another id. An organization's has one address, so one line.
 */
function queue(
  context: Tenant.Context,
  i: Reach.Invitation,
  replaced: ReachSql.EndedInvitation | undefined,
): void {
  if (
    replaced !== undefined &&
    replaced.repoId !== null &&
    replaced.inviteId !== i.inviteId
  )
    over(context, { ...replaced, inviteeId: i.inviteeId }, i.createdAt);
  const message: InvitedMessage = {
    type: "told/invited",
    inviteId: i.inviteId,
    at: i.createdAt,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_IDLE,
    scheduled: i.createdAt,
  });
  over(context, i, i.expiresAt, true);
}

/** Whose Inbox hears of an invitation to `inviteeId`: a person themself, an agent its home; null for none known. */
function hearerOf(context: Tenant.Context, inviteeId: number): number | null {
  if (!isAgentId(inviteeId)) return inviteeId;
  const a = DirectorySql.selectAccount(context.sql, inviteeId);
  if (a?.kind === "Bot" && a.ownerId !== null) return a.ownerId;
  return ReachSql.selectAgentHome(context.sql, inviteeId);
}

const eventOf = (context: Tenant.Context, inviteId: number): string =>
  "invitation-" + String(invitationId(context.entity.tenantId, inviteId));

/** Whose Inbox hears the invitation, and what: null once it, its repository or a hearer is gone. */
function deliveryOf(
  context: Tenant.Context,
  message: InvitedMessage,
): { readonly to: number; readonly delivery: Inbox.Delivery } | null {
  const { sql } = context;
  const row = ReachSql.selectInvitation(sql, message.inviteId);
  // Answered or withdrawn before it was told: nothing is waiting for anyone.
  if (row === undefined) return null;
  const to = hearerOf(context, row.inviteeId);
  if (to === null) return null;
  const tenantId = context.entity.tenantId;
  const owner = DirectorySql.selectAccount(sql, tenantId)?.login ?? null;
  const url = urlOf(context, row.inviteId, row.repoId);
  if (url === null) return null;
  const common: Omit<Inbox.Delivery, "repo" | "subject"> = {
    // With when it was made: the newest invitation's number is given again once it's withdrawn or declined.
    event: eventOf(context, row.inviteId) + "-" + String(row.createdAt),
    reason: "invitation",
    involved: null,
    actor: {
      accountId: row.invitedBy,
      kind: isAgentId(row.invitedBy) ? "Bot" : "User",
      ownerId: null,
    },
    retiredMentionId: null,
    watch: null,
    state: { v: message.at, now: { ask: "1" }, was: { ask: "0" } },
    look: false,
    admin: false,
    at: message.at,
  };
  if (row.kind === "org") {
    if (owner === null) return null;
    return {
      to,
      delivery: {
        ...common,
        repo: null,
        subject: {
          type: "OrganizationInvitation",
          title: "Invitation to join " + owner,
          url,
        },
      },
    };
  }
  if (row.repoId === null) return null;
  const repo = DirectorySql.selectRepo(sql, row.repoId);
  if (repo === undefined) return null;
  const where = owner === null ? repo.name : owner + "/" + repo.name;
  // An agent's is told to its person, so it names the agent: by login when this Tenant knows it.
  const invitee =
    to === row.inviteeId
      ? null
      : (DirectorySql.selectAccount(sql, row.inviteeId)?.login ?? "your agent");
  return {
    to,
    delivery: {
      ...common,
      repo: { repoId: repo.repoId, tenantId, visibility: repo.visibility },
      subject: {
        type: "RepositoryInvitation",
        title:
          invitee === null
            ? "Invitation to join " + where
            : "Invitation for " + invitee + " to join " + where,
        url,
      },
    },
  };
}

/**
 * `told/invited`: the notice sent, one call. An Inbox that isn't there (404, 410: an organization's
 * agent's home, or an account gone) is let go; any other failure throws, and the drain tries again.
 */
async function tell(
  context: Tenant.Context,
  message: InvitedMessage,
): Promise<void> {
  const made = deliveryOf(context, message);
  if (made !== null) await send(context, made, message.inviteId);
}

/** `told/invite-over`: one call, on a line its hearer has; nothing where it was renewed since. */
async function tellOver(
  context: Tenant.Context,
  message: InviteOverMessage,
): Promise<void> {
  const { inviteId, to, repo, url, at } = message;
  // Answered before it ran out, that was said; renewed, its own word waits for its new end.
  const row = ReachSql.selectInvitation(context.sql, inviteId);
  if (message.ranOut && (row === undefined || row.expiresAt > at)) return;
  await send(
    context,
    {
      to,
      delivery: {
        event: eventOf(context, inviteId) + ".over:" + String(at),
        reason: null,
        involved: null,
        actor: null,
        retiredMentionId: null,
        watch: null,
        state: { v: at, now: { ask: "0" }, was: {} },
        look: false,
        quiet: true,
        admin: false,
        at,
        repo,
        subject: {
          type:
            repo === null ? "OrganizationInvitation" : "RepositoryInvitation",
          title: "",
          url,
        },
      },
    },
    inviteId,
  );
}

async function send(
  context: Tenant.Context,
  made: { readonly to: number; readonly delivery: Inbox.Delivery },
  inviteId: number,
): Promise<void> {
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "deliver", anonymous: true },
    rid: crypto.randomUUID(),
  });
  try {
    await within(
      InboxClient.deliver(
        { InboxDomain: context.env.InboxDomain, token },
        { accountId: made.to },
        made.delivery,
      ),
    );
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 410)
    ) {
      console.error(
        "reach: no Inbox for a" +
          String(made.to) +
          " to hear invitation " +
          String(inviteId),
      );
      return;
    }
    throw error;
  }
}

export type { InvitedMessage, InviteOverMessage };
export { deliveryOf, over, queue, tell, tellOver };
