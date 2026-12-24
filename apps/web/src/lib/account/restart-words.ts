// What one press for several agents that hear nothing came to (needing.ts restartUnheard, githost#388), and how the page
// after it says so while they come back (pages/agents/restarted.astro).

import { isHeldStart, isQuestion, type Spoke } from "./spoke-words.ts";

/** What a press for several came to, by the names people read. */
export interface Restarted {
  /** By login: the page after the press looks them up. */
  readonly restarting: readonly string[];
  /** Those that weren't, and why, in auth's words. */
  readonly refused: readonly { readonly name: string; readonly why: string }[];
  /** Those that take messages again since the page was opened, or that somebody else saw to: left as they are. */
  readonly fine: readonly string[];
}

const list = new Intl.ListFormat("en-US");

/** Who wasn't restarted: those left as they are, then the rest, and why; "" where everyone was. */
export function leftWords(r: Restarted): string {
  const parts = [
    ...(r.fine.length === 0
      ? []
      : [
          `${list.format(r.fine)} ${r.fine.length === 1 ? "gets" : "get"} messages again, so nothing was cut off there.`,
        ]),
    ...r.refused.map((x) => `${x.name} wasn't restarted: ${x.why}.`),
  ];
  return parts.join(" ");
}

/** How one stands since the press: still starting, running again, or not. */
export type Since = "starting" | "back" | "not";

/**
 * How one restarted stands now. It's back only with a session that's up: working, between turns, or at a question. One
 * whose start is held, as where its computer is off, isn't, and its row says what it waits for. One whose owner's list
 * couldn't be read isn't said to be back either.
 */
export function sinceOf(
  a: Pick<
    Spoke,
    "starting" | "waiting" | "working" | "asleep" | "asks" | "trouble"
  >,
  unread: boolean,
): Since {
  if (a.starting || a.waiting || unread) return "starting";
  if (a.trouble !== null || (a.asks !== null && isHeldStart(a.asks)))
    return "not";
  return a.working || a.asleep || (a.asks !== null && isQuestion(a.asks))
    ? "back"
    : "not";
}

/** The same of one, first in its row: what somebody who restarted it came to see. `full`: it waits for a place. */
export function rowSays(
  since: Since,
  slow: boolean,
  full: boolean,
): {
  readonly text: string;
  readonly tone: "plain" | "good" | "late";
} {
  if (since === "back") return { text: "Running again", tone: "good" };
  if (since === "not") return { text: "Not back", tone: "late" };
  if (full) return { text: "Waiting for a place", tone: "late" };
  return slow
    ? { text: "Still starting", tone: "late" }
    : { text: "Starting", tone: "plain" };
}

/**
 * What the page after the press is headed: how those restarted stand now, by the names people read. `slow`: the press is
 * longer ago than a start takes (press.ts PRESS_WAIT_MS), so one still starting may be stuck.
 */
export function sinceWords(
  agents: readonly { readonly name: string; readonly since: Since }[],
  slow: boolean,
): { readonly title: string; readonly detail: string } {
  const of = (since: Since): readonly string[] =>
    agents.flatMap((a) => (a.since === since ? [a.name] : []));
  const [starting, back, not] = [of("starting"), of("back"), of("not")];
  const n = agents.length;
  const goesOn =
    n === 1
      ? "It goes on with the same conversation, and reads what was sent to it meanwhile."
      : "They go on with the same conversation, and read what was sent to them meanwhile.";
  const are = (k: number): string => (k === 1 ? "is" : "are");
  if (starting.length > 0 && slow)
    return {
      title: `${starting.length === 1 ? list.format(starting) : starting.length === n ? `${String(n)} agents` : `${String(starting.length)} of ${String(n)} agents`} ${are(starting.length)} still starting`,
      detail: `That's taking longer than usual. ${starting.length === 1 ? "Its" : "Each one's"} page says if its computer is off or full.`,
    };
  if (starting.length > 0)
    return {
      title: `Restarting ${n === 1 ? list.format(starting) : `${String(n)} agents`}`,
      detail:
        starting.length === n
          ? goesOn
          : `${list.format([
              ...(back.length === 0
                ? []
                : [`${String(back.length)} ${are(back.length)} running again`]),
              `${String(starting.length)} ${are(starting.length)} still starting`,
              ...(not.length === 0
                ? []
                : [
                    `${String(not.length)} ${not.length === 1 ? "isn't" : "aren't"} back`,
                  ]),
            ])}.`,
    };
  if (not.length === 0)
    return {
      title:
        n === 1
          ? `${list.format(back)} is running again`
          : `${n === 2 ? "Both" : `All ${String(n)}`} agents are running again`,
      detail: goesOn,
    };
  return {
    title:
      not.length === 1
        ? `${list.format(not)} isn't back`
        : `${String(not.length)} of ${String(n)} agents aren't back`,
    detail:
      back.length === 0
        ? n === 1
          ? "What's wrong is said below."
          : "What's wrong is said beside each."
        : `${list.format(back)} ${are(back.length)} running again.`,
  };
}
