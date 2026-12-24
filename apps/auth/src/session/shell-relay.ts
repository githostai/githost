// An open way into a machine (a terminal, gh's tunnel, what follows or watches it), relayed through the
// Account that let it in. It lasts as long as the credential that opened it, and as long as its person may be
// there: ending a token, signing out of a browser or losing the machine closes what it opened.
//
// - **What this object's own rows can answer** (all of it for a codespace of one's own; for an agent's machine,
//   whether its person is still above the agent) is asked after every request the object handles, and as each
//   run of its queue ends (askAll), so what ends it closes it there and then.
// - **What another object has to say** is asked every minute while anything is open, by a queued message
//   (relay-actor.ts), once for each sign-in or token, however many terminals it opened (askAway).
//
// An alarm asks, and not a timer here, because a timer's calls count against the request that opened the
// connection: they'd grow with how long it stays open, past what auth's requests may make. An alarm's are its own.
// Never the traffic's either, so a terminal nobody types in ends as one in use does.

// Unasked calls: none here. While a relay is open the queue asks about it each minute (relay-actor.ts), at most
// ASKED_MOST sign-ins and tokens in an alarm, whose budget holds them. A relay's own timer and messages call nothing.
//
// Access ends: at once for what this Account's own rows say, and within about a minute for the rest, as above.
import { failureLine } from "@githost/lib/failure-line";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import type * as RelayActor from "./relay-actor.ts";

/** Why githost closes one: a code of its own, and what a terminal says, at most 123 bytes. */
interface ShellShut {
  readonly code: number;
  readonly reason: string;
}

/** The sign-in or token that opened it ended. */
const CREDENTIAL_ENDED: ShellShut = {
  code: 4401,
  reason: "The sign-in or token that opened this has ended.",
};
/** Its person may no longer be in this machine. */
const NOT_YOURS: ShellShut = {
  code: 4403,
  reason: "This is no longer yours to open.",
};
/** Nobody could say, for UNANSWERED_MS. */
const UNANSWERED: ShellShut = {
  code: 4503,
  reason:
    "githost couldn't check that this is still yours to open. Open it again to go on.",
};
/** How often what another object has to say is asked. */
const ASK_EVERY_MS = 60_000;
/** One asked this lately isn't asked again: it was opened, or asked for, just before. */
const ASKED_LATELY_MS = 10_000;
/** The most sign-ins and tokens one queued message asks about, side by side; the next follows at once. */
const ASKED_MOST = 8;
/** The most calls asking about one of them makes (SessionOps.stillLetIn). */
const ASK_COST = 2;
/** How long one may take to answer: a silent object holds up what else is queued no longer than this. */
const ANSWERS_WITHIN_MS = 5_000;
/**
 * How long the question may go unanswered before it closes. Long enough that an object silent for some minutes, as
 * while a deploy settles, closes nothing of somebody who lost nothing. While it's silent, nobody ends anything there.
 */
const UNANSWERED_MS = 15 * 60_000;

/** The subprotocol of `gh codespace ssh`'s tunnel: the Dev Tunnels relay's, for whoever dials in. */
const TUNNEL = "tunnel-relay-client";
/**
 * How long a tunnel's machine has to say why it ends, once told (githost#845): `gh` shows no WebSocket's reason, so
 * githostd prints it in the person's own shell, ends its SSH server, and closes.
 */
const SAYS_WITHIN_MS = 2_000;

type Answer = ShellShut | null;

/** What an asking is made with: the alarm's own, never the request's that opened it. */
type Asking = Pick<Account.ContextAccess, "context" | "rid" | "asked">;

interface ShellRelay {
  /** The storage of the object that relays it. */
  readonly storage: DurableObjectStorage;
  /** What that object's own rows say of it: whether it's to close, and why; null to go on. */
  readonly here: () => Answer;
  /** What another object has to say; null where nothing is. */
  readonly away: {
    /** Whose sign-in or token opened it, and which: asked about once for all it opened. */
    readonly openedWith: string;
    /** At most ASK_COST calls. It throws when it can't be asked. */
    readonly ask: (access: Asking) => Promise<Answer>;
  } | null;
  /** Called once, when either end closes. */
  readonly ended: () => void;
  /** The subprotocol the 101 says. */
  readonly protocol: string | undefined;
}

