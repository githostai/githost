// Why an agent isn't working, in the words a person reads (program#393, journeys 3 and 6): one
// table, so the agent page, Standing, the stopped list, REST and MCP all say the same thing.
//
// - `cause` is a fixed key, a row of the causes table (@githost/lib/causes), which says what it
//   implies. Thirty agents cut by one deploy share it, so a list can fold them into
//   one line (the fold is the list's: three or more of one cause in one program within FOLD_MS).
//   A runner reports it beside its text (runner-cloud, githostd); text matching is the fallback for
//   a runner that doesn't yet, and for what githost itself wrote before it did.
// - `why` is a short sentence, lower case, with no runner ids, native session ids or ref notes.
// - `detail` is the runner's own text, shown only when asked for.
// - `next` is the one act beside the reason: restart, fund, wait (githost wakes it), or none.

import {
  CAUSES,
  causeRow,
  isCause,
  type Cause,
  type CauseNext,
} from "@githost/lib/causes";

/** The one act beside the reason. */
type Next = CauseNext;

interface Ending {
  readonly cause: Cause;
  /** A short sentence a person reads, lower case: "lost contact with its machine". */
  readonly why: string;
  /**
   * Until when it waits (ms): for `limit`, the session's `waitsUntil`, the same instant; for a monthly
   * limit on its account's machines, as the month turns. The page says the time in the reader's zone.
   */
  readonly until: number | null;
  /** The runner's own words, at most MAX_DETAIL characters; null when none. */
  readonly detail: string | null;
  readonly next: Next;
}

/**
 * The runner's words kept, at most: room for a sentence with a folder's whole path in it and what to do about it,
 * which is what somebody reading why a start failed came for.
 */
const MAX_DETAIL = 1_000;
/** Ends of one cause in one program this close together read as one line, from FOLD_AT of them. */
const FOLD_MS = 15 * 60_000;
const FOLD_AT = 3;

/** Whether ends of this cause may fold into one line: only what nobody asked for. */
const folds = (cause: Cause): boolean => !causeRow(cause).asked;

/** githostd's words for a model nobody has, and the name in them where the agent was given one. */
const NO_MODEL =
  /(?:^|: )(?:There's no model named (\S+) that it can use|Its model wasn't found)\.$/;

/**
 * The text of an end or a failure read for a cause, first match wins: for a session whose runner reported none, for
 * an end githost made itself, and for a moment, which keeps only text. Each pattern is what githost or githostd says.
 */
