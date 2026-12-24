// How an agent in a codespace is, along the top of its page and beside its name (program#489). It's worked out by the
// one function Home, the lists and the agent's own page use (githost#981), from the same row, so it reads the same in
// all of them. A codespace's page adds only what it knows better: whether its session is asleep there, what its start
// waits for there, and at once, from its machine, whether it's in a turn. No reads, so a test runs it as it is.
import {
  type Standing,
  standingWords,
  type Stands,
} from "@githost/lib/standing";
import { type Look, lookOf } from "../../components/states.ts";
import { accountPath, lasting } from "../format.ts";
import type { AgentStands, AgentThere, AskedHere } from "../machine-view.ts";
import { askedHref, atWrote } from "../account/ask-words.ts";
import type { AskedIn } from "../account/asked-in.ts";
import { standsMark } from "../account/stands-mark.ts";
import { asksYou, isQuestion, type Spoke } from "../account/spoke-words.ts";

/**
 * What a state is to a codespace's page. A state left out doesn't compile.
 * - `trouble`: something keeps it from working or hearing until somebody acts.
 * - `session`: said of its session alone, which its codespace knows sooner than the agent's row does.
 * - `waits`: for somebody, for something, or for a time.
 */
const KINDS: Readonly<Record<Standing, "trouble" | "session" | "waits">> = {
  asking: "waits",
  "says-done": "waits",
  "goal-not-done": "waits",
  stuck: "trouble",
  unheard: "trouble",
  stopped: "trouble",
  unavailable: "trouble",
  revoked: "trouble",
  retired: "trouble",
  working: "session",
  starting: "session",
  resting: "session",
  ended: "session",
  "didnt-start": "session",
  "not-started": "session",
  waiting: "waits",
  "goes-on": "waits",
};

const saysTurn = (is: Standing): boolean =>
  is === "working" || is === "resting";

const inLine = (label: string): string =>
  label.charAt(0).toLowerCase() + label.slice(1);

/** How `s` reads to `viewer`, by id, in the row of who's here. */
export function standsThere(
  s: Stands<number>,
  viewer: number,
  now = Date.now(),
): AgentStands {
  const theirs = s.who === viewer;
  const yours = theirs && s.is !== "working";
  const { label } = standingWords(s, viewer);
  const mark = standsMark(s, theirs);
  // Amber and red are for what somebody has to act on. Anything else is plain, so that those stand out.
  const { v } = lookOf(mark, "session");
  const marked = v === "attention" || v === "danger";
  const words =
    s.is === "unheard" && s.since !== null
      ? `${label} ${lasting(s.since, now)}`
      : label;
  return {
    is: s.is,
    // A label reads as the agent's page has it; the rest go on from its name.
    words: marked ? words : inLine(words),
    mark: marked ? mark : null,
    yours,
    asked: theirs && s.is === "working",
    trouble: KINDS[s.is] === "trouble",
    // What it started went with its codespace once that slept.
    lasts:
      KINDS[s.is] !== "session" &&
      (s.is !== "waiting" || (s.waits !== null && s.waits.started === null)),
    review:
      yours && s.is === "waiting" && s.waits?.on.includes("review") === true,
  };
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

/** How an agent is, beside its name. */
export interface HowItIs {
  readonly words: string;
  /** Its person has something to do before it goes on. */
  readonly yours: boolean;
  /** Drawn as a label, with this mark and color; null for words alone. */
  readonly look: Look | null;
}

/** Awake there, though its row last heard of a session coming or going: this one has just come up. */
const LATE = "starting";

const plain = (words: string): HowItIs => ({ words, yours: false, look: null });

const said = ({ words, yours, mark }: AgentStands): HowItIs => ({
  words,
  yours,
  look: mark === null ? null : lookOf(mark, "session"),
});

/** It asked them something in its session, or has stopped since it asked. */
export const WAITS_FOR_YOU: HowItIs = {
  words: "Waiting for you",
  yours: true,
  look: lookOf("asking", "session"),
};

/** How `a` is, in the row of who's here. `up`: its codespace runs, without which nobody there is awake. */
export function howItIs(a: AgentThere, up: boolean): HowItIs {
  const { stands } = a;
  if (a.held) return plain("waiting");
  // What it needs of its person can be given whether or not anything is running.
  if (stands !== null && (stands.yours || stands.trouble)) return said(stands);
  const awake = up && a.state === "awake";
  if (up && a.needs === "sign-in")
    return {
      words: "Waiting for you to sign in to Claude",
      yours: true,
      look: lookOf("sign_in", "codespace"),
    };
  if (up && a.needs === "runner") return plain("waiting for githost-runner");
  if (up && a.needs === "room") return plain("waiting for room");
  // Up, and that's all that's known: "awake" would only ask what that is beside "resting".
  if (awake && stands === null) return plain("");
  if (stands === null || !(awake || stands.lasts))
    return plain(up && a.state !== "asleep" ? a.state : "resting");
  if (stands.asked) return plain("working, and asked you something");
  return saysTurn(stands.is) || KINDS[stands.is] !== "session"
    ? said(stands)
    : plain(LATE);
}

/**
 * How the agent whose place this is, is, while its machine says it's awake. Its machine knows at once whether it's in a
 * turn, and the row it's listed by hears of a turn's end some seconds later, so the machine's word goes first.
 */
export function howHere(
  inTurn: boolean | undefined,
  stands: AgentStands | null | undefined,
): HowItIs {
  if (inTurn === true) return plain("working");
  if (stands?.asked === true && inTurn === false) return WAITS_FOR_YOU;
  if (stands != null && KINDS[stands.is] !== "session") return said(stands);
  if (inTurn === undefined && stands?.is === "working") return plain("working");
  if (inTurn === false || stands?.is === "resting") return plain("resting");
  return plain(stands == null ? "" : LATE);
}
