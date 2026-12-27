// What an issue or pull request event changes of its subject's state, as facets for the Inbox's slots
// (slots-ops.ts): each with its value before the event and after it. An agent acts on the line the
// slot makes of them ("assigned to you, 2 comments"), and a change undone before the slot settles
// nets to nothing. The subject's facets go to everyone told; an assignment or a review request is
// its own account's alone, so nobody else hears of it. An event with no facets of its own is news by
// itself, under its reason. Reads are the transaction's own DO SQL, bounded by the item.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isBuiltinBot } from "@githost/directory/read";
import type * as Events from "../events/events.ts";
import * as Words from "../events/words.ts";
import { actorRef } from "../inbox/actor-ref.ts";
import * as Inbox from "../inbox/inbox.ts";
import { APPROVAL, wroteKey, type Facets } from "../inbox/inbox-json.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";

interface NotifyChange {
  readonly now: Facets;
  readonly was: Facets;
}

/** Nothing of the subject's changed: whoever is told hears only of a facet of their own. */
const UNCHANGED: NotifyChange = { now: {}, was: {} };

const facet = (name: string, was: string, now: string): NotifyChange => ({
  now: { [name]: now },
  was: { [name]: was },
});

/** A yes or no of an account's own: assigned, asked, at the top. */
const flag = (name: string, was: boolean, now: boolean): NotifyChange =>
  facet(name, was ? "1" : "0", now ? "1" : "0");

const both = (a: NotifyChange, b: NotifyChange): NotifyChange => ({
  now: { ...a.now, ...b.now },
  was: { ...a.was, ...b.was },
});

/** A text edited, by its digest. */
const textFacet = (name: string, was: string, now: string): NotifyChange =>
  facet(name, digest(was), digest(now));

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** A text as a facet's value: compared, never shown, so a short hash stands for it. */
function digest(text: string): string {
  let h = FNV_OFFSET;
  for (let i = 0; i < text.length; i++)
    h = Math.imul(h ^ text.charCodeAt(i), FNV_PRIME) >>> 0;
  return h.toString(16).padStart(8, "0") + "." + String(text.length);
}

/** What kind of text `event` wrote, by its subject; undefined for one that isn't a comment or review. */
function wroteWhat(event: Events.Val): Inbox.WroteWhat | undefined {
  switch (event.subject.kind) {
    case "issue-comment":
      return "comment";
    case "review-comment":
      return "review_comment";
    case "review":
      return "review";
    default:
      return undefined;
  }
}

/**
 * What `event` wrote, as its own facet: its author, its opening words and the passages that mention
 * someone, so the line quotes it (githost#96). Nothing when it has no words, such as a bare approval.
 */
function wroteFacet(sql: SqlStorage, event: Events.Val): NotifyChange {
  const what = wroteWhat(event);
  const w = what === undefined ? undefined : Words.written(sql, event);
  if (what === undefined || w === undefined || w.excerpt.text === "")
    return UNCHANGED;
  return facet(
    wroteKey(what, Number(event.subject.id)),
    "",
    quoted(sql, event, w, event.at),
  );
}

/**
 * Whether whoever `event` mentions keeps somebody waiting until they answer it (inbox slots/asks.ts, githost#793):
 * a person, who has no way to say which of their mentions is a question, or an agent that said so (`asks`). Its
 * value is where it was asked: the words' own facet, so they're quoted until then, or the event.
 */
function awaits(event: Events.Val, id: string): NotifyChange {
  const by = event.actor;
  if (by === null || isBuiltinBot(by.accountId)) return UNCHANGED;
  const isPerson = actorRef(by.accountId, by.ownerId).kind === "User";
  if (!isPerson && event.payload.asks !== true) return UNCHANGED;
  const what = wroteWhat(event);
  return facet(
    "answer",
    "",
    what === undefined ? id : wroteKey(what, Number(event.subject.id)),
  );
}

