// Reaching an agent from a comment. There's no choice to make: a comment by someone who can write here
// asks each agent it mentions to look now, so one that's running hears it after the step it's on, and
// one that's asleep wakes for it. Judged at submit, from what the request already knows, with no call
// of its own:
//
// - Only a writer's comment asks those it mentions (docs/contributing/access.md, "A mention wakes only from a
//   writer"). Anyone else's is delivered and waits for the agent's next turn: anyone may write to an
//   agent, and mustn't start its work, or spend its budget, by that.
// - Only accounts the comment mentions count, the first MAX_REACH of them. A mention past them is
//   ready for its agent all the same (github-shapes' tiers); only the mark leaves it out.
// - An agent that said it can't go on until this writer answers (a comment's `asks`) counts as if it
//   were mentioned: a person answers under the question, without naming who asked (githost#746). It chose
//   whom to ask, so they needn't be able to write here. One who can't wakes it once a question.
// - An agent assigned there that it isn't for (issues-ops.ts hearUnnamed) waits, though it's told as assigned.
// - A mod's comment waits for everyone but the agents its hook may still wake (waitingReach).
//
// What's kept is the judged choices, by account id: on the comment's row (issue_comments.reach), and on
// the comment's event payload (`reach`) for notify. A comment's reads show only what was asked now: `reach: [{accountId, act}]`.
import type * as Repo from "../repo/repo.ts";
import type * as Issues from "./issues.ts";

/** Mentioned accounts a comment may choose for (the comment form's rows are 5). */
const MAX_REACH = 5;
/** An account id as stored: a positive integer's digits. */
const ID = /^[1-9][0-9]{0,15}$/;

/**
 * Who a comment asks to look now: every agent it answers, since each asked for it, then, where its writer
 * can write here (`writes`), the first MAX_REACH accounts it mentions, in mention order.
 */
function judgeReach(
  mentions: readonly Repo.AccountId[],
  writes: boolean,
  answers: readonly Repo.AccountId[] = [],
): Issues.ReachChoices {
  const out = new Map<Repo.AccountId, Issues.ReachChoice>();
  for (const id of answers) out.set(id, "now");
  if (!writes) return out;
  for (const id of [...new Set(mentions)].slice(0, MAX_REACH))
    out.set(id, "now");
  return out;
}

/** `c`, with each of `waits` it has no choice for left to hear the comment at its next turn (githost#1106). */
const withWaiting = (
  c: Issues.ReachChoices,
  waits: readonly Repo.AccountId[],
): Issues.ReachChoices =>
  new Map([
    ...c,
    ...waits
      .filter((id) => !c.has(id))
      .map((id): [Repo.AccountId, Issues.ReachChoice] => [id, "send"]),
  ]);

/** Choices as stored (JSON text), or null when there are none. */
function storedReach(c: Issues.ReachChoices): string | null {
  return c.size === 0
    ? null
    : JSON.stringify(
        Object.fromEntries([...c].map(([id, v]) => [String(id), v])),
      );
}

/** Choices as an event's payload carries them, or undefined when there are none. */
function payloadReach(
  c: Issues.ReachChoices,
): { readonly [id: string]: Issues.ReachChoice } | undefined {
  return c.size === 0
    ? undefined
    : Object.fromEntries([...c].map(([id, v]) => [String(id), v]));
}

/** Stored choices read back; anything unreadable is none. */
function choicesOf(stored: string | null | undefined): Issues.ReachChoices {
  if (stored === null || stored === undefined || stored === "")
    return new Map();
  try {
    const v: unknown = JSON.parse(stored);
    const out = new Map<Repo.AccountId, Issues.ReachChoice>();
    if (typeof v !== "object" || v === null || Array.isArray(v)) return out;
    const entries: readonly [string, unknown][] = Object.entries(v);
    for (const [id, c] of entries)
      if (ID.test(id) && (c === "now" || c === "send")) out.set(Number(id), c);
    return out;
  } catch {
    return new Map();
  }
}

/** Under this, how everyone a comment doesn't name a choice for hears it. */
const EVERYONE = "*";

/**
 * A mod's comment's choices, as an event's payload carries them and, as JSON, as they're stored: `c`,
 * and everyone else hears it at their next pause.
 */
const waitingReach = (
  c: Issues.ReachChoices,
): { readonly [who: string]: Issues.ReachChoice } => ({
  [EVERYONE]: "send",
  ...payloadReach(c),
});

/**
 * Whether everyone the stored choices don't name waits (waitingReach). Read, not matched as text: JSON
 * writes an id below 2^32 before EVERYONE, whatever order they were set in.
 */
function waitsFor(stored: string | null | undefined): boolean {
  if (stored === null || stored === undefined || stored === "") return false;
  try {
    const v: unknown = JSON.parse(stored);
    return (
      typeof v === "object" && v !== null && Reflect.get(v, EVERYONE) === "send"
    );
  } catch {
    return false;
  }
}

/** What a comment's reads return: the agents asked to look now, in the order chosen. */
function marksOf(stored: string | null | undefined): Issues.ReachMark[] {
  return [...choicesOf(stored)]
    .filter(([, v]) => v === "now")
    .map(([accountId]) => ({ accountId, act: "now" }));
}

/** The agents assigned there that the comment left waiting (withWaiting). */
const waitingOf = (stored: string | null | undefined): Repo.AccountId[] =>
  [...choicesOf(stored)].filter(([, v]) => v === "send").map(([id]) => id);

export {
  withWaiting,
  waitingOf,
  MAX_REACH,
  EVERYONE,
  waitingReach,
  waitsFor,
  judgeReach,
  storedReach,
  payloadReach,
  choicesOf,
  marksOf,
};