const PATTERNS: readonly (readonly [RegExp, Cause])[] = [
  // session-ops.ts ENDED_THERE: its person closed it on their own machine.
  [/^ended on its machine$/, "closed"],
  // session-ops.ts MOVED_THERE: its person went on with it in another window.
  [/^moved to another window$/, "moved"],
  // removed-ops.ts REMOVED_WHY, in the runner's queue.
  [/\bcomputer was removed\b/i, "computer-removed"],
  [/budget (is )?spent|out of budget/i, "budget"],
  [/usage limit|weekly limit|hit your .*limit|rate limit/i, "limit"],
  [/not logged in|claude login/i, "credential"],
  // The engine's keyRefused (agent-githost.ts), as a container starts.
  [/refused this agent's Claude key/i, "key-refused"],
  // githostd's sentence (cause.rs), or why its container didn't start: none kept, or not for this agent.
  [
    /no secret for its model|no Claude credential for this agent|isn't for this agent\./i,
    "no-key",
  ],
  // githostd's sentence (cause.rs), with the name the agent was started on (failed-turn.ts).
  [NO_MODEL, "no-model"],
  // githostd's sentence (cause.rs): its session never began, and trying again didn't help.
  [/hasn't answered since it was last started/i, "unanswered"],
  // githostd's sentence (cause.rs): every command its session ran failed in Claude Code's sandbox.
  [/sandbox can't run/i, "sandbox-failed"],
  // Before fetch-failed: a role's guide that couldn't be fetched is its role, not its repository.
  [/role'?s guide|^role: /i, "role-unread"],
  [
    /\bgit (clone|fetch)\b|\bclon(e|ing) https?:|\bfetch(ing)? (https?:|origin\b)/i,
    "fetch-failed",
  ],
  [/every container is in use|no containers run here/i, "no-machine"],
  [/has used [\d,]+ minutes|minutes are used/i, "machine-minutes"],
  [/cloud machines (have )?reached their limit/i, "machine-limit"],
  [/never started: no runner took it/i, "never-taken"],
  [/machine stopped in the middle of its turn/i, "machine-stopped"],
  // The runner queue's CRASHED (cut-ops.ts), alone or in a third stop in a row; before machine-lost's.
  [/Claude Code crashed in the middle of its turn/i, "harness-failed"],
  [
    /^lost: |stopped reporting|container (was ended|stopped)|stopped \d+ times in a row|ended on the runner|runner didn't answer|didn't finish stopping/i,
    "machine-lost",
  ],
  [/disk is (nearly )?full|no space left/i, "disk-full"],
  [/memory .*(restore|save)|(restore|save) .*memory/i, "memory-failed"],
  [/its last turn failed|API Error/i, "turn-refused"],
];

const causeOfText = (text: string): Cause | null =>
  PATTERNS.find(([p]) => p.test(text))?.[1] ?? null;

/** "there's no model named claude-opus-55 that it can use", where the text names it; else null. */
const noModel = (text: string): string | null => {
  const name = NO_MODEL.exec(text)?.[1];
  return name === undefined
    ? null
    : "there's no model named " + name + " that it can use";
};

/** Text of at most `max` characters: a longer one is cut after a word, and "…" says it was. */
function cutTo(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = text.slice(0, max - 1);
  const word = kept.search(/\s\S*$/);
  // One long word, as a path is, is cut where it must be.
  const cut = word > max / 2 ? kept.slice(0, word) : kept;
  return cut.replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
}

/** Text cut to MAX_DETAIL; null when empty. */
const detailOf = (text: string): string | null => {
  const t = text.trim();
  return t === "" ? null : cutTo(t, MAX_DETAIL);
};

const by = (who: string | null): string =>
  who === null || who === "" ? "" : " by " + who;

/**
 * Where a session runs: `codespace` in githost's own container (GitHub's word), `computer` on a
 * person's. Its sentences name it so, and say "its machine" where that isn't known.
 */
type Place = "codespace" | "computer";

/** The sentence for a cause, with who asked, whether githost is starting it again, and where it ran. */
function sentence(
  cause: Cause,
  who: string | null,
  text: string,
  waking: boolean,
  place: Place | null,
): string {
  const its = "its " + (place ?? "machine");
  switch (cause) {
    case "stopped":
      return "ended" + by(who);
    case "stop-unconfirmed":
      return "ended" + by(who) + "; " + its + " didn't confirm it";
    case "retired":
      return "retired" + by(who);
    case "revoked":
      return "its access was revoked";
    case "renewed":
      return "ended for a fresh session" + by(who);
    case "budget":
      return "ran out of budget";
    case "limit":
      return waking
        ? "out of Claude usage"
        : "out of Claude usage, and no longer woken by itself";
    case "machine-lost":
      return waking
        ? "lost contact with " + its + "; starting it again"
        : "lost contact with " + its;
    case "computer-removed":
      return "its computer was removed";
    case "machine-stopped":
      return waking
        ? its + " stopped in the middle of its turn; starting it again"
        : its + " kept stopping in the middle of its turn";
    case "fetch-failed":
      return "couldn't fetch its repository";
    case "role-unread":
      return /didn't answer/i.test(text)
        ? "couldn't read its role: githost didn't answer"
        : "couldn't read its role";
    case "no-machine":
      return "no machine was free to run it";
    case "machine-minutes":
      return "its owner's machine minutes are used up";
    case "machine-limit":
      return "its account's cloud machines reached their limit for the month";
    case "no-place":
      return "waiting for another of its owner's agents to finish: as many are running as may at once";
    case "never-taken":
      return "couldn't start: its computer was off";
    case "credential":
      return its + " isn't signed in to Claude";
    case "key-refused":
      return "Claude refused its key: save a new one, then start it again";
    case "disk-full":
      return its + "'s disk is full";
    case "memory-failed":
      return "couldn't restore or save its memory";
    case "secrets-unread":
      return "couldn't start: the secrets chosen for it couldn't be read";
    case "turn-refused":
      return "Claude refused its last turn";
    case "unanswered":
      return "didn't answer after its last start";
    case "sandbox-failed":
      return "every command failed, since Claude Code's sandbox can't run on its computer";
    case "no-model":
      return noModel(text) ?? "its model wasn't found";
    case "no-key":
      return "there's no Claude secret for it to use";
    case "provider-away":
      return "its model provider wasn't answering";
    case "harness-failed":
      return waking
        ? "Claude Code crashed in the middle of its turn; starting it again"
        : "Claude Code kept crashing in the middle of its turn";
    case "wake-refused":
      return its + " wouldn't wake it";
    case "start-failed":
      return "couldn't start";
    case "moved":
      return "went on in another window";
    case "closed":
      // Only a person's own computer is closed by hand.
      return "closed on its " + (place ?? "computer");
    case "ended":
      return "its session ended on " + its;
  }
}

/**
 * A cause's sentence with nobody named and nothing more said, as a kept run (timeline_run) is read:
 * "ran out of budget", "lost contact with its computer". Capitalized, for a line of its own.
 */
function causeWords(cause: Cause, place: Place | null): string {
  const words = sentence(cause, null, "", false, place);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The one act a failure told to a person asks: start it again, sign in, fund it, look at billing, or at its sessions. */
type Act = "start" | "login" | "fund" | "billing" | "look";

/** A failure as a person is told it (a notice to whoever answers for the agent): its words and its act. */
interface Told {
  /**
   * What went wrong, lower case, after the agent's name ("couldn't fetch its repository"); null when
   * it was githost's own failure, or one this table doesn't know: the line then says githost
   * couldn't run it, and the runner's own text stays on the agent's session (program#393).
   */
  readonly words: string | null;
  readonly act: Act;
}

/**
 * What a person is told of each cause, in words
 * without lease, container or machine in them. A Claude login and a spent budget are theirs to put
 * right, and so is a computer that's off; what githost failed at (contact lost) is githost's, said once in the
 * line's own words. Which cause a moment is stays momentEnding's, read from the same table.
 */
const TOLD: Readonly<Record<Cause, Told>> = {
  stopped: { words: null, act: "start" },
  "stop-unconfirmed": {
    words: "was stopped, but may still be running: nothing confirmed it ended",
    act: "look",
  },
  retired: { words: null, act: "start" },
  revoked: { words: "its access was revoked", act: "start" },
  renewed: { words: null, act: "start" },
  closed: { words: null, act: "start" },
  moved: { words: null, act: "start" },
  budget: { words: "ran out of budget", act: "fund" },
  limit: {
    words: "is out of Claude usage",
    act: "start",
  },
  "machine-lost": { words: null, act: "start" },
  "computer-removed": {
    words: "ended: its computer was removed",
    act: "start",
  },
  "machine-stopped": {
    words: "kept stopping with its machine in the middle of its turn",
    act: "start",
  },
  "fetch-failed": {
    words: "couldn't fetch its repository",
    act: "start",
  },
  "role-unread": {
    words: "couldn't read its role",
    act: "start",
  },
  "no-machine": { words: null, act: "start" },
  "machine-minutes": {
    words:
      "is waiting: its account's machine minutes for the month are used up. It carries on when the month turns or the plan has more",
    act: "billing",
  },
  "machine-limit": {
    words:
      "is waiting: its account's cloud machines reached their limit for the month. It carries on when the limit is raised or the month turns",
    act: "billing",
  },
  "no-place": { words: null, act: "look" },
  "never-taken": {
    words: "couldn't start: its computer was off",
    act: "start",
  },
  credential: {
    words: "can't use your Claude login",
    act: "login",
  },
  "key-refused": {
    words:
      "couldn't start: Claude refused its key. Save a new one, then start it again",
    act: "start",
  },
  "disk-full": { words: "ran out of disk space", act: "start" },
  "secrets-unread": {
    words: "couldn't start: the secrets chosen for it couldn't be read",
    act: "start",
  },
  "memory-failed": {
    words: "couldn't restore or save its memory",
    act: "start",
  },
  "turn-refused": {
    words: "had its last turn refused by Claude",
    act: "start",
  },
  unanswered: {
    words:
      "hasn't answered since it was last started, though githost tried again. Wake it, or send it a message",
    act: "start",
  },
  "sandbox-failed": {
    words:
      "stopped: every command failed, since Claude Code's sandbox can't run on its computer. The guide says which computers agents work on; or start it on githost's own",
    act: "start",
  },
  "no-model": {
    words: "stopped: its model wasn't found. Start it again on another",
    act: "start",
  },
  "no-key": {
    words:
      "has no Claude secret it can use. Choose one for it in Settings › Codespaces, then start it again",
    act: "start",
  },
  "provider-away": {
    words: "stopped: its model provider wasn't answering",
    act: "start",
  },
  "harness-failed": {
    words: "stopped: Claude Code kept crashing in the middle of its turn",
    act: "start",
  },
  "wake-refused": { words: null, act: "start" },
  "start-failed": { words: null, act: "start" },
  ended: { words: null, act: "start" },
};

/**
 * What a person is told of a moment's failure: its cause as momentEnding reads it (the runner's
 * reported cause, else its text), from the table. Raw text never reaches the line; the name of a
 * model nobody has does, since that's what they have to put right.
 */
function toldOf(m: MomentFacts): Told {
  const cause = momentEnding(m)?.cause ?? "start-failed";
  const told = TOLD[cause];
  const named = cause === "no-model" ? noModel(m.detail ?? "") : null;
  return named === null
    ? told
    : { ...told, words: "stopped: " + named + ". Start it again on another" };
}

/** Its account's machines are past a limit for the month: githost starts it as the month turns, or the limit is raised. */
const isMonthly = (cause: Cause): boolean =>
  cause === "machine-limit" || cause === "machine-minutes";

/** When the month `now` is in ends, by UTC, as machine time is counted. */
function monthEnd(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/** The one act beside a cause: `waking`, githost starts it again by itself. */
function nextOf(cause: Cause, waking: boolean): Next {
  const { asked, next } = causeRow(cause);
  return waking && !asked && next !== "fund" ? "wait" : next;
}

function endingAt(
  place: Place | null,
  cause: Cause,
  who: string | null,
  text: string,
  until: number | null,
  waking: boolean,
): Ending {
  return {
    cause,
    why: sentence(cause, who, text, waking, place),
    until: waking && (cause === "limit" || isMonthly(cause)) ? until : null,
    detail: causeRow(cause).asked && text === "" ? null : detailOf(text),
    next: nextOf(cause, waking),
  };
}

/** What a session's record says of why it isn't working. */
interface EndingFacts {
  readonly state: string;
  readonly endedWhy: string | null;
  readonly wakeRefused: string | null;
  readonly waitsUntil: number | null;
  /** Its budget is spent. */
  readonly exhausted: boolean;
  /** It waits for a place among its owner's agents running at once (Session.View.queued). */
  readonly queued?: boolean | undefined;
  /** Who ended it (or started the session that renewed it), by login; null when none. */
  readonly by: string | null;
  /**
   * Why it isn't working, as stored (Session.stopCause): its end's cause, or its refused wake's.
   * Null or absent where nobody named one: its words are read then.
   */
  readonly cause?: string | null | undefined;
  /** Where it runs (Session.View.place); left out or null where the reader doesn't know. */
  readonly place?: Place | null | undefined;
}

/**
 * Why a session isn't working, or null while it is (running, starting, or asleep with nothing
 * against it). Ended: by `endedWhy`. Starting or being woken, with no place yet to run in: that. Asleep: on a spent budget, on its owner's Claude limit until
 * `waitsUntil`, held by its account's limit for the month, which `now` is in, or refused a wake
 * (`wakeRefused`).
 */
function endingOf(f: EndingFacts, now = Date.now()): Ending | null {
  const reported = isCause(f.cause) ? f.cause : null;
  const ending = endingAt.bind(undefined, f.place ?? null);
  if (f.state === "ended") {
    const why = f.endedWhy ?? "";
    if (reported !== null)
      return ending(
        reported,
        f.by,
        causeRow(reported).asked ? tail(why) : why.replace(/^failed: /, ""),
        null,
        false,
      );
    // Asked for, whatever the runner added: "stopped, not confirmed: …", "retired; its folder was kept: …".
    if (/^stopped, not confirmed|^stopped; its runner didn't/.test(why))
      return ending("stop-unconfirmed", f.by, tail(why), null, false);
    if (why.startsWith("stopped"))
      return ending("stopped", f.by, tail(why), null, false);
    if (why === "revoked") return ending("revoked", f.by, "", null, false);
    if (why.startsWith("renewed"))
      return ending("renewed", f.by, "", null, false);
    if (why.startsWith("retired"))
      return ending("retired", f.by, tail(why), null, false);
    if (why === "forgotten") return ending("ended", null, "", null, false);
    if (why.startsWith("failed: ")) {
      const text = why.slice("failed: ".length);
      return ending(
        causeOfText(text) ?? "start-failed",
        null,
        text,
        null,
        false,
      );
    }
    return ending(causeOfText(why) ?? "ended", null, why, null, false);
  }
  if (f.exhausted && f.state !== "running")
    return ending("budget", null, "", null, false);
  if (f.queued === true && (f.state === "starting" || f.state === "asleep"))
    return ending("no-place", null, "", null, true);
  if (f.state !== "asleep") return null;
  if (f.waitsUntil !== null)
    return ending("limit", null, "", f.waitsUntil, true);
  if (f.wakeRefused === null) return null;
  const text = f.wakeRefused.replace(/^failed: /, "");
  // A turn the model proxy refused for a spent budget waits on funds, whatever the runner called it:
  // funding it wakes it where it stopped (githost#126).
  if (causeOfText(text) === "budget")
    return ending(
      "budget",
      null,
      text.replace(/^its last turn failed: ?/, ""),
      null,
      false,
    );
  const cause = reported ?? causeOfText(text);
  if (cause !== null && isMonthly(cause))
    return ending(cause, null, text, monthEnd(now), true);
  if (reported !== null) return ending(reported, null, text, null, false);
  const turn = /^its last turn failed: ?/;
  if (turn.test(text)) {
    const rest = text.replace(turn, "");
    const read = causeOfText(rest);
    return ending(
      read === "limit" ||
        read === "no-model" ||
        read === "no-key" ||
        read === "unanswered" ||
        read === "sandbox-failed"
        ? read
        : "turn-refused",
      null,
      rest,
      null,
      false,
    );
  }
  return ending(causeOfText(text) ?? "wake-refused", null, text, null, false);
}

/**
 * An ended session's ending, by its `endedWhy`, who ended it, and who started the session that
 * renewed it: a renewal names that starter, every other end who ended it (never the next session's
 * starter, who didn't stop this one).
 */
function endedOf(
  endedWhy: string | null,
  endedBy: string | null,
  renewedBy: string | null,
  place: Place | null,
  cause: string | null,
): Ending | null {
  const renewed =
    cause === null
      ? endedWhy?.startsWith("renewed") === true
      : cause === "renewed";
  return endingOf({
    place,
    state: "ended",
    endedWhy,
    wakeRefused: null,
    waitsUntil: null,
    exhausted: false,
    by: renewed ? (renewedBy ?? endedBy) : endedBy,
    cause,
  });
}

/** What the runner added after an asked-for end's word: "stopped, not confirmed: <this>". */
function tail(why: string): string {
  const at = why.search(/[:;]/);
  return at === -1 ? "" : why.slice(at + 1).trim();
}

/** What a move did to a session, for whoever is told of it: its fixed word and the runner's words. */
interface MomentFacts {
  readonly moment: string;
  readonly why: string | null;
  readonly until: number | null;
  readonly detail: string | null;
  /** Who stopped, retired or renewed it, by login; null when unknown. */
  readonly by: string | null;
  /** Where its session ran, where the reader knows; "its machine" otherwise. */
  readonly place?: Place | null;
}

/**
 * Why, from what a move did rather than from the session (session-ops' tellMaker notices), or
 * null for a moment that isn't an end, a failure or a wait.
 */
function momentEnding(m: MomentFacts): Ending | null {
  const text = m.detail ?? "";
  const ending = endingAt.bind(undefined, m.place ?? null);
  const fromText = (fallback: Cause, waking = false): Ending =>
    ending(causeOfText(text) ?? fallback, m.by, text, m.until, waking);
  if (m.moment === "waiting") return ending("limit", null, text, m.until, true);
  if (m.moment === "failed")
    return m.why === "turn"
      ? fromText("turn-refused")
      : m.why === "wake-refused"
        ? fromText(
            "wake-refused",
            isMonthly(causeOfText(text) ?? "wake-refused"),
          )
        : fromText("start-failed");
  if (m.moment !== "ended") return null;
  switch (m.why) {
    case "stopped":
    case "retired":
      // The moment keeps the session's whole `endedWhy` as its detail (session-ops' endedMoment):
      // read it as the session is read, so both say the same thing.
      return endingOf({
        place: m.place ?? null,
        state: "ended",
        endedWhy: m.detail ?? m.why,
        wakeRefused: null,
        waitsUntil: null,
        exhausted: false,
        by: m.by,
      });
    case "revoked":
    case "renewed":
    case "budget":
      return ending(m.why, m.by, text, null, false);
    case "start":
      return fromText("start-failed");
    case "runner-lost":
      return fromText("machine-lost");
    default:
      return fromText("ended");
  }
}

export type { Act, Cause, Ending, EndingFacts, MomentFacts, Next, Place, Told };
export {
  CAUSES,
  FOLD_AT,
  FOLD_MS,
  MAX_DETAIL,
  cutTo,
  causeOfText,
  causeWords,
  endedOf,
  endingOf,
  folds,
  isCause,
  momentEnding,
  nextOf,
  toldOf,
};
