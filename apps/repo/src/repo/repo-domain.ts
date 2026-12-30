// The Repo Domain's Durable Object (backend-domain): the edge every route passes, the dispatch tree,
// and the alarm that drains the actor queue.
//
// The edge, in order: read the claims once (addressed to `r<repoId>`); route; on a constructed Repo,
// the gate answers not-found to a deleting or missing repository on every route but `POST /`;
// errors become responses; an unread body is drained; the `finally` arms the alarm from the queue.
//
// Aspects plug in by their first path segment (ASPECT_ROUTES): each exports a router taking the
// ContextAccess and the rest of the path. Their messages join the union in repo-messages.ts.
//
// Interleaving
// - await getAuthClaims (crypto.subtle.verify): not storage, so the input gate opens: other requests
//   and the alarm may run. After: initContext re-reads the row.
// - await the route: each route's own account (see its ops).
// - await the alarm's drain: one message at a time; requests interleave at each of its awaits.
import { failureLine } from "@githost/lib/failure-line";
import { routeSecretScanning } from "../secret-scanning/secret-scanning-http.ts";
import * as SecretScanningSql from "../secret-scanning/secret-scanning-sql.ts";
import { DurableObject } from "cloudflare:workers";
import type {
  AlarmInvocationInfo,
  DurableObjectState,
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import { postPitrRestart, setPitr } from "@githost/lib/pitr";
import { whileStopped } from "../while-stopped.ts";
import { ALARM_BUDGETS, OBJECT_ROUTES, ROOT_MOVERS } from "../routes.ts";
import type { Env } from "../cloudflare.ts";
import { routeCi } from "../ci/ci-http.ts";
import { routeCodespaces } from "../codespaces/codespaces-repo-http.ts";
import { routeKeys } from "../keys/keys-http.ts";
import { routeMirror } from "../mirror/mirror-http.ts";
import * as MirrorSql from "../mirror/mirror-sql.ts";
import { routeProtection } from "../protection/protection-http.ts";
import { routePushHooks } from "../pushhooks/pushhooks-http.ts";
import * as PushHooksCalls from "../pushhooks/pushhooks-calls-ops.ts";
import * as PushHooksStop from "../pushhooks/pushhooks-stop.ts";
import { routeGoals } from "../goals/goals-http.ts";
import * as GoalsSql from "../goals/goals-sql.ts";
import { routeSpend } from "../spend/spend-http.ts";
import * as SpendSql from "../spend/spend-sql.ts";
import { routeReleases } from "../releases/releases-http.ts";
import { routeLfs } from "../lfs/lfs-http.ts";
import * as LfsSql from "../lfs/lfs-sql.ts";
import { routeImages } from "../images/images-http.ts";
import * as ImagesSql from "../images/images-sql.ts";
import { routeDeployments } from "../deployments/deployments-http.ts";
import * as DeploymentsSql from "../deployments/deployments-sql.ts";
import * as ReleasesSql from "../releases/releases-sql.ts";
import * as SearchSql from "../search/search-sql.ts";
import { routeSubscriptions } from "../subscriptions/subscriptions-http.ts";
import * as SubscriptionsSql from "../subscriptions/subscriptions-sql.ts";
import * as ToldSql from "../notify/told-sql.ts";
import { routeWatches } from "../watches/watches-http.ts";
import { routeForks } from "../forks/forks-http.ts";
import { routeWiki } from "../wiki/wiki-http.ts";
import * as WikiOps from "../wiki/wiki-ops.ts";
import * as WikiIndexSql from "../wiki/wiki-index-sql.ts";
import * as ObjectPurgeSql from "../object-purge/object-purge-sql.ts";
import * as ForksSql from "../forks/forks-sql.ts";
import { routeTemplates } from "../templates/templates-http.ts";
import * as TemplatesSql from "../templates/templates-sql.ts";
import { routeExport } from "../export/export-http.ts";
import { isBackup } from "../export/export.ts";
import * as ExportSql from "../export/export-sql.ts";
import * as ExportOps from "../export/export-ops.ts";
import { routeGithubImport } from "../github-import/github-import-http.ts";
import * as GithubImportSql from "../github-import/github-import-sql.ts";
import { routeImports } from "../imports/imports-http.ts";
import * as ImportsSql from "../imports/imports-sql.ts";
import { routeOverlaps } from "../overlaps/overlaps-http.ts";
import * as DefaultChecksSql from "../default-checks/default-checks-sql.ts";
import * as OverlapsSql from "../overlaps/overlaps-sql.ts";
import * as WatchesSql from "../watches/watches-sql.ts";
import { routeSaid } from "../said/said-http.ts";
import * as SaidSql from "../said/said-sql.ts";
import * as ActedSql from "../acted/acted-sql.ts";
import { routeProvenance } from "../provenance/provenance-http.ts";
import { routeStarts } from "../starts/starts-http.ts";
import * as StartsSql from "../starts/starts-sql.ts";
import { routeCode } from "../code/code-routes.ts";
import * as CodeFront from "../code/code-front.ts";
import { routePacks } from "../packs/jobs-routes.ts";
import { ownsCommitsPath, routeCommits } from "../commits/commits-http.ts";
import * as CiSql from "../ci/ci-sql.ts";
import * as EventsSql from "../events/events-sql.ts";
import { routeIssues } from "../issues/issues-http.ts";
import { routeProjectItems } from "../project-items/project-items-http.ts";
import * as ProjectItemsSql from "../project-items/project-items-sql.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import { routePulls } from "../pulls/pulls-http.ts";
import { ownsMergePath, routeMerge } from "../merge/merge-http.ts";
import {
  ownsMergeQueuePath,
  routeMergeQueue,
} from "../merge-queue/merge-queue-http.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsDomain from "../refs/refs-domain.ts";
import * as RetentionSql from "../retention/retention-sql.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import * as SendsSql from "../sends/sends-sql.ts";
import * as PushHooksSql from "../pushhooks/pushhooks-sql.ts";
import {
  isModCall,
  matchPath,
  matchRoute,
  requireAccepted,
} from "../route-guard.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
  stoppedPrincipal,
  stoppedRefusal,
  type OpenedClaims,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { type Migration, Schema } from "@githost/lib/migrate";
import type * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as AuditSql from "@githost/lib/audit-sql";
import * as QueueSql from "@githost/lib/queue-sql";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { portsFromEnv } from "./ports.ts";
import * as RepoActor from "./repo-actor.ts";
import * as Parse from "../issues/issues-parse.ts";
import * as AgentWorkOps from "../agent-work/agent-work-ops.ts";
import * as Messages from "./repo-messages.ts";
import {
  FOUND_RETRIES,
  reads,
  requestReads,
  type Reads,
} from "@githost/directory/d1";
import { TELL_STUCK_COST, tellStuck } from "@githost/directory/stuck";
import { REPO_ROUTES } from "./repo-routes.ts";
import { can, forgetRoles } from "./can.ts";
import * as MembersOps from "./members-ops.ts";
import * as Members from "./members.ts";
import * as PitrOps from "./pitr-ops.ts";
import type * as Pitr from "./pitr.ts";
import { runNamed } from "./run.ts";
import * as RepoOps from "./repo-ops.ts";
import * as OrgRemoved from "../tenant/org-removed.ts";
import type * as Repo from "./repo.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as ReplicationSql from "../replication/replication-sql.ts";
import * as RepoSql from "./repo-sql.ts";
import { routeWebhooks } from "../webhooks/webhooks-http.ts";
import * as WebhooksSql from "../webhooks/webhooks-sql.ts";
import * as GitRoutes from "../git/git-routes.ts";
import { routeObjects } from "../objects/objects-http.ts";
import * as ObjectsSql from "../objects/objects-sql.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as ReclaimOps from "../packs/reclaim-ops.ts";
import * as SwapHold from "../packs/swap-hold.ts";
import { RECEIVE_HEADER } from "../git/git-receive.ts";
import { meterRows } from "@githost/lib/row-meter";
import { noteUnnamed } from "@githost/lib/object-name";
import { noteSlowWrites } from "@githost/lib/slow-writes";

/** Every aspect's migrations, in the order they apply. A new aspect adds its spread here. */
const MIGRATIONS: readonly Migration[] = [
  ...QueueSql.migrations,
  // Before every aspect whose triggers write to it.
  ...AuditSql.migrations,
  ...RepoSql.migrations,
  ...WikiIndexSql.migrations,
  ...ObjectPurgeSql.migrations,
  ...ActsSql.migrations,
  ...EventsSql.migrations,
  ...PacksSql.rootsLogMigrations,
  ...RefsSql.migrations,
  ...ProtectionSql.migrations,
  ...IssuesSql.migrations,
  ...ProjectItemsSql.migrations,
  ...PullsSql.migrations,
  ...MergeSql.migrations,
  ...MergeQueueSql.migrations,
  ...SaidSql.migrations,
  ...SendsSql.migrations,
  ...StartsSql.migrations,
  ...CiSql.migrations,
  ...ReplicationSql.migrations,
  ...PacksSql.migrations,
  ...ReleasesSql.migrations,
  ...ImagesSql.migrations,
  ...LfsSql.migrations,
  ...DeploymentsSql.migrations,
  ...WatchesSql.migrations,
  ...SubscriptionsSql.migrations,
  // After the issues, the watches and the subscriptions, whose rows it starts from.
  ...ToldSql.migrations,
  ...OverlapsSql.migrations,
  ...DefaultChecksSql.migrations,
  ...ForksSql.migrations,
  ...TemplatesSql.migrations,
  ...CodeFront.migrations,
  ...ImportsSql.migrations,
  ...GithubImportSql.migrations,
  ...ExportSql.migrations,
  ...SearchSql.migrations,
  ...WebhooksSql.migrations,
  ...PushHooksSql.migrations,
  ...SpendSql.migrations,
  ...GoalsSql.migrations,
  ...ActedSql.migrations,
  ...ObjectsSql.migrations,
  ...RetentionSql.migrations,
  ...MirrorSql.migrations,
  ...SecretScanningSql.migrations,
  // Last: its version 2 sums what the others' tables hold, each at its latest.
  ...StoredSql.migrations,
];

/** A contributing aspect's routes: the rest of the path after its segment. */
type AspectRouter = (
  access: Repo.ContextAccess,
  routing: Routing<Env>,
) => Promise<Response>;

/**
 * Aspects by their first path segment. collab's aspects (issues,
 * comments, labels, milestones, pulls, reviews, threads, merge-queue, projects,
 * watches, overlaps) and the shell's (ci, push-hooks, webhooks, deliveries, provenance, tree,
 * search, exports, releases, assets, forks, network, git, packs) add their entries as they land.
 */
const ASPECT_ROUTES: Readonly<Record<string, AspectRouter>> = {
  issues: routeIssues,
  // An agent's Inbox telling it heard the comments that mentioned it (issues-routes.ts).
  mentions: routeIssues,
  subscriptions: routeIssues,
  // What a box sent, by its id (sends/).
  sends: routeIssues,
  labels: routeIssues,
  milestones: routeIssues,
  "project-items": routeProjectItems,
  // The merge aspect's routes live under /pulls/:n (merge-routes.ts); the rest are pulls'.
  pulls: (access, routing) =>
    ownsMergePath(routing.url.pathname)
      ? routeMerge(access, routing)
      : ownsMergeQueuePath(routing.url.pathname)
        ? routeMergeQueue(access, routing)
        : routePulls(access, routing),
  "merge-queue": routeMergeQueue,
  statuses: routeSaid,
  agents: routeSaid,
  starts: routeStarts,
  provenance: routeProvenance,
  "push-hooks": routePushHooks,
  goals: routeGoals,
  spend: routeSpend,
  // POST /commits is the commits aspect's; GET /commits/:oid/pulls is the pulls aspect's.
  commits: (access, routing) =>
    ownsCommitsPath(routing.request.method, routing.url.pathname)
      ? routeCommits(access, routing)
      : routePulls(access, routing),
  git: GitRoutes.routeGit,
  objects: routeObjects,
  code: routeCode,
  ci: routeCi,
  keys: routeKeys,
  codespaces: routeCodespaces,
  mirror: routeMirror,
  packs: routePacks,
  protection: routeProtection,
  rules: routeProtection,
  "secret-scanning": routeSecretScanning,
  releases: routeReleases,
  images: routeImages,
  lfs: routeLfs,
  deployments: routeDeployments,
  environments: routeDeployments,
  watches: routeWatches,
  subscription: routeSubscriptions,
  subscribers: routeSubscriptions,
  overlaps: routeOverlaps,
  forks: routeForks,
  template: routeTemplates,
  wiki: routeWiki,
  imports: routeImports,
  "github-import": routeGithubImport,
  webhooks: routeWebhooks,
  export: routeExport,
};

/** The service claims construction takes: repo's own create (RepoService). */
const CONSTRUCT = { iss: ["repo"], purpose: "construct" } as const;
/** Account's retire hand-back and its deletion saga (auth → repo). */
const FROM_AUTH_RETIRE = { iss: ["auth"], purpose: "retire" } as const;

/**
 * How long an alarm goes on beginning messages. Cloudflare ends one at 15 minutes, and a large file on its way from GitHub
 * may take more than ten (github-lfs-read.ts): begun later than this it could be cut off, and be downloaded again.
 */
const TURN_MS = 4 * 60_000;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const methodNotAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method not allowed",
  });
};

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** Read a JSON body, or a contract error (400) when it isn't one. */
async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body is not JSON",
    });
  }
}

