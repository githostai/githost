// A private repository's forks go with it, as GitHub's do (githost/githost#628): deleted with it, back
// with it, and gone for good with it. The parent tells each fork (forks-ops.ts tellForks), and this is
// the fork's side: it decides by its own row, since only it knows whether it's public now.
//
// Interleaving
// - await tenant.roles (hear): requests and the alarm may run meanwhile. After: the row and what was
//   last heard are read again, in the transaction that deletes it.
// - forks/with-parent's calls: the same. A step whose telling isn't the last heard does nothing more.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import { HttpError } from "@githost/lib/http-error";
import * as Acts from "../acts/acts.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Notices from "../notify/site-admins.ts";
import type * as Repo from "../repo/repo.ts";
import * as RepoOps from "../repo/repo-ops.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Forks from "./forks.ts";
import * as ForksSql from "./forks-sql.ts";

/** The most people with work open here who hear what became of it, beside its administrators. */
const MAX_PEOPLE = 50;
/** The most who hear one telling: those, and its administrators (the Tenant's MAX_APPROVERS). */
const MAX_HEARERS = MAX_PEOPLE + 20;
/** How long a deletion that's still settling waits for its next look. */
const SETTLING_MS = 5_000;
/** A fork that can't come back for want of room has at least this long for its owner to make some. */
const ROOM_MS = 7 * 24 * 3600_000;

/** How long after UTC's midnight begins a day may still end somewhere (UTC-12): the day itself, and 12 hours. */
const ZONES_MS = 36 * 3600_000;

/** What the fork heard, done and said to its people: one step a telling. */
interface ForksWithParentMessage {
  readonly type: "forks/with-parent";
  readonly told: Forks.ParentTold;
}

const FROM = { act: null, why: "with-parent" } as const;

/**
 * POST /forks/parent-told: this fork's parent was deleted, restored or purged. A public fork stays. A live
 * one is deleted here, before it answers, so nobody reads it longer than its parent; the rest
 * (forks/with-parent) is queued. A telling older than the last heard changes nothing. ≤1 subrequest.
 */
async function hear(
  context: Repo.Context,
  told: Forks.ParentTold,
  now: number,
): Promise<Forks.ParentToldAnswer> {
  if (context.entity.parentId !== told.parentId)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "not a fork of that repository",
    });
  // Its parent's organization is its own payer: its own Tenant went, and comes back, by itself.
  if (told.org?.id === context.entity.tenantId) return { goes: false };
  const people =
    told.stands === "deleted" &&
    context.entity.state === "live" &&
    context.entity.visibility !== "public"
      ? await peopleOf(context)
      : [];
  return AuditActs.byNobody(context, { now, from: FROM }, () => {
    const current = RepoSql.select(context.sql);
    if (current === undefined || current.state === "deleting")
      return { goes: false };
    context.entity = current;
    const last = ForksSql.selectParentTold(context.sql);
    if (last !== undefined && last.seq >= told.seq)
      return { goes: last.stands !== "restored" && last.fate !== "stays" };
    // Back with its parent any moment, and no word that its parent was deleted since: nothing goes for good.
    if (
      told.stands === "purged" &&
      last?.stands === "restored" &&
      last.fate === "with"
    )
      return { goes: false };
    const fate = fateOf(current, last, told);
    if (told.stands === "deleted" && fate === "with")
      if (current.state === "live")
        RepoOps.goWithParent(context, told.until, now);
      else keepUntil(context, told.until);
    ForksSql.putParentTold(context.sql, {
      seq: told.seq,
      stands: told.stands,
      fate,
      people: people.length > 0 ? people : (last?.people ?? []),
    });
    // Nothing follows for one that stays, nor from its parent's restore for one its own people deleted.
    const goes = told.stands !== "restored" && fate !== "stays";
    if (fate === "with" || (told.stands === "purged" && fate === "own" && goes))
      QueueSql.enqueue<ForksWithParentMessage>(
        context.sql,
        { type: "forks/with-parent", told },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    return { goes };
  });
}

/**
 * What becomes of this fork, decided as its parent is deleted: one that was public then stays, though it's
 * made private since. A purge counts only where the last word was that its parent was deleted: nothing here
 * goes for good that wasn't deleted first, with its people told.
 */
function fateOf(
  current: Repo.Val,
  last: Forks.ParentHeard | undefined,
  told: Forks.ParentTold,
): Forks.Fate {
  if (told.stands === "purged")
    return last?.stands === "deleted" ? last.fate : "stays";
  if (told.stands === "restored") return last?.fate ?? "stays";
  if (current.visibility === "public") return "stays";
  if (current.state === "live") return "with";
  // Deleted with its parent before, and not back yet when its parent was deleted again.
  return last?.fate === "with" ? "with" : "own";
}

/** Deleted with its parent already, and its parent deleted again: its window ends when its parent's does. */
function keepUntil(context: Repo.Context, until: number): void {
  const job = RepoSql.selectDeletion(context.sql);
  if (job === undefined || job.restorableUntil >= until) return;
  RepoOps.moveWindow(context, until);
}

/** Who has work open here and can read it: an open issue or pull request's author, or whom it's assigned to. */
async function peopleOf(
  context: Repo.Context,
): Promise<readonly Repo.AccountId[]> {
  const { repoId, tenantId } = context.entity;
  const accounts = IssuesSql.selectWithOpenWork(context.sql, MAX_PEOPLE);
  if (accounts.length === 0) return [];
  const { roles } = await context.ports.tenant.roles(tenantId, {
    repos: [repoId],
    accounts,
  });
  const reads = new Set(
    roles.filter((r) => r.repoId === repoId).map((r) => r.accountId),
  );
  return accounts.filter((id) => reads.has(id));
}