/** What someone writes on an issue or pull request answers whoever waited on them there. */
const ANSWERED: NotifyChange = facet("answer", "", "");

/** The agent that wrote takes back what it had asked there (githost#886): nobody waits, where the question is its own. */
const TAKEN_BACK: NotifyChange = facet("answer", "", Inbox.TAKEN_BACK);

/** Whether `event` is somebody's own words there: a comment, a line's, or a review. */
const isWriting = (type: Events.Type): boolean =>
  type === "issues.comment_created" ||
  type === "pulls.review_comment_created" ||
  type === "pulls.review_submitted";

/** Said of words somebody else changed only: `by` is still their author, who may never have written them so. */
const quoted = (
  sql: SqlStorage,
  event: Events.Val,
  w: Words.Written,
  at: number,
): string =>
  JSON.stringify({
    by: w.author.accountId,
    at,
    words: w.excerpt.text,
    more: w.excerpt.truncated,
    passages: w.passages,
    ...(w.paragraphs > 1 ? { paragraphs: w.paragraphs } : {}),
    // For the agent it names, or whose person wrote it (github-shapes saidShape). A short one is whole in `words`.
    ...(w.excerpt.truncated &&
    (w.passages.length > 0 || w.author.ownerId === null)
      ? { whole: { text: w.whole.text, more: w.whole.truncated } }
      : {}),
    ...(Words.changedByAnother(sql, event, w.author.accountId)
      ? { changed: true }
      : {}),
  });

/**
 * The words of the comment or review `event` edited, deleted or restored, as they stand, for whoever
 * already holds them (Inbox.Delivery `rewrite`): "" takes them back. `gone`: take them back whatever
 * the text says now, from someone it no longer reaches.
 */
function rewroteFacet(
  sql: SqlStorage,
  event: Events.Val,
  gone: boolean,
): NotifyChange {
  const what = wroteWhat(event);
  if (what === undefined) return UNCHANGED;
  const w = gone ? undefined : Words.written(sql, event);
  return facet(
    wroteKey(what, Number(event.subject.id)),
    "",
    w === undefined || w.excerpt.text === "" ? "" : quoted(sql, event, w, w.at),
  );
}

/** The conversation's comments and the lines': a comment is a comment to whoever is told. */
function commentsOf(sql: SqlStorage, row: IssuesSql.IssueRow): number {
  return (
    row.comments +
    (row.isPull === 0
      ? 0
      : PullsSql.selectReviewCounts(sql, row.number).comments)
  );
}

/**
 * What `event` changed of its subject for everyone told; null when it's news by itself. `row` is
 * the item as it is now: as the event left it when the event is recorded, and later than that for a
 * late page of a team's mention (notify-actor.ts), which counts as news by itself.
 */
