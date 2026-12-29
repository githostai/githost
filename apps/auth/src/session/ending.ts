// Why an agent isn't working, in the words a person reads (program#393, journeys 3 and 6): one
// table, so the agent page, Standing, the stopped list, REST and MCP all say the same thing.
//
// - `cause` is a fixed key, a row of the causes table (@githost/lib/causes), which says what it
//   implies. Thirty agents cut by one deploy share it, so a list can fold them into
//   one line (the fold is the list's: three or more of one cause in one program within FOLD_MS).
//   A runner reports it beside its text (runner-cloud, githostd), and a move that names none has its
//   text read for one as it arrives (causeOfEnd, causeOfRefusal), so a session keeps its cause.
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

/** What the runner's queue says of a start that wasn't wanted any more once its computer was back, and why. */
const CALLED_OFF = /^(?:failed: )?called off: (.+)$/;

/**
 * The text of an end or a failure read for a cause, first match wins: for a session whose runner reported none, and
 * for an end githost made itself. Each pattern is what githost or githostd says.
 */
const PATTERNS: readonly (readonly [RegExp, Cause])[] = [
  // session-ops.ts ENDED_THERE: its person closed it on their own machine.
  [/^ended on its machine$/, "closed"],
  // session-ops.ts MOVED_THERE: its person went on with it in another window.
  [/^moved to another window$/, "moved"],
  // session-ops.ts whyMoved: githost started it somewhere else, its computer offline or its codespace stopped.
  [/^moved: /, "moved"],
  // removed-ops.ts REMOVED_WHY, in the runner's queue.
  [/\bcomputer was removed\b/i, "computer-removed"],
  // DELETED_WHY, there: alone, since a retired agent's end names its codespace's deletion too.
  [/^its codespace was deleted$/i, "codespace-deleted"],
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
  // githostd's refusal of a wake (runner.rs), which a release before the cause says in words alone.
  [
    /(came up twice without|wasn't started with|doesn't run) githost's plugin/i,
    "no-plugin",
  ],
  // githostd's sentence (cause.rs), with the name the agent was started on (failed-turn.ts).
  [NO_MODEL, "no-model"],
  // githostd's sentence (cause.rs): its session never began, and trying again didn't help.
  [/hasn't answered since it was last started/i, "unanswered"],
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
  // stands-ops.ts, by way of the runner's queue.
  [CALLED_OFF, "called-off"],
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
 * Where a session runs: in githost's own container, in a person's own codespace, or on their computer.
 */
const PLACES = ["githost", "codespace", "computer"] as const;
type Place = (typeof PLACES)[number];

const isPlace = (v: unknown): v is Place => PLACES.some((place) => place === v);

/** What a sentence calls where it ran, after "its": "machine" where that isn't known. */
const placeNoun = (place: Place | null): string =>
  place === "githost" ? "container" : (place ?? "machine");

/** The causes that are what an agent calls Claude with, which its person saves or gives. */
const LACKS = ["key-refused", "sign-in-refused", "no-key"] as const;
type Lack = (typeof LACKS)[number];

const isLack = (cause: string): cause is Lack =>
  LACKS.some((lack) => lack === cause);

/**
 * What it lacks to call Claude, and what puts that right: `asleep` as in `sentence`. `who`: the agent by name, for
 * a line that says the two as sentences of their own.
 */
function lacks(
  cause: Lack,
  asleep?: boolean,
  who?: string,
): { readonly why: string; readonly remedy: string } {
  const it = who ?? (cause === "sign-in-refused" ? "the agent" : "it");
  const then =
    asleep === true
      ? `, and ${it} goes on${who === undefined ? " by itself" : ""}`
      : asleep === false
        ? `, then start ${it} again`
        : "";
  switch (cause) {
    case "key-refused":
      return {
        why:
          asleep === false
            ? "Claude refused its key"
            : "Claude refused its key or sign-in",
        remedy: "save a new one" + then,
      };
    case "sign-in-refused":
      return {
        why: "the Claude sign-in saved for its Remote Control isn't working",
        remedy: "save a new one" + then,
      };
    case "no-key":
      return {
        why: "there's no Claude secret for it to use",
        remedy: `give ${who ?? "it"} one` + then,
      };
  }
}

/**
 * The sentence for a cause, with who asked, whether githost is starting it again, and where it ran. `asleep`:
 * its session is kept, so what it lacked wakes it once it's there (githost#744), where an ended one is started
 * again; left out where the reader doesn't know which.
 */
function sentence(
  cause: Cause,
  who: string | null,
  text: string,
  waking: boolean,
  place: Place | null,
  asleep?: boolean,
): string {
  const its = "its " + placeNoun(place);
  switch (cause) {
    case "stopped":
      return "ended" + by(who);
    case "stop-unconfirmed":
      return "ended" + by(who) + "; " + its + " didn't confirm it";
    case "repo-deleted":
      return "stopped: its repository was deleted";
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
    case "codespace-deleted":
      return "its codespace was deleted";
    case "machine-stopped":
      return waking
        ? its + " stopped in the middle of its turn; starting it again"
        : its + " kept stopping in the middle of its turn";
    case "fetch-failed":
      return "couldn't fetch its repository";
    case "role-unread":
      if (waking) return "waiting for its role, which githost couldn't read";
      return /didn't answer/i.test(text)
        ? "couldn't read its role: githost didn't answer"
        : "couldn't read its role";
    case "no-machine":
      return waking
        ? "waiting for a machine: none was free to run it"
        : "no machine was free to run it";
    case "machine-minutes":
      return "its owner's machine minutes are used up";
    case "machine-limit":
      return "its account's cloud machines reached their limit for the month";
    case "no-place":
      return "waiting for another of its owner's agents to finish: as many are running as may at once";
    case "no-way-to-run":
      return "it has no way to use Claude yet. A computer, a codespace or an API key will do, and then it starts by itself";
    case "never-taken":
      return "couldn't start: its computer was off";
    case "called-off": {
      const why = CALLED_OFF.exec(text)?.[1];
      return "wasn't started" + (why === undefined ? "" : ": " + why);
    }
    case "credential":
      return its + " isn't signed in to Claude";
    case "key-refused":
    // Asleep, it had run on it: an API key, or a saved sign-in, which its start doesn't check.
    case "sign-in-refused":
    case "no-key": {
      const { why, remedy } = lacks(cause, asleep);
      return why + ": " + remedy;
    }
    case "disk-full":
      return its + "'s disk is full";
    case "memory-failed":
      return waking
        ? "waiting for its memory, which githost couldn't restore"
        : "couldn't restore or save its memory";
    case "secrets-unread":
      return waking
        ? "waiting for its secrets, which githost couldn't read"
        : "couldn't start: the secrets chosen for it couldn't be read";
    case "turn-refused":
      return "Claude refused its last turn";
    case "unanswered":
      return "didn't answer after its last start";
    case "no-plugin":
      return "its session came up without githost's plugin, which keeps it to its budget";
    case "no-githost":
      return "couldn't sign in to githost on " + its;
    case "githost-away":
      return waking
        ? "Claude Code couldn't reach githost from " + its + "; trying it again"
        : "Claude Code couldn't reach githost from " + its;
    case "no-model":
      return noModel(text) ?? "its model wasn't found";
    case "provider-away":
      return "its model provider wasn't answering";
    case "goal-unasked":
      return "couldn't reach githost as its turn ended, several times in a row";
    case "command-stopped":
      return waking
        ? "a command it left running reached the two-hour limit and was stopped; waking it to say so"
        : "a command it left running reached the two-hour limit and was stopped";
    case "harness-failed":
      return waking
        ? "Claude Code crashed in the middle of its turn; starting it again"
        : "Claude Code kept crashing in the middle of its turn";
    case "not-theirs":
      return "whoever answers for it now can't start agents on the machine it was on";
    case "wake-refused":
      return its + " wouldn't wake it";
    case "start-failed":
      return "couldn't start";
    case "moved":
      return text === "" ? "went on in another window" : "moved, since " + text;
    case "closed":
      // Only a person's own computer is closed by hand.
      return "closed on its " + placeNoun(place ?? "computer");
    case "ended":
      return "its session ended on " + its;
  }
}

/**
 * A cause's sentence with nobody named and nothing more said, as a kept run (timeline_run) is read:
 * "ran out of budget", "lost contact with its computer". Capitalized, for a line of its own.
 */
function causeWords(cause: Cause, place: Place | null): string {
  // A kept run on its limit was most likely woken again since: its line says only what it ran into.
  const words = sentence(cause, null, "", cause === "limit", place);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The one act a failure told to a person asks: start it again, renew it, sign in, save the sign-in for Remote Control again, fund it, look at billing, or at its sessions. */
type Act =
  | "start"
  | "renew"
  | "login"
  | "saved-login"
  | "fund"
  | "billing"
  | "look";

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
 * line's own words.
 */
const TOLD: Readonly<Record<Cause, Told>> = {
  stopped: { words: null, act: "start" },
  "stop-unconfirmed": {
    words: "was stopped, but may still be running: nothing confirmed it ended",
    act: "look",
  },
  "repo-deleted": { words: "stopped: its repository was deleted", act: "look" },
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
  "codespace-deleted": {
    words: "ended: its codespace was deleted",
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
      "is waiting: its account has used this month's minutes on githost. It carries on when the month turns or the plan has more",
    act: "billing",
  },
  "machine-limit": {
    words:
      "is waiting: its account's cloud machines reached their limit for the month. It carries on when the limit is raised or the month turns",
    act: "billing",
  },
  "no-place": { words: null, act: "look" },
  // Whoever started it was told as the start began to wait (session-ops.ts waitsLine).
  "no-way-to-run": { words: null, act: "look" },
  "never-taken": {
    words: "couldn't start: its computer was off",
    act: "start",
  },
  // Whoever asked hears why from the Account that called it off (stands-ops.ts).
  "called-off": { words: null, act: "start" },
  credential: {
    words: "can't use your Claude login",
    act: "login",
  },
  "key-refused": {
    words:
      "couldn't start: Claude refused its key. Save a new one, then start it again",
    act: "start",
  },
  "sign-in-refused": {
    words:
      "stopped: the Claude sign-in you saved for Remote Control isn't working. Save a new one, then start the agent again",
    act: "saved-login",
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
  "no-model": {
    words: "stopped: its model wasn't found. Start it again on another",
    act: "start",
  },
  "no-plugin": {
    words:
      "stopped: its session came up without githost's plugin, which keeps it to its budget. Start it again",
    act: "start",
  },
  "no-githost": {
    words:
      "couldn't sign in to githost where it runs, so it can't work there. Once that's put right, start it again",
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
  "githost-away": {
    words:
      "stopped: Claude Code on its computer couldn't reach githost, though the computer itself can. A firewall or a proxy there may be in the way. Once that's put right, write to the agent, and it goes on",
    act: "start",
  },
  "goal-unasked": {
    words:
      "stopped short of its goal: it couldn't reach githost as its turn ended, several times in a row. Write to it and it goes on",
    act: "start",
  },
  "command-stopped": {
    words:
      "is waiting for you: a command it left running reached the two-hour limit and was stopped. Write to it and it goes on",
    act: "look",
  },
  "harness-failed": {
    words: "stopped: Claude Code kept crashing in the middle of its turn",
    act: "start",
  },
  "not-theirs": {
    words:
      "couldn't start: you can't start agents on the machine it was on. Stop its session, then start it somewhere else",
    act: "look",
  },
  "wake-refused": { words: null, act: "start" },
  "start-failed": { words: null, act: "start" },
  ended: { words: null, act: "start" },
};

/**
 * What's told of an agent asleep, where that differs: for want of what it calls Claude with, it goes on by itself once
 * it's given that (githost#744); its session without githost's plugin, it's renewed (githost#468).
 */
const TOLD_ASLEEP: Readonly<Partial<Record<Cause, Told>>> = {
  "no-plugin": {
    words:
      "didn't wake: its session came up without githost's plugin, which keeps it to its budget. Renew it for a fresh session",
    act: "renew",
  },
  "sign-in-refused": {
    words:
      "stopped: the Claude sign-in you saved for Remote Control isn't working. Save a new one, and the agent goes on by itself",
    act: "saved-login",
  },
  "key-refused": {
    words:
      "stopped: Claude refused its key or sign-in. Save a new one, and it goes on by itself",
    act: "login",
  },
  "no-key": {
    words:
      "has no Claude secret it can use. Choose one for it in Settings › Codespaces, and it goes on by itself",
    act: "start",
  },
};

/**
 * What a person is told of an agent that stopped without being asked, from the table; `asleep`, its session
 * kept. The runner's text never reaches the line; the name of a model nobody has does, since that's what
 * they have to put right.
 */
function toldOf(
  ending: Pick<Ending, "cause" | "detail">,
  asleep: boolean = false,
): Told {
  const told =
    (asleep ? TOLD_ASLEEP[ending.cause] : undefined) ?? TOLD[ending.cause];
  const named =
    ending.cause === "no-model" ? noModel(ending.detail ?? "") : null;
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
  asleep: boolean,
): Ending {
  const next = nextOf(cause, waking);
  return {
    cause,
    why: sentence(cause, who, text, waking, place, asleep),
    until,
    // Why it moved is githost's to say, and `why` has said it: its computer said nothing.
    detail:
      cause === "moved" || (causeRow(cause).asked && text === "")
        ? null
        : detailOf(text),
    // An ended session has nothing left to renew: starting the agent begins a fresh one.
    next: next === "renew" && !asleep ? "restart" : next,
  };
}

/** What a session's record says of why it isn't working. */
interface EndingFacts {
  readonly state: string;
  readonly endedWhy: string | null;
  readonly wakeRefused: string | null;
  readonly waitsUntil: number | null;
  /** When githost wakes it again by itself (Session.Val.wakeAgainAt). */
  readonly wakeAgainAt: number | null;
  /** Its budget is spent. */
  readonly exhausted: boolean;
  /** Running, and Claude refused its last turn (Session.View.failedTurn); left out or null for no such thing. */
  readonly failedTurn?:
    | { readonly cause: Cause; readonly why: string }
    | null
    | undefined;
  /** It waits for a place among its owner's agents running at once (Session.View.queued). */
  readonly queued?: boolean | undefined;
  /** Who ended it (or started the session that renewed it), by login; null when none. */
  readonly by: string | null;
  /**
   * Why it isn't working, as stored (Session.stopCause): its end's cause, or its refused wake's.
   * Null while nothing stands against it.
   */
  readonly cause: string | null;
  /** Where it runs (Session.View.place); left out or null where the reader doesn't know. */
  readonly place?: Place | null | undefined;
}

/** The causes for a reason none of the others names: where the words say one that is, it's that. */
const GENERAL: ReadonlySet<Cause> = new Set([
  "wake-refused",
  "start-failed",
  "ended",
]);

/** The cause its runner named (`reported`), unless that's a general one and the words say which. */
const specific = (reported: Cause | null, read: Cause): Cause =>
  reported === null || (GENERAL.has(reported) && !GENERAL.has(read))
    ? read
    : reported;

/**
 * The cause of an end: its runner's (`reported`), or in its `endedWhy`'s words, what whoever ended it
 * said or the runner's text.
 */
function causeOfEnd(why: string, reported: Cause | null): Cause {
  return specific(reported, endInWords(why));
}

function endInWords(why: string): Cause {
  // Asked for, whatever the runner added: "stopped, not confirmed: …", "retired; its folder was kept: …".
  if (/^stopped, not confirmed|^stopped; its runner didn't/.test(why))
    return "stop-unconfirmed";
  if (why === "stopped: its repository was deleted") return "repo-deleted";
  // "stopped by ada" is githostd's, of a stop it was sent.
  if (/^stopped(?:[,;:]| by |$)/.test(why)) return "stopped";
  if (why === "revoked") return "revoked";
  if (why.startsWith("renewed")) return "renewed";
  if (why.startsWith("retired")) return "retired";
  const failed = why.startsWith("failed: ");
  return (
    causeOfText(failed ? why.slice("failed: ".length) : why) ??
    (failed ? "start-failed" : "ended")
  );
}

/** githostd's words for a turn that failed for good, before what failed it. */
const LAST_TURN = /^its last turn failed: ?/;

/**
 * The cause of a refused wake, or of a last turn that failed for good: its runner's (`reported`), or
 * in the runner's words. A turn the model proxy refused for a spent budget waits on funds, whatever the
 * runner called it: funding it wakes it where it stopped (githost#126).
 */
function causeOfRefusal(why: string, reported: Cause | null): Cause {
  const read = refusalInWords(why.replace(/^failed: /, ""));
  return read === "budget" ? read : specific(reported, read);
}

function refusalInWords(text: string): Cause {
  const read = causeOfText(text);
  if (read === "budget" || !LAST_TURN.test(text)) return read ?? "wake-refused";
  switch (causeOfText(text.replace(LAST_TURN, ""))) {
    case "limit":
      return "limit";
    case "no-model":
      return "no-model";
    case "no-key":
      return "no-key";
    case "unanswered":
      return "unanswered";
    default:
      return "turn-refused";
  }
}

/**
 * Why a session isn't working, or null while it is (starting, running with its last turn answered, or asleep with
 * nothing against it). Ended: by its cause. Starting or being woken, with no place yet to run in: that. Asleep: on a spent budget, on its owner's Claude limit until
 * `waitsUntil`, held by its account's limit for the month, which `now` is in, or refused a wake
 * (`wakeRefused`), which githost may be going to try again (`wakeAgainAt`).
 */
function endingOf(f: EndingFacts, now = Date.now()): Ending | null {
  const ending = endingAt.bind(undefined, f.place ?? null);
  if (f.state === "ended") {
    const why = f.endedWhy ?? "";
    const cause = isCause(f.cause) ? f.cause : "ended";
    return ending(
      cause,
      f.by,
      causeRow(cause).asked ? tail(why) : why.replace(/^failed: /, ""),
      null,
      false,
      false,
    );
  }
  if (f.exhausted && f.state !== "running")
    return ending("budget", null, "", null, false, f.state === "asleep");
  if (f.queued === true && (f.state === "starting" || f.state === "asleep"))
    return ending("no-place", null, "", null, true, f.state === "asleep");
  // Up, and nothing begins its next turn: as good as asleep for the same cause, in the same words.
  const failed = f.state === "running" ? (f.failedTurn ?? null) : null;
  if (failed !== null)
    return ending(
      failed.cause,
      null,
      failed.why.replace(LAST_TURN, ""),
      null,
      false,
      true,
    );
  if (f.state !== "asleep") return null;
  if (f.waitsUntil !== null)
    return ending("limit", null, "", f.waitsUntil, true, true);
  if (f.wakeRefused === null) return null;
  const cause = isCause(f.cause) ? f.cause : "wake-refused";
  const text = f.wakeRefused.replace(/^failed: /, "").replace(LAST_TURN, "");
  if (isMonthly(cause))
    return ending(cause, null, text, monthEnd(now), true, true);
  const again = triesAgainAt(cause, f.wakeAgainAt, now);
  return ending(cause, null, text, again, again !== null, true);
}

/**
 * How long past the time its Inbox gave for the next try an agent still counts as waiting for it: the try
 * reaches it within seconds, and says the next. Past this none is coming: what waited was read, say.
 */
const AGAIN_LATE_MS = 60_000;

/** Whether an ending is one githost is about to try again by itself, for a cause that may pass. */
const isTrying = (e: Pick<Ending, "cause" | "next">): boolean =>
  e.next === "wait" && causeRow(e.cause).passes === true;

/** When githost next tries by itself to wake an agent refused for `cause`; null: it won't, or that wouldn't help. */
const triesAgainAt = (
  cause: Cause,
  wakeAgainAt: number | null,
  now: number,
): number | null =>
  causeRow(cause).passes === true &&
  wakeAgainAt !== null &&
  now < wakeAgainAt + AGAIN_LATE_MS
    ? wakeAgainAt
    : null;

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
  return endingOf({
    place,
    state: "ended",
    endedWhy,
    wakeRefused: null,
    waitsUntil: null,
    wakeAgainAt: null,
    exhausted: false,
    by: cause === "renewed" ? (renewedBy ?? endedBy) : endedBy,
    cause,
  });
}

/** What the runner added after an asked-for end's word: "stopped, not confirmed: <this>". */
function tail(why: string): string {
  const at = why.search(/[:;]/);
  return at === -1 ? "" : why.slice(at + 1).trim();
}

export type { Act, Cause, Ending, EndingFacts, Next, Place, Told };
export {
  CAUSES,
  FOLD_AT,
  FOLD_MS,
  MAX_DETAIL,
  cutTo,
  causeOfEnd,
  causeOfRefusal,
  causeOfText,
  causeWords,
  endedOf,
  endingOf,
  AGAIN_LATE_MS,
  isTrying,
  triesAgainAt,
  folds,
  isCause,
  isLack,
  isPlace,
  lacks,
  nextOf,
  placeNoun,
  sentence,
  toldOf,
};
