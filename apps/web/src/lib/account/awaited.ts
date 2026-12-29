// How an agent that another waits for stands, in half a sentence beside that wait (githost#1148): somebody who reads
// "Waiting for a review from hooks-lead" wants to know whether anything is held up, and shouldn't have to open
// hooks-lead's page for it. One step and no further: whom that one waits for is on its own page. Pure.
import { isAgentId } from "@githost/directory/read";
import { askInMessage, askShown } from "@githost/lib/question";
import { ranOut, type Stands, type StandingWaits } from "@githost/lib/standing";
import type { RestRead } from "./rest-words.ts";

/** How one stands, as its home says it to a reader of its statuses. */
export type AwaitedStands = Pick<Stands, "is" | "since" | "cause"> & {
  /** It waits for the reader. */
  readonly forYou: boolean;
  /** What it waits for between turns, as far as this says it; absent from a home that doesn't tell it. */
  readonly waits?: Pick<StandingWaits, "started"> | null | undefined;
};

/** What follows its name: words, then for how long where that's said, then the rest. */
export interface AwaitedWords {
  readonly says: string;
  /** Since when it's been so, in ms. */
  readonly at: number | null;
  readonly then: string;
  /** Nothing moves until somebody does something: the reader should see it. */
  readonly held: boolean;
}

/** An event of its stream, as far as a wait goes: `question` is set on a message it sent that asks. */
interface Sent {
  readonly kind: string;
  readonly at?: number;
  readonly fromId?: number;
  readonly toId?: number;
  readonly direction?: string;
  /** Received from its person, or an agent above it. */
  readonly steering?: boolean;
  readonly question?: string | null;
  readonly text?: string;
}

/**
 * What it last asked each account but the reader in a message, as a line quotes it: whoever learns that it waits an hour
 * for another agent's answer wonders what it asked, and may know the answer. From its stream, newest first, which holds
 * only the messages this reader may read. What it asked the reader has its own place on the page.
 */
export function questionsTo(
  stream: readonly Sent[],
  reader: number | null,
): ReadonlyMap<number, string> {
  const asked = new Map<number, string>();
  for (const { kind, toId, question, text } of stream)
    if (
      kind === "message" &&
      toId !== undefined &&
      toId !== reader &&
      question != null &&
      text !== undefined &&
      !asked.has(toId)
    )
      asked.set(toId, askShown(askInMessage(text)));
  return asked;
}

/**
 * Who last wrote to it after `since`, of its person and the agents above it, but for `awaited` itself; undefined for
 * nobody. They may have settled what it asked another, and the wait goes on all the same: only an answer from whoever was
 * asked ends it, or the agent's own word that it needs none.
 */
export function wroteSince(
  stream: readonly Sent[],
  awaited: number,
  since: number,
): number | undefined {
  return stream.find(
    (e) =>
      e.kind === "message" &&
      e.direction === "received" &&
      e.steering === true &&
      e.fromId !== awaited &&
      (e.at ?? 0) > since,
  )?.fromId;
}

/** The most agents a page asks after: a rest names one, as a rule. */
const MOST = 5;

/** The agents it still waits for, by id: none who has answered or reviewed since. */
export const awaitedIds = (rest: RestRead | null): readonly number[] =>
  rest === null || rest.as !== "waiting"
    ? []
    : [
        ...new Set(
          (rest.what ?? []).flatMap((w) =>
            w.account !== null &&
            isAgentId(w.account) &&
            w.answeredAt === undefined &&
            w.reviewed === undefined
              ? [w.account]
              : [],
          ),
        ),
      ].slice(0, MOST);

const plain = (says: string): AwaitedWords => ({
  says,
  at: null,
  then: "",
  held: false,
});

const stuck = (says: string, then = ""): AwaitedWords => ({
  says,
  at: null,
  then,
  held: true,
});

const lasting = (says: string, since: number | null): AwaitedWords => ({
  says,
  at: since,
  then: "",
  held: false,
});

const START = ", so this won't move until somebody starts it";

/**
 * Null where there's nothing to say that the reader could use. `unsure`: it isn't known to be held up on the other. Somebody
 * has written to it since and may have settled it, or it only wrote to the other and asked nothing. How the other stands is
 * still said, and what it would take isn't.
 */
export function awaitedWords(
  s: AwaitedStands,
  unsure = false,
): AwaitedWords | null {
  const words = standsWords(s);
  return !unsure || words === null || words.then === ""
    ? words
    : plain(words.says);
}

function standsWords(s: AwaitedStands): AwaitedWords | null {
  // The one who can move it is the reader: that's worth more than why.
  if (s.forYou && s.is !== "working") return stuck("is waiting for you");
  switch (s.is) {
    case "working":
      return plain("is at work");
    case "starting":
      return plain("is starting");
    case "waiting":
      // Its turn is over and its work isn't: "waiting too" said that nothing moved (githost#1178).
      if (s.waits?.started?.kind === "command")
        return plain(
          s.waits.started.count === 1
            ? "is running a command"
            : "is running commands",
        );
      return lasting("has been waiting too", s.since);
    case "asking":
    case "says-done":
      return lasting("has been waiting too", s.since);
    case "resting":
    case "goal-not-done":
      return lasting("has been resting", s.since);
    case "goes-on":
      return plain("is held up, and goes on by itself");
    case "stuck":
      return s.cause === "budget"
        ? stuck("is out of budget", ", so this won't move until it has more")
        : ranOut(s.cause)
          ? stuck(
              s.cause === "limit"
                ? "is out of Claude usage"
                : "is out of machine time",
              ", so this won't move until it has more",
            )
          : stuck(
              "can't go on",
              ", so this won't move until somebody puts that right",
            );
    case "unheard":
      return stuck(
        "isn't getting messages",
        ", so it may not know that it's waited for",
      );
    case "ended":
    case "didnt-start":
    case "not-started":
      return stuck("isn't running", START);
    case "stopped":
      return stuck("is stopped", START);
    case "revoked":
      return stuck("is revoked", ", so somebody else has to do this");
    case "retired":
      return stuck("is retired", ", so somebody else has to do this");
    case "unavailable":
      return null;
  }
}
