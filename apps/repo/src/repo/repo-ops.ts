// The repo aspect's operations: construction, the repository's view and edits, the request part of
// the delete saga, and transfer. Each write runs in one transactionSync that re-reads the row it
// changes (re-validate after await), appends its event and, for a saga, inserts its job row and
// enqueues its message in the same transaction.
//
// Interleaving
// - await can() (view, edit, remove, transfer): one Tenant call; requests and the alarm may run
//   meanwhile. After: the transaction re-reads the row and refuses a deleting repository.
// - await tenant.reserve (transfer): the same; the transaction re-checks owner and generation.
import { failureLine } from "@githost/lib/failure-line";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as AuditActor from "../audit/audit-actor.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import type * as Forks from "../forks/forks.ts";
import * as CiDefaultOps from "../ci/ci-default-ops.ts";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import * as CiEnvironmentVariablesSql from "../ci/ci-environment-variables-sql.ts";
import * as CiReviewsSql from "../ci/ci-reviews-sql.ts";
import * as CiSecretsSql from "../ci/ci-secrets-sql.ts";
import * as CiSql from "../ci/ci-sql.ts";
import * as DefaultChecksOps from "../default-checks/default-checks-ops.ts";
import { mayEnter } from "../code/code-door.ts";
import * as CodeFront from "../code/code-front.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import { signedOut } from "../git/git.ts";
import * as ForksSql from "../forks/forks-sql.ts";
import * as TemplatesOps from "../templates/templates-ops.ts";
import type * as Templates from "../templates/templates.ts";
import * as RecordEvent from "../events/record.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as SwapHold from "../packs/swap-hold.ts";
import * as ReclaimOps from "../packs/reclaim-ops.ts";
import * as IssuesDepsAway from "../issues/issues-deps-away.ts";
import * as IssuesListSql from "../issues/issues-list-sql.ts";
import * as GithubImportOps from "../github-import/github-import-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PushHooksWrite from "../pushhooks/pushhooks-write.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import * as ProjectItemsSql from "../project-items/project-items-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Usage from "../tenant/usage/usage.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as WebhooksSql from "../webhooks/webhooks-sql.ts";
import * as WatchesOps from "../watches/watches-ops.ts";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { visitorsBusy } from "@githost/engine/visitors";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as Acting from "./acting.ts";
import type { Action } from "./actions.ts";
import * as Can from "./can.ts";
import { callerOf, can } from "./can.ts";
import { personOwner } from "./person-owner.ts";
import type * as Repo from "./repo.ts";
import * as SubscriptionsSql from "../subscriptions/subscriptions-sql.ts";
import * as OrgRemoved from "../tenant/org-removed.ts";
import * as RepoSql from "./repo-sql.ts";
import { overLimit } from "./over-limit.ts";

/** A repository's name: no leading dot (so not `.` or `..`) and no `.git` suffix, which git URLs strip. */
const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const invalid = (field: string, message: string): never => {
  throw new HttpError({
    status: 422,
    type: "validation",
    message: field + ": " + message,
  });
};

/** A repository's pull requests keep some way to land, under each rule that's on too (protection-ops.ts cantLand). */
function methodsLeft(sql: Repo.Context["sql"], s: Repo.Settings): void {
  if (s.allowSquashMerge || s.allowRebaseMerge) return;
  if (!s.allowMergeCommit)
    invalid("settings", "at least one merge method must be allowed");
  const linear = ProtectionSql.applied(sql).find((v) => v.rule.linearHistory);
  if (linear !== undefined)
    invalid(
      "settings",
      `the rule for ${linear.pattern.replace(/^refs\/heads\//, "")} refuses merge commits, so squash or rebase merging stays allowed`,
    );
}

/** The row as this transaction sees it, live; not-found otherwise. */
function liveRow(context: Repo.Context): Repo.Val {
  const row = RepoSql.select(context.sql);
  if (row === undefined || row.state !== "live") return notFound();
  context.entity = row;
  return row;
}

/** What construction runs with: the object's storage, before there's an entity to load. */
interface ConstructContext {
  readonly storage: Repo.Context["storage"];
  readonly sql: Repo.Context["sql"];
  readonly env: Pick<Repo.Context["env"], "PUBLIC_ORIGIN">;
}

/** A fork's part of construction: what its parent lent, and who forked it. */
interface ForkPart {
  readonly init: Forks.Init;
  readonly act: Acts.Def;
}

/** The template's part of construction, and who makes the repository. */
interface TemplatePart {
  readonly init: Templates.Init;
  readonly act: Acts.Def;
}

/**
 * Whether `name` may name a repository: what construction and an edit check, and create before its
 * claim. `.wiki` is a wiki's (wiki/wiki.ts), as on GitHub: a repository is never named so itself.
 */
const validName = (name: string): boolean =>
  NAME.test(name) &&
  !name.toLowerCase().endsWith(".git") &&
  !name.toLowerCase().endsWith(".wiki");

/**
 * POST /: construct. The caller (RepoService's create) has reserved the slot and claimed the name;
 * the slot's settle (`reservationId`) is queued in the same transaction, so it's counted once the
 * repository exists, however late the Tenant answers. `restorer`, a site administrator making it under its owner
 * under someone else's name, is recorded, so its owner can see who did. `cause` is who made it, and how,
 * for the audit log, which begins with whose it was and who could see it.
 */
