// GET /ready: what's ready for the Inbox's owner, a person's or an agent's, the newest asked first
// (githost#793): a person comes to it for what's new, and what they've let wait has waited by their choice.
// No kind comes above another. Each kind is read from the slots' partial index of live asks (slots_ask),
// newest first, and the kinds are merged in memory, so many of one kind never hide another. At most 3 of
// one kind in one repository, and whether more wait there: a hundred trial pull requests take one group.
//
// The index is walked, not jumped, so each kind looks at no more than LOOKED entries. Past that, `more`
// says the list isn't everything: a repository with more asks of one kind than LOOKED, all newer, can hide
// an older one of the same kind elsewhere. Only what's shown is read whole.
import { countItems } from "@githost/lib/row-meter-part";
import type * as Ctx from "../inbox-context.ts";
import { parseText, subjectOf, wroteAt, wroteOf } from "../inbox-json.ts";
import { ASK_KIND_NAMES, MAX_ASKED_TEXT } from "../inbox.ts";
import type * as Inbox from "../inbox.ts";
import { reaches } from "../inbox-scope.ts";
import * as ThreadsOps from "../threads/threads-ops.ts";
import * as ThreadsSql from "../threads/threads-sql.ts";
import {
  ANSWER,
  ASK_KINDS,
  BY_ANSWER,
  alsoAwaited,
  askedBy,
  awaited,
  overForOf,
  overOf,
  stepOf,
} from "./asks.ts";
import * as SlotsOps from "./slots-ops.ts";
import * as SlotsSql from "./slots-sql.ts";

/** Asks one read gives at most, in all. */
const MAX_READY = 20;
/** Asks of one kind in one repository a group shows. */
const GROUP = 3;
/** Of what's unread and asks nothing, how much a list of what waits quotes: the newest. */
const NEWS = 3;
/** Live asks of one kind a read looks at, at most, an index entry each; and the account's own unread notices, which no index orders. */
const LOOKED = 100;

/**
 * Live asks a read opens whole, at most: those it shows, one more for each group, and those a narrowed
 * token's permissions hold back, which only the row says. Past it, `more`.
 */
const OPENED = 60;

/** A stored RepoRef, or null. */
function repoOf(text: string | null): Inbox.RepoRef | null {
  if (text === null) return null;
  const v = parseText(text);
  if (typeof v !== "object" || v === null) return null;
  const repoId: unknown = Reflect.get(v, "repoId");
  const tenantId: unknown = Reflect.get(v, "tenantId");
  const visibility: unknown = Reflect.get(v, "visibility");
  return typeof repoId === "number" &&
    typeof tenantId === "number" &&
    (visibility === "public" ||
      visibility === "private" ||
      visibility === "internal")
    ? { repoId, tenantId, visibility }
    : null;
}

/**
 * What's written there that @mentions someone, the questions the owner hasn't answered first, the newest of them, whatever
 * its author has added since, before the others, then newest first: all of it, or only what the owner hasn't read
 * and the questions they haven't answered. Words already read stay in the row until its next delivery (slots-ops.ts forgetWords).
 */
function mentionsIn(
  row: { readonly seen: string; readonly now: string },
  which: "unread" | "all",
): Inbox.ReadyMention[] {
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  const question = awaited(now);
  const others = new Set(alsoAwaited(now).map((q) => q.where));
  return Object.entries(now)
    .flatMap(([key, [value]]) => {
      const w =
        key.startsWith("wrote:") &&
        (which === "all" ||
          key === question ||
          others.has(key) ||
          seen[key]?.[0] !== value)
          ? wroteOf(key, value)
          : undefined;
      return w === undefined || w.passages.length === 0
        ? []
        : [{ ...w, asks: key === question ? 2 : others.has(key) ? 1 : 0 }];
    })
    .sort((a, b) => (a.asks === b.asks ? b.at - a.at : b.asks - a.asks))
    .map((w, at, all) => ({
      by: w.by,
      passages: w.passages,
      wrote: { what: w.what, id: w.id },
      // Several may wait on an answer there: each author's first has it whole.
      ...(all.findIndex((o) => o.by === w.by) === at &&
      (w.whole !== undefined || !w.more)
        ? {
            whole: {
              text: w.whole?.text ?? w.words,
              paragraphs: w.paragraphs ?? 1,
            },
          }
        : {}),
    }));
}

/**
 * What was asked of the owner on these issues and pull requests, read or not: a list of agents waiting for an
 * answer quotes the question until it's answered, and reading a mention ends it as something ready
 * (githost#666). `messages`: those they were sent, by id, for one that asked in a message; none for a token narrowed
 * to repositories. A row by its key for each, two for one named as the other kind, at most MAX_ASKED of either, and for a message two more: when they last
 * wrote to its sender, and when they read it.
 */
