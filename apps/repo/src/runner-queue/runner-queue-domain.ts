// The RunnerQueue Domain's Durable Object (backend-domain): one per registered runner, `r<runnerId>`.
// Its routes are runner-queue-routes.ts, which drive the
// edge.
//
// The edge, in order: read the claims once (addressed to this object); match the route and check
// the claims against its `accepts`; a queue not constructed answers 404 to everything but `POST /`;
// then the caller is checked against the row: the owner (a person, an org's owner, or the owner's
// agent with a fresh grant), the runner (its seal names this runner and its owner, and the row
// isn't revoked), or a service (whose job names the row's owner). Errors become responses, an
// unread body is drained, and the `finally` arms the alarm from the actor queue.
//
// A person's computer holds a Hibernatable WebSocket (`GET /socket`, link/link-ops.ts) and is handed
// its jobs down it; whether that socket is open is whether it's online, and its closing or going silent
// is how a silent death is seen (docs/contributing/runners.md). A container's githostd still takes over HTTP, and
// api's take waits on `GET /channel`, which says "ready". The fetch path makes no outside call but the owner check's one
// Tenant read. Moves go to the outbox, and only the alarm's drain sends them.
//
// Interleaving
// - await getAuthClaims: not storage, so the input gate opens. After it, initContext re-reads.
// - await the owner check (a Tenant read): after it, initContext re-reads the row.
// - await the alarm's drain: one message at a time; requests interleave at its send.
// - Every write runs in one transactionSync.
//
// Unasked calls: none. Its sockets hibernate, and what a close leads to is queued.
//
// Access ends: a computer's socket when it's removed (link-ops.ts), and a take's with its wait.
import { failureLine } from "@githost/lib/failure-line";
import { TELL_STUCK_COST, tellStuck } from "@githost/directory/stuck";
import { deletedWhyOf } from "@githost/lib/codespace-deleted";
import { DurableObject } from "cloudflare:workers";
import type {
  AlarmInvocationInfo,
  DurableObjectState,
} from "@cloudflare/workers-types";
import { ALARM_BUDGETS } from "../routes.ts";
import type { Env } from "../cloudflare.ts";
import {
  actsAsPerson,
  getAuthClaims,
  importIssuerKeys,
  type OpenedClaims,
} from "@githost/lib/claims";
import type { AgentFolders } from "@githost/lib/agent-folders";
import { largerSize } from "@githost/lib/codespace-machines";
import * as Inbound from "@githost/lib/inbound";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { type Migration, Schema } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import type { WebSocket } from "@cloudflare/workers-types";
import { isAgentSize, type AgentSize } from "@githost/lib/agent-size";
import { isService, matchRoute, requireAccepted } from "../route-guard.ts";
import * as OrgRemoved from "../tenant/org-removed.ts";
import { readObject, readOptionalObject } from "../tenant/tenant-parse.ts";
import * as BootActor from "./boot/boot-actor.ts";
import * as Minutes from "./boot/minutes.ts";
import * as CutOps from "./boot/cut-ops.ts";
import * as LimitOps from "./limit/limit-ops.ts";
import * as ForgetActor from "./boot/forget-actor.ts";
import * as BootSql from "./boot/boot-sql.ts";
import * as JobsOps from "./jobs/jobs-ops.ts";
import * as JobsSql from "./jobs/jobs-sql.ts";
import * as RemovedOps from "./jobs/removed-ops.ts";
import * as UnansweredActor from "./jobs/unanswered-actor.ts";
import * as StandsActor from "./jobs/stands-actor.ts";
import * as UntakenActor from "./jobs/untaken-actor.ts";
import * as AnswerActor from "./jobs/answer-actor.ts";
import * as KeyThereActor from "./jobs/key-there-actor.ts";
import * as MachineOps from "./machine-ops.ts";
import * as DiskOps from "./disk/disk-ops.ts";
import * as CodespaceOps from "./codespace/codespace-ops.ts";
import * as StandingBy from "./codespace/standing-by.ts";
import { unwant, userOf } from "./codespace/wanted.ts";
import * as CodespaceSql from "./codespace/codespace-sql.ts";
import * as LinkActor from "./link/link-actor.ts";
import * as ToldActor from "./link/told-actor.ts";
import * as SaidActor from "./said/said-actor.ts";
import * as HeldActor from "./held/held-actor.ts";
import * as HeldOps from "./held/held-ops.ts";
import * as HeldSql from "./held/held-sql.ts";
import * as MachineDoor from "@githost/engine/machine-door";
import * as ComputerDoor from "./link/computer-door.ts";
import * as LinkOps from "./link/link-ops.ts";
import * as OutboxActor from "./outbox/outbox-actor.ts";
import * as OutboxSql from "./outbox/outbox-sql.ts";
import type * as Ctx from "./runner-queue-context.ts";
import { answerClose } from "../sockets.ts";
import * as Parse from "./runner-queue-parse.ts";
import { portsFromEnv } from "./runner-queue-ports.ts";
import { RUNNER_QUEUE_ROUTES } from "./runner-queue-routes.ts";
import * as RunnerSql from "./runner-queue-sql.ts";
import * as RunnerQueue from "./runner-queue.ts";
import * as SessionsOps from "./sessions/sessions-ops.ts";
import * as WorkflowsSql from "./workflows/workflows-sql.ts";
import * as SessionsSql from "./sessions/sessions-sql.ts";
import * as NameActor from "./workflows/name-actor.ts";
import * as UpdateOps from "./update/update-ops.ts";
import * as WorkflowsOps from "./workflows/workflows-ops.ts";
import { meterRows } from "@githost/lib/row-meter";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";

/** Every aspect's migrations, in the order they apply. */
const MIGRATIONS: readonly Migration[] = [
  ...QueueSql.migrations,
  ...RunnerSql.migrations,
  ...JobsSql.migrations,
  ...SessionsSql.migrations,
  ...OutboxSql.migrations,
  ...OutboxSql.cutMigrations,
  ...OutboxSql.stopMigrations,
  ...OutboxSql.causeMigrations,
  ...SessionsSql.askingMigrations,
  ...SessionsSql.setupMigrations,
  ...SessionsSql.failedTurnMigrations,
  ...OutboxSql.workMigrations,
  ...BootSql.migrations,
  ...CodespaceSql.migrations,
  ...HeldSql.migrations,
  ...OutboxSql.deletedMigrations,
];

