// The timer aspect's types: the timers an agent set itself in Claude Code, kept by agent so that one due while
// it sleeps, or after a renewal, is still said (githost/githost#861).

/** Claude Code holds at most 50 at once. */
const MAX_TIMERS = 50;
/** A timer's words at most: they go in a message, whose text is at most 16 KB with what's said before them. */
const MAX_WORDS = 12_000;
/** How long an agent that has just woken has to say which timers it holds, before a due one is said to it. */
const GRACE_MS = 2 * 60_000;

/** A timer as Claude Code lists it. */
interface TimerListed {
  readonly id: string;
  /** What it's set to say. */
  readonly words: string;
  readonly cron: string;
  /** The schedule in words. */
  readonly every: string;
  readonly repeats: boolean;
  readonly dueAt: number;
}

/**
 * One as the plugin says it. Without its words, it's one githost has them of, by its id or the id it had (`was`),
 * so nothing said in the conversation is sent for it to go on.
 */
interface TimerSaid extends Omit<TimerListed, "words"> {
  readonly words: string | null;
  readonly was: string | null;
}

interface TimerVal extends TimerListed {
  readonly setAt: number;
  readonly process: string;
  /** That process has it still: its session hasn't slept or ended since it said so. */
  readonly held: boolean;
  /** githost has said the round at dueAt. */
  readonly said: boolean;
  /** A round githost said may be unread: no turn has been answered since. */
  readonly waits: boolean;
}

/** PUT /timers: what one Claude Code process holds now. */
interface TimerSyncBody {
  /** Which process says so, by a name of its own. */
  readonly process: string;
  /**
   * The window's generation, as begin_session gave it; null in a session a runner started, whose token says which
   * it is. Only the agent's live one is heard (githost#315).
   */
  readonly live: number | null;
  /**
   * On a person's computer or in their codespace, that Claude Code says no data rule covers the conversation, which
   * the words come from: none are taken without it. githost's own machines aren't asked: the conversation is kept there anyway.
   */
  readonly noRule: boolean;
  readonly timers: readonly TimerSaid[];
  /** The ones the agent deleted, and those put back under another id. */
  readonly gone: readonly string[];
}

/** The next of an agent's timers, for whoever may read its sessions. */
interface TimerNext {
  readonly dueAt: number;
  /**
   * What it's to say, cut to a line's worth; null to whoever sees the session and not its conversation, which the
   * words are from.
   */
  readonly words: string | null;
  readonly repeats: boolean;
  /** The schedule in words: "Every hour". */
  readonly every: string;
  /** Whether githost wakes the agent for it: not in a window on a person's computer, nor with no session. */
  readonly wakes: boolean;
  /** How many others it has. */
  readonly more: number;
}

interface TimerSynced {
  /** The agent isn't live there: nothing was kept, and the timers it holds are to go. */
  readonly moved: boolean;
  /** What the agent set and its Claude Code has lost: to be set there again. */
  readonly restore: readonly TimerListed[];
  /** The ids githost didn't keep: too long, or one too many. */
  readonly refused: readonly string[];
  /** Whether githost can wake the agent: not in a window on a person's own computer. */
  readonly wakes: boolean;
}

export type {
  TimerListed as Listed,
  TimerSaid as Said,
  TimerNext as Next,
  TimerVal as Val,
  TimerSyncBody as SyncBody,
  TimerSynced as Synced,
};
export { GRACE_MS, MAX_TIMERS, MAX_WORDS };
