// What a repository tells the site administrators, in their notifications: what's theirs to look into and
// not its owner's.
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as Notify from "./notify.ts";

/** Who hears it, and the repository's owner's login (null: not known now). */
type SiteAdmins = Awaited<ReturnType<Repo.Ports["directory"]["siteAdmins"]>>;

/** The repository as the notice names it. */
const nameFor = (repo: Repo.Val, who: SiteAdmins): string =>
  `${who.owner ?? "r" + String(repo.repoId)}/${repo.name}`;

/**
 * Queue the notice to each of `who`, in the caller's transaction. `event` names it once; notices of one
 * `id` are one line, which the latest replaces.
 */
function tell(
  context: Repo.Context,
  who: SiteAdmins,
  notice: {
    readonly event: string;
    readonly id?: string | undefined;
    readonly title: string;
    readonly url: string;
  },
  now: number,
): void {
  const outbox = ReplicationOps.inboxOutbox(context, context.entity, now);
  for (const id of who.ids)
    outbox.put(Notify.inboxDest(id), {
      type: "inbox/delivery",
      at: now,
      delivery: {
        event: notice.event,
        repo: null,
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
      },
    });
}

export type { SiteAdmins };
export { nameFor, tell };