function constructRepo(
  context: ConstructContext,
  def: RepoSql.Insert,
  reservationId: string | null,
  now: number,
  fork: ForkPart | null = null,
  makers: readonly number[] = [],
  cause: Audit.Cause | null = null,
  restorer: number | null = null,
  template: TemplatePart | null = null,
): Repo.Val {
  if (
    def.wikiOf === undefined || def.wikiOf === null
      ? !validName(def.name)
      : !def.name.endsWith(".wiki") || !validName(def.name.slice(0, -5))
  )
    return invalid("name", "Invalid repository name");
  const act: AuditSql.ActParams = {
    actor: {
      by: cause?.by ?? null,
      through: cause?.through ?? null,
      login: null,
    },
    admin: cause?.admin,
    act: cause?.act,
    reason: cause?.reason,
    now,
    homes: [def.tenantId],
  };
  return AuditSql.act(context.storage, act, () => {
    if (RepoSql.select(context.sql) !== undefined)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: "Already constructed",
      });
    const made = RepoSql.insert(
      context.sql,
      { ...def, madeBy: makers[0] ?? null },
      now,
    );
    AuditSql.entry(context.sql, {
      what: "repository",
      who: null,
      on: { kind: "repository", id: made.repoId },
      before: null,
      after: {
        state: made.state,
        visibility: made.visibility,
        ownerId: made.ownerId,
      },
    });
    AuditActor.queue(context.sql, now);
    RecordEvent.event(
      context,
      {
        type: "repo.created",
        actor:
          restorer === null ? null : { accountId: restorer, ownerId: null },
        subject: { kind: "repo", id: String(def.repoId) },
        payload: {
          name: def.name,
          visibility: def.visibility,
          parentId: def.parentId ?? null,
          ...(restorer === null ? {} : { restore: true }),
        },
      },
      now,
      { act: Acts.NOBODY },
    );
    // Its makers' role, in the same batch as its listing: no moment when it's there and they aren't.
    ReplicationOps.recordMakers(context, made, makers, now);
    // It saves none, so its home needn't wonder.
    ReplicationOps.recordSavedNames(
      context,
      made.repoId,
      { names: [], missing: [] },
      now,
    );
    // A fork's network, borrowed packs and first refs, in the same transaction (forks-ops.ts).
    if (fork !== null) {
      ForksOps.initFork(context.sql, made.parentId, fork.init, fork.act, now);
      CiDefaultOps.forked(context.sql, now);
    }
    if (template !== null)
      TemplatesOps.init(context.sql, template.init, template.act, now);
    if (reservationId !== null)
      PacksActor.enqueueSettleOf(context.sql, reservationId, 1);
    return made;
  });
}

/**
 * GET /: the repository and the caller's permission. At most 2 subrequests: can() (the payer's
 * Tenant for a role, none for the owner) and, for an administrator, the payer's usage for the
 * header's plan warnings. The rest are this object's own rows, each bounded. `forChanges`: a page that reads code
 * next, refused where nobody's signed in and there's no place for it (code/code-door.ts).
 */
async function viewRepo(
  access: Repo.ContextAccess,
  forChanges: boolean,
): Promise<Repo.View> {
  const answer = await can(access, "metadata:read");
  if (
    forChanges &&
    signedOut(access) &&
    !mayEnter(
      access.context.storage,
      `r${String(access.context.entity.repoId)}`,
      Date.now(),
    )
  )
    throw visitorsBusy();
  const { sql, entity } = access.context;
  const [usage, everyFork] =
    answer.role === "admin"
      ? await Promise.all([
          usageOf(access, entity.tenantId),
          ForksOps.seesEveryFork(access).catch((error: unknown) => {
            console.warn(
              failureLine("repo view: whether its owner reads it", error),
            );
            return false;
          }),
        ])
      : [null, false];
  const viewer = Can.subjectOf(access).accountId;
  const starting = TemplatesOps.startingOf(sql, answer.role);
  const copied = GithubImportOps.standing(
    access.context,
    answer.role === "admin",
  );
  const rules = ProtectionSql.applied(sql);
  return {
    repo: entity,
    permission: answer.role,
    empty: !RefsSql.hasRefs(sql),
    // Bounded: at most Protection.MAX_RULES rows.
    protectedRefs: rules.map((r) => r.pattern),
    protects: rules.map((r) => ({
      pattern: r.pattern,
      exclude: r.rule.exclude,
    })),
    openPulls: IssuesSql.countOpenPulls(sql),
    openIssues: IssuesListSql.selectStateCounts(sql, "issues").open,
    // The forks this reader's list shows: the public ones, and their own private ones (≤ 100, by index), or
    // for a private repository's owner every private one (≤ 100).
    forksCount:
      ForksSql.selectForkCount(sql) +
      (everyFork
        ? ForksSql.selectPrivateForkCount(sql)
        : viewer === null
          ? 0
          : ForksSql.selectOwnForkCount(sql, viewer)),
    subscribersCount: SubscriptionsSql.count(sql),
    inside: answer.inside,
    ...(viewer !== null && SubscriptionsSql.selectAt(sql, viewer) !== undefined
      ? { subscribed: true }
      : {}),
    ...(answer.visitor === true ? { visitor: true } : {}),
    ...(answer.blocked === true ? { blocked: true } : {}),
    usage,
    ...sourceOf(sql, entity.parentId),
    ...(starting === undefined ? {} : { starting }),
    ...(copied === null ? {} : { copied }),
  };
}

/** A fork's `sourceId`: its network's, or its parent where it has none recorded. */
function sourceOf(
  sql: SqlStorage,
  parentId: number | null,
): { readonly sourceId?: number } {
  if (parentId === null) return {};
  return { sourceId: ForksSql.selectNetwork(sql) ?? parentId };
}

/** The payer's usage, or null when its Tenant fails: a header line isn't worth failing the page. */
async function usageOf(
  access: Repo.ContextAccess,
  tenantId: Repo.AccountId,
): Promise<Usage.UsageAnswer | null> {
  try {
    return await access.context.ports.tenant.usage(tenantId);
  } catch (error) {
    console.warn(failureLine("repo view: the payer's usage", error));
    return null;
  }
}

/** How widely each visibility lets a repository be read: a lower one hides it from some. */
const REACH: Readonly<Record<Repo.Visibility, number>> = {
  private: 0,
  internal: 1,
  public: 2,
};

/** The built-in org that owns the acceptance battery's repositories (directory id 1). */
const ACCEPTANCE_ORG_ID = 1;

/**
 * Whether the caller is the agent that made this repository, and its owner's Tenant says it's still its own to delete
 * (githost#883; 1 call, for the owner's agents alone). Writing there, it may then do what `itsOwn` lets it (can.ts).
 */
