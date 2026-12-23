// Project items, the Repo's side (ISSUES-DB.md): each Project an issue or pull request here is an
// item of keeps a copy of its facts, and the Repo tells it when they change.
//
// - A Project joins when it adds the item: the one call that reads the issue for it records the
//   membership too (POST /project-items/:n), and leaves when it deletes the item.
// - A change to the issue (each event recordEvent records that changes what an item copies) marks
//   each of its Projects waiting and queues one project-items/facts message for each one not
//   already waiting. Nothing leaves the write.
// - Each message is one call: the issue as it is when the message runs, to its Project's PUT
//   /items/facts. The drain runs as many as the alarm's budget covers (routes.ts ALARM_BUDGETS) and
//   leaves the rest for the next alarm, so no invocation's subrequests grow with the number of
//   Projects. A burst of changes is one message per Project, since a waiting one reads them all.
// - An issue deleted here (githost#551) is told as deleted: its Project keeps the item out of sight, and
//   the membership stays, so a restore tells it the issue again and the item goes back. One deleted
//   for good is told so, and the membership ends.
// - A Project that answers 404 (deleted, or the item gone) ends the membership here; otherwise it
//   answers its item's id and Status, which the membership keeps.
//
// How stale an item's copy can be: one queue hop, normally under a second after the write; while a
// Project is unreachable, as long as the queue's retries (Queue.QUEUE_RETRY, about a minute).
// A label's or a milestone's change is sent to the Projects of every issue carrying it, a page a
// message (project-items/carried), and a parent's new title to its sub-issues' Projects at once. A
// person's new login reaches an item at the issue's next change. A rename or a transfer tells every item
// again the same way, and a Project's reads put the current owner and name on each item meanwhile
// (projects-ops.ts seen).
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Events from "../events/events.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import type * as Issues from "../issues/issues.ts";
import * as Projects from "../projects/projects.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Pitr from "../repo/pitr.ts";
import type * as Repo from "../repo/repo.ts";
import * as ProjectItemsSql from "./project-items-sql.ts";

/** Tell `projectId` that issue `number` changed. */
interface ProjectItemsFactsMessage {
  readonly type: "project-items/facts";
  readonly number: number;
  readonly projectId: number;
}

/** Offer issue `number` to `projectId`, which adds from here by itself (GitHub's auto-add). */
interface ProjectItemsOfferMessage {
  readonly type: "project-items/offer";
  readonly number: number;
  readonly projectId: number;
}

/**
 * A label or a milestone was renamed, recolored, moved, deleted or restored, or the repository was
 * renamed or moved to another owner: tell the Projects of the issues that carry it (for a repository,
 * every issue that's an item), a page a message, from issue `from` and its Projects after `projectId`.
 */
interface ProjectItemsCarriedMessage {
  readonly type: "project-items/carried";
  readonly kind: "label" | "milestone" | "repository";
  readonly id: number;
  readonly from: number;
  readonly projectId: number;
}

/**
 * This repository went back to an earlier moment: `projectId` says what it holds from here, a page a
 * message after issue `after` (null: every page is read), and is told which of it isn't here any more.
 */
interface ProjectItemsSettleMessage {
  readonly type: "project-items/settle";
  readonly projectId: number;
  readonly after: number | null;
  /** Those of the pages so far still to be told of. */
  readonly aside: readonly Projects.HeldItem[];
}

type ProjectItemsMessage =
  | ProjectItemsFactsMessage
  | ProjectItemsSettleMessage
  | ProjectItemsOfferMessage
  | ProjectItemsCarriedMessage;

/** How many of the issues carrying a label or a milestone one message goes through, at most. */
const CARRIED_PAGE = 50;

/** How many of their items it queues, at most: an issue can be in any number of Projects. */
const CARRIED_ITEMS = 100;

/** The most Projects that add from one repository by themselves: the offers one event can queue. */
const MAX_AUTO_ADD_PROJECTS = 20;

