// What the viewer hears from a repository, as GitHub's Watch has it: what they take part in or are
// mentioned in (how everyone starts), everything said in its issues and pull requests and each
// release (the Repo object's subscription), or nothing (their Inbox's mute of it). Watching files is
// something else (lib/watch.ts).
//
// Bounds, in subrequests: readIgnored 1, and none signed out or for who watches it, since ignoring
// ends a watch; setHears 2.

import * as InboxClient from "@githost/repo/inbox";
import * as SubscriptionsClient from "@githost/repo/subscriptions-client";
import { inboxAccess, viewerInbox } from "../account/notifications";
import type { Services } from "../services/request";
import { onRepo } from "./collab";
import type { RepoRead } from "./read";

export type Hears = "participating" | "all" | "ignore";

/** The choices in GitHub's order, each with what it tells you. */
export const CHOICES: readonly {
  readonly hears: Hears;
  readonly title: string;
  readonly says: string;
}[] = [
  {
    hears: "participating",
    title: "Participating and @mentions",
    says: "Only what you take part in or are @mentioned in.",
  },
  {
    hears: "all",
    title: "All activity",
    says: "Every release, and every issue and pull request: opened, commented on, reviewed, closed.",
  },
  {
    hears: "ignore",
    title: "Ignore",
    says: "Nothing from this repository, even when you're @mentioned.",
  },
];

export const isHears = (v: string): v is Hears =>
  CHOICES.some((c) => c.hears === v);

/**
 * Starts the read of whether the viewer ignores the repository, for the header to wait on: it runs
 * beside the page's own reads. A failed read says no, since a header isn't worth failing the page.
 */
export function withIgnored<R extends Extract<RepoRead, { moved: false }>>(
  s: Services,
  r: R,
): R {
  if (s.viewerId === null) return r;
  const ignored =
    r.detail.subscribed === true
      ? Promise.resolve(false)
      : s
          .withSeal(async (on) => {
            s.budget.spend("inbox mute");
            return InboxClient.getMute(
              await inboxAccess(s, on),
              viewerInbox(s),
              "repo",
              String(r.repoId),
            );
          })
          .then(
            (m) => m !== null,
            () => false,
          );
  return { ...r, detail: { ...r.detail, ignored } };
}

/**
 * Sets what the viewer hears from a repository, as REST's PUT /repos/{owner}/{repo}/subscription
 * does: the Inbox first, since a refusal there must change nothing, then the repository's watch.
 */
export async function setHears(
  s: Services,
  repo: { readonly repoId: number; readonly name: string },
  hears: Hears,
): Promise<void> {
  const ref = viewerInbox(s);
  await s.withSeal(async (on) => {
    s.budget.spend(hears === "ignore" ? "inbox mute" : "inbox unmute");
    const access = await inboxAccess(s, on);
    const key = String(repo.repoId);
    await (hears === "ignore"
      ? InboxClient.putMute(access, ref, "repo", key, {
          label: repo.name,
          until: null,
        })
      : InboxClient.deleteMute(access, ref, "repo", key));
  });
  await onRepo(
    s,
    hears === "all" ? "repo watch all" : "repo unwatch all",
    (a) =>
      hears === "all"
        ? SubscriptionsClient.subscribe(a, repo.repoId).then(() => undefined)
        : SubscriptionsClient.unsubscribe(a, repo.repoId),
  );
}