async function stillItsOwn(access: Repo.ContextAccess): Promise<boolean> {
  const { entity, ports } = access.context;
  const caller = callerOf(access);
  // Only its owner's agents are ever recorded as having made it.
  if (caller?.kind !== "agent" || caller.owner !== entity.ownerId) return false;
  const made = await ports.tenant.madeBy(entity.tenantId, entity.repoId);
  return made !== null && made.mayDelete && made.agentId === caller.id;
}

/**
 * Whether an edit changes only what the repository says of itself. Everything else, a new field included, is an
 * administrator's: its name, who can see it, its default branch and its settings.
 */
function onlyDescribes(edit: Repo.Edit): boolean {
  const { description, homepage, topics, settings, ...rest } = edit;
  return (
    [description, homepage, topics].some((v) => v !== undefined) &&
    Object.keys(settings ?? {}).length === 0 &&
    Object.values(rest).every((v) => v === undefined)
  );
}

/** What somebody with Maintain changes: what the repository says of itself, and how work comes together in it (githost#1143). */
const MAINTAINED = new Set<string>([
  "description",
  "homepage",
  "topics",
  "allow_merge_commit",
  "allow_squash_merge",
  "allow_rebase_merge",
  "allow_auto_merge",
  "allow_update_branch",
  "delete_branch_on_merge",
]);

/** What an edit sends, by GitHub's names, as whoever sent it over the API knows them. */
function sentIn({ settings, ...own }: Repo.Edit): readonly string[] {
  const says: Readonly<Record<string, string>> = {
    publicStatuses: "public_agent_statuses",
    secretScanningPushProtection: "secret_scanning_push_protection",
  };
  return [...Object.entries(own), ...Object.entries(settings ?? {})]
    .filter(([, v]) => v !== undefined)
    .map(([k]) => says[k] ?? k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()));
}

/**
 * What an edit takes. All it sends is in MAINTAINED: Maintain. Anything else in it, a field added later included, or an
 * archived repository, which nobody else changes: Admin, for the whole edit, naming what needed it.
 */
function toEdit(
  edit: Repo.Edit,
  archived: boolean,
): { readonly action: Action; readonly does: string | undefined } {
  const sent = sentIn(edit);
  if (sent.length === 0) return { action: "members:admin", does: undefined };
  const admins = sent.filter((f) => !MAINTAINED.has(f));
  if (admins.length === 0 && !archived)
    return {
      action: "settings:write",
      does: `changing this repository's ${sent.join(", ")}`,
    };
  return {
    action: "members:admin",
    does:
      admins.length > 0
        ? `changing this repository's ${admins.join(", ")}`
        : `changing an archived repository's ${sent.join(", ")}`,
  };
}

/**
 * PATCH /: an edit, by whoever may make it (toEdit); or what it says of itself, by the agent that made it (stillItsOwn). A rename claims the new name in D1's directory first (repo is its one writer),
 * so a name the owner already uses is refused before anything here changes; if the row's own write
 * then fails, the directory holds the new name and a repeated rename settles it. A new
 * default branch's mods are registered as a push of them would be. At most 4 subrequests: can(), the
 * maker (for a description, which needs none of the rest) or the directory, and for a new default branch the engine and the hooks leaf. An edit that hides it
 * from some who could read it (a narrower visibility, its wiki off, or its statuses for its people
 * again) tells the owner's Tenant
 * before it answers, one call more (replication-ops.ts tellTenantNow): every listing and search asks
 * the Tenant who may see a repository.
 */
async function editRepo(
  access: Repo.ContextAccess,
  edit: Repo.Edit,
  now: number,
): Promise<Repo.Val> {
  const itsOwn = onlyDescribes(edit) && (await stillItsOwn(access));
  const { action, does } = toEdit(
    edit,
    access.context.entity.settings.archived,
  );
  const { subject, act } = await can(access, action, { itsOwn, does });
  notAWiki(access.context);
  if (edit.name !== undefined && !validName(edit.name))
    return invalid("name", "Invalid repository name");
  if (edit.defaultBranch !== undefined && edit.defaultBranch.length === 0)
    return invalid("default_branch", "Empty default branch");
  const { context } = access;
  // The default branch is a branch that exists, by its short name (main's v3 PATCH), whoever edits:
  // the web front checks it too, but api's and mcp's callers reach here directly.
  if (
    edit.defaultBranch !== undefined &&
    edit.defaultBranch !== context.entity.defaultBranch &&
    (edit.defaultBranch.startsWith("refs/") ||
      RefsSql.select(context.sql, "refs/heads/" + edit.defaultBranch) ===
        undefined)
  )
    return invalid(
      "default_branch",
      `${edit.defaultBranch} is not a branch of this repository`,
    );
  // A fork reads its parent's packs, so it shows them to whoever can read it: it keeps the
  // visibility it was made with, its parent's, as on GitHub.
  if (
    edit.visibility !== undefined &&
    edit.visibility !== context.entity.visibility &&
    context.entity.parentId !== null
  )
    return invalid("visibility", "a fork's visibility can't be changed");
  // It would do nothing until the repository was made public, and then publish what was said meanwhile.
  if (
    edit.settings?.publicStatuses === true &&
    (edit.visibility ?? context.entity.visibility) === "private"
  )
    return invalid(
      "public_agent_statuses",
      "a private repository's statuses are for those with a role in it: make it public first",
    );
  // The acceptance battery's repositories stay private, as on main: the battery writes there.
  if (
    edit.visibility !== undefined &&
    edit.visibility !== "private" &&
    context.entity.ownerId === ACCEPTANCE_ORG_ID
  )
    return invalid("visibility", "acceptance repositories are always private");
  const hooks =
    edit.defaultBranch !== undefined &&
    edit.defaultBranch !== context.entity.defaultBranch
      ? await PushHooksWrite.judgeSwitch(access, edit.defaultBranch, now)
      : null;
  if (hooks !== null && "refused" in hooks)
    return invalid("default_branch", hooks.refused);
  if (edit.name !== undefined && edit.name !== context.entity.name) {
    const renamed = await context.ports.directory.rename(
      context.entity.repoId,
      edit.name,
    );
    if (renamed === "taken")
      return invalid(
        "name",
        "the owner already has a repository named " + edit.name,
      );
  }
  const before = context.entity;
  const edited = AuditActs.byCaller(access, { now }, () => {
    const current = liveRow(context);
    if (hooks !== null) PushHooksWrite.commitSwitch(access, hooks, act, now);
    const after = RepoSql.update(context.sql, current, edit, now);
    if (
      current.settings.allowMergeCommit !== after.settings.allowMergeCommit ||
      current.settings.allowSquashMerge !== after.settings.allowSquashMerge ||
      current.settings.allowRebaseMerge !== after.settings.allowRebaseMerge
    )
      methodsLeft(context.sql, after.settings);
    // Another default branch: another front page.
    if (hooks !== null) CodeFront.noteTip(context.sql, now);
    RecordEvent.event(
      context,
      {
        type: "repo.edited",
        actor:
          subject.accountId === null
            ? null
            : { accountId: subject.accountId, ownerId: subject.ownerId },
        subject: { kind: "repo", id: String(after.repoId) },
        payload: {
          name: after.name,
          visibility: after.visibility,
          defaultBranch: after.defaultBranch,
          defaultBranchFrom:
            current.defaultBranch !== after.defaultBranch
              ? current.defaultBranch
              : null,
          renamedFrom: current.name !== after.name ? current.name : null,
          visibilityFrom:
            current.visibility !== after.visibility ? current.visibility : null,
        },
      },
      now,
      { act: ActsSql.put(context.sql, act) },
    );
    if (current.visibility !== after.visibility)
      SwapHold.giveWay(context.sql, now);
    const isPublic = after.visibility === "public";
    if ((current.visibility === "public") !== isPublic)
      ReclaimOps.noteVisibility(context.sql, isPublic, now);
    // Public no longer: the beacon's kept "public" purged once this commits (repo-actor.ts), its
    // wiki's too. A public one's wiki turned off: the wiki's alone.
    if (current.visibility === "public") {
      if (after.visibility !== "public") {
        enqueueBeaconPurge(context, now);
        // Its issues' dependencies with other owners' issues go (access-set, issues-deps-away.ts).
        IssuesDepsAway.turnedPrivate(context, now);
      } else if (current.settings.hasWiki && !after.settings.hasWiki)
        enqueueWikiBeaconPurge(context, now);
    }
    context.entity = after;
    if (current.defaultBranch !== after.defaultBranch)
      DefaultChecksOps.tipMoved(context, now);
    return after;
  });
  // Hidden from some who could read it: its visibility narrowed, its wiki off, or its statuses no longer
  // shown to everyone (other repositories' pages ask the Tenant that: said-names-ops.ts).
  if (
    REACH[edited.visibility] < REACH[before.visibility] ||
    (before.settings.hasWiki && !edited.settings.hasWiki) ||
    (before.settings.publicStatuses && !edited.settings.publicStatuses)
  )
    await ReplicationOps.tellTenantNow(context);
  return edited;
}