/** One that's open. */
interface ShellOpen {
  readonly how: ShellRelay;
  readonly close: (shut: ShellShut) => void;
  /** When another object was last asked: as it opened, to begin with. */
  askedAt: number;
  /** When the asking first failed since it was last answered; undefined while it's answered. */
  unansweredSince: number | undefined;
}

/** A machine that answered with a WebSocket nobody asked for: it's closed, and the call it answered is a 502. */
function unasked(door: WebSocket): HttpError {
  door.accept();
  door.close(1011, "not asked for");
  return new HttpError({
    status: 502,
    type: "machine-unanswered",
    message: "Its machine answered with something else: try again",
  });
}

/** What's open in each object, by its storage: gone with the object's memory, as its WebSockets are. */
const relays = new WeakMap<DurableObjectStorage, Set<ShellOpen>>();

/** What's open under `storage`: a copy, as one that closes takes itself off the list. */
const openIn = (storage: DurableObjectStorage): readonly ShellOpen[] => [
  ...(relays.get(storage) ?? []),
];

/** Close `one` if its object's own rows say so. */
function askHere(one: ShellOpen): void {
  try {
    const answer = one.how.here();
    if (answer !== null) one.close(answer);
  } catch (error) {
    // Asked again after the next request or queued message.
    console.error(failureLine("machine shell: asking its own rows", error));
  }
}

/** Ask every relay under `storage` what its own rows say. Reads a few rows for each; none when nothing's open. */
function askAll(storage: DurableObjectStorage): void {
  for (const one of openIn(storage)) askHere(one);
}

/** `asked`, or a throw once it has taken ANSWERS_WITHIN_MS. */
async function soon(asked: Promise<Answer>): Promise<Answer> {
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => reject(new Error("no answer in time")),
    ANSWERS_WITHIN_MS,
  );
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ask once about what one sign-in or token opened, `opened`, and close all of it on a no. */
async function askAbout(
  access: Asking,
  opened: readonly ShellOpen[],
  now: number,
): Promise<void> {
  const away = opened[0]?.how.away;
  if (away === undefined || away === null) return;
  for (const one of opened) one.askedAt = now;
  try {
    const answer = await soon(away.ask(access));
    for (const one of opened) {
      one.unansweredSince = undefined;
      if (answer !== null) one.close(answer);
    }
  } catch (error) {
    console.error(
      failureLine("machine shell: asking whether it may go on", error),
    );
    for (const one of opened) {
      one.unansweredSince ??= now;
      if (now - one.unansweredSince >= UNANSWERED_MS) one.close(UNANSWERED);
    }
  }
}

/**
 * Ask the other objects about what's open in this one: at most ASKED_MOST sign-ins and tokens, those asked longest
 * ago first. Then queue the next asking, at once if more are due, and none once nothing is open.
 */
async function askAway(access: Asking, now: number): Promise<void> {
  const { storage } = access.context;
  const due = new Map<string, ShellOpen[]>();
  for (const one of openIn(storage).toSorted((a, b) => a.askedAt - b.askedAt)) {
    const { away } = one.how;
    if (away === null || now - one.askedAt < ASKED_LATELY_MS) continue;
    const opened = due.get(away.openedWith) ?? [];
    due.set(away.openedWith, [...opened, one]);
  }
  await Promise.all(
    [...due.values()]
      .slice(0, ASKED_MOST)
      .map((opened) => askAbout(access, opened, now)),
  );
  if (openIn(storage).length > 0)
    queueAsk(storage, due.size > ASKED_MOST ? now : now + ASK_EVERY_MS);
}

