// The question whether an agent may run something, as its person's page shows it (githost/githost#841).
import type * as Question from "@githost/auth/question";

/** Who gave an answer, for a sentence: "You allowed this", and through what where it wasn't githost's own page. */
interface AnsweredBy {
  readonly you: boolean;
  /** "with the token laptop-gh", "through the app Claude"; null for the page itself. */
  readonly through: string | null;
}

/** What became of it, as far as githost knows now. */
type Stands =
  | { readonly kind: "open" }
  /** Pressed, and the agent's side hasn't said it has the answer; or it has (`got`), and nothing has come of it so far. */
  | {
      readonly kind: "sending";
      readonly got: boolean;
      readonly at: number;
    }
  /** The agent's side said that the step started, or that it ended with the refusal: never on a press alone. */
  | {
      readonly kind: "allowed" | "refused";
      readonly at: number;
      readonly by: AnsweredBy;
    }
  /** Answered, and it didn't get there; still open. */
  | { readonly kind: "unreached" }
  /** Answered where the agent runs first. `late` when somebody's answer here came after, and so changed nothing. */
  | {
      readonly kind: "elsewhere";
      readonly allowed: boolean;
      readonly at: number;
      readonly late: boolean;
    }
  /** Still waiting where the agent runs, and nowhere else. */
  | { readonly kind: "only-there" }
  /** Allowed, and the step never started. */
  | { readonly kind: "not-run" }
  /** The agent's side took the answer, and hasn't said how it ended: its computer may have dropped just then. */
  | { readonly kind: "unknown" }
  /** Its session slept or ended, and the question with it. */
  | { readonly kind: "gone" };

interface AskedToRun {
  readonly id: string;
  /** Of the words shown: an answer names it, so it answers these and no others. Null once settled. */
  readonly digest: string | null;
  /** Claude Code's name for the tool: "Bash", "Edit". */
  readonly tool: string;
  /** What the tool was given, as the JSON its computer sent; null once settled, or where none of it came. */
  readonly input: string | null;
  /** The folder it runs in, as its computer names it; null where Claude Code didn't say. */
  readonly folder: string | null;
  /** Which of the agent's helpers asks; null for the agent itself. */
  readonly helper: string | null;
  /** Why not all of it is here: a secret masked, too long to carry, or answering here is off in that window. */
  readonly hidden: Question.Hidden | null;
  readonly since: number;
  /** What may be answered here now, as the write will judge it. */
  readonly may: {
    readonly allow: boolean;
    readonly refuse: boolean;
    /** A question of the agent's own, answered with choices and words. */
    readonly reply: boolean;
  };
  /** The reader's own answer, just now, wasn't taken: somebody's was first, or what it asks changed. */
  readonly tried: boolean;
  readonly stands: Stands;
}

/** The one question a page shows, and how many more wait after it. */
interface Asked {
  readonly ask: AskedToRun;
  readonly more: number;
  /**
   * Why an answer given here now would reach nobody: the agent's computer isn't connected (`offline`), or nothing there
   * is listening for one (`unheard`). Null where one may, or where githost can't tell.
   */
  readonly away: "offline" | "unheard" | null;
}

/** How often a page looks whether an agent that was away can take an answer again. */
const BACK_MS = 15_000;
/** One that has only just asked may not be listening for half a second: the page looks again at once. */
const JUST_ASKED_MS = 5_000;

/**
 * When the page looks again by itself. With an answer on its way: soon, and less often the longer nothing comes of it.
 * With nobody there to take one: until somebody is. Otherwise null, since the agent's own stamp says when to.
 */
const looksAgainAt = (
  { ask: { stands, since }, away }: Pick<Asked, "ask" | "away">,
  now: number,
): number | null =>
  stands.kind === "sending"
    ? now + Math.max(2_000, (now - stands.at) / 4)
    : away !== null && (stands.kind === "open" || stands.kind === "unreached")
      ? now + (now - since < JUST_ASKED_MS ? 1_000 : BACK_MS)
      : null;

/** The address's word for the oldest that waits, in place of a question's id. */
const NEXT = "next";
/** How long after it ended a question stays on the page, with nothing else waiting. */
const SAID_FOR_MS = 10 * 60_000;

