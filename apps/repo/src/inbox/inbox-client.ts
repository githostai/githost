// The Inbox Domain's typed client (backend-client): one function per route in inbox-routes.ts,
// each one DO subrequest. `GET /channel` is a WebSocket upgrade, held by waitForDelivery. The caller
// passes the seal for the route (its purpose there, `aud: ["i<id>"]`), or the owner's.

// Unasked calls: none. A take holds the channel until a delivery comes or its time is up.
//
// Access ends: with the take, within its wait.
import {
  pathSegment as seg,
  queryString as query,
  skipOf,
} from "../client-url.ts";
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
} from "@githost/lib/domain-fetch";
import { HttpError, fromHttpErrorResponse } from "@githost/lib/http-error";
import type { Older } from "@githost/lib/older";
import type * as Stream from "./stream/stream.ts";
import type * as Inbox from "./inbox.ts";
import { MAX_ASKED, objectName } from "./inbox.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One call to the Inbox at `ref`; a non-2xx answer is thrown as the HttpError it carries. */
async function callInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub = access.InboxDomain.getByName(objectName(ref));
  const response = await fetchDomain(stub, "https://inbox.local" + path, {
    method,
    headers: {
      ...formatAuthorization(access.token),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

// inbox

/** `POST /` (auth `construct`). 409 `constructed` once it exists. */
async function createInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.Val> {
  return (
    await callInbox(access, ref, "POST", "/", { accountId: ref.accountId })
  ).json<Inbox.Val>();
}

/** `GET /` (the owner, or auth `inbox`). */
async function getInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.Val> {
  return (await callInbox(access, ref, "GET", "/")).json<Inbox.Val>();
}

/** `DELETE /` (auth `delete`). Idempotent. */
async function deleteInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<void> {
  await callInbox(access, ref, "DELETE", "/");
}

// threads

/** `POST /deliver` (repo or auth `deliver`). Idempotent by event. */
async function deliverToInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  delivery: Inbox.Delivery,
): Promise<void> {
  await callInbox(access, ref, "POST", "/deliver", delivery);
}

/** `POST /blocked` (repo `deliver`): its person blocked somebody, and the directory has it. Idempotent. */
async function tellInboxBlocked(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<void> {
  await callInbox(access, ref, "POST", "/blocked", null);
}

/** `POST /replication/deliver` (repo `replication`): ≤ Stream.MAX_EVENTS from one stream. */
async function replicateToInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Stream.Body,
): Promise<Stream.Answer> {
  return (
    await callInbox(access, ref, "POST", "/replication/deliver", body)
  ).json<Stream.Answer>();
}

/** `GET /threads` (the owner). */
async function listInboxThreads(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.ThreadsQuery,
): Promise<Inbox.ThreadsAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/threads" +
        query({
          all: q.all,
          participating: q.participating,
          since: q.since,
          before: q.before,
          repoId: q.repoId,
          place: q.place ?? null,
          reason: q.reason ?? null,
          ready: q.ready === true ? true : null,
          cursor: q.cursor,
          limit: q.limit,
          skip: skipOf(q),
        }),
    )
  ).json<Inbox.ThreadsAnswer>();
}

/** `GET /threads/count` (the owner). */
async function countInboxUnread(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.CountAnswer> {
  return (
    await callInbox(access, ref, "GET", "/threads/count")
  ).json<Inbox.CountAnswer>();
}

/** `GET /threads/:threadId` (the owner). */
async function getInboxThread(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  threadId: number,
): Promise<Inbox.Thread> {
  return (
    await callInbox(access, ref, "GET", "/threads/" + seg(threadId))
  ).json<Inbox.Thread>();
}

/** `POST /threads/read` (the owner). */
async function markInboxRead(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.ReadBody,
): Promise<Inbox.ReadAnswer> {
  return (
    await callInbox(access, ref, "POST", "/threads/read", body)
  ).json<Inbox.ReadAnswer>();
}

/** `POST /threads/unread` (the owner): undo the last markInboxRead, by when it answered. */
async function undoInboxRead(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.UnreadBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/threads/unread", body);
}

/** `POST /threads/:threadId/read` (the owner). */
async function markInboxThreadRead(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  threadId: number,
): Promise<void> {
  await callInbox(access, ref, "POST", "/threads/" + seg(threadId) + "/read");
}

/** `POST /threads/:threadId/unread` (the owner): kept for later. */
async function markInboxThreadUnread(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  threadId: number,
): Promise<void> {
  await callInbox(access, ref, "POST", "/threads/" + seg(threadId) + "/unread");
}

/** `POST /threads/:threadId/done` (the owner). */
async function markInboxThreadDone(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  threadId: number,
): Promise<void> {
  await callInbox(access, ref, "POST", "/threads/" + seg(threadId) + "/done");
}

/** `POST /subjects/read`: the caller read these subjects. */
async function markInboxSubjectsRead(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.SubjectsReadBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/subjects/read", body);
}

/** `POST /subjects/judged` (`deliver`, auth's or repo's), at a person's own Inbox: they called an agent's goal done or not yet, or the agent is gone. */
async function judgedInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.JudgedBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/subjects/judged", body);
}

