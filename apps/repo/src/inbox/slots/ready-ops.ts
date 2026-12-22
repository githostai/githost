// GET /ready: what's ready for the Inbox's owner, a person's or an agent's, read from the slots' partial
// index of live asks (slots_ask) and nothing else. Each kind in its tier's order (slots/asks.ts), each
// repository of it by a seek, at most 3 of one kind in one repository and whether more wait there: a
// hundred trial pull requests take one group, and three choices in one repository can each be seen.
// So a read costs what it shows, however many asks wait, and the order comes from the index or from
// memory, never a sort in SQL (the wiki's What-githost-may-cost, rule 4).
import type * as Ctx from "../inbox-context.ts";
import { parseText, subjectOf, wroteOf } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";
import * as ThreadsSql from "../threads/threads-sql.ts";
import { ASK_KINDS, askTier } from "./asks.ts";
import * as SlotsSql from "./slots-sql.ts";

/** Asks one read gives at most, in all. */
const MAX_READY = 20;
/** Asks of one kind in one repository a group shows. */
const GROUP = 3;
/** The account's unread notices a read looks at, at most: they're few, and ordered in memory. */
const NOTICES = 12;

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
 * What's written there that @mentions someone, newest first: all of it, or only what the owner hasn't read.
 * Words already read stay in the row until its next delivery (slots-ops.ts forgetWords).
 */
function mentionsIn(
  row: { readonly seen: string; readonly now: string },
  which: "unread" | "all",
): Inbox.ReadyMention[] {
  const seen = SlotsSql.heldOf(row.seen);
  return Object.entries(SlotsSql.heldOf(row.now))
    .flatMap(([key, [value]]) => {
      const w =
        key.startsWith("wrote:") &&
        (which === "all" || seen[key]?.[0] !== value)
          ? wroteOf(key, value)
          : undefined;
      return w === undefined || w.passages.length === 0 ? [] : [w];
    })
    .sort((a, b) => b.at - a.at)
    .map((w) => ({ by: w.by, passages: w.passages }));
}

/**
 * What was asked of the owner on these issues and pull requests, read or not: a list of agents waiting for an
 * answer quotes the question until it's answered, and reading a mention ends it as something ready
 * (githost#666). A row by its key for each, at most MAX_ASKED.
 */
function asked(
  sql: Ctx.Context["sql"],
  on: readonly Inbox.AskedOn[],
  scope: Inbox.Scope | null,
): Inbox.AskedAnswer {
  return {
    asked: on.flatMap((o) => {
      const row = SlotsSql.selectAsked(
        sql,
        `${String(o.repoId)}|${o.type}|${String(o.number)}`,
        o.repoId,
        scope,
      );
      const mentions = row === undefined ? [] : mentionsIn(row, "all");
      return mentions.length === 0 ? [] : [{ ...o, mentions }];
    }),
  };
}

/**
 * What's ready, gone wrong first, then what asks by name, the longest waiting first within each tier;
 * at most `limit` asks. `since`: only what became ready after it. `times`: each ask says since when.
 */
function ready(
  context: Ctx.Context,
  q: {
    readonly limit: number;
    readonly since: number | null;
    readonly times: boolean;
    /** Only these kinds; null: all. */
    readonly kinds: ReadonlySet<Inbox.AskKind> | null;
  },
  scope: Inbox.Scope | null,
): Inbox.ReadyAnswer {
  const { sql } = context;
  const limit = Math.max(1, Math.min(q.limit, MAX_READY));
  const groups: (Inbox.ReadyGroup & { readonly oldest: number })[] = [];
  let taken = 0;
  let more = false;
  // The account's own unread threads, the longest waiting first: its notices (an agent stopped, a budget
  // spent: Notifications' failures), and invitations to an organization, which are asked by name.
  const asksFor = (kind: Inbox.AskKind): boolean =>
    q.kinds === null || q.kinds.has(kind);
  const account =
    asksFor("failed") || asksFor("invitation")
      ? ThreadsSql.unreadNotices(
          sql,
          { since: q.since, limit: NOTICES + 1 },
          scope,
        )
      : [];
  const own = account
    .slice(0, NOTICES)
    .flatMap((r) => {
      const subject = subjectOf(parseText(r.subject));
      return subject === undefined ? [] : [{ ...r, subject }];
    })
    .sort((a, b) => a.at - b.at);
  for (const kind of ["failed", "invitation"] as const) {
    if (!asksFor(kind)) continue;
    const waiting = own.filter(
      (r) =>
        (r.subject.type === "OrganizationInvitation") ===
        (kind === "invitation"),
    );
    const shown = waiting.slice(0, Math.min(GROUP, limit - taken));
    if (shown.length === 0) {
      more ||= waiting.length > 0;
      continue;
    }
    taken += shown.length;
    groups.push({
      kind,
      repoId: null,
      asks: shown.map((r) => ({
        kind,
        key: r.key,
        repo: null,
        subject: r.subject,
        reason: r.reason,
        mentions: [],
        ...(q.times ? { at: r.at } : {}),
      })),
      more: waiting.length > shown.length || account.length > NOTICES,
      oldest: shown[0]?.at ?? 0,
    });
  }
  for (const kind of ASK_KINDS.filter(
    (k) => q.kinds === null || q.kinds.has(k),
  )) {
    if (taken === limit) {
      more ||= SlotsSql.readyRepo(sql, kind, undefined) !== undefined;
      if (more) break;
      continue;
    }
    let after: number | null | undefined = undefined;
    for (;;) {
      const at = SlotsSql.readyRepo(sql, kind, after);
      if (at === undefined) break;
      if (taken === limit) {
        more = true;
        break;
      }
      after = at.repoId;
      const rows = SlotsSql.readyGroup(
        sql,
        {
          kind,
          repoId: at.repoId,
          since: q.since,
          limit: Math.min(GROUP, limit - taken) + 1,
        },
        scope,
      );
      const shown = rows.slice(0, Math.min(GROUP, limit - taken));
      const asks: Inbox.ReadyAsk[] = [];
      for (const r of shown) {
        const subject = subjectOf(parseText(r.subject));
        if (subject === undefined) continue;
        asks.push({
          kind,
          key: r.key,
          repo: repoOf(r.repo),
          subject,
          reason: r.reason,
          mentions: mentionsIn(r, "unread"),
          ...(q.times ? { at: r.at } : {}),
        });
      }
      if (asks.length === 0) continue;
      taken += asks.length;
      groups.push({
        kind,
        repoId: at.repoId,
        asks,
        more: rows.length > shown.length,
        oldest: shown[0]?.at ?? 0,
      });
    }
    if (more) break;
  }
  // The tier first, then the longest waiting: in memory, over at most `limit` groups.
  groups.sort((a, b) =>
    askTier(a.kind) !== askTier(b.kind)
      ? askTier(a.kind) - askTier(b.kind)
      : a.oldest - b.oldest,
  );
  return {
    groups: groups.map((g) => ({
      kind: g.kind,
      repoId: g.repoId,
      asks: g.asks,
      more: g.more,
    })),
    more,
  };
}

export { MAX_READY, asked, ready };
