// Home's Waiting for you (githost/githost#388): everything that stands still until the reader does something, in one
// list. The agents that asked them something or say their goal is done, whoever started them, then the reviews,
// invitations and people's questions their Inbox holds. From what Home has read already, so it costs no call. Pure.
//
// First come those who said that they can't go on without the reader, those with a question before those that say they're done (githost#1124), then what was asked of them that nobody says has
// stopped anything (a review, an invitation), then work an agent left open with nobody asked to look at it (githost#1113), then a start that waits for an organization's computer, which may come back
// by itself, then an agent that asked and works on, and last whether a
// computer is theirs, which nothing waits on (githost#157, #716). In each, the longest waiting first. What the reader has answered isn't here, whether or not the agent has
// read the answer.
import { askToRebase } from "../rebase-ask.ts";
import { goalInMessage } from "@githost/lib/inbound";
import type { Needs } from "@githost/rest/home";
import {
  onlyCommit,
  showsDone,
  type ShowsDone,
} from "../account/shows-done.ts";
import type { RefsNow } from "../status-refs.ts";
import { statusWords } from "../status-html.ts";
import type { Whole } from "./whole-question.ts";
import {
  askInMessage,
  askShown,
  askWords,
  atWrote,
  onOf,
  overOn,
  type AskedThere,
  type On,
} from "../account/ask-words.ts";
import {
  heldAsk,
  isLate,
  isQuestion,
  LATE_LINE,
  questionLine,
  windowWords,
  type HeldAsk,
} from "../account/spoke-words.ts";
import { toAnswer } from "../answering.ts";
import {
  accountPath,
  agentShown,
  answerGoalPath,
  commitPath,
  issuePath,
  pullPath,
  plural,
} from "../format.ts";
import { gist } from "../feedrows.ts";
import { visibleTextParts } from "../visible-name.ts";
import {
  calledOffAt,
  justClosed,
  messageAsked,
} from "../account/closed-question.ts";
import { toCheck } from "./answer.ts";
import {
  goesOn,
  saysDoneWords,
  type HeardYou,
  waitsSince,
  type LedAgent,
  type LedGoal,
  type Pushed,
  type ToMerge,
} from "./led.ts";
import type { AlsoAsked, ReadyLine } from "./ready.ts";

/** So many each have a whole row. */
const WAITING_WHOLE = 6;
/** Of more than that, so many: the rest are a line each, by what they were asked for, so all of them can be looked through on a phone (githost#1124). */
export const WAITING_SHOWN = 3;

/** How many of `waiting` have a whole row. */
export const wholeRows = (waiting: number): number =>
  waiting > WAITING_WHOLE ? WAITING_SHOWN : waiting;

/** Stopped until the reader answers or acts; asked, and nobody says that anything has stopped; left for them, with nobody asked (githost#1113); or its computer may come back by itself. */
export type Stands = "until-you" | "asked" | "left" | "may-pass";
const STANDS: readonly Stands[] = ["until-you", "asked", "left", "may-pass"];

/** Work an agent of the reader's asks them to look at, or left open without asking anybody. */
export interface Asked {
  readonly title: string;
  readonly href: string;
  readonly repo: string | null;
  readonly then: string;
  /** It asked nobody to look at it (githost#1113). */
  readonly unasked?: true | undefined;
  /** It's approved, and waits for the reader to merge it, or to get what's in its way mended (githost#1197): what leads to it, and the button. */
  readonly merge?:
    | { readonly words: string; readonly label: string }
    | undefined;
}

/** What an agent merged itself or pushed since it was asked, where it gave nothing that shows it's done: what there is to go by, and no claim that it was for this. */
export interface PushedSince {
  readonly title: string;
  readonly href: string;
  /** Null for a pull request it merged. */
  readonly branch: string | null;
  readonly repo: string;
  readonly at: number;
  /** The reader is who asked. */
  readonly byYou: boolean;
}

/** A press on a pull request's own page, from Home: its form's fields (lib/collab-forms.ts). */
export type Sends =
  | { readonly action: "comment"; readonly body: string }
  | { readonly action: "update-branch"; readonly head: string };