/** The same from a page they have open, whose bell says what's left unread, and which can put it back. */
async function lookedAtInboxSubjects(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.SubjectsReadBody,
): Promise<Inbox.SubjectsReadAnswer> {
  return (
    await callInbox(access, ref, "POST", "/subjects/read", body)
  ).json<Inbox.SubjectsReadAnswer>();
}

// slots and wake

/** `?turn=1` and `?live=`, as a take or a channel says them. */
function takeQuery(turn: boolean, waiter: Inbox.Waiter): string {
  const p = new URLSearchParams();
  if (turn) p.set("turn", "1");
  if (waiter.live !== undefined) p.set("live", String(waiter.live));
  if (waiter.questions === true) p.set("questions", "1");
  return p.size === 0 ? "" : "?" + p.toString();
}

/**
 * `POST /deliveries/take` (the owner): what's ready now, leased; no wait. `turn`: one is starting.
 * `waiter.live`: the live generation of the window taking (githost#315), answered `moved` when the agent
 * went on in a later one.
 */
async function takeInboxDeliveries(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  turn = false,
  waiter: Inbox.Waiter = {},
): Promise<Inbox.TakeAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "POST",
      "/deliveries/take" + takeQuery(turn, waiter),
    )
  ).json<Inbox.TakeAnswer>();
}

/** `GET /deliveries/waiting` (the owner): what a take beside a turn would hand over now, not leased. */
async function waitingInboxDeliveries(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.TakeAnswer> {
  return (
    await callInbox(access, ref, "GET", "/deliveries/waiting")
  ).json<Inbox.TakeAnswer>();
}

/** `GET /deliveries/acknowledged` (a session of the owner's): the lines it acknowledged last. */
async function acknowledgedInboxLines(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.AcknowledgedAnswer> {
  return (
    await callInbox(access, ref, "GET", "/deliveries/acknowledged")
  ).json<Inbox.AcknowledgedAnswer>();
}

/** `POST /deliveries/again` (the same session): its conversation doesn't have these; offered again. */
async function giveInboxLinesAgain(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  lines: readonly string[],
): Promise<Inbox.AgainAnswer> {
  return (
    await callInbox(access, ref, "POST", "/deliveries/again", { lines })
  ).json<Inbox.AgainAnswer>();
}

/** `GET /ready` (the owner): what's ready for them, gone wrong first, at most `limit` (20). */
async function readyInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: {
    readonly limit?: number | undefined;
    readonly since?: number | undefined;
    readonly times?: boolean | undefined;
    /** Only these kinds (Home leaves out what it says went wrong). */
    readonly kinds?: readonly Inbox.AskKind[] | undefined;
    /** Only what somebody waits on them for, every one up to `limit` (Home's one list). */
    readonly waiting?: true | undefined;
  } = {},
): Promise<Inbox.ReadyAnswer> {
  const p = new URLSearchParams();
  if (q.limit !== undefined) p.set("limit", String(q.limit));
  if (q.since !== undefined) p.set("since", String(q.since));
  if (q.times === true) p.set("times", "1");
  if (q.kinds !== undefined) p.set("kinds", q.kinds.join(","));
  if (q.waiting === true) p.set("waiting", "1");
  const query = p.size === 0 ? "" : "?" + p.toString();
  return (
    await callInbox(access, ref, "GET", "/ready" + query)
  ).json<Inbox.ReadyAnswer>();
}

/**
 * `GET /asked` (the owner): what was written on these issues and pull requests that @mentions someone, read or
 * not; the first MAX_ASKED of them.
 */
async function askedInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  on: readonly Inbox.AskedOn[],
  messages: readonly string[] = [],
): Promise<Inbox.AskedAnswer> {
  const p = new URLSearchParams({
    ...(messages.length === 0
      ? {}
      : { messages: messages.slice(0, MAX_ASKED).join(",") }),
    on: on
      .slice(0, MAX_ASKED)
      .map((o) => `${String(o.repoId)}.${o.type}.${String(o.number)}`)
      .join(","),
  });
  return (
    await callInbox(access, ref, "GET", "/asked?" + p.toString())
  ).json<Inbox.AskedAnswer>();
}

