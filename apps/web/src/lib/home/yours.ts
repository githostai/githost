// Everything the reader asked for themselves that Home has, in one line each, by their own words, with what came of it: a
// new reader who knew the seven things they had asked for found them all in four lists, and thought they'd have missed two
// had they not known (githost#1130). From what Home has read already, so it costs no call. Pure.
import {
  ASIDE,
  CAME,
  endedWithout,
  type Came,
  type CameOf,
} from "../came-of.ts";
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

/** The order they're listed in: what only the reader can move first. */
const ORDER = [
  "waits",
  "stopped",
  "going",
  "done",
  "aside",
] as const satisfies readonly Came[];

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
   * Its agent's own latest words on it, each paragraph on a line, or what it asks; null for none since. "Still being worked on" sent a
   * reader to each agent's page for "Nine of the 14 boats have a picture now" (githost#1130).
   */
  readonly words: string | null;
  /** All of what its agent said, where `words` are only its beginning; null where they're all of it. */
  readonly whole: string | null;
  /** What finished it, for whether that's online: "Done" alone was nearly told a meeting as live. Null for anything else. */
  readonly work: Finished | null;
  /** When they asked, in ms: which of what they've asked this is, for whoever remembers seven and reads nine. Null where nobody knows. */
  readonly askedAt: number | null;
}

const waits = (r: WaitingRow): CameOf =>
  saysDone(r)
    ? CAME.check
    : r.stopped !== undefined
      ? CAME.leftOff
      : r.callsOff === true
        ? CAME.startWaits
        : r.quote !== null
          ? CAME.asks
          : CAME.waits;

type Words = Pick<Asked, "words" | "whole">;

const NONE: Words = { words: null, whole: null };

/** What isn't an agent's status: there's no more of it than this. */
const only = (words: string): Words => ({ words, whole: null });

/**
 * About as many characters of a status as a row shows. Agents say what's done first, and what's left or whom they wait
 * for last: at a question's length, four of ten lost that, and read as if all were well (githost#1164). Those ten were
 * 226 to 593 long.
 */
const FAR = 600;

/**
 * What an agent said, with its paragraphs. A longer one is as many of them as fit, or the start of the first where that's
 * longer still, and all of it for whoever wants the rest.
 */
export function farWords(text: string): Words {
  const all = statusWords(text).trim();
  if (all === "") return NONE;
  if (all.length <= FAR) return only(all);
  const end = all.lastIndexOf("\n", FAR);
  return {
    words: end > 0 ? all.slice(0, end).trim() : askShown(all, FAR),
    whole: all,
  };
}

/** What it said of work it calls done, which begins with what there is to use now; the rest for whoever wants it. */
export function doneWords(text: string): Words {
  const all = statusWords(text).trim();
  if (all === "") return NONE;
  const words = askShown(statusWords(leadWords(text)));
  return words === askShown(all, all.length)
    ? only(words)
    : { words, whole: all };
}

/** What an agent last said, where that was after it was asked: from before, it's about another job. */
const saidSince = (
  said: Said | undefined,
  askedAt: number | null,
  shown = farWords,
): Words =>
  said === undefined || (askedAt !== null && said.at < askedAt)
    ? NONE
    : shown(said.text);

/** One that doesn't wait for the reader: at work, or why not. */
function stands(a: LedAgent, askedAt: number): CameOf {
  if (a.stopped !== null)
    return a.stopped.act === "fund" ? CAME.budget : CAME.stopped;
  // Its account says that it waits for the reader until it has read what they wrote. They've done their part, as their own
  // Inbox knows (led.ts ledAsLeft), so it isn't among those that wait for them (githost#1160).
  if (a.rests !== null && a.wroteBack?.answered !== undefined)
    return a.wroteBack.answered ? CAME.answered : CAME.closed;
  if (a.rests?.calledOff === true) return CAME.calledOff;
  if (a.rests !== null)
    return a.rests.happened
      ? a.team === "working"
        ? CAME.teamWorks
        : CAME.leftOff
      : a.rests.ended && !a.rests.forReader && a.rests.since < askedAt
        ? CAME.unbegun
        : { came: "going", says: a.rests.words };
  // One on a token of its own may be at work where githost can't see it.
  if (a.unstarted) return CAME.unstarted;
  if (!a.working) return CAME.noSign;
  return a.goal?.unread === true ? CAME.unbegun : CAME.going;
}

