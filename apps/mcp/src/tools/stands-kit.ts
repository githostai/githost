// How an agent stands, in the words a lead hears (githost#1178): the answer its owner's home gives every page
// (lib's standing.ts), with whose move it is and what the move is. A lead acts on what a tool answers and seldom reads what
// describes it (githost#1118), so what there is to do is said here, beside the state.
import { causeWords } from "@githost/auth/cause-words";
import { causeRow } from "@githost/lib/causes";
import { standingWords, type Stands } from "@githost/lib/standing";
import type * as TenantClient from "@githost/repo/tenant";
import { iso } from "./collab-kit.ts";

/** How an agent stands, as its home tells one reader. */
type Told = NonNullable<
  Awaited<
    ReturnType<typeof TenantClient.feedAgentsNow>
  >["agents"][number]["stands"]
>;

/** As `agents` and `agent` answer it. */
interface StandsView {
  /** After its name, with no full stop: "says its goal is done, and waits for you: …". */
  readonly says: string;
  readonly since: string | null;
  /** Nothing goes on until the caller does something. */
  readonly waits_for_you: boolean;
}

/** Whom it waits for, where that isn't the reader: nobody is told who. */
const SOMEBODY = 1;
const READER = 0;

const wholeOf = (t: Told): Stands<number> => ({
  is: t.is,
  since: t.since,
  need: t.need ?? null,
  who: t.forYou ? READER : SOMEBODY,
  cause: t.cause,
  until: t.until ?? null,
  waits: t.waits == null ? null : { since: null, until: null, ...t.waits },
  teamWorks: t.teamWorks ?? null,
  unread: t.unread === true,
});

/** What an agent that can't go on is held by, and whether the reader is who puts that right. */
function stuckOf(
  { cause, madeByYou }: Told,
  /** The caller is an agent, which a stop only a person can put right isn't for. */
  isAgent: boolean,
): { readonly says: string; readonly yours: boolean } {
  const yours = madeByYou === true;
  if (cause === null)
    return { says: "can't go on, and somebody has to look why", yours };
  const { move, next } = causeRow(cause);
  if (next === "fund")
    return {
      says:
        "is out of budget, and goes on once it's funded" +
        (yours ? ": `fund`" : ""),
      yours,
    };
  const why =
    (cause === "no-way-to-run" ? "can't start yet: " : "can't go on: ") +
    causeWords(cause);
  return move === "person" && isAgent
    ? { says: why + ". Only a person can put that right", yours: false }
    : { says: why, yours };
}

function standsView(
  told: Told,
  isAgent: boolean,
  /** It says its goal is done, whatever else it does meanwhile. */
  saysDone: boolean,
): StandsView {
  const { is, forYou } = told;
  const view = (says: string, waits_for_you = false): StandsView => ({
    says,
    since: iso(told.since),
    waits_for_you,
  });
  const { says } = standingWords(wholeOf(told), READER);
  if (is === "stuck") {
    const stuck = stuckOf(told, isAgent);
    return view(stuck.says, stuck.yours);
  }
  if (is === "goal-not-done" && told.teamWorks !== true)
    return !forYou
      ? view(says)
      : told.teamWorks === false
        ? view(
            says +
              ". If you can see that it's done, `answer_goal`; or `send`, and it goes on",
            true,
          )
        : // Not known: a word to it would interrupt one that only waits for its own agents.
          view(
            says +
              ". It may have agents at work: look with `agents` and `under` first, and `send` to it if none is",
            true,
          );
  if (!forYou) return view(says);
  switch (is) {
    case "says-done":
      return view(
        says + ", and waits for you to say whether it is: `answer_goal`",
        true,
      );
    case "asking":
      return view(
        "is waiting for your answer: `waiting_for` has where it asked",
        true,
      );
    case "waiting":
      return view(says, true);
    case "working":
      // What it said or asked before this turn is still the reader's to answer.
      return view(
        saysDone
          ? "is working, and has said that its goal is done, which waits for you: `answer_goal`"
          : says +
              ", and has a question for you: `waiting_for` has where it asked",
        true,
      );
    default:
      return view(says);
  }
}

/** The most of those that need the caller named in one line: the rest say so on their rows. */
const NAMED = 8;

/** A page of agents in a few sentences: whoever needs the caller first, by name, and the rest counted. */
function teamWords(
  rows: readonly {
    readonly login: string;
    readonly is: Told["is"] | null;
    readonly stands: StandsView | null;
  }[],
  more: boolean,
): string {
  if (rows.length === 0) return "";
  const yours = rows.filter((r) => r.stands?.waits_for_you === true);
  const counts = new Map<string, number>();
  for (const { is, stands } of rows) {
    if (stands?.waits_for_you === true) continue;
    const word = is === null ? "that couldn't be read" : COUNTED[is];
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const rest = [...counts]
    .toSorted(([, a], [, b]) => b - a)
    .map(([word, n]) => `${String(n)} ${word}`)
    .join(", ");
  const unread = rows.filter((r) => r.stands === null).length;
  const of = `${String(rows.length)} ${rows.length === 1 ? "agent" : "agents"}${more ? " on this page" : ""}`;
  if (unread === rows.length)
    return `How ${of} ${rows.length === 1 ? "stands" : "stand"} couldn't be read.`;
  return [
    yours.length === 0
      ? `Of ${of}, none is ${unread === 0 ? "" : "known to be "}waiting for you.`
      : `Of ${of}, ${String(yours.length)} ${yours.length === 1 ? "is" : "are"} waiting for you.`,
    ...yours
      .slice(0, NAMED)
      .map(({ login, stands }) => `${login} ${stands?.says ?? ""}.`),
    ...(yours.length > NAMED
      ? [
          `${String(yours.length - NAMED)} more: \`waits_for_you\` on their rows.`,
        ]
      : []),
    ...(rest === ""
      ? []
      : [(yours.length === 0 ? "" : "The rest: ") + rest + "."]),
  ].join(" ");
}

/** A state in a count: "3 working, 1 waiting for somebody else". One left out doesn't compile. */
const COUNTED: Readonly<Record<Told["is"], string>> = {
  working: "working",
  starting: "starting",
  asking: "waiting for somebody else's answer",
  "says-done": "done by their own word, waiting for whoever set the goal",
  "goal-not-done": "stopped for now with their goal still open",
  waiting: "waiting",
  "goes-on": "waiting, and going on by themselves",
  stuck: "unable to go on",
  unheard: "not getting messages",
  resting: "resting",
  ended: "with no session now",
  "didnt-start": "that didn't start",
  "not-started": "not started yet",
  stopped: "stopped by somebody",
  revoked: "revoked",
  retired: "retired",
  unavailable: "not available",
};

export { standsView, teamWords };
export type { StandsView, Told };
