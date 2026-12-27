// Everything the reader asked for themselves that Home has, in one line each, by their own words, with what came of it: a
// new reader who knew the seven things they had asked for found them all in four lists, and thought they'd have missed two
// had they not known (githost#1130). From what Home has read already, so it costs no call. Pure.
import { accountPath, dateValue, issuePath } from "../format.ts";
import type { Done, DoneJob } from "./done.ts";
import type { LedAgent } from "./led.ts";
import { briefOf, saysDone, type WaitingRow } from "./waiting.ts";

/** What came of it, in the order they're listed: what only the reader can move first. */
const CAME = ["waits", "stopped", "going", "done"] as const;
export type Came = (typeof CAME)[number];

/** One thing they asked for. */
export interface Asked {
  /** In their own words, or the title of the issue it is. */
  readonly title: string;
  /** Where to act on it, or what came of it. */
  readonly href: string;
  /** Whom they asked, by login. */
  readonly agent: string;
  readonly came: Came;
  /** What came of it, plainly: "Ready for you to check". */
  readonly says: string;
  /** When they asked, in ms: which of what they've asked this is, for whoever remembers seven and reads nine. Null where nobody knows. */
  readonly askedAt: number | null;
}

/** Said to be done isn't done: "someone in a hurry would tell the meeting it's done, and it isn't". */
const waitsWords = (r: WaitingRow): string =>
  saysDone(r)
    ? "Ready for you to check"
    : r.callsOff === true
      ? "Hasn't started, and waits for you"
      : r.quote !== null
        ? "Asks you something"
        : "Waits for you";

/** One that doesn't wait for the reader: at work, or why not. */
function standsWords(
  a: LedAgent,
): Pick<Asked, "says"> & { readonly came: "stopped" | "going" } {
  if (a.stopped !== null)
    return {
      came: "stopped",
      says: a.stopped.act === "fund" ? "Stopped: out of budget" : "Stopped",
    };
  if (a.rests !== null)
    return {
      came: a.rests.happened ? "stopped" : "going",
      says: a.rests.happened ? "Left off, and isn't done" : a.rests.words,
    };
  // One on a token of its own may be at work where githost can't see it.
  return a.unstarted || !a.working
    ? {
        came: "stopped",
        says: a.unstarted ? "Hasn't started yet" : "No sign of work now",
      }
    : { came: "going", says: "Still being worked on" };
}

/** All of it, once each: an agent has one goal at a time, and what waits for the reader says the most of it. */
export function yoursOf(from: {
  readonly waiting: readonly WaitingRow[];
  /** The agents Home has read that the reader leads, or asked for something. */
  readonly agents: readonly (LedAgent & { readonly login: string })[];
  readonly done: readonly (Done | DoneJob)[];
}): readonly Asked[] {
  const rows = new Map<string, Asked>();
  for (const r of from.waiting)
    if (r.byYou === true && r.who !== null && !rows.has(r.who)) {
      const { title, href } = briefOf(r);
      rows.set(r.who, {
        title: r.askedFor ?? title,
        href,
        agent: r.who,
        came: "waits",
        says: waitsWords(r),
        askedAt: r.askedAt ?? null,
      });
    }
  for (const a of from.agents) {
    const { goal, login } = a;
    if (goal?.byYou !== true || goal.state === "done" || rows.has(login))
      continue;
    rows.set(login, {
      title: goal.sentence,
      href:
        goal.on === undefined
          ? accountPath(login, "agent")
          : issuePath(goal.on.repo, goal.on.number),
      agent: login,
      ...standsWords(a),
      askedAt: goal.setAt,
    });
  }
  const done = from.done.flatMap((d): Asked[] => {
    const agent = d.kind === "job" ? d.agent : d.asked;
    return agent === undefined
      ? []
      : [
          {
            title: d.title,
            href: d.kind === "job" ? d.href : issuePath(d.repo, d.number),
            agent,
            came: "done",
            says: "Done",
            askedAt: d.askedAt ?? null,
          },
        ];
  });
  return [...rows.values(), ...done].toSorted(
    (a, b) => CAME.indexOf(a.came) - CAME.indexOf(b.came),
  );
}

/** Those asked for on one day, and a moment of that day; null for those nobody knows when. */
export interface AskedOn {
  readonly at: number | null;
  readonly asked: readonly Asked[];
}

/** By the day they asked, the latest first: whoever wonders about last night's sees how many there were (githost#1130). */
export function byDay(asked: readonly Asked[]): readonly AskedOn[] {
  const days = Map.groupBy(asked, (a) =>
    a.askedAt === null ? null : dateValue(a.askedAt),
  );
  return [...days.values()]
    .map((d) => ({ at: d[0]?.askedAt ?? null, asked: d }))
    .toSorted((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

const SAYS: Readonly<Record<Came, readonly [one: string, several: string]>> = {
  waits: ["waits for you", "wait for you"],
  stopped: ["has stopped", "have stopped"],
  going: ["is being worked on", "are being worked on"],
  done: ["is done", "are done"],
};

/** "3 wait for you, 1 has stopped, 2 are being worked on and 1 is done." */
export function yoursWords(asked: readonly Asked[]): string {
  const parts = CAME.flatMap((c) => {
    const n = asked.filter((a) => a.came === c).length;
    return n === 0 ? [] : [`${String(n)} ${SAYS[c][n === 1 ? 0 : 1]}`];
  });
  return parts.length < 2
    ? `${parts.join("")}.`
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}.`;
}
