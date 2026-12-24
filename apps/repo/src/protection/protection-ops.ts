// Branch protection's writes: a rule put or removed for one pattern, in one transaction with its
// event and the work it causes. A rule is read live by can(), the push path and the merge gate, so
// those see it at once; what was computed under the old rule (open pulls' mergeability and code
// owners, auto-merge waiting on its checks, the merge queues' built groups) is redone by
// protection/changed, a page at a time, so no step grows with the repository's pulls or queues.
import * as ActsSql from "../acts/acts-sql.ts";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as AuditActs from "../audit/audit-acts.ts";
import type * as Events from "../events/events.ts";
import * as RecordEvent from "../events/record.ts";
import type * as Issues from "../issues/issues.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import {
  coversAll,
  matchesAny,
  normalizePattern,
  overlaps,
} from "../repo/patterns.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import type * as Protection from "./protection.ts";
import { MAX_CHECKS, MAX_RULES } from "./protection.ts";
import type * as ProtectionActor from "./protection-actor.ts";
import * as ProtectionSql from "./protection-sql.ts";

/** Open pulls looked at per protection/changed step. */
const PULLS_PAGE = 50;
/** Merge queues settled again per step: each is at most MergeQueueSql.MAX_ENTRIES entries. */
const BASES_PAGE = 5;

const fail = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

/**
 * The rule's bypass teams by id: the owner org's team for each slug, in one Tenant call (only when
 * the rule names teams). A slug the owner has no team for is 422, as is any team on a repository
 * no organization owns.
 */
async function resolveTeams(
  access: Repo.ContextAccess,
  slugs: readonly string[],
): Promise<Protection.BypassTeam[]> {
  if (slugs.length === 0) return [];
  const { context } = access;
  const found = await context.ports.tenant.teamIds(
    context.entity.ownerId,
    slugs,
  );
  const ids = new Map(found.map((t) => [t.slug.toLowerCase(), t.teamId]));
  const missing = slugs.filter((s) => !ids.has(s));
  if (missing.length > 0)
    fail(
      422,
      "validation",
      "bypassTeams: this repository's owner has no team " +
        missing.map((s) => '"' + s + '"').join(", "),
    );
  return slugs.map((slug) => ({ id: ids.get(slug) ?? 0, slug }));
}

/** Why nothing could land under a rule that refuses merge commits, or null: GitHub asks some way of it too. */
function cantLand(s: Repo.Settings, rule: Protection.Rule): string | null {
  if (!rule.linearHistory) return null;
  if (!s.allowSquashMerge && !s.allowRebaseMerge)
    return "linearHistory: this repository's pull requests land only by a merge commit, which this refuses. Allow squash or rebase merging first";
  return rule.mergeQueue?.method === "MERGE"
    ? "linearHistory: the merge queue lands pull requests by a merge commit, which this refuses. Set the queue to squash or rebase"
    : null;
}

type Placed = { readonly pattern: string; readonly rule: Protection.Rule };

/** Whether some branch could be under both rules. */
const meet = (a: Placed, b: Placed): boolean =>
  overlaps(a.pattern, b.pattern) &&
  !coversAll(a.rule.exclude, b.pattern) &&
  !coversAll(b.rule.exclude, a.pattern);

/**
 * Why a rule can't stand beside `others`, each a rule that's on, or null. Every rule that covers a branch holds
 * it (githost#1047), so one that refuses merge commits and one whose queue makes them would let nothing land,
 * and a branch's checks are bounded together.
 */
