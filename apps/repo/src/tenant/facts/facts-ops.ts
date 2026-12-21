// The facts aspect's ops: the Tenant's public repositories' search
// facts, written to the fact store it records, from its own queue. Ingest marks a repository when
// a repo event changes what search shows (its name, visibility, description, branch, push, or its
// listing), and marks all an owner's repositories to rewrite when its account arrives, is renamed or
// goes. facts/write forgets what's gone or rewritten (FactsD1.forgetFacts, 1), then sends a page of
// marks as one coalesced batch (FactsD1.indexFacts, 1). Each row carries a version, the time it
// changed (stampOf), and its owner's epoch, so the store keeps the newest whatever order writes land
// in, across a transfer too.
//
// A Tenant records its store at its first write and keeps it: today the one store, `facts`
// (NEW_STORE). The first write also starts the backfill, which marks every repository this Tenant
// lists a page at a time, so the ones from before the writer get rows. Its marks rewrite (forget,
// then index), so running it again rebuilds the Tenant's rows whatever versions the store holds.
//
// Its public wikis' pages go the same way (githost/githost#385), once a write has no more facts to send:
// each page as it changes, and a wiki's every page when it becomes public, is turned on, or is
// rebuilt. One that stops being public has its pages deleted there, a step at a time. Until then
// the store's rows show nothing: a search asks this Tenant before it shows one.
import type { SqlStorage } from "@cloudflare/workers-types";
import { reads, type Writer } from "@githost/directory/d1";
import * as FactsD1 from "@githost/directory/facts";
import { factStoresOf } from "../../fact-stores.ts";
import { FACTS_MIGRATIONS } from "@githost/directory/schema";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as WikiPages from "@githost/directory/wiki-pages";
import { countItems } from "@githost/lib/row-meter-part";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as IngestSql from "../ingest/ingest-sql.ts";
import type * as Tenant from "../tenant.ts";
import * as WikiTextSql from "../wiki-text/wiki-text-sql.ts";
import * as FactsSql from "./facts-sql.ts";

/** Repositories one facts/write sends (indexFacts takes them in one statement each way). */
const FACTS_PAGE = 100;
/** Repositories one backfill step marks. */
const BACKFILL_PAGE = 200;
/** The store a Tenant records at its first write: the one taking new Tenants. */
const NEW_STORE = 0;
/** Search facts yield to every other piece of the Tenant's queued work: they're the least urgent. */
const FACTS_PRIORITY = Queue.PRIORITY_IDLE;
/** How long a mark waits for others before its write: a burst of changes goes in one batch. */
const COALESCE_MS = 2_000;
/** The repo events that change what search shows of a repository. */
const SEARCHED: ReadonlySet<string> = new Set([
  "repo/created",
  "repo/renamed",
  "repo/visibility",
  "repo/facts",
  "repo/deleted",
  "repo/removed",
]);

/** The account events that change what search shows of the account's repositories. */
const OWNER_EVENTS: ReadonlySet<string> = new Set([
  "account/created",
  "account/renamed",
  "account/deleted",
  "account/deletion",
]);

/**
 * The version of what changes now, in ms: past every version sent, so a change made while a write is
 * under way is newer than what it sends. Marks between two writes may share one, since a write sends
 * each repository as it stands. A time, so it rises whatever becomes of the stream that brought the
 * change. It's when this Tenant applied it, not when it happened, so it orders this Tenant's own writes
 * alone: after a transfer the old owner's Tenant can still mark the repository later than the new one
 * did, and the epoch each row is sent with (write) is what puts the new owner's first.
 */
function stampOf(sql: SqlStorage, now: number): number {
  return Math.max(now, FactsSql.selectState(sql).sent + 1);
}

/** Queue facts/write for `at`, or join the one waiting; in the caller's transaction. */
function queueWrite(sql: SqlStorage, at: number): void {
  QueueSql.ensure(
    sql,
    { type: "facts/write" },
    { priority: FACTS_PRIORITY, scheduled: at },
  );
}

/**
 * At a wake: a Tenant that has written, with a backfill pending (a migration
 * restarts one, as tenant-facts 0002 does), gets its write now, so its rows fill without waiting
 * for its next change. A fetch or an alarm arms the alarm after.
 */
function resume(context: Tenant.Kept, now: number): void {
  const state = FactsSql.selectState(context.sql);
  if (state.store !== null && state.backfillAfter !== null)
    queueWrite(context.sql, now);
}

/**
 * Ingest applied `type` from repository `repoId`'s stream: mark it when search shows the change. In ingest's transaction.
 */
