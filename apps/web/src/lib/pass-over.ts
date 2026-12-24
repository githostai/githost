// After a comment, githost sends the browser to the same page again, and the browser keeps the page from before it as a
// step of its own: Back showed the same issue once more for each comment (githost#1045). So the step such a form was sent
// from is marked once it's done, and landing on a marked step goes on the way the reader was going. Sending is left as it
// is: with no script, or in a browser that doesn't say which step it's on, Back does what it always did.
//
// It's for a form that has nothing left in it to come back to: one with a box that empties itself once sent (`data-keep`),
// or that says so (`data-pass-over`). What answers it says `?done=`, at an address that differs before the `#` from the
// page's others: Safari takes two that differ only after it for one page, and runs nothing as Back goes between them.
import { justDone } from "./came-back.ts";

const KEY = "githost:sent-from";
const MOST = 50;

export interface Steps {
  /** The step a form is being sent from, until the page that comes next says whether it's done. */
  readonly leaving: string | null;
  /** Those sent from, oldest first. */
  readonly passed: readonly string[];
}

interface Step {
  readonly key: string;
  /** Where it is among the tab's steps. */
  readonly index: number;
}

/**
 * `steps` once the next page is shown, at step `here`, which `done` says answers a form that was done. A browser may put it
 * in the place of the one it was sent from, and then there's none to pass over.
 */
export function arrived(
  { leaving, passed }: Steps,
  here: string,
  done: boolean,
): Steps {
  return {
    leaving: null,
    passed:
      done && leaving !== null && leaving !== here
        ? [...passed.filter((s) => s !== leaving), leaving].slice(-MOST)
        : passed,
  };
}

/** Which way to go on from `here`, where the reader has just landed from `from`; null: stay. */
export function wayOn(
  passed: readonly string[],
  here: Step,
  from: Step,
): "back" | "forward" | null {
  if (!passed.includes(here.key) || here.key === from.key) return null;
  return from.index > here.index ? "back" : "forward";
}

function read(): Steps {
  try {
    const d = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as {
      leaving?: unknown;
      passed?: unknown;
    } | null;
    return {
      leaving: typeof d?.leaving === "string" ? d.leaving : null,
      passed: Array.isArray(d?.passed)
        ? d.passed.filter((s) => typeof s === "string")
        : [],
    };
  } catch {
    return { leaving: null, passed: [] };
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

/** On every page: marks the step a form was just sent from, and passes over one that was. */
export function passSent(): void {
  const now = stepNow();
  if (now == null) return;
  const steps = read();
  if (steps.leaving !== null) write(arrived(steps, now.key, justDone()));
  document.addEventListener("submit", (e) => {
    const form = e.target;
    const here = stepNow();
    if (
      here != null &&
      !e.defaultPrevented &&
      form instanceof HTMLFormElement &&
      form.method === "post" &&
      (form.matches("[data-pass-over]") ||
        form.querySelector("[data-keep]") !== null)
    )
      write({ ...read(), leaving: here.key });
  });
  passOver();
}
