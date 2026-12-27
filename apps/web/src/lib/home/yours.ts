// Everything the reader asked for themselves that Home has, in one line each, by their own words, with what came of it: a
// new reader who knew the seven things they had asked for found them all in four lists, and thought they'd have missed two
// had they not known (githost#1130). From what Home has read already, so it costs no call. Pure.
import { chosen, LAST_NIGHT } from "../events/stretch.ts";
import {
  accountPath,
  currentZone,
  dayHeading,
  issuePath,
  plural,
} from "../format.ts";
import type { Done, DoneJob, LeftJob } from "./done.ts";
import { leadWords, type LedAgent } from "./led.ts";
import { askShown } from "../account/ask-words.ts";
import { statusWords } from "../status-html.ts";
import type { Finished } from "../went-out.ts";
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
  /**
   * Its agent's own latest words on it, on one line, or what it asks; null for none since. "Still being worked on" sent a
   * reader to each agent's page for "Nine of the 14 boats have a picture now" (githost#1130).
   */
  readonly words: string | null;
  /** What finished it, for whether that's online: "Done" alone was nearly told a meeting as live. Null for anything else. */
  readonly work: Finished | null;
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

/** What an agent last said, where that was after it was asked: from before, it's about another job. */
const saidSince = (
  said: Said | undefined,
  askedAt: number | null,
): string | null =>
  said === undefined || (askedAt !== null && said.at < askedAt)
    ? null
    : askShown(statusWords(leadWords(said.text)));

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

interface Said {
  readonly text: string;
  readonly at: number;
}

/** How one ended without being done. Said to be done and never answered isn't "not done": nobody looked. */
const leftSays = ({ ended, claimed }: LeftJob): string =>
  ended === "taken-away"
    ? "Not done: the job was taken back"
    : `${claimed ? "Its agent said it was done, and" : "Not done: its agent"} ${ended === "retired" ? (claimed ? "retired" : "has retired") : "was given another job"}`;

/** All of it, once each: an agent has one goal at a time, and what waits for the reader says the most of it. */
export function yoursOf(from: {
  readonly waiting: readonly WaitingRow[];
  /** The agents Home has read that the reader leads, or asked for something. */
  readonly agents: readonly (LedAgent & { readonly login: string })[];
  readonly done: readonly (Done | DoneJob)[];
  readonly left: readonly LeftJob[];
  /** What each agent Home has read last said, by login. */
  readonly said: ReadonlyMap<string, Said>;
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
        words:
          r.quote !== null
            ? askShown(statusWords(r.quote))
            : saidSince(from.said.get(r.who), r.askedAt ?? null),
        work: null,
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
      words:
        a.rests?.itsWords?.text ?? saidSince(from.said.get(login), goal.setAt),
      work: null,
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
            words: null,
            work: d.kind === "job" ? (d.shown?.work ?? null) : d.work,
            askedAt: d.askedAt ?? null,
          },
        ];
  });
  const left = from.left.map((j): Asked => ({
    title: j.title,
    href: j.href,
    agent: j.agent,
    came: "stopped",
    says: leftSays(j),
    words: j.said === null ? null : askShown(statusWords(leadWords(j.said))),
    work: null,
    askedAt: j.askedAt,
  }));
  return [...rows.values(), ...left, ...done].toSorted(
    (a, b) => CAME.indexOf(a.came) - CAME.indexOf(b.came),
  );
}

/** Those asked for in one stretch of the reader's days. */
export interface AskedOn {
  /** "Today", "Last night", "Yesterday", "Dec 20"; null where the page can't tell the reader's days, or nobody knows when. */
  readonly day: string | null;
  readonly asked: readonly Asked[];
}

/** A day turns in the small hours: what's asked at 12:14 AM belongs with the evening before it, as people tell it. */
const TURNS_MS = 6 * 3_600_000;

/** When it was asked, as whoever asked would say it: a night isn't cut in two at midnight. */
function dayAsked(at: number, now: number): string {
  const night = chosen(LAST_NIGHT, "", now);
  if (night !== undefined && at >= night.from && at < night.to)
    return now < night.to ? "Tonight" : "Last night";
  return dayHeading(
    night !== undefined && at >= night.to ? at : at - TURNS_MS,
    now,
  );
}

/** By when they asked, the latest first: whoever wonders about last night's sees how many there were (githost#1130). */
export function byDay(
  asked: readonly Asked[],
  now = Date.now(),
): readonly AskedOn[] {
  if (currentZone() === undefined) return [{ day: null, asked }];
  const latest = (d: readonly Asked[]): number =>
    Math.max(...d.map((a) => a.askedAt ?? 0));
  return [
    ...Map.groupBy(asked, (a) =>
      a.askedAt === null ? null : dayAsked(a.askedAt, now),
    ),
  ]
    .map(([day, of]) => ({ day, asked: of }))
    .toSorted((a, b) => latest(b.asked) - latest(a.asked));
}

/** The days a reader back in the morning asks about, which the count names. */
const NAMED: readonly (string | null)[] = ["Today", "Tonight", "Last night"];

/** "You asked for 9 things, 1 today and 6 last night." */
export function yoursLead(days: readonly AskedOn[], more: boolean): string {
  const all = days.reduce((n, d) => n + d.asked.length, 0);
  const named = days.flatMap(({ day, asked }) =>
    day !== null && NAMED.includes(day)
      ? [{ n: asked.length, day: day.toLowerCase() }]
      : [],
  );
  const lead = `You asked for ${plural(all, "thing")}${more ? " or more" : ""}`;
  const [only] = named;
  return only === undefined
    ? `${lead}.`
    : only.n === all && !more
      ? `${lead} ${only.day}.`
      : `${lead}, ${named.map((d) => `${String(d.n)} ${d.day}`).join(" and ")}.`;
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