/** One thing that waits for the reader. */
export interface WaitingRow {
  readonly key: string;
  /** What an agent was asked for, in the words it was asked in: what the reader remembers it by (githost#1124). Undefined where that isn't known. */
  readonly askedFor?: string | undefined;
  /** The reader asked for that: every row says so, wherever it stands, since nobody could tell what came of theirs (githost#1130). */
  readonly byYou?: true | undefined;
  /** When they did; undefined where that isn't known. */
  readonly askedAt?: number | undefined;
  /** Who waits, by login; null where nobody is known to, as with a computer's question. */
  readonly who: string | null;
  /** The agent that started it, by login, where that isn't the reader; null where a person did, or for a person. */
  readonly startedBy: string | null;
  readonly since: number | null;
  /** An agent that asked, and works on meanwhile. */
  readonly going: boolean;
  /** How surely it stands still until the reader does something: its place in the list. */
  readonly stands: Stands;
  /** What it asks, in its own words as it wrote them; null where they aren't here, or it asked for something with a name of its own. */
  readonly quote: string | null;
  /** All that it wrote there, where that's here: the row shows it whole (githost#1160). */
  readonly whole?: Whole | undefined;
  /** It has a question open in its session: which one, the reader's Inbox says (githost#841). */
  readonly session?: true | undefined;
  /** The command or the file it asks to be allowed, as it is, or the start of its first line; undefined for any other question. */
  readonly step?: string | undefined;
  /** Where the rest of that command is, said under it; undefined where it's whole. */
  readonly rest?: string | undefined;
  /** What the agent says that command is for: its own claim, which a page says as that. */
  readonly why?: string | undefined;
  /** What an agent that says its goal is done gave as showing it: to look at before Done or Not yet (githost#157). */
  readonly shows?: readonly ShowsDone[] | undefined;
  readonly pushed?: PushedSince | undefined;
  /** The one thing there is to look at before the reader answers, which they do on its page (githost#1114). */
  readonly look?: { readonly title: string; readonly href: string } | undefined;
  /** With nothing it pushed either: the issue it was set on, where it may have said what it found. */
  readonly saidOn?:
    | { readonly title: string; readonly href: string }
    | undefined;
  /** What it waits for, before `on`; "" where that says it all. */
  readonly words: string;
  /** How many more questions the agent has asked the reader, which wait too (githost#955). */
  readonly others: number;
  readonly on: { readonly title: string; readonly href: string } | null;
  /** Everybody else who waits for an answer on the same page, in the order the row says them: one answer there is to them all (githost#1162). */
  readonly together?: readonly AlsoAsked[] | undefined;
  /** What it asks of `on` besides, after its name. */
  readonly then?: string | undefined;
  /** The one review the same agent asks for too, or what it left open with nobody asked: one job, so not a row of its own (githost#1038). */
  readonly also?: Asked | undefined;
  /** It has read what the reader wrote to it, and may have answered (githost#981). */
  readonly heardYou?: HeardYou | undefined;
  /** It has also said that it's done, though what it asks takes the row. */
  readonly done?: true | undefined;
  /** It stopped with its goal open, for the reader to say whether it is: the last it said since it was asked, or null for nothing (githost#1199). */
  readonly stopped?:
    | { readonly said: string | null; readonly hint?: string | undefined }
    | undefined;
  /** It asks about a computer, first used `since`, or about several, the newest `since`; undefined for anything else (githost#916). */
  readonly computer?: "one" | "several" | undefined;
  /** `owner/name`, where the reader's Inbox says whose thing it is. */
  readonly repo: string | null;
  /** The way to do it; null where nothing here would. */
  readonly act: { readonly label: string; readonly href: string } | null;
  /** What one press sends there instead of only leading there (githost#1197). */
  readonly sends?: Sends | undefined;
  /** When the reader wrote there, where nothing has come of it. */
  readonly wroteAt?: number | undefined;
  /** The reader may close the question without answering: the issue it's on, the message (messageAsked), or null for one whose id isn't here. Undefined for anything else. */
  readonly closes: string | null | undefined;
  /** Nobody waits for an answer to it, so the reader may put it away: its notification (githost/githost#1173). */
  readonly away?: string | undefined;
  /** Its start waits for a computer however long that takes, and the reader may call it off (githost/githost#1156). */
  readonly callsOff?: true | undefined;
  /** With `callsOff`: how what the reader asked for begins, in their own words, where they asked in any. */
  readonly asked?: string | undefined;
}

/** What each kind in the reader's Inbox says of who asked, before its title. */
const ASKED: Readonly<Record<ReadyLine["kind"], string>> = {
  review: "Asks for your review of",
  changes: "Asked for changes on your pull request",
  approved: "Approved your pull request",
  // Whoever set the run off may not know that it waits, so nothing says they asked.
  approval: "Set off a run that needs your approval:",
  key: "Asked for a key:",
  transcripts: "",
  permission: "",
  invitation: "",
  mention: "Asked you on",
  ask: "",
};

/** What one that says it's done waits for. */
const FOR_DONE = ", and waits for your Done or Not yet.";

/** The button where one commit is all it gave to show it. */
const ANSWER_THERE = { label: "Look and answer" };

/** What an agent waits for, by what it asked on (needs.ts why), and where on its page that's answered: a goal, where the work it gave is (to-answer.ts). */
function onItsPage(
  why: string | null,
): Pick<WaitingRow, "words"> & { readonly label: string; readonly at: string } {
  switch (why) {
    case "goal":
      return {
        words: `It says its goal is done${FOR_DONE}`,
        label: "Answer",
        at: "/answer",
      };
    case "message":
      return {
        words: "It asked you in a message.",
        label: "Answer",
        at: "#write-text",
      };
    case "session":
      return {
        words: "It has a question open for you in its session.",
        label: "Answer",
        at: "#question",
      };
    case "key":
      return { words: "It asked you for a key.", label: "See which", at: "" };
    case "codespace":
    case "computer":
      return {
        words: `It hasn't started: the ${why} it's to run on isn't ready for it. Its page says what to do.`,
        label: "Open its page",
        at: "",
      };
    default:
      return {
        words: "It asked you a question.",
        label: "See what it asked",
        at: "",
      };
  }
}

/** What an agent was asked for, and whether the reader asked. */
type AskedFor = Pick<LedGoal, "sentence" | "titled" | "byYou"> &
  Partial<Pick<LedGoal, "setAt">>;

/** What Home has read that says who waits. */
export interface WaitingFrom {
  /** The agents the reader leads directly, by login. */
  readonly led: readonly (LedAgent & { readonly login: string })[];
  readonly needs: Needs | null;
  /** The agents' pull requests that only wait for the reader to merge them, whoever's agents those are: who opened each, and who approved it, by login (githost#1197). */
  readonly toMerge?:
    | readonly (ToMerge & {
        readonly who: string;
        readonly by: readonly string[];
      })[]
    | undefined;
  /** The agents led by others whose work the reader sent back, by login: what their Inbox says of it comes a moment after. */
  readonly sentBack?: ReadonlySet<string> | undefined;
  readonly ready: readonly ReadyLine[];
  /** What the reader's Inbox holds where those agents asked. */
  readonly asked: readonly AskedThere[];
  /** What each of the reader's agents last said, and when, by id. */
  readonly said?:
    | ReadonlyMap<number, { readonly text: string; readonly at: number }>
    | undefined;
  /** The messages those agents asked in, by id, in their words. */
  readonly messages: ReadonlyMap<string, string>;
  /** When the reader answered those messages, by id: only those they have. */
  readonly answered: ReadonlyMap<string, number>;
  /** What the reader's agents were asked for, by id. */
  readonly askedFor: ReadonlyMap<number, AskedFor>;
  /** The repositories the reader reads, by id. */
  readonly names: ReadonlyMap<number, string>;
  /** The titles of what their goals name. */
  readonly links: RefsNow;
  /** This githost's own address. */
  readonly origin: string;
  readonly self: number | null;
  /** The reader's login. */
  readonly reader: string;
}

/** A question asked in a comment, in the agent's words, linked at that comment. Null where the reader can't be told where. */
function askedIn(
  from: WaitingFrom,
  agent: { readonly id: number; readonly login: string },
  on: On | null,
): Pick<
  WaitingRow,
  "quote" | "whole" | "words" | "on" | "act" | "closes"
