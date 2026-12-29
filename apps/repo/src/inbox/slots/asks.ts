// What's ready for an Inbox's owner on one slot, read off its facets and its reason (GET /ready). It's
// the reasons table's own rule (github-shapes' `wakes`): what wakes an agent is what's ready for a
// person, so a page and an agent's wake read the same column and can't disagree. Pure: slots-ops.ts
// calls it wherever it writes the facets, so an ask opens and settles in the row write that already
// happens.
//
// Two kinds of standing:
// - **Asked until answered:** a review request stands until the person reviews or it's withdrawn, and
//   is ready while it's their move: not while the pull request waits on its author (`turn`), a
//   run's approval until the run is approved, a key until it's given
//   or declined, a computer's question about its transcripts until it's answered, an agent's step until it's
//   allowed or not, an invitation until it's
//   answered, taken back or runs out. A person's own pull request is theirs while the changes a review asked
//   for wait on them, and while it's approved and not merged (`yours`, PullsOps.authorsMove). Closing the issue or pull request ends them all; reopening it brings back what
//   nobody undid. Reading doesn't end them.
//   A mention stands until its reader comments there after it, where somebody waits on that (`answer`,
//   notify-state.ts awaited): a person's, and an agent's that said it can't go on without them (githost#793).
//   An agent's is answered too when they call done the goal it asked about (slots-ops.ts judgedElsewhere).
// - **Ready until read:** an agent's other mentions, a team's, an assignment (it can stay open for months, and
//   has its own page), and anything else whose reason wakes (a build failed, a goal handed over): it stands
//   while something is unread.
//
// Done puts all of it away: only something asked since (a facet newer than `done`) is ready again.
// A review put away, not given, stays away when its author answers: that's news in the conversation, not a new
// ask. One they gave, short of an approval, is asked again by that answer (slots-ops.ts answered).
// Messages are a conversation of their own, never a line here.
import { isAgentId } from "@githost/directory/read";
import { wakes } from "@githost/github-shapes/notifications";
import { APPROVAL } from "../inbox-json.ts";
import { ASK_KIND_NAMES, isAskKind } from "../inbox.ts";
import type * as Inbox from "../inbox.ts";
import type { Held } from "./slots-sql.ts";

/** The facets of an agent's step beside its `ask`: what kind it is, the step itself, what the agent says it's for, and whether the agent waits for it. */
const STEP = {
  wants: "wants",
  what: "step",
  why: "why",
  waits: "waits",
} as const;

/** What an agent asks to be allowed, as the slot holds it. */
const stepOf = (now: Held): Inbox.ReadyStep => {
  const waits = now[STEP.waits]?.[0];
  return {
    wants: now[STEP.wants]?.[0] ?? "",
    what: now[STEP.what]?.[0] ?? "",
    why: now[STEP.why]?.[0] ?? "",
    waits: waits === "1" || waits === "held",
    held: waits === "held",
  };
};

/**
 * The kinds a slot holds. A failure is the account's own notice, a thread with no slot (threads-ops.ts deliverIn), which
 * /ready reads from the threads.
 */
const ASK_KINDS: readonly Inbox.AskKind[] = ASK_KIND_NAMES.filter(
  (k) => k !== "failed",
);

/** What a slot holds that its ask is read from. */
interface AskOf {
  readonly reason: string;
  readonly subjectType: string;
  readonly seen: Held;
  readonly now: Held;
  /** The newest version put away (Done); 0 for none. */
  readonly done: number;
}

const INVITATIONS: ReadonlySet<string> = new Set([
  "RepositoryInvitation",
  "OrganizationInvitation",
]);

/**
 * Whether a review asked for waits on the pull request's author (NotifyRecord.recordTurn): a draft, a
 * failing required check, a conflict, or an answer owed. Said before the newest request, it's of an
 * earlier one: whoever asks says again whose move it is.
 */
const onAuthor = (now: Held): boolean =>
  now.turn?.[0] === "0" && now.turn[1] >= (now.review?.[1] ?? 0);

/** The facet that says somebody waits on the owner's answer: where they asked, or "" once it's answered. */
const ANSWER = "answer";

/** That facet's tag where the owner closed the question without answering: they wrote nothing there (githost#886). */
const CLOSED = "closed";

/** And where whoever asked took it back, or deleted it. */
const TOOK_BACK = "r";

/**
 * The facet that says when the owner last answered everybody waiting on them there, or put it all away: milliseconds, tagged
 * CLOSED where they wrote nothing. ANSWER may hold a newer question by then, so without this, one they'd answered would
 * wait again as soon as another agent asked there (githost#1160).
 */