/**
 * DELETE /: part 1 of the delete saga.
 * In one transaction: the tombstone (`deleted`, restorable for RESTORE_WINDOW_DAYS), the job row,
 * the `deleted` event, `repo/delete` for the window's parts now, and `repo/purge` at the window's end.
 * The owner's Tenant is told first, as for an edit that hides it (editRepo). Then the request
 * answers 204, and the rest drains from the queue. An administrator's; and the agent's that made it, writing
 * there, while its owner's Tenant says it may (githost#883).
 */
async function removeRepo(
  access: Repo.ContextAccess,
  now: number,
  /** Refuse any it didn't make itself, whatever its role: what an agent's own tool asks (MCP's delete_repository). */
  onlyItsOwn = false,
): Promise<void> {
  const { context } = access;
  const itsOwn = await stillItsOwn(access);
  if (onlyItsOwn && !itsOwn) {
    // Said only to one who may read it: to anyone else it isn't there.
    await can(access, "contents:read");
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "An agent deletes only a repository it made itself, while no person has given anybody a role there and it was never deleted before: ask whoever owns it",
    });
  }
  const { subject, act } = await can(access, "members:admin", { itsOwn });
  notAWiki(context);
  // The acceptance battery's repositories stay, as on main: the battery writes there.
  if (context.entity.ownerId === ACCEPTANCE_ORG_ID)
    return invalid("repository", "acceptance repositories can't be deleted");
  AuditActs.byCaller(access, { now }, () => {
    const current = liveRow(context);
    if (current.visibility === "public") enqueueBeaconPurge(context, now);
    remove(
      context,
      actorOf(subject),
      ActsSql.put(context.sql, act),
      now + RESTORE_WINDOW_MS,
      now,
    );
  });
  // As an edit that hides it (editRepo): nobody finds it once the delete answers.
  await ReplicationOps.tellTenantNow(context);
}

/** In the caller's act: the repository deleted by `by`, restorable until `until`, and whoever it concerns told. */
function remove(
  context: Repo.Context,
  by: Repo.Actor | null,
  act: Acts.Id,
  until: number,
  now: number,
  /** False: they hear in the same act that it's gone for good, and nothing of a window. */
  forksHear = true,
): void {
  const { repoId, name } = context.entity;
  const lastSeq = RecordEvent.event(
    context,
    {
      type: "repo.deleted",
      actor: by,
      subject: { kind: "repo", id: String(repoId) },
      payload: { name },
    },
    now,
    { act },
  );
  SwapHold.giveWay(context.sql, now);
  // Its pulls into other repositories show their head as deleted (forks/head-gone).
  ForksOps.tellBases(context, by, lastSeq, false);
  // And its private forks go with it.
  if (forksHear)
    ForksOps.tellForks(context, { stands: "deleted", seq: lastSeq, until });
  enterWindow(
    context,
    { byId: by?.accountId ?? null, lastSeq, restorableUntil: until },
    now,
  );
}

/**
 * In the caller's act: this fork is deleted with its parent, and its window ends when its parent's does.
 * By nobody, so whoever deleted the parent gains no say here.
 */
const goWithParent = (
  context: Repo.Context,
  until: number,
  now: number,
): void => {
  remove(context, null, Acts.NOBODY, until, now);
};