function cantStand(it: Placed, others: readonly Placed[]): string | null {
  const beside = others.filter((o) => meet(it, o));
  const name = (p: string): string => p.replace(/^refs\/heads\//, "");
  const merges = (r: Protection.Rule): boolean =>
    r.mergeQueue?.method === "MERGE";
  const stuck = beside.find(
    (o) =>
      (it.rule.linearHistory && merges(o.rule)) ||
      (o.rule.linearHistory && merges(it.rule)),
  );
  if (stuck !== undefined)
    return it.rule.linearHistory
      ? `linearHistory: the rule for ${name(stuck.pattern)} covers some of the same branches, and its merge queue lands pull requests by a merge commit, which this refuses. Set that queue to squash or rebase, or leave its branches out of this rule`
      : `mergeQueue.method: the rule for ${name(stuck.pattern)} covers some of the same branches and refuses merge commits, which this queue lands by. Set the queue to squash or rebase, or leave its branches out of this rule`;
  const checks = it.rule.checks?.contexts ?? [];
  const all = new Set([
    ...checks,
    ...beside.flatMap((o) => o.rule.checks?.contexts ?? []),
  ]);
  return checks.length > 0 && all.size > MAX_CHECKS
    ? `checks: a branch has at most ${String(MAX_CHECKS)} required checks, and with the other rules that cover some of the same branches this comes to ${String(all.size)}`
    : null;
}

/** Whether a rule on tags asks for what only a pull request meets, which never changes a tag. */
const asksPull = (
  r: Pick<Protection.Rule, "reviews" | "mergeQueue" | "conversationResolution">,
): boolean =>
  r.reviews !== null || r.mergeQueue !== null || r.conversationResolution;

/** Queue protection/changed's first step for `pattern`. Call inside the write's transaction. */
function changed(
  access: Repo.ContextAccess,
  pattern: string,
  now: number,
): void {
  const message: ProtectionActor.ChangedMessage = {
    type: "protection/changed",
    pattern: normalizePattern(pattern),
    pulls: 0,
    bases: "",
  };
  QueueSql.enqueue(access.context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/** A rule's settings for its event. Not who may bypass it: the log is no place for that list. */
function settingsOf(r: Protection.Rule): Events.Json {
  return {
    reviews: r.reviews === null ? null : { ...r.reviews },
    checks:
      r.checks === null
        ? null
        : {
            strict: r.checks.strict,
            contexts: [...r.checks.contexts],
            runner: [...r.checks.runner],
          },
    enforceAdmins: r.enforceAdmins,
    linearHistory: r.linearHistory,
    forcePushes: r.forcePushes,
    deletions: r.deletions,
    lock: r.lock,
    conversationResolution: r.conversationResolution,
    mergeQueue: r.mergeQueue !== null,
    blockCreations: r.blockCreations,
    checksOnCreate: r.checksOnCreate,
    exclude: [...r.exclude],
    name: r.name,
    on: r.off === null,
  };
}

const idOf = (access: Repo.ContextAccess, pattern: string): number =>
  ProtectionSql.idOf(access.context.sql, pattern) ??
  fail(500, "internal", "the rule for " + pattern + " has no row");

function record(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  type: "protection.created" | "protection.edited" | "protection.deleted",
  pattern: string,
  rule: { readonly id: number; readonly is: Protection.Rule },
  was: Protection.Rule | null,
  now: number,
): void {
  RecordEvent.event(
    access.context,
    {
      type,
      actor: acting.actor,
      subject: { kind: "protection", id: normalizePattern(pattern) },
      payload: {
        pattern: normalizePattern(pattern),
        id: rule.id,
        rule: settingsOf(rule.is),
        ...(was === null ? {} : { was: settingsOf(was) }),
      },
    },
    now,
    { act: ActsSql.put(access.context.sql, acting.act) },
  );
}

/**
 * PUT /protection/:pattern: write `pattern`'s rule, protecting it if it wasn't (at most MAX_RULES
 * patterns). At most 1 subrequest, the Tenant's team lookup when the rule names teams.
 */
async function putRule(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  pattern: string,
  write: Protection.RuleWrite,
  now: number,
): Promise<Protection.Val> {
  // A rule saved before this was refused can still be changed in its other parts.
  const old = ProtectionSql.select(
    access.context.sql,
    write.from ?? pattern,
  )?.rule;
  if (
    normalizePattern(pattern).startsWith("refs/tags/") &&
    asksPull(write) &&
    (old === undefined || !asksPull(old))
  )
    fail(
      422,
      "validation",
      "a tag isn't changed by a pull request: a rule on tags holds who creates, moves and deletes them, and their checks",
    );
  const bypassTeams = await resolveTeams(access, write.bypassTeams);
  const rule: Omit<
    Protection.Rule,
    "blockCreations" | "checksOnCreate" | "exclude" | "name" | "off"
  > = {
    reviews: write.reviews,
    checks: write.checks,
    enforceAdmins: write.enforceAdmins,
    linearHistory: write.linearHistory,
    forcePushes: write.forcePushes,
    deletions: write.deletions,
    lock: write.lock,
    conversationResolution: write.conversationResolution,
    bypass: write.bypass,
    bypassTeams,
    mergeQueue: write.mergeQueue,
  };
  const { context } = access;
  return AuditActs.byCaller(access, { now }, () => {
    const { sql } = context;
    const had = ProtectionSql.select(sql, pattern);
    // Moved from another pattern: that one's row goes, and this one takes its number.
    const moved =
      write.from === undefined ||
      normalizePattern(write.from) === normalizePattern(pattern)
        ? undefined
        : (ProtectionSql.select(sql, write.from) ??
          fail(
            404,
            "not-found",
            normalizePattern(write.from) + " isn't protected",
          ));
    if (moved !== undefined && had !== undefined)
      fail(
        422,
        "validation",
        normalizePattern(pattern) + " has a rule already: change that one",
      );
    if (moved !== undefined) {
      const gone = { id: idOf(access, moved.pattern), is: moved.rule };
      ProtectionSql.remove(sql, moved.pattern);
      record(
        access,
        acting,
        "protection.deleted",
        moved.pattern,
        gone,
        null,
        now,
      );
      changed(access, moved.pattern, now);
    } else if (had === undefined && ProtectionSql.count(sql) >= MAX_RULES)
      fail(
        422,
        "validation",
        "at most " + String(MAX_RULES) + " protected patterns",
      );
    // A writer who doesn't name it (a tool that doesn't know it, or GitHub's defaults) never loosens a rule,
    // nor one moved to another pattern.
    const blockCreations =
      write.blockCreations ?? (had ?? moved)?.rule.blockCreations ?? false;
    // Nor does it turn one on or off. Who turned it off, and when, stays through every other change.
    const was = (had ?? moved)?.rule.off ?? null;
    const off =
      write.on === undefined
        ? was
        : write.on
          ? null
          : (was ?? { byId: acting.actor.accountId, at: now });
    const exclude = write.exclude ?? (had ?? moved)?.rule.exclude ?? [];
    if (coversAll(exclude, pattern))
      fail(
        422,
        "validation",
        `exclude: this leaves out every branch ${normalizePattern(pattern)} covers, so the rule would hold nothing`,
      );
    const before = (had ?? moved)?.rule;
    const whole: Protection.Rule = {
      ...rule,
      blockCreations,
      // Without a check there's nothing for a new branch to have passed.
      checksOnCreate:
        rule.checks !== null &&
        (write.checksOnCreate ?? before?.checksOnCreate ?? false),
      exclude,
      name: write.name === undefined ? (before?.name ?? null) : write.name,
      off,
    };
    const others = ProtectionSql.applied(sql).filter(
      (v) =>
        v.pattern !== normalizePattern(pattern) && v.pattern !== moved?.pattern,
    );
    // One that was so already can still be changed in its other parts.
    for (const asks of [
      (r: Protection.Rule) => cantLand(context.entity.settings, r),
      (r: Protection.Rule) =>
        cantStand({ pattern: normalizePattern(pattern), rule: r }, others),
    ]) {
      const why = off === null ? asks(whole) : null;
      if (
        why !== null &&
        (before === undefined || before.off !== null || asks(before) !== why)
      )
        fail(422, "validation", why);
    }
    ProtectionSql.put(sql, pattern, whole, acting.actor.accountId, now, moved);
    record(
      access,
      acting,
      had === undefined ? "protection.created" : "protection.edited",
      pattern,
      { id: idOf(access, pattern), is: whole },
      had?.rule ?? null,
      now,
    );
    changed(access, pattern, now);
    return (
      ProtectionSql.select(sql, pattern) ??
      fail(500, "internal", "the rule for " + pattern + " wasn't written")
    );
  });
}

/** DELETE /protection/:pattern: unprotect `pattern`. 404 when it isn't protected. */
function removeRule(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  pattern: string,
  now: number,
): void {
  const { context } = access;
  AuditActs.byCaller(access, { now }, () => {
    const { sql } = context;
    const had =
      ProtectionSql.select(sql, pattern) ??
      fail(404, "not-found", normalizePattern(pattern) + " isn't protected");
    const rule = { id: idOf(access, pattern), is: had.rule };
    ProtectionSql.remove(sql, pattern);
    record(access, acting, "protection.deleted", pattern, rule, null, now);
    changed(access, pattern, now);
  });
}

/**
 * One protection/changed step. First the open pulls, PULLS_PAGE at a time: each into a base the
 * pattern matches is computed again (its code owners and checks are the rule's), which reconsiders
 * its auto-merge. Then the merge queues, BASES_PAGE bases at a time: each the pattern matches is
 * settled again on the rule as it now stands, and a queue the rule dropped is cleared by its tick.
 */
function changedStep(
  access: Repo.ContextAccess,
  message: ProtectionActor.ChangedMessage,
  now: number,
): void {
  const { context } = access;
  const pattern = [message.pattern];
  context.storage.transactionSync(() => {
    const { sql } = context;
    if (message.pulls !== null) {
      const page = MergeSql.selectOpenAfter(sql, message.pulls, PULLS_PAGE);
      for (const open of page)
        if (matchesAny(normalizePattern(open.baseRef), pattern))
          MergeOps.requestCompute(access, open.number, now, true);
      const last = page.at(-1);
      next(
        access,
        message,
        page.length === PULLS_PAGE && last !== undefined
          ? { pulls: last.number, bases: "" }
          : { pulls: null, bases: "" },
      );
      return;
    }
    const bases = MergeQueueSql.selectBasesAfter(
      sql,
      message.bases,
      BASES_PAGE,
    );
    for (const base of bases)
      if (matchesAny(normalizePattern(base), pattern))
        MergeQueueOps.ruleChanged(access, base, now);
    const last = bases.at(-1);
    if (bases.length === BASES_PAGE && last !== undefined)
      next(access, message, { pulls: null, bases: last });
  });
}

function next(
  access: Repo.ContextAccess,
  message: ProtectionActor.ChangedMessage,
  cursor: ProtectionActor.Cursor,
): void {
  const step: ProtectionActor.ChangedMessage = {
    type: "protection/changed",
    pattern: message.pattern,
    pulls: cursor.pulls,
    bases: cursor.bases,
  };
  QueueSql.enqueue(access.context.sql, step, {
    priority: Queue.PRIORITY_BACKGROUND,
  });
}

export { putRule, removeRule, changedStep, PULLS_PAGE, BASES_PAGE };
