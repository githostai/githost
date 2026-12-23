// A person's own computer's machine door (program#474), reached through its runner's own connection, since nothing
// reaches into a computer. The engine's relay (machine-door.ts) does for it what it does for a container: the
// door's allow-list of ops, query and headers, and a live connection piped through. Only its port differs: each
// call is asked down the runner's socket as a `door` frame, with a random id, and githost-runner dials back
// `GET /door/:id` once (crates/githostd/src/door_bridge.rs), on a WebSocket of its own for that one call.
//
// - A call that answers: its body sent as binary messages, then `{"end":true}`; back come `{"status","headers"}`,
//   the body as binary messages, and `{"end":true}`.
// - A live one (shell, follow, watch, tunnel): the dial-back is the door's WebSocket, passed through as it comes.
//   A door that refuses it closes the dial-back with `4000 + its status`.
//
// The id is 256 bits, taken once, and only by this runner's own credential at its own queue (api's
// `/api/runner/door/:id` goes to the queue its credential names). A runner that doesn't dial back within DIAL_MS
// is offline to whoever asked. Nothing here is stored: waiting calls and open dial-backs live in this object's
// memory, and end with it, as the page's own call does.
//
// Unasked calls: none. Its timers end a wait or close a socket.
//
// Access ends: at once when the computer is removed (`closeAll`). When the person at the other end loses their access,
// auth's relay (session/shell-relay.ts) closes its end, and this one with it.
import type {
  MessageEvent,
  ReadableStreamReadResult,
} from "@cloudflare/workers-types";
import {
  relay,
  Visits,
  type DoorPort,
  type MachineOp,
} from "@githost/engine/machine-door";
import { pipeShell } from "@githost/engine/machine-shell";
import { HttpError } from "@githost/lib/http-error";
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as LinkOps from "./link-ops.ts";

/** How long a computer has to dial back. */
const DIAL_MS = 10_000;
/** How long an answer may go without a message before it's given up on. */
const QUIET_MS = 120_000;

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** A computer that can't be reached now: answered to its person as OFFLINE says (offlineAnswer). */
const offline = (): HttpError =>
  new HttpError({
    status: 409,
    type: "offline",
    message: "The computer is offline",
  });

/** 409 `offline`, naming the computer, so its person's page can say which and link to it. */
function offlineAnswer(context: Ctx.Context): Response {
  const { runnerId: id, name } = context.entity;
  return Response.json(
    { type: "offline", message: `${name} is offline`, computer: { id, name } },
    { status: 409, headers: { "cache-control": "no-store" } },
  );
}

/**
 * An answer with which computer gave it (`x-computer-id`, `x-computer-name` percent-encoded), since an agent can move
 * between one look and the next. A live connection passes as it came.
 */
function named(context: Ctx.Context, answer: Response): Response {
  if (answer.status === 101) return answer;
  const said = new Response(answer.body, answer);
  said.headers.set("x-computer-id", context.entity.runnerId);
  said.headers.set("x-computer-name", encodeURIComponent(context.entity.name));
  return said;
}

/** Calls waiting for their computer to dial back, and the dial-backs open now, in this object's memory. */
class Doors {
  readonly #waiting = new Map<string, (ws: WebSocket) => void>();
  readonly #open = new Set<WebSocket>();