function asked(
  sql: Ctx.Context["sql"],
  on: readonly Inbox.AskedOn[],
  messages: readonly string[],
  scope: Inbox.Scope | null,
): Inbox.AskedAnswer {
  return {
    messages:
      scope !== null
        ? []
        : messages.flatMap((id) => {
            const row = SlotsSql.select(sql, SlotsOps.messageKey(id));
            const text =
              row?.reason === "message"
                ? SlotsSql.heldOf(row.now)["message"]?.[0]
                : undefined;
            return row === undefined || text === undefined
              ? []
              : [
                  {
                    id,
                    text: text.slice(0, MAX_ASKED_TEXT),
                    answeredAt: ThreadsOps.answeredAt(sql, row),
                  },
                ];
          }),
    asked: on.flatMap((o) => {
      const lineOf = (type: Inbox.AskedOn["type"]) =>
        SlotsSql.selectAsked(
          sql,
          `${String(o.repoId)}|${type}|${String(o.number)}`,
          o.repoId,
          scope,
        );
      // A repository numbers both together, and what an agent waits on calls either an issue: a question asked on a pull
      // request had no words on Home (githost#1197).
      const row =
        lineOf(o.type) ?? lineOf(o.type === "Issue" ? "PullRequest" : "Issue");
      if (row === undefined) return [];
      const mentions = mentionsIn(row, "all");
      const now = SlotsSql.heldOf(row.now);
      const over = overOf({ now, ask: row.ask, askAt: row.askAt });
      const overFor = overForOf(now);
      return mentions.length === 0 && over === null && overFor === undefined
        ? []
        : [
            {
              ...o,
              mentions,
              over,
              ...(overFor === undefined ? {} : { overFor }),
            },
          ];
    }),
  };
}

/**
 * What's unread on an issue or pull request assigned to the owner: the newest somebody wrote there, whomever it names,
 * or else the assignment itself. Whoever opens an issue and assigns it to them is telling them something (githost#157).
 */
function assignedNews(
  row: ReturnType<typeof SlotsSql.unreadAssigned>[number],
): Inbox.MentionNews | undefined {
  const subject = subjectOf(parseText(row.subject));
  const seen = SlotsSql.heldOf(row.seen);
  const [newest] = Object.entries(SlotsSql.heldOf(row.now))
    .flatMap(([key, [value]]) =>
      key.startsWith("wrote:") && seen[key]?.[0] !== value
        ? (wroteOf(key, value) ?? [])
        : [],
    )
    .toSorted((a, b) => b.at - a.at);
  const now = SlotsSql.heldOf(row.now);
  const given =
    newest === undefined && seen["assigned"]?.[0] !== now["assigned"]?.[0];
  return (newest === undefined && !given) ||
    subject === undefined ||
    row.repoId === null
    ? undefined
    : {
        repoId: row.repoId,
        ask: {
          kind: "assigned",
          key: row.key,
          repo: repoOf(row.repo),
          subject,
          reason: row.reason,
          by: given ? askedBy("assigned", now) : null,
          mentions: mentionsIn(row, "unread"),
          read: false,
          asks: false,
          step: null,
          at: newest?.at ?? row.at,
        },
        said:
          newest === undefined
            ? undefined
            : {
                by: newest.by,
                words: newest.words,
                wrote: { what: newest.what, id: newest.id },
              },
      };
}

type Notice = ReturnType<typeof ThreadsSql.unreadNotices>[number];

/** Something that may be shown, and when it was asked: a live ask, or a notice of the account's own. */
type Candidate =
  | {
      readonly kind: Inbox.AskKind;
      readonly at: number;
      readonly ask: SlotsSql.AskAt;
    }
  | { readonly kind: "failed"; readonly at: number; readonly notice: Notice };

/** What a candidate says; undefined where its reader can't see it. */
function askShown(
  sql: Ctx.Context["sql"],
  c: Candidate,
  scope: Inbox.Scope | null,
): Omit<Inbox.ReadyAsk, "at"> | undefined {
  if ("notice" in c) {
    const subject = subjectOf(parseText(c.notice.subject));
    return subject === undefined
      ? undefined
      : {
          kind: c.kind,
          key: c.notice.key,
          repo: null,
          subject,
          reason: c.notice.reason,
          by: null,
          mentions: [],
          read: false,
          asks: false,
          step: null,
        };
  }
  const row = SlotsSql.selectAsk(sql, c.ask, scope);
  const subject =
    row === undefined ? undefined : subjectOf(parseText(row.subject));
  if (row === undefined || subject === undefined) return undefined;
  const mentions = mentionsIn(row, "unread");
  const held = SlotsSql.heldOf(row.now);
  const question = awaited(held);
  // Whoever asked, where somebody waits: their words may be gone while another's are here.
  const asker =
    (question === undefined
      ? undefined
      : (wroteOf(question, held[question]?.[0] ?? "")?.by ??
        held[ANSWER]?.[3])) ?? mentions[0]?.by;
  const others = alsoAwaited(held).map(({ by, at, where }) => {
    const wrote = wroteAt(where);
    return { by, at, ...(wrote === undefined ? {} : { wrote }) };
  });
  return {
    kind: c.kind,
    key: row.key,
    ...(row.threadId === null ? {} : { thread: row.threadId }),
    repo: repoOf(row.repo),
    subject,
    reason: row.reason,
    by: (c.kind === "mention" ? asker : undefined) ?? askedBy(c.kind, held),
    mentions,
    read: row.read !== 0,
    asks: question !== undefined,
    ...(others.length === 0 ? {} : { others }),
    ...(c.kind === "review" && held.review?.[2] === BY_ANSWER
      ? { replied: true as const }
      : {}),
    step: c.kind === "permission" ? stepOf(held) : null,
  };
}

