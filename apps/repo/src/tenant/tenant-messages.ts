// The Tenant Domain's actor queue: every aspect's messages, dispatched by type (backend-actor).
import * as Queue from "@githost/lib/queue";
import * as BlocksTell from "./blocks/blocks-tell.ts";
import * as ClaudeSavedActor from "./claude-saved/claude-saved-actor.ts";
import * as DeletedIssuesOps from "./deleted-issues/deleted-issues-ops.ts";
import * as FactsActor from "./facts/facts-actor.ts";
import * as FeedTitles from "./feed/feed-titles.ts";
import * as IngestActor from "./ingest/ingest-actor.ts";
import * as KeyGivenActor from "./key-given/key-given-actor.ts";
import * as LimitLiftedActor from "./limit-lifted/limit-lifted-actor.ts";
import * as ListingActor from "./listing/listing-actor.ts";
import * as MachineTimeActor from "./machine-time/machine-time-actor.ts";
import * as NeedsActor from "./needs/needs-actor.ts";
import * as OrgHooksActor from "./org-hooks/org-hooks-actor.ts";
import * as OrgStandsActor from "./org-stands/org-stands-actor.ts";
import * as OrgCodespacesActor from "./org-codespaces/org-codespaces-actor.ts";
import * as PlacesActor from "./places/places-actor.ts";
import * as ReachActor from "./reach/reach-actor.ts";
import * as RepoStandsActor from "./repo-stands/repo-stands-actor.ts";
import * as RetentionActor from "./retention/retention-actor.ts";
import * as ReviewsActor from "./reviews/reviews-actor.ts";
import * as SteppedInOps from "./stepped-in/stepped-in-ops.ts";
import type * as Tenant from "./tenant.ts";
import * as UsageActor from "./usage/usage-actor.ts";
import * as ViewsActor from "./views/views-actor.ts";
import * as WaitingActor from "./waiting/waiting-actor.ts";

type TenantMessage =
  | BlocksTell.Message
  | ClaudeSavedActor.Message
  | DeletedIssuesOps.Message
  | FactsActor.Message
  | FeedTitles.Message
  | IngestActor.Message
  | KeyGivenActor.Message
  | LimitLiftedActor.Message
  | ListingActor.Message
  | MachineTimeActor.Message
  | NeedsActor.Message
  | OrgCodespacesActor.Message
  | OrgHooksActor.Message
  | OrgStandsActor.Message
  | PlacesActor.Message
  | ReachActor.Message
  | RepoStandsActor.Message
  | RetentionActor.Message
  | ReviewsActor.Message
  | SteppedInOps.Message
  | UsageActor.Message
  | ViewsActor.Message
  | WaitingActor.Message;

async function receiveTenantMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  message: TenantMessage,
): Promise<void> {
  // By the whole type, which narrows the message for each aspect's receiver.
  switch (message.type) {
    case "blocks/tell":
      return BlocksTell.receive(access);
    case "claude/saved":
      return ClaudeSavedActor.receive(access, message);
    case "deleted-issues/tell":
    case "deleted-issues/clear":
      DeletedIssuesOps.receive(access, message);
      return;
    case "facts/write":
      return FactsActor.receive(access, message);
    case "feed/titles-tell":
    case "feed/titles-clear":
      FeedTitles.receive(access, message);
      return;
    case "ingest/replay":
      IngestActor.receive(access, message);
      return;
    case "key/given":
      return KeyGivenActor.receive(access, message);
    case "limit/try":
    case "limit/look":
    case "limit/tell":
      return LimitLiftedActor.receive(access, message);
    case "listing/spend":
      ListingActor.receive(access, message);
      return;
    case "machines/lifted":
    case "machines/lapsed":
      return MachineTimeActor.receive(access, message);
    case "needs/tell":
      NeedsActor.receive(access, message);
      return;
    case "codespaces/look":
      return OrgCodespacesActor.receive(access, message);
    case "org-hooks/fanout":
      return OrgHooksActor.receive(access, message);
    case "org/stands":
      return OrgStandsActor.receive(access, message);
    case "places/free":
    case "places/lapsed":
      return PlacesActor.receive(access, message);
    case "reach/logins":
    case "reach/audit-names":
    case "reach/member-left":
    case "reach/owner-demoted":
    case "reach/forget":
    case "reach/withdrawn":
    case "reach/limited":
    case "reach/made-copy":
    case "reach/moved":
    case "reach/retired":
    case "reach/team-gone":
    case "reach/brought-ended":
    case "reach/blocked-roles":
    case "reach/team-ranks":
    case "reach/owners":
    case "told/invited":
    case "told/invite-over":
    case "told/role":
    case "told/agent-member":
    case "told/agent-role":
    case "told/agent-project":
    case "told/below":
    case "told/person":
    case "told/project":
    case "told/brought-limits":
      return ReachActor.receive(access, message);
    case "repo/stands":
      return RepoStandsActor.receive(access, message);
    case "retention/prune":
      return RetentionActor.receive(access, message);
    case "reviews/merge":
      ReviewsActor.receive(access, message);
      return;
    case "told/stepped-in":
      return SteppedInOps.tell(access.context, message);
    case "usage/notice":
    case "usage/expired":
      return UsageActor.receive(access, message);
    case "views/deliver":
    case "views/agent-reach":
    case "views/deletion":
      return ViewsActor.receive(access, message);
    case "waiting/asker-gone":
    case "waiting/close":
    case "waiting/asked-gone":
    case "waiting/unanswered":
      return WaitingActor.receive(access, message);
    default:
      return Queue.unknownMessage(message);
  }
}

const tenantPolicies: Queue.Policies<TenantMessage> = {
  ...BlocksTell.policies,
  ...ClaudeSavedActor.policies,
  ...DeletedIssuesOps.policies,
  ...FactsActor.policies,
  ...FeedTitles.policies,
  ...IngestActor.policies,
  ...KeyGivenActor.policies,
  ...LimitLiftedActor.policies,
  ...ListingActor.policies,
  ...MachineTimeActor.policies,
  ...NeedsActor.policies,
  ...OrgCodespacesActor.policies,
  ...OrgHooksActor.policies,
  ...OrgStandsActor.policies,
  ...PlacesActor.policies,
  ...ReachActor.policies,
  ...RepoStandsActor.policies,
  ...RetentionActor.policies,
  ...ReviewsActor.policies,
  ...SteppedInOps.policies,
  ...UsageActor.policies,
  ...ViewsActor.policies,
  ...WaitingActor.policies,
};

export type { TenantMessage as Message };
export { tenantPolicies as policies, receiveTenantMessage as receive };
