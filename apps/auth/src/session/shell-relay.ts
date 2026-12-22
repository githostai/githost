// An open way into a machine (a terminal, gh's tunnel, what follows or watches it), relayed through the
// Account that let it in. It lasts as long as the credential that opened it, and as long as its person may be
// there: ending a token, signing out of a browser or losing the machine closes what it opened.
//
// Both are asked again while it's open, on a clock and never on its traffic, so a terminal nobody types in
// ends as one in use does. What this object's own rows can answer (all of it for a codespace of one's own; for an
// agent's machine, whether its person is still above the agent) is asked too after every request and queued
// message the object handles (askAll), so what ends it closes it there and then.

import { HttpError } from "@githost/lib/http-error";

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
/** As long as one may last (`lasts`). */
const WEEK_OVER: ShellShut = {
  code: 4408,
  reason: "Open for a week: open it again to go on.",
};
/** Nobody could say, UNANSWERED_MOST times in a row. */
const UNANSWERED: ShellShut = {
  code: 4503,
  reason:
    "githost couldn't check that this is still yours to open. Open it again to go on.",
};
/** How many times in a row the question may go unanswered before it closes. */
const UNANSWERED_MOST = 5;

type Answer = ShellShut | null;

interface ShellRelay {
  /** Whether it's to close, and why; null to go on. It throws when it can't be asked. */
  readonly ask: () => Answer | Promise<Answer>;
  /** How often that's asked, ms. */
  readonly every: number;
  /** The longest it stays open, ms; null for as long as `ask` lets it. */
  readonly lasts: number | null;
  /** What `storage`'s own rows say of it, asked by its askAll; null where they say nothing. */
  readonly here: {
    readonly storage: object;
    readonly ask: () => Answer;
  } | null;
  /** Called once, when either end closes. */
  readonly ended: () => void;
  /** The subprotocol the 101 says. */
  readonly protocol: string | undefined;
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
const relays = new WeakMap<object, Set<() => void>>();

/** Ask every relay listed under `storage` whether it's to close. Reads a few rows for each; none when nothing's open. */
function askAll(storage: object): void {
  // A copy: one that closes takes itself off the list.
  for (const check of [...(relays.get(storage) ?? [])]) check();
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
    clearInterval(timer);
    if (how.here !== null) relays.get(how.here.storage)?.delete(checkHere);
    if (how.protocol === "tunnel-relay-client")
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
      console.error("machine shell: recording its close", error);
    }
    const shown = code === 1005 || code === 1006 ? 1000 : code;
    for (const ws of [door, server])
      try {
        ws.close(shown, reason);
      } catch {
        // Already closed.
      }
  };
  let asking = false;
  let unanswered = 0;
  const heard = (answer: Answer): void => {
    asking = false;
    unanswered = 0;
    if (answer !== null) end(answer.code, answer.reason, "githost");
  };
  const unheard = (error: unknown): void => {
    asking = false;
    unanswered += 1;
    console.error("machine shell: asking whether it may go on", error);
    if (unanswered >= UNANSWERED_MOST)
      end(UNANSWERED.code, UNANSWERED.reason, "githost");
  };
  const check = (): void => {
    if (!open || asking) return;
    if (how.lasts !== null && Date.now() - opened >= how.lasts) {
      end(WEEK_OVER.code, WEEK_OVER.reason, "githost");
      return;
    }
    asking = true;
    try {
      const answer = how.ask();
      if (answer instanceof Promise) void answer.then(heard, unheard);
      else heard(answer);
    } catch (error) {
      unheard(error);
    }
  };
  const checkHere = (): void => {
    if (!open || how.here === null) return;
    try {
      const answer = how.here.ask();
      if (answer !== null) end(answer.code, answer.reason, "githost");
    } catch (error) {
      // Asked again after the next request, and by the clock.
      console.error("machine shell: asking its own rows", error);
    }
  };
  const timer = setInterval(check, how.every);
  server.addEventListener("message", (event) => {
    try {
      door.send(event.data as string | ArrayBuffer);
    } catch {
      end(1011, "the machine went away", "machine");
    }
  });
  door.addEventListener("message", (event) => {
    try {
      server.send(event.data as string | ArrayBuffer);
    } catch {
      end(1000, "closed", "client");
    }
  });
  server.addEventListener("close", (e) => end(e.code, e.reason, "client"));
  door.addEventListener("close", (e) => end(e.code, e.reason, "machine"));
  server.addEventListener("error", () => end(1011, "error", "client"));
  door.addEventListener("error", () =>
    end(1011, "the machine went away", "machine"),
  );
  if (how.here !== null) {
    const listed = relays.get(how.here.storage) ?? new Set();
    relays.set(how.here.storage, listed.add(checkHere));
    // What let it in was read before its machine answered: asked once more now that it's listed.
    checkHere();
  }
  return new Response(null, {
    status: 101,
    webSocket: client,
    ...(how.protocol === undefined
      ? {}
      : { headers: { "Sec-WebSocket-Protocol": how.protocol } }),
  });
}

export type { Answer };
export {
  CREDENTIAL_ENDED,
  NOT_YOURS,
  UNANSWERED,
  UNANSWERED_MOST,
  WEEK_OVER,
  askAll,
  relayShell as relay,
  unasked,
};