/** The events that change what an item copies (projects.ts ContentFacts). */
const CHANGES_FACTS: ReadonlySet<Events.Type> = new Set<Events.Type>([
  "issues.edited",
  "issues.closed",
  "issues.reopened",
  "issues.labeled",
  "issues.unlabeled",
  "issues.assigned",
  "issues.unassigned",
  "issues.milestoned",
  "issues.demilestoned",
  "issues.typed",
  "issues.untyped",
  "issues.sub_issue_added",
  "issues.sub_issue_removed",
  "issues.parent_issue_added",
  "issues.parent_issue_removed",
  "issues.blocked_by_added",
  "issues.blocked_by_removed",
  "issues.restored",
  "issues.deleted",
  "issues.undeleted",
  "pulls.edited",
  "pulls.renamed",
  "pulls.closed",
  "pulls.reopened",
  "pulls.labeled",
  "pulls.unlabeled",
  "pulls.assigned",
  "pulls.unassigned",
  "pulls.milestoned",
  "pulls.demilestoned",
  "pulls.restored",
  "pulls.merged",
  // A card marks a draft (ContentExtras).
  "pulls.ready_for_review",
  "pulls.converted_to_draft",
  // An issue's linked pull requests, and a pull's reviewers.
  "issues.cross_referenced",
  "pulls.review_requested",
  "pulls.review_request_removed",
  "pulls.review_submitted",
  "pulls.review_dismissed",
  "pulls.review_restored",
]);

/** What an issue's item says of a pull request that names it (projects.ts LinkedPull). */
const CHANGES_LINKED: ReadonlySet<Events.Type> = new Set<Events.Type>([
  "pulls.edited",
  "pulls.renamed",
  "pulls.closed",
  "pulls.reopened",
  "pulls.merged",
  "pulls.ready_for_review",
  "pulls.converted_to_draft",
]);

/** The events on a label or a milestone that change what the items of the issues carrying it copy. */
const CHANGES_CARRIED: ReadonlySet<Events.Type> = new Set<Events.Type>([
  "issues.label_edited",
  "issues.label_deleted",
  "issues.label_restored",
  "issues.milestone_edited",
  "issues.milestone_closed",
  "issues.milestone_opened",
  "issues.milestone_deleted",
  "issues.milestone_restored",
]);

/** What opens one: offered to the Projects adding from here, as a change is. */
const OPENS: ReadonlySet<Events.Type> = new Set<Events.Type>([
  "issues.opened",
  "pulls.opened",
]);

/**
 * An issue closing, reopening, deleted or restored changes its parent's summary (subIssues.completed)
 * and whether each issue it blocks is blocked (at most Issues.MAX_DEPENDENCIES) too.
 */
const CHANGES_OTHERS: ReadonlySet<Events.Type> = new Set<Events.Type>([
  "issues.closed",
  "issues.reopened",
  "issues.deleted",
  "issues.undeleted",
]);