/** The client's end of the channel, as far as it's used: Workers' WebSocket has it. */
interface ChannelSocket {
  accept(): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "message" | "close" | "error",
    listener: (event: {
      readonly data?: unknown;
      readonly code?: number;
    }) => void,
  ): void;
}

const isChannelSocket = (v: unknown): v is ChannelSocket =>
  typeof v === "object" &&
  v !== null &&
  "accept" in v &&
  "close" in v &&
  "addEventListener" in v;

const isReady = (
  v: unknown,
): v is Extract<Inbox.ChannelFrame, { readonly kind: "ready" }> =>
  typeof v === "object" &&
  v !== null &&
  "kind" in v &&
  v.kind === "ready" &&
  "delivery" in v;

/** Word that somebody answered a question of this window's (githost#841). */
const isAnswered = (v: unknown): boolean =>
  typeof v === "object" && v !== null && "kind" in v && v.kind === "answered";

/** What the channel's hello says it holds back. */
const withheldOf = (v: unknown): Inbox.Withheld =>
  typeof v === "object" &&
  v !== null &&
  "withheld" in v &&
  Array.isArray(v.withheld)
    ? { withheld: v.withheld.filter((p) => typeof p === "string") }
    : {};

/**
 * How long a wait whose time ran out goes on for the Inbox's answer to its close: one round trip, and no
 * answer comes from an Inbox that a deploy or a fault has just stopped.
 */
const CLOSE_ANSWER_MS = 2_000;

/** The Inbox's close code for a channel whose window the agent moved from (githost#315). */
const MOVED_CODE = 4001;

/**
 * What's ready, or the first to be within `ms`: one subrequest, `GET /channel` (the owner). The
 * Inbox sends what's ready as the channel opens, else when something settles, leased as a take's is,
 * and hibernates meanwhile, so the wait is held here and not in the object. A delivery may be on its
 * way when `ms` pass, so the wait closes its half and ends at the Inbox's answer: whatever was sent before that
 * has come by then, and nothing is sent after it. Null when nothing came, or
 * the Inbox closes the channel (the agent's session went to sleep). `waiter.live`: the generation of the
 * window waiting (githost#315); `moved` when the agent went on in a later one, before or during the wait.
 * One that carries questions also ends, `answered`, when somebody answers one (githost#841).
 */
async function waitForInboxDelivery(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  ms: number,
  waiter: Inbox.Waiter = {},
): Promise<Inbox.TakeAnswer> {
  const stub = access.InboxDomain.getByName(objectName(ref));
  const response = await fetchDomain(
    stub,
    "https://inbox.local/channel" + takeQuery(false, waiter),
    {
      headers: { ...formatAuthorization(access.token), Upgrade: "websocket" },
    },
  );
  const socket: unknown = Reflect.get(response, "webSocket");
  if (!isChannelSocket(socket)) {
    const error = await fromHttpErrorResponse(response);
    if (error.status === 409 && error.type === "moved")
      return { delivery: null, moved: true };
    throw error;
  }
  try {
    return await new Promise<Inbox.TakeAnswer>((resolve) => {
      let held: Inbox.Withheld = {};
      const done = (
        delivery: Inbox.Taken | null,
        why: Pick<Inbox.TakeAnswer, "moved" | "answered"> = {},
      ): void => {
        clearTimeout(timer);
        resolve({ delivery, ...held, ...why });
      };
      let timer = setTimeout(() => {
        timer = setTimeout(() => done(null), CLOSE_ANSWER_MS);
        socket.close(1000, "done");
      }, ms);
      socket.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        const frame: unknown = JSON.parse(event.data);
        if (isReady(frame)) done(frame.delivery);
        else if (isAnswered(frame)) done(null, { answered: true });
        else held = { ...held, ...withheldOf(frame) };
      });
      socket.addEventListener("close", (event) =>
        done(null, event.code === MOVED_CODE ? { moved: true } : {}),
      );
      socket.addEventListener("error", () => done(null));
      socket.accept();
    });
  } finally {
    socket.close(1000, "done");
  }
}