const ENDED = "ended";

/**
 * The same where one asker's question ended and nobody else's: closed, its goal called done, or its words deleted. It says
 * whose, the newest alone. Told as everybody's, it hid a question that nobody had answered (githost#1160).
 */
const ENDED_ONE = "ended-one";

/**
 * Whether a facet can be news to the owner: when they ended a question is their own doing. Held as seen it would say nothing
 * by itself, but a session's end puts back what was seen before it (slots-ops.ts unhear).
 */
const canBeNews = (k: string): boolean => k !== ENDED && k !== ENDED_ONE;

/** Where the newest question the owner hasn't answered was asked; undefined for none. */
const awaited = (now: Held): string | undefined => {
  const where = now[ANSWER]?.[0];
  return where === "" ? undefined : where;
};

/** When a question there was over, and whether the owner wrote there or put it away. */
interface Over {
  readonly at: number;
  readonly answered: boolean;
}

const readOver = (held: Held[string]): Over => ({
  at: Number(held[0]),
  answered: held[2] !== CLOSED,
});

/**
 * When the owner last answered everybody there, or put it all away: whoever asked before then waits no more. Null where they
 * never did, or it isn't known when. Done writes no facet, and neither did an answer from before slots kept one: then it's
 * since when nothing there is ready, unless what ended was one asker's.
 */
function overOf(row: {
  readonly now: Held;
  readonly ask: string | null;
  readonly askAt: number | null;
}): Over | null {
  const { now, ask, askAt } = row;
  const ended = now[ENDED];
  const question = now[ANSWER];
  if (question !== undefined && ask === null && askAt !== null) {
    if (question[0] !== "") return { at: askAt, answered: false };
    if (
      ended === undefined &&
      now[ENDED_ONE] === undefined &&
      question[2] !== TOOK_BACK
    )
      return { at: askAt, answered: question[2] !== CLOSED };
  }
  return ended === undefined ? null : readOver(ended);
}

/** Whose question alone ended there, and when; undefined for nobody's. */
function overForOf(now: Held): (Over & { readonly by: number }) | undefined {
  const held = now[ENDED_ONE];
  const by = held?.[3];
  return held === undefined || by === undefined
    ? undefined
    : { by, ...readOver(held) };
}

/**
 * Keeps in the slot when a question there was over, `by`'s alone or, with none, everybody's, and says whether that's news to
 * it: an older end, handled late, changes nothing. `at` is when it ended, never when that's handled, since somebody may
 * have asked in between. It's the owner's own doing, so it's never news to them.
 */
function keepOver(seen: Held, now: Held, over: Over, by?: number): boolean {
  const facet = by === undefined ? ENDED : ENDED_ONE;
  if (Number(now[facet]?.[0] ?? 0) >= over.at) return false;
  const v = now[ANSWER]?.[1] ?? 0;
  const tag = over.answered ? ANSWER : CLOSED;
  const held: Held[string] =
    by === undefined
      ? [String(over.at), v, tag]
      : [String(over.at), v, tag, by];
  seen[facet] = held;
  now[facet] = held;
  return true;
}

/**
 * `answer:<account id>`: a question of theirs that a person hasn't answered, and that isn't, or wasn't always, the newest
 * there (githost#1162). ANSWER has room for one, so each asker's own stays here once somebody else asks: when it was asked
 * and where, `<milliseconds>:<where>`, under the version it was asked at. Held as seen, since it was news when it was asked.
 * Once those after it are over it moves back into ANSWER (`inOrder`) and stays here too, to say when it was asked.
 * An agent's Inbox has none: who waits on an agent is the Tenant's to say.
 */
const BEHIND = "answer:";

const behindKey = (by: number): string => BEHIND + String(by);

/** Questions a slot keeps behind the newest at most. Past it the agents' oldest go first, whose sessions say that they wait. */
const KEPT_BEHIND = 20;

/** One asker's question, as BEHIND keeps it. */
interface Question {
  readonly by: number;
  readonly at: number;
  /** The facet with its words, as ANSWER's value. */
  readonly where: string;
  readonly version: number;
  readonly tag: string;
}

/** Every question BEHIND keeps, over or not, the newest first. */
const allKept = (now: Held): Question[] =>
  Object.entries(now)
    .flatMap(([k, [value, version, tag, by]]) => {
      const colon = value.indexOf(":");
      return k.startsWith(BEHIND) && by !== undefined && colon > 0
        ? [
            {
              by,
              at: Number(value.slice(0, colon)),
              where: value.slice(colon + 1),
              version,
              tag,
            },
          ]
        : [];
    })
    .toSorted((a, b) => (b.at === a.at ? b.version - a.version : b.at - a.at));