> | null {
  const repo = on === null ? undefined : from.names.get(on.repoId);
  if (on === null || repo === undefined) return null;
  const page = (on.type === "PullRequest" ? pullPath : issuePath)(
    repo,
    on.number,
  );
  const said = askWords(from.asked, agent.id, on, from.reader);
  const href = atWrote(page, said?.wrote ?? null);
  // The issue's title is in the Inbox's own line of the same question, where it was read.
  const line = from.ready.find((l) => samePull(l.href, page));
  return {
    quote: said?.words ?? null,
    whole: said?.whole,
    words: said === null ? "Asked you on" : "On",
    on: { title: line?.title ?? `${repo}#${String(on.number)}`, href },
    act: { label: "Answer there", href: toAnswer(href) },
    closes: page,
  };
}

/** What an agent waits for on its own page, with the question or the goal in words where the reader's Inbox has them. */
function onIts(
  from: WaitingFrom,
  login: string,
  why: string | null,
  goal: AskedFor | null = null,
): Pick<WaitingRow, "quote" | "whole" | "words" | "on" | "act" | "closes"> {
  const { words, label, at } = onItsPage(why);
  const need = from.needs?.agents.find(
    (a) => a.agent.login === login && a.need === "asks" && a.why === why,
  );
  const id = need?.message_id;
  const text = id == null ? undefined : from.messages.get(id);
  const told = text === undefined ? null : goalInMessage(text);
  const done =
    why === "goal"
      ? (goal ??
        (need === undefined ? undefined : from.askedFor.get(need.agent.id)) ??
        (told === null ? null : { sentence: told }))
      : null;
  const quote =
    why === "message" && text !== undefined ? askInMessage(text) : null;
  return {
    quote,
    whole:
      quote === null || text === undefined
        ? undefined
        : { text, paragraphs: 1 },
    words:
      done !== null
        ? `It ${saysDoneWords(done)}${FOR_DONE}`
        : quote !== null
          ? "In a message to you."
          : words,
    on: null,
    act: {
      label,
      href:
        accountPath(login, "agent") +
        // Its page may show several of its questions: the box answers the one quoted here, and no other (githost#955).
        (why === "message" && id != null
          ? `?${new URLSearchParams({ answer: id }).toString()}#write`
          : at),
    },
    closes:
      why !== "message" ? undefined : id == null ? null : messageAsked(id),
  };
}

/** What holds its start, in the words the Agents list has; its own page where nothing else is the reader's to open. */
const heldRow = (
  held: HeldAsk,
  login: string,
): Pick<
  WaitingRow,
  "quote" | "words" | "on" | "act" | "closes" | "callsOff" | "asked"
> => ({
  quote: null,
  words: held.line,
  on: null,
  act: held.at ?? { label: "Open its page", href: accountPath(login, "agent") },
  closes: undefined,
  ...(held.lasts ? { callsOff: true } : {}),
  ...(held.asked === undefined ? {} : { asked: held.asked }),
});

/**
 * A new reader took "opened, and hasn't asked anybody to look at it" for a complaint, and a title such as "The prices are
 * on the page" for a page that was live already (githost#1113). So this says that it's a proposal, and what waits on it.
 */
const LEFT_OPEN = "but asked nobody to look. Nothing changes until it's merged";

/** What an agent the reader leads left open with nobody asked, as something to look at; null for none, or where it asks for its review by now. */
function leftOpen(
  from: WaitingFrom,
  a: WaitingFrom["led"][number],
): Asked | null {
  const { unasked: u } = a;
  if (u === null || u.repo === null) return null;
  const href = pullPath(u.repo, u.number);
  return from.ready.some((l) => l.who === a.login && pullOf(l.href) === href)
    ? null
    : {
        title: u.title,
        href,
        repo: u.repo,
        then: LEFT_OPEN,
        unasked: true,
      };
}

/** One the reader leads, where it waits for them. */
function ledRow(
  from: WaitingFrom,
  a: WaitingFrom["led"][number],
): WaitingRow | null {
  const left = leftOpen(from, a);
  if (waitsSince(a) === null) return left === null ? null : openRow(a, left);
  const row = asksRow(from, a);
  if (row === null || left === null || row.going) return row;
  // One job is one row (githost#1038): what shows that it's done is what there is to look at.
  const shows = row.shows ?? [];
  return row.shows !== undefined &&
    (shows.length === 0 ||
      shows.some((s) => s.href !== null && pullOf(s.href) === left.href))
    ? doneWith(row, left, ", and proposes", left.then)
    : { ...row, also: left };
}

/** One that left something open and asked nobody to look: it never said that it waits, but nobody else will judge it. */
const openRow = (a: WaitingFrom["led"][number], left: Asked): WaitingRow => ({
  key: a.login,
  who: a.login,
  startedBy: null,
  since: a.unasked?.since ?? null,
  going: false,
  stands: "left",
  quote: null,
  words: "Proposes",
  on: { title: left.title, href: left.href },
  then: left.then,
  repo: left.repo,
  others: 0,
  ...(a.heardYou === null ? {} : { heardYou: a.heardYou }),
  act: lookAct(left),
  closes: undefined,
});

/** What an agent pushed or merged itself, as a row leads to it: `branch` is null for a pull request. */
export const pushedLink = (p: Pushed, repo: string) => ({
  title: p.title ?? ("pull" in p.on ? "a pull request" : "what it changed"),
  href: "pull" in p.on ? pullPath(repo, p.on.pull) : commitPath(repo, p.on.oid),
  branch: "pull" in p.on ? null : p.on.branch,
  repo,
  at: p.at,
});

/** Where the reader can look before they answer one that gave nothing that shows it's done. */
function lookedFor(
  a: WaitingFrom["led"][number],
): Pick<WaitingRow, "pushed" | "saidOn"> {
  const { pushed: p, goal } = a;
  if (goal === null || goal.shows.length > 0) return {};
  if (p !== null && p.repo !== null)
    return {
      pushed: {
        ...pushedLink(p, p.repo),
        byYou: goal.byYou === true,
      },
    };
  return goal.on === undefined
    ? {}
    : {
        saidOn: {
          title: goal.sentence,
          href: issuePath(goal.on.repo, goal.on.number),
        },
      };
}

