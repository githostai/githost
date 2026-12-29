// Why an agent can't act, or why its session isn't working: one table of causes. Each cause is a row,
// and what it implies is a property of that row, so no reader keeps a list of its own: auth's endings
// (apps/auth/src/session/ending.ts), the pages, REST and MCP read the cause by its name, and the audit
// log's `AuditWhy` takes the rows marked audited.
//
// The names are githost's, never a vendor's: a runner maps its harness's own signals at its edge. A
// cause names what happened, not who made the software it happened in.

/** GitHub's run conclusion a cause ends a run with; null while it only waits (a status, not an end). */
type CauseConclusion = "cancelled" | "failure" | null;

/**
 * Whose move a stop is (githost#157), so that a person's Home says what's theirs and leaves the rest:
 * - `person`: only a person can put it right, such as a sign-in or a limit of theirs.
 * - `maker`: the agent that made it can, and is told, while it can act itself; otherwise the person's.
 * - `nobody`: it goes on by itself. Where the stop should say until when and doesn't, it's the person's.
 * - `none`: somebody asked for it, so it's never counted.
 */
type CauseMove = "person" | "maker" | "nobody" | "none";

/** The one act a person sees beside the reason. */
type CauseNext = "restart" | "renew" | "fund" | "wait" | "none";

interface CauseRow {
  /** Someone asked for it (a stop, a retire, a renewal): it's never folded with others, and has no fix. */
  readonly asked: boolean;
  /** The act beside it when githost isn't waking it itself; "wait" is the waking case's, set by the reader. */
  readonly next: Exclude<CauseNext, "wait">;
  /** The conclusion of a run it ends. */
  readonly conclusion: CauseConclusion;
  /** It's a reason the audit log records an authority change for (`AuditWhy`). */
  readonly audited: boolean;
  /** Whose move it is. */
  readonly move: CauseMove;
  /**
   * A message to the agent wakes it and is taken up (githost#200): githost, or the message itself,
   * carries it on. False where a message waits for someone's act or for time to pass.
   */
  readonly messageWakes?: true;
  /**
   * Its session was given what waited, and tried again, and never took it: only something newer than
   * that wakes it, or a person starting it. Whoever answers for it was told once and decides; what waited
   * is kept for its next start. Without this, the same words would start it again and again.
   */
  readonly needsNews?: true;
  /**
   * It lacks what it calls its provider with. Asleep, it goes on by itself once it has one that works
   * (githost#744); ended, someone starts it again.
   */
  readonly onceGiven?: true;
  /**
   * It may pass, and trying again is all it takes. While githost is going to (Session.wakeAgainAt), the agent
   * is waiting: nobody is asked to do anything until githost has given up.
   */
  readonly passes?: true;
}

const asked: CauseRow = {
  asked: true,
  next: "none",
  conclusion: "cancelled",
  audited: false,
  move: "none",
};
const failed: CauseRow = {
  asked: false,
  next: "restart",
  conclusion: "failure",
  audited: false,
  move: "maker",
};
const waits: CauseRow = {
  asked: false,
  next: "restart",
  conclusion: null,
  audited: false,
  move: "maker",
};