/** Whether it's the one ANSWER holds. */
const isNewest = (now: Held, q: Question): boolean =>
  now[ANSWER]?.[3] === q.by && now[ANSWER][0] === q.where;

/** Whether what ended there since, or what was put away (`done`), ended this one too. */
function isOverNow(now: Held, q: Question, done: number): boolean {
  const one = overForOf(now);
  return (
    q.version <= done ||
    q.at <= Number(now[ENDED]?.[0] ?? 0) ||
    (one?.by === q.by && q.at <= one.at)
  );
}

/** The questions that wait on the owner beside the newest one, the newest first. */
const alsoAwaited = (now: Held, done = 0): readonly Question[] =>
  allKept(now).filter((q) => !isNewest(now, q) && !isOverNow(now, q, done));

/** When the question ANSWER holds was asked, where BEHIND says. */
const newestAskedAt = (now: Held): number | undefined =>
  allKept(now).find((q) => isNewest(now, q))?.at;

function keepBehind(seen: Held, now: Held, q: Question): void {
  const held: Held[string] = [
    String(q.at) + ":" + q.where,
    q.version,
    q.tag,
    q.by,
  ];
  now[behindKey(q.by)] = held;
  seen[behindKey(q.by)] = held;
}

/** The question `by` has behind the newest goes, whether there was one. */
function dropBehind(seen: Held, now: Held, by: number): boolean {
  const facet = behindKey(by);
  const had = now[facet] !== undefined;
  delete now[facet];
  delete seen[facet];
  return had;
}

/**
 * After anything that may have ended a question: those that are over go, and where the newest is, the next one still
 * waiting takes its place, so ANSWER is empty only when nobody waits. It's no news, and takes `version`, that of
 * what ended the newest, since a facet's version never goes back. Returns when the one that moved was asked.
 */
function inOrder(
  seen: Held,
  now: Held,
  done: number,
  version: number,
): number | undefined {
  const newest = now[ANSWER];
  for (const q of allKept(now)) {
    // Its asker has asked anew since, through a release that kept nothing here.
    if (awaited(now) !== undefined && newest?.[3] === q.by && !isNewest(now, q))
      dropBehind(seen, now, q.by);
    if (!isOverNow(now, q, done)) continue;
    // The owner's answer, handled after it had moved up.
    if (newest !== undefined && isNewest(now, q)) {
      now[ANSWER] = ["", newest[1], newest[2]];
      seen[ANSWER] = now[ANSWER];
    }
    dropBehind(seen, now, q.by);
  }
  const waiting = alsoAwaited(now);
  for (const q of waiting
    .toSorted((a, b) => Number(isAgentId(a.by)) - Number(isAgentId(b.by)))
    .slice(KEPT_BEHIND))
    dropBehind(seen, now, q.by);
  const [next] = alsoAwaited(now);
  if (awaited(now) !== undefined || next === undefined) return undefined;
  const held: Held[string] = [
    next.where,
    Math.max(version, newest?.[1] ?? 0),
    next.tag,
    next.by,
  ];
  now[ANSWER] = held;
  seen[ANSWER] = held;
  return next.at;
}

