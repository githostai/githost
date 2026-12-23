// What's typed in a terminal, until the machine says it has it (githost/program#474). It goes in while it's fresh or
// not at all: before the connection is there, and on one whose machine has gone quiet, such as a laptop whose lid
// was closed, which reads what was sent to it when it wakes. Much later, a command somebody had forgotten would run
// by surprise.
//
// The machine gives its time with each answer, and the last one goes back ahead of what's typed next, so it can
// refuse what comes too late (githostd's terminals.rs, `Typing`). After a pause that time is always old: a refusal
// then only means sending the same keys again with the new one, if they were typed just now by this page's own
// clock. The two clocks are never compared.
//
// A new time ends a refusal, so it goes back only once everything sent is answered. Given sooner, while a refusal
// may be on its way here, it would let in the end of a command ahead of the middle that was refused.
//
// Kept in the page's memory alone, and only until it's answered or given up.

/** How long what's typed may wait. Opening takes up to about 9 s on githost.ai, and githostd's TYPED_LATE is the same. */
export const HOLD_MS = 10_000;
/**
 * How long the machine may leave typing unanswered before the page says so: twice as long as its last answer took,
 * within these. On a slow connection, such as a train's, a fixed 2 s would say it at every word and take it back.
 */
export const QUIET_MS = 2_000;
export const QUIET_MOST_MS = 6_000;

/**
 * What became of it. `waits`: for the connection, or for an answer. `unsent`: thrown away. `unsure`: the connection
 * dropped before the machine said it had it. After the last two nothing more is taken until they ask to type again,
 * since the end of a command without its start could be another command.
 */
export type Typed = "none" | "waits" | "unsent" | "unsure";

/** What the machine says of what it has been typed, on this connection. */
export interface Took {
  /** All it has taken, in bytes. */
  readonly took: number;
  readonly now: number;
  /** Nothing since was taken. */
  readonly refused: boolean;
}

export interface TypedIn {
  /** They typed this: sent, kept or left out. */
  typed: (text: string) => void;
  /** The connection is there, with the machine's time; undefined from a githostd that takes everything as it comes. */
  opened: (now: number | undefined) => void;
  /** The machine sent something, so it's there. */
  heard: () => void;
  took: (said: Took) => void;
  /** The connection dropped. */
  dropped: () => void;
  /** All that was typed is answered, and nothing is left to say of it. */
  settled: () => boolean;
  /** They asked to type again, having been told. */
  again: () => void;
  /** The terminal has ended, or the page is done with it. */
  stop: () => void;
}

interface Piece {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly at: number;
  /** When it last went out, which times the machine's answer; `at` until it does. */
  sent: number;
  /** Given up here, though the machine may yet say it had it. */
  dropped: boolean;
}

export function typedIn(on: {
  readonly send: (bytes: Uint8Array<ArrayBuffer>) => void;
  /** Give the machine back the time it gave. */
  readonly knowing: (now: number) => void;
  readonly told: (now: Typed) => void;
}): TypedIn {
  const encode = new TextEncoder();
  let state: Typed = "none";
  let pieces: Piece[] = [];
  /** The connection: the machine's time, the one last given back, and how much it has said it took. */
  let line:
    | { now: number | undefined; gave: number | undefined; took: number }
    | undefined;
  let heardAt = 0;
  let quiet = QUIET_MS;
  /** Something typed was left out, after what was given up. */
  let leftOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const now = (next: Typed): void => {
    if (next === state) return;
    state = next;
    on.told(next);
  };
  /** Give the machine back its newest time. */
  const give = (): void => {
    if (line?.now === undefined || line.now === line.gave) return;
    line.gave = line.now;
    on.knowing(line.now);
  };
  const send = (piece: Piece): void => {
    if (line === undefined) return;
    piece.sent = Date.now();
    on.send(piece.bytes);
  };
  const giveUp = (): void => {
    // One never sent can't be answered.
    if (line === undefined) pieces = [];
    for (const piece of pieces) piece.dropped = true;
    leftOut = false;
    now("unsent");
  };
  /** Say where what's waiting stands, and look again when that would change. */
  const look = (): void => {
    clearTimeout(timer);
    const oldest = pieces.find((piece) => !piece.dropped);
    if (oldest === undefined) {
      if (state === "waits") now("none");
      return;
    }
    // While the machine is sending, it's there, and its answer is behind what it's sending.
    const since = line === undefined ? oldest.at : Math.max(oldest.at, heardAt);
    const waited = Date.now() - since;
    if (waited >= HOLD_MS) {
      giveUp();
      return;
    }
    const says = line === undefined || waited >= quiet;
    now(says ? "waits" : "none");
    timer = setTimeout(look, (says ? HOLD_MS : quiet) - waited);
  };

  return {
    typed: (text) => {
      if (state === "unsent" || state === "unsure") {
        leftOut = true;
        return;
      }
      const at = Date.now();
      const piece = {
        bytes: encode.encode(text),
        at,
        sent: at,
        dropped: false,
      };
      if (pieces.length === 0) give();
      send(piece);
      if (line !== undefined && line.now === undefined) return;
      pieces.push(piece);
      look();
    },
    opened: (at) => {
      line = { now: at, gave: undefined, took: 0 };
      heardAt = Date.now();
      give();
      for (const piece of pieces) send(piece);
      if (at === undefined) pieces = [];
      look();
    },
    heard: () => {
      heardAt = Date.now();
      if (state === "waits") look();
    },
    took: (said) => {
      if (line === undefined) return;
      line.now = said.now;
      let more = said.took - line.took;
      line.took = said.took;
      let had = false;
      while (more > 0) {
        const piece = pieces.shift();
        if (piece === undefined) break;
        more -= piece.bytes.length;
        quiet = Math.min(
          Math.max(2 * (Date.now() - piece.sent), QUIET_MS),
          QUIET_MOST_MS,
        );
        had ||= piece.dropped;
      }
      if (said.refused) {
        // None of the rest went in, and none will: again, if it's all still fresh.
        pieces = pieces.filter((piece) => !piece.dropped);
        const oldest = pieces[0];
        if (oldest !== undefined && Date.now() - oldest.at >= HOLD_MS) {
          giveUp();
          pieces = [];
        }
        if (pieces.length > 0) give();
        for (const piece of pieces) send(piece);
      } else if (
        // Given up, and it went in after all.
        had &&
        state === "unsent" &&
        !pieces.some((piece) => piece.dropped)
      )
        now(leftOut ? "unsure" : "none");
      look();
    },
    dropped: () => {
      if (line === undefined) return;
      line = undefined;
      const unanswered = pieces.some((piece) => !piece.dropped);
      pieces = [];
      if (unanswered) now("unsure");
      look();
    },
    settled: () => state === "none" && pieces.length === 0,
    again: () => {
      if (state === "unsent" || state === "unsure") now("none");
    },
    stop: () => {
      clearTimeout(timer);
      pieces = [];
      line = undefined;
      now("none");
    },
  };
}