  /** Ask the computer to dial back for `head`, and wait for it: its end of the dial-back, not yet accepted. */
  async dial(
    context: Ctx.Context,
    head: RunnerQueue.DoorAsked,
    now: number,
  ): Promise<WebSocket> {
    const id = hex(crypto.getRandomValues(new Uint8Array(32)));
    if (!LinkOps.knock(context, { kind: "door", id, head }, now))
      throw offline();
    return await new Promise<WebSocket>((resolve, reject) => {
      const late = setTimeout(() => {
        this.#waiting.delete(id);
        reject(offline());
      }, DIAL_MS);
      this.#waiting.set(id, (ws) => {
        clearTimeout(late);
        resolve(ws);
      });
    });
  }

  /** `GET /door/:id`: the computer dialing back. 404 for an id nobody waits for here, or one already taken. */
  answer(id: string): Response {
    const waiting = this.#waiting.get(id);
    this.#waiting.delete(id);
    if (waiting === undefined)
      throw new HttpError({ status: 404, message: "Not Found" });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.#open.add(server);
    server.addEventListener("close", () => this.#open.delete(server));
    server.addEventListener("error", () => this.#open.delete(server));
    waiting(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The computer was removed: nothing open on it stays open. */
  closeAll(): void {
    for (const ws of this.#open)
      try {
        ws.close(4403, "This computer was removed");
      } catch {
        // Already closed.
      }
    this.#open.clear();
  }

  /** How many dial-backs are open now. */
  get open(): number {
    return this.#open.size;
  }
}

/** The answer on an accepted dial-back: its status and headers, then its body as it comes. */
function answerOn(ws: WebSocket): Promise<Response> {
  return new Promise((resolve, reject) => {
    // The body, once the head has come: written as its messages arrive.
    let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    // The body's writes, one after another, failing quietly once its reader has gone.
    let order: Promise<void> = Promise.resolve();
    const then = (step: () => Promise<void>): void => {
      order = order.then(step).catch(() => undefined);
    };
    const still = (): void => {
      if (quiet !== undefined) clearTimeout(quiet);
    };
    const fail = (why: string): void => {
      still();
      const error = new HttpError({
        status: 502,
        type: "door-unanswered",
        message: why,
      });
      if (writer === undefined) reject(error);
      else void writer.abort(error).catch(() => undefined);
    };
    const stir = (): void => {
      still();
      quiet = setTimeout(() => {
        fail("The computer stopped answering");
        ws.close(1011, "quiet");
      }, QUIET_MS);
    };
    stir();
    ws.addEventListener("message", (event: MessageEvent) => {
      stir();
      const data: unknown = event.data;
      // A binary message comes as an ArrayBuffer or, on a socket made here, a Blob; written in the order it came.
      if (data instanceof ArrayBuffer || data instanceof Blob) {
        const into = writer;
        if (into !== undefined)
          then(async () =>
            into.write(
              new Uint8Array(
                data instanceof Blob ? await data.arrayBuffer() : data,
              ),
            ),
          );
        return;
      }
      if (typeof data !== "string") return;
      let said: unknown;
      try {
        said = JSON.parse(data);
      } catch {
        fail("The computer's answer wasn't understood");
        ws.close(1003, "not JSON");
        return;
      }
      if (writer !== undefined) {
        if (Reflect.get(Object(said), "end") === true) {
          still();
          const into = writer;
          then(async () => into.close());
          ws.close(1000, "done");
        }
        return;
      }
      const status: unknown = Reflect.get(Object(said), "status");
      const pairs: unknown = Reflect.get(Object(said), "headers");
      if (typeof status !== "number" || status < 200 || status > 599) {
        fail("The computer's answer had no status");
        return;
      }
      const headers = new Headers();
      const list: readonly unknown[] = Array.isArray(pairs) ? pairs : [];
      for (const pair of list)
        if (
          Array.isArray(pair) &&
          typeof pair[0] === "string" &&
          typeof pair[1] === "string"
        )
          headers.append(pair[0], pair[1]);
      const { readable, writable } = new TransformStream<
        Uint8Array,
        Uint8Array
      >();
      writer = writable.getWriter();
      resolve(
        new Response(status === 204 || status === 304 ? null : readable, {
          status,
          headers,
        }),
      );
    });
    ws.addEventListener("close", (event) => {
      still();
      if (writer === undefined)
        fail(`The computer closed it: ${String(event.code)}`);
      else {
        const into = writer;
        then(async () => into.close());
      }
    });
    ws.addEventListener("error", () =>
      fail("The computer's connection failed"),
    );
  });
}

/** The engine relay's port, through this computer's dial-backs. */
function portOf(context: Ctx.Context, doors: Doors): DoorPort {
  return {
    async fetch(input: string, init?: RequestInit): Promise<Response> {
      const url = new URL(input);
      const headers = new Headers(init?.headers);
      const upgrade = headers.get("Upgrade")?.toLowerCase() === "websocket";
      const body = init?.body ?? null;
      const passed: (readonly [string, string])[] = [];
      for (const [name, value] of headers)
        if (name !== "upgrade" && name !== "x-githost-door")
          passed.push([name, value]);
      const ws = await doors.dial(
        context,
        {
          method: init?.method ?? "GET",
          path: url.pathname + url.search,
          headers: passed,
          upgrade,
          body: body !== null,
        },
        Date.now(),
      );
      if (upgrade) return new Response(null, { status: 101, webSocket: ws });
      ws.accept();
      const answer = answerOn(ws);
      const stream = body === null ? null : new Response(body).body;
      if (stream !== null) {
        const reader: ReadableStreamDefaultReader<Uint8Array> =
          stream.getReader();
        for (;;) {
          const next: ReadableStreamReadResult<Uint8Array> =
            await reader.read();
          if (next.done) break;
          ws.send(next.value);
        }
      }
      ws.send(JSON.stringify({ end: true }));
      return await answer;
    },
  };
}

/**
 * A page's call into the computer's machine door, as auth carried it for person `by`: its person alone, asked first,
 * so anyone else learns nothing of the computer, not even whether it's connected. 403 `machine-person-only` to
 * them; 409 `offline` to its person when it can't be reached now.
 */
async function open(
  context: Ctx.Context,
  doors: Doors,
  op: MachineOp,
  request: Request,
  by: string | null,
): Promise<Response> {
  const row = context.entity;
  if (
    row.ownerType !== "User" ||
    by === null ||
    !/^[1-9]\d{0,15}$/.test(by) ||
    Number(by) !== row.ownerId
  )
    throw new HttpError({
      status: 403,
      type: "machine-person-only",
      message: "It runs on someone's own computer, which opens for them alone",
    });
  if (!LinkOps.online(context)) return offlineAnswer(context);
  try {
    return named(
      context,
      await relay(
        portOf(context, doors),
        "",
        op,
        request,
        new Visits(),
        Date.now,
        pipeShell,
      ),
    );
  } catch (error) {
    if (error instanceof HttpError && error.type === "offline")
      return offlineAnswer(context);
    throw error;
  }
}

export { DIAL_MS, Doors, open };