/** In the caller's transaction: a deleted repository's window ends at `until` instead. The directory hears it too. */
function moveWindow(context: Repo.Context, until: number): void {
  const { sql } = context;
  RepoSql.moveDeletion(sql, until - RESTORE_WINDOW_MS, until);
  QueueSql.enqueue(
    sql,
    { type: "repo/delete" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
  QueueSql.enqueue(
    sql,
    { type: "repo/purge" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: until },
  );
}

/**
 * In the caller's act: the repository is deleted, and can be undeleted until `restorableUntil`, when its
 * purge begins. The rest of the deletion drains from the queue (repo-actor.ts repo/delete). It counts as
 * deleted a whole window before that, which is how everyone reads the time it has left.
 * `now` is the row's last change, its `updated_at`.
 */
function enterWindow(
  context: Repo.Context,
  d: {
    readonly byId: number | null;
    readonly lastSeq: number;
    readonly restorableUntil: number;
  },
  now: number,
): void {
  const { sql } = context;
  RepoSql.setState(sql, "deleted", now);
  RepoSql.insertDeletion(
    sql,
    { ...d, repoId: context.entity.repoId },
    d.restorableUntil - RESTORE_WINDOW_MS,
  );
  QueueSql.enqueue(
    sql,
    { type: "repo/delete" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
  QueueSql.enqueue(
    sql,
    { type: "repo/purge" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: d.restorableUntil },
  );
  const after = RepoSql.select(sql);
  if (after !== undefined) context.entity = after;
}

const actorOf = (subject: Can.Subject): Repo.Actor | null =>
  subject.accountId === null
    ? null
    : { accountId: subject.accountId, ownerId: subject.ownerId };

const conflict = (message: string): never => {
  throw new HttpError({ status: 409, type: "conflict", message });
};

/** Whether a deleted repository's window's parts are done, so it can be restored. */
function settled(context: Repo.Context): boolean {
  const job = RepoSql.selectDeletion(context.sql);
  return job !== undefined && job.marked && job.drained && job.uncounted;
}

/**
 * A private fork doesn't come back alone while the repository it was forked from is deleted, whoever deleted
 * the fork (githost#628). One its parent's purge has reached is as gone as its parent.
 */
function requireParent(context: Repo.Context): void {
  const heard = ForksSql.selectParentTold(context.sql);
  if (heard === undefined || heard.fate === "stays") return;
  if (heard.stands === "purged")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message:
        "the repository is going for good with the one it was forked from: it can't be restored",
    });
  if (heard.stands === "deleted")
    throw new HttpError({
      status: 409,
      type: "parent-deleted",
      message:
        "the private repository it was forked from is deleted, so it can't be restored until that one is",
    });
}

/** When a deleted repository is restorable: its window's parts done, its purge not begun. */
function restorable(context: Repo.Context): RepoSql.Deletion {
  if (context.entity.state === "live")
    return conflict("the repository isn't deleted");
  const job = RepoSql.selectDeletion(context.sql);
  if (
    context.entity.state === "deleting" ||
    job === undefined ||
    job.purgedAt !== null
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "the repository was purged: it can't be restored",
    });
  // Its window is over, though its purge, queued for then, hasn't run yet: as gone as once it has.
  if (job.restorableUntil <= Date.now())
    throw new HttpError({
      status: 404,
      type: "not-found",
      message:
        "the repository's time to be restored is over: it's being purged",
    });
  requireParent(context);
  if (!settled(context))
    return conflict(
      "the repository is still being deleted: try again in a minute",
    );
  return job;
}

/**
 * POST /restore: a deleted repository back, within its window, by its owner or an owner of its
 * organization (for an agent's repository, the agent's owner), or by whoever deleted it, while they
 * could still delete it (can.ts factsOf). The payer
 * reserves its slot first (a refusal is 403 over-limit, and nothing changes); then one transaction
 * makes it live with a `restored` event (the Tenant lists it again as itself), ends the deletion, and
 * queues `repo/restore`: the directory row back to ready, and the reservation settled. Before it
 * answers, the Tenant hears the event and the directory row is ready again (2 calls), so it reads at once.
 */
async function restoreRepo(
  access: Repo.ContextAccess,
  now: number,
): Promise<Repo.Val> {
  const { subject, act } = await can(access, "members:admin", {
    deleted: true,
  });
  const { context } = access;
  restorable(context);
  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: 0,
    use: "push",
    repo: true,
  });
  if (!held.ok) throw overLimit(held);
  const restored = AuditActs.byCaller(access, { now }, () => {
    // Re-read after the await: a purge or another restore may have run. An unused reservation
    // lapses at the Tenant.
    const current = RepoSql.select(context.sql);
    if (current === undefined) return notFoundRow();
    context.entity = current;
    restorable(context);
    return makeLive(
      context,
      actorOf(subject),
      ActsSql.put(context.sql, act),
      held.reservationId,
      now,
    );
  });
  // As a create (repo-domain.ts): a repository the restore answers 200 for reads at once
  // (githost#706). Its owner's Tenant answers who may read it, and the directory finds it by name,
  // so each hears now rather than on the alarm: one call each. A failure is left to the fan-out and
  // to repo/restore, already queued, as before.
  await ReplicationOps.tellTenantNow(context);
  await relistNow(context);
  return restored;
}

/**
 * In the caller's act: the deleted repository live again, its payer's slot held as `reservationId`, and
 * whoever its deletion concerned told. The directory row and the slot follow from the queue (repo/restore).
 */
