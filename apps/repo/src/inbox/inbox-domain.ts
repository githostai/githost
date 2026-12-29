// The Inbox Domain's Durable Object (backend-domain): one principal's notifications, `i<accountId>`.
// Its routes are inbox-routes.ts, and that
// table drives the edge.
//
// The edge, in order: read the claims once (addressed to this object); match the route in
// INBOX_ROUTES and check the claims against its `accepts`; an Inbox not constructed answers 404 to
// everything but `POST /` and `DELETE /`; an agent's seal is checked fresh against its home Tenant;
// principal claims must be the owner's (but for `POST /messages`, which is to the owner); dispatch by
// the row's aspect and "METHOD path"; errors become responses; an unread body is drained; the
// `finally` arms the alarm from the actor queue.
//
// Request routes make no outside call but the device test: settling, waking and pushing run on the
// actor queue behind their aspects' marks (inbox-actor.ts), and the alarm drains it within 10
// subrequests by declared cost. The agents' channel is a Hibernatable WebSocket: the Inbox holds no
// memory per waiting agent, and settle sends "ready" frames to the sockets it reads back from the
// runtime.
//
// Interleaving
// - await getAuthClaims (crypto.subtle.verify): not storage, so the input gate opens and other
//   requests (and the alarm) may run. After it, initContext re-reads the entity.
// - await requireFreshGrant: for an agent, one read of its grant version at its home Tenant. After
//   it, initContext re-reads the entity.
// - await testDevice's send: the device is re-read after it, by id, before its outcome is written.
// - The alarm's receivers: see each (slots-ops.ts, wake-ops.ts, push-ops.ts).
// - Every write is one transactionSync, so nothing interleaves inside a write.
//
// Unasked calls: none. The channel hibernates; a message on it is a ping, and its close is written here.
//
// Access ends: with the take that opened the channel, within its wait (WAIT_MAX_S, under a minute). The next take is
// a request of its own, and is refused.
import { failureLine } from "@githost/lib/failure-line";
import { countItems } from "@githost/lib/row-meter-part";
import { DurableObject } from "cloudflare:workers";
import type {
  AlarmInvocationInfo,
  DurableObjectState,
  WebSocket,
} from "@cloudflare/workers-types";
import { ALARM_BUDGETS } from "../routes.ts";
import type { Env } from "../cloudflare.ts";
import {
  checkGrantVersion,
  getAuthClaims,
  importIssuerKeys,
  stoppedRefusal,
  viaOf,
  type Principal as ClaimsPrincipal,
  type OpenedClaims,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import { FRONTS } from "@githost/lib/route-table";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { type Migration, Schema } from "@githost/lib/migrate";
import * as Inbound from "@githost/lib/inbound";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import { actingAgent, matchRoute, requireAccepted } from "../route-guard.ts";
import {
  contract,
  intParam,
  isInt,
  isObject,
  isStr,
  limitParam,
  readObject,
  type Json,
} from "../tenant/tenant-parse.ts";
import { agentEnded } from "../tenant/reach/agent-standing.ts";
import * as BlockedOps from "./blocked/blocked-ops.ts";
import * as PutAwayOps from "./blocked/put-away-ops.ts";
import * as UnheardSql from "./blocked/unheard-sql.ts";
import * as ChainSql from "./chain/chain-sql.ts";
import * as GoneSql from "./gone/gone-sql.ts";
import * as HandoffOps from "./heir/handoff-ops.ts";
import * as HeirOps from "./heir/heir-ops.ts";
import * as InboxActor from "./inbox-actor.ts";
import type * as Ctx from "./inbox-context.ts";
import { answerClose, openSockets } from "../sockets.ts";
import { REASON_NAMES, isReason } from "@githost/github-shapes/notifications";
import { deliveryOf, isIdList } from "./inbox-json.ts";
import { portsFromEnv } from "./inbox-ports.ts";
import { INBOX_ROUTES, STATS_PURPOSE } from "./inbox-routes.ts";
import * as InboxSql from "./inbox-sql.ts";
import { readableAmong } from "./readable-ops.ts";
import { keyInScope, reaches, scopeOf, withheldBy } from "./inbox-scope.ts";
import * as Inbox from "./inbox.ts";
import * as InvolvedSql from "./involved/involved-sql.ts";
import * as MutesOps from "./mutes/mutes-ops.ts";
import * as MutesSql from "./mutes/mutes-sql.ts";
import * as PushOps from "./push/push-ops.ts";
import * as PushSql from "./push/push-sql.ts";
import * as RetentionSql from "./retention/retention-sql.ts";
import * as Handed from "./slots/handed.ts";
import * as SlotsOps from "./slots/slots-ops.ts";
import * as ReadyOps from "./slots/ready-ops.ts";
import { ASK_KINDS, isAskKind } from "./slots/asks.ts";
import * as AsksSql from "./asks/asks-sql.ts";
import * as SlotsSql from "./slots/slots-sql.ts";
import * as StreamOps from "./stream/stream-ops.ts";
import * as StreamSql from "./stream/stream-sql.ts";
import * as ThreadsNamed from "./threads/threads-named.ts";
import * as ThreadsOps from "./threads/threads-ops.ts";
import * as ThreadsSql from "./threads/threads-sql.ts";
import * as WakeOps from "./wake/wake-ops.ts";
import * as WordOps from "./wake/word-ops.ts";
import * as InboxTimelineSql from "./timeline/timeline-sql.ts";
import * as InboxMentionsSql from "./mentions/mentions-sql.ts";
import * as HeldOps from "./held/held-ops.ts";
import * as WakeSql from "./wake/wake-sql.ts";
import * as SubscriptionsSql from "./subscriptions/subscriptions-sql.ts";
import * as WatchesSql from "./watches/watches-sql.ts";
import { meterRows } from "@githost/lib/row-meter";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";
import { noteSlowWrites } from "@githost/lib/slow-writes";
import {
  FOUND_RETRIES,
  reads,
  requestReads,
  type Reads,
} from "@githost/directory/d1";
import { TELL_STUCK_COST, tellStuck } from "@githost/directory/stuck";

/** How long a watch that answers once counts as waiting, as an unanswered mention does (tenant/waiting). */
const WAITS_MS = 24 * 3600_000;
/** The newest such watches looked at. */
const MAX_WAITS = 5;
/** Every aspect's migrations, in the order they apply. A new aspect adds its spread here. */
const MIGRATIONS: readonly Migration[] = [
  ...QueueSql.migrations,
  ...InboxSql.migrations,
  ...ThreadsSql.migrations,
  ...SlotsSql.migrations,
  ...AsksSql.migrations,
  ...WakeSql.migrations,
  ...WatchesSql.migrations,
  ...SubscriptionsSql.migrations,
  ...InvolvedSql.migrations,
  ...MutesSql.migrations,
  ...PushSql.migrations,
  ...RetentionSql.migrations,
  ...StreamSql.migrations,
  ...ChainSql.migrations,
  ...InboxTimelineSql.migrations,
  ...InboxMentionsSql.migrations,
  // Last: it corrects what the slots' and the wake's tables hold.
  ...GoneSql.migrations,
  ...UnheardSql.migrations,
];

/** Who sends a message: the principal, and the program a person sent it through (githost#112). */
const senderOf = (principal: ClaimsPrincipal): Inbox.Sender => ({
  kind: principal.kind,
  id: principal.id,
  login: principal.login,
  owner: principal.owner,
  chain: principal.chain,
  session: principal.session,
  via: viaOf(principal),
});

/** The one request a stopped agent may make here beside a read, and only as held-ops.ts allows. */
const heldRoute = (method: string, path: string): boolean =>
  method === "POST" && path === "/messages";

/** A page of a list. */
const PAGE = 100;
/** The threads a page holds when the caller names no limit, as GitHub's notifications. */
const THREADS_PAGE = 50;
/** `limit` on GET /threads: THREADS_PAGE when absent, at most PAGE. */
function threadsLimit(url: URL): number {
  const n = intParam(url, "limit", THREADS_PAGE);
  return n >= 1 && n <= PAGE ? n : contract("limit must be 1–" + String(PAGE));
}
/** A device's id, as the caller names it (web: a hash of the endpoint). */
const DEVICE_ID = /^[A-Za-z0-9._~-]{1,128}$/;
/**
 * A read marker's name, as main took it: 1 to 300 characters, slashes included (web's project
 * overview marks `record:<repoId>/<project>`), and no control characters. One path segment, its
 * slashes encoded; the route decodes it.
 */
const THING = /^[^\p{Cc}]{1,300}$/u;
/** A message's id, as ThreadsOps.message makes it: hex. */
const MESSAGE_ID = /^[0-9a-f]{1,64}$/;

/**
 * The account's own writes that take its full credential (a session, or a full-access token),
 * never a fine-grained one, as main's fineGrainedWrite refused every user-level write: a message,
 * a mute, a mark, and a push device.
 */
const FULL_CREDENTIAL: ReadonlySet<string> = new Set([
  "POST /messages",
  "GET /messages/:messageId",
  "POST /marks/:thing",
  "POST /visit",
  "PUT /mutes/:kind/:key",
  "DELETE /mutes/:kind/:key",
  "PUT /devices/:deviceId",
  "PATCH /devices/:deviceId",
  "DELETE /devices/:deviceId",
  "POST /devices/:deviceId/test",
]);

/** A mute's label is its thread's title, so it's shown only to who may see every kind of line there. */
const muteShown = (
  scope: Inbox.Scope | null,
  m: Pick<Inbox.Mute, "kind" | "repoId">,
): boolean =>
  reaches(scope, m.repoId) &&
  (scope === null || m.kind === "repo" || scope.lacks.length === 0);

/** Lists of titles and text whose rows don't say what they'd ask for: nothing narrowed reads them. */
const WHOLE: ReadonlySet<string> = new Set(["GET /involved", "GET /open-work"]);

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const noContent = (): Response => new Response(null, { status: 204 });

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * The principal the claims name: a bare seal, or the seal a service claim acts on (a front's call
 * for its caller). Undefined for a service acting for no one's seal, or no claims.
 */
function principalOf(
  opened: OpenedClaims | undefined,
): ClaimsPrincipal | undefined {
  const c = opened?.claims;
  const sealed =
    c?.kind === "service" && c.acting.kind === "on" ? c.acting.claims : c;
  return sealed !== undefined &&
    (sealed.kind === "user" || sealed.kind === "agent")
    ? sealed
    : undefined;
}

/** A path parameter matched by `pattern`, or 404 (a malformed id names nothing). */
function idParam(
  params: Readonly<Record<string, string>>,
  name: string,
  pattern: RegExp,
): string {
  const v = params[name] ?? "";
  return pattern.test(v) ? v : notFound();
}

/** A numeric path parameter, or 404. */
function numParam(
  params: Readonly<Record<string, string>>,
  name: string,
): number {
  const v = params[name] ?? "";
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 && String(n) === v ? n : notFound();
}

/** `?name=true` (or 1): a flag. */
function flagParam(url: URL, name: string): boolean {
  const v = url.searchParams.get(name);
  return v === "true" || v === "1";
}

/** `?place=`: repository or account, else 400; undefined when absent. */
function placeParam(url: URL): Inbox.ThreadPlace | undefined {
  const v = url.searchParams.get("place");
  if (v === null || v === "") return undefined;
  return v === "repository" || v === "account"
    ? v
    : contract("place is repository or account");
}

/** `?reason=`: one of the inbox's, or undefined when absent. */
function reasonParam(url: URL): Inbox.Reason | undefined {
  const v = url.searchParams.get("reason");
  if (v === null || v === "") return undefined;
  return isReason(v)
    ? v
    : contract("reason is one of " + REASON_NAMES.join(", "));
}

/** `?kinds=`: the ask kinds a /ready read keeps, comma-separated; null when absent. */
function askKindsParam(url: URL): ReadonlySet<Inbox.AskKind> | null {
  const v = url.searchParams.get("kinds");
  if (v === null || v === "") return null;
  const kinds = v.split(",");
  const known = kinds.filter(isAskKind);
  if (known.length !== kinds.length)
    return contract("kinds are among failed, " + ASK_KINDS.join(", "));
  return new Set(known);
}

/** `?on=`: the issues and pull requests an /asked read is about, `<repoId>.<type>.<number>`, commas between. */
function askedOnParam(url: URL): Inbox.AskedOn[] {
  const on = (url.searchParams.get("on") ?? "")
    .split(",")
    .filter((v) => v !== "");
  if (on.length > Inbox.MAX_ASKED)
    return contract("on names at most " + String(Inbox.MAX_ASKED));
  return on.map((v) => {
    const m = /^(\d{1,15})\.(Issue|PullRequest)\.(\d{1,15})$/.exec(v);
    return m === null
      ? contract("on is <repoId>.<Issue|PullRequest>.<number>, commas between")
      : {
          repoId: Number(m[1]),
          type: m[2] === "Issue" ? "Issue" : "PullRequest",
          number: Number(m[3]),
        };
  });
}

/** `?messages=`: messages by id, commas between. */
function messagesParam(url: URL): string[] {
  const ids = (url.searchParams.get("messages") ?? "")
    .split(",")
    .filter((v) => v !== "");
  return ids.length > Inbox.MAX_ASKED
    ? contract("messages names at most " + String(Inbox.MAX_ASKED))
    : ids;
}

/** `?name=` as an integer, or null when absent. */
function optionalInt(url: URL, name: string): number | null {
  const v = url.searchParams.get(name);
  return v === null || v === "" ? null : intParam(url, name, 0);
}

/** `?live=`: the live generation of the window a take or channel is from (githost#315); undefined when absent. */
function liveParam(url: URL): number | undefined {
  return optionalInt(url, "live") ?? undefined;
}

/** Which of the agent's waits this take or channel is, where it carries questions (`?questions=1`, githost#841). */
function waiterParam(url: URL, session: string | null): string | undefined {
  return url.searchParams.get("questions") === "1"
    ? WordOps.waiterOf(session, liveParam(url))
    : undefined;
}

/** A channel's close code for a window the agent has moved from (githost#315). */
const MOVED_CODE = 4001;

/** A channel asked of a window the agent has moved from: refused, with nothing handed over. */
const moved = (): HttpError =>
  new HttpError({
    status: 409,
    type: "moved",
    message: "the agent went on in another window",
  });

/**
 * A take, channel or acknowledgment from a session that ended (githost#279): refused as a moved window
 * is, so a plugin that knows "moved" stops; nothing is handed over or heard.
 */
const endedSession = (why: "ended" | "asleep" = "ended"): HttpError =>
  new HttpError({
    status: 409,
    type: "moved",
    message:
      why === "ended"
        ? "this session has ended: what it was handed waits for the agent's next session"
        : "this session is asleep: githost wakes it when there's work, and only a woken session takes it",
  });

/**
 * Why `session` may not take, listen or acknowledge here, or undefined when it may: one that ended
 * (githost#279), or the one githost last called asleep while its runner's queue says it isn't running
 * (githost#229). A woken session is running there before its runner resumes it, so it's served, and the
 * mark goes; one still asleep, stopping, ended or unknown there is an orphan acting on its own, refused.
 * No answer from the queue is a 503 to try again, never "moved", so a hiccup can't stop a woken session.
 */
async function sessionBarred(
  context: Ctx.Context,
  session: string | null,
): Promise<"ended" | "asleep" | undefined> {
  if (session === null) return undefined;
  const why = WakeOps.refused(context, session);
  if (why === undefined || why.kind === "ended") return why?.kind;
  let state: string | undefined;
  try {
    state = await context.ports.runner.sessionState(why.runner, session);
  } catch (error) {
    console.warn(
      failureLine(
        `inbox: a session held asleep couldn't be checked on its runner ${String(context.entity.accountId)} ${session}`,
        error,
      ),
    );
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "Couldn't check that this session is running; try again",
    });
  }
  // Starting counts as running: a session brought up again under its id takes while it starts.
  if (state === "running" || state === "starting") {
    context.storage.transactionSync(() =>
      WakeOps.awake(context, session, why.at),
    );
    console.log(
      "inbox: a session held asleep runs again",
      context.entity.accountId,
      session,
    );
    return undefined;
  }
  console.log(
    "inbox: a session githost calls asleep is refused",
    context.entity.accountId,
    session,
    state ?? "unknown to its runner",
  );
  return "asleep";
}