/** One that asked the reader something, or says it's done. */
function asksRow(
  from: WaitingFrom,
  a: WaitingFrom["led"][number],
): WaitingRow | null {
  const since = waitsSince(a);
  if (since === null) return null;
  const page = accountPath(a.login, "agent");
  const row = {
    key: a.login,
    who: a.login,
    startedBy: null,
    since,
    going: goesOn(a),
    stands: "until-you" as const,
    repo: null,
    others: 0,
    ...(a.saysDone === null ? {} : { done: true as const }),
    ...(a.heardYou === null ? {} : { heardYou: a.heardYou }),
  };
  const itsPage = (why: string | null): WaitingRow => ({
    ...row,
    ...onIts(from, a.login, why, a.goal),
  });
  if (a.asksYou === null) {
    const shows = showsDone(a.goal?.shows ?? [], from.links, from.origin);
    const gone = lookedFor(a);
    const [one, ...more] = shows;
    const goal = itsPage("goal");
    // Its commit's page has the request, what's gone and the question: one button for all of it (githost#1142).
    if (onlyCommit(a.goal?.shows ?? [], from.origin) !== null)
      return {
        ...goal,
        act: { ...ANSWER_THERE, href: answerGoalPath(a.login) },
      };
    return {
      ...goal,
      shows,
      ...gone,
      look:
        one === undefined
          ? (gone.pushed ?? gone.saidOn)
          : one.href === null || more.length > 0
            ? undefined
            : { title: one.name, href: one.href },
    };
  }
  const { ask } = a;
  if (ask === null) return itsPage(null);
  const held = heldAsk({ asks: ask, asleep: a.asleep }, ask.id);
  if (held !== null) return { ...row, ...heldRow(held, a.login) };
  if (isQuestion(ask))
    return {
      ...itsPage("session"),
      words: questionLine(a.asleep, ask),
      session: true as const,
      act: {
        label: "Answer",
        href: page + (a.asleep && !isLate(ask) ? "#write-text" : "#question"),
      },
    };
  const there = askedIn(
    from,
    { id: a.agentId, login: a.login },
    onOf(ask.repoId, ask.thing),
  );
  return there === null ? itsPage(ask.on) : { ...row, ...there };
}

/** One that somebody else started, or that Home has no other word of. */
function needsRow(
  from: WaitingFrom,
  a: Needs["agents"][number],
): WaitingRow | null {
  const { login, id } = a.agent;
  if (a.need !== "asks" || a.lead !== null || login === null) return null;
  const since = Date.parse(a.since);
  const on = onNeeds(a);
  if (on !== null && overOn(from.asked, on, since, id) !== null) return null;
  if (answeredInMessage(a, from.answered) !== null) return null;
  // Held on their organization's computer, which asks nobody by name: the list of those they lead says which and why.
  const led = from.led.find((l) => l.login === login);
  // Its row hears first that its goal was answered, and what each person is told follows a moment later (githost#1098).
  if (
    a.why === "goal" &&
    (from.sentBack?.has(login) === true ||
      (led?.goal != null && led.goal.state !== "says_done"))
  )
    return null;
  // And that a start they called off doesn't wait: said to wait still, "Its page says what to do" stood under "Done" (githost#1156).
  if (
    (a.why === "computer" || a.why === "codespace") &&
    led !== undefined &&
    led.ask === null
  )
    return null;
  const ask = led?.ask ?? null;
  const held =
    led === undefined || ask === null || ask.machine === null
      ? null
      : heldAsk({ asks: ask, asleep: led.asleep }, from.self);
  return {
    key: login,
    who: login,
    startedBy: a.started_by?.login ?? null,
    since,
    going: a.working === true,
    // Only one held on a machine that isn't the reader's own may go on without them.
    stands: held !== null && ask?.id !== from.self ? "may-pass" : "until-you",
    repo: null,
    others: 0,
    ...(held !== null
      ? heldRow(held, login)
      : (askedIn(from, { id, login }, on) ?? onIts(from, login, a.why))),
    ...(a.why === "session" ? { session: true as const } : {}),
  };
}

/** What it was asked, then how it stands: its goal is open, whatever its own words say of it, since it may well have done it all (githost#1199). */
const stoppedWords = (goal: AskedFor | undefined): string =>
  goal === undefined || goal.sentence === ""
    ? "It stopped with its goal still open"
    : `${goal.byYou === true ? "You asked" : "It was asked"}: “${goal.sentence}” It stopped with that still open`;

/**
 * One that stopped with its goal open: its row stands where one's does that says it's done, since the reader is asked the
 * same of it. Among what had gone wrong, whoever read only what waits for them missed it, and the first line counted it
 * apart (githost#1199).
 */
function stoppedRow(
  from: WaitingFrom,
  a: Needs["agents"][number],
): WaitingRow | null {
  const { login, id } = a.agent;
  if (login === null) return null;
  const led = from.led.find((l) => l.login === login);
  // They've answered, and what each person is told follows a moment later (githost#1098).
  if (led?.goal != null && led.goal.state !== "open") return null;
  const goal = led?.goal ?? from.askedFor.get(id);
  const said = led?.said ?? from.said?.get(id);
  const asked = led?.goal?.askedAt ?? goal?.setAt;
  const window = a.window ?? null;
  return {
    key: login,
    who: login,
    startedBy: a.started_by?.login ?? null,
    since: Date.parse(a.since),
    going: false,
    stands: "until-you",
    quote: null,
    stopped: {
      // From before it was asked, it's about something else.
      said:
        said == null || (asked !== undefined && said.at < asked)
          ? null
          : said.text,
      ...(window === null
        ? {}
        : {
            hint: windowWords(
              agentShown(login, login.split("/").at(0)),
              window,
            ),
          }),
    },
    words: `${stoppedWords(goal)}${FOR_DONE}`,
    on: null,
    repo: null,
    others: 0,
    ...(led?.heardYou == null ? {} : { heardYou: led.heardYou }),
    act: { label: "Answer", href: `${accountPath(login, "agent")}#goal` },
    closes: undefined,
  };
}

