// What an agent said back to the messages written to it (githost#874), under each of them on its pages. An
// agent answers where it reads, in its session, and auth keeps where in the conversation it did (GET /answers).
import * as Session from "@githost/auth/session";
import type { AgentSession } from "../sessions";
import { restingSince, workingSince } from "./agent-state.ts";

type Answer = Session.Answers["answers"][number];
type Words = NonNullable<Answer["first"]>;
type Pictures = NonNullable<Answer["pictures"]>;

/** A message to it, as its pages have it. */
export interface Asked {
  readonly id: string;
  readonly fromId: number;
  /** An agent wrote it: only a person's are answered this way. */
  readonly byAgent: boolean;
  readonly heard: {
    readonly at: number;
    readonly session: string | null;
    /** The delivery that brought it into the session; null where that wasn't kept. */
    readonly delivery: string | null;
  } | null;
}

/** What goes under a message it read. */
export type Under =
  /** What it said, first to last. */
  | {
      readonly kind: "said";
      readonly session: string;
      readonly words: readonly Words[];
      /** What it looked at after the message, with the last of these words (githost#1145). */
      readonly pictures?: Pictures | undefined;
      /**
       * From some place after them the conversation stayed on the computer its session runs on. Whether the agent said
       * more in that turn isn't known: what stayed may begin with the next message.
       */
      readonly more: boolean;
    }
  /** Its answer is under a newer message of theirs, `by`, that it took in with this one or right after. */
  | { readonly kind: "with"; readonly by: string }
  /** It has said nothing yet, and is still in the turn that read the message. */
  | { readonly kind: "working"; readonly session: string }
  /** That turn is just over, and what it said may still be on its way to githost. */
  | { readonly kind: "arriving"; readonly session: string }
  /** Nothing said that githost has, and what the session is doing isn't known here. */
  | { readonly kind: "yet"; readonly session: string }
  /** That turn is over with all of it here, and it said nothing in it. */
  | { readonly kind: "silent"; readonly session: string }
  /** What it says stays on the computer its session runs on (githost#987). `done`: that turn is over. */
  | {
      readonly kind: "stays";
      readonly session: string;
      readonly done: boolean;
    };

/** Most messages asked about at once, the newest (auth's own limit). */
export const ANSWERS_ASKED = Session.MAX_ANSWERS;

/** How long after a turn its last lines may still be on their way: its answer is asked for once more within it. */
export const SETTLES_MS = 30_000;

/**
 * The same for a message with nothing of its conversation here at all. githost-runner gives Claude Code about a minute
 * to say whether a data rule keeps the conversation on its computer, and says so to githost after it.
 */
export const BEGINS_ARRIVING_MS = 120_000;

/** How long after a message is read the first of its conversation may take to come here: a page may be read before any has. */
export const ARRIVES_MS = 300_000;

/** A message is heard as its turn begins, and either may be told first. */
const BEGINS_MS = 10_000;

/** What the agent's session is doing: in a turn, or between two, since then. */
export interface Doing {
  readonly session: string;
  readonly working: boolean;
  readonly since: number;
}

/** What a session does, as its own page has it; null where nothing has said. */
export function doingOf(
  s:
    | Pick<AgentSession, "id" | "state" | "since" | "usage" | "unheardSince">
    | undefined,
): Doing | null {
  // Nothing takes its messages, so what it last said it was doing says nothing of now.
  if (s === undefined || s.unheardSince !== null) return null;
  const working = workingSince(s);
  if (working !== null) return { session: s.id, working: true, since: working };
  const resting = restingSince(s);
  return resting === null
    ? null
    : { session: s.id, working: false, since: resting };
}

/** Two messages read within this of each other, the first with a turn of its own and no words in it, were taken in one after the other. */
const TOGETHER_MS = 60_000;

const keyOf = (session: string, delivery: string): string =>
  `${session}.${delivery}`;

