// The waiting aspect's contract: whether an agent is waiting on something githost holds, for the goal
// check its plugin makes at each turn's end (docs/contributing/agents.md#the-goal).

/** What an agent waits on. */
type WaitingOn =
  | "review"
  | "check"
  | "merge"
  | "mention"
  | "message"
  | "key"
  /** Another agent, at work on a goal this one set. */
  | "agent";

/** Who or what an agent waits on, by id, for whoever reads it to name as they may. */
interface WaitingTarget {
  /** Whose answer or review it is, or the agent at work; null where no one person or agent moves it. */
  readonly account: number | null;
  /** Where; null for a message or an agent at work. */
  readonly repoId: number | null;
  /** What there: `issue/12`, `pull/7`, `run/41` or `commit/<sha>`; for a question asked in a message, `message/<id>`; for a key, its ask, `key/r12.3` or `key/a5.3`. */
  readonly thing: string | null;
  /** When the agent asked it, for what it asked. */
  readonly at?: number | undefined;
}

interface WaitingFact {
  readonly on: WaitingOn;
  /** Only people can move it. */
  readonly person: boolean;
  /** When the last of it stops counting, in ms; null: no time does, as for a review. */
  readonly until: number | null;
  /** The one of them that counts longest; one the agent asked in, before any it didn't say of. */
  readonly what: WaitingTarget;
  /**
   * The agent said it can't go on without the answer (a message sent with `asks`). Absent, its last word
   * may as well have been a report: githost can't tell the two apart.
   */
  readonly asks?: true | undefined;
  /**
   * Everybody its words that asked nothing went to, `what`'s account among them, at most MAX_NAMED; absent where that's
   * the one: a "done, thanks" may name its person and its lead in one comment (githost#1161).
   */
  readonly accounts?: readonly number[] | undefined;
}

/** A word whose time ran out in the last hour, still unanswered. */
interface WaitingLapsed {
  readonly on: "mention" | "message";
  readonly account: number;
  readonly at: number;
}

/** A question of the agent's that a person hasn't answered on githost. */
interface WaitingQuestion {
  readonly account: number;
  /** The repository and `issue/12` it asked in; both null for a message. */
  readonly repoId: number | null;
  readonly thing: string | null;
  readonly at: number;
}

/**
 * `POST /waiting/closed`: a person closes what agents asked them, without answering (githost#886). `on` an issue at
 * this Tenant, or null for messages, at the home of the agent `asker`.
 */
interface WaitingClosed {
  /** The agent whose questions go; null: every agent's that asked them there, which only an issue takes. */
  readonly asker: number | null;
  readonly on: { readonly repoId: number; readonly number: number } | null;
  /** With `on` null, the message it was asked in: the one question they were shown, and no other (githost#955). */
  readonly message?: string | undefined;
}

/**
 * What an agent may know of whom its ask reached: the first who answers for it. That somebody else was told says a key
 * of the name is there and who saved it (Keys.Told), so that's as if nobody was.
 */
const keyWaitsFor = (
  told: readonly { readonly id: number; readonly chain: boolean }[],
): number | null => told.find((t) => t.chain)?.id ?? null;

/** A key an agent asked for, as its home hears of it (`PUT /waiting/key`, for the agent its seal is for); `on` null: the ask is over. */
interface WaitingKey {
  readonly agentId: number;
  /** The ask's whole id: `r12.3`, `a5.3`. */
  readonly ask: string;
  readonly on: {
    /** The first person told who answers for the agent; null: none did. */
    readonly account: number | null;
    /** The repository asked; null for a key of whoever the agent belongs to. */
    readonly repoId: number | null;
    readonly at: number;
  } | null;
}

/** `GET /waiting`: one fact of each kind at most, but every question it asked (≤ MAX_QUESTIONS a kind); none when nothing is pending. */
interface Waiting {
  readonly waiting: readonly WaitingFact[];
  /**
   * Its newest open questions to people, at most MAX_QUESTIONS, each where it can write now: they may be answered in
   * its own session, which githost doesn't hear, and then only the agent can say so (githost#886).
   */
  readonly questions: readonly WaitingQuestion[];
  /** The newest such word, for the agent to be told nobody answered it; null when there is none. */
  readonly lapsed: WaitingLapsed | null;
  /**
   * The other owners the agent last acted in, newest first, at most MAX_ELSEWHERE: what it waits on in
   * their repositories is theirs to say, by the same read. Only its home names any.
   */
  readonly elsewhere: readonly number[];
}

/**
 * `GET /waiting/answers`: the names of the agents that say the goal the agent acting set them is done and wait for its
 * answer, the longest first, at most MAX_CLAIMED (githost#1118).
 */
interface WaitingAnswers {
  readonly claimed: readonly string[];
}

/** How many of them it's told of: once it answers these, whoever's left has told it too. */
const MAX_CLAIMED = 3;

/** How many open questions an agent is reminded of. */
const MAX_QUESTIONS = 3;

/** How many of those a word went to are named. */
const MAX_NAMED = 20;

/** How many other owners the goal check asks, so its calls stay fixed however widely an agent works. */
const MAX_ELSEWHERE = 2;

/** A question asked in a message, as a thing waited on. */
const messageThing = (id: string): string => "message/" + id;

/** The message a thing waited on names, by its id; null for any other. */
const messageIn = (thing: string | null): string | null =>
  thing?.startsWith("message/") === true ? thing.slice(8) : null;

/**
 * One of each kind: one it asked in first, then the one that counts longest, and people's alone only if every one of
 * them is. But each question it asked in words, the oldest first, at most MAX_QUESTIONS of a kind: when one is answered,
 * the next is still there (githost#955).
 */
function oneOfEach(facts: readonly WaitingFact[]): WaitingFact[] {
  const kinds = new Map<WaitingOn, WaitingFact[]>();
  for (const f of facts) kinds.set(f.on, [...(kinds.get(f.on) ?? []), f]);
  return [...kinds].flatMap(([on, all]) => {
    const person = all.every((f) => f.person);
    const asked = all.filter((f) => f.asks === true);
    const from = asked.length > 0 ? asked : all;
    const kept =
      asked.length > 0 && (on === "message" || on === "mention")
        ? asked
            .toSorted((a, b) => (a.what.at ?? 0) - (b.what.at ?? 0))
            .slice(0, MAX_QUESTIONS)
        : [
            from.reduce((was, f) =>
              was.until !== null && (f.until === null || f.until > was.until)
                ? f
                : was,
            ),
          ];
    // Words merged before come with their own.
    const accounts = [
      ...new Set(
        (on === "message" || on === "mention") && asked.length === 0
          ? all.flatMap((f) => f.accounts ?? f.what.account ?? [])
          : [],
      ),
    ].slice(0, MAX_NAMED);
    return kept.map((f) => ({
      ...f,
      person,
      ...(accounts.length > 1 ? { accounts } : {}),
    }));
  });
}

export {
  MAX_CLAIMED,
  MAX_ELSEWHERE,
  MAX_QUESTIONS,
  keyWaitsFor,
  messageIn,
  messageThing,
  oneOfEach,
};
export type {
  Waiting,
  WaitingAnswers as Answers,
  WaitingClosed as Closed,
  WaitingFact as Fact,
  WaitingKey as Key,
  WaitingLapsed as Lapsed,
  WaitingOn as On,
  WaitingQuestion as Question,
  WaitingTarget as Target,
};
