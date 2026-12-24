// The notify aspect's actor messages: notify/team-page, the next page of the teams an event mentions
// (notify-teams.ts), one Tenant call a page, so telling a team of any size never grows a request; and
// notify/participant-page, the next page of an item's earlier commenters, read from DO SQL; and
// notify/watcher-page, the next page of those who watch the repository, read from DO SQL too.
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import type * as Events from "../events/events.ts";
import * as EventsSql from "../events/events-sql.ts";
import * as Words from "../events/words.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as NotifyRecord from "./notify-record.ts";
import * as NotifyStands from "./notify-stands.ts";

/** The waits after failures at one page double from the first to the last: hours of them in all. */
const RETRY_MS = 5_000;
const RETRY_CAP_MS = 3_600_000;
const MAX_TRIES = 20;

type NotifyMessage =
  | NotifyRecord.TeamPageMessage
  | NotifyRecord.ParticipantPageMessage
  | NotifyRecord.NamedPageMessage
  | NotifyRecord.WatcherPageMessage
  | NotifyStands.StandsPageMessage;

/** notify/named-page: tell one page of a named issue's subscribers what its naming text says now. */
function receiveNamedPage(
  context: Repo.Context,
  message: NotifyRecord.NamedPageMessage,
): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const repo = RepoSql.select(sql);
    if (repo === undefined) return;
    const now = Date.now();
    NotifyRecord.recordNamedPage(
      { sql, entity: repo },
      message,
      ReplicationOps.inboxOutbox(context, repo, now),
      now,
    );
  });
}

/** notify/participant-page: tell one page of an event's earlier commenters, and queue the next. */
function receiveParticipantPage(
  context: Repo.Context,
  message: NotifyRecord.ParticipantPageMessage,
): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const [event] = EventsSql.selectAfter(sql, message.seq - 1, 1);
    if (event === undefined || event.seq !== message.seq) return;
    const repo = RepoSql.select(sql);
    if (repo === undefined) return;
    ReplicationOps.batched(context, Date.now(), (outbox) => {
      NotifyRecord.recordParticipantPage(
        { sql, entity: repo },
        event,
        outbox,
        message.after,
        message.words === true,
      );
    });
  });
}

/** notify/watcher-page: tell one page of the repository's watchers of an event, and queue the next. */
function receiveWatcherPage(
  context: Repo.Context,
  message: NotifyRecord.WatcherPageMessage,
): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const [event] = EventsSql.selectAfter(sql, message.seq - 1, 1);
    if (event === undefined || event.seq !== message.seq) return;
    const repo = RepoSql.select(sql);
    if (repo === undefined) return;
    ReplicationOps.batched(context, Date.now(), (outbox) => {
      NotifyRecord.recordWatcherPage(
        { sql, entity: repo },
        event,
        outbox,
        message,
      );
    });
  });
}

/** A page of the teams: those told by id, or those a text by `by` mentions. */
function pageOf(
  tenant: Repo.Context["ports"]["tenant"],
  { orgId, ids, slugs, after }: NotifyRecord.TeamPageMessage,
  by: number | undefined,
): ReturnType<typeof tenant.teamMembers> {
  if (ids !== undefined) return tenant.teamMembers(orgId, ids, after);
  return by === undefined
    ? Promise.resolve({ members: [], next: null })
    : tenant.expandTeams(orgId, slugs, by, after);
}

/** A page of teams' members, and of them those another team still asks for the review `message` took back. */
interface TeamPage {
  readonly members: readonly number[];
  readonly next: number | null;
  readonly still: ReadonlySet<number>;
}

/**
 * `message`'s page, read from the Tenant; undefined when it didn't answer, and the same page is queued again,
 * later. Only one it has refused MAX_TRIES times ends.
 */
async function readPage(
  context: Repo.Context,
  message: NotifyRecord.TeamPageMessage,
  by: number | undefined,
  event?: Events.Val,
): Promise<TeamPage | undefined> {
  const { sql } = context;
  const { tenant } = context.ports;
  const { type: _, ...at } = message;
  try {
    const page = await pageOf(tenant, message, by);
    const asked =
      message.ids === undefined || event === undefined
        ? []
        : NotifyRecord.stillAsked(sql, event);
    if (asked.length === 0) return { ...page, still: new Set() };
    const others = await tenant.teamMembers(
      message.orgId,
      asked,
      message.after,
    );
    const still = new Set(others.members);
    // Known no further than that page goes: whoever's past it is the next message's.
    const end = others.next;
    return end !== null && (page.next === null || end < page.next)
      ? { members: page.members.filter((id) => id <= end), next: end, still }
      : { ...page, still };
  } catch (error) {
    const tries = message.tries + 1;
    console.error(
      failureLine(
        `${
          tries < MAX_TRIES
            ? "notify/team-page failed; retrying"
            : "notify/team-page failed for good; members after " +
              String(message.after) +
              " aren't told"
        } ${String(context.entity.repoId)} ${String(message.seq)}`,
        error,
      ),
    );
    if (tries < MAX_TRIES)
      NotifyRecord.enqueueTeamPage(
        sql,
        { ...at, tries },
        Date.now() + Math.min(RETRY_MS * 2 ** message.tries, RETRY_CAP_MS),
        true,
      );
    return undefined;
  }
}

/**
 * notify/team-page: tell one page of the teams, then queue the next, in one transaction. A failed
 * call queues the same page again, later; only a page the Tenant has refused MAX_TRIES times ends.
 */