/** The session an agent's credential names; null for anyone else's, or an agent's with none. */
function sessionOf(principal: ClaimsPrincipal | undefined): string | null {
  return principal?.kind === "agent" ? principal.session : null;
}

/** `POST /deliveries/again`'s lines, as `GET /deliveries/acknowledged` named them. */
function linesParam(v: unknown): ReadonlySet<string> {
  if (
    !Array.isArray(v) ||
    v.length > Inbox.LINES_MAX ||
    !v.every((l) => typeof l === "string" && /^[0-9a-f]{8}$/.test(l))
  )
    return contract("lines must be those /deliveries/acknowledged named");
  return new Set(v as string[]);
}

/** An offset cursor (a page's position), 0 when absent. */
function offsetCursor(url: URL): number {
  const v = url.searchParams.get("cursor");
  if (v === null || v === "") return 0;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 && String(n) === v
    ? n
    : contract("cursor is not one this list gave");
}

/** The next offset cursor: null when the page wasn't full. */
const nextOffset = (
  offset: number,
  got: number,
  limit: number,
): string | null => (got === limit ? String(offset + got) : null);

/** The thread list's cursor: `<updatedAt>.<threadId>` of the last thread. */
function threadsCursor(
  url: URL,
): { readonly updatedAt: number; readonly threadId: number } | null {
  const v = url.searchParams.get("cursor");
  if (v === null || v === "") return null;
  const m = /^(\d+)\.(\d+)$/.exec(v);
  if (m === null) return contract("cursor is not one this list gave");
  return { updatedAt: Number(m[1]), threadId: Number(m[2]) };
}