/**
 * What's ready, the newest asked first, at most `limit` asks; a group comes where its
 * newest does. `since`: only what became ready after it. `times`: each ask says since when.
 * `waiting`: without the mentions nobody waits on the owner for (counted, the newest quoted, with what's unread on issues
 * and pull requests assigned to them), and with every ask of a group up to `limit`: a list of
 * all that waits would otherwise lose an old question behind three newer mentions that ask nothing (githost#388).
 */
function ready(
  context: Ctx.Context,
  q: {
    readonly limit: number;
    readonly since: number | null;
    readonly times: boolean;
    /** Only these kinds; null: all. */
    readonly kinds: ReadonlySet<Inbox.AskKind> | null;
    readonly waiting: boolean;
  },
  scope: Inbox.Scope | null,
): Inbox.ReadyAnswer {
  const { sql } = context;
  const limit = Math.max(1, Math.min(q.limit, MAX_READY));
  const wanted = (k: Inbox.AskKind): boolean =>
    q.kinds === null || q.kinds.has(k);
  countItems(q.kinds?.size ?? ASK_KIND_NAMES.length);
  const notices = wanted("failed")
    ? ThreadsSql.unreadNotices(
        sql,
        { since: q.since, limit: LOOKED + 1 },
        scope,
      )
    : [];
  let more = notices.length > LOOKED;
  const candidates: Candidate[] = notices
    .slice(0, LOOKED)
    .map((notice) => ({ kind: "failed", at: notice.at, notice }));
  for (const kind of ASK_KINDS.filter(wanted)) {
    const found = SlotsSql.newestAsks(sql, {
      kind,
      since: q.since,
      limit: LOOKED + 1,
    });
    more ||= found.length > LOOKED;
    for (const ask of found.slice(0, LOOKED))
      if (reaches(scope, ask.repoId))
        candidates.push({ kind, at: ask.at, ask });
  }
  candidates.sort((a, b) => b.at - a.at);
  const groups = new Map<
    string,
    {
      readonly kind: Inbox.AskKind;
      readonly repoId: number | null;
      readonly asks: Inbox.ReadyAsk[];
      more: boolean;
    }
  >();
  const mentioned: number[] = [];
  const news: Inbox.MentionNews[] = [];
  let taken = 0;
  let opened = 0;
  for (const c of candidates) {
    const repoId = "ask" in c ? c.ask.repoId : null;
    const id = c.kind + "|" + String(repoId);
    const group = groups.get(id);
    if (group === undefined && taken === limit) {
      more = true;
      continue;
    }
    // Its group says already that more wait there.
    if (group?.more === true) continue;
    if ("ask" in c && opened++ === OPENED) {
      more = true;
      break;
    }
    const ask = askShown(sql, c, scope);
    if (ask === undefined) continue;
    if (q.waiting && ask.kind === "mention" && !ask.asks) {
      if (repoId === null) continue;
      mentioned.push(repoId);
      if (ask.mentions.length > 0)
        news.push({ repoId, ask: { ...ask, at: c.at } });
      continue;
    }
    if (
      group !== undefined &&
      ((!q.waiting && group.asks.length === GROUP) || taken === limit)
    )
      group.more = true;
    else {
      const said = q.times ? { ...ask, at: c.at } : ask;
      if (group === undefined)
        groups.set(id, { kind: c.kind, repoId, asks: [said], more: false });
      else group.asks.push(said);
      taken += 1;
    }
  }
  // On something that's theirs, a question may name nobody, and only its reader can tell (githost#157).
  if (q.waiting)
    for (const row of SlotsSql.unreadAssigned(
      sql,
      { looked: LOOKED, assignment: !wanted("assigned") },
      scope,
    )) {
      const written = assignedNews(row);
      if (written === undefined) continue;
      mentioned.push(written.repoId);
      news.push(written);
    }
  return {
    groups: [...groups.values()],
    more,
    ...(q.waiting
      ? {
          mentioned,
          news: news
            .toSorted((a, b) => (b.ask.at ?? 0) - (a.ask.at ?? 0))
            .slice(0, NEWS),
        }
      : {}),
  };
}

export { MAX_READY, asked, ready };
