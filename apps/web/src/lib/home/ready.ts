// Home's Ready for you (githost#386): what someone asked of the person by name, from their own
// Inbox's GET /ready, one call whatever they lead (60 rows at most). The Inbox keeps each ask as it
// opens and settles, so Home, Notifications and an agent's wake read the same thing and can't
// disagree. What's gone wrong (a failed build, an account's notice) is Home's own first part
// (lib/home/answer.ts), so it isn't repeated here.
//
// An offer, never a pile (githost#157): a few, longest waiting first as the Inbox orders them, and
// the rest one press away on Notifications, without saying how many.

import { subjectLinks } from "@githost/rest/notifications";
import * as InboxClient from "@githost/repo/inbox";
import type { Services } from "../services/request";

/** The asks Home shows: the rest are on Notifications. */
export const READY_SHOWN = 6;

/** What Home's first part already says: never a line here too. */
const GONE_WRONG: ReadonlySet<InboxClient.AskKind> = new Set([
  "failed",
  "build",
]);

/** The kinds Home asks the Inbox for: everything asked by name, so what's gone wrong can't use up its few. */
const ASKED: readonly InboxClient.AskKind[] = [
  "review",
  "approval",
  "key",
  "invitation",
  "assigned",
  "mention",
  "ask",
];

/** One thing asked of the person, as Home says it. */
export interface ReadyLine {
  readonly kind: InboxClient.AskKind;
  readonly title: string;
  readonly number: number | null;
  readonly repoId: number | null;
  readonly subjectType: string;
  /** The subject's stored path, made a page once its repository's name is known (pageOfAsk). */
  readonly path: string;
}

/** What /ready gave Home: its lines, and whether more wait than these. */
export interface Ready {
  readonly lines: readonly ReadyLine[];
  readonly more: boolean;
}

/**
 * What's ready for the viewer: one call to their Inbox, none for a stranger. One more than Home
 * shows, so it knows whether to offer the rest.
 */
export async function readReady(s: Services): Promise<Ready> {
  const accountId = s.viewerId;
  if (accountId === null) return { lines: [], more: false };
  const e = await s.env();
  const answer = await s.withSeal((on) => {
    s.budget.spend("inbox ready");
    return InboxClient.ready(
      { InboxDomain: e.InboxDomain, token: on ?? undefined },
      { accountId },
      { limit: READY_SHOWN + 1, kinds: ASKED },
    );
  });
  return readyOf(answer);
}

/** /ready's groups as Home's lines, in the Inbox's order, what's gone wrong left to Home's first part. */
export function readyOf(answer: InboxClient.ReadyAnswer): Ready {
  const all = answer.groups
    .filter((g) => !GONE_WRONG.has(g.kind))
    .flatMap((g) =>
      g.asks.map(
        (a): ReadyLine => ({
          kind: g.kind,
          title: a.subject.title,
          number: a.subject.number ?? null,
          repoId: a.repo?.repoId ?? g.repoId,
          subjectType: a.subject.type,
          path: a.subject.url,
        }),
      ),
    );
  const groupsMore = answer.groups.some(
    (g) => !GONE_WRONG.has(g.kind) && g.more,
  );
  return {
    lines: all.slice(0, READY_SHOWN),
    more: all.length > READY_SHOWN || groupsMore || answer.more,
  };
}

/** The page an ask opens: by its repository's name now, or null where the viewer no longer reads it. */
export function pageOfAsk(
  line: ReadyLine,
  repo: string | undefined,
): string | null {
  if (line.repoId !== null && repo === undefined) return null;
  const page = subjectLinks(
    "",
    repo ?? null,
    line.subjectType,
    line.path,
  ).html_url;
  // A review asked for opens the changes, where it's given.
  return line.kind === "review" && line.subjectType === "PullRequest"
    ? page + "/files"
    : page;
}

/** What each kind asks, in a few words beside its title. */
export const ASK_WORDS: Readonly<Record<InboxClient.AskKind, string>> = {
  failed: "stopped",
  build: "a build failed",
  review: "asks for your review",
  approval: "a run to approve",
  key: "asks for a key",
  invitation: "an invitation",
  assigned: "assigned to you",
  mention: "mentions you",
  ask: "for you",
};

/** The button an ask offers: the act it asks, by name. */
export const ASK_ACTS: Readonly<Record<InboxClient.AskKind, string>> = {
  failed: "Open",
  build: "Open",
  review: "Review",
  approval: "Approve",
  key: "Give a key",
  invitation: "Accept",
  assigned: "Open",
  mention: "Open",
  ask: "Open",
};
