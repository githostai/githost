// What an agent in a codespace is about, along the top of its page and beside its name (program#489). It's worked out
// from the same row and by the same tests as Home's and the Agents list's, so that who waits for a person reads the
// same in all of them: one that asked and works on is at work, and only one that has stopped waits (githost#157).
// No reads, so a test runs it as it is.
import { accountPath } from "../format.ts";
import type { AgentDoing, AgentThere, AskedHere } from "../machine-view.ts";
import { askedHref, atWrote } from "../account/ask-words.ts";
import type { AskedIn } from "../account/asked-in.ts";
import {
  asksYou,
  isHeldStart,
  isQuestion,
  type Spoke,
  waitsOnYou,
} from "../account/spoke-words.ts";

/** What `a` is about, to `viewer`. `resting`: its row has it between turns, whatever its machine is doing. */
export function doingOf(
  a: Spoke,
  resting: boolean,
  viewer: { readonly id: number; readonly login: string },
): AgentDoing | null {
  if (a.asks !== null && isHeldStart(a.asks)) return null;
  const open = a.asks !== null && isQuestion(a.asks);
  const atWork = a.working && !a.starting && !open;
  if (waitsOnYou(a, viewer.id, viewer.login) !== null)
    return atWork ? "asked" : "asks";
  if (atWork) return "working";
  return resting ? "resting" : null;
}

/**
 * What `r`, as its reader left it (asLeft), asked them, for where its session is: the words and, of a comment, the
 * issue or pull request to answer on. Null for nothing, for a question held open in its session, which is answered
 * there, and for one in a repository they don't read.
 */
export function questionTo(
  r: Spoke,
  asked: AskedIn,
  self: number,
): AskedHere | null {
  if (r.asks === null || !asksYou(r, self) || isQuestion(r.asks)) return null;
  const message = r.withMe?.asked;
  if (r.asks.repoId === null)
    return message == null
      ? null
      : {
          text: message.text,
          // The rest of a long one is on its page, in their conversation.
          on: message.cut
            ? { href: accountPath(r.login, "agent"), name: "its page" }
            : null,
        };
  const repo = asked.names.get(r.asks.repoId);
  const page = repo === undefined ? null : askedHref(repo, r.asks.thing);
  if (repo === undefined || page === null) return null;
  const it = asked.words.get(r.login.toLowerCase());
  return {
    text: it?.words ?? "",
    on: {
      href: atWrote(page, it?.wrote ?? null),
      name: `${repo}#${(r.asks.thing ?? "").split("/")[1] ?? ""}`,
    },
  };
}

const WORDS: Readonly<Record<AgentDoing, string>> = {
  asks: "Waiting for you",
  asked: "working, and asked you something",
  working: "working",
  resting: "resting",
};

/** Between turns with a command of its own still going, for which it keeps its place among the agents there. */
const COMMAND = "running a command";

/** How an agent is, beside its name. */
export interface HowItIs {
  readonly words: string;
  /** Its person has something to do before it goes on. */
  readonly yours: boolean;
}

const plain = (words: string): HowItIs => ({ words, yours: false });

/**
 * How `a` is, in the row of who's here. `up`: its codespace runs, without which nobody there is awake. `running`: a
 * command of its goes on between its turns.
 */
export function howItIs(a: AgentThere, up: boolean, running: boolean): HowItIs {
  if (a.held) return plain("waiting");
  // What it asked can be answered whether or not anything is running.
  if (a.doing === "asks") return { words: WORDS.asks, yours: true };
  if (a.trouble !== null) return plain(a.trouble);
  if (!up) return plain("asleep");
  if (a.needs === "sign-in")
    return { words: "waiting for you to sign in to Claude", yours: true };
  if (a.needs === "runner") return plain("waiting for githost-runner");
  if (a.needs === "room") return plain("waiting for room");
  if (a.state !== "awake" || a.doing === null) return plain(a.state);
  return plain(running && a.doing === "resting" ? COMMAND : WORDS[a.doing]);
}

/**
 * How the agent whose place this is, is, while its machine says it's awake. Its machine knows at once whether it's in a
 * turn, and the row it's listed by hears of a turn's end some seconds later, so the machine's word goes first.
 */
export function howHere(
  inTurn: boolean | undefined,
  doing: AgentDoing | null | undefined,
  running: boolean,
): HowItIs {
  const now = inTurn ?? (doing === "asked" || doing === "working");
  const asked = doing === "asks" || doing === "asked";
  if (now) return plain(WORDS.working);
  if (asked) return { words: WORDS.asks, yours: true };
  if (inTurn !== false && doing !== "resting") return plain("awake");
  return plain(running ? COMMAND : WORDS.resting);
}
