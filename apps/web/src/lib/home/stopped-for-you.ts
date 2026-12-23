// The agents that have stopped for the reader and that somebody else started, on Home (githost/githost#157): a short
// row each, from what Home has read already, so they cost it no call. Those the reader started have rows of their
// own (led.ts), and those that asked and go on are named after them. Pure.
import type { Needs } from "@githost/rest/home";
import type { Question } from "./ready";

/** As many as get a row; the rest are named, and counted, with the others that wait. */
export const STOPPED_SHOWN = 3;

/** One row: who, since when, who started it, and what it waits for, with the way to answer. */
export interface StoppedForYou {
  readonly login: string;
  readonly since: number;
  /** The agent that started it, by login; null where a person did. */
  readonly startedBy: string | null;
  /** What it waits for: `words`, then the issue it asked on, linked, where there's one. */
  readonly words: string;
  readonly on: { readonly title: string; readonly href: string } | null;
  /** The way to answer: `href`, or null for its own page, at `at`. */
  readonly answer: {
    readonly label: string;
    readonly href: string | null;
    readonly at: string;
  };
}

const onItsPage = (label: string, at = ""): StoppedForYou["answer"] => ({
  label,
  href: null,
  at,
});

/** What it waits for, by what it asked on (needs.ts why). */
function asked(why: string | null): Pick<StoppedForYou, "words" | "answer"> {
  switch (why) {
    case "goal":
      return {
        words: "It says its goal is done, and waits for your Done or Not yet.",
        answer: onItsPage("Answer", "#goal"),
      };
    case "message":
      return {
        words: "It asked you in a message.",
        answer: onItsPage("Answer", "#write-text"),
      };
    case "session":
      return {
        words: "It has a question open for you in its session.",
        answer: onItsPage("Answer"),
      };
    case "key":
      return {
        words: "It asked you for a key.",
        answer: onItsPage("See which"),
      };
    case "codespace":
    case "computer":
      return {
        words: `It can't start on your ${why} until you do something there.`,
        answer: onItsPage("See what"),
      };
    default:
      return {
        words: "It asked you a question.",
        answer: onItsPage("See what it asked"),
      };
  }
}

/** Those that have stopped for the reader, but for `here`, whom the page has rows for: the longest waiting first. */
export function stoppedForYou(
  needs: Needs | null,
  questions: readonly Question[],
  here: ReadonlySet<string>,
): readonly StoppedForYou[] {
  return (needs?.agents ?? [])
    .flatMap((a): StoppedForYou[] => {
      const { login } = a.agent;
      if (
        a.need !== "asks" ||
        a.lead !== null ||
        a.working !== false ||
        login === null ||
        here.has(login)
      )
        return [];
      const question =
        a.why === "mention"
          ? questions.find((q) => q.login === login)
          : undefined;
      return [
        {
          login,
          since: Date.parse(a.since),
          startedBy: a.started_by?.login ?? null,
          ...(question === undefined
            ? { ...asked(a.why), on: null }
            : {
                words: "Asked you on",
                on: { title: question.title, href: question.href },
                answer: { label: "Answer there", href: question.href, at: "" },
              }),
        },
      ];
    })
    .toSorted((a, b) => a.since - b.since)
    .slice(0, STOPPED_SHOWN);
}