/** The Domain's messages: the outbox's send, and a `container` runner's boot. */
type RunnerQueueMessage =
  | OutboxActor.Message
  | BootActor.Message
  | ForgetActor.Message
  | StandsActor.Message
  | UntakenActor.Message
  | AnswerActor.Message
  | KeyThereActor.Message
  | MachineOps.Message
  | UnansweredActor.Message
  | LinkActor.Message
  | ToldActor.Message
  | SaidActor.Message
  | HeldActor.Message
  | NameActor.Message;

async function receive(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: RunnerQueueMessage,
): Promise<void> {
  switch (message.type) {
    case "outbox/send":
      return OutboxActor.receive(access, message);
    case "boot/ask":
    case "boot/limited":
      return BootActor.receive(access, message);
    case "boot/forget":
      return ForgetActor.receive(access, message);
    case "jobs/stands":
      return StandsActor.receive(access, message);
    case "jobs/untaken":
      return UntakenActor.receive(access, message);
    case "jobs/answer":
      return AnswerActor.receive(access, message);
    case "jobs/key-there":
      return KeyThereActor.receive(access, message);
    case "machine/tell":
      return MachineOps.receive(access, message);
    case "jobs/unanswered":
    case "jobs/overdue":
      return UnansweredActor.receive(access, message);
    case "link/lost":
    case "link/back":
      return LinkActor.receive(access, message);
    case "link/told":
      return ToldActor.receive(access, message);
    case "said/tell":
      return SaidActor.receive(access, message);
    case "workflows/name":
      return NameActor.receive(access, message);
    case "held/limit":
    case "held/send":
    case "held/sweep":
      return HeldActor.receive(access, message);
    default:
      return Queue.unknownMessage(message);
  }
}

const POLICIES: Queue.Policies<RunnerQueueMessage> = {
  ...OutboxActor.policies,
  ...BootActor.policies,
  ...ForgetActor.policies,
  ...StandsActor.policies,
  ...UntakenActor.policies,
  ...AnswerActor.policies,
  ...KeyThereActor.policies,
  ...MachineOps.policies,
  ...UnansweredActor.policies,
  ...LinkActor.policies,
  ...ToldActor.policies,
  ...SaidActor.policies,
  ...HeldActor.policies,
  ...NameActor.policies,
};

/**
 * Whether a start held on the runner's person changed, after whatever this request or alarm did: told to
 * its agent's Account by held/send (held-ops.ts). And whether how many of its places are taken did, told to
 * its owner's by said/tell (said-actor.ts). A failure here is logged and never fails the request.
 */
function noteAfter(context: Ctx.Context, read = false): void {
  try {
    context.storage.transactionSync(() => {
      // A read takes no place, so it isn't made to count what something else wrote: the next write does.
      HeldOps.note(context, Date.now(), read);
      if (!read) SaidActor.note(context, Date.now());
    });
  } catch (error) {
    console.error(failureLine("runner-queue: noting what changed", error));
  }
}

/** `size` raised to `least`, when either is said. */
const atLeast = (
  size: AgentSize | undefined,
  least: AgentSize | undefined,
): AgentSize | undefined =>
  size === undefined
    ? least
    : least === undefined
      ? size
      : largerSize(size, least);

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const noContent = (): Response => new Response(null, { status: 204 });

const noLeft = (): HttpError =>
  new HttpError({
    status: 404,
    type: "not-found",
    message: "There's no such download",
  });

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