/** `POST /deliveries/:deliveryId/ack` (the owner). Idempotent. */
async function ackInboxDelivery(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  deliveryId: string,
): Promise<void> {
  await callInbox(
    access,
    ref,
    "POST",
    "/deliveries/" + seg(deliveryId) + "/ack",
  );
}

/** `POST /asleep` (auth `asleep`). */
async function inboxAsleep(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.AsleepBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/asleep", body);
}

/** `POST /left` (auth `asleep`): another session went on from this one (githost#742). */
async function inboxLeft(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.LeftBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/left", body);
}

/** `POST /waits` (auth `waits`): why a message to the agent would wait now (githost#200). */
async function inboxWaits(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.WaitsBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/waits", body);
}

/** `POST /lost` (repo `wake-lost`): a wake for the agent was lost in the queue (githost#668). */
async function inboxWakeLost(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<void> {
  await callInbox(access, ref, "POST", "/lost");
}

/** `POST /person-said` (auth `person-said`): what a person said to the agent by a press (githost#918). */
async function inboxPersonSaid(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.PersonSaid,
): Promise<void> {
  await callInbox(access, ref, "POST", "/person-said", body);
}

/** `POST /question-answered` (auth `question-answered`): whether the plugin that asked hears of it (githost#841). */
async function inboxQuestionAnswered(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.QuestionAnsweredBody,
): Promise<Inbox.QuestionAnsweredAnswer> {
  return (
    await callInbox(access, ref, "POST", "/question-answered", body)
  ).json<Inbox.QuestionAnsweredAnswer>();
}

/** `POST /let-in` (auth `let-in`). */
async function inboxLetIn(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<void> {
  await callInbox(access, ref, "POST", "/let-in");
}

/** `POST /let-in/messages` (auth `let-in`): only those. */
async function inboxLetInMessages(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.LetInMessages,
): Promise<void> {
  await callInbox(access, ref, "POST", "/let-in/messages", body);
}

// watches

/** `GET /watches` (the owner). */
async function listInboxWatches(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.PageQuery,
): Promise<Inbox.WatchesAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/watches" + query({ cursor: q.cursor, limit: q.limit, skip: skipOf(q) }),
    )
  ).json<Inbox.WatchesAnswer>();
}

/** `GET /watches/waiting` (the owner). */
async function waitingOnInboxWatch(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Older<Inbox.WatchesWaiting, "others">> {
  return (await callInbox(access, ref, "GET", "/watches/waiting")).json<
    Older<Inbox.WatchesWaiting, "others">
  >();
}

// subscriptions

/** `GET /subscriptions` (the owner). */
async function listInboxSubscriptions(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.PageQuery,
): Promise<Inbox.SubscriptionsAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/subscriptions" +
        query({ cursor: q.cursor, limit: q.limit, skip: skipOf(q) }),
    )
  ).json<Inbox.SubscriptionsAnswer>();
}

// involved

/** `GET /involved` (the owner, or auth `involved`). */
async function searchInboxInvolved(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.InvolvedQuery,
): Promise<Inbox.InvolvedAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/involved" + query({ q: q.q, cursor: q.cursor, limit: q.limit }),
    )
  ).json<Inbox.InvolvedAnswer>();
}

/** `GET /open-work` (the owner, or auth `involved`). */
async function listInboxOpenWork(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.PageQuery,
): Promise<Inbox.InvolvedAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/open-work" + query({ cursor: q.cursor, limit: q.limit }),
    )
  ).json<Inbox.InvolvedAnswer>();
}

// mutes