function makeLive(
  context: Repo.Context,
  by: Repo.Actor | null,
  act: Acts.Id,
  reservationId: string,
  now: number,
): Repo.Val {
  const { sql } = context;
  RepoSql.setState(sql, "live", now);
  RepoSql.deleteDeletion(sql);
  RepoSql.insertRestore(sql, reservationId, now);
  ForksSql.ownFate(sql);
  // Nothing scans a deleted repository, so its last scan is from before the deletion.
  ReclaimOps.markReclaim(sql, now);
  const { repoId, name } = context.entity;
  const seq = RecordEvent.event(
    context,
    {
      type: "repo.restored",
      actor: by,
      subject: { kind: "repo", id: String(repoId) },
      payload: { name },
    },
    now,
    { act },
  );
  // And its pulls elsewhere have their head again, and the forks that went with it come back.
  ForksOps.tellBases(context, by, seq, true);
  ForksOps.tellForks(context, { stands: "restored", seq, until: now });
  // Its owner's lists and search hear its issues and pulls: one a restore brought back deleted has
  // never told them, and to any other it's the same again.
  ReplicationOps.retell(context);
  QueueSql.enqueue(
    sql,
    { type: "repo/restore" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
  const after = RepoSql.select(sql) ?? notFoundRow();
  context.entity = after;
  return after;
}

/** repo/restore's first part, in the request: the directory row ready again. Idempotent, as the queue's is. */
async function relistNow(context: Repo.Context): Promise<void> {
  try {
    await context.ports.directory.restore(context.entity.repoId);
    RepoSql.markRestorePart(context.sql, "relisted");
  } catch (error) {
    console.warn(
      failureLine(
        `restore r${String(context.entity.repoId)}: relisting is left to repo/restore`,
        error,
      ),
    );
  }
}

const notFoundRow = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * Begin the purge, in the caller's act (audit/audit-acts.ts): the deletion's job row marked, `deleting`, the
 * `purged` event (the last the stream sends), and `repo/delete` for the purge's parts. Whether it
 * began (false: already purging, or nothing deleted).
 */
function beginPurge(
  context: Repo.Context,
  by: Repo.Actor | null,
  now: number,
): boolean {
  const job = RepoSql.selectDeletion(context.sql);
  if (job === undefined || job.purgedAt !== null) return false;
  const current = RepoSql.select(context.sql);
  if (current?.state !== "deleted") return false;
  RepoSql.startPurge(context.sql, by?.accountId ?? null, now);
  RepoSql.setState(context.sql, "deleting", now);
  // Its watchers' Inbox copies go before the purge's drain, so Watching lists none of them.
  WatchesOps.forgetAll(context, now);
  const seq = RecordEvent.event(
    context,
    {
      type: "repo.purged",
      actor: by,
      subject: { kind: "repo", id: String(current.repoId) },
      payload: { name: current.name },
    },
    now,
    { act: Acts.NOBODY },
  );
  // The forks that went with it go for good too: the packs wait until each has heard (ForksOps.telling).
  ForksOps.tellForks(context, { stands: "purged", seq, until: now });
  QueueSql.enqueue(
    context.sql,
    { type: "repo/delete" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
  const after = RepoSql.select(context.sql);
  if (after !== undefined) context.entity = after;
  return true;
}

/**
 * Who may delete for good: the repository's owner or an owner of its organization, as themselves
 * (lib's actsAsPerson: signed in, or on a full-access token). It can't be undone, so it isn't every
 * admin's, as deleting and restoring are (an app they connected is them), and never an agent's or a
 * fine-grained token's, however wide. 403 otherwise.
 */
async function requirePersonOwner(access: Repo.ContextAccess): Promise<void> {
  const who = await personOwner(access);
  if (who === "not-a-person")
    throw new HttpError({
      status: 403,
      type: "sign-in-required",
      message:
        "Deleting a repository for good can't be undone, so its owner does it themselves: signed in, on a full-access token or in an app they connected, never an agent or a fine-grained token",
    });
  if (who === "other")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Only the repository's owner, or an owner of its organization, may delete it for good",
    });
}

/**
 * POST /purge: a deleted repository gone before its window ends, by its owner themselves
 * (requirePersonOwner, lib's actsAsPerson). Recorded as `repo.purged`, who and when on the job row. 202: the purge's
 * parts drain from the queue. A repeat while purging is 202 too. 404 for someone with no reach here,
 * before anything else is said; 409 for one that's live, a restore meanwhile included.
 */
async function purgeRepo(
  access: Repo.ContextAccess,
  now: number,
  /** The name its caller confirmed, if any: 409 when this repository has another. */
  named?: string,
): Promise<void> {
  const { context } = access;
  const { subject } = await can(access, "members:admin", { deleted: true });
  await requirePersonOwner(access);
  AuditActs.byCaller(access, { now }, () => {
    const name = RepoSql.select(context.sql)?.name;
    if (
      named !== undefined &&
      name !== undefined &&
      name.toLowerCase() !== named.toLowerCase()
    )
      conflict(`this repository is named ${name}, not ${named}`);
    if (
      !beginPurge(context, actorOf(subject), now) &&
      RepoSql.select(context.sql)?.state === "live"
    )
      conflict("the repository isn't deleted: delete it first");
  });
}

/**
 * POST /org-removed: the organization that pays for this repository is removed for good (githost/githost#862).
 * It goes too, whatever its state, its purge begun in the act that deletes it where it's live. It takes nobody's
 * word that it may: `mark` is what its own Tenant says of the organization now, and unless that's the deletion
 * asked about, with its time over, this is refused as a fault. "not-its": another account pays for it.
 *
 * Its private forks hear only that it's gone for good. One that went with the organization goes too, and one
 * that never heard it was deleted stays (forks-with-parent.ts fateOf).
 */
function goWithOrg(
  context: Repo.Context,
  removed: OrgRemoved.Told,
  mark: { readonly at: number; readonly until: number } | null,
  now: number,
): Repo.OrgRemovedAnswer {
  if (context.entity.tenantId !== removed.org) return { answer: "not-its" };
  OrgRemoved.requireOver(
    "r" + String(context.entity.repoId),
    removed,
    mark,
    now,
  );
  return AuditActs.byNobody(
    context,
    { now, from: { act: null, why: "organization-over" } },
    () => {
      const current = RepoSql.select(context.sql);
      if (current === undefined) return { answer: "not-its" };
      context.entity = current;
      if (current.state === "live") {
        if (current.visibility === "public") enqueueBeaconPurge(context, now);
        remove(context, null, Acts.NOBODY, now, now, false);
      }
      beginPurge(context, null, now);
      return { answer: "going" };
    },
  );
}

/**
 * POST /transfer. When the payer changes, the new payer reserves first (a refusal changes nothing).
 * Then the directory moves the row (its name under the new owner; "taken" or "stale" changes nothing
 * here, and a held reservation lapses at its TTL), and one transaction moves the owner. `repo/transfer`
 * then settles both payers when the payer changed, and lists the row at the owner this object holds,
 * so the directory agrees with it even when two transfers raced.
 *
 * Two callers. Auth's retire hand-back gives a retired agent's repository to its owner, within one
 * payer. A person's move (`user`) is checked here, at both ends: they administer this repository, and
 * the new owner's Tenant lets them create repositories there (its reserve's `creator`: the account
 * itself, or an organization's owner), on their own full credential. Its stored bytes are counted at
 * the new payer. It's refused while a workflow run is unfinished, before and again in the moving
 * transaction, since a running job's token writes here until its runner ends it.
 *
 * Between owners, what the last owner's people chose stays behind, in the transaction that moves it:
 * branch rules' bypass lists (its people, and its teams by its own numbering), webhooks, Actions
 * secrets and variables, and the Projects that added from here by themselves. Collaborators and
 * team access stay in the last owner's Tenant, which no longer decides anything from the move on and
 * drops them when told the repository left (repo/removed); saved keys and Codespaces secrets go when
 * the keys object hears of the new payer (keys-ops.ts settled). Its issues stay items of the Projects
 * they're in, which show them only to people who can read it. An agent the new owner gave all of its
 * repositories reaches this one from the move on, as it would one made there.
 */
async function transferRepo(
  access: Repo.ContextAccess,
  t: Repo.Transfer,
  now: number,
): Promise<Repo.Val> {
  const { context } = access;
  notAWiki(context);
  const person = t.reason === "user";
  const by = person ? (await can(access, "members:admin")).subject : undefined;
  const before = liveRow(context);
  if (person) {
    // A person, on their seal (a front's claim carries it): never an agent, an app or a job. The new
    // owner's Tenant would refuse an agent as `creator` too (ReachOps.mayCreate).
    if (by === undefined || by.kind !== "user" || by.accountId === null)
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "Only a person can move a repository",
      });
    // A move takes away, at once, what the last owner set up and who it let in, and only the new
    // owner can send it back: it takes the person's own full credential (a session, a full-access
    // token or an app they connected), as leaving an organization does, never a fine-grained token.
    if (!Acting.fullCredential(access))
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message:
          "Moving a repository takes your own full credential, not a fine-grained token",
      });
    if (t.to !== t.toTenant)
      return invalid("to", "A repository moves to a person or an organization");
    if (before.ownerId !== t.from)
      conflict("this repository changed hands since: look again");
    if (t.toTenant === before.tenantId)
      conflict("the repository is already there");
    const runs = CiRunsSql.selectUnfinished(context.sql, 0).count;
    if (runs > 0)
      conflict(
        `${String(runs)} workflow ${runs === 1 ? "run hasn't" : "runs haven't"} finished: cancel ${runs === 1 ? "it" : "them"} or wait, then move it`,
      );
  }
  // A repeated hand-back is a no-op, answered with the row as it stands.
  if (before.ownerId !== t.from) return before;
  // The next generation is this object's alone to choose, for every move: it's the replication
  // epoch at the new owner, whose versions are epoch * 2^32 + seq, so it stays small.
  const generation = before.generation + 1;
  // A person's move counts what's stored at the new payer; a hand-back stays within one, uncounted.
  const bytes = person ? RepoSql.selectStored(context.sql).bytes : 0;
  let reservationId: string | null = null;
  if (t.toTenant !== before.tenantId) {
    const held = await context.ports.tenant.reserve(t.toTenant, {
      repoId: before.repoId,
      bytes,
      // A transfer in brings the repository's stored bytes: counted as a push's are.
      use: "push",
      repo: true,
      ...(by === undefined || by.accountId === null
        ? {}
        : { creator: by.accountId }),
    });
    if (!held.ok) throw overLimit(held);
    reservationId = held.reservationId;
  }
  let moved = await context.ports.directory.move(
    before.repoId,
    t.to,
    t.toTenant,
  );
  // A retire hand-back whose name the owner has: Repo names it, so nothing stays with the agent.
  let renamed: string | null = null;
  if (moved === "taken" && t.reason === "retire") {
    renamed = await retireName(context, before, t);
    const name = renamed;
    if (name !== null) {
      // Renamed under the agent but not moved: the row keeps the name the directory now has.
      const keepName = (): void =>
        context.storage.transactionSync(() => {
          context.entity = RepoSql.update(
            context.sql,
            liveRow(context),
            { name },
            now,
          );
        });
      try {
        moved = await context.ports.directory.move(
          before.repoId,
          t.to,
          t.toTenant,
        );
      } catch (error) {
        // Asked again, it moves under this name: without it, the two would differ from then on (githost#858).
        keepName();
        throw error;
      }
      if (moved !== "moved") keepName();
    }
  }
  if (moved !== "moved")
    throw new HttpError({
      status: 409,
      type: "conflict",
      message:
        moved === "taken"
          ? "the new owner already has a repository named " + before.name
          : "the new owner isn't a live account",
    });
  const answer = AuditActs.byCaller(
    access,
    { now, toTenant: t.toTenant },
    () => {
      const current = liveRow(context);
      // A run set going while the directory moved: its job's token would write here under the new owner.
      const runStarted =
        person && CiRunsSql.selectUnfinished(context.sql, 0).count > 0;
      if (
        runStarted ||
        current.ownerId !== t.from ||
        current.generation !== before.generation
      ) {
        // Another transfer won, or a run started, while the directory moved: list the row at the owner
        // that holds, keyed by the generation it holds (a winner's own job there already relists, and
        // the next move's key stays free). A held reservation lapses at its TTL.
        enqueueTransfer(
          context,
          {
            generation: current.generation,
            fromId: current.ownerId,
            fromTenant: current.tenantId,
            toId: current.ownerId,
            toTenant: current.tenantId,
            reservationId: null,
          },
          now,
        );
        return { row: current, runStarted };
      }
      if (renamed !== null)
        RepoSql.update(context.sql, current, { name: renamed }, now);
      if (person) leaveBehind(context.sql, now);
      const after = RepoSql.updateOwner(context.sql, t, generation, now);
      SwapHold.giveWay(context.sql, now);
      RecordEvent.event(
        context,
        {
          type: "repo.transferred",
          actor: null,
          subject: { kind: "repo", id: String(after.repoId) },
          payload: {
            from: t.from,
            to: t.to,
            reason: t.reason,
            generation,
            name: after.name,
            renamedFrom: renamed === null ? null : current.name,
          },
        },
        now,
        { act: Acts.NOBODY },
      );
      // The new owner's lists and search hear its labels, milestones, issues and pull requests, a page at
      // a time from the queue; the old one's dropped them on repo/removed. A transfer before the last
      // one's telling is done starts it again, for whoever owns it then.
      ReplicationOps.retell(context);
      enqueueTransfer(
        context,
        {
          generation,
          fromId: t.from,
          fromTenant: current.tenantId,
          toId: t.to,
          toTenant: t.toTenant,
          reservationId,
        },
        now,
      );
      context.entity = after;
      return { row: after, runStarted: false };
    },
  );
  if (answer.runStarted)
    conflict(
      "a workflow run started while it was moving, so it stays: wait for it or cancel it, then move it",
    );
  return answer.row;
}