/** The causes, each with its properties. A new cause is a row here, and nowhere else. */
const CAUSE_TABLE = {
  /** Stopped by someone: its session, or the agent and so its session. */
  stopped: asked,
  /** Stopped, but its machine never confirmed the stop. */
  "stop-unconfirmed": asked,
  /** The repository it worked in was deleted: a restore brings it back (githost#628). */
  "repo-deleted": asked,
  /** The agent was retired. */
  retired: { ...asked, audited: true },
  /** Its access was revoked. */
  revoked: asked,
  /** Its person closed it on their own machine: nothing went wrong, and nobody stopped the agent. */
  closed: asked,
  /** Ended for a fresh session in its place. */
  renewed: asked,
  /**
   * Its person opened the agent in another window, or typed in one it had left: it went on there,
   * and this window's conversation can bring it back (githost#315). Nothing went wrong.
   */
  moved: asked,
  /** The budget it draws on is spent: it waits for funds, and funding it goes on where it stopped. */
  budget: { ...waits, next: "fund", audited: true },
  /** Its provider's usage or rate limit: asleep until it resets (`until`). */
  limit: { ...waits, move: "nobody" },
  /** Its machine stopped answering, or lost its session (a replaced machine). */
  "machine-lost": { ...failed, passes: true },
  /** The computer it was on was taken off githost: its folder and conversation stay there. */
  "computer-removed": failed,
  /**
   * The codespace it was in was deleted, as its person chose or had set, and its folder and conversation went with it
   * (githost#860): nothing failed.
   */
  "codespace-deleted": asked,
  /**
   * Its machine stopped in the middle of its turn; its session is kept, asleep, and githost wakes it to
   * carry on, until it's stopped three times in a row.
   */
  "machine-stopped": { ...waits, messageWakes: true },
  /** It couldn't fetch a repository it works from. */
  "fetch-failed": failed,
  /** Its role's guide couldn't be read. */
  "role-unread": { ...failed, passes: true },
  /** No machine was free to run it. */
  "no-machine": { ...failed, passes: true },
  /** Its owner's machine minutes for the month are used up: the month turned, or a plan with more, it goes on. */
  "machine-minutes": { ...waits, move: "person" },
  /** Its account's cloud machines reached their monthly limit: raised, or the month turned, it goes on. */
  "machine-limit": { ...waits, move: "person" },
  /** As many of its owner's agents are running as may at once: it starts when one of them finishes. */
  "no-place": { ...waits, move: "nobody" },
  /**
   * Somebody started it before there was anything to run it on: no key, computer or codespace (githost#870). It has no
   * session yet, and starts by itself once there is one, which is a person's to set up (githost#1194).
   */
  "no-way-to-run": { ...waits, move: "person" },
  /** No machine ever took its start. */
  "never-taken": { ...failed, move: "person" },
  /**
   * It waited for its person's computer, and wasn't wanted any more when that was back: its issue was closed, say
   * (githost#1156). It never ran, and nothing went wrong.
   */
  "called-off": asked,
  /** Its machine has no working credential for its model provider. */
  credential: { ...failed, move: "person", onceGiven: true },
  /**
   * Its provider refused the key it was given, as it started or in the middle of its work: a new one is saved
   * first, or it fails the same way again. Asleep, it goes on once there is one.
   */
  "key-refused": { ...failed, move: "person", onceGiven: true },
  /**
   * Its provider refused the sign-in its person saved for Remote Control, which it runs on in githost's own
   * container. Only that person saves another, in their own settings; asleep, it goes on once there is one.
   */
  "sign-in-refused": { ...failed, move: "person", onceGiven: true },
  /** Its machine's disk is full. */
  "disk-full": { ...failed, move: "person" },
  /** The secrets chosen for it couldn't be read as its machine started, so it didn't start without them. */
  "secrets-unread": { ...failed, passes: true },
  /** Its saved memory couldn't be restored or saved. */
  "memory-failed": { ...failed, passes: true },
  /** Its provider refused its last turn for good. */
  "turn-refused": waits,
  /** It was started or woken, and again by its runner, and never began on what it was told: started again, it's told it again. */
  unanswered: { ...waits, messageWakes: true, needsNews: true },
  /** There's no model by the name it was started with, or none it can use: it's started again on another. */
  "no-model": waits,
  /**
   * Its session came up without githost's plugin, which is what keeps it to its budget on a person's own computer, so
   * the computer won't wake it (githost#468). The same session would come up the same way: a fresh one has the plugin.
   * A computer with no plugin at all says so in its own words, as `wake-refused`: a fresh session there is refused too.
   */
  "no-plugin": { ...waits, next: "renew" },
  /**
   * Its session never got to githost's tools there, though its runner launched it again (githost#1009): it can't work, and
   * another session there would be the same until somebody puts that machine right. A message has it try once more, which
   * works where the machine was only slow.
   */
  "no-githost": { ...waits, move: "person", messageWakes: true },
  /**
   * Claude Code where it runs couldn't reach githost, though its computer could, so what it was told never got to
   * its model: githost wakes it to be told again, and stops after a few times in a row (GITHOST_AWAY). A firewall
   * or a proxy that only Claude Code meets does this.
   */
  "githost-away": { ...waits, messageWakes: true },
  /** There's no Claude secret it can use, removed or not chosen for it: asleep, it goes on once there is. */
  "no-key": { ...waits, move: "person", onceGiven: true },
  /** Its provider failed, its own retries included: nobody's doing here, and its next message wakes it. */
  "provider-away": { ...waits, messageWakes: true },
  /** The program that runs it stopped without being asked to; its session is kept, asleep. */
  "harness-failed": { ...waits, messageWakes: true },
  /**
   * githost couldn't be asked about its goal as its turn ended, several times in a row (GOAL_UNASKED), so it
   * isn't woken to ask again. Nothing it did failed: a message starts a turn, whose end asks.
   */
  "goal-unasked": { ...waits, messageWakes: true },
  /**
   * A command it left running after its turn was stopped, having had as long as one may, and again after githost
   * woke it to say so (COMMAND_STOPPED). It was waiting for that command to end, so nothing else would wake it.
   */
  "command-stopped": { ...waits, messageWakes: true },
  /**
   * Somebody took it over while it slept, and may not start agents on the machine it sleeps on: its session is
   * stopped, then it's started where they may (githost#835).
   */
  "not-theirs": { ...waits, move: "person" },
  /** Its machine refused to wake it, for a reason none of the above names. */
  "wake-refused": failed,
  /** Its start failed, for a reason none of the above names. */
  "start-failed": failed,
  /** It ended on its machine, unasked, for a reason none of the above names. */
  ended: failed,
} as const satisfies Record<string, CauseRow>;