const byOf = (
  q: Pick<Question.View, "answeredBy" | "through">,
  viewerId: number | null,
): AnsweredBy => {
  const name = q.through?.name ?? null;
  return {
    you: viewerId !== null && q.answeredBy === viewerId,
    through:
      q.through?.kind === "token"
        ? `with ${name === null ? "a token" : `the token ${name}`}`
        : q.through?.kind === "connector"
          ? `through ${name === null ? "a connected app" : `the app ${name}`}`
          : null,
  };
};

function standsOf(
  q: Pick<
    Question.View,
    | "state"
    | "ended"
    | "endedAt"
    | "askedAt"
    | "answer"
    | "answeredBy"
    | "answeredAt"
    | "through"
  >,
  viewerId: number | null,
  tried: boolean,
): Stands {
  const at = q.endedAt ?? q.askedAt;
  switch (q.state) {
    case "open":
      return { kind: "open" };
    case "missed":
      return { kind: "unreached" };
    case "sending":
      return { kind: "sending", got: false, at: q.answeredAt ?? at };
    case "taken":
      return { kind: "sending", got: true, at: q.answeredAt ?? at };
    case "over":
  }
  switch (q.ended) {
    case "allowed":
    case "refused":
      return { kind: q.ended, at, by: byOf(q, viewerId) };
    case "allowed_there":
    case "refused_there":
      return {
        kind: "elsewhere",
        allowed: q.ended === "allowed_there",
        at,
        late: tried || q.answer !== null,
      };
    case "only_there":
      return { kind: "only-there" };
    case "not_run":
      return { kind: "not-run" };
    case "left":
    case "expired":
      return { kind: "gone" };
    default:
      return { kind: "unknown" };
  }
}

/**
 * The question to show: the one `named` in the address, for as long as it's worth reading, so that no other ever takes
 * its place under somebody's finger; else, or with NEXT, the oldest that waits. Asked for the next with none waiting,
 * the last to end: Home hears of an answer a little late, and whoever came from there reads that it's answered.
 */
function shownOf(
  list: Question.List,
  named: string | null,
  viewer: { readonly id: number | null; readonly tried: boolean },
  /** The agent's computer isn't connected, as the page's own list of them says. A wait open just now (`there`) wins. */
  offline: boolean,
  now: number,
): Asked | null {
  const [oldest] = list.open;
  const byName =
    named === NEXT
      ? oldest === undefined
        ? list.ended.toSorted((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0]
        : undefined
      : [...list.open, ...list.ended].find((q) => q.id === named);
  const stale =
    byName?.endedAt != null &&
    now - byName.endedAt > SAID_FOR_MS &&
    oldest === undefined;
  const q = byName ?? oldest;
  if (q === undefined || stale) return null;
  const tried = viewer.tried && q === byName;
  const can: readonly string[] = q.can;
  return {
    ask: {
      id: q.id,
      digest: q.digest,
      tool: q.tool,
      input: q.input === "" ? null : q.input,
      folder: q.folder,
      helper: q.helper,
      hidden: q.hidden,
      since: q.askedAt,
      may: {
        allow: can.includes("yes"),
        refuse: can.includes("no"),
        reply: can.includes("reply"),
      },
      tried,
      stands: standsOf(q, viewer.id, tried),
    },
    more: list.open.filter((o) => o !== q).length,
    away:
      list.there === true
        ? null
        : offline
          ? "offline"
          : list.there === false
            ? "unheard"
            : null,
  };
}

/** Something written to the agent, as its page's stream has it (profile.ts StreamEntry). */
interface Written {
  readonly from: string;
  readonly text: string;
  readonly heard: { readonly at: number } | null;
}

/**
 * The newest thing `reader` wrote that the agent had read when it asked, so it may be why. One written since, or not
 * read yet, can't be, and would be a false reason to say yes.
 */
function readBefore(
  notes: readonly Written[],
  reader: string,
  askedAt: number,
): string | null {
  let last: { at: number; text: string } | null = null;
  for (const { from, text, heard } of notes)
    if (
      from === reader &&
      heard !== null &&
      heard.at <= askedAt &&
      (last === null || heard.at > last.at)
    )
      last = { at: heard.at, text };
  return last === null ? null : last.text;
}

export { NEXT, looksAgainAt, readBefore, shownOf, standsOf };
export type { Asked, AskedToRun, AnsweredBy, Stands };