/**
 * The object's storage as its context hands it out. A transactionSync whose callback throws rolls back
 * what it wrote, and a read of the pack list inside it may have cached that (PacksSql.selectPacks): the
 * list is forgotten, so no grant is made from packs that were never committed. `sql` is the context's
 * own, the key the cache is held under.
 */
function packsAware(
  storage: DurableObjectStorage,
  sql: SqlStorage,
): DurableObjectStorage {
  const transactionSync = <T>(fn: () => T): T => {
    try {
      return storage.transactionSync(fn);
    } catch (error) {
      PacksSql.forgetPacks(sql);
      throw error;
    }
  };
  return new Proxy(storage, {
    get(target, prop) {
      if (prop === "transactionSync") return transactionSync;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function"
        ? (...args: unknown[]): unknown => Reflect.apply(value, target, args)
        : value;
    },
  });
}

class RepoDomain extends DurableObject<Env> {
  /** What outlives a unit of work: storage and the row. Each unit's context is a view of it. */
  context: Repo.Kept | undefined;
  /** A test's fakes, for every unit; undefined: each unit's own from env (portsOf). */
  ports: Repo.Ports | undefined;
  /**
   * The schema, checked once per wake (lib/migrate.ts Schema): a deploy's migrations run with no
   * export snapshot in their way (ExportOps.migrate).
   */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("Repo", ctx.id);
    this.context = undefined;
    this.ports = undefined;
    this.schema = new Schema(ctx.storage, MIGRATIONS, {
      apply: ExportOps.migrate,
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const routing: Routing<Env> = {
      env: this.env,
      url,
      path: url.pathname,
      request,
    };
    // The request is a unit of work: one directory Reads for all of it (packages/directory d1.ts).
    const directory = requestReads(this.env.directory);
    try {
      let response: Response;
      try {
        response = await this.route(routing, directory);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status === 500)
          console.error(failureLine(routing.path, error));
        response = toHttpErrorResponse(error);
      } finally {
        if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      }
      return response;
    } finally {
      if (this.context !== undefined) await this.arm(this.context);
      void noteSlowWrites("Repo", this.ctx);
    }
  }