/**
 * What stays with the last owner when a person moves the repository (transferRepo), in its
 * transaction. Each is bounded, whatever the repository's history: MAX_RULES rules; MAX_HOOKS hooks
 * with at most KEEP_DELIVERIES deliveries each, as deleting one hook by hand deletes its log;
 * MAX_SECRETS secrets and MAX_VARIABLES variables; one setting; one auto-add a Project.
 */
function leaveBehind(sql: SqlStorage, now: number): void {
  ProtectionSql.dropBypass(sql, now);
  WebhooksSql.deleteAll(sql);
  CiSecretsSql.deleteAll(sql);
  CiReviewsSql.deleteSecrets(sql, undefined);
  CiEnvironmentVariablesSql.removeAll(sql, undefined);
  // Its last owner's yes was to their own repositories, never to the next owner's.
  CiSql.setLends(sql, false);
  ProjectItemsSql.endAutoAdds(sql);
}

/** What leaveBehind would remove here, counted for the move's confirmation: for who may move it. */
async function leftBehind(
  access: Repo.ContextAccess,
): Promise<Repo.LeftBehind> {
  await can(access, "members:admin");
  const { sql } = access.context;
  return {
    hooks: WebhooksSql.count(sql),
    secrets: CiSecretsSql.countSecrets(sql) + CiReviewsSql.countAllSecrets(sql),
    variables:
      CiSecretsSql.countVariables(sql) +
      CiEnvironmentVariablesSql.countAll(sql),
    bypassRules: ProtectionSql.countBypass(sql),
  };
}