type Cause = keyof typeof CAUSE_TABLE;

/** The causes the audit log records an authority change for: `AuditWhy`'s share of this table. */
type AuditedCause = {
  [C in Cause]: (typeof CAUSE_TABLE)[C]["audited"] extends true ? C : never;
}[Cause];

const CAUSES = Object.keys(CAUSE_TABLE) as readonly Cause[];

const isCause = (v: unknown): v is Cause =>
  typeof v === "string" && Object.hasOwn(CAUSE_TABLE, v);

/** A cause's row. */
const causeRow = (cause: Cause): CauseRow => CAUSE_TABLE[cause];

/**
 * A cause as a runner says it, at the edge: a key of this table, or null. One this table doesn't have
 * yet (a runner newer than githost) is logged and read as none, so the move it came with is never
 * refused for it: its words still say why.
 */
function causeOfWire(v: unknown): Cause | null {
  if (v === undefined || v === null) return null;
  if (isCause(v)) return v;
  console.warn(
    "causes: a cause this table doesn't have",
    (typeof v === "string" ? v : JSON.stringify(v)).slice(0, 40),
  );
  return null;
}

/**
 * What holds an agent's start on a person's or an organization's machine (auth's MachineAsk): why, and what's said of it
 * to whoever writes to the agent, `on` being what the machine shows as.
 */
const HELD_ON_PERSON = {
  "codespace-stopped": (on: string) =>
    `is in ${on}, which its person stopped: it reads this when they start it again`,
  "codespace-sign-in": (on: string) =>
    `is in ${on}, where nobody is signed in to Claude: it reads this once its person signs in there`,
  "codespace-runner": (on: string) =>
    `is in ${on}, where agents can't run until its person allows it: it reads this then`,
  "codespace-limit": (on: string) =>
    `is in ${on}, which can't start until a limit on its person's cloud machines lifts: it reads this after that`,
  "computer-offline": (on: string) =>
    `is on ${on}, which is offline: it reads this once that's back`,
  "computer-claude-missing": (on: string) =>
    `is on ${on}, where Claude Code is missing, too old or won't start: it reads this once that's put right`,
  "computer-not-trusted": (on: string) =>
    `is on ${on}, where Claude Code doesn't trust the agents' folder yet: it reads this once it does`,
  "computer-signing-in": (on: string) =>
    `is on ${on}, where a sign-in to Claude is under way: it reads this once that's done`,
  "codespace-setup": (on: string) =>
    `is in ${on}, which is still being set up: it reads this once that's done`,
  // Why it's shut is its person's to know, and this is said to whoever writes.
  "codespace-shut": (on: string) =>
    `is in ${on}, which is shut: it reads this if it opens again`,
  "codespace-full": (on: string) =>
    `is waiting for room in ${on}: it reads this when an agent there finishes or has rested for a while`,
  "computer-full": (on: string) =>
    `is waiting for room on ${on}: it reads this when an agent there finishes or has rested for a while`,
} as const satisfies Record<string, (on: string) => string>;

type HeldOnPerson = keyof typeof HELD_ON_PERSON;

const isHeldOnPerson = (v: string): v is HeldOnPerson =>
  Object.hasOwn(HELD_ON_PERSON, v);

/** Claude Code has a question open in the agent's session: what's sent waits behind it (githost#760). */
const QUESTION_OPEN = "question-open";

/**
 * Its session is over with none after it, so only the words of whoever may start it do (githost#1144). Its Inbox says so
 * to anyone else; those it answers to are told nothing, or of its budget where that's spent as well, or, where it ended
 * by itself, as when its window was closed, that no message starts it.
 */
const NOT_RUNNING = "not-running";
const NOT_RUNNING_SPENT = "not-running-budget";
const NOT_RUNNING_START = "not-running-start";

/** The kind that's no question: nobody is signed in to Claude on the agent's computer (session-asking.ts). */
const SIGN_IN = "sign-in";