/** `GET /mutes` (the owner). */
async function listInboxMutes(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  q: Inbox.PageQuery,
): Promise<Inbox.MutesAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/mutes" + query({ cursor: q.cursor, limit: q.limit, skip: skipOf(q) }),
    )
  ).json<Inbox.MutesAnswer>();
}

/** `GET /mutes/:kind/:key` (the owner): one mute in force, or null when there's none. */
async function getInboxMute(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  kind: Inbox.MuteKind,
  key: string,
): Promise<Inbox.Mute | null> {
  try {
    return (
      await callInbox(
        access,
        ref,
        "GET",
        "/mutes/" + seg(kind) + "/" + seg(key),
      )
    ).json<Inbox.Mute>();
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
}

/** `PUT /mutes/:kind/:key` (the owner). */
async function putInboxMute(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  kind: Inbox.MuteKind,
  key: string,
  body: Inbox.MutePut,
): Promise<Inbox.Mute> {
  return (
    await callInbox(
      access,
      ref,
      "PUT",
      "/mutes/" + seg(kind) + "/" + seg(key),
      body,
    )
  ).json<Inbox.Mute>();
}

/** `DELETE /mutes/:kind/:key` (the owner). */
async function deleteInboxMute(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  kind: Inbox.MuteKind,
  key: string,
): Promise<void> {
  await callInbox(
    access,
    ref,
    "DELETE",
    "/mutes/" + seg(kind) + "/" + seg(key),
  );
}

// push

/** `GET /devices` (the owner). */
async function listInboxDevices(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.DevicesAnswer> {
  return (
    await callInbox(access, ref, "GET", "/devices")
  ).json<Inbox.DevicesAnswer>();
}

/** `PUT /devices/:deviceId` (the owner). */
async function putInboxDevice(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  deviceId: string,
  body: Inbox.DevicePut,
): Promise<Inbox.Device> {
  return (
    await callInbox(access, ref, "PUT", "/devices/" + seg(deviceId), body)
  ).json<Inbox.Device>();
}

/** `PATCH /devices/:deviceId` (the owner). */
async function patchInboxDevice(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  deviceId: string,
  body: Inbox.DevicePatch,
): Promise<Inbox.Device> {
  return (
    await callInbox(access, ref, "PATCH", "/devices/" + seg(deviceId), body)
  ).json<Inbox.Device>();
}

/** `DELETE /devices/:deviceId` (the owner). */
async function deleteInboxDevice(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  deviceId: string,
): Promise<void> {
  await callInbox(access, ref, "DELETE", "/devices/" + seg(deviceId));
}

/** `POST /devices/:deviceId/test` (the owner): one push, the one outside call, and its result. */
async function testInboxDevice(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  deviceId: string,
): Promise<Inbox.DeviceTestAnswer> {
  return (
    await callInbox(access, ref, "POST", "/devices/" + seg(deviceId) + "/test")
  ).json<Inbox.DeviceTestAnswer>();
}

/**
 * `GET /stats?hours=` (the owner, or a site administrator on api's `notification-stats` seal):
 * the last `hours` hours that counted anything; a week when not given.
 */
async function inboxStats(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  hours?: number,
): Promise<Inbox.StatsAnswer> {
  return (
    await callInbox(
      access,
      ref,
      "GET",
      "/stats" + (hours === undefined ? "" : "?hours=" + String(hours)),
    )
  ).json<Inbox.StatsAnswer>();
}

/** `POST /messages` (any principal): a message to this Inbox's owner. */
async function messageInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.MessageBody,
): Promise<Inbox.MessageAnswer> {
  return (
    await callInbox(access, ref, "POST", "/messages", body)
  ).json<Inbox.MessageAnswer>();
}

/** `GET /messages/:messageId` (its sender, or the owner): when it was sent, and when it was read. */
async function messageStateInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  messageId: string,
): Promise<Inbox.MessageState> {
  return (
    await callInbox(access, ref, "GET", "/messages/" + seg(messageId))
  ).json<Inbox.MessageState>();
}

/** `POST /marks/:thing` (the owner): move a read marker, answering where it stood. */
async function markInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  thing: string,
  body: Inbox.MarkBody,
): Promise<Inbox.MarkAnswer> {
  return (
    await callInbox(access, ref, "POST", "/marks/" + seg(thing), body)
  ).json<Inbox.MarkAnswer>();
}

