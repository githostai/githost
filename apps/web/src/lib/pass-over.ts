// After a comment, githost sends the browser to the same page again, and the browser keeps the page from before it as a
// step of its own: Back showed the same issue once more for each comment (githost#1045). So the step a box was sent from
// is marked once what it held is posted, and landing on a marked step goes on the way the reader was going. Sending is
// left as it is: with no script, or in a browser that doesn't say which step it's on, Back does what it always did.
import { justDone } from "./came-back.ts";

const KEY = "githost:sent-from";
const MOST = 50;

export interface Steps {
  /** The step a box is being sent from, until the page that answers says it's done. */
  readonly leaving: { readonly step: string; readonly path: string } | null;
  /** Those sent from, oldest first. */
  readonly passed: readonly string[];
}
const NONE: Steps = { leaving: null, passed: [] };

/** `steps` once a page is shown at `path`, which `done` says answers a post that was done. */
export function arrived(steps: Steps, path: string, done: boolean): Steps {
  const { leaving, passed } = steps;
  if (leaving === null) return steps;
  return {
    leaving: null,
    passed:
      done && leaving.path === path
        ? [...passed.filter((s) => s !== leaving.step), leaving.step].slice(
            -MOST,
          )
        : passed,
  };
}

/**
 * Which way to go on from `here`, where the reader has just landed from `from`; null: stay.
 */
export function wayOn(
  passed: readonly string[],
  here: { readonly key: string; readonly index: number },
  from: { readonly key: string; readonly index: number },
): "back" | "forward" | null {
  if (!passed.includes(here.key) || here.key === from.key) return null;
  return from.index > here.index ? "back" : "forward";
}

function read(): Steps {
  try {
    const d = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as {
      leaving?: { step?: unknown; path?: unknown } | null;
      passed?: unknown;
    } | null;
    const step = d?.leaving?.step;
    const path = d?.leaving?.path;
    return {
      leaving:
        typeof step === "string" && typeof path === "string"
          ? { step, path }
          : null,
      passed: Array.isArray(d?.passed)
        ? d.passed.filter((s) => typeof s === "string")
        : [],
    };
  } catch {
    return NONE;
  }
}

function write(steps: Steps): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(steps));
  } catch {
    // Storage refused or full: Back shows the page once more.
  }
}

/** The step this page is on; undefined where the browser doesn't say. */
const stepNow = (): NavigationHistoryEntry | null | undefined =>
  "navigation" in window ? window.navigation.currentEntry : undefined;

/** A box on this page is being sent, with `form`. */
export function sentFrom(form: HTMLFormElement): void {
  const step = stepNow();
  if (step == null || form.method !== "post") return;
  write({ ...read(), leaving: { step: step.key, path: location.pathname } });
}

/** Goes on where this page was landed on by Back or Forward and is one to pass over: whether it does. */
export function passOver(): boolean {
  const here = stepNow();
  if (here == null) return false;
  const { activation } = window.navigation;
  const from = activation?.from;
  if (activation?.navigationType !== "traverse" || from == null) return false;
  const way = wayOn(read().passed, here, from);
  if (way !== null) history[way]();
  return way !== null;
}

/** On every page: marks the step a box was just sent from, and passes over one that was. */
export function passSent(): void {
  if (stepNow() == null) return;
  write(arrived(read(), location.pathname, justDone()));
  passOver();
}