class RunnerQueueDomain extends DurableObject<Env> {
  context: Ctx.Context | undefined;
  /** The ports the context carries: built once from env, or given by a test. */
  ports: Ctx.Ports | undefined;
  /** When the runner last asked for work, ms, since this object started: `context.entity` was read before. */
  askedAt: number | undefined;
  /** A person's own computer's machine door: calls waiting for it to dial back, and dial-backs open. */
  readonly doors = new ComputerDoor.Doors();
  /** The schema, checked once per wake (lib/migrate.ts Schema). */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("RunnerQueue", ctx.id);
    this.context = undefined;
    this.ports = undefined;
    this.askedAt = undefined;
    // A runner's ping is answered by the runtime, without waking the object; the watch reads its time.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(LinkOps.PING, LinkOps.PONG),
    );
    this.schema = new Schema(ctx.storage, MIGRATIONS);
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      if (!(error instanceof HttpError) || error.status === 500)
        console.error(failureLine("unexpected error", error));
      return toHttpErrorResponse(error);
    } finally {
      if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      if (this.context !== undefined) {
        noteAfter(this.context, request.method === "GET");
        await this.schedule(this.context);
      }
    }
  }

  /** The next alarm: the queue's, or the watch's while a runner is connected. */
  async schedule(context: Ctx.Context, watchAt?: number): Promise<void> {
    const now = Date.now();
    const at =
      watchAt ??
      LinkOps.nextWatch(context, now, await context.storage.getAlarm());
    await QueueOps.scheduleNextAlarm(context, now, at);
  }

  override async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    const context = this.initContext();
    if (context === undefined) return;
    let watchAt: number | undefined;
    try {
      watchAt = LinkOps.watch(context, Date.now());
      await QueueOps.drain<Ctx.Context, RunnerQueueMessage>(context, {
        retrying: alarmInfo?.isRetry,
        entity: "runner-queue:" + RunnerQueue.objectName(context.entity),
        ...QueueOps.drainBudget<Ctx.Context, RunnerQueueMessage>(
          ALARM_BUDGETS.RunnerQueueDomain - TELL_STUCK_COST,
          POLICIES,
          receive,
        ),
        policies: POLICIES,
        tellStuck: (stuck) =>
          tellStuck(
            this.env.directory,
            {
              object: this.ctx.id.toString(),
              kind: "computers",
              number: context.entity.ownerId,
            },
            stuck,
            Date.now(),
          ),
        retryAfter: (attempts, retry) =>
          Math.min(retry.baseMs * 2 ** Math.max(0, attempts - 1), retry.capMs),
      });
    } finally {
      noteAfter(context);
      await this.schedule(context, watchAt);
    }
  }

  /**
   * The Domain's context if constructed, else undefined. A queue nobody constructed has no schema
   * and gets none here (lib/migrate.ts Schema): a stray request writes nothing and is answered 404.
   */
  initContext(): Ctx.Context | undefined {
    if (!this.schema.built()) return undefined;
    const entity = RunnerSql.select(this.ctx.storage.sql);
    if (entity === undefined) return undefined;
    if (this.context !== undefined) {
      this.context.entity = SessionsOps.withHeard(entity, this.context.heard);
      return this.context;
    }
    this.ports ??= portsFromEnv(this.env);
    this.context = {
      env: this.env,
      state: this.ctx,
      storage: this.ctx.storage,
      sql: this.ctx.storage.sql,
      entity,
      heard: undefined,
      reconciled: undefined,
      places: undefined,
      startedAt: Date.now(),
      activeStream: undefined,
      ports: this.ports,
      held: {
        reason: undefined,
        full: undefined,
        untold: false,
        limited: undefined,
        limit: "look",
        lifts: 0,
        runnerAt: 0,
      },
    };
    return this.context;
  }

  async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(request, { keys, self: "repo" });
    const { route, params } = matchRoute(
      RUNNER_QUEUE_ROUTES,
      request.method,
      url.pathname,
    );
    requireAccepted(route, opened);
    const key = route.method + " " + route.path;
    if (key === "POST /") return this.construct(request, opened);
    // A `container` runner's first job makes its queue, so it's read before there's one to ask. A
    // workflow job is repo's dispatch's alone, and that seal asks for nothing else (githost#463).
    const body = key === "POST /jobs" ? await readObject(request) : undefined;
    const dispatch = opened?.iss === "repo" && isService(opened);
    const workflow =
      body !== undefined && Parse.isWorkflowEnqueue(body)
        ? Parse.parseWorkflowEnqueue(body)
        : undefined;
    const enqueued =
      body !== undefined && workflow === undefined
        ? Parse.parseEnqueue(body)
        : undefined;
    if (body !== undefined && dispatch !== (workflow !== undefined))
      return notFound();
    if (enqueued !== undefined) this.constructContainer(opened, enqueued);
    // Why a codespace is deleted is auth's to say, as it took the row: nobody else's word removes a disk.
    const why =
      key === "POST /revoke" && opened?.iss === "auth" && isService(opened)
        ? deletedWhyOf(
            Reflect.get(await readOptionalObject(request), "deleted"),
          )
        : undefined;
    if (key === "PUT /codespace")
      return await this.codespace(opened, await readObject(request));
    const first = this.initContext();
    if (first === undefined) return notFound();
    const kind = opened?.claims.kind;
    // An owner's check waits on another Domain, and the row may have moved meanwhile: read again
    // after it. A runner's and a service's are checked here and now, on the row just read.
    let context = first;
    if (kind === "runner")
      this.requireRunner(
        opened,
        // A deleted codespace's container still tells how it ended, and its last minutes: the engine's calls.
        // githostd's leave revokes here after auth revoked its row, whose actor may have got here first:
        // removing a removed runner again is the same 204 (a repeat leave is refused at auth, 401).
        key !== "GET /" &&
          key !== "POST /revoke" &&
          !(
            first.entity.kind === "codespace" &&
            (key === "POST /ended" || key === "POST /ran")
          ),
      );
    else if (!isService(opened)) {
      await this.requireOwner(
        opened,
        first.entity.ownerId,
        first.entity.ownerType,
      );
      const again = this.initContext();
      if (again === undefined) return notFound();
      context = again;
    }
    const now = Date.now();
    const storage = context.storage;
    // The runner calling is in touch, whatever its socket (held/).
    if (kind === "runner") context.held.runnerAt = now;
    switch (key) {
      case "GET /":
        return json({
          ...this.view(context),
          agentFolders: this.foldersFor(opened, context),
        } satisfies RunnerQueue.ViewAnswer);
      case "POST /revoke": {
        // auth's seal, from its actor queue after it revoked the runner's row: for this owner only.
        if (isService(opened) && !this.actsForOwner(opened, context.entity))
          return notFound();
        const looked = await RemovedOps.lookNow(context);
        const entity = storage.transactionSync(() =>
          RunnerSql.revoke(context.sql, now),
        );
        if (entity !== undefined)
          context.entity = SessionsOps.withHeard(entity, context.heard);
        LinkOps.removed(context, now);
        this.doors.closeAll();
        storage.transactionSync(() => {
          RemovedOps.endAll(context, now, why, looked);
          RunnerSql.deleteFolders(context.sql);
          // It's deleted: its container ends and its disk goes, now.
          if (context.entity.kind === "codespace") {
            unwant(context);
            ForgetActor.queueForget(context, now, why);
          }
        });
        return noContent();
      }
      case "PUT /name": {
        // auth's seal, from its actor queue after it renamed the computer's row: for this owner only.
        if (!this.actsForOwner(opened, context.entity)) return notFound();
        const name = Parse.parseName(await readObject(request));
        storage.transactionSync(() => {
          const entity = RunnerSql.setName(context.sql, name);
          if (entity !== undefined)
            context.entity = SessionsOps.withHeard(entity, context.heard);
          NameActor.queueAll(context, now);
        });
        return noContent();
      }
      case "POST /update":
        // auth's seal, once it has seen that whoever added this computer asks.
        if (!this.actsForOwner(opened, context.entity)) return notFound();
        UpdateOps.ask(context, now);
        return noContent();
      case "POST /org-removed":
        return json(await this.goWithOrg(context, await readObject(request)));
      case "PUT /codespace/keep": {
        if (
          context.entity.kind !== "codespace" ||
          !this.actsForOwner(opened, context.entity)
        )
          return notFound();
        if (context.entity.revokedAt !== null)
          throw new HttpError({
            status: 409,
            type: "revoked",
            message: "This codespace was deleted",
          });
        const keep = Parse.parseKeep(await readObject(request));
        storage.transactionSync(() => {
          CodespaceSql.setKeep(context.sql, { ...keep, kind: "keep" });
          BootActor.queueAsk(context, now);
        });
        return noContent();
      }
      case "POST /jobs": {
        if (workflow !== undefined) {
          // Before the transaction: a silent socket found here is closed, and its leaving written.
          const online = LinkOps.online(context, now);
          const { jobId, job } = storage.transactionSync(() =>
            JobsOps.enqueueWorkflow(context, workflow, now, online),
          );
          if (job !== undefined) LinkOps.give(context, job, Date.now());
          const taken: RunnerQueue.EnqueueAnswer = { jobId };
          return json(taken, 201);
        }
        if (enqueued === undefined) return notFound();
        // A person is waiting for it to open, so a limit that keeps it shut is said now, not at its boot.
        if (enqueued.spec.kind === "open") {
          const { ownerId, runnerId } = context.entity;
          const refused = await context.ports.admitMinutes(ownerId, runnerId);
          if (refused !== null) {
            storage.transactionSync(() => HeldOps.limited(context));
            throw refused;
          }
        }
        const answer = storage.transactionSync(() => {
          const queued = JobsOps.enqueue(context, enqueued, now);
          if (enqueued.spec.kind === "wake")
            LinkActor.sayGone(context, enqueued.spec.session, now);
          CodespaceOps.asked(context, enqueued, queued.jobId);
          BootActor.queueAsk(context, now);
          if (["start", "resume", "fresh"].includes(enqueued.spec.kind))
            UntakenActor.queueDeadline(context, queued.jobId, now);
          if (["stop", "retire", "save"].includes(enqueued.spec.kind))
            UnansweredActor.queueBound(context, queued.jobId, now);
          if (context.entity.kind !== "codespace") return queued;
          return {
            ...queued,
            waits: StandingBy.heldBy(context),
            standing: StandingBy.standing(context),
          };
        });
        LinkOps.offer(context, Date.now());
        return json(answer, 201);
      }
      case "POST /sessions/stop":
      case "POST /sessions/stop-agents": {
        const c = opened?.claims;
        // requireOwner let in only a person: the owner, or an owner of the owning organization.
        if (c?.kind !== "user") return notFound();
        const only =
          key === "POST /sessions/stop"
            ? undefined
            : Parse.parseStopAgents(await readObject(request));
        const answer = storage.transactionSync(() => {
          const { jobs, stopped } = JobsOps.stopAll(
            context,
            { id: c.id, login: c.login },
            now,
            only,
          );
          for (const job of jobs) UnansweredActor.queueBound(context, job, now);
          if (jobs.length > 0) BootActor.queueAsk(context, now);
          return { stopped };
        });
        LinkOps.offer(context, Date.now());
        return json(answer);
      }
      case "GET /workflows":
        return json(WorkflowsOps.view(context));
      case "PUT /workflows/repos/:repoId": {
        const repoId = Parse.parseRepoId(params.repoId ?? "");
        const offer = Parse.parseWorkflowOffer(await readObject(request));
        return json(
          storage.transactionSync(() =>
            WorkflowsOps.offer(context, opened, repoId, offer, now),
          ),
        );
      }
      case "DELETE /workflows/repos/:repoId": {
        const repoId = Parse.parseRepoId(params.repoId ?? "");
        storage.transactionSync(() =>
          WorkflowsOps.withdraw(context, opened, repoId),
        );
        LinkOps.askReport(context, now);
        return noContent();
      }
      case "GET /machine/:op":
      case "PUT /machine/:op":
      case "POST /machine/down":
        return await this.machine(
          request,
          context,
          opened,
          key === "POST /machine/down" ? "down" : (params.op ?? ""),
        );
      case "GET /left/:name":
        return await this.left(context, opened, params.name ?? "", "read");
      case "DELETE /left/:name":
        return await this.left(context, opened, params.name ?? "", "drop");
      case "DELETE /left":
        // Its downloads and no more: the rest of its folder is its person's own.
        if (context.entity.kind === "codespace")
          return await this.left(context, opened, undefined, "drop");
        // Everything, its conversation too: a computer's folder is its person's own.
        if (
          context.entity.kind !== "container" ||
          !this.actsForUser(opened, context.entity)
        )
          throw noLeft();
        storage.transactionSync(() => {
          ForgetActor.queueForget(context, now);
        });
        return new Response(null, { status: 202 });
      case "GET /channel":
        return this.channel(request, context);
      case "GET /placement": {
        // A codespace is always within reach: asleep, a start wakes it.
        const online =
          context.entity.kind === "codespace" || LinkOps.online(context);
        // Read after it: a silent socket found there is closed, and its leaving written.
        const { name, leftAt } = context.entity;
        const placement: RunnerQueue.Placement = {
          online,
          gone: online || leftAt === null ? null : { name, at: leftAt },
          room: Math.max(
            0,
            context.entity.capacity -
              JobsSql.busy(context.sql) -
              JobsSql.countWaiting(context.sql, context.entity.capacity),
          ),
          cannotStart: StandingBy.cannotStart(context),
        };
        return json(placement);
      }
      case "GET /socket":
        return this.socket(request, context);
      case "GET /door/:id":
        if (
          context.entity.revokedAt !== null ||
          RunnerQueue.isCloud(context.entity.kind)
        )
          return notFound();
        return this.doors.answer(params.id ?? "");
      case "POST /jobs/take": {
        // The size of the container asking, when it says (GITHOST_SIZE): a start asking another waits
        // for one of its size (jobs-ops.ts `resizing`).
        const body: unknown =
          request.headers.get("Content-Type")?.includes("json") === true
            ? await readObject(request)
            : undefined;
        const asked: unknown = Reflect.get(Object(body), "size");
        const size = isAgentSize(asked) ? asked : undefined;
        RunnerSql.asked(context.sql, now);
        this.askedAt = now;
        // A githostd asking for work is a container that's up: one whose boot's answer was lost, and whose
        // machine was last told gone, is Starting again, so its reports count (machine-ops.ts noteReport).
        if (MachineOps.isDown(context.entity.machineState))
          await MachineOps.noteAsked(context, now);
        // Before the transaction: a silent socket found here is closed, and its leaving written.
        const connected = LinkOps.online(context, now);
        return json(
          storage.transactionSync(() => {
            // It asked for work, so its container is up: the boot is settled.
            BootSql.settle(context.sql);
            CodespaceOps.isUp(context, now);
            // What its person's Account asked it to keep goes first, and once: it's cleared as it's handed.
            const keep = CodespaceSql.selectKeep(context.sql);
            // Its person's own start waits at their Account until a save before a delete is over, so its machine does
            // only that. One that took a keep never asks again: this is another, whose end before went unheard.
            if (keep !== undefined)
              CodespaceSql.setKeeping(context.sql, "downloads" in keep);
            else CodespaceSql.notKeeping(context.sql);
            const taken =
              keep !== undefined
                ? { job: keep }
                : JobsOps.take(context, now, connected, size);
            // It came up only to end that: what else waits is asked about now.
            if (
              taken.job !== null &&
              taken.job.kind !== "keep" &&
              JobsOps.ENDS.has(taken.job.kind) &&
              BootSql.isEndsOnly(context.sql)
            )
              CodespaceOps.ready(context, now);
            const standing = StandingBy.standing(context);
            return {
              ...taken,
              ...(standing === undefined ? {} : { standing_by: standing }),
              ...(HeldOps.waitsForRoom(context, true)
                ? { wants_room: true }
                : {}),
            };
          }),
        );
      }
      case "POST /jobs/:jobId/stands": {
        const body = Parse.parseStands(await readObject(request));
        const c = opened?.claims;
        if (c?.kind !== "service" || c.acting.kind !== "for") return notFound();
        const agentId = c.acting.id;
        const found = storage.transactionSync(() =>
          JobsOps.stands(context, params.jobId ?? "", agentId, body, now),
        );
        if (!found) return notFound();
        LinkOps.offer(context, Date.now());
        return noContent();
      }
      case "POST /jobs/:jobId/ack": {
        const result = Parse.parseResult(await readObject(request));
        const jobId = params.jobId ?? "";
        const answer = storage.transactionSync(() =>
          JobsOps.ack(context, jobId, result, now),
        );
        LinkOps.offer(context, Date.now());
        return json(answer);
      }
      case "PUT /sessions/:sessionId/state": {
        const body = Parse.parseState(await readObject(request));
        const sessionId = params.sessionId ?? "";
        const out = storage.transactionSync(() =>
          body.cut !== undefined &&
          (body.cut !== "credential" || context.entity.kind === "codespace")
            ? CutOps.stopped(
                context,
                sessionId,
                body.cut,
                now,
                body.after_turn === true,
              )
            : SessionsOps.sessionState(context, sessionId, body, now),
        );
        if (!out.found) return notFound();
        if (out.moved !== undefined) LinkOps.offer(context, Date.now());
        return noContent();
      }
      case "GET /sessions/:sessionId/state": {
        const s = SessionsSql.selectSession(
          context.sql,
          params.sessionId ?? "",
        );
        return s === undefined ? notFound() : json({ state: s.state });
      }
      case "GET /sessions/:sessionId/agent": {
        const s = SessionsSql.selectSession(
          context.sql,
          params.sessionId ?? "",
        );
        return s === undefined ? notFound() : json({ agentId: s.agentId });
      }
      case "POST /report": {
        const report = Parse.parseReport(await readObject(request));
        const room = context.entity.capacity;
        const couldNot = StandingBy.cannotStart(context) !== null;
        const out = storage.transactionSync(() =>
          SessionsOps.reconcile(context, report, now),
        );
        const chose =
          report.standing_by !== undefined &&
          StandingBy.choose(context, report.standing_by);
        // A session that moved, more room (the computer's own number went up), or what stopped every start
        // there put right, may let a job go.
        if (
          out.moved.length > 0 ||
          context.entity.capacity > room ||
          (couldNot && StandingBy.cannotStart(context) === null)
        )
          LinkOps.offer(context, Date.now());
        if (RunnerQueue.isCloud(context.entity.kind)) {
          if (await MachineOps.noteReport(context, report, now, chose)) {
            storage.transactionSync(() => CodespaceOps.ready(context, now));
            LinkOps.offer(context, Date.now());
          }
          await BootActor.renewPlace(context, now);
        }
        if (report.disk_free !== undefined)
          await DiskOps.noteFree(
            context,
            report.disk_free,
            report.disk_total,
            report.disk_largest,
            now,
          );
        // A codespace's go to its person's Account instead (machine-ops.ts foldersMoved).
        if (
          context.entity.kind === "local" &&
          report.agent_folders !== undefined &&
          report.added_by !== undefined
        )
          RunnerSql.setFolders(
            context.sql,
            report.added_by,
            report.agent_folders,
          );
        const stopping = WorkflowsOps.toStop(context, report);
        const standing = StandingBy.standing(context);
        return json({
          ...out.answer,
          ...(stopping.length === 0 ? {} : { stop_workflows: stopping }),
          ...(HeldOps.waitsForRoom(context, true) ? { wants_room: true } : {}),
          ...(standing === undefined
            ? {}
            : {
                standing_by: standing,
                held: JobsSql.selectHeldStarts(context.sql).map((j) => j.login),
              }),
        });
      }
      case "POST /limit/lifted":
        storage.transactionSync(() => LimitOps.lifted(context, now));
        return noContent();
      case "POST /ran": {
        const ran = Parse.parseRan(
          Reflect.get(await readObject(request), "ran"),
        );
        const machine = Minutes.machineOf(context.entity);
        if (
          machine !== undefined &&
          !CodespaceSql.isUncharged(context.sql, ran.start)
        )
          await context.ports.chargeMinutes(
            context.entity.ownerId,
            Minutes.minutesCharge(context.entity.runnerId, machine, ran, false),
          );
        return noContent();
      }
      case "POST /unsaved": {
        const body = Parse.parseUnsaved(await readObject(request));
        const { kind: machine, ownerId, runnerId } = context.entity;
        if (machine !== "codespace")
          throw new HttpError({
            status: 400,
            message: "Only a codespace's disk is saved",
          });
        // Not kept here: one that isn't sent is an error, and the engine says it again.
        await context.ports.sendMachine({
          kind: "runner/codespace-unsaved",
          ownerId,
          runner: runnerId,
          ...body,
        });
        return noContent();
      }
      case "POST /ended": {
        const { cut, failed, crash, ran } = Parse.parseEnded(
          await readObject(request),
        );
        // Its minutes first: a charge that fails answers an error, and the engine tells it again,
        // charged once by its key, before anything here moves.
        const machine = Minutes.machineOf(context.entity);
        if (
          ran !== undefined &&
          machine !== undefined &&
          !CodespaceSql.isUncharged(context.sql, ran.start)
        )
          await context.ports.chargeMinutes(
            context.entity.ownerId,
            Minutes.minutesCharge(context.entity.runnerId, machine, ran, true),
          );
        const { first, moved } = storage.transactionSync(() => {
          // A container's githostd is gone with it, and so is any job it had taken and not answered:
          // offered again now, with a container booted to take it, rather than left until SILENT_MS
          // fails it ("took it and never answered") and its session is left refused. Once for each
          // container: an end told again must not free what the next container has taken since.
          // The next container's wait to be asked for its work starts now, not when the lease lapsed:
          // the end is heard up to SILENT_BUSY_MS after, and it gets its own GIVE_UP_MS to boot.
          const first =
            RunnerQueue.isCloud(context.entity.kind) &&
            ran !== undefined &&
            RunnerSql.endedFirst(context.sql, ran.start);
          if (first) CodespaceSql.endKeeping(context.sql, ran.start);
          if (
            first &&
            // A job it was held back from (another size, jobs-ops.ts `resizing`) was never taken, so
            // it isn't released, but it waits all the same: the next container is booted for it too.
            (JobsOps.releaseHeld(context, now) > 0 ||
              JobsSql.anyQueued(context.sql, now))
          ) {
            BootSql.settle(context.sql);
            BootActor.queueAsk(context, now);
          }
          const moved = [
            // Before the reconcile, which would put them to sleep as if they'd finished.
            ...(cut === undefined
              ? ran === undefined
                ? []
                : LimitOps.stopped(context, now)
              : CutOps.cutOff(context, cut, now)),
            // A container's githostd always has the plugin: what it last said stands.
            ...SessionsOps.reconcile(
              context,
              {
                sessions: [],
                folders: [],
                budgets: context.entity.budgets ?? true,
                conditions: context.entity.conditions,
              },
              now,
            ).moved,
          ];
          return { first, moved };
        });
        // Only the first time: an end told again must not close the next container's wait.
        if (first) LinkOps.hangUp(context);
        if (moved.length > 0) LinkOps.offer(context, Date.now());
        if (RunnerQueue.isCloud(context.entity.kind)) {
          let again = false;
          if (first && ran !== undefined && context.entity.kind === "codespace")
            again = await CodespaceOps.ended(
              context,
              { ran, crash, failed: failed === true },
              now,
            );
          else await MachineOps.noteGone(context, failed === true, now);
          await BootActor.givePlaceBack(context);
          // Last, both: its next start asks for a place of its own, and is told after its end.
          CodespaceOps.isOff(context, now);
          if (again) CodespaceOps.again(context);
        }
        return noContent();
      }
      default:
        return notFound();
    }
  }

  /** `POST /`: the owner registers the runner; the body must name this object. */
  async construct(
    request: Request,
    opened: OpenedClaims | undefined,
  ): Promise<Response> {
    const def = Parse.parseDef(await readObject(request));
    if (
      !isNamed(
        this.env.RunnerQueueDomain,
        this.ctx.id,
        RunnerQueue.objectName(def),
      )
    )
      throw new HttpError({
        status: 400,
        type: "wrong-runner",
        message: "The body names another runner.",
      });
    if (!this.actsForOwner(opened, def)) return notFound();
    this.schema.build();
    const sql = this.ctx.storage.sql;
    const made = this.ctx.storage.transactionSync(() =>
      RunnerSql.insert(sql, def, Date.now()),
    );
    if (made === undefined)
      throw new HttpError({
        status: 409,
        type: "constructed",
        message: "This runner is already registered.",
      });
    this.initContext();
    return json(made, 201);
  }

  /**
   * `PUT /codespace`: a person's own, as their Account has it, made here the first time. The body must
   * name this object, and the seal act for the person it names.
   */
  async codespace(
    opened: OpenedClaims | undefined,
    body: Record<string, unknown>,
  ): Promise<Response> {
    const def = Parse.parseCodespace(body);
    if (
      !isNamed(
        this.env.RunnerQueueDomain,
        this.ctx.id,
        RunnerQueue.objectName(def),
      )
    )
      throw new HttpError({
        status: 400,
        type: "wrong-runner",
        message: "The body names another runner.",
      });
    if (!this.actsForOwner(opened, def)) return notFound();
    this.schema.build();
    const { sql } = this.ctx.storage;
    // Told before it's kept: a machine that didn't hear leaves the old limit here, so auth's next try tells it.
    const now = this.initContext();
    if (now !== undefined && !(await CodespaceOps.idleTold(now, def)))
      throw new HttpError({
        status: 503,
        type: "unavailable",
        message: "The codespace's machine didn't take its new idle limit",
      });
    this.ctx.storage.transactionSync(() => {
      RunnerSql.insert(
        sql,
        { ...def, ownerType: "User", kind: "codespace" },
        Date.now(),
      );
      const row = RunnerSql.select(sql);
      if (row?.kind !== "codespace" || row.ownerId !== def.ownerId)
        return notFound();
      if (row.revokedAt !== null)
        throw new HttpError({
          status: 409,
          type: "revoked",
          message: "This codespace was deleted",
        });
      if (row.size !== def.size) RunnerSql.setSize(sql, def.size);
      if (def.image !== undefined && row.image !== def.image)
        RunnerSql.setImage(sql, def.image);
      CodespaceSql.putSettings(
        sql,
        { idleMinutes: def.idleMinutes, displayName: def.displayName },
        def.standing,
      );
    });
    const context = this.initContext();
    if (context === undefined) return notFound();
    CodespaceOps.setLocked(context, def.locked, def.shut ?? null, Date.now());
    // Before the start, which their month's limit can refuse: what they chose stands all the same.
    const standing = CodespaceOps.press(
      context,
      def.standing,
      def.press,
      def.letGo === true,
      Date.now(),
    );
    if (def.start) await CodespaceOps.start(context);
    return json(standing);
  }

  /**
   * A download of what this retired agent's machine couldn't save, or of what only this codespace had, or its deletion:
   * the engine's (1 call). No name: all of them. A codespace's are for its person's own Account to ask for, and a retired
   * agent's for the agent's.
   */
  private async left(
    context: Ctx.Context,
    opened: OpenedClaims | undefined,
    name: string | undefined,
    what: "read" | "drop",
  ): Promise<Response> {
    const { ownerId, runnerId, kind } = context.entity;
    const user = userOf(context);
    if (
      !RunnerQueue.isCloud(kind) ||
      !this.actsForUser(opened, context.entity) ||
      user === undefined ||
      (name !== undefined && !Inbound.LEFT_NAME.test(name))
    )
      throw noLeft();
    const { ports } = context;
    const runner = { runnerId, ownerId, ...user };
    if (what === "drop") return await ports.dropLeft(runner, name);
    if (name === undefined) throw noLeft();
    return await ports.left(runner, name);
  }

  /**
   * A person in this runner's agent's machine (program#394): auth decided they may, and acts for the agent.
   * A `container` runner's, for its own agent, carried to its container. A person's own computer's, through
   * its runner's own connection, for that person alone (link/computer-door.ts).
   */
  async machine(
    request: Request,
    context: Ctx.Context,
    opened: OpenedClaims | undefined,
    op: string,
  ): Promise<Response> {
    const row = context.entity;
    const claims = opened?.claims;
    if (row.kind === "codespace") {
      const by = request.headers.get("x-githost-by");
      if (row.revokedAt !== null || !CodespaceOps.isItsPerson(row, opened, by))
        return notFound();
      const now = Date.now();
      // Auth says when nobody pressed it: their access ended, and what was there is kept.
      const pressed = request.headers.get("x-githost-shut") !== "access-ended";
      if (
        op === "down" &&
        !(await CodespaceOps.stopping(context, now, pressed))
      )
        return json({ stopping: false });
      const answer = await this.carried(context, row.ownerId, op, request);
      // It goes on, so nothing there is held; their Account asks again.
      if (op === "down") {
        if (answer.ok) await CodespaceOps.stopHeard(context, answer);
        else CodespaceOps.notStopped(context, now, pressed);
      }
      return answer;
    }
    if (
      opened?.iss !== "auth" ||
      claims?.kind !== "service" ||
      claims.acting.kind !== "for" ||
      row.revokedAt !== null
    )
      return notFound();
    // A person's own computer: its machine door through its runner's own connection, for that person alone.
    // auth's seal acts for the agent whose page asked, not the person: what holds here is the person, auth's
    // `x-githost-by`, being the one the computer is theirs (ComputerDoor.open). The door reaches the computer
    // as githost-runner's user, which is theirs whichever of their agents is opened, so the agent isn't
    // checked against this computer's sessions.
    if (row.kind !== "container") {
      if (!MachineDoor.isMachineOp(op)) return notFound();
      return await ComputerDoor.open(
        context,
        this.doors,
        op,
        request,
        request.headers.get("x-githost-by"),
      );
    }
    if (row.agentId === null || claims.acting.id !== row.agentId)
      return notFound();
    return await this.carried(context, row.agentId, op, request);
  }

  /** A call into its machine, under the seal for `user`: its agent, or its codespace's person (1 call). */
  async carried(
    context: Ctx.Context,
    user: number,
    op: string,
    request: Request,
  ): Promise<Response> {
    const answer = await context.ports.machine(
      { runnerId: context.entity.runnerId, user },
      op,
      request,
    );
    // Whoever is in it hears when the month's limit stops it, on what they ask for anyway.
    const limitedAt = BootSql.selectLimitedAt(context.sql);
    if (limitedAt === null || answer.status === 101) return answer;
    const said = new Response(answer.body, answer);
    said.headers.set("x-limited-at", String(limitedAt));
    return said;
  }

  /**
   * A `container` runner's queue, made with its first job: auth chose the runner at its owner and
   * says whose it is. Nothing when the queue exists, or the job isn't for a container. Anyone else
   * naming one changes nothing, and is answered as for any queue that isn't there.
   */
  constructContainer(
    opened: OpenedClaims | undefined,
    body: RunnerQueue.EnqueueBody,
  ): void {
    const made = body.container;
    if (made === undefined || opened?.iss !== "auth" || !isService(opened))
      return;
    if (
      !isNamed(
        this.env.RunnerQueueDomain,
        this.ctx.id,
        RunnerQueue.objectName(made),
      )
    )
      throw new HttpError({
        status: 400,
        type: "wrong-runner",
        message: "The body names another runner.",
      });
    this.schema.build();
    const { sql } = this.ctx.storage;
    this.ctx.storage.transactionSync(() => {
      const inserted = RunnerSql.insert(
        sql,
        {
          runnerId: made.runnerId,
          ownerId: body.ownerId,
          ownerType: made.ownerType,
          name: made.name,
          kind: "container",
          capacity: 1,
          agentId: body.agentId,
          size: atLeast(made.size, made.sizeAtLeast),
          image: made.image,
          base: made.base,
        },
        Date.now(),
      );
      // A size or image asked of a container that has one: its next start is that. Only the row's own
      // agent's start may change it, so another's job (refused later) changes nothing. A size it needs
      // at least (its devcontainer's) raises what it has, and never lowers it.
      const row = inserted === undefined ? RunnerSql.select(sql) : undefined;
      if (row !== undefined && row.agentId === body.agentId) {
        const size = atLeast(
          made.size ?? row.size ?? undefined,
          made.sizeAtLeast,
        );
        if (size !== undefined && size !== row.size)
          RunnerSql.setSize(sql, size);
        if (made.image !== undefined) RunnerSql.setImage(sql, made.image);
        if (made.base !== undefined) RunnerSql.setBase(sql, made.base);
      }
    });
  }

  /**
   * The owner, or 404: the person on the row, or an owner of the org on the row (one read of its
   * Tenant). Never an agent, even its owner's: a runner runs its owner's agents' sessions, so only
   * the person registers, sizes or revokes it, as auth's runner routes hold. The runner itself may
   * revoke only its own queue, on its seal, as it removes itself (requireRunner).
   */
  async requireOwner(
    opened: OpenedClaims | undefined,
    ownerId: number,
    ownerType: "User" | "Organization",
  ): Promise<void> {
    const c = opened?.claims;
    this.ports ??= portsFromEnv(this.env);
    const ports = this.ports;
    if (c?.kind === "user") {
      if (
        ownerType === "User"
          ? c.id === ownerId
          : (await ports.orgOwners(ownerId, [c.id])).includes(c.id)
      )
        return;
    }
    notFound();
  }

  /**
   * POST /org-removed: the organization whose computer or agent's container this is, is removed for good
   * (githost/githost#862). It stays until the engine has deleted its disk, which nothing else would ask for once
   * this is gone, and until every session's last word is sent: an agent of somebody else's may have worked here.
   */
  private async goWithOrg(
    context: Ctx.Context,
    body: Record<string, unknown>,
  ): Promise<RunnerQueue.OrgRemovedAnswer> {
    const told = OrgRemoved.read(body);
    const { ownerId, kind, revokedAt } = context.entity;
    if (ownerId !== told.org) return { answer: "not-its" };
    const mark = await OrgRemoved.markOf(this.env, told.org);
    OrgRemoved.requireOver(
      RunnerQueue.objectName(context.entity),
      told,
      mark,
      Date.now(),
    );
    // The deletion removes each computer, and asks again until its queue has heard.
    if (kind !== "container" && revokedAt === null)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: "the organization's deletion hasn't removed this computer yet",
      });
    if (!(await ForgetActor.forgetNow(context, {}))) return { answer: "going" };
    if (OutboxSql.selectUnsent(context.sql, 1).length > 0)
      return { answer: "going" };
    this.context = undefined;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schema.forget();
    return { answer: "gone" };
  }

  /** Whether a service seal is auth's acting for `row`'s owner. */
  actsForOwner(
    opened: OpenedClaims | undefined,
    row: Pick<RunnerQueue.Def, "ownerId">,
  ): boolean {
    return this.actsFor(opened, row.ownerId);
  }

  /** Whether it's auth's acting for whoever a cloud machine is for: its one agent, or its codespace's person. */
  actsForUser(
    opened: OpenedClaims | undefined,
    row: Pick<RunnerQueue.Val, "kind" | "agentId" | "ownerId">,
  ): boolean {
    return this.actsFor(
      opened,
      row.kind === "container" ? row.agentId : row.ownerId,
    );
  }

  private actsFor(
    opened: OpenedClaims | undefined,
    id: number | null,
  ): boolean {
    const c = opened?.claims;
    return (
      opened?.iss === "auth" &&
      c?.kind === "service" &&
      c.acting.kind === "for" &&
      c.acting.id === id
    );
  }

  /**
   * The runner: its seal names this runner and the owner on the row (the notebook's conditions;
   * aud was checked when the claims were read). A revoked runner may still read its view, and
   * nothing else.
   */
  requireRunner(opened: OpenedClaims | undefined, live: boolean): void {
    const c = opened?.claims;
    const row = this.context?.entity;
    if (
      c?.kind !== "runner" ||
      row === undefined ||
      c.runner !== row.runnerId ||
      c.owner !== row.ownerId
    )
      throw new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "This seal is for another runner",
      });
    if (live && row.revokedAt !== null)
      throw new HttpError({
        status: 403,
        type: "revoked",
        message: "This runner was removed",
      });
  }

  /**
   * What the agents' folders hold, for the person who added the computer and nobody else: it names their files. An
   * organization's other owners see the computer, and a narrowed token of that person's reads it, without them.
   */
  foldersFor(
    opened: OpenedClaims | undefined,
    context: Ctx.Context,
  ): AgentFolders | undefined {
    const c = opened?.claims;
    return c?.kind === "user" && actsAsPerson(c)
      ? RunnerSql.selectFoldersFor(context.sql, c.id)
      : undefined;
  }

  view(context: Ctx.Context): RunnerQueue.ViewAnswer {
    const sql = context.sql;
    // Asked first: a silent socket found here is closed, and the row then says when it left.
    const online = LinkOps.online(context);
    // Those their person's Stop holds in a codespace. A computer's wait for it to be back.
    const held = new Set(
      context.entity.kind === "codespace"
        ? JobsSql.selectHeldStarts(sql).map((j) => j.session)
        : [],
    );
    return {
      runner: LinkOps.withPing(context, context.entity),
      sessions: SessionsSql.selectLive(sql).map((s) => ({
        ...SessionsSql.view(s),
        held: held.has(s.id),
      })),
      folders: context.heard?.folders ?? SessionsSql.selectFolders(sql),
      jobs: JobsSql.selectRecent(sql, 20).map(JobsSql.stored),
      openJobs: JobsSql.countToDo(sql, Date.now(), JobsOps.endsOnly(context)),
      // What it's to keep isn't lost because a month ran out: nothing stops it for that.
      limitedAt: CodespaceSql.isKeeping(sql)
        ? null
        : BootSql.selectLimitedAt(sql),
      jobsPrunedBefore: JobsSql.selectPrunedBefore(sql),
      askedAt: this.askedAt ?? context.entity.askedAt,
      online,
      workflowRepos: WorkflowsSql.selectRepos(sql),
    };
  }

  /** `GET /channel`: accept the runner's socket and hibernate; say at once if work is ready. */
  channel(request: Request, context: Ctx.Context): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      throw new HttpError({
        status: 426,
        type: "upgrade",
        message: "The channel is a WebSocket",
      });
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    const queued = JobsSql.countQueued(
      context.sql,
      Date.now(),
      JobsOps.endsOnly(context),
    );
    if (queued > 0) {
      const frame: RunnerQueue.ChannelFrame = { kind: "ready", queued };
      server.send(JSON.stringify(frame));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * `GET /socket`: a self-hosted runner's own socket (link-ops.ts), handed its jobs as they're ready.
   * A container's githostd takes over HTTP instead: its liveness is its Container's. A removed
   * runner's is refused 403, as requireRunner refuses it at the edge, here too since connecting hands
   * it what it held: it's never accepted, so it's handed nothing.
   */
  socket(request: Request, context: Ctx.Context): Response {
    if (context.entity.revokedAt !== null)
      throw new HttpError({
        status: 403,
        type: "revoked",
        message: "This runner was removed",
      });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      throw new HttpError({
        status: 426,
        type: "upgrade",
        message: "The socket is a WebSocket",
      });
    if (RunnerQueue.isCloud(context.entity.kind))
      throw new HttpError({
        status: 409,
        type: "container",
        message: "A container takes its jobs over HTTP",
      });
    const pair = new WebSocketPair();
    const client = pair[0];
    LinkOps.accept(context, pair[1], Date.now());
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Nothing the runner says on a socket matters: a ping is answered by the runtime. */
  override webSocketMessage(): void {}

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    answerClose(ws, code);
    await this.socketGone(ws, code, reason);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.socketGone(ws, 1006, "error");
  }

  async socketGone(ws: WebSocket, code: number, reason: string): Promise<void> {
    const context = this.initContext();
    if (context === undefined) return;
    try {
      LinkOps.closed(context, ws, code, reason, Date.now());
    } finally {
      await this.schedule(context);
    }
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(RunnerQueueDomain);

export { MIGRATIONS, POLICIES, RunnerQueueDomain };