interface Said {
  readonly text: string;
  readonly at: number;
}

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
        ...waits(r),
        ...(r.quote !== null
          ? only(askShown(statusWords(r.quote)))
          : // What only the reader can do about it: its link led to a computer that says nothing of what they asked for.
            r.callsOff === true
            ? only(r.words)
            : saidSince(
                from.said.get(r.who),
                r.askedAt ?? null,
                saysDone(r) ? doneWords : farWords,
              )),
        work: null,
        askedAt: r.askedAt ?? null,
      });
    }
  for (const a of from.agents) {
    const { goal, login } = a;
    if (goal?.byYou !== true || goal.state === "done" || rows.has(login))
      continue;
    const is = stands(a, goal.setAt);
    rows.set(login, {
      title: goal.sentence,
      href:
        goal.on === undefined
          ? accountPath(login, "agent")
          : issuePath(goal.on.repo, goal.on.number),
      agent: login,
      ...is,
      // Not read yet, so what its agent says is about something else (githost#1169).
      ...(is === CAME.unbegun
        ? NONE
        : a.rests !== null && a.rests.itsWords !== null
          ? only(a.rests.itsWords.text)
          : saidSince(from.said.get(login), goal.setAt)),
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
            ...CAME.done,
            ...NONE,
            work: d.kind === "job" ? (d.shown?.work ?? null) : d.work,
            askedAt: d.askedAt ?? null,
          },
        ];
  });
  const left = from.left.map((j): Asked => ({
    title: j.title,
    href: j.href,
    agent: j.agent,
    ...endedWithout(j.ended, j.claimed, j.byYou),
    ...(j.said === null
      ? NONE
      : j.claimed
        ? doneWords(j.said)
        : farWords(j.said)),
    work: null,
    askedAt: j.askedAt,
  }));
  return [...rows.values(), ...left, ...done].toSorted(
    (a, b) => ORDER.indexOf(a.came) - ORDER.indexOf(b.came),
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

const SAYS: Readonly<
  Record<Came, (n: number, of: readonly Asked[]) => string>
> = {
  waits: (n) => `${String(n)} ${n === 1 ? "waits" : "wait"} for you`,
  stopped: (n) => `${String(n)} ${n === 1 ? "has" : "have"} stopped`,
  going: (n) => `${String(n)} ${n === 1 ? "is" : "are"} being worked on`,
  done: (n) => `${String(n)} ${n === 1 ? "is" : "are"} done`,
  // One whose agent the reader retired wasn't replaced (githost#1165).
  aside: (n, of) =>
    of.every((a) => a.came !== "aside" || a.says === ASIDE.replaced.says)
      ? `you replaced ${String(n)}`
      : `you put aside ${String(n)}`,
};

/** The day all of those the reader put aside are from, among several: "you replaced 1" was taken for one of last night's, and it was yesterday's (githost#1130). */
function asideFrom(days: readonly AskedOn[]): string {
  const [on, ...others] = days.filter((d) =>
    d.asked.some((a) => a.came === "aside"),
  );
  if (days.length < 2 || on === undefined || others.length > 0) return "";
  if (on.day === null) return "";
  return ` from ${["Today", "Tonight", "Last night", "Yesterday"].includes(on.day) ? on.day.toLowerCase() : on.day}`;
}

/** "3 wait for you, 1 has stopped, 2 are being worked on, 1 is done and you replaced 1 from yesterday." */
export function yoursWords(days: readonly AskedOn[]): string {
  const asked = days.flatMap((d) => d.asked);
  // Counted by itself: "1 is being worked on" stood right above a row that said its agent hasn't begun on it.
  // And "1 has stopped" above one that never started (githost#1164).
  const count = (is: CameOf): number =>
    asked.filter((a) => a.says === is.says).length;
  const apart: Partial<Record<Came, readonly [number, string]>> = {
    going: [count(CAME.unbegun), "begun"],
    stopped: [count(CAME.unstarted), "started"],
  };
  const parts = ORDER.flatMap((c) => {
    const all = asked.filter((a) => a.came === c).length;
    const [not, begun] = apart[c] ?? [0, ""];
    const n = all - not;
    return [
      ...(n === 0
        ? []
        : [SAYS[c](n, asked) + (c === "aside" ? asideFrom(days) : "")]),
      ...(not > 0
        ? [`${String(not)} ${not === 1 ? "hasn't" : "haven't"} ${begun}`]
        : []),
    ];
  });
  const said =
    parts.length < 2
      ? parts.join("")
      : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`;
  // "you put aside 2" may be all there is to say.
  return `${said.replace(/^./, (c) => c.toUpperCase())}.`;
}