/** A message's place in what's asked, or null for one nothing can be asked about. */
const askedKey = (m: Asked): string | null =>
  m.byAgent ||
  m.heard === null ||
  m.heard.session === null ||
  m.heard.delivery === null
    ? null
    : keyOf(m.heard.session, m.heard.delivery);

/** What to ask auth about these messages, newest first; empty for nothing to ask. */
export function toAsk(messages: readonly Asked[]): readonly string[] {
  const keys = messages.flatMap((m) => askedKey(m) ?? []);
  return [...new Set(keys)].slice(0, ANSWERS_ASKED);
}

/** A message auth has no entry for, while the turn that read it goes on or has just ended: none of its lines are here yet. */
function beforeAny(
  m: Asked,
  doing: Doing | null,
  now: number,
): Answer | undefined {
  if (askedKey(m) === null || m.heard === null || doing === null)
    return undefined;
  const { at, session, delivery } = m.heard;
  if (session === null || delivery === null || session !== doing.session)
    return undefined;
  const its = doing.working
    ? at >= doing.since - BEGINS_MS
    : at <= doing.since &&
      doing.since - at < ARRIVES_MS &&
      now - doing.since < BEGINS_ARRIVING_MS;
  return its ? { session, delivery, over: false } : undefined;
}

/**
 * What auth said of a message, as it stands for this one: where its conversation stayed on its computer and it was
 * read meanwhile, that. The turn that read it may still go on.
 */
function answerTo(
  m: Asked,
  byKey: ReadonlyMap<string, Answer>,
  doing: Doing | null,
  now: number,
): Answer | undefined {
  const key = askedKey(m);
  const a = key === null ? undefined : byKey.get(key);
  if (a !== undefined && a.keptBackIn === undefined) return a;
  const going = beforeAny(m, doing, now);
  if (a?.keptBackIn === undefined || m.heard === null) return going;
  const { from, to } = a.keptBackIn;
  // By two clocks, githost's and the computer's.
  if (
    m.heard.at < from - BEGINS_MS ||
    (to !== null && m.heard.at > to + BEGINS_MS)
  )
    return going;
  const { session, delivery } = a;
  if (!a.over && going !== undefined && doing?.working === true) return going;
  const over = a.over || doing?.session === session;
  return { session, delivery, over, keptBack: true };
}

/** With nothing said here, how that stands. */
function unsaid(a: Answer, doing: Doing | null): Under {
  const here = doing?.session === a.session ? doing : null;
  if (a.keptBack === true && (a.over || here?.working !== true))
    return {
      kind: "stays",
      session: a.session,
      done: a.over || here !== null,
    };
  return unsaidYet(a, doing);
}

const unsaidYet = (a: Answer, doing: Doing | null): Under => ({
  kind: a.over
    ? "silent"
    : doing?.session !== a.session
      ? "yet"
      : doing.working
        ? "working"
        : "arriving",
  session: a.session,
});

const howMany = (p: Pictures | undefined): number =>
  p === undefined ? 0 : p.newest.length + p.more;

/**
 * What goes under each of these messages, newest first, by its id. Somebody's messages that share words have
 * them once, under the last; two people's have them each. One with no entry says only that it was read, unless
 * its turn goes on or has just ended (`doing`, where the page knows).
 */