async function receiveTeamPage(
  context: Repo.Context,
  message: NotifyRecord.TeamPageMessage,
): Promise<void> {
  const { sql } = context;
  const { type: _, ...at } = message;
  if (message.turn !== undefined) {
    await receiveTurnPage(context, message, message.turn);
    return;
  }
  const [event] = EventsSql.selectAfter(sql, message.seq - 1, 1);
  if (event === undefined || event.seq !== message.seq) return;
  // Whose mention it was: an edit by someone else still reaches whom the author's text named.
  const by =
    message.words === true
      ? Words.written(sql, event)?.author.accountId
      : event.actor?.accountId;
  const page = await readPage(context, message, by, event);
  if (page === undefined) return;

  const { members, next, still } = page;
  context.storage.transactionSync(() => {
    const repo = RepoSql.select(sql);
    if (repo === undefined) return;
    ReplicationOps.batched(context, Date.now(), (outbox) => {
      if (message.words === true)
        NotifyRecord.rewriteTeamPage(
          { sql, entity: repo },
          event,
          outbox,
          members,
          message.slugs,
        );
      else if (message.ids !== undefined && event.subject.kind !== "run")
        NotifyRecord.recordAskedTeam(
          { sql, entity: repo },
          event,
          outbox,
          members,
          still,
        );
      else
        NotifyRecord.recordTeamPage(
          { sql, entity: repo },
          event,
          outbox,
          members,
        );
    });
    if (next !== null)
      NotifyRecord.enqueueTeamPage(sql, { ...at, after: next, tries: 0 });
  });
}

/** notify/team-page of a `turn`: whose move a pull request is, for a page of the teams asked to review it. */
async function receiveTurnPage(
  context: Repo.Context,
  message: NotifyRecord.TeamPageMessage,
  number: number,
): Promise<void> {
  const { sql } = context;
  const { type: _, ...at } = message;
  const page = await readPage(context, message, undefined);
  if (page === undefined) return;
  context.storage.transactionSync(() => {
    const repo = RepoSql.select(sql);
    if (repo === undefined) return;
    const now = Date.now();
    ReplicationOps.batched(context, now, (outbox) => {
      NotifyRecord.recordTeamTurn(
        { sql, entity: repo },
        number,
        outbox,
        page.members,
        now,
      );
    });
    if (page.next !== null)
      NotifyRecord.enqueueTeamPage(sql, { ...at, after: page.next, tries: 0 });
  });
}

async function receiveNotifyMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: NotifyMessage,
): Promise<void> {
  switch (message.type) {
    case "notify/team-page":
      return receiveTeamPage(access.context, message);
    case "notify/participant-page":
      receiveParticipantPage(access.context, message);
      return;
    case "notify/named-page":
      receiveNamedPage(access.context, message);
      return;
    case "notify/watcher-page":
      receiveWatcherPage(access.context, message);
      return;
    case "notify/stands-page":
      NotifyStands.receive(access.context, message);
      return;
    default:
      return Queue.unknownMessage(message);
  }
}

const notifyPolicies: Queue.Policies<NotifyMessage> = {
  "notify/stands-page": NotifyStands.standsPolicy,
  // Each of these pages notes whom it tells (told-sql.ts): a row read an account, and one written the
  // first time this repository tells it of any issue.
  "notify/team-page": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A page of a mentioned team's members, queued so a team's size never grows the write that names it. Lost, everyone past the pages told so far never hears. It retries itself, later each time.",
    // Its members, and where a team was asked to review and isn't now, those of the teams still asked.
    cost: 2,
    // A page of up to 100 members, answered by the Tenant: the event, the item, and which of those
    // members it subscribed (a row for each to look up, and one more for each found: the page bounds
    // both), then one log row for them all and the next page queued. Its words' pass, after an edit,
    // is the costlier. The same for an issue 10 follow and 1,000 (notify.test.ts "notify's pages").
    // A team asked to review writes the most: each of its members subscribed (pulls-team-review.test.ts).
    rows: { read: 450, written: 250 },
  },
  "notify/participant-page": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A page of an item's earlier commenters, queued so a thread's length never grows the write that tells them. Lost, everyone past the pages told so far never hears. It reads DO SQL only and calls nothing, so it has nothing to retry.",
    cost: 0,
    // A page of 25: the event, the item, one page of its subscribers, then one log row for them all
    // and the next page queued. The same for a thread of 60 and 600 (notify.test.ts "notify's pages").
    rows: { read: 100, written: 35 },
  },
  "notify/watcher-page": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A page of the repository's watchers, queued so how many watch never grows the write they hear of. Lost, everyone past the pages told so far never hears, or keeps a deleted comment's words. It reads DO SQL only and calls nothing, so it has nothing to retry.",
    cost: 0,
    // A page of 100: the watchers, which of them the item subscribed, the item and the event, then one
    // log row for them all and the next page queued. Measured at 314 R / 4 W before each was noted (subscriptions.test.ts).
    rows: { read: 480, written: 110 },
  },
  "notify/named-page": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A page of a named issue's subscribers, told what the text that named it says now, queued so neither the issues one text names nor their subscribers grow its edit. Lost, those past the pages told so far keep the words as they were. It reads DO SQL only and calls nothing.",
    cost: 0,
    // A page of 25: the issue, which text named it (one index row), the subscribers, the source's
    // text, and a stream row and a delivery mark for each told; then the next page queued. Measured
    // at 184 R / 52 W (notify.test.ts "costs a page's turn at most its declared rows").
    rows: { read: 210, written: 125 },
  },
};

export type { NotifyMessage as Message };
export { receiveNotifyMessage as receive, notifyPolicies as policies };