  /**
   * Arm the alarm for the queue's next message.
   */
  async arm(context: Repo.Kept): Promise<void> {
    const now = Date.now();
    const hold = ReclaimOps.held(context.sql, now);
    return hold === undefined
      ? QueueOps.scheduleNextAlarm(context, now)
      : QueueOps.armFor(context, hold.step === undefined ? hold.until : now);
  }

  override async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    const kept = this.kept();
    if (kept === undefined) return;
    const context = kept;
    // Each message is a unit of work: its own Reads, made as it starts.
    const receive = (
      access: Queue.ReceiveAccess<Repo.Kept>,
      message: Messages.Message,
    ): Promise<void> =>
      Messages.receive(
        { context: this.unitOf(access.context, reads(this.env.directory)) },
        message,
      );
    // Under a removal's hold the queue waits too, for its messages move roots as requests do (a merge,
    // a kept tip's expiry): only the hold's own step runs.
    const hold = ReclaimOps.held(context.sql, Date.now());
    if (hold !== undefined) {
      try {
        await QueueOps.runNow<Repo.Kept, Messages.Message>(
          context,
          hold.step,
          Messages.policies,
          receive,
          FOUND_RETRIES,
        );
      } finally {
        await this.arm(context);
      }
      return;
    }
    const began = Date.now();
    const budget = QueueOps.drainBudget<Repo.Kept, Messages.Message>(
      ALARM_BUDGETS.RepoDomain - TELL_STUCK_COST,
      Messages.policies,
      receive,
      // Each message is also charged its Reads' one found() retry (d1.ts).
      FOUND_RETRIES,
    );
    try {
      await QueueOps.drain<Repo.Kept, Messages.Message>(context, {
        retrying: alarmInfo?.isRetry,
        entity: "repo:r" + String(context.entity.repoId),
        ...budget,
        // A message that began a hold is the drain's last, and so is one that ends past TURN_MS.
        budgetLeft: () =>
          Date.now() - began < TURN_MS &&
          SwapHold.until(context.sql, Date.now()) === undefined
            ? budget.budgetLeft()
            : -1,
        policies: Messages.policies,
        tellStuck: (stuck) =>
          tellStuck(
            this.env.directory,
            {
              object: this.ctx.id.toString(),
              kind: "repository",
              number: context.entity.repoId,
            },
            stuck,
            Date.now(),
          ),
        retryAfter: (attempts, retry) =>
          Math.min(retry.baseMs * 2 ** Math.max(0, attempts - 1), retry.capMs),
      });
    } finally {
      if (RepoActor.deletionDone(context)) {
        // The delete saga's part 6: every external resource is gone, so the object's own storage
        // goes last (backend-domain), the alarm and the queue with it.
        await this.ctx.storage.deleteAll();
        QueueOps.forget(context);
        OverlapsSql.forget(context.sql);
        RefsSql.forget(context.sql);
        this.context = undefined;
        this.schema.forget();
      } else await this.arm(context);
      void noteSlowWrites("Repo", this.ctx);
    }
  }

  /**
   * A unit's view of what the Domain holds now, as it is in memory (no row read afresh), else
   * undefined: for a test that set something on the kept state and runs what follows on it.
   */
  view(directory: Reads): Repo.Context | undefined {
    return this.context === undefined
      ? undefined
      : this.unitOf(this.context, directory);
  }

  /**
   * The Domain's context for one unit of work if constructed (whatever its state), else undefined:
   * the kept state, with ports reading the directory through `directory`, the unit's one Reads.
   */
  initContext(directory: Reads): Repo.Context | undefined {
    const kept = this.kept();
    return kept === undefined ? undefined : this.unitOf(kept, directory);
  }

  /**
   * A unit of work's context over `kept`: the row and the active stream read and set through to it,
   * so every unit sees the same, and the unit's own ports.
   */
  unitOf(kept: Repo.Kept, directory: Reads): Repo.Context {
    return {
      env: kept.env,
      state: kept.state,
      storage: kept.storage,
      sql: kept.sql,
      get entity() {
        return kept.entity;
      },
      set entity(entity) {
        kept.entity = entity;
      },
      get activeStream() {
        return kept.activeStream;
      },
      set activeStream(stream) {
        kept.activeStream = stream;
      },
      directory,
      ports: this.portsOf(directory),
    };
  }

  /** What the Domain keeps if constructed (whatever its state), else undefined. */
  kept(): Repo.Kept | undefined {
    // Never constructed (or wiped): nothing to read, and nothing written; the schema is checked
    // once per wake (lib/migrate.ts Schema).
    if (!this.schema.built()) return undefined;
    const entity = RepoSql.select(this.ctx.storage.sql);
    if (entity === undefined) return undefined;
    if (this.context !== undefined) {
      this.context.entity = entity;
      return this.context;
    }
    const sql = this.ctx.storage.sql;
    this.context = {
      env: this.env,
      state: this.ctx,
      storage: packsAware(this.ctx.storage, sql),
      sql,
      entity,
      activeStream: undefined,
    };
    return this.context;
  }

  /**
   * A unit of work's ports, reading the directory through its Reads: a test's fakes if it set them,
   * else the Worker's own.
   */
  portsOf(directory: Reads): Repo.Ports {
    return (
      this.ports ??
      portsFromEnv(this.env, directory, Reflect.get(this.ctx, "exports"))
    );
  }

  async route(routing: Routing<Env>, directory: Reads): Promise<Response> {
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    // A push's commit may come after its claim's 60 s life: it presents the claim its start
    // recorded, and the claims are read as of that start (signatures still checked).
    const token = bearerOf(routing.request);
    const startedAt = await this.receiveStartedAt(routing, token);
    const opened = await getAuthClaims(routing.request, {
      keys,
      self: "repo",
      whileStopped,
      canDecidesReads: true,
      ...(startedAt === undefined ? {} : { now: startedAt }),
    });
    // A mod reaches only the routes whose rows name it. Asked here, once for every aspect, since some
    // take any caller a front carries without asking their row.
    if (isModCall(opened))
      requireAccepted(
        matchRoute(
          OBJECT_ROUTES.RepoDomain ?? [],
          routing.request.method,
          routing.url.pathname,
        ).route,
        opened,
      );
    const { method } = routing.request;
    if (opened !== undefined && (method === "GET" || method === "HEAD"))
      await this.refuseStoppedRead(opened, directory);
    const [segment, rest] = nextPathSegment(routing.path);
    if (segment === undefined)
      return this.routeRoot(routing, opened, directory);
    if ((segment === "restore" || segment === "purge") && isPathEnd(rest))
      return this.routeDeleted(routing, opened, segment, directory);
    if (segment === "org-removed" && isPathEnd(rest))
      return this.goWithOrg(routing, opened, directory);
    // Point-in-time recovery (S(api, admin)): before the object reads its own state, which may be
    // what went wrong.
    if (segment === "pitr" && rest !== "/ended") {
      requireAccepted(
        matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
          .route,
        opened,
      );
      if (!isPathEnd(rest)) return postPitrRestart(this.ctx);
      const { sql } = this.ctx.storage;
      const was = PitrOps.standing(sql);
      const set = await setPitr(
        this.ctx,
        routing.request,
        AuditSql.waitingSince,
        PitrOps.handover(sql),
      );
      return json({ ...set, was } satisfies Pitr.Set);
    }
    const context = this.initContext(directory);
    if (context === undefined) {
      // A wiki purged already says so, so a purge tried again is done, where a 404 would be a wiki never made.
      if (routing.path === "/wiki/purge")
        throw new HttpError({ status: 410, type: "gone", message: "Gone" });
      return notFound();
    }
    // A removal's last step has the roots still for a moment: what would move one waits here, before
    // anything it's judged by is read.
    if (
      opened !== undefined &&
      SwapHold.until(context.sql, Date.now()) !== undefined &&
      ROOT_MOVERS.some(
        (r) =>
          r.method === routing.request.method &&
          matchPath(r.path, routing.path) !== undefined,
      )
    )
      await SwapHold.pass(context.sql);
    // Between a repository and its wiki, whatever the state: a deleted one's wiki has to hear it, and
    // hear that it's back, or gone for good. The table's row decides who may call.
    if (BETWEEN_WIKI.has(routing.path))
      return routeWiki(
        { context, claims: opened?.claims, iss: opened?.iss },
        { ...routing, path: rest },
      );
    // A wiki is what its repository is now (1). Forgetting held roles needs none of it.
    if (segment !== "roles") await WikiOps.follow(context);
    // A site administrator can export one that can still be undeleted: there's no other way to read it. And its
    // webhooks and its organization's hear that it was deleted, which its own log says (WebhooksOps.tells).
    if (
      context.entity.state !== "live" &&
      !(
        context.entity.state === "deleted" &&
        ((segment === "export" && isBackup(opened)) ||
          routing.path === "/webhooks/body" ||
          (routing.request.method === "POST" &&
            HOOK_DELIVERY.test(routing.path)) ||
          // A site administrator can also see whether it's whole, and what it stores, while it can still be restored.
          // The check's report comes back as every job's does.
          CHECK.test(routing.path) ||
          (routing.request.method === "GET" &&
            routing.path === "/packs/reclaim") ||
          (routing.request.method === "POST" &&
            JOB_REPORT.test(routing.path)) ||
          // Its parent's word reaches a deleted fork, and its owner asks which forks go with it.
          routing.path === "/forks/parent-told" ||
          // A pull request from a deleted fork asks for the files its commits name.
          routing.path === "/lfs/lent" ||
          routing.path === "/forks/going")
      )
    )
      return notFound();
    const access: Repo.ContextAccess = {
      context:
        method !== "GET" &&
        method !== "HEAD" &&
        PushHooksCalls.isTrial({ context, claims: opened?.claims })
          ? PushHooksStop.stopping(context)
          : context,
      claims: opened?.claims,
      iss: opened?.iss,
      run: runNamed(routing.request.headers),
      ...((routing.path === RECEIVE_START ||
        routing.path === RECEIVE_COMMIT ||
        IMPORT_FINISH.test(routing.path)) &&
      token !== undefined
        ? { sealHash: await sha256Hex(token) }
        : {}),
    };
    const next: Routing<Env> = { ...routing, path: rest };
    try {
      return await this.routeLive(segment, access, next, routing, opened);
    } catch (error) {
      // A signed-out caller a route doesn't take learns nothing a missing repository wouldn't tell:
      // a public one's route asks for credentials (401, as GitHub's), any other is 404.
      if (
        opened === undefined &&
        error instanceof HttpError &&
        error.status === 401 &&
        context.entity.visibility !== "public"
      )
        notFound();
      throw error;
    }
  }

  /** A live repository's routes, after its state is read. */
  private async routeLive(
    segment: string,
    access: Repo.ContextAccess,
    next: Routing<Env>,
    routing: Routing<Env>,
    opened: OpenedClaims | undefined,
  ): Promise<Response> {
    const { context } = access;
    switch (segment) {
      case "roles":
        requireAccepted(
          matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
            .route,
          opened,
        );
        if (routing.path === "/roles/changed") {
          const change = Members.parse(await routing.request.json());
          if (change === null)
            throw new HttpError({
              status: 400,
              type: "validation",
              message: "the body is a collaborator's change",
            });
          MembersOps.changed(context, change, Date.now());
        } else forgetRoles(context);
        return new Response(null, { status: 204 });
      case "pitr":
        requireAccepted(
          matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
            .route,
          opened,
        );
        return json(
          await PitrOps.recovered(
            access,
            PitrOps.parseEnded(await readJson(routing.request)),
          ),
        );
      // Deleted only as the agent that made it. A path of its own, not a word on `DELETE /`: a version of githost
      // that doesn't know it answers 404, and would have passed over the word and deleted by role alone.
      case "own":
        requireAccepted(
          matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
            .route,
          opened,
        );
        await RepoOps.removeRepo(access, Date.now(), true);
        return new Response(null, { status: 204 });
      case "agent-work": {
        const { route, params } = matchRoute(
          REPO_ROUTES,
          routing.request.method,
          routing.url.pathname,
        );
        requireAccepted(route, opened);
        return json(
          AgentWorkOps.held(access, Parse.numberParam(params, "agentId")),
        );
      }
      case "hand-back": {
        requireAccepted(
          matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
            .route,
          opened,
        );
        const body = Messages.parseHandBack(await readJson(routing.request));
        return json(await AgentWorkOps.handBack(access, body, Date.now()));
      }
      case "made": {
        requireAccepted(
          matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
            .route,
          opened,
        );
        const entry = AuditSql.ofAct(
          access.context.sql,
          routing.url.searchParams.get("act") ?? "",
          "repository",
        );
        return json({ made: entry !== undefined && entry.before === null });
      }
      case "transfer":
        return this.routeTransfer(access, next, opened);
      case "events":
        return this.routeEvents(access, next);
      case "retell": {
        requireAccepted(
          matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
            .route,
          opened,
        );
        const { context } = access;
        if (routing.request.method !== "POST")
          return json({ telling: ReplicationOps.telling(context) });
        context.storage.transactionSync(() => {
          ReplicationOps.retell(context);
        });
        return json({ telling: true }, 202);
      }
      case "log":
      case "refs":
        // The table's row decides who may call (route-guard.ts), as for the aspects' routes.
        requireAccepted(
          matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
            .route,
          opened,
        );
        return segment === "log"
          ? RefsDomain.routeLog(access, next, opened)
          : RefsDomain.routeRefs(access, next, opened);
    }
    const aspect = Object.hasOwn(ASPECT_ROUTES, segment)
      ? ASPECT_ROUTES[segment]
      : undefined;
    if (aspect === undefined) return notFound();
    return aspect(access, next);
  }

  /**
   * When `POST /git/receive/commit` or an import's `POST /imports/:id/commit` names a live receive
   * (x-githost-receive) whose start recorded this same claim token: that start's time, to read the
   * claims as of. Else undefined (now). An import's engine step outlasts a seal's 60 s as a long
   * push's does.
   */
  private async receiveStartedAt(
    routing: Routing<Env>,
    token: string | undefined,
  ): Promise<number | undefined> {
    if (
      (routing.path !== RECEIVE_COMMIT && !IMPORT_COMMIT.test(routing.path)) ||
      token === undefined
    )
      return undefined;
    const id = routing.request.headers.get(RECEIVE_HEADER);
    if (id === null) return undefined;
    const context = this.kept();
    if (context === undefined) return undefined;
    const seal = PacksSql.receiveSeal(context.sql, id, Date.now());
    if (seal === undefined) return undefined;
    return seal.sealHash === (await sha256Hex(token))
      ? seal.startedAt
      : undefined;
  }

  /**
   * A stopped agent reads nothing, asked by itself or by a Worker for it: refused here for every
   * route, so none has to reach can() to refuse it. can() is asked first (≤2), so a repository it
   * can't see is still 404. Saving its work makes no GET here.
   */
  private async refuseStoppedRead(
    opened: OpenedClaims,
    directory: Reads,
  ): Promise<void> {
    const agent = stoppedPrincipal(opened.claims);
    if (agent?.stopped === undefined) return;
    const context = this.initContext(directory);
    if (context === undefined) return notFound();
    await WikiOps.follow(context);
    await can(
      { context, claims: opened.claims, iss: opened.iss },
      "contents:read",
    );
    // can() lets a credential that doesn't reach a public repository read it as a visitor.
    throw stoppedRefusal(agent.login, agent.stopped);
  }

  /** `/`: construct, view, edit, delete. */
  async routeRoot(
    routing: Routing<Env>,
    opened: OpenedClaims | undefined,
    directory: Reads,
  ): Promise<Response> {
    const now = Date.now();
    if (routing.request.method === "POST") {
      requireService(opened, CONSTRUCT);
      this.schema.build();
      const body = await readJson(routing.request);
      const {
        def,
        reservationId,
        fork,
        template,
        act,
        makers,
        cause,
        restorer,
      } = Messages.parseConstruct(body);
      const sql = this.ctx.storage.sql;
      const made = RepoOps.constructRepo(
        { storage: packsAware(this.ctx.storage, sql), sql, env: this.env },
        def,
        reservationId,
        now,
        fork === null ? null : { init: fork, act },
        makers,
        cause,
        restorer,
        template === null ? null : { init: template, act },
      );
      const context = this.initContext(directory);
      // The owner's Tenant learns the repository now (1), not on the alarm: until it does, it
      // answers no role here, so an org's member couldn't read what they just created (and a
      // repository the create answers 201 for must read at once). A failure stays queued.
      if (context !== undefined) await ReplicationOps.fanoutNow(context);
      return json(made, 201);
    }
    const context = this.initContext(directory);
    if (context === undefined) return notFound();
    await WikiOps.follow(context);
    if (context.entity.state !== "live") return notFound();
    requireAccepted(
      matchRoute(REPO_ROUTES, routing.request.method, "/").route,
      opened,
    );
    const access: Repo.ContextAccess = {
      context,
      claims: opened?.claims,
      iss: opened?.iss,
    };
    switch (routing.request.method) {
      case "GET":
        return json(
          await RepoOps.viewRepo(
            access,
            routing.url.searchParams.get("page") === "changes",
          ),
        );
      case "PATCH": {
        const edit = Messages.parseEdit(await readJson(routing.request));
        return json(await RepoOps.editRepo(access, edit, now));
      }
      case "DELETE":
        await RepoOps.removeRepo(access, now);
        return new Response(null, { status: 204 });
      default:
        return methodNotAllowed();
    }
  }

  /** `/restore`, `/purge`: a deleted repository's own routes, past the gate that hides it. */
  async routeDeleted(
    routing: Routing<Env>,
    opened: OpenedClaims | undefined,
    segment: "restore" | "purge",
    directory: Reads,
  ): Promise<Response> {
    const context = this.initContext(directory);
    // A wiki is deleted, brought back and purged with its repository, never by itself.
    if (context === undefined || context.entity.wikiOf !== null)
      return notFound();
    requireAccepted(
      matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
        .route,
      opened,
    );
    const access: Repo.ContextAccess = {
      context,
      claims: opened?.claims,
      iss: opened?.iss,
    };
    if (segment === "restore")
      return json(await RepoOps.restoreRepo(access, Date.now()));
    // The name the caller confirmed, when it says one: a stale form never purges another repository.
    const body: unknown =
      routing.request.headers.get("content-type")?.includes("json") === true
        ? await readJson(routing.request)
        : null;
    const named =
      typeof body === "object" && body !== null && "name" in body
        ? body.name
        : undefined;
    await RepoOps.purgeRepo(
      access,
      Date.now(),
      typeof named === "string" ? named : undefined,
    );
    return new Response(null, { status: 202 });
  }

  /** `/org-removed`: whatever its state, it goes with the organization that pays for it. */
  async goWithOrg(
    routing: Routing<Env>,
    opened: OpenedClaims | undefined,
    directory: Reads,
  ): Promise<Response> {
    requireAccepted(
      matchRoute(REPO_ROUTES, routing.request.method, routing.url.pathname)
        .route,
      opened,
    );
    const told = OrgRemoved.read(await readJson(routing.request));
    // A wiki goes with its repository.
    if (this.initContext(directory)?.entity.wikiOf !== null) return notFound();
    const mark = await OrgRemoved.markOf(this.env, told.org);
    const context = this.initContext(directory);
    if (context === undefined) return notFound();
    return json(RepoOps.goWithOrg(context, told, mark, Date.now()));
  }

  /** `/transfer`: what a move would leave behind (GET), and a person's move, on their seal, or auth's retire hand-back (POST). */
  async routeTransfer(
    access: Repo.ContextAccess,
    routing: Routing<Env>,
    opened: OpenedClaims | undefined,
  ): Promise<Response> {
    if (!isPathEnd(routing.path)) return notFound();
    if (routing.request.method === "GET")
      return json(await RepoOps.leftBehind(access));
    if (routing.request.method !== "POST") return methodNotAllowed();
    const t = Messages.parseTransfer(await readJson(routing.request));
    // A person's move is judged by transferRepo at both ends, on their seal.
    if (t.reason === "retire") requireService(opened, FROM_AUTH_RETIRE);
    return json(await RepoOps.transferRepo(access, t, Date.now()));
  }

  /**
   * `/events?after=&limit=`: the repository's recent events as recorded, for who may write here
   * (they name commits a forced push or a deletion took back). Readers read the feed's.
   */
  async routeEvents(
    access: Repo.ContextAccess,
    routing: Routing<Env>,
  ): Promise<Response> {
    if (!isPathEnd(routing.path)) return notFound();
    if (routing.request.method !== "GET") return methodNotAllowed();
    await can(access, "contents:write");
    const after = Number(routing.url.searchParams.get("after") ?? "0");
    const limit = Math.min(
      100,
      Number(routing.url.searchParams.get("limit") ?? "100"),
    );
    if (
      !Number.isSafeInteger(after) ||
      !Number.isSafeInteger(limit) ||
      limit < 1
    )
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "Bad after or limit",
      });
    const items = EventsSql.selectAfter(access.context.sql, after, limit);
    const last = items.at(-1);
    return json({
      items,
      next:
        items.length === limit && last !== undefined ? String(last.seq) : null,
    });
  }
}