/** What's ready on the slot now, null when nothing is. */
function askOf(s: AskOf): Inbox.AskKind | null {
  const { seen, now, done } = s;
  const value = (k: string): string | undefined => now[k]?.[0];
  const since = (k: string): boolean => (now[k]?.[1] ?? 0) > done;
  // A computer's question stands until it's answered (its `ask` facet goes to 0), whether or not it's read.
  if (s.subjectType === "TranscriptAsk")
    return value("ask") === "1" && since("ask") ? "transcripts" : null;
  if (s.subjectType === "PermissionAsk")
    return value("ask") === "1" && since("ask") ? "permission" : null;
  const unread = (k: string): boolean =>
    canBeNews(k) &&
    value(k) !== undefined &&
    seen[k]?.[0] !== value(k) &&
    since(k);
  const state = value("state");
  const open = state !== "closed" && state !== "merged";
  if (open) {
    if (value("review") === "1" && since("review") && !onAuthor(now))
      return "review";
    const yours = value("yours");
    if ((yours === "changes" || yours === "approved") && since("yours"))
      return yours;
    if (
      Object.entries(now).some(
        ([k, h]) => k.startsWith(APPROVAL) && h[0] !== "" && h[1] > done,
      )
    )
      return "approval";
    if (s.subjectType === "KeyAsk") {
      // An ask sent before it had a facet of its own stands until it's read.
      const ask = value("ask");
      return ask === undefined
        ? unread("event")
          ? "key"
          : null
        : ask === "1" && since("ask")
          ? "key"
          : null;
    }
    // Somebody can't go on without them: said before an assignment, which is news once it's read (githost#793).
    if (awaited(now) !== undefined && since(ANSWER)) return "mention";
    if (value("assigned") === "1" && unread("assigned")) return "assigned";
    if (unread("mention")) return "mention";
  }
  // One sent before it had a facet of its own stands until it's read.
  if (INVITATIONS.has(s.subjectType) && value("ask") !== undefined)
    return value("ask") === "1" && since("ask") ? "invitation" : null;
  if (s.reason === "message" || !wakes(s.reason)) return null;
  if (!Object.keys(now).some(unread)) return null;
  if (!open) return null;
  if (s.reason === "ci_activity") return "build";
  if (INVITATIONS.has(s.subjectType)) return "invitation";
  // Asks the facets answer above (a review, a run, a key, an assignment, a mention) aren't asked again
  // by their reason once their facet says they're answered.
  switch (s.reason) {
    case "review_requested":
    case "approval_requested":
    case "key_ask":
    case "transcript_ask":
    case "permission_ask":
    case "assign":
    case "mention":
    case "team_mention":
      return null;
    default:
      return "ask";
  }
}

/** The facet each kind is read from, where one facet says it (askOf). */
const FACETS: Partial<Readonly<Record<Inbox.AskKind, string>>> = {
  review: "review",
  changes: "yours",
  approved: "yours",
  key: "ask",
  transcripts: "ask",
  permission: "ask",
  invitation: "ask",
  assigned: "assigned",
  mention: ANSWER,
};

const ASKING: ReadonlySet<string> = new Set(Object.values(FACETS));

/** A review's facet's tag where its author's answer asks for it again, and nobody's request does. */
const BY_ANSWER = "answer";

/** Whether an ask is read from facet `k`, so the slot keeps whose act set it. */
const asks = (k: string): boolean => ASKING.has(k) || k.startsWith(APPROVAL);

/**
 * Whose act asked `kind` of the owner, as the slot holds it: never whoever only moved it since, such as a
 * push that made a review theirs to give again. Null where it isn't known: asked before slots kept it, or
 * a review its author's answer asks for again. Of several runs waiting, the newest's.
 */
function askedBy(kind: Inbox.AskKind, now: Held): number | null {
  const facet = FACETS[kind];
  if (facet !== undefined) return now[facet]?.[3] ?? null;
  if (kind !== "approval") return null;
  const [newest] = Object.entries(now)
    .flatMap(([k, h]) => (k.startsWith(APPROVAL) && h[0] !== "" ? [h] : []))
    .toSorted((a, b) => b[1] - a[1]);
  return newest?.[3] ?? null;
}

/**
 * The version at which `kind` was last asked of the owner, 0 where the slot doesn't say. Asked again, it's
 * newer, and the ask moves up (GET /ready is newest asked first). Mentioned by name there, they're asked
 * again, whatever the ask is; what else is said there leaves it.
 */
function askedIn(kind: Inbox.AskKind, now: Held): number {
  const facet = FACETS[kind];
  const asking = Object.entries(now).filter(([k, h]) =>
    k === "mention" || k === ANSWER
      ? h[0] !== ""
      : facet !== undefined
        ? k === facet
        : kind === "approval"
          ? k.startsWith(APPROVAL) && h[0] !== ""
          : kind === "build"
            ? h[2] === "ci_activity"
            : wakes(h[2]),
  );
  return Math.max(0, ...asking.map(([, h]) => h[1]));
}

/** The newest version among the facets: what Done puts away. */
const newestOf = (now: Held): number =>
  Math.max(0, ...Object.values(now).map((h) => h[1]));

export type { AskOf, Question };
export {
  ANSWER,
  BY_ANSWER,
  ASK_KINDS,
  CLOSED,
  TOOK_BACK,
  alsoAwaited,
  askOf,
  askedIn,
  askedBy,
  asks,
  awaited,
  behindKey,
  canBeNews,
  dropBehind,
  inOrder,
  isAskKind,
  keepBehind,
  keepOver,
  newestAskedAt,
  newestOf,
  overForOf,
  overOf,
  stepOf,
};
