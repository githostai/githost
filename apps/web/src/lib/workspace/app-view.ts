// What a person does on an app's picture, as githostd's view takes it (crates/githostd/src/app_view.rs says each
// message): keys, when a thing was done, and what isn't sent. The picture itself is islands/workspace/AppView.tsx.

/** What the view says, one or more of these at a time. */
export interface FromView {
  readonly at?: string;
  readonly away?: string;
  readonly nothing?: true;
  readonly odd?: true;
  readonly kept?: string;
  readonly said?: string;
  readonly asks?: {
    readonly kind: "confirm" | "prompt";
    readonly words: string;
    readonly with?: string | null;
  };
  readonly now?: number;
  readonly late?: number;
  /** With `late`: `press`, `typed` or `scroll`, or empty for anything else. */
  readonly what?: string;
  readonly types?: boolean;
  readonly copied?: string;
  readonly ended?: string;
}

/** DevTools' sum of the keys held. */
const ALT = 1;
const CONTROL = 2;
const META = 4;
const SHIFT = 8;

export interface Held {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}

/** The keys held, for the app: ⌘ on a Mac is the Control its Chrome, on Linux, goes by. */
export const modsOf = (e: Held, mac: boolean): number =>
  (e.altKey ? ALT : 0) +
  (e.ctrlKey || (mac && e.metaKey) ? CONTROL : 0) +
  (!mac && e.metaKey ? META : 0) +
  (e.shiftKey ? SHIFT : 0);

export interface Pressed extends Held {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly isComposing: boolean;
}

/** A key as the view takes it. */
export interface Key {
  readonly down: boolean;
  readonly key: string;
  readonly code: string;
  readonly number: number;
  readonly text: string;
  readonly mods: number;
}

/** Those letters that do something in a page with Control: the rest, such as closing the tab, stay the browser's. */
const PAGES_OWN = new Set(["a", "b", "i", "k", "s", "u", "y", "z"]);

/**
 * What to do with a key pressed over the picture: send it, copy or cut what's selected, let go of the keyboard, or
 * leave it to the browser (undefined), which then says what was written, pasted or composed.
 */
export function keyFor(
  e: Pressed,
  mac: boolean,
): Key | "copy" | "cut" | "leave" | undefined {
  // The terminal's way out as well: Tab is the app's.
  if (e.key === "F6") return "leave";
  // Being composed (an accent, a word in Japanese), or a phone's keyboard, which names no key: it comes as words.
  if (e.isComposing || e.key === "Dead" || e.key === "Unidentified")
    return undefined;
  const command = mac ? e.metaKey : e.ctrlKey;
  const letter = e.key.toLowerCase();
  // One character, though it may take two units.
  const one = /^.$/u.test(e.key);
  if (command && one) {
    if (!e.shiftKey && letter === "c") return "copy";
    if (!e.shiftKey && letter === "x") return "cut";
    if (!PAGES_OWN.has(letter)) return undefined;
  }
  // The browser's own: its functions (F5, F12) but the app's few, and the keys held by themselves.
  if (/^F\d+$/.test(e.key)) return undefined;
  if (e.key === "Meta" || e.key === "CapsLock") return undefined;
  const text =
    command || e.ctrlKey ? "" : e.key === "Enter" ? "\r" : one ? e.key : "";
  return {
    down: true,
    key: e.key,
    code: e.code,
    number: e.keyCode,
    text,
    // On a Mac, Option writes a letter of its own, so it isn't held as far as the app knows.
    mods:
      one && text !== ""
        ? modsOf({ ...e, altKey: false }, mac)
        : modsOf(e, mac),
  };
}

/** Scrolling this long after the last is a new scroll, not the last one coasting. */
const STILL_MS = 200;

/**
 * What a person does in the app, on its way to the machine.
 *
 * Each thing says when, by the machine's clock as this page can tell it: what the machine said, and how long ago by
 * this page's own count. The two clocks are never compared. Behind a picture on a slow line the machine's word arrives
 * old, which only ever makes this slow, so the furthest ahead is the best there has been.
 *
 * What comes late isn't done, and what's typed next would go in without it. So from then on nothing typed is sent,
 * until the person presses in the app or asks to type in it: they've looked at it then.
 */
export class Doing {
  #ahead: number | undefined;
  #refused: number | undefined;
  #stopped = false;
  #scrolled = -Infinity;