/** When the reader answered what `a` asked them in a message, whether or not it has read that; null where they haven't. */
export const answeredInMessage = (
  a: Needs["agents"][number],
  answered: ReadonlyMap<string, number>,
): number | null =>
  a.need === "asks" && a.why === "message" && a.message_id != null
    ? (answered.get(a.message_id) ?? null)
    : null;

/** Where one of the reader's agents asked them in a comment; null for anywhere else. */
function onNeeds(a: Needs["agents"][number]): On | null {
  const on = a.asked_on;
  return a.need !== "asks" || a.why !== "mention" || on === null
    ? null
    : { repoId: on.repository_id, type: on.type, number: on.number };
}

/** Everywhere they did, for Home to ask what the reader's Inbox holds there, and which of the repositories they read. */
export const placesAsked = (needs: Needs): On[] =>
  needs.agents.flatMap((a) => onNeeds(a) ?? []);

/** One pull request, though what an agent asked on says `/issues/4` of it: a repository numbers both together (githost#1197). */
export const samePull = (a: string, b: string): boolean =>
  pullOf(a).replace("/issues/", "/pull/") ===
  pullOf(b).replace("/issues/", "/pull/");

/** An address without the part of the page it opens: a pull request's, whichever of its tabs a link leads to. */
const pullOf = (href: string): string =>
  (href.split(/[?#]/)[0] ?? href).replace(/\/files$/, "");

/**
 * A review that an agent of the reader's own asks for, or an organization's, as what there is to do. "Review" and "approve" name neither, and a
 * newcomer didn't know which button the agent waited for (githost#1038). What's in the reader's own repository is theirs
 * to merge; whether they may in an organization's isn't known here. Another person's agent may want an opinion.
 */
function lookAt(l: ReadyLine, reader: string): Asked | null {
  const mine = `${reader}/`.toLowerCase();
  const theirs =
    l.who?.toLowerCase().startsWith(mine) === true || l.organizations === true;
  if (l.kind !== "review" || !theirs) return null;
  return {
    title: l.title,
    href: pullOf(l.href),
    repo: l.repo,
    then: l.repo?.toLowerCase().startsWith(mine) === true ? "and merge it" : "",
  };
}

const LOOK = "asks you to look at";
const lookAct = ({ href }: Asked): WaitingRow["act"] => ({
  label: "Look at it",
  href,
});

/** The row of one that says it's done, leading to the work there is to look at. */
const doneWith = (
  row: WaitingRow,
  work: Asked,
  words: string,
  then: string,
): WaitingRow => ({
  ...row,
  words: row.words.replace(FOR_DONE, words),
  on: { title: work.title, href: work.href },
  repo: work.repo,
  then,
  shows: (row.shows ?? []).filter(
    (s) => s.href === null || pullOf(s.href) !== work.href,
  ),
  // The work itself is there to look at.
  pushed: undefined,
  saidOn: undefined,
  look: undefined,
  act: lookAct(work),
});

/**
 * An agent's row with the one review it asks for: one job, asked once. Said to be done, the work is what there is to
 * look at, so the row leads there and not to Done. Null where they may be two jobs.
 */
function withReview(row: WaitingRow, asks: readonly Asked[]) {
  const shown = (row.shows ?? []).flatMap((s) => s.href ?? []).map(pullOf);
  const work =
    row.shows === undefined || shown.length === 0
      ? asks
      : asks.filter((a) => shown.includes(a.href));
  const [one] = work;
  if (one === undefined || work.length > 1 || row.stands !== "until-you")
    return null;
  if (row.shows === undefined)
    return row.going ? null : { asked: one, row: { ...row, also: one } };
  return { asked: one, row: doneWith(row, one, `, and ${LOOK}`, one.then) };
}

type Merges = NonNullable<WaitingFrom["toMerge"]>[number];

const TO_MERGE = "Ready for you to merge:";
/** Said for whoever merged the other one, who may never have heard of a conflict. */
const NO_LONGER_FITS =
  "Approved, but another change went in first, and this one doesn't fit any more:";
/** The same of one that they were asked to look at, and nobody approved. */
const ASKED_NO_LONGER_FITS =
  "Another change went in first, and this one doesn't fit any more:";
/** And after the title of one that its agent also asked them something on. */
const FITS_NO_MORE =
  "which doesn't fit any more, since another change went in first";
const TO_UPDATE =
  "Approved, and has to be brought up to date before you can merge it:";

/** Each of those in a line of its own, after who waits. */
const MERGE_BRIEF: ReadonlyMap<string, string> = new Map([
  [TO_MERGE, "has a change ready for you to merge"],
  [NO_LONGER_FITS, "has a change that doesn't fit any more"],
  [ASKED_NO_LONGER_FITS, "has a change that doesn't fit any more"],
  [TO_UPDATE, "has a change to bring up to date"],
]);

/** What there is to do about an approved change, and what one press sends. */
function mergeStep(p: Merges): {
  readonly words: string;
  readonly label: string;
  readonly sends?: Sends | undefined;
} {
  const { mend } = p;
  if (mend === undefined) return { words: TO_MERGE, label: "Look and merge" };
  const { why, at } = mend;
  if (why === "behind")
    return at === undefined
      ? { words: TO_UPDATE, label: "Look at it" }
      : {
          words: TO_UPDATE,
          label: "Bring it up to date",
          sends: { action: "update-branch", head: at.head },
        };
  const words = mend.asked === true ? ASKED_NO_LONGER_FITS : NO_LONGER_FITS;
  return at === undefined
    ? { words, label: "Look at it" }
    : {
        words,
        label: `Ask ${agentShown(p.who, p.who.split("/")[0])} to fix it`,
        sends: {
          action: "comment",
          body: askToRebase(p.who, at.head, at.base),
        },
      };
}

const listed = new Intl.ListFormat("en", { type: "conjunction" });

/** An approved pull request, as what there is to merge, with whoever approved it. */
function mergeOf(p: Merges, reader: string): Asked {
  const by = p.by.map((login) =>
    login === reader ? "you" : agentShown(login, reader),
  );
  return {
    title: p.title,
    href: pullPath(p.repo, p.number),
    repo: p.repo,
    then: by.length === 0 ? "" : `approved by ${listed.format(by)}`,
    // Beside something else that the agent has for them, it leads there and sends nothing.
    merge: {
      words: mergeStep(p).words,
      label: p.mend === undefined ? "Look and merge" : "Look at it",
    },
  };
}

/** Approved, and nobody but the reader is known to be about to merge it, or to know what's in its way. */
function mergeRow(p: Merges, work: Asked): WaitingRow {
  const { words, label, sends } = mergeStep(p);
  return {
    key: `merge ${work.href}`,
    who: p.who,
    startedBy: null,
    since: p.since,
    going: false,
    stands: "asked",
    quote: null,
    words,
    on: { title: work.title, href: work.href },
    then: work.then,
    repo: work.repo,
    others: 0,
    act: { label, href: work.href },
    sends,
    wroteAt: p.mend?.wroteAt,
    closes: undefined,
  };
}

/** Whether a row gives this pull request as what shows that its agent is done. */
const showsIt = (r: WaitingRow, href: string): boolean =>
  (r.shows ?? []).some((s) => s.href !== null && pullOf(s.href) === href);

/** What the reader's Inbox holds: a review, an invitation, a question of a person's or of an agent with no session. */
function readyRow(l: ReadyLine, look: Asked | null = null): WaitingRow {
  const quoted = l.quote !== null;
  // Which agent was used on the computer is in the words: it isn't the one that waits.
  const computer = l.kind === "transcripts";
  const who = computer ? null : l.who;
  const on =
    // With nobody to name, its title is where a name would be.
    l.title === "" ? null : { title: l.title, href: l.href };
  return {
    key: `${l.kind} ${l.href}`,
    who,
    ...(computer ? { computer: l.several === true ? "several" : "one" } : {}),
    startedBy: null,
    since: l.since,
    going: false,
    stands: l.kind === "mention" ? "until-you" : "asked",
    quote: l.quote,
    whole: l.whole,
    words:
      look !== null
        ? "Asks you to look at"
        : who === null
          ? // Under "Waiting for you", "For you" says nothing; before a repository's name it's how that's said (githost#1173).
            l.kind === "ask" && l.repo === null
            ? ""
            : l.words
          : quoted
            ? "On"
            : ASKED[l.kind],
    on: look ?? on,
    then: look?.then,
    repo: l.repo,
    others: 0,
    act:
      look !== null
        ? lookAct(look)
        : {
            label: l.kind === "mention" ? "Answer there" : l.act,
            href: l.kind === "mention" ? toAnswer(l.href) : l.href,
          },
    closes:
      l.kind === "mention" && l.who?.includes("/") === true
        ? l.href.split("#")[0]
        : undefined,
    ...(l.thread === undefined ? {} : { away: l.thread }),
  };
}

/**
 * One row for the questions several people and agents wait on at one page: writing there answers them all, so whoever
 * does sees them all first (githost#1162). A person's comes first, then the newest.
 */
function togetherRow(l: ReadyLine, also: readonly AlsoAsked[]): WaitingRow {
  const all = [
    {
      who: l.who,
      since: l.since,
      quote: l.quote,
      href: l.href,
      whole: l.whole,
    },
    ...also,
  ].toSorted(
    (a, b) =>
      Number(a.who?.includes("/") === true) -
      Number(b.who?.includes("/") === true),
  );
  const [first, ...rest] = all;
  return {
    ...readyRow({
      ...l,
      whole: undefined,
      ...first,
      words: first?.who == null ? "Somebody asked you on" : l.words,
    }),
    key: `${l.kind} ${pullOf(l.href)}`,
    together: rest,
  };
}

/** Since when a row has waited, for its place: several questions wait since the oldest. */
const waitedSince = (r: WaitingRow): number =>
  Math.min(r.since ?? LAST, ...(r.together ?? []).map((q) => q.since ?? LAST));

/** Of the questions beside a row's first, so many are said; the rest are counted. */
export const TOGETHER_SHOWN = 1;

/** What ends a sentence whose last words are a title: nothing where the title ends one itself. */
export const endOf = (title: string): string =>
  /[.!?…]$/.test(title.trimEnd()) ? "" : ".";

/** The most of a command or a question a row shows, in characters: the agent's page has all of it. */
const STEP_MOST = 160;

const cutTo = (line: string): string =>
  line.length <= STEP_MOST
    ? line
    : line.slice(0, STEP_MOST).toWellFormed().trimEnd() + "…";

const oneLine = (text: string): string =>
  cutTo(text.replace(/\s+/g, " ").trim());

/**
 * A command's first line, with what nobody would see in it written out, and whether there's more. Two lines are two
 * commands, and joined by a space they'd read as one. What's left out is said in words: somebody may decide from here.
 */
function startOf(command: string): {
  readonly text: string;
  readonly more: boolean;
} {
  const [first = "", ...rest] = command.trim().split(/\r\n|\n|\r/);
  const line = visibleTextParts(first.trimEnd())
    .map((p) => ("text" in p ? p.text : p.code))
    .join("");
  return {
    text: cutTo(line),
    more: rest.length > 0 || line.length > STEP_MOST,
  };
}

/** What auth says a question with choices wants (its question titles): not a step, so its words are its own. */
const ASKS_SOMETHING = "ask you something";

/** What it asks to do. */
const asksTo = ({ wants }: NonNullable<ReadyLine["step"]>): string =>
  `Asks to ${wants === "" ? "take a step" : wants}`;

/** Where all of a command is, after a row that shows only how it starts. */
const restOf = (
  step: NonNullable<ReadyLine["step"]>,
  question: boolean,
  who: string | null,
): string | undefined =>
  !question && startOf(step.what).more
    ? `This is only the start of the command. ${who === null ? "The agent" : (who.split("/").at(-1) ?? who)}'s page has the rest.`
    : undefined;

/** How an agent stands with its step open. */
const meanwhile = ({ held, waits }: NonNullable<ReadyLine["step"]>): string =>
  held
    ? "does nothing else until you answer."
    : waits
      ? "has done what it could without it."
      : "goes on with other work meanwhile.";

/**
 * A step an agent asks the reader to allow, while it goes on or once it has stopped for the answer (githost#918), or a
 * question that Claude Code itself stands still for (githost#841).
 */
function stepRow(l: ReadyLine, step: NonNullable<ReadyLine["step"]>) {
  const row = readyRow(l);
  // What Claude Code stands still for came without its words: it's a question all the same.
  const question =
    step.wants === ASKS_SOMETHING || (step.wants === "" && step.held);
  const what = question ? oneLine(step.what) : startOf(step.what).text;
  return {
    ...row,
    key: l.who ?? row.key,
    going: !step.waits,
    stands: step.waits ? ("until-you" as const) : ("asked" as const),
    ...(what === "" ? {} : question ? { quote: what } : { step: what }),
    ...(what === "" || question || step.why === ""
      ? {}
      : { why: startOf(step.why).text }),
    words:
      (question ? "Asks you a question" : asksTo(step)) +
      `, and ${meanwhile(step)}`,
    rest: restOf(step, question, l.who),
    on: null,
  };
}

const LAST = Number.MAX_SAFE_INTEGER;

/** What each agent was asked for, by login: from its goal, or else from the message in which it said that's done. */
const goalsOf = (
  from: WaitingFrom,
): ReadonlyMap<string, Pick<WaitingRow, "askedFor" | "byYou" | "askedAt">> =>
  new Map([
    ...(from.needs?.agents ?? []).flatMap(({ agent, message_id: id }) => {
      const text = id === null ? undefined : from.messages.get(id);
      const known = from.askedFor.get(agent.id);
      const askedFor =
        known?.sentence ?? (text === undefined ? null : goalInMessage(text));
      return agent.login === null || askedFor === null
        ? []
        : [
            [
              agent.login,
              { askedFor, byYou: known?.byYou, askedAt: known?.setAt },
            ] as const,
          ];
    }),
    ...from.led.flatMap((a) =>
      a.goal === null || a.goal.sentence === ""
        ? []
        : [
            [
              a.login,
              {
                askedFor: a.goal.sentence,
                byYou: a.goal.byYou,
                askedAt: a.goal.setAt,
              },
            ] as const,
          ],
    ),
  ]);

/** A row in one line: what it's about, by which it's found, then who waits and for what. */
export interface Brief {
  readonly title: string;
  readonly href: string;
  /** After who waits: "says it's done". "" where the title says it all. */
  readonly says: string;
}

export const saysDone = (r: WaitingRow): boolean =>
  r.stopped === undefined && (r.done === true || r.words.endsWith(FOR_DONE));

/** `words` as they go on from a name, with nothing that led on to a title. */
const goingOn = (words: string): string =>
  words
    .replace(/^It /, "")
    .replace(/(?: of| on|:|\.)$/, "")
    .replace(/^./, (c) => c.toLowerCase());

export function briefOf(r: WaitingRow): Brief {
  const agent = r.who?.includes("/") === true;
  const title = (agent ? r.askedFor : undefined) ?? r.on?.title;
  return {
    title: title ?? (r.who === null ? r.words : r.who),
    href: (agent ? r.act?.href : undefined) ?? r.on?.href ?? r.act?.href ?? "",
    says: saysDone(r)
      ? // "Says it's done" alone was nearly reported as done (githost#1130).
        "says it's done, and waits for you to check"
      : r.stopped !== undefined
        ? "stopped, and waits for you to check"
        : r.quote !== null
          ? `${r.together === undefined ? "asks" : `and ${plural(r.together.length, "other")} ask`}: “${askShown(statusWords(r.quote))}”`
          : (MERGE_BRIEF.get(r.words) ??
            (r.stands === "left"
              ? "proposes a change, and asked nobody to look"
              : r.who === null && title === undefined
                ? ""
                : goingOn(r.words).replace(/ look at$/, "$& this"))),
  };
}

/** Everything that waits for the reader, in the order Home says it. An agent has one row, however much it asked. */
export function waitingOf(from: WaitingFrom): readonly WaitingRow[] {
  const agents = new Map<string, WaitingRow>();
  for (const row of [
    ...from.led.map((a) => ledRow(from, a)),
    ...(from.needs?.agents ?? []).map((a) => needsRow(from, a)),
    ...(from.needs === null ? [] : toCheck(from.needs).agents).map((a) =>
      stoppedRow(from, a),
    ),
  ])
    if (row !== null && !agents.has(row.key)) agents.set(row.key, row);
  const things: WaitingRow[] = [];
  /** Nothing it asked has its row yet: a question comes before that it stopped, since it goes on from the answer. */
  const unasked = (login: string): boolean => {
    const row = agents.get(login);
    return row === undefined || row.stopped !== undefined;
  };
  for (const line of from.ready) {
    if (line.kind === "permission" && line.step !== null) {
      const row = stepRow(line, line.step);
      const said = agents.get(row.key);
      // The question open in its session is this one, and only this says which (githost#841).
      // One it stands still for no more is what its session fell asleep on (githost#1004): a question, or a step, whose
      // command tells the reader whether to hurry. One it only went on without isn't what the session asks.
      const late = !line.step.held && (row.quote !== null || line.step.waits);
      if (said?.session === true && (line.step.held || late))
        agents.set(row.key, {
          ...row,
          ...(late
            ? {
                words:
                  row.quote !== null
                    ? LATE_LINE
                    : `${asksTo(line.step)}, and stopped waiting before you answered. Your answer wakes it.`,
              }
            : {}),
          startedBy: said.startedBy,
          done: said.done,
          since: said.since,
          others: said.others,
        });
      // Something else it asked says it already, and this comes back once that's answered.
      else if (unasked(row.key)) agents.set(row.key, row);
      continue;
    }
    if (line.also !== undefined) {
      things.push(togetherRow(line, line.also));
      continue;
    }
    const row = readyRow(line, lookAt(line, from.reader));
    if (line.kind !== "mention" || row.who?.includes("/") !== true)
      things.push(row);
    else if (unasked(row.who)) agents.set(row.who, { ...row, key: row.who });
  }
  // However much it asked, its row shows one, and says how many more there are (githost#955).
  for (const a of from.needs?.agents ?? []) {
    const row = agents.get(a.agent.login ?? "");
    if (row !== undefined && a.need === "asks")
      agents.set(row.key, { ...row, others: a.other_questions_count });
  }
  // One job is one row, with what it waits for in it: said twice, nobody knows whether one press settles both.
  const folded = new Set<string>();
  for (const [login, row] of agents) {
    const asks = from.ready.flatMap((l) =>
      l.who === login ? (lookAt(l, from.reader) ?? []) : [],
    );
    // Asked something on the pull request it wants looked at, they do both there: "3 things are waiting for you" stood over
    // two changes (githost#1197).
    const there = asks.find(
      (a) => row.closes != null && samePull(a.href, row.closes),
    );
    const asking =
      there === undefined
        ? row
        : {
            ...row,
            then: `which it asks you to look at${there.then === "" ? "" : " and merge"}`,
          };
    if (there !== undefined) {
      agents.set(login, asking);
      folded.add(`${login} ${there.href}`);
    }
    const whole = withReview(
      asking,
      asks.filter((a) => a !== there),
    );
    if (whole === null) continue;
    agents.set(login, whole.row);
    folded.add(`${login} ${whole.asked.href}`);
  }
  const apart = things
    .filter((t) => !folded.has(`${t.who ?? ""} ${pullOf(t.on?.href ?? "")}`))
    .map((t) => {
      if (t.together === undefined) return t;
      const page = pullOf(t.on?.href ?? t.act?.href ?? "");
      let startedBy: string | null = null;
      for (const who of [t.who, ...t.together.map((q) => q.who)]) {
        const own = who === null ? undefined : agents.get(who);
        // An agent that waits for that alone needs no row of its own: with more to say, it keeps one.
        if (
          own === undefined ||
          own.closes !== page ||
          own.others > 0 ||
          own.also !== undefined ||
          own.done === true
        )
          continue;
        if (who === t.who) startedBy = own.startedBy;
        agents.delete(own.key);
      }
      return { ...t, startedBy };
    });
  // Approved and only theirs to merge. One that a row asks them to look at already has its row, and one that an agent gives
  // as showing it's done is said there: one job is one row (githost#1038).
  const merges = (from.toMerge ?? []).flatMap((p) => {
    const work = mergeOf(p, from.reader);
    const leads = (r: WaitingRow): boolean =>
      [r.on?.href, r.also?.href].some(
        (h) => h !== undefined && samePull(h, work.href),
      );
    const asking = agents.get(p.who);
    if (
      asking?.closes != null &&
      samePull(asking.closes, work.href) &&
      p.mend?.why === "conflicts"
    )
      agents.set(p.who, {
        ...asking,
        on: asking.on === null ? null : { ...asking.on, title: work.title },
        then: FITS_NO_MORE,
      });
    if ([...agents.values(), ...apart].some(leads)) return [];
    const done = [p.who, ...p.by]
      .flatMap((login) => agents.get(login) ?? [])
      .find((r) => r.also === undefined && showsIt(r, work.href));
    if (done === undefined) return mergeRow(p, work);
    const { look, ...row } = done;
    agents.set(done.key, {
      ...row,
      ...(look !== undefined && pullOf(look.href) !== work.href
        ? { look }
        : {}),
      also: work,
    });
    return [];
  });
  // Nothing waits on whether a computer is theirs, so whoever asked comes first, one that works on meanwhile too. What
  // nobody knows the age of comes after what has waited longest.
  const place = (r: WaitingRow): number =>
    r.computer !== undefined
      ? STANDS.length + 1
      : r.going
        ? STANDS.length
        : // Among those that stand alike, what the reader asked for themselves comes first: theirs was the fourth line under
          // questions from agents they had never written to (githost#1130). Then a question, which holds its agent up; one
          // that says it's done has nothing left to do meanwhile (githost#1124).
          STANDS.indexOf(r.stands) +
          (r.byYou === true ? 0 : 0.5) +
          (saysDone(r) || r.stopped !== undefined ? 0.25 : 0);
  const goals = goalsOf(from);
  const rows = [...agents.values(), ...apart, ...merges]
    .map((r) => ({
      ...r,
      // A pull request of an agent that has a row of its own goes by its title: by the goal, one job stood there twice (githost#1130).
      ...(r.who === null || (r.key !== r.who && agents.has(r.who))
        ? {}
        : goals.get(r.who)),
      // Asked in words and with no goal, that's what it was asked for.
      ...(r.asked === undefined
        ? {}
        : {
            askedFor: gist(r.asked, 80),
            byYou: true as const,
            // It has waited since they asked.
            askedAt: r.since ?? undefined,
          }),
    }))
    .sort((a, b) =>
      place(a) === place(b)
        ? waitedSince(a) - waitedSince(b)
        : place(a) - place(b),
    );
  // One they don't recognize can matter more than any question: it keeps a row, however many ask.
  const computer = rows.findIndex((r) => r.computer !== undefined);
  return computer < wholeRows(rows.length)
    ? rows
    : rows
        .toSpliced(computer, 1)
        .toSpliced(WAITING_SHOWN - 1, 0, ...rows.slice(computer, computer + 1));
}

/**
 * Those that still wait once the reader has closed a question on this page. Its row stays a moment, to say so, while the
 * agent's account hears of it: the first line can't go on saying that it waits (githost#1098). One that asked
 * something else too, or for a review, waits for that.
 */
export const stillWaiting = (
  rows: readonly WaitingRow[],
  url: URL,
  now: number,
): readonly WaitingRow[] =>
  rows.filter(
    (r) =>
      r.who === null ||
      r.closes === undefined ||
      r.also !== undefined ||
      r.others > 0 ||
      !justClosed(url, r.who, r.closes, r.since, now),
  );

/**
 * Without a start the reader has just called off: the page's note says so, and the agent's own row does (led.ts
 * calledOffNow), so nothing here offers it to be called off again while the agent's account hears of it (githost#1156).
 */
export const withoutCalledOff = (
  rows: readonly WaitingRow[],
  url: URL,
  now: number,
): readonly WaitingRow[] =>
  rows.filter(
    (r) =>
      r.who === null ||
      r.callsOff !== true ||
      r.also !== undefined ||
      r.others > 0 ||
      calledOffAt(url, r.who, now) === null,
  );