function subjectChange(
  sql: SqlStorage,
  event: Events.Val,
  row: IssuesSql.IssueRow,
): NotifyChange | null {
  const p = event.payload;
  switch (event.type) {
    case "issues.comment_created":
    case "pulls.review_comment_created": {
      const n = commentsOf(sql, row);
      return both(
        facet("comments", String(n - 1), String(n)),
        wroteFacet(sql, event),
      );
    }
    // Named from another issue: the line quotes the sentence (slots-ops.ts "referenced").
    case "issues.cross_referenced": {
      const ref: Inbox.Referenced =
        p.from === "here" || p.from === "public"
          ? {
              from: p.from,
              number: typeof p.sourceNumber === "number" ? p.sourceNumber : 0,
              title: Words.mentionedBy(sql, event),
              words: event.said?.sentence ?? sentenceNow(sql, p, row.number),
              ...(p.from === "public" && typeof p.sourceRepoId === "number"
                ? { repoId: p.sourceRepoId }
                : {}),
            }
          : { from: "private" };
      return facet(
        referencedKey(
          typeof p.sourceRepoId === "number" ? p.sourceRepoId : 0,
          typeof p.sourceNumber === "number" ? p.sourceNumber : 0,
          typeof p.sourceComment === "number" ? p.sourceComment : null,
        ),
        "",
        JSON.stringify(ref),
      );
    }
    case "issues.comment_deleted":
    case "pulls.review_comment_deleted": {
      // Its words are taken back by a delivery of their own (notify-record.ts rewrite).
      const n = commentsOf(sql, row);
      return facet("comments", String(n + 1), String(n));
    }
    case "issues.assigned":
    case "issues.unassigned":
    case "pulls.assigned":
    case "pulls.unassigned":
    case "pulls.review_requested":
    case "pulls.review_request_removed":
      return UNCHANGED;
    case "issues.edited":
    case "pulls.edited": {
      const title = Words.replacedTitle(sql, event);
      const body = Words.replacedBody(sql, event);
      return {
        now: {
          ...(title === undefined ? {} : { title: digest(row.title) }),
          ...(body === undefined ? {} : { body: digest(row.body) }),
        },
        was: {
          ...(title === undefined ? {} : { title: digest(title) }),
          ...(body === undefined ? {} : { body: digest(body) }),
        },
      };
    }
    case "issues.closed":
      return facet("state", "open", "closed");
    // Its last open blocker closed: the line names it by its number (slots-ops.ts "unblocked"). The value carries
    // its event's seq, so the same blocker closing again after a reopen is news again, read or not.
    case "issues.unblocked": {
      const by = typeof p.by === "number" ? p.by : 0;
      const unblocked: Inbox.Unblocked = {
        number: by,
        how: p.how === "unlinked" ? "unlinked" : "closed",
      };
      return facet(
        "unblocked",
        "",
        JSON.stringify({ ...unblocked, seq: event.seq }),
      );
    }
    // A merge writes pulls.merged and then pulls.closed saying `merged` (recordMerged), in one
    // transaction: both are the one move from open to merged, so the line says only "merged",
    // whichever comes first.
    case "pulls.closed":
      return p.merged === true
        ? facet("state", "open", "merged")
        : facet("state", "open", "closed");
    case "issues.reopened":
    case "pulls.reopened":
      return facet("state", "closed", "open");
    case "pulls.merged":
      return facet("state", "open", "merged");
    case "pulls.ready_for_review":
      return facet("draft", "1", "0");
    case "pulls.converted_to_draft":
      return facet("draft", "0", "1");
    case "pulls.base_changed":
      return typeof p.from === "string" && typeof p.to === "string"
        ? facet("base", p.from, p.to)
        : null;
    case "pulls.synchronized":
      return typeof p.before === "string" && typeof p.after === "string"
        ? facet("head", p.before, p.after)
        : null;
    case "pulls.review_submitted": {
      // A facet a verdict, so one person's approval never hides another's request for changes.
      const id = event.subject.id;
      const said = wroteFacet(sql, event);
      if (p.state === "APPROVED") return both(facet("approved", "", id), said);
      if (p.state === "CHANGES_REQUESTED")
        return both(facet("changes", "", id), said);
      // A review of only line comments says nothing they don't.
      return said === UNCHANGED
        ? UNCHANGED
        : both(facet("reviewed", "", id), said);
    }
    case "merge.auto_merge_disabled":
      return facet("merge_off:auto_merge", "", stoppedBy(p.stopped));
    case "merge_queue.removed":
      return facet("merge_off:queue", "", stoppedBy(p.stopped));
    default:
      return null;
  }
}

/**
 * A run's approval, asked for or given: a facet a workflow, whose value is the head that waits, so a
 * newer push asks again and an approval leaves nothing waiting. Null for any other event of a run.
 */
function approvalChange(event: Events.Val): NotifyChange | null {
  const { environment, asked } = event.payload;
  if (typeof environment === "string" && typeof asked === "string")
    return event.type === "runs.reviewed"
      ? facet(APPROVAL + "environment", asked, "")
      : facet(APPROVAL + "environment", "", asked);
  const { workflow, headOid, pull } = event.payload;
  if (typeof workflow !== "string" || typeof headOid !== "string") return null;
  if (pull === undefined) return null;
  const name = APPROVAL + workflow;
  return event.type === "runs.approved"
    ? facet(name, headOid, "")
    : facet(name, "", headOid);
}