/** Ask at `at`, or sooner where that's already queued, which writes nothing. */
function queueAsk(storage: DurableObjectStorage, at: number): void {
  QueueSql.ensure<RelayActor.Message>(
    storage.sql,
    { type: "relay/ask" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: at },
  );
}

/** Relay `door`, a machine's WebSocket, to the caller: the 101 to answer with. */
function relayShell(door: WebSocket, how: ShellRelay): Response {
  door.accept();
  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  server.accept();
  let open = true;
  const opened = Date.now();
  // gh's tunnel says who ended it, and how, since nothing else records a WebSocket's end (#683).
  const end = (code: number, reason: string, by: string): void => {
    if (!open) return;
    open = false;
    relays.get(how.storage)?.delete(one);
    if (how.protocol === TUNNEL)
      console.log(
        "machine/tunnel: closed by",
        by,
        code,
        reason.slice(0, 120),
        "after",
        Date.now() - opened,
        "ms",
      );
    try {
      how.ended();
    } catch (error) {
      console.error(failureLine("machine shell: recording its close", error));
    }
    const shown = code === 1005 || code === 1006 ? 1000 : code;
    for (const ws of [door, server])
      try {
        ws.close(shown, reason);
      } catch {
        // Already closed.
      }
  };
  /** Why it's ending, once githost has decided and its machine is saying so. */
  let ending: ShellShut | undefined;
  const close = (shut: ShellShut): void => {
    if (!open || ending !== undefined) return;
    if (how.protocol !== TUNNEL) return end(shut.code, shut.reason, "githost");
    // From here nothing of the person's reaches the machine. What the machine sends still reaches them, until it
    // closes or its time is up, whichever is first.
    ending = shut;
    relays.get(how.storage)?.delete(one);
    // gh's own are all binary, so text can only be githost's. A machine that doesn't know this one ignores it.
    try {
      door.send(JSON.stringify({ ending: shut.reason }));
    } catch {
      return end(shut.code, shut.reason, "githost");
    }
    setTimeout(() => end(shut.code, shut.reason, "githost"), SAYS_WITHIN_MS);
  };
  /** The other side closed, or failed: with githost's own reason where it was ending already. */
  const closed = (code: number, reason: string, by: string): void =>
    ending === undefined
      ? end(code, reason, by)
      : end(ending.code, ending.reason, "githost");
  const one: ShellOpen = {
    how,
    close,
    askedAt: opened,
    unansweredSince: undefined,
  };
  server.addEventListener("message", (event) => {
    if (ending !== undefined) return;
    try {
      door.send(event.data as string | ArrayBuffer);
    } catch {
      closed(1011, "the machine went away", "machine");
    }
  });
  door.addEventListener("message", (event) => {
    try {
      server.send(event.data as string | ArrayBuffer);
    } catch {
      closed(1000, "closed", "client");
    }
  });
  server.addEventListener("close", (e) => closed(e.code, e.reason, "client"));
  door.addEventListener("close", (e) => closed(e.code, e.reason, "machine"));
  server.addEventListener("error", () => closed(1011, "error", "client"));
  door.addEventListener("error", () =>
    closed(1011, "the machine went away", "machine"),
  );
  relays.set(
    how.storage,
    (relays.get(how.storage) ?? new Set<ShellOpen>()).add(one),
  );
  // What let it in was read before its machine answered: asked once more now that it's listed.
  askHere(one);
  if (openIn(how.storage).includes(one))
    queueAsk(how.storage, opened + ASK_EVERY_MS);
  return new Response(null, {
    status: 101,
    webSocket: client,
    ...(how.protocol === undefined
      ? {}
      : { headers: { "Sec-WebSocket-Protocol": how.protocol } }),
  });
}

export type { Answer, Asking };
export {
  ASKED_MOST,
  ASK_COST,
  ASK_EVERY_MS,
  CREDENTIAL_ENDED,
  NOT_YOURS,
  UNANSWERED,
  UNANSWERED_MS,
  askAll,
  askAway,
  relayShell as relay,
  unasked,
};