function asleepOf(body: Json): Inbox.AsleepBody {
  if (!isStr(body.sessionId) || !isInt(body.at))
    return contract("asleep takes {sessionId, at}");
  return {
    sessionId: body.sessionId,
    at: body.at,
    ...(isStr(body["runner"]) ? { runner: body["runner"] } : {}),
    ...(body["again"] === true ? { again: true } : {}),
    ...(body["ended"] === true ? { ended: true } : {}),
    ...(body["goalOpen"] === true ? { goalOpen: true } : {}),
  };
}

function leftOf(body: Json): Inbox.LeftBody {
  const next = body["next"];
  if (!isStr(body.sessionId) || !isInt(body.at) || !isObject(next))
    return contract("left takes {sessionId, at, next}");
  const { since, to } = next;
  if (isInt(since))
    return { sessionId: body.sessionId, at: body.at, next: { since } };
  if (isStr(to))
    return { sessionId: body.sessionId, at: body.at, next: { to } };
  return contract("next is {since} or {to}");
}

function questionAnsweredOf(body: Json): Inbox.QuestionAnsweredBody {
  const live = body["live"];
  const until = body["until"];
  if (
    !isStr(body.sessionId) ||
    (until !== null && !isInt(until)) ||
    (live !== undefined && !isInt(live))
  )
    return contract(
      "question-answered takes {sessionId, live?, until: a time or null}",
    );
  return {
    sessionId: body.sessionId,
    until,
    ...(live === undefined ? {} : { live }),
  };
}

function letInOf(body: Json): Inbox.LetInMessages {
  const messages = body["messages"];
  if (
    !Array.isArray(messages) ||
    messages.length > Inbound.WAKE_WROTE ||
    !messages.every(Inbound.isWakeAsked)
  )
    return contract("let-in/messages takes {messages: [{by, at}]}");
  return { messages };
}

function personSaidOf(body: Json): Inbox.PersonSaid {
  const { id, by, text } = body;
  if (
    isStr(id) &&
    MESSAGE_ID.test(id) &&
    isStr(text) &&
    typeof by === "object" &&
    by !== null &&
    "id" in by &&
    isInt(by.id) &&
    "login" in by &&
    isStr(by.login)
  ) {
    const via = "via" in by ? by.via : undefined;
    if (via === undefined || isStr(via))
      return {
        id,
        by: {
          id: by.id,
          login: by.login,
          ...(via === undefined ? {} : { via }),
        },
        text,
      };
  }
  return contract("person-said takes {id, by: {id, login, via?}, text}");
}

function waitsBodyOf(body: Json): Inbox.WaitsBody {
  const waits = body["waits"];
  if ((waits !== null && !isStr(waits)) || !isInt(body.at))
    return contract("waits takes {waits: a cause or null, at}");
  const { on } = body;
  if (on === undefined) return { waits, at: body.at };
  if (!isObject(on) || !isStr(on.machine) || !isInt(on.personId))
    return contract("on is {machine, personId}");
  return {
    waits,
    at: body.at,
    on: { machine: on.machine, personId: on.personId },
  };
}

function markOf(body: Json): Inbox.MarkBody {
  if (!isInt(body.at) || body.at < 0)
    return contract("mark takes {at}, a time or 0");
  return { at: body.at };
}

/**
 * A unit of work's context over `kept`: what the Domain keeps read and set through to it, so every
 * unit sees the same, and the unit's own directory Reads.
 */
function unitOf(kept: Ctx.Kept, directory: Reads): Ctx.Context {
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
    get chainHeard() {
      return kept.chainHeard;
    },
    set chainHeard(heard) {
      kept.chainHeard = heard;
    },
    get activeStream() {
      return kept.activeStream;
    },
    set activeStream(stream) {
      kept.activeStream = stream;
    },
    get channelClosedAt() {
      return kept.channelClosedAt;
    },
    set channelClosedAt(at) {
      kept.channelClosedAt = at;
    },
    get goneChecks() {
      return kept.goneChecks;
    },
    set goneChecks(checks) {
      kept.goneChecks = checks;
    },
    get waited() {
      return kept.waited;
    },
    set waited(waited) {
      kept.waited = waited;
    },
    get word() {
      return kept.word;
    },
    set word(word) {
      kept.word = word;
    },
    get handed() {
      return kept.handed;
    },
    set handed(lines) {
      kept.handed = lines;
    },
    get ports() {
      return kept.ports;
    },
    set ports(ports) {
      kept.ports = ports;
    },
    directory,
  };
}