function changed(
  context: Tenant.Context,
  type: string,
  repoId: number,
  now: number,
): void {
  if (!SEARCHED.has(type)) return;
  if (wikiFollows(context, repoId)) queueWrite(context.sql, now + COALESCE_MS);
  // The store holds only a mark for a private repository (write), which its facts don't change; going
  // public is an event of its own, and that write sends them as they stand then.
  if (
    type === "repo/facts" &&
    DirectorySql.selectRepo(context.sql, repoId)?.visibility !== "public"
  )
    return;
  FactsSql.markChanged(context.sql, repoId, stampOf(context.sql, now));
  queueWrite(context.sql, now + COALESCE_MS);
}

/** Whether the store is to be given its wiki's pages now, or rid of them: it began or stopped being public. */
function wikiFollows(context: Tenant.Context, repoId: number): boolean {
  const { sql } = context;
  const open = FactsSql.wikiIsPublic(sql, repoId);
  const stored = FactsSql.selectWiki(sql, repoId);
  if (open === (stored !== undefined && stored.dropping === 0)) return false;
  if (!open && stored === undefined) return false;
  FactsSql.walkWiki(sql, repoId, !open);
  return true;
}

/** Ingest wrote or removed a page of `repoId`'s wiki: the store follows, where it has that wiki. */
function wikiPageChanged(
  context: Tenant.Context,
  repoId: number,
  path: string,
  now: number,
): void {
  if (FactsSql.selectWiki(context.sql, repoId)?.dropping !== 0) return;
  FactsSql.markWikiPage(context.sql, repoId, path);
  queueWrite(context.sql, now + COALESCE_MS);
}

/**
 * Ingest applied an owner's account/created, renamed or deleted: its repositories here are
 * written afresh, since no change of a repository's own records an owner's login (a row sent before its
 * owner arrived was forgotten; a renamed owner's rows hold the old login). In ingest's transaction.
 */
function ownerChanged(
  context: Tenant.Context,
  type: string,
  accountId: number,
  now: number,
): void {
  if (!OWNER_EVENTS.has(type)) return;
  if (FactsSql.markOwned(context.sql, accountId, stampOf(context.sql, now)) > 0)
    queueWrite(context.sql, now + COALESCE_MS);
}

/** The fact store `store`'s writer: only the one store exists today. */
function writerOf(env: Tenant.Context["env"], store: number): Writer {
  return {
    reads: reads(factStoresOf(env).store(store)),
    expected: FACTS_MIGRATIONS,
  };
}

/** One step of the wikis' pages: those that changed in one repository, or the next of a walk. */
async function writeWiki(context: Tenant.Context, w: Writer): Promise<void> {
  const { sql } = context;
  const tenant = context.entity.tenantId;
  const marks = FactsSql.pageWikiMarks(sql, WikiPages.WIKI_PAGES_SENT);
  const [first] = marks;
  if (first !== undefined) {
    const pages = WikiTextSql.selectPages(
      sql,
      first.repoId,
      marks.map((m) => m.path),
    );
    countItems(marks.length);
    const here = new Set(pages.map((p) => p.path));
    await WikiPages.syncWikiPages(w, tenant, first.repoId, {
      pages,
      gone: marks.flatMap((m) => (here.has(m.path) ? [] : [m.path])),
    });
    FactsSql.clearWikiMarks(sql, marks);
    return;
  }
  const walk = FactsSql.nextWikiWalk(sql);
  if (walk === undefined) return;
  const { repoId } = walk;
  if (walk.dropping === 1) {
    if (!(await WikiPages.dropWikiPages(w, tenant, repoId)))
      FactsSql.forgetWiki(sql, repoId);
    return;
  }
  const after = walk.after ?? "";
  const pages = WikiTextSql.selectPagesAfter(
    sql,
    repoId,
    after,
    WikiPages.WIKI_PAGES_SENT,
  );
  countItems(pages.length);
  const to =
    pages.length < WikiPages.WIKI_PAGES_SENT
      ? null
      : (pages.at(-1)?.path ?? null);
  await WikiPages.syncWikiPages(w, tenant, repoId, {
    pages,
    gone: [],
    range: { after, to },
  });
  FactsSql.wikiWalked(sql, walk, to);
}