  /** The machine's clock says `now`; `here` is this page's own count. */
  heard(now: number, here: number): void {
    this.#ahead = Math.max(this.#ahead ?? -Infinity, now - here);
  }

  /** The machine refused something as late, its `late`th refusal. */
  late(refusal: number): void {
    this.#refused = refusal;
    this.#stopped = true;
  }

  /** The connection is gone, and with it any word on whether the last of what was typed went in. */
  dropped(): void {
    this.#ahead = undefined;
    this.#refused = undefined;
    this.#stopped = true;
  }

  /** The person presses in the app, or asks to type in it. */
  goesOn(): void {
    this.#stopped = false;
  }

  /** Whether what's typed goes nowhere for now. */
  get stopped(): boolean {
    return this.#stopped;
  }

  /** What to send for something the person did. Nothing until the machine has said its time. */
  does(what: object, here: number): readonly object[] {
    if (this.#ahead === undefined) return [];
    const done = { ...what, at: Math.round(this.#ahead + here) };
    if (this.#refused === undefined) return [done];
    const heard = this.#refused;
    this.#refused = undefined;
    return [{ heard }, done];
  }

  /** The same, for a key or words. */
  types(what: object, here: number): readonly object[] {
    return this.#stopped ? [] : this.does(what, here);
  }

  /**
   * The same, for scrolling. A trackpad goes on for about a second after the fingers lift, so after a refusal it
   * counts as something they did only once it has been still.
   */
  scrolls(what: object, here: number): readonly object[] {
    const coasts = here - this.#scrolled < STILL_MS;
    this.#scrolled = here;
    return coasts && this.#refused !== undefined ? [] : this.does(what, here);
  }
}

/** How many pictures go at full speed from the last thing somebody did: several seconds of anything that moves. */
const SMOOTH = 150;
/** After those, one picture in this long. */
const SLOW_MS = 500;
/** How long it stays smooth when the person asks for that. */
const ASKED_MS = 60_000;

/**
 * How soon the machine hears that a picture is drawn, which is when it sends another.
 *
 * At full speed, a page with one thing going round on it was measured at 25 pictures and 1.7 MB a second, for as long
 * as it was open (program#489). So something that moves is smooth at first, and what goes on by itself without end
 * comes twice a second. Whatever the person does there, a move of the pointer too, makes it smooth again. A page that
 * changes only now and then never gets that far, since what's left grows back.
 */
export class Pace {
  #left = SMOOTH;
  #last = -Infinity;
  /** It was asked to be smooth until then. */
  #until = -Infinity;

  /** A picture is drawn at `here`: how long to wait before saying so. */
  drawn(here: number): number {
    if (here < this.#until) this.acted(here);
    if (this.#last !== -Infinity && here > this.#last)
      this.#left = Math.min(
        SMOOTH,
        this.#left + Math.floor((here - this.#last) / SLOW_MS),
      );
    if (this.#left > 0) {
      this.#left -= 1;
      this.#last = here;
      return 0;
    }
    // Two may be on their way at once: each waits for the one before it.
    this.#last = Math.max(here, this.#last + SLOW_MS);
    return this.#last - here;
  }

  /** The person did something there. */
  acted(here: number): void {
    this.#left = SMOOTH;
    this.#last = here;
  }

  /** The person asked to see it move as it does. */
  smooth(here: number): void {
    this.#until = here + ASKED_MS;
    this.acted(here);
  }
}

/** How wide the app is told its page is. `fit`: as wide as it shows here. */
export type Width = "fit" | "phone" | "desktop";

/**
 * The app's page in a space of `width` by `height`: its own size, and how many of the screen's pixels each of its is,
 * so the picture is as sharp as the screen and never larger than it shows.
 */
export function sizeFor(
  space: { readonly width: number; readonly height: number },
  wants: Width,
  ratio: number,
): readonly [number, number, number] {
  const wide =
    wants === "desktop"
      ? Math.max(1280, space.width)
      : wants === "phone"
        ? Math.min(390, space.width)
        : space.width;
  const shown = Math.min(1, space.width / wide);
  return [
    Math.round(wide),
    Math.round(space.height / shown),
    Math.min(2, Math.max(1, Math.round(ratio * shown * 100) / 100)),
  ];
}
