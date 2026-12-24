// After a comment, githost sends the browser to the same page again, and the browser keeps the page from before it as a
// step of its own: Back showed the same issue once more for each comment (githost#1045). So the step such a form was sent
// from is marked once it's done, and landing on a marked step goes on the way the reader was going. Sending is left as it
// is: with no script, or in a browser that doesn't say which step it's on, Back does what it always did.
//
// It's for a form that has nothing left in it to come back to: one with a box that empties itself once sent (`data-keep`),
// or that says so (`data-pass-over`). What answers it says `?done=`, at an address that differs before the `#` from the
// page's others: Safari takes two that differ only after it for one page, and runs nothing as Back goes between them. Two
// messages to an agent are answered at the very same address, so the second's is made its own (`itsOwn`).
//
// A form may be answered with itself, as the file editor's Preview is (`data-posted`). A browser asks before it opens such
// a step again, so it's made one that's simply read, and all of the form's steps are passed over once it's done.
import { justDone } from "./came-back.ts";

const KEY = "githost:sent-from";
const MOST = 50;

export interface Steps {
  /** The steps a form is being sent from, until the page that comes next says whether it's done. More than one where it was answered with itself. */
  readonly leaving: readonly string[];
  /** Those sent from, oldest first. */
  readonly passed: readonly string[];
}

interface Step {
  readonly key: string;
  /** Where it is among the tab's steps. */
  readonly index: number;
}

/** What the page that comes after a form was sent is: the answer to one that was done, the form itself again, or another page. */
export type Answer = "done" | "again" | "other";

/**
 * `steps` once the next page is shown, at step `here`. A browser may put it in the place of the one the form was sent
 * from, and then that's none to pass over.
 */
export function arrived(
  { leaving, passed }: Steps,
  here: string,
  answer: Answer,
): Steps {
  if (answer === "again") return { leaving, passed };
  const left = answer === "done" ? leaving.filter((s) => s !== here) : [];
  return {
    leaving: [],
    passed: [...passed.filter((s) => !left.includes(s)), ...left].slice(-MOST),
  };
}

/** `href` told apart from `before`, the step before it, where they differ at most after the `#`; null: they differ. */
export function itsOwn(
  href: string,
  before: string | null | undefined,
  index: number,
): string | null {
  if (before == null || before.split("#")[0] !== href.split("#")[0])
    return null;
  const url = new URL(href);
  url.searchParams.set("step", String(index));
  return url.href;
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
    const keys = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((s) => typeof s === "string") : [];
    return { leaving: keys(d?.leaving), passed: keys(d?.passed) };
  } catch {
    return { leaving: [], passed: [] };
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

/** Changes this step's address in place. */
const readdress = (href: string): void => {
  history.replaceState(history.state, "", href);
};

/** On every page: marks the steps a form was just sent from, and passes over one that was. */
export function passSent(): void {
  const now = stepNow();
  if (now == null) return;
  const steps = read();
  const again =
    document.querySelector("form[data-pass-over][data-posted]") !== null;
  // The same address, but no longer the answer to a post: opened again, it's read as any page is.
  if (again) readdress(location.href);
  if (steps.leaving.length > 0) {
    const done = justDone();
    write(arrived(steps, now.key, done ? "done" : again ? "again" : "other"));
    const own = done
      ? itsOwn(
          location.href,
          window.navigation.entries()[now.index - 1]?.url,
          now.index,
        )
      : null;
    if (own !== null) readdress(own);
  }
  document.addEventListener("submit", (e) => {
    const form = e.target;
    const here = stepNow();
    if (
      here == null ||
      e.defaultPrevented ||
      !(form instanceof HTMLFormElement) ||
      form.method !== "post" ||
      !(
        form.matches("[data-pass-over]") ||
        form.querySelector("[data-keep]") !== null
      )
    )
      return;
    const { leaving, passed } = read();
    write({
      leaving: [...leaving.filter((s) => s !== here.key), here.key],
      passed,
    });
  });
  passOver();
}