/** The names a retire hand-back tries: `<name>-<agent>`, then `-2` to `-10`. */
const RETIRE_NAMES = 10;

/**
 * A free name for a retire hand-back that collides: `<name>-<agent>`, then with `-2` up to `-10`,
 * the first neither owner has, claimed by renaming under the agent first (a redirect from the old
 * name). Null when all are taken, or the rename lost a race. Three directory calls.
 */
async function retireName(
  context: Repo.Context,
  before: Repo.Val,
  t: Repo.Transfer,
): Promise<string | null> {
  const { directory } = context.ports;
  const login = (await directory.logins([t.from])).get(t.from);
  // An agent's login is `owner/name`; its name part, kept to a repository name's characters.
  const agent = (login ?? String(t.from))
    .slice((login ?? "").lastIndexOf("/") + 1)
    .replace(/[^A-Za-z0-9._-]/g, "-");
  const candidates = Array.from({ length: RETIRE_NAMES }, (_, i) => {
    const suffix = i === 0 ? "" : "-" + String(i + 1);
    return (before.name + "-" + agent).slice(0, 100 - suffix.length) + suffix;
  });
  const taken = await directory.takenNames([t.from, t.to], candidates);
  const free = candidates.find((c) => !taken.has(c.toLowerCase()));
  if (free === undefined) return null;
  return (await directory.rename(before.repoId, free)) === "renamed"
    ? free
    : null;
}

/**
 * In the transaction that stops strangers reading a public repository (made not public, deleted):
 * `repo/beacon-purge`, run after it commits. A rename or a transfer needs none: the old name only
 * redirects to the same public repository, which no cache keeps (a redirect is never stored).
 */
function enqueueBeaconPurge(context: Repo.Context, now: number): void {
  QueueSql.enqueue(
    context.sql,
    { type: "repo/beacon-purge", since: now, attempt: 0 },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
  enqueueWikiBeaconPurge(context, now);
}

/** The same for its wiki alone, if it has one: who reads a wiki is the repository's to change. */
function enqueueWikiBeaconPurge(context: Repo.Context, now: number): void {
  const { wikiId } = context.entity;
  if (wikiId === null) return;
  QueueSql.enqueue(
    context.sql,
    { type: "repo/beacon-purge", since: now, attempt: 0, repoId: wikiId },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * A wiki's name, owner, visibility, settings and deletion are its repository's (wiki/wiki-ops.ts
 * follow), so they're changed there: 422 in the wiki. Asked after can(), so it tells a stranger nothing.
 */
function notAWiki(context: Repo.Context): void {
  if (context.entity.wikiOf !== null)
    return invalid(
      "repository",
      "a wiki changes with its repository: change that",
    );
}

/** In the transfer's transaction: its saga row and `repo/transfer`. A repeated generation is kept. */
function enqueueTransfer(
  context: Repo.Context,
  transfer: RepoSql.TransferDef,
  now: number,
): void {
  RepoSql.insertTransfer(context.sql, transfer, now);
  QueueSql.enqueue(
    context.sql,
    { type: "repo/transfer", generation: transfer.generation },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

export type { ConstructContext };
export {
  goWithParent,
  goWithOrg,
  makeLive,
  moveWindow,
  settled,
  enqueueBeaconPurge,
  ACCEPTANCE_ORG_ID,
  constructRepo,
  validName,
  viewRepo,
  editRepo,
  enterWindow,
  removeRepo,
  restoreRepo,
  purgeRepo,
  beginPurge,
  transferRepo,
  leftBehind,
  liveRow,
};