function queueFactsTo(
  sql: SqlStorage,
  number: number,
  projectId: number,
  now: number,
): void {
  QueueSql.enqueue(
    sql,
    {
      type: "project-items/facts",
      number,
      projectId,
    } satisfies ProjectItemsFactsMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

function queueFacts(sql: SqlStorage, number: number, now: number): void {
  for (const projectId of ProjectItemsSql.markChanged(sql, number))
    queueFactsTo(sql, number, projectId, now);
}

function queueCarried(
  sql: SqlStorage,
  message: ProjectItemsCarriedMessage,
  now: number,
): void {
  QueueSql.enqueue(sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

function queueOffers(sql: SqlStorage, number: number, now: number): void {
  offer(sql, number, ProjectItemsSql.markOffered(sql, number), now);
}

function offer(
  sql: SqlStorage,
  number: number,
  projectIds: readonly number[],
  now: number,
): void {
  for (const projectId of projectIds)
    QueueSql.enqueue(
      sql,
      {
        type: "project-items/offer",
        number,
        projectId,
      } satisfies ProjectItemsOfferMessage,
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
}

/** The issue or pull request an event is about; a submitted review's is the pull it's on. */
function numberOf(event: Events.Def): number | undefined {
  const { subject } = event;
  const n =
    subject.kind === "issue" || subject.kind === "pull"
      ? Number(subject.id)
      : subject.kind === "review"
        ? event.payload["pull"]
        : undefined;
  return typeof n === "number" && Number.isSafeInteger(n) ? n : undefined;
}

/**
 * recordEvent's hook, in the write's transaction: an event on an issue or pull request that changes
 * its facts queues a message for each of its Projects not already waiting, and one that opens or
 * changes is offered to each Project adding from here that hasn't it. Local and synchronous.
 */
function recorded(
  sql: SqlStorage,
  repoId: number,
  event: Events.Def,
  now: number,
): void {
  // The repository's name or owner, which every item here copies: each told again, a page at a time.
  if (
    (event.type === "repo.transferred" ||
      (event.type === "repo.edited" &&
        event.payload["renamedFrom"] !== null &&
        event.payload["renamedFrom"] !== undefined)) &&
    ProjectItemsSql.anyMember(sql)
  ) {
    queueCarried(
      sql,
      {
        type: "project-items/carried",
        kind: "repository",
        id: repoId,
        from: 0,
        projectId: 0,
      },
      now,
    );
    return;
  }
  if (CHANGES_CARRIED.has(event.type)) {
    const { kind, id } = event.subject;
    // The issues are found when it runs, so the edit costs the same however many carry it.
    if (
      (kind === "label" || kind === "milestone") &&
      ProjectItemsSql.anyMember(sql)
    )
      queueCarried(
        sql,
        {
          type: "project-items/carried",
          kind,
          id: Number(id),
          from: 0,
          projectId: 0,
        },
        now,
      );
    return;
  }
  const opens = OPENS.has(event.type);
  if (!opens && !CHANGES_FACTS.has(event.type)) return;
  const number = numberOf(event);
  if (number === undefined) return;
  queueOffers(sql, number, now);
  if (opens) return;
  queueFacts(sql, number, now);
  // A new title, or one deleted or restored, is its sub-issues' parent title too (extrasOf): at most
  // Issues.MAX_SUB_ISSUES.
  if (
    event.type === "issues.deleted" ||
    event.type === "issues.undeleted" ||
    (event.type === "issues.edited" && retitled(event))
  )
    for (const child of IssuesSql.selectSubKeys(sql, number))
      if (child.repoId === null) queueFacts(sql, child.number, now);
  // A new sub-issue is offered to its parent's Projects, for "Auto-add sub-issues to project".
  if (event.type === "issues.parent_issue_added") {
    const parent = IssuesSql.selectRow(sql, number)?.parent ?? null;
    if (parent !== null)
      offer(
        sql,
        number,
        ProjectItemsSql.markSubOffered(sql, number, parent),
        now,
      );
  }
  if (CHANGES_LINKED.has(event.type))
    for (const issue of ProjectItemsSql.issuesNamedBy(sql, repoId, number))
      queueFacts(sql, issue, now);
  if (CHANGES_OTHERS.has(event.type)) {
    // One just deleted is hidden by now: its parent is in the row kept for a restore.
    const row = IssuesSql.selectRow(sql, number);
    const parent =
      row === undefined
        ? IssuesSql.selectHiddenParent(sql, number)
        : row.parent;
    if (parent !== null) queueFacts(sql, parent, now);
    for (const blocked of IssuesSql.selectBlockedNumbers(sql, number))
      queueFacts(sql, blocked, now);
  }
}

/** Whether an edit changed the title (its payload's `changes.title`). */
function retitled(event: Events.Def): boolean {
  const changes = event.payload["changes"];
  return (
    typeof changes === "object" &&
    changes !== null &&
    !Array.isArray(changes) &&
    "title" in changes
  );
}

/**
 * project-items/facts: the issue as it is now, to its Project, one call: its facts, or that it's
 * deleted. A membership already gone (the item deleted since) sends nothing; a Project that answers
 * "gone", or an issue deleted for good, ends it.
 */
async function factsStep(
  context: Repo.Context,
  message: ProjectItemsFactsMessage,
): Promise<void> {
  const { sql, entity } = context;
  const access: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  const { number, projectId } = message;
  const readAt = Date.now();
  const found = context.storage.transactionSync(() => {
    if (!ProjectItemsSql.take(sql, number, projectId)) return undefined;
    if (IssuesSql.selectRow(sql, number) !== undefined)
      return { issue: IssuesOps.mustIssue(access, number) };
    const hidden = IssuesSql.selectHidden(sql, number);
    return hidden === undefined ? undefined : { hidden };
  });
  if (found === undefined) return;
  if (found.hidden !== undefined) {
    const purged = found.hidden.purgedAt !== null;
    const answer = await context.ports.projectFacts.deleted(projectId, {
      repoId: entity.repoId,
      number,
      deletedAt: found.hidden.hiddenAt,
      purged,
    });
    if (purged || answer === "gone")
      ProjectItemsSql.leave(sql, number, projectId);
    return;
  }
  const { issue } = found;
  const told = await context.ports.projectFacts.tell(message.projectId, {
    repoId: entity.repoId,
    repo: entity.name,
    ownerId: entity.ownerId,
    issue,
    extras: extrasOf(sql, entity.repoId, issue),
    readAt,
    epoch: entity.epoch,
  });
  context.storage.transactionSync(() => {
    if (told === "gone")
      ProjectItemsSql.leave(sql, message.number, message.projectId);
    // The Project's item for it, as the Project says: two adds at once may have left the other's.
    else
      ProjectItemsSql.rejoin(sql, message.number, {
        projectId: message.projectId,
        itemId: told.itemId,
        status: told.status,
      });
  });
}

/**
 * project-items/carried: a page of the issues that carry the label or milestone, each queued for its
 * Projects as a change of its own is. No call. It ends at CARRIED_PAGE issues or CARRIED_ITEMS items,
 * partway through an issue's Projects if need be, so it costs the same however many an issue is in.
 * The next page waits behind them, so an ordinary change made meanwhile waits for a page at most.
 */
function carriedStep(
  context: Repo.Context,
  message: ProjectItemsCarriedMessage,
): void {
  const { sql } = context;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const page = ProjectItemsSql.carrying(
      sql,
      message,
      message.from,
      CARRIED_PAGE,
    );
    let left = CARRIED_ITEMS;
    for (const number of page) {
      const holders = ProjectItemsSql.holdersAfter(
        sql,
        number,
        number === message.from ? message.projectId : 0,
        left,
      );
      for (const projectId of holders)
        if (ProjectItemsSql.markWaiting(sql, number, projectId))
          queueFactsTo(sql, number, projectId, now);
      left -= holders.length;
      const last = holders.at(-1);
      if (left === 0 && last !== undefined) {
        queueCarried(sql, { ...message, from: number, projectId: last }, now);
        return;
      }
    }
    const last = page.at(-1);
    if (page.length === CARRIED_PAGE && last !== undefined)
      queueCarried(sql, { ...message, from: last + 1, projectId: 0 }, now);
  });
}

/**
 * project-items/offer: the issue as it is now, to a Project that adds from here, one call. Its
 * filter decides; added, the membership is recorded from its answer. One already its item or one gone
 * sends nothing; "gone" (the Project is no more) ends the listening.
 */
async function offerStep(
  context: Repo.Context,
  message: ProjectItemsOfferMessage,
): Promise<void> {
  const { sql, entity } = context;
  const { number, projectId } = message;
  const access: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  const readAt = Date.now();
  const issue = context.storage.transactionSync(() =>
    ProjectItemsSql.takeOffer(sql, number, projectId) &&
    IssuesSql.selectRow(sql, number) !== undefined
      ? IssuesOps.mustIssue(access, number)
      : undefined,
  );
  if (issue === undefined) return;
  const answer = await context.ports.projectFacts.offer(projectId, {
    repoId: entity.repoId,
    repo: entity.name,
    ownerId: entity.ownerId,
    issue,
    extras: extrasOf(sql, entity.repoId, issue),
    readAt,
    epoch: entity.epoch,
  });
  context.storage.transactionSync(() => {
    if (answer === "gone") ProjectItemsSql.setAutoAdd(sql, projectId, false);
    else if (answer.itemId !== null) {
      const m = { projectId, itemId: answer.itemId, status: answer.status };
      ProjectItemsSql.join(sql, number, m, Date.now());
      ProjectItemsSql.rejoin(sql, number, m);
    }
  });
}

/** The most Projects a recovery carries over: past it, it says the list was cut. */
const MAX_CARRIED = 100;

/** The Projects to tell after a recovery, and those that add from here, for Pitr.Was: its rows are few, by index. */
function standing(sql: SqlStorage): Pitr.ProjectsStanding {
  // One recovered before, and still settling: a Project it hasn't reached holds what isn't here.
  const settling = QueueSql.messages<ProjectItemsSettleMessage>(
    sql,
    "project-items/settle",
  ).map((m) => m.projectId);
  const all = [
    ...new Set([
      ...settling,
      ...ProjectItemsSql.selectProjects(sql, MAX_CARRIED + 1),
    ]),
  ];
  return {
    projects: all.slice(0, MAX_CARRIED),
    autoAdds: ProjectItemsSql.selectAutoAdds(sql),
    cut: all.length > MAX_CARRIED,
  };
}

/**
 * This repository went back to an earlier moment (pitr-ops.ts startOver), in its transaction: every item is
 * told to its Projects again, and each Project that held anything just before or holds it now is asked
 * what it has, since those rows went back too. `was`: standing's, just before; null where nobody can say.
 */
function recovered(
  context: Repo.Context,
  was: Pitr.ProjectsStanding | null,
  now: number,
): void {
  const { sql, entity } = context;
  if (was !== null) {
    const adds = new Set(was.autoAdds);
    for (const id of ProjectItemsSql.selectAutoAdds(sql))
      if (!adds.has(id)) ProjectItemsSql.setAutoAdd(sql, id, false);
    for (const id of adds) ProjectItemsSql.setAutoAdd(sql, id, true);
  }
  const there = standing(sql).projects;
  for (const projectId of new Set([...(was?.projects ?? []), ...there]))
    queueSettle(
      sql,
      { type: "project-items/settle", projectId, after: 0, aside: [] },
      now,
    );
  if (ProjectItemsSql.anyMember(sql))
    queueCarried(
      sql,
      {
        type: "project-items/carried",
        kind: "repository",
        id: entity.repoId,
        from: 0,
        projectId: 0,
      },
      now,
    );
}

function queueSettle(
  sql: SqlStorage,
  message: ProjectItemsSettleMessage,
  now: number,
): void {
  QueueSql.enqueue(sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/**
 * project-items/settle: one call. What the Project holds that's here is a membership again, and told to it
 * (project-items/facts: its state here, or that it's deleted). What isn't, made after the moment this
 * repository went back to, is named in the next call. Run again, it does the same.
 */
async function settleStep(
  context: Repo.Context,
  message: ProjectItemsSettleMessage,
): Promise<void> {
  const { sql, entity } = context;
  const { projectId } = message;
  const rest = message.aside.slice(Projects.HELD_ASIDE);
  // Those still to name go first, so what a message carries stays within a page.
  const after = rest.length === 0 ? message.after : null;
  const answer = await context.ports.projectFacts.held(projectId, {
    repoId: entity.repoId,
    after,
    aside: message.aside.slice(0, Projects.HELD_ASIDE),
    readAt: Date.now(),
  });
  if (answer === "gone") return;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const aside = [...rest];
    for (const held of answer.items) {
      const made = IssuesSql.selectCreatedAt(sql, held.number);
      if (made !== held.createdAt) {
        aside.push({ number: held.number, createdAt: held.createdAt });
        continue;
      }
      ProjectItemsSql.join(
        sql,
        held.number,
        { projectId, itemId: held.itemId },
        now,
      );
      if (ProjectItemsSql.markWaiting(sql, held.number, projectId))
        queueFactsTo(sql, held.number, projectId, now);
    }
    const next = after === null ? message.after : answer.next;
    if (next !== null || aside.length > 0)
      queueSettle(sql, { ...message, after: next, aside }, now);
  });
}

/**
 * What an item keeps beside its issue, read here: its parent's title, an issue's linked pull requests,
 * and a pull's draft flag and reviewers.
 */
function extrasOf(
  sql: Repo.Context["sql"],
  repoId: number,
  issue: Issues.Val,
): Projects.ContentExtras {
  return {
    parentTitle:
      issue.parent === null
        ? null
        : (IssuesSql.selectRow(sql, issue.parent)?.title ?? null),
    draft: issue.isPull && PullsSql.selectDraft(sql, issue.number) === true,
    linkedPulls: issue.isPull
      ? []
      : ProjectItemsSql.linkedPulls(
          sql,
          repoId,
          issue.number,
          Projects.MAX_ITEM_LINKED,
        ),
    reviewers: issue.isPull ? reviewersOf(sql, issue.number) : [],
  };
}

/**
 * A pull's reviewers: each person's latest approval or change request, then those asked who haven't
 * answered. Someone asked again after answering is asked. Teams asked aren't named here: a team's
 * name is its organization's to show, and an item's readers may be outside it.
 */
function reviewersOf(
  sql: Repo.Context["sql"],
  number: number,
): Projects.ContentExtras["reviewers"] {
  const asked = PullsSql.selectReviewers(sql, number).accounts;
  const given = PullsSql.selectLatestVerdicts(
    sql,
    number,
    Projects.MAX_ITEM_REVIEWERS,
  ).flatMap((v): Projects.ContentExtras["reviewers"][number][] =>
    asked.includes(v.authorId)
      ? []
      : v.state === "APPROVED"
        ? [{ accountId: v.authorId, word: "approved" }]
        : v.state === "CHANGES_REQUESTED"
          ? [{ accountId: v.authorId, word: "changes_requested" }]
          : [],
  );
  // Who only commented, with no verdict and not asked again: GitHub's field counts them too.
  const named = new Set([...asked, ...given.map((g) => g.accountId)]);
  const commented = PullsSql.selectCommenters(
    sql,
    number,
    Projects.MAX_ITEM_REVIEWERS,
  )
    .filter((accountId) => !named.has(accountId))
    .map((accountId) => ({ accountId, word: "commented" as const }));
  return [
    ...asked.map((accountId) => ({ accountId, word: "requested" as const })),
    ...given,
    ...commented,
  ].slice(0, Projects.MAX_ITEM_REVIEWERS);
}

function receiveProjectItemsMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ProjectItemsMessage,
): Promise<void> {
  switch (message.type) {
    case "project-items/facts":
      return factsStep(access.context, message);
    case "project-items/offer":
      return offerStep(access.context, message);
    case "project-items/settle":
      return settleStep(access.context, message);
    case "project-items/carried":
      carriedStep(access.context, message);
      return Promise.resolve();
    default:
      return Queue.unknownMessage(message);
  }
}

const projectItemsPolicies: Queue.Policies<ProjectItemsMessage> = {
  "project-items/facts": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "One Project told that its item's issue changed (one call, idempotent: it carries the issue as it is when it runs). Queued so the write makes no call and a burst is one message per Project, its membership marked waiting meanwhile. Lost, the item's copy would be stale until the issue's next change.",
    cost: 1,
    // 9 read and 3 written measured: the membership taken and rejoined, the issue, and the message's own
    // delete. Past that, the issue's labels and people, and 20 linked pull requests (MAX_ITEM_LINKED)
    // at four rows each.
    rows: { read: 150, written: 6 },
  },
  "project-items/offer": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "An issue offered to one Project (one call, idempotent: the Project answers the item it already has): one that adds from here by itself, at most MAX_AUTO_ADD_PROJECTS an event; or, a new sub-issue, each Project holding its parent, as project-items/facts queues one per Project holding an issue. Queued so the write makes no call, one message per Project, so each alarm step makes what its budget allows whatever the number. Lost, the issue would be missing from the Project until its next change.",
    cost: 1,
    // What a facts message reads, and the membership recorded when it's added. A Project that's gone
    // also clears the issues waiting for it, once, however many: the offers after it read nothing more.
    rows: { read: 150, written: 8 },
  },
  "project-items/settle": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "After a point-in-time recovery, one page of what one Project holds from here (one call, idempotent), its memberships made again and each queued to be told. Lost, the Project would go on showing issues that aren't here, and hear no more of those it added after the moment gone back to.",
    cost: 1,
    // Its page is HELD_PAGE items: for each, the issue's row, its membership and its message.
    rows: { read: 12 * Projects.HELD_PAGE, written: 7 * Projects.HELD_PAGE },
  },
  "project-items/carried": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "A label or milestone changed: a page of the issues carrying it (CARRIED_PAGE, and CARRIED_ITEMS of their items) queued for their Projects, and the next page after them (idempotent: one already waiting isn't queued again). Queued so the edit costs the same however many carry it. Lost, their cards would show the old name until each issue's next change.",
    cost: 0,
    // At most 500 read and 302 written, whether 60 issues carry it or 230, and whether each is in 2
    // Projects or 150 (queued-limits.test.ts): CARRIED_ITEMS bounds both.
    rows: { read: 550, written: 310 },
  },
};

export type {
  ProjectItemsMessage as Message,
  ProjectItemsFactsMessage as FactsMessage,
  ProjectItemsCarriedMessage as CarriedMessage,
};
export {
  MAX_AUTO_ADD_PROJECTS,
  MAX_CARRIED,
  standing,
  recovered,
  offerStep,
  queueFacts,
  extrasOf,
  CHANGES_FACTS,
  factsStep,
  projectItemsPolicies as policies,
  receiveProjectItemsMessage as receive,
  recorded,
};
