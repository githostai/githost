// What the merge box says once somebody has pushed after changes were asked for (githost#1038). The review still stands,
// and a rule may still hold the merge for it, but it isn't about what's there now, and the next move is the reviewer's.

import type { AgentWaits } from "@githost/lib/causes";

/** A standing review that asks for changes. `by` is its giver as a sentence names them, "you" for the reader. */
interface Asked {
  readonly by: string;
  readonly commit: string | null;
}

export interface PushedSinceAsked {
  readonly headline: string;
  /** Whose review a rule waits for. */
  readonly waits: string;
}

/** Undefined where nobody asked for changes, or somebody asked for them at the newest commit: those still stand as said. */
export function pushedSinceAsked(
  asked: readonly Asked[],
  head: string,
): PushedSinceAsked | undefined {
  if (
    asked.length === 0 ||
    asked.some((a) => a.commit === null || a.commit === head)
  )
    return undefined;
  // The reader first, as a sentence would.
  const [one, two] = asked
    .map((a) => a.by)
    .toSorted((a, b) => Number(b === "you") - Number(a === "you"));
  if (one === undefined || asked.length > 2)
    return {
      headline: "New commits since changes were asked for",
      waits: `Merging waits for the ${String(asked.length)} who asked to review it again.`,
    };
  const names = two === undefined ? one : `${one} and ${two}`;
  return {
    headline: `New commits since ${names} asked for changes`,
    waits: `Merging waits for ${names} to review it again.`,
  };
}

/**
 * The headline where the only one who asked for changes is the reader, nothing holds the merge, and there are new commits:
 * it's their turn, and they may merge (githost#1079). Undefined where anybody else asked too, or nothing has come yet.
 * `pusher`: who made every push since, as a sentence names them; undefined where that isn't one other person or agent.
 * That they pushed is all githost knows: whether it's what was asked for is the reader's to see.
 * `unread`: the pusher was told of the request and hasn't read it, so what's new can't be the answer to it, and it isn't
 * their turn yet (`notReadYet` says what happens to the request).
 */
export function yoursAgain(
  asked: readonly Asked[],
  head: string,
  pusher: string | undefined,
  unread: boolean,
): string | undefined {
  const since = pushedSinceAsked(asked, head);
  if (since === undefined || asked.some((a) => a.by !== "you"))
    return undefined;
  if (pusher === undefined) return since.headline;
  return unread
    ? `${pusher} has pushed, but hasn't read what you asked for yet`
    : `${pusher} has pushed since you asked for changes`;
}

/**
 * What becomes of a request that `name` hasn't read, for whoever made it: they've said what to change, so nothing more is
 * asked of them. `why`: what keeps it from reading at all, undefined for an agent that will.
 */
export function notReadYet(
  name: string,
  why: AgentWaits["why"] | undefined,
): string {
  switch (why) {
    case undefined:
      return `${name} still gets your request, so you needn't ask again.`;
    case "stopped":
      return `${name} is stopped, and reads your request once it's started again.`;
    case "retired":
    case "revoked":
      return `${name} is ${why}, so it won't read your request.`;
  }
}