/**
 * forks/with-parent: what the last telling asks, done and said. Deleted: its people hear why, until when it
 * can come back and whom to ask. Restored: it's back once its own deletion has settled and its payer has
 * room; without room it stays deleted, its owner's to restore. Purged: gone for good. ≤3 subrequests.
 */
async function step(
  context: Repo.Context,
  { told }: ForksWithParentMessage,
  now: number,
): Promise<void> {
  const last = (): Forks.ParentHeard | undefined => {
    const heard = ForksSql.selectParentTold(context.sql);
    return heard?.seq === told.seq ? heard : undefined;
  };
  if (last() === undefined || context.entity.state !== "deleted") return;
  const { repoId, tenantId, ownerId, name } = context.entity;
  const [logins, admins] = await Promise.all([
    context.ports.directory.logins([
      ownerId,
      told.ownerId,
      ...(told.org === undefined ? [] : [told.org.id]),
      ...(told.org === undefined || told.org.by === null ? [] : [told.org.by]),
    ]),
    context.ports.tenant.approvers(tenantId, repoId, null, ownerId),
  ]);
  const owner = logins.get(ownerId) ?? null;
  const parentOwner = logins.get(told.ownerId) ?? "its owner";
  const it = `${owner ?? "r" + String(repoId)}/${name}`;
  const parent = `${parentOwner}/${told.name}`;
  // Its parent's organization, where that's what went; else null, and it was the parent alone.
  const org =
    told.org === undefined
      ? null
      : (logins.get(told.org.id) ?? "the organization");
  // Whoever deleted it, by name, for its page is gone and they're whom to ask: null once their account is.
  const by =
    told.org === undefined || told.org.by === null
      ? null
      : (logins.get(told.org.by) ?? null);
  const say = (to: readonly number[], title: string, url: string): void => {
    const ids = [...new Set(to)];
    countItems(ids.length);
    // One line for each telling, and the latest in its place.
    Notices.tell(
      context,
      { owner, ids },
      {
        event: `with-parent:${String(repoId)}:${String(told.seq)}`,
        id: `with-parent:${String(repoId)}`,
        title,
        url,
      },
      now,
    );
  };
  if (told.stands === "deleted") {
    context.storage.transactionSync(() => {
      const heard = last();
      if (heard?.fate !== "with") return;
      say(
        [...admins, ...heard.people],
        org === null
          ? `${it} was deleted with ${parent}, the private repository it was forked from. It comes back if ${parent} is restored by ${day(told.until)}. Until then ${parentOwner} can also delete both for good, so ask ${parentOwner} if you need it.`
          : `${it} was deleted along with ${parent}, the private repository it was forked from, when ${by === null ? `the ${org} organization was deleted` : `${by} deleted the ${org} organization`}. ${it} comes back if an owner restores ${org} by ${day(told.until)}. If you need it, ask ${by ?? `an owner of ${org}`}.`,
        FORKS_DOC,
      );
    });
    return;
  }
  if (told.stands === "purged") {
    AuditActs.byNobody(context, { now, from: FROM }, () => {
      const heard = last();
      if (heard === undefined || !RepoOps.beginPurge(context, null, now))
        return;
      say(
        [...admins, ...heard.people],
        `${it} is gone for good, with ${parent}, the private repository it was forked from.` +
          (org === null ? "" : ` Nobody restored ${org} in time.`),
        FORKS_DOC,
      );
    });
    return;
  }
  // Its own deletion has to settle before it can be undone: its parent's restore may be seconds behind.
  if (!RepoOps.settled(context)) {
    QueueSql.enqueue<ForksWithParentMessage>(
      context.sql,
      { type: "forks/with-parent", told },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now + SETTLING_MS,
      },
    );
    return;
  }
  const held = await context.ports.tenant.reserve(tenantId, {
    repoId,
    bytes: 0,
    use: "push",
    repo: true,
  });
  AuditActs.byNobody(context, { now, from: FROM }, () => {
    const heard = last();
    const job = RepoSql.selectDeletion(context.sql);
    if (heard?.fate !== "with" || job === undefined || job.purgedAt !== null)
      return;
    if (held.ok) {
      RepoOps.makeLive(context, null, Acts.NOBODY, held.reservationId, now);
      say(
        [...admins, ...heard.people],
        org === null
          ? `${it} is back, with ${parent}, the repository it was forked from.`
          : `${it} is back: ${org} was restored, and with it ${parent}, the private repository it was forked from.`,
        `/${it}`,
      );
      return;
    }
    const until = Math.max(job.restorableUntil, now + ROOM_MS);
    if (until > job.restorableUntil) RepoOps.moveWindow(context, until);
    ForksSql.ownFate(context.sql);
    say(
      admins,
      `${org ?? parent} was restored, but ${it} couldn't come back with it: ${owner ?? "its owner"}'s plan has no room for another repository. Make room, then restore ${it} by ${day(until)}.`,
      FORKS_DOC,
    );
  });
}

const FORKS_DOC =
  "/docs/using/repositories#deleting-a-repository-that-has-forks";

/** A day in a notice has no reader's zone to put it in, so it's the last one over everywhere before `at`. */
const day = (at: number): string =>
  new Date(at - ZONES_MS).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "long",
    day: "numeric",
    year: "numeric",
  });

export type { ForksWithParentMessage as WithParentMessage };
export { MAX_HEARERS, hear, step };