/**
 * One facts/write: the store recorded (and the backfill started) at the first; a backfill page
 * marked if one runs; then a page of marks sent (≤ 2 subrequests: the forgotten, then the indexed)
 * and cleared unless they changed again meanwhile. A row to rewrite is forgotten and then indexed
 * afresh, a private repository's too: the store may hold it as public. A private repository's name
 * and owner are never sent: its row stays only as the mark that stops an older publicize. Throws on a failed
 * write, and the drain tries again; what's left queues the next. With no facts to send, a step of
 * the wikis' pages instead (≤ 1 subrequest), which the store keeps only beside their repository's.
 */
async function write(context: Tenant.Context): Promise<void> {
  const { sql } = context;
  const tenant = context.entity.tenantId;
  const page = context.storage.transactionSync(() => {
    FactsSql.recordStore(sql, NEW_STORE);
    const { backfillAfter } = FactsSql.selectState(sql);
    if (backfillAfter !== null) {
      const ids = FactsSql.repoIdsAfter(sql, backfillAfter, BACKFILL_PAGE);
      countItems(ids.length);
      const version = stampOf(sql, Date.now());
      for (const repoId of ids) {
        FactsSql.markRewrite(sql, repoId, version);
        // A rebuild sends a public wiki's every page again, as it sends its repository's row.
        if (FactsSql.wikiIsPublic(sql, repoId))
          FactsSql.walkWiki(sql, repoId, false);
      }
      FactsSql.setBackfill(
        sql,
        ids.length < BACKFILL_PAGE ? null : (ids.at(-1) ?? null),
      );
    }
    const changes = FactsSql.pageChanged(sql, FACTS_PAGE);
    FactsSql.setSent(sql, Math.max(0, ...changes.map((c) => c.version)));
    return changes;
  });
  const { store } = FactsSql.selectState(sql);
  countItems(page.length);
  const facts: FactsD1.RepoFacts[] = [];
  const gone: number[] = [];
  for (const change of page) {
    const repo = DirectorySql.selectRepoFull(sql, change.repoId);
    const owner =
      repo === undefined
        ? undefined
        : DirectorySql.selectAccount(sql, repo.ownerId);
    // A deleted organization's repositories leave search until it's restored (githost/githost#362).
    if (
      repo === undefined ||
      owner === undefined ||
      context.entity.deletion !== undefined
    ) {
      gone.push(change.repoId);
      continue;
    }
    const isPublic = repo.visibility === "public";
    if (change.rewrite === 1) gone.push(change.repoId);
    facts.push({
      id: repo.repoId,
      tenant,
      owner: isPublic ? owner.login : "",
      name: isPublic ? repo.name : "",
      createdAt: repo.createdAt,
      epoch: IngestSql.selectStream(sql, { kind: "repo", id: repo.repoId })
        .epoch,
      stateV: change.version,
      visSeq: change.version,
      public: isPublic,
      description: isPublic ? (repo.description ?? undefined) : undefined,
      topics: isPublic ? DirectorySql.topicsOf(repo.topics) : undefined,
      defaultBranch: isPublic ? (repo.defaultBranch ?? undefined) : undefined,
      pushedAt: isPublic && repo.pushedAt > 0 ? repo.pushedAt : undefined,
      // What a search result shows beyond the text, as the Tenant's own entry has it (directory-ops).
      entry: isPublic
        ? {
            ownerId: repo.ownerId,
            parentId: repo.parentId,
            updatedAt: repo.updatedAt,
            lastPush:
              repo.lastPushRef === null
                ? null
                : { accountId: repo.lastPushId, ref: repo.lastPushRef },
            refs: repo.refs,
            openPulls: repo.openPulls,
          }
        : undefined,
    });
  }
  if (page.length > 0 && store !== null) {
    const w = writerOf(context.env, store);
    await FactsD1.forgetFacts(w, tenant, gone);
    await FactsD1.indexFacts(w, facts);
  }
  // In a write of its own, so one message makes no more calls than its facts do, and a turn of this
  // object still reaches what's queued behind it.
  if (page.length === 0 && store !== null)
    await writeWiki(context, writerOf(context.env, store));
  context.storage.transactionSync(() => {
    FactsSql.clearChanged(sql, page);
    // More to send goes on at once; what changed meanwhile waits its window.
    const at = Date.now();
    if (
      FactsSql.selectState(sql).backfillAfter !== null ||
      page.length === FACTS_PAGE ||
      FactsSql.wikisLeft(sql)
    )
      queueWrite(sql, at);
    else if (FactsSql.pageChanged(sql, 1).length > 0)
      queueWrite(sql, at + COALESCE_MS);
  });
}

export {
  BACKFILL_PAGE,
  FACTS_PAGE,
  changed,
  ownerChanged,
  resume,
  wikiPageChanged,
  write,
};