/** `POST /visit` (the owner): a look at Home, answering where "since" counts from. */
async function visitInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<Inbox.VisitAnswer> {
  return (
    await callInbox(access, ref, "POST", "/visit")
  ).json<Inbox.VisitAnswer>();
}

/** `PUT /retired` (auth `retire`): the agent is retired. Idempotent. */
async function retireInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.RetiredBody,
): Promise<void> {
  await callInbox(access, ref, "PUT", "/retired", body);
}

/** `PUT /chain` (auth `chain`): who the agent answers to now. Idempotent. */
async function hearChain(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  chain: Inbox.Chain,
): Promise<void> {
  await callInbox(access, ref, "PUT", "/chain", chain);
}

/**
 * `POST /held` (repo `forward`), at a sender's own Inbox: one more send while its other acts are
 * refused, or HttpError 429 `held-rate` with when the next may go.
 */
async function heldInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
): Promise<void> {
  await callInbox(access, ref, "POST", "/held", {});
}

/** `POST /answered` (repo `forward`), at a person's own Inbox: they wrote to an agent of theirs. */
async function answeredInbox(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.AnsweredBody,
): Promise<void> {
  await callInbox(access, ref, "POST", "/answered", body);
}

/** `POST /forwarded/deliveries` (repo `forward`): from a retired agent's Inbox. Idempotent by event. */
async function forwardInboxDeliveries(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.ForwardedDeliveries,
): Promise<void> {
  await callInbox(access, ref, "POST", "/forwarded/deliveries", body);
}

/** `POST /forwarded/message` (repo `forward`): 404 when the sender may not message this account. */
async function forwardInboxMessage(
  access: Inbox.DomainAccess,
  ref: Inbox.Ref,
  body: Inbox.ForwardedMessage,
): Promise<Inbox.MessageAnswer> {
  return (
    await callInbox(access, ref, "POST", "/forwarded/message", body)
  ).json<Inbox.MessageAnswer>();
}

export {
  hearChain,
  retireInbox as retired,
  forwardInboxDeliveries as forwardDeliveries,
  forwardInboxMessage as forwardMessage,
  judgedInbox as judged,
  answeredInbox as answered,
  heldInbox as held,
  takeInboxDeliveries as take,
  waitingInboxDeliveries as waiting,
  acknowledgedInboxLines as acknowledged,
  giveInboxLinesAgain as giveAgain,
  readyInbox as ready,
  askedInbox as asked,
  waitForInboxDelivery as waitForDelivery,
  markInbox as mark,
  visitInbox as visit,
  messageInbox as message,
  messageStateInbox as messageState,
  ackInboxDelivery as ack,
  countInboxUnread as count,
  createInbox as create,
  deleteInbox as delete,
  deleteInboxDevice as deleteDevice,
  deleteInboxMute as deleteMute,
  deliverToInbox as deliver,
  tellInboxBlocked as blocked,
  getInbox as get,
  getInboxMute as getMute,
  getInboxThread as thread,
  inboxAsleep as asleep,
  inboxLeft as left,
  inboxWaits as waits,
  inboxLetIn as letIn,
  inboxLetInMessages as letInMessages,
  inboxPersonSaid as personSaid,
  inboxQuestionAnswered as questionAnswered,
  inboxWakeLost as wakeLost,
  inboxStats as stats,
  listInboxDevices as devices,
  listInboxMutes as mutes,
  listInboxOpenWork as openWork,
  listInboxThreads as threads,
  listInboxSubscriptions as subscriptions,
  listInboxWatches as watches,
  waitingOnInboxWatch as waitingOnWatch,
  markInboxRead as markRead,
  undoInboxRead as undoRead,
  lookedAtInboxSubjects as lookedAtSubjects,
  markInboxSubjectsRead as markSubjectsRead,
  markInboxThreadDone as markThreadDone,
  markInboxThreadRead as markThreadRead,
  markInboxThreadUnread as markThreadUnread,
  patchInboxDevice as patchDevice,
  putInboxDevice as putDevice,
  putInboxMute as putMute,
  replicateToInbox as replicate,
  searchInboxInvolved as involved,
  testInboxDevice as testDevice,
};
