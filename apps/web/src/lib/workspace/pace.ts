// What a page that follows an agent shows, and when (program#489). An agent can read a file, change it and start a
// test within a second, then think for a minute. Going everywhere at once, nobody could see where it went; showing
// each in turn, the page would fall behind and stop being live. So each thing shows long enough to be seen, the page
// is never more than `BEHIND` late, and what it can't fit it leaves out: a glance at a file first.

/** One thing to go and see. */
export type Sight =
  /** It's looking at a file, or about to change it: its face goes there. */
  | { readonly kind: "look"; readonly path: string }
  /** A file holds something else. */
  | { readonly kind: "change"; readonly path: string }
  /** A command began, by its step's id. */
  | { readonly kind: "run"; readonly step: string }
  /** And ended. */
  | { readonly kind: "ran"; readonly step: string; readonly failed: boolean };

/** How far behind the agent the page may be, in ms. */
export const BEHIND = 2500;

/** How long each is worth on the screen before the next may take its place, in ms. */
const STAY: Readonly<Record<Sight["kind"], number>> = {
  look: 500,
  change: 1000,
  run: 700,
  ran: 900,
};

interface Waiting {
  readonly sight: Sight;
  readonly at: number;
}

/** Whether seeing `b` right after `a` moves nothing: the same file, or the same command. */
const samePlace = (a: Sight, b: Sight): boolean =>
  "path" in a && "path" in b
    ? a.path === b.path
    : "step" in a && "step" in b && a.step === b.step;

export class Pace {
  #queue: Waiting[] = [];
  #on: Waiting | undefined;

  /** Something happened, at `now` on the page's clock. */
  add(sight: Sight, now: number): void {
    const last = this.#queue.at(-1);
    // About to change it, and now it has: one thing to see.
    if (
      last !== undefined &&
      samePlace(last.sight, sight) &&
      last.sight.kind !== "run"
    )
      this.#queue.pop();
    this.#queue.push({ sight, at: now });
  }

  /** What to show at `now`, if it's time for something; otherwise in how many ms to ask again, if ever. */
  next(
    now: number,
  ): { readonly show: Sight } | { readonly wait: number | undefined } {
    this.#leaveOut(now);
    const first = this.#queue[0];
    if (first === undefined) return { wait: undefined };
    const on = this.#on;
    if (on !== undefined && !samePlace(on.sight, first.sight)) {
      const until = on.at + STAY[on.sight.kind];
      if (now < until) return { wait: until - now };
    }
    this.#queue.shift();
    this.#on = { sight: first.sight, at: now };
    return { show: first.sight };
  }

  /** Leaves out the least worth seeing until the last one waiting would show within `BEHIND`. */
  #leaveOut(now: number): void {
    while (this.#queue.length > 1 && this.#late(now) > BEHIND) {
      const i = this.#least();
      const [out] = this.#queue.splice(i, 1);
      // A command's end says nothing without its beginning.
      if (out?.sight.kind === "run") {
        const { step } = out.sight;
        this.#queue = this.#queue.filter(
          (w) => !(w.sight.kind === "ran" && w.sight.step === step),
        );
      }
    }
  }

  /** How late the last one waiting would show, if each before it stayed its time. */
  #late(now: number): number {
    const last = this.#queue.at(-1);
    if (last === undefined) return 0;
    let at = Math.max(
      now,
      this.#on === undefined ? now : this.#on.at + STAY[this.#on.sight.kind],
    );
    for (const w of this.#queue.slice(0, -1)) at += STAY[w.sight.kind];
    return at - last.at;
  }

  /** Which to leave out: a glance, then a command that's over already, then the oldest. Never the last. */
  #least(): number {
    const before = this.#queue.slice(0, -1);
    const look = before.findIndex((w) => w.sight.kind === "look");
    if (look >= 0) return look;
    const over = before.findIndex(
      ({ sight: s }) =>
        s.kind === "run" &&
        this.#queue.some(
          (w) => w.sight.kind === "ran" && w.sight.step === s.step,
        ),
    );
    return over >= 0 && before[0]?.sight.kind !== "change" ? over : 0;
  }
}
