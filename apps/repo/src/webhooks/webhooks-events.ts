// Which of GitHub's webhook events one of a repository's events is: what its hooks, its organization's,
// its mods and its workflows are all told by. Pure, so anything that records or replicates may read it.
import {
  webhookEvents,
  type EventFacts,
  type SubjectKind,
  type WebhookEvent,
} from "@githost/github-shapes/webhooks";
import type * as Events from "../events/events.ts";

/** Repo's subject kinds GitHub has webhook events for; the rest send none. */
const DELIVERED_KINDS: ReadonlySet<string> = new Set<SubjectKind>([
  "repo",
  "ref",
  "issue",
  "issue-comment",
  "pull",
  "review",
  "review-comment",
  "release",
  "run",
  "job",
  "suite",
  "check",
  "status",
  "label",
  "milestone",
  "protection",
  "member",
  "commit",
  "budget",
]);

function isDeliveredKind(kind: Events.SubjectKind): kind is SubjectKind {
  return DELIVERED_KINDS.has(kind);
}

/** GitHub's events for one of Repo's: none for a kind GitHub has none for, or a review ref's push. */
function githubEvents(ev: Events.Def): readonly WebhookEvent[] {
  const kind = ev.subject.kind;
  if (!isDeliveredKind(kind)) return [];
  const ref = ev.payload["ref"];
  // A pull's review refs are githost's own, never a branch anyone subscribes to.
  if (typeof ref === "string" && ref.startsWith("refs/reviews/")) return [];
  return webhookEvents({
    type: ev.type,
    subject: { kind, id: ev.subject.id },
    payload: ev.payload,
  });
}

/** The event as github-shapes reads it: a kind GitHub has no event for reads as the repository's. */
function eventFacts(ev: Events.Val): EventFacts {
  const kind = ev.subject.kind;
  return {
    type: ev.type,
    actor: ev.actor,
    subject: { kind: isDeliveredKind(kind) ? kind : "repo", id: ev.subject.id },
    payload: ev.payload,
  };
}

export { eventFacts, githubEvents };