/** The approvals `headOid`'s runs waited for, over: their pull request closed. */
const approvalsOver = (
  workflows: readonly string[],
  headOid: string,
): NotifyChange =>
  workflows
    .map((w) => facet(APPROVAL + w, headOid, ""))
    .reduce(both, UNCHANGED);

/** Who stopped the agent whose merge this put down (`stopped: {by}`), as the event carries it. */
function stoppedBy(v: unknown): string {
  const by: unknown =
    typeof v === "object" && v !== null ? Reflect.get(v, "by") : undefined;
  return typeof by === "string" ? by : "";
}

/**
 * For a cross-reference told after its event was recorded (a later page of subscribers), whose log
 * keeps no words: what its source here says now. A source elsewhere is named by its number alone.
 */
function sentenceNow(
  sql: SqlStorage,
  p: Events.Val["payload"],
  target: number,
): string {
  return p.from === "here" && typeof p.sourceNumber === "number"
    ? IssuesSql.sentenceFrom(
        sql,
        target,
        p.sourceNumber,
        typeof p.sourceComment === "number" ? p.sourceComment : null,
      )
    : "";
}

/**
 * The facet a reference's line is held under: one per text that named the issue (a comment, or the
 * source's body), so that text's edit or delete reaches it alone (NotifyRecord.recordNamedPage). A line
 * stored before is held under the plain "referenced", which reads the same and is never rewritten.
 */
const referencedKey = (
  sourceRepoId: number,
  sourceNumber: number,
  commentId: number | null,
): string =>
  "referenced:" +
  String(sourceRepoId) +
  "." +
  String(sourceNumber) +
  "." +
  (commentId === null ? "body" : String(commentId));

/** A change as an event's payload carries it. */
const payloadOf = (c: NotifyChange): Events.Json => ({
  now: { ...c.now },
  was: { ...c.was },
});

/** What the account an event names hears of its own: assigned or not, asked to review or not. */
function namedChange(type: Events.Type): NotifyChange {
  switch (type) {
    case "issues.assigned":
    case "pulls.assigned":
      return facet("assigned", "0", "1");
    case "issues.unassigned":
    case "pulls.unassigned":
      return facet("assigned", "1", "0");
    case "pulls.review_requested":
      return facet("review", "0", "1");
    case "pulls.review_request_removed":
      return facet("review", "1", "0");
    default:
      return UNCHANGED;
  }
}

/**
 * One recipient's slot state: the subject's change and their own, versioned by the event's place in
 * the repository's log, and a mention as a facet of its own, so it's said beside what else changed.
 */
function stateFor(
  event: Events.Val,
  id: string,
  subject: NotifyChange | null,
  own: NotifyChange,
  reason: Inbox.Reason | null,
): Inbox.SlotState {
  const mention: NotifyChange =
    reason === "mention" || reason === "team_mention"
      ? both(
          facet("mention", "", id),
          reason === "mention" ? awaits(event, id) : UNCHANGED,
        )
      : UNCHANGED;
  const now = { ...subject?.now, ...own.now, ...mention.now };
  const was = { ...subject?.was, ...own.was, ...mention.was };
  return subject === null && Object.keys(now).length === 0
    ? { v: event.seq, ...facet("event", "", id) }
    : { v: event.seq, now, was };
}

export type { NotifyChange as Change };
export {
  ANSWERED,
  TAKEN_BACK,
  UNCHANGED,
  approvalChange,
  approvalsOver,
  both,
  facet,
  flag,
  isWriting,
  namedChange,
  payloadOf,
  referencedKey,
  rewroteFacet,
  stateFor,
  subjectChange,
  textFacet,
};