class InboxDomain extends DurableObject<Env> {
  /** What outlives a unit of work. Each unit's context is a view of it (unitOf). */
  context: Ctx.Kept | undefined;
  /** The ports the context carries: built once from env, or given by a test. */
  ports: Ctx.Ports | undefined;
  /** The schema, checked once per wake (lib/migrate.ts Schema). */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("Inbox", ctx.id);
    this.context = undefined;
    this.ports = undefined;
    this.schema = new Schema(ctx.storage, MIGRATIONS);
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      let response: Response;
      try {
        // The request is a unit of work: one directory Reads for all of it (packages/directory d1.ts).
        response = await this.route(request, requestReads(this.env.directory));
      } catch (error) {
        if (!(error instanceof HttpError) || error.status === 500)
          console.error(failureLine("unexpected error", error));
        response = toHttpErrorResponse(error);
      } finally {
        if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      }
      return response;
    } finally {
      await this.scheduleAlarm();
    }
  }

  override async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    const context = this.kept();
    if (context === undefined) return;
    try {
      await QueueOps.drain<Ctx.Kept, InboxActor.Message>(context, {
        retrying: alarmInfo?.isRetry,
        entity: "inbox:" + Inbox.objectName(context.entity),
        ...QueueOps.drainBudget<Ctx.Kept, InboxActor.Message>(
          ALARM_BUDGETS.InboxDomain - TELL_STUCK_COST,
          InboxActor.policies,
          // Each message is a unit of work: its own Reads, made as it starts.
          (access, message) =>
            InboxActor.receive(
              { context: unitOf(access.context, reads(this.env.directory)) },
              message,
            ),
          // Each message is also charged its Reads' one found() retry (d1.ts).
          FOUND_RETRIES,
        ),
        policies: InboxActor.policies,
        tellStuck: (stuck) =>
          tellStuck(
            this.env.directory,
            {
              object: this.ctx.id.toString(),
              kind: "inbox",
              number: context.entity.accountId,
            },
            stuck,
            Date.now(),
          ),
        now: context.ports.now,
        retryAfter: (attempts, retry) =>
          Math.min(retry.baseMs * 2 ** Math.max(0, attempts - 1), retry.capMs),
      });
    } finally {
      await this.scheduleAlarm();
    }
  }

  /** A message on the channel: a ping is answered; nothing else is read (acks are HTTP). */
  override async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (message === "ping") ws.send("pong");
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    // Before anything else: a wait whose time ran out ends once it has this (inbox-client.ts).
    answerClose(ws, code);
    await this.channelClosed(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.channelClosed(ws);
  }

  /**
   * Whether the window a take or channel names by its live generation (githost#315) is the agent's
   * live one; one that names none (a runner's session, a person's, an older plugin) always is. A newer
   * window than any before becomes the live one: the older windows' channels close ("moved", which
   * their takes answer), and what was handed to them and not acknowledged is offered again, so it
   * reaches the window the agent is in now. A repeat is possible, as a lost acknowledgment's is.
   */
  liveWindow(context: Ctx.Context, gen: number | undefined): boolean {
    if (gen === undefined) return true;
    const was = context.storage.transactionSync(() =>
      WakeOps.windowOf(context, gen),
    );
    if (was !== "newer") return was === "live";
    for (const ws of this.ctx.getWebSockets()) {
      const attached: unknown = ws.deserializeAttachment();
      const other =
        typeof attached === "object" && attached !== null
          ? (Reflect.get(attached, "live") as unknown)
          : undefined;
      if (typeof other !== "number" || other >= gen) continue;
      try {
        ws.close(MOVED_CODE, "moved");
      } catch {
        // already closing
      }
    }
    const handed = Handed.lines(context).map((l) => l.key);
    if (handed.length > 0) Handed.drop(context, new Set(handed));
    return true;
  }

  /**
   * The last open channel closed: if something that may wake the agent waits, it's judged once a next
   * poll has had time to open (WakeOps.stopListening); with nothing waiting, nothing is written. Not
   * one closed because its session went asleep: /asleep judged already.
   */
  async channelClosed(ws: WebSocket): Promise<void> {
    const context = this.kept();
    if (context === undefined) return;
    const attached: unknown = ws.deserializeAttachment();
    if (
      typeof attached === "object" &&
      attached !== null &&
      Reflect.get(attached, "asleep") === true
    )
      return;
    WordOps.closed(context, ws, context.ports.now());
    const open = openSockets(this.ctx).filter((s) => s !== ws).length;
    if (open === 0) {
      const now = context.ports.now();
      context.storage.transactionSync(() =>
        WakeOps.stopListening(context, now),
      );
    }
    // No finally here to arm the alarm (backend-actor): it's armed inline.
    await this.scheduleAlarm();
  }

  /** Arm the alarm from the queue (the tail of every handler). */
  async scheduleAlarm(): Promise<void> {
    const context = this.context;
    if (context !== undefined)
      await QueueOps.scheduleNextAlarm(context, context.ports.now());
    void noteSlowWrites("Inbox", this.ctx);
  }

  /**
   * A unit's view of what the Domain holds now, as it is in memory (no row read afresh), else
   * undefined: for a test that set something on the kept state and runs what follows on it.
   */
  view(directory: Reads): Ctx.Context | undefined {
    return this.context === undefined
      ? undefined
      : unitOf(this.context, directory);
  }

  /**
   * The Domain's context for one unit of work if constructed, else undefined: the kept state, and
   * `directory`, the unit's one Reads.
   */
  initContext(directory: Reads): Ctx.Context | undefined {
    const kept = this.kept();
    return kept === undefined ? undefined : unitOf(kept, directory);
  }

  /**
   * What the Domain keeps if constructed, else undefined. An Inbox nobody constructed has no schema
   * and gets none here (lib/migrate.ts Schema): a stray request writes nothing and is answered 404.
   */
  kept(): Ctx.Kept | undefined {
    if (!this.schema.built()) return undefined;
    const ports = this.portsOf();
    // The entity row is written only here (made, retired), and each write updates the context, so a
    // context held keeps it current without reading it again.
    if (this.context !== undefined) {
      this.context.ports = ports;
      return this.context;
    }
    const entity = InboxSql.select(this.ctx.storage.sql);
    if (entity === undefined) return undefined;
    this.context = {
      env: this.env,
      state: this.ctx,
      storage: this.ctx.storage,
      sql: this.ctx.storage.sql,
      entity,
      activeStream: undefined,
      ports,
    };
    return this.context;
  }

  /** The ports: the Worker's own, unless a test set fakes before the call. */
  portsOf(): Ctx.Ports {
    this.ports ??= portsFromEnv(this.env);
    return this.ports;
  }

  async route(request: Request, directory: Reads): Promise<Response> {
    const url = new URL(request.url);
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(request, {
      keys,
      self: "repo",
      whileStopped: heldRoute,
    });
    const { route, params } = matchRoute(
      INBOX_ROUTES,
      request.method,
      url.pathname,
    );
    requireAccepted(route, opened);
    const key = route.method + " " + route.path;
    if (key === "POST /") return this.construct(request);
    if (key === "DELETE /") return this.remove();
    const here = this.kept();
    // Nothing waits where no Inbox was made. A 404 is only what code without this route answers, which its Tenant tries again.
    if (here === undefined && key === "POST /blocked") return noContent();
    if (here === undefined) return notFound();
    // A delivery sealed for one recipient (repo's key asks) is theirs alone: another Inbox refuses it.
    if (
      (key === "POST /deliver" || key === "POST /subjects/judged") &&
      opened?.claims.kind === "service" &&
      opened.claims.acting.kind === "for" &&
      opened.claims.acting.id !== here.entity.accountId
    )
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "This delivery is for another account",
      });
    // A message is the one call an agent's authority refusals are held for (held-ops.ts): what
    // refuses it here is kept, and goes through only to whoever answers for it.
    const isMessage = key === "POST /messages";
    const principal = principalOf(opened);
    let held: HttpError | undefined =
      isMessage && principal?.stopped !== undefined
        ? stoppedRefusal(principal.login, principal.stopped)
        : undefined;
    try {
      await this.requireFreshSeal(opened);
    } catch (error) {
      if (!isMessage || !HeldOps.holds(error)) throw error;
      held ??= error;
    }
    // Re-read the entity after the await: another request may have changed it meanwhile.
    const context = this.initContext(directory);
    if (context === undefined) return notFound();
    // A front's claim stands for its caller: one with no seal to act on names no one, but for
    // api's seal for a site administrator's read of the counters (its route accepts it alone).
    if (
      principal === undefined &&
      opened !== undefined &&
      opened.claims.kind === "service" &&
      FRONTS.includes(opened.iss) &&
      !(key === "GET /stats" && opened.claims.purpose === STATS_PURPOSE)
    )
      throw new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "A front calls an Inbox on its caller's seal",
      });
    // A principal reads and writes its own Inbox only; a message, and whether it was read, are the
    // calls to another's.
    if (
      principal !== undefined &&
      key !== "POST /messages" &&
      key !== "GET /messages/:messageId" &&
      principal.id !== context.entity.accountId
    )
      return notFound();
    if (
      principal !== undefined &&
      principal.token !== null &&
      FULL_CREDENTIAL.has(key)
    ) {
      const refusal = new HttpError({
        status: 403,
        type: "forbidden",
        message:
          "This takes your own full credential, not a fine-grained token",
      });
      if (!isMessage) throw refusal;
      held ??= refusal;
    }
    if (held !== undefined) {
      if (principal === undefined) throw held;
      return this.heldMessage(context, principal, held, request);
    }
    // The agent itself: who's above it, for its lines' "who's asking" and who may message it.
    if (
      principal !== undefined &&
      principal.kind === "agent" &&
      principal.owner !== null &&
      principal.id === context.entity.accountId
    ) {
      const chain: Inbox.Chain = {
        owner: principal.owner,
        chain: principal.chain,
        version: principal.grantVersion ?? 0,
      };
      const heard = JSON.stringify(chain);
      if (context.chainHeard !== heard) {
        SlotsOps.answersTo(context, chain, ChainSql.hear);
        context.chainHeard = heard;
      }
    }
    // What a token lets its caller see of this Inbox.
    const scope = scopeOf(principal);
    if (scope !== null && WHOLE.has(key))
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "This takes a credential that nothing narrows",
      });
    const access: Ctx.ContextAccess = { context, opened, scope };
    switch (route.aspect) {
      case "inbox": {
        if (key !== "PUT /retired") return json(context.entity);
        const { at } = await readObject(request);
        if (!isInt(at)) return contract("at must be a time in milliseconds");
        context.storage.transactionSync(() => {
          InboxSql.retire(context.sql, at);
          HandoffOps.arm(context);
        });
        context.entity = {
          ...context.entity,
          retiredAt: context.entity.retiredAt ?? at,
        };
        return noContent();
      }
      case "chain": {
        const c = await readObject(request);
        if (!isInt(c.owner) || !isIdList(c.chain) || !isInt(c.version))
          return contract("owner, chain and version say who it answers to");
        SlotsOps.answersTo(
          context,
          { owner: c.owner, chain: c.chain, version: c.version },
          ChainSql.correct,
        );
        context.chainHeard = undefined;
        return noContent();
      }
      case "threads":
        return this.threads(access, key, url, params, request, principal);
      case "stream":
        return this.stream(context, await readObject(request));
      case "heir":
        return this.forwarded(context, key, await readObject(request));
      case "held":
        HeldOps.take(context, context.ports.now());
        return noContent();
      case "channel":
        return this.channel(context, request, scope, sessionOf(principal));
      case "slots": {
        const now = context.ports.now();
        if (key === "GET /ready")
          return json(
            ReadyOps.ready(
              context,
              {
                limit: intParam(url, "limit", ReadyOps.MAX_READY),
                since: optionalInt(url, "since"),
                times: url.searchParams.get("times") === "1",
                kinds: askKindsParam(url),
                waiting: url.searchParams.get("waiting") === "1",
              },
              scope,
            ),
          );
        if (key === "GET /asked")
          return json(
            ReadyOps.asked(
              context.sql,
              askedOnParam(url),
              messagesParam(url),
              scope,
            ),
          );
        if (key === "GET /deliveries/waiting")
          return json({
            delivery: SlotsOps.waiting(context, now, scope),
            ...withheldBy(scope),
          });
        const session = sessionOf(principal);
        if (key === "GET /deliveries/acknowledged") {
          const lines: Inbox.AcknowledgedAnswer = {
            lines: SlotsOps.acknowledged(context, session),
          };
          return json(lines);
        }
        if (key === "POST /deliveries/again") {
          const missing = linesParam((await readObject(request)).lines);
          const barred = await sessionBarred(context, session);
          if (barred !== undefined) throw endedSession(barred);
          const again = context.storage.transactionSync(() =>
            SlotsOps.giveAgain(context, session, missing, now),
          );
          console.log(
            "inbox: lines a session's conversation lost are given again",
            context.entity.accountId,
            session,
            again,
            "of",
            missing.size,
          );
          const answer: Inbox.AgainAnswer = { again };
          return json(answer);
        }
        if (key === "POST /deliveries/take") {
          const turn = url.searchParams.get("turn") === "1";
          // A window the agent has moved from takes nothing, and isn't listening (githost#315); nor does a
          // session that ended (githost#279).
          const barred = await sessionBarred(context, session);
          if (barred !== undefined) {
            console.log(
              "inbox: a take from a session that " +
                (barred === "ended" ? "ended" : "is asleep") +
                " is answered moved",
              context.entity.accountId,
              session,
            );
            return json({ delivery: null, moved: true, ...withheldBy(scope) });
          }
          const live = liveParam(url);
          if (!this.liveWindow(context, live))
            return json({ delivery: null, moved: true, ...withheldBy(scope) });
          // A take is a listen, ended at once: what it leaves unacked is judged after the gap, as a
          // channel's close is (nothing waiting, nothing written). One beside a turn starting isn't:
          // the plugin's own take listens.
          if (!turn)
            context.storage.transactionSync(() => {
              WakeOps.listen(context, now, live !== undefined);
              if (openSockets(this.ctx).length === 0)
                WakeOps.stopListening(context, now);
            });
          const taken = await SlotsOps.take(context, now, scope, turn);
          if (taken.delivery !== null)
            console.log(
              "inbox: delivery taken",
              context.entity.accountId,
              session,
              taken.delivery.deliveryId,
            );
          const waiter = turn ? undefined : waiterParam(url, session);
          return json(
            waiter !== undefined && WordOps.hear(context, waiter, now)
              ? { ...taken, answered: true }
              : taken,
          );
        }
        const deliveryId = params.deliveryId ?? "";
        // A session that ended acknowledges nothing: what it took in after its end waits for the next.
        const barred = await sessionBarred(context, session);
        if (barred !== undefined) {
          console.log(
            "inbox: an acknowledgment from a session that " +
              (barred === "ended" ? "ended" : "is asleep") +
              " is refused",
            context.entity.accountId,
            session,
            deliveryId,
          );
          throw endedSession(barred);
        }
        console.log(
          "inbox: delivery acknowledged",
          context.entity.accountId,
          session,
          deliveryId,
        );
        // A narrowed token acks only what it could have taken: its repositories' threads.
        SlotsOps.ack(context, deliveryId, now, scope, session);
        return noContent();
      }
      case "wake": {
        if (key === "POST /lost") {
          const at = context.ports.now();
          context.storage.transactionSync(() => WakeOps.lost(context, at));
          console.log(
            "inbox: a lost wake is asked again later",
            context.entity.accountId,
          );
          return noContent();
        }
        if (key === "POST /left") {
          const { sessionId, at, next } = leftOf(await readObject(request));
          const now = context.ports.now();
          const lines = context.storage.transactionSync(() => {
            WakeOps.ended(context, sessionId, at);
            if ("since" in next)
              return SlotsOps.putBackLeft(
                context,
                sessionId,
                next.since,
                at,
                now,
              );
            WakeOps.goesOn(context, next.to, at);
            return SlotsOps.carryOn(context, sessionId, next.to);
          });
          console.log(
            "inbox: another session went on",
            context.entity.accountId,
            sessionId,
            "since" in next ? "without its conversation" : next.to,
            lines,
          );
          return noContent();
        }
        if (key === "POST /waits") {
          const body = waitsBodyOf(await readObject(request));
          context.storage.transactionSync(() =>
            WakeSql.setWaits(context.sql, body),
          );
          console.log(
            "inbox: a message to the agent would wait",
            context.entity.accountId,
            body.waits ?? "no longer",
          );
          return noContent();
        }
        if (key === "POST /question-answered") {
          const body = questionAnsweredOf(await readObject(request));
          const answer = WordOps.answered(context, body, context.ports.now());
          if (body.until !== null)
            console.log(
              "inbox: a question the agent asked is answered; the plugin hears",
              context.entity.accountId,
              body.sessionId,
              answer.hears,
            );
          return json(answer);
        }
        if (key === "POST /let-in" || key === "POST /let-in/messages") {
          const messages =
            key === "POST /let-in"
              ? undefined
              : letInOf(await readObject(request)).messages;
          const at = context.ports.now();
          context.storage.transactionSync(() =>
            WakeOps.letIn(context, messages, at),
          );
          await SlotsOps.offer(context, at);
          return noContent();
        }
        const body = asleepOf(await readObject(request));
        const now = context.ports.now();
        const back = context.storage.transactionSync(() => {
          let put = 0;
          // An end: its credential takes nothing more here, and what it took in after it goes back.
          if (body.ended === true) {
            WakeOps.ended(context, body.sessionId, body.at);
            put = SlotsOps.putBackEnded(context, body.sessionId, body.at, now);
          } else if (body.runner !== undefined)
            // Asleep: its credential is refused until its runner's queue says it runs (githost#229).
            WakeOps.sleeps(context, body.sessionId, body.runner, body.at);
          WakeOps.asleep(context, now, {
            again: body.again === true,
            goalOpen: body.goalOpen === true,
          });
          return put;
        });
        console.log(
          body.ended === true
            ? "inbox: session ended"
            : "inbox: session asleep",
          context.entity.accountId,
          body.sessionId,
          back > 0 ? "put back " + String(back) : "",
        );
        // The session's sockets belonged to it: closed, and the plugin reconnects if it lives.
        for (const ws of this.ctx.getWebSockets())
          try {
            ws.serializeAttachment({ asleep: true });
            ws.close(4000, "asleep");
          } catch {
            // already closing
          }
        return noContent();
      }
      case "watches":
        return this.watches(context, key, url, scope);
      case "subscriptions":
        return key === "GET /subscriptions"
          ? this.subscriptions(context, url, scope)
          : notFound();
      case "involved":
        return this.involved(context, key, url);
      case "mutes":
        return this.mutes(context, key, url, params, request, scope);
      case "push":
        return this.push(context, key, params, request);
      default:
        return notFound();
    }
  }

  /**
   * An agent's seal names the version auth sealed; its home Tenant (its owner's) holds the latest. An older
   * one is 401 `grant-stale`, and the front fetches a fresh seal once; an agent that has been revoked or
   * retired is 403 `no-grant`. This is the +1 subrequest every principal route counts.
   */
  async requireFreshSeal(opened: OpenedClaims | undefined): Promise<void> {
    const context = this.context;
    const c = actingAgent(opened);
    if (context === undefined || opened === undefined || c === undefined)
      return;
    if (c.owner === null) return;
    const latest = await context.ports.tenant.standing(c.owner, c.id);
    checkGrantVersion(opened.claims, latest.version);
    if (latest.ended) agentEnded();
  }

  /**
   * `POST /messages` from an agent whose other acts are refused (`refusal`, held-ops.ts): taken only
   * when this account answers for it, as the directory says now (1), and its own Inbox counts it
   * under the rate (1). Anyone else is refused as the agent would have been. The message says why
   * it's held ahead of its text, and the answer says so too.
   */
  async heldMessage(
    context: Ctx.Context,
    principal: ClaimsPrincipal,
    refusal: HttpError,
    request: Request,
  ): Promise<Response> {
    if (principal.kind !== "agent" || principal.owner === null) throw refusal;
    const body = ThreadsOps.messageOf(await readObject(request));
    const held = HeldOps.heldOf(refusal, principal.stopped);
    const text = HeldOps.labelOf(held) + body.text;
    if (new TextEncoder().encode(text).length > ThreadsOps.MAX_TEXT)
      throw new HttpError({
        status: 422,
        type: "text",
        message:
          "text, with the line saying why it's held, is over " +
          String(ThreadsOps.MAX_TEXT) +
          " bytes; send less, or put it in a file or an issue and send its link",
      });
    const { held: port } = context.ports;
    if (
      !(await port.answersFor(
        context.directory,
        principal.id,
        context.entity.accountId,
      ))
    )
      throw refusal;
    const how = await ThreadsOps.requireMessageable(context, principal.id);
    // Counted before it's taken, so a send past the rate wakes no one.
    await port.take(principal.id);
    const answer = await this.message(
      context,
      senderOf(principal),
      { ...body, text },
      how,
      null,
    );
    const out: Inbox.MessageAnswer = { ...answer, held };
    return json(out, 201);
  }

  /** `POST /replication/deliver`: a retired agent's deliveries go on before the batch is acked. */
  async stream(context: Ctx.Context, body: Json): Promise<Response> {
    const batch = StreamOps.parse(body);
    const unacked = StreamOps.unacked(context, batch);
    const blocked = await BlockedOps.among(context, unacked);
    if (context.entity.retiredAt !== null)
      await HeirOps.forward(context, unacked);
    return json(StreamOps.deliver(context, batch, blocked));
  }

  /** A message to this account, or to whoever stands in for a retired one. */
  async message(
    context: Ctx.Context,
    sender: Inbox.Sender,
    body: Inbox.MessageBody,
    how: ThreadsOps.Reachable,
    meantFor: number | null,
    id: string | null = null,
    written?: number,
  ): Promise<Inbox.MessageAnswer> {
    const as =
      id ??
      (await ThreadsOps.sentAs(sender, context.entity.accountId, body.sentId));
    // To a retired agent, whoever stands in for it is who may have blocked them.
    if (how.blocked && context.entity.retiredAt === null)
      return BlockedOps.message(context, sender, body, how.home, as);
    return context.entity.retiredAt === null
      ? ThreadsOps.message(context, sender, body, how, meantFor, as, written)
      : HeirOps.forwardMessage(context, sender, body, {
          meantFor,
          id: as,
          written,
        });
  }

  /** The heir aspect: what a retired agent's Inbox passes on to this one. */
  async forwarded(
    context: Ctx.Context,
    key: string,
    body: Json,
  ): Promise<Response> {
    switch (key) {
      case "POST /forwarded/deliveries": {
        const deliveries = HeirOps.deliveriesOf(body);
        countItems(deliveries.length);
        const blocked = await BlockedOps.among(context, deliveries);
        if (context.entity.retiredAt !== null)
          await HeirOps.forward(context, deliveries);
        HeirOps.take(context, deliveries, blocked);
        return noContent();
      }
      case "POST /forwarded/message": {
        const m = HeirOps.messageOf(body);
        const how = await ThreadsOps.requireMessageable(context, m.sender.id);
        return json(
          await this.message(
            context,
            m.sender,
            m.message,
            how,
            m.meantFor,
            m.id,
            m.written,
          ),
          201,
        );
      }
      default:
        return notFound();
    }
  }

  /** `POST /`: the body names this object (400 `wrong-inbox`); 409 `constructed` once it exists. */
  async construct(request: Request): Promise<Response> {
    const body = await readObject(request);
    if (!isInt(body.accountId)) return contract("construct takes {accountId}");
    const ref: Inbox.Ref = { accountId: body.accountId };
    if (!isNamed(this.env.InboxDomain, this.ctx.id, Inbox.objectName(ref)))
      throw new HttpError({
        status: 400,
        type: "wrong-inbox",
        message: "The body names another Inbox.",
      });
    this.schema.build();
    const storage = this.ctx.storage;
    const now = this.portsOf().now();
    const made = storage.transactionSync(() => {
      if (InboxSql.select(storage.sql) !== undefined)
        throw new HttpError({
          status: 409,
          type: "constructed",
          message: "This Inbox exists.",
        });
      return InboxSql.insert(storage.sql, ref, now);
    });
    this.kept();
    return json(made, 201);
  }

  /** `DELETE /`: its channels close, then all of its storage goes, the alarm with it. Idempotent. */
  async remove(): Promise<Response> {
    for (const ws of this.ctx.getWebSockets())
      try {
        ws.close(4001, "deleted");
      } catch {
        // already closing
      }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    if (this.context !== undefined) QueueOps.forget(this.context);
    this.context = undefined;
    this.schema.forget();
    return noContent();
  }

  async threads(
    access: Ctx.ContextAccess,
    key: string,
    url: URL,
    params: Readonly<Record<string, string>>,
    request: Request,
    principal: ClaimsPrincipal | undefined,
  ): Promise<Response> {
    const context = access.context;
    const sql = context.sql;
    const now = context.ports.now();
    switch (key) {
      case "POST /blocked":
        context.storage.transactionSync(() => PutAwayOps.begin(context));
        return noContent();
      case "POST /deliver": {
        const d = deliveryOf(await readObject(request));
        if (typeof d === "string") return contract(d);
        const blocked = await BlockedOps.among(context, [d]);
        if (context.entity.retiredAt !== null)
          await HeirOps.forward(context, [d]);
        ThreadsOps.deliver(context, d, blocked.has(d));
        return noContent();
      }
      case "GET /threads": {
        const q: Inbox.ThreadsQuery = {
          all: flagParam(url, "all"),
          participating: flagParam(url, "participating"),
          since: optionalInt(url, "since"),
          before: optionalInt(url, "before"),
          repoId: optionalInt(url, "repoId"),
          place: placeParam(url),
          reason: reasonParam(url),
          ready: flagParam(url, "ready"),
          cursor: url.searchParams.get("cursor"),
          limit: threadsLimit(url),
          skip: skipParam(url),
        };
        // Its items are the page it asked for: the threads it may walk are so many for each.
        countItems(q.limit);
        const answer = await ThreadsNamed.namedPage(
          context,
          ThreadsSql.list(sql, q, threadsCursor(url), access.scope),
        );
        return json({ ...answer, ...withheldBy(access.scope) });
      }
      case "GET /threads/count": {
        const answer: Inbox.CountAnswer = {
          unread: ThreadsSql.countUnread(sql, access.scope),
          ...withheldBy(access.scope),
        };
        return json(answer);
      }
      case "GET /threads/:threadId":
        // One whose repository its reader can't read now is gone, as if it never was.
        return json(
          (await ThreadsNamed.namedThread(
            context,
            ThreadsSql.get(sql, numParam(params, "threadId"), access.scope) ??
              notFound(),
          )) ?? notFound(),
        );
      case "POST /threads/read": {
        const body = ThreadsOps.readBodyOf(await readObject(request));
        ThreadsOps.readUpTo(context, body, now, access.scope);
        const answer: Inbox.ReadAnswer = { at: now };
        return json(answer);
      }
      case "POST /threads/unread": {
        const { at } = ThreadsOps.unreadBodyOf(await readObject(request));
        ThreadsOps.undoRead(context, at, now, access.scope);
        return noContent();
      }
      case "POST /threads/:threadId/read": {
        const threadId = numParam(params, "threadId");
        context.storage.transactionSync(() => {
          if (ThreadsSql.get(sql, threadId, access.scope) === undefined)
            return notFound();
          const read = ThreadsSql.read(sql, threadId, now) ?? notFound();
          SlotsOps.readSubjects(context, [read], now);
        });
        return noContent();
      }
      case "POST /threads/:threadId/unread": {
        const thread =
          ThreadsSql.get(sql, numParam(params, "threadId"), access.scope) ??
          notFound();
        const { key } =
          ThreadsSql.selectById(sql, thread.threadId) ?? notFound();
        if (!thread.unread)
          context.storage.transactionSync(() =>
            SlotsOps.unread(context, key, now),
          );
        return noContent();
      }
      case "POST /threads/:threadId/done": {
        const threadId = numParam(params, "threadId");
        context.storage.transactionSync(() => {
          if (ThreadsSql.get(sql, threadId, access.scope) === undefined)
            return notFound();
          const done = ThreadsSql.done(sql, threadId) ?? notFound();
          ThreadsOps.closeAsked(context, done);
          SlotsOps.readSubjects(context, [done], now, true);
        });
        return noContent();
      }
      case "POST /answered":
        ThreadsOps.answered(
          context,
          ThreadsOps.answeredOf(await readObject(request)),
          now,
        );
        return noContent();
      case "POST /subjects/judged":
        ThreadsOps.judged(
          context,
          ThreadsOps.judgedOf(await readObject(request)),
          now,
        );
        return noContent();
      case "POST /subjects/read": {
        const { keys, asOf, viewingUntil } = ThreadsOps.subjectsReadOf(
          await readObject(request),
        );
        const held = keys.filter((k) => keyInScope(access.scope, k));
        context.storage.transactionSync(() => {
          ThreadsOps.readKeys(context, held, now, asOf);
          if (viewingUntil !== undefined)
            PushOps.viewing(context, held, viewingUntil, now);
        });
        const [key] = held;
        const line =
          key === undefined || keys.length > 1
            ? undefined
            : ThreadsSql.selectByKey(sql, key);
        const answer: Inbox.SubjectsReadAnswer = {
          unread: ThreadsSql.countUnread(sql, access.scope),
          thread:
            line === undefined || line.unread !== 0 || line.done !== 0
              ? null
              : line.threadId,
          ...withheldBy(access.scope),
        };
        return json(answer);
      }
      case "POST /messages": {
        if (principal === undefined) return notFound();
        const body = ThreadsOps.messageOf(await readObject(request));
        const how = await ThreadsOps.requireMessageable(context, principal.id);
        return json(
          await this.message(context, senderOf(principal), body, how, null),
          201,
        );
      }
      case "POST /person-said": {
        const said = personSaidOf(await readObject(request));
        // It's about what this agent asked for, so nobody who stands in for it has a use for it.
        if (context.entity.retiredAt !== null) return noContent();
        const how = await ThreadsOps.requireMessageable(context, said.by.id);
        if (how.blocked) return noContent();
        ThreadsOps.message(
          context,
          {
            ...said.by,
            kind: "user",
            owner: null,
            chain: [],
            session: null,
          },
          // They answered that one alone: whatever else it asked them stands (githost#955).
          ThreadsOps.messageOf({ text: said.text, repoId: null, shownAt: 0 }),
          how,
          null,
          said.id,
        );
        return noContent();
      }
      case "GET /messages/:messageId": {
        if (principal === undefined) return notFound();
        const messageId = idParam(params, "messageId", MESSAGE_ID);
        return json(
          SlotsOps.messageState(context, principal, messageId) ??
            BlockedOps.messageState(context, principal.id, messageId) ??
            notFound(),
        );
      }
      case "POST /marks/:thing": {
        const thing = idParam(params, "thing", THING);
        const body = markOf(await readObject(request));
        // Nobody has seen what hasn't happened: a time ahead of now is taken as now.
        const at = Math.min(body.at, Date.now());
        const answer: Inbox.MarkAnswer = {
          previous: context.storage.transactionSync(() =>
            ThreadsSql.moveMark(sql, thing, at),
          ),
        };
        return json(answer);
      }
      case "POST /visit": {
        const answer: Inbox.VisitAnswer = {
          since: context.storage.transactionSync(() =>
            ThreadsSql.visit(sql, Date.now()),
          ),
        };
        return json(answer);
      }
      default:
        return notFound();
    }
  }

  /**
   * `GET /channel`: the agents' take channel, a Hibernatable WebSocket. Accepted with
   * ctx.acceptWebSocket, so the Inbox hibernates while nothing is ready. It's sent a hello with what's
   * ready, then a ready frame of it, and later frames as settle makes more takeable.
   */
  async channel(
    context: Ctx.Context,
    request: Request,
    scope: Inbox.Scope | null,
    session: string | null,
  ): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      throw new HttpError({
        status: 426,
        type: "upgrade",
        message: "GET /channel is a WebSocket upgrade",
      });
    const now = context.ports.now();
    const url = new URL(request.url);
    const live = liveParam(url);
    const waiter = waiterParam(url, session);
    const barred = await sessionBarred(context, session);
    if (barred !== undefined) throw endedSession(barred);
    if (!this.liveWindow(context, live)) throw moved();
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    // The token's scope rides on the socket, so every later offer is within it, and what's
    // handed out already rides there too, past a hibernation. So does its window's generation, so a
    // later window's closes it.
    server.serializeAttachment({
      scope,
      handed: Handed.toAttach(context),
      ...(live === undefined ? {} : { live }),
      ...(waiter === undefined ? {} : { waiter }),
    });
    context.storage.transactionSync(() =>
      WakeOps.listen(context, now, live !== undefined),
    );
    const hello: Inbox.ChannelFrame = {
      kind: "hello",
      pending: SlotsOps.pending(context, now, scope),
      ...withheldBy(scope),
    };
    server.send(JSON.stringify(hello));
    // Answered while the plugin was between two waits: this one ends with that, and the next takes the rest.
    if (waiter !== undefined && WordOps.hear(context, waiter, now))
      WordOps.tell(server);
    await SlotsOps.offer(context, now);
    return new Response(null, { status: 101, webSocket: client });
  }

  async subscriptions(
    context: Ctx.Context,
    url: URL,
    scope: Inbox.Scope | null,
  ): Promise<Response> {
    const limit = limitParam(url, PAGE);
    const raw = url.searchParams.get("cursor") ?? "";
    const after = raw === "" ? 0 : Number(raw);
    if (!Number.isSafeInteger(after) || after < 0)
      contract("cursor is not one this list gave");
    const page = SubscriptionsSql.list(
      context.sql,
      after,
      limit,
      skipParam(url),
    );
    // As GET /watches: a narrowed token lists only its repositories, and everyone only those they
    // read, so a page may come out short.
    const readable = await readableAmong(
      context,
      page.map((s) => (reaches(scope, s.repoId) ? s.repoId : null)),
    );
    const taken = page.slice(0, readable.taken);
    const last = taken.at(-1);
    const answer: Inbox.SubscriptionsAnswer = {
      subscriptions: taken.filter((s) => readable.repos.has(s.repoId)),
      next:
        (page.length === limit || taken.length < page.length) &&
        last !== undefined
          ? String(last.repoId)
          : null,
    };
    return json(answer);
  }

  async watches(
    context: Ctx.Context,
    key: string,
    url: URL,
    scope: Inbox.Scope | null,
  ): Promise<Response> {
    const sql = context.sql;
    switch (key) {
      case "GET /watches/waiting": {
        const now = context.ports.now();
        const [waiting = null, ...others] = WatchesSql.once(
          sql,
          now - WAITS_MS,
          now,
          MAX_WAITS,
        )
          .filter((w) => reaches(scope, w.repoId))
          .map(({ repoId, thing, setAt, expiresAt }) => ({
            repoId,
            thing,
            until: Math.min(setAt + WAITS_MS + 1, expiresAt),
          }))
          .toSorted((a, b) => b.until - a.until);
        const answer: Inbox.WatchesWaiting = { waiting, others };
        return json(answer);
      }
      case "GET /watches": {
        const limit = limitParam(url, PAGE);
        const raw = url.searchParams.get("cursor");
        const after =
          raw === null || raw === ""
            ? null
            : (WatchesSql.cursorOf(raw) ??
              contract("cursor is not one this list gave"));
        const watches = WatchesSql.list(sql, after, limit, skipParam(url));
        // A narrowed token lists only its repositories' watches, and everyone only those of
        // repositories they read: a page may come out short.
        const readable = await readableAmong(
          context,
          watches.map((w) => (reaches(scope, w.repoId) ? w.repoId : null)),
        );
        const taken = watches.slice(0, readable.taken);
        const last = taken.at(-1);
        const answer: Inbox.WatchesAnswer = {
          watches: taken.filter((w) => readable.repos.has(w.repoId)),
          next:
            (watches.length === limit || taken.length < watches.length) &&
            last !== undefined
              ? WatchesSql.cursorAfter(last)
              : null,
        };
        return json(answer);
      }
      default:
        return notFound();
    }
  }

  involved(context: Ctx.Context, key: string, url: URL): Response {
    const sql = context.sql;
    const limit = limitParam(url, PAGE);
    switch (key) {
      case "GET /involved": {
        // An offset reads past every row before it, so a search reaches InvolvedSql.REACH items.
        const offset = offsetCursor(url);
        if (offset >= InvolvedSql.REACH)
          return contract(
            "a search reaches its first " +
              String(InvolvedSql.REACH) +
              " items; narrow it with more words",
          );
        const items = InvolvedSql.search(
          sql,
          url.searchParams.get("q") ?? "",
          offset,
          Math.min(limit, InvolvedSql.REACH - offset),
        );
        const answer: Inbox.InvolvedAnswer = {
          items,
          next:
            offset + items.length >= InvolvedSql.REACH
              ? null
              : nextOffset(offset, items.length, limit),
        };
        return json(answer);
      }
      case "GET /open-work": {
        const after = offsetCursor(url);
        const page = InvolvedSql.openWork(sql, after, limit);
        const answer: Inbox.InvolvedAnswer = {
          items: page.items,
          next:
            page.items.length === limit && page.last !== null
              ? String(page.last)
              : null,
        };
        return json(answer);
      }
      default:
        return notFound();
    }
  }

  async mutes(
    context: Ctx.Context,
    key: string,
    url: URL,
    params: Readonly<Record<string, string>>,
    request: Request,
    scope: Inbox.Scope | null,
  ): Promise<Response> {
    const now = context.ports.now();
    switch (key) {
      case "GET /mutes": {
        const offset = offsetCursor(url) + skipParam(url);
        const limit = limitParam(url, PAGE);
        const mutes = context.storage.transactionSync(() =>
          MutesSql.list(context.sql, offset, limit, now),
        );
        const readable = await readableAmong(
          context,
          mutes.map((m) => (muteShown(scope, m) ? m.repoId : null)),
        );
        const taken = mutes.slice(0, readable.taken);
        const answer: Inbox.MutesAnswer = {
          // A narrowed token lists only its repositories' mutes; a page may come out short. A mute
          // of a repository the owner no longer reads stays, to be lifted, and doesn't say which.
          mutes: taken
            .filter((m) => muteShown(scope, m))
            .map((m) =>
              m.repoId === null || readable.repos.has(m.repoId)
                ? m
                : { ...m, repoId: null },
            ),
          next:
            taken.length < mutes.length
              ? String(offset + taken.length)
              : nextOffset(offset, mutes.length, limit),
        };
        return json(answer);
      }
      case "GET /mutes/:kind/:key": {
        const mute = MutesSql.get(
          context.sql,
          MutesOps.kindOf(params.kind ?? ""),
          params.key ?? "",
          now,
        );
        // A narrowed token sees only its repositories' mutes, as GET /mutes lists them.
        if (mute === undefined || !muteShown(scope, mute))
          throw new HttpError({
            status: 404,
            type: "not-found",
            message: "no such mute",
          });
        return json(mute);
      }
      case "PUT /mutes/:kind/:key": {
        const kind = MutesOps.kindOf(params.kind ?? "");
        const body = MutesOps.mutePutOf(await readObject(request));
        return json(
          MutesOps.putMute(context, kind, params.key ?? "", body, now),
        );
      }
      case "DELETE /mutes/:kind/:key":
        MutesSql.delete(
          context.sql,
          MutesOps.kindOf(params.kind ?? ""),
          params.key ?? "",
        );
        return noContent();
      default:
        return notFound();
    }
  }

  async push(
    context: Ctx.Context,
    key: string,
    params: Readonly<Record<string, string>>,
    request: Request,
  ): Promise<Response> {
    const now = context.ports.now();
    switch (key) {
      case "GET /devices": {
        const answer: Inbox.DevicesAnswer = {
          devices: PushSql.listDevices(context.sql).map((d) => d.device),
        };
        return json(answer);
      }
      case "PUT /devices/:deviceId": {
        const deviceId = idParam(params, "deviceId", DEVICE_ID);
        const body = PushOps.devicePutOf(await readObject(request));
        return json(PushOps.putDevice(context, deviceId, body, now));
      }
      case "PATCH /devices/:deviceId": {
        const deviceId = idParam(params, "deviceId", DEVICE_ID);
        const body = PushOps.devicePatchOf(await readObject(request));
        return json(PushOps.patchDevice(context, deviceId, body));
      }
      case "DELETE /devices/:deviceId":
        context.storage.transactionSync(() =>
          PushSql.deleteDevice(
            context.sql,
            idParam(params, "deviceId", DEVICE_ID),
          ),
        );
        return noContent();
      case "POST /devices/:deviceId/test":
        return json(
          await PushOps.testDevice(
            context,
            idParam(params, "deviceId", DEVICE_ID),
            now,
          ),
        );
      case "GET /stats": {
        const raw = new URL(request.url).searchParams.get("hours");
        const hours = raw === null ? PushSql.STATS_HOURS : Number(raw);
        if (
          !Number.isInteger(hours) ||
          hours < 1 ||
          hours > PushSql.STATS_HOURS
        )
          return contract(
            "hours is a whole number from 1 to " + String(PushSql.STATS_HOURS),
          );
        const answer: Inbox.StatsAnswer = {
          hours: PushSql.readStats(context.sql, hours, now),
        };
        return json(answer);
      }
      default:
        return notFound();
    }
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(InboxDomain);

export { InboxDomain, MIGRATIONS };