export function answersUnder(
  messages: readonly Asked[],
  answers: readonly Answer[],
  doing: Doing | null,
  now: number,
): ReadonlyMap<string, Under> {
  const byKey = new Map(answers.map((a) => [keyOf(a.session, a.delivery), a]));
  const under = new Map<string, Under>();
  const shown = new Set<string>();
  /** The message a turn's last words are under, by whose it is and where the words are. */
  const endUnder = new Map<string, string>();
  /** The message after this one, by whose it is and the session they were read in, and when that was. */
  const newer = new Map<string, { readonly id: string; readonly at: number }>();
  for (const m of messages) {
    const a = answerTo(m, byKey, doing, now);
    if (a === undefined) continue;
    const { session } = a;
    const at = m.heard?.at ?? 0;
    const once = (what: string): boolean => {
      const mark = `${String(m.fromId)} ${session} ${what}`;
      if (shown.has(mark)) return false;
      shown.add(mark);
      return true;
    };
    const said = [a.first, a.last].filter((w) => w !== undefined);
    const words = said.filter((w) => once(String(w.from)));
    const theirs = `${String(m.fromId)} ${session}`;
    const after = newer.get(theirs);
    if (words.length > 0)
      under.set(m.id, {
        kind: "said",
        session,
        words,
        more: a.keptBack === true,
      });
    else if (
      after === undefined ||
      (said.length === 0 && a.keptBack === true) ||
      (said.length === 0 && a.over && after.at - at > TOGETHER_MS)
    )
      under.set(m.id, unsaid(a, doing));
    else {
      // With no words of its own, its answer is the next one's, wherever that is.
      const next = under.get(after.id);
      const by = next?.kind === "with" ? next.by : after.id;
      if (under.get(by)?.kind === "said") under.set(m.id, { kind: "with", by });
    }
    const end = said.at(-1);
    if (end !== undefined) {
      // With the last words, wherever those are: an earlier message of the same turn has the most of them.
      const key = `${theirs} ${String(end.from)}`;
      const by = endUnder.get(key) ?? m.id;
      endUnder.set(key, by);
      const its = under.get(by);
      if (its?.kind === "said" && howMany(a.pictures) > howMany(its.pictures))
        under.set(by, { ...its, pictures: a.pictures });
    }
    newer.set(theirs, { id: m.id, at });
  }
  return under;
}

/** What an open page asks about again, and what it had of them: `stamp` differs once there's more. */
export interface Unsettled {
  readonly of: readonly string[];
  readonly stamp: string;
  /** When what's said under one of them stops being so by itself; null for never. */
  readonly until: number | null;
}

/** Those of these messages whose turn goes on, or whose turn's first or last lines may still be coming. */
export function unsettled(
  messages: readonly Asked[],
  answers: readonly Answer[],
  doing: Doing | null,
  now: number,
): Unsettled {
  const byKey = new Map(answers.map((a) => [keyOf(a.session, a.delivery), a]));
  const byAsked = new Map(messages.map((m) => [askedKey(m), m] as const));
  let until: number | null = null;
  const of = toAsk(messages).filter((key) => {
    const m = byAsked.get(key);
    const a = m === undefined ? undefined : answerTo(m, byKey, null, now);
    if (a === undefined) {
      if (m === undefined) return false;
      const going = beforeAny(m, doing, now) !== undefined;
      if (going && doing?.working === false)
        until = doing.since + BEGINS_ARRIVING_MS;
      return going || now - (m.heard?.at ?? 0) < ARRIVES_MS;
    }
    // No more of it comes: once its turn is over, that's all there is to say.
    if (a.keptBack === true && a.over) return false;
    const last = a.last ?? a.first;
    // Nothing said, and nothing to say when: until the page is next read whole.
    return (
      !a.over ||
      last === undefined ||
      last.at === null ||
      now - last.at < SETTLES_MS
    );
  });
  return {
    of,
    stamp: answersStamp(of.flatMap((key) => byKey.get(key) ?? [])),
    until,
  };
}

/** What of it stayed on its computer, as the stamp has it. */
const kept = (a: Answer): string =>
  a.keptBackIn !== undefined
    ? `${String(a.keptBackIn.from)}-${String(a.keptBackIn.to ?? "")}`
    : a.keptBack === true
      ? "1"
      : "";

/** What of these answers an open page compares: it changes when words come, when a turn ends, and when they stay away. */
export const answersStamp = (answers: readonly Answer[]): string =>
  answers
    .map((a) =>
      [
        a.delivery,
        a.first?.from,
        a.last?.from,
        a.over ? 1 : 0,
        kept(a),
        ...(a.pictures?.newest ?? []).map((p) => p.id.slice(0, 8)),
      ]
        .map((x) => x ?? "")
        .join("."),
    )
    .toSorted()
    .join(",");
