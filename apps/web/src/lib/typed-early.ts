// What's typed in a terminal before its connection is there (githost/program#474): as it opens, or as it's joined
// again after a drop. Sending only what comes after would run the end of a command without its start, so it goes in
// whole or not at all. Kept in the page's memory alone, and only for as long as it waits.

/**
 * How long what's typed may wait. Opening takes up to about 9 s on githost.ai. Much later, keys somebody has
 * forgotten would run by surprise, on a screen they hadn't seen.
 */
export const HOLD_MS = 10_000;

/** What became of it: `waits` to go in, or `unsent`, thrown away, with nothing more taken until they ask to type again. */
export type Early = "none" | "waits" | "unsent";

export interface TypedEarly {
  /** They typed this: sent, kept or left out. */
  typed: (text: string) => void;
  /** The connection is there: what waits goes in. */
  opened: () => void;
  /** They asked to type again, having been told. */
  again: () => void;
  /** The terminal has ended, or the page is done with it. */
  stop: () => void;
}

export function typedEarly(on: {
  /** Whether it went: not while there's no connection. */
  readonly send: (text: string) => boolean;
  readonly told: (now: Early) => void;
}): TypedEarly {
  let state: Early = "none";
  let kept = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const now = (next: Early): void => {
    if (next === state) return;
    state = next;
    on.told(next);
  };
  const clear = (): void => {
    clearTimeout(timer);
    timer = undefined;
    kept = "";
  };
  return {
    typed: (text) => {
      if (state === "unsent") return;
      if (state === "none" && on.send(text)) return;
      kept += text;
      if (state === "waits") return;
      timer = setTimeout(() => {
        clear();
        now("unsent");
      }, HOLD_MS);
      now("waits");
    },
    opened: () => {
      if (state !== "waits" || !on.send(kept)) return;
      clear();
      now("none");
    },
    again: () => {
      if (state === "unsent") now("none");
    },
    stop: () => {
      clear();
      now("none");
    },
  };
}