export type { AspectRouter };
// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(RepoDomain);

export { RepoDomain, ASPECT_ROUTES, MIGRATIONS };

/** What the delivery consumer asks a repository of its own webhook's delivery: the request, then its record. */
const HOOK_DELIVERY = /^\/webhooks\/\d+\/(?:prepare|deliveries)$/;

/** Whether a repository has lost anything: a check started or read (packs/check-ops.ts), which changes nothing. */
const CHECK = /^\/packs\/check(?:\/[^/]+)?$/;
/** What a pack job came to (packs/jobs-ops.ts). */
const JOB_REPORT = /^\/packs\/jobs\/[^/]+$/;

/** What passes between a repository and its wiki (wiki-port.ts), whatever the state of either. */
const BETWEEN_WIKI: ReadonlySet<string> = new Set([
  "/wiki/state",
  "/wiki/sync",
  "/wiki/purge",
  "/wiki/shared",
]);
const RECEIVE_START = "/git/receive/start";
const RECEIVE_COMMIT = "/git/receive/commit";
const IMPORT_FINISH =
  /^\/imports\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/finish$/;
const IMPORT_COMMIT =
  /^\/imports\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/commit$/;

/** The bearer token of `request`, if any. */
function bearerOf(request: Request): string | undefined {
  const header = request.headers.get("Authorization");
  const token =
    header === null ? undefined : /^Bearer (.+)$/i.exec(header)?.[1]?.trim();
  return token === undefined || token === "" ? undefined : token;
}

/** SHA-256 of `s`, as hex. */
async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
