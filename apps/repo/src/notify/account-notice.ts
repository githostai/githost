// A line of githost's own to one account, about something of theirs and not a thread they follow: what a step that
// gave up didn't do, or what a site administrator should look into.
import type * as Inbox from "../inbox/inbox.ts";

/** The line's delivery. `event` names it once; lines of one `id` are one, which the latest replaces. */
function delivery(
  notice: {
    readonly event: string;
    readonly id?: string | undefined;
    readonly title: string;
    readonly url: string;
    /** The repository it's about: a `url` by its id opens by its name, and only its readers are shown the line. */
    readonly repo?: Inbox.RepoRef | undefined;
  },
  now: number,
): Inbox.Delivery {
  return {
    event: notice.event,
    repo: notice.repo ?? null,
    subject: {
      type: "AccountNotice",
      ...(notice.id === undefined ? {} : { id: notice.id }),
      title: notice.title,
      url: notice.url,
    },
    reason: "account",
    involved: null,
    actor: null,
    retiredMentionId: null,
    watch: null,
    state: null,
    look: false,
    admin: false,
    at: now,
  };
}

export { delivery };