/**
 * Why a message to an agent waits, said to whoever wrote it (githost#200), after the agent's name:
 * "is out of budget: it reads this once it's funded". A cause where a message wakes it says nothing.
 * `on`: the codespace or computer it's held on, for one of HELD_ON_PERSON; for QUESTION_OPEN, the kind of
 * question, said only to who may answer it.
 */
function waitWords(cause: string, on?: string): string | undefined {
  if (cause === QUESTION_OPEN && on === SIGN_IN)
    return "can't answer until you sign in to Claude on its computer";
  if (cause === QUESTION_OPEN)
    return on === undefined
      ? "is waiting for its person to answer a question: it reads this after that"
      : (on === "permission prompt"
          ? "is asking for your permission"
          : "has a question open for you") +
          ": it reads this once you've answered";
  if (cause === NOT_RUNNING)
    return "isn't running, and a message from you doesn't start it: it reads this only once its person, or an agent above it, starts it again. Ask one of them, or do without it";
  if (isHeldOnPerson(cause))
    return HELD_ON_PERSON[cause](
      on ?? (cause.startsWith("computer-") ? "a computer" : "a codespace"),
    );
  if (!isCause(cause))
    return "isn't running: it reads this when it's started again";
  const row = causeRow(cause);
  if (row.messageWakes === true) return undefined;
  if (row.next === "fund")
    return "is out of budget: it reads this once it's funded";
  if (row.next === "renew")
    return "needs a fresh session: it reads this once it's renewed";
  switch (cause) {
    case "limit":
    case "machine-limit":
    case "machine-minutes":
      return "is waiting for a usage limit to reset: it reads this then";
    case "no-place":
      return "is waiting for a place to run: it reads this when another of its owner's agents finishes";
    case "retired":
      return "is retired: this goes to whoever it answered to";
    case "revoked":
      return "is revoked: nobody reads this";
    case "machine-lost":
      return "is on a computer that isn't answering: it reads this once that's back, or when it's started somewhere else";
    default:
      return row.asked
        ? "is stopped: it reads this when it's started again"
        : "isn't running: it reads this when it's started again";
  }
}

/**
 * What a session's turn ended without, where nothing else cut it off: its plugin asks githost whether an agent
 * short of its goal should go on, and couldn't (githost#777). Said by a runner's queue as how its turn was cut
 * off. auth wakes only an agent still working on a goal for it, and githostd says nothing of it to the agent,
 * whose plugin asks again (crates/githostd/src/runner.rs GOAL_UNASKED).
 */
const GOAL_UNASKED =
  "githost couldn't be asked about its goal as its last turn ended";

/**
 * How a runner's queue says a session slept with what it was told kept from its model, as Claude Code there couldn't
 * reach githost (githost#1009). auth wakes it, whatever its goal, and githostd gives it the words again
 * (crates/githostd/src/runner.rs GITHOST_AWAY).
 */
const GITHOST_AWAY = "Claude Code on its computer couldn't reach githost";

/**
 * How a runner's queue says a session slept with a command it had left running, which was stopped with it for having
 * had as long as one may (githost/program#474). githostd reads these words, and tells the agent which command it was
 * (crates/githostd/src/runner.rs COMMAND_STOPPED).
 */
const COMMAND_STOPPED =
  "a command it left running was stopped, having had as long as one may";

/** Why an agent isn't reading what's addressed to it, as `send` says it: a cause, and what follows its name. */
interface AgentWaits {
  readonly why: "stopped" | "retired" | "revoked";
  readonly words: string;
}

/**
 * Why an agent a comment mentions won't read it, as the directory has it (githost#200). Retired comes
 * first: that's for good, whatever else it was. What changes as it works, such as its budget, isn't there.
 */
function agentWaits(a: {
  readonly retired: boolean;
  readonly revoked: boolean;
  readonly stopped: boolean;
}): AgentWaits | undefined {
  const why = a.retired
    ? "retired"
    : a.revoked
      ? "revoked"
      : a.stopped
        ? "stopped"
        : undefined;
  const words = why === undefined ? undefined : waitWords(why);
  return why === undefined || words === undefined ? undefined : { why, words };
}

export type {
  AgentWaits,
  AuditedCause,
  Cause,
  CauseConclusion,
  CauseMove,
  CauseNext,
  CauseRow,
  HeldOnPerson,
};
export {
  CAUSES,
  COMMAND_STOPPED,
  GITHOST_AWAY,
  GOAL_UNASKED,
  agentWaits,
  NOT_RUNNING,
  NOT_RUNNING_SPENT,
  NOT_RUNNING_START,
  QUESTION_OPEN,
  causeOfWire,
  causeRow,
  isCause,
  waitWords,
};
