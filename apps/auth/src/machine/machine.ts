// The machine aspect's types: a person's own machine that their agents run on, connected through
// githost's plugin with no runner, and the person's answer for what leaves it (requirements §7).
// The session such an agent runs is the session aspect's (a Session whose runner is
// `machine:<id>`); this aspect keeps which machine, and whether its transcript may come up.
import type { Place } from "../session/ending.ts";

/** What the person said about a machine's transcripts: up to githost, kept on it, or not yet asked. */
type MachineAnswer = "githost" | "machine" | "unasked";

/** A machine as the plugin names it: a stable id it keeps, and the name a person knows it by. */
interface MachineRef {
  readonly id: string;
  readonly name: string;
}

/** An agent that was at work on a machine, and when it last was, to USED_EVERY. */
interface MachineUse {
  readonly agentId: number;
  readonly at: number;
}

/** A person's machine, as their own object keeps it. */
type MachineVal = {
  readonly machineId: string;
  readonly name: string;
  /** What it calls itself, where its person gave it another name; null where that's its name. */
  readonly callsItself: string | null;
  readonly answer: MachineAnswer;
  /**
   * With `githost`: what was said before the yes goes too, including while the answer was no. Off,
   * a yes sends what's said from then on (githost/githost#479). Always false with another answer.
   */
  readonly earlier: boolean;
  /**
   * With `githost`: the pictures an agent looks at go too (githost/githost#764). False for a yes given
   * before the question named them. Always false with another answer.
   */
  readonly pictures: boolean;
  /** With `githost`: what its subagents do goes too (githost/githost#612), as `pictures` does. */
  readonly subagents: boolean;
  /** When one of their agents first connected from it: it's kept from then, and asked about. */
  readonly askedAt: number;
  readonly answeredAt: number | null;
  /** Which of their agents were at work there, the latest first, at most MAX_USED: each once, whenever it was. */
  readonly used: readonly MachineUse[];
  /** Whether `used` has every one there's been: not for a machine kept before githost kept them, nor past MAX_USED. */
  readonly usedAll: boolean;
};

/** An agent's session on a machine, as its own object keeps it. */
type MachineSession = {
  readonly session: string;
  readonly machineId: string;
  readonly name: string;
  /** What that person calls it, which is told to them alone; null where they gave it no name (githost/githost#928). */
  readonly called: string | null;
  readonly transcripts: MachineAnswer;
  /** Whose machine it is, so who answers for it (askedOf). */
  readonly askedId: number;
};

/** POST /session/machine: the agent itself, from the plugin, as a session starts on a machine. */
interface MachineBeginBody {
  /** Claude Code's own session id: a resumed conversation names the same one, and is the same run. */
  readonly nativeId: string;
  readonly machine: MachineRef;
}

/** POST /session/machine/back: the same, at a turn's end in a window the agent isn't live in. */
interface MachineBackBody extends MachineBeginBody {
  /**
   * How long ago its person last typed in that window, ms: null when they haven't. How long and not when,
   * as the computer's clock isn't githost's.
   */
  readonly typedAgo: number | null;
}

/** What holds an agent whose window it left: where, in what state, and since when (githost#725). */
interface MachineHeld {
  /** Null where githost doesn't say. */
  readonly place: Place | null;
  readonly state: string;
  readonly since: number;
}

/** POST /session/machine/back's answer: begun again here, or still held elsewhere, and by what. */
type MachineBack =
  | ({ readonly back: true } & MachineBegun)
  | {
      readonly back: false;
      readonly held: MachineHeld;
      /** Who ended this window's own session on githost: it stays left until its person types there. */
      readonly endedBy: number | null;
    };

/** Its answer: the run, and whether its transcript may go up now, and from where. */
interface MachineBegun {
  readonly session: string;
  readonly transcripts: MachineAnswer;
  /** With `githost`: what the conversation held before the yes may go too (MachineVal's). */
  readonly earlier: boolean;
  /** With `githost`: the pictures looked at from here on may go too (MachineVal's). */
  readonly pictures: boolean;
  /** With `githost`: what subagents started from here on do may go too (MachineVal's). */
  readonly subagents: boolean;
  /** With `githost`: which yes it is (MachineAsked's), for the plugin to name with what it sends. */
  readonly yes: string | undefined;
  /** The live run for this conversation was found, or its own run taken back, not started. */
  readonly again: boolean;
  /**
   * The generation at which the run became the agent's live one (githost#315): its window's takes
   * carry it, and a window whose generation is older hears it has moved.
   */
  readonly live: number;
}

/** POST /session/machine/end: the plugin's session ended (`ended`), or it went away (`away`). */
interface MachineEndBody {
  readonly session: string;
  readonly how: "ended" | "away";
}

/** POST /machines/ask, at the person's object: their answer for a machine one of their agents ran on. */
interface MachineAskBody {
  readonly machine: MachineRef;
  /** Only reads the answer. Without it an agent is on the machine now, so one that isn't kept is kept and asked about. */
  readonly look?: true | undefined;
  /** The agent asking is at work on the machine now: kept as when it was last used, and by which. */
  readonly atWork?: true | undefined;
  /**
   * Which machine their yes for this agent alone is about, by when it was kept: while that's the one kept, only
   * read. One they removed since is kept anew, and that yes is `over`.
   */
  readonly chosenAt?: number | undefined;
}

interface MachineAsked {
  readonly answer: MachineAnswer;
  /** MachineVal's. */
  readonly earlier: boolean;
  /** MachineVal's. */
  readonly pictures: boolean;
  /** MachineVal's. */
  readonly subagents: boolean;
  /**
   * With `githost`: which yes this is. It stays the same for as long as that yes stands, and any other
   * answer in between makes the next yes another (githost/githost#657), as taking back pictures or subagents does.
   * Undefined with another answer.
   */
  readonly yes: string | undefined;
  /** When the machine was first kept, or kept anew after its person removed it; undefined where it isn't kept. */
  readonly askedAt?: number | undefined;
  /** What they call it, null for no name of their own. Undefined: it isn't kept, or their object didn't say. */
  readonly called?: string | null | undefined;
  /** The yes `chosenAt` names was about a machine they've removed since. */
  readonly over?: true | undefined;
}

/** PUT /machines/:id: the person's answer. */
interface MachineAnswerBody {
  readonly answer: "githost" | "machine";
  /** With `githost`: also send what was said before (MachineVal's). Absent is false. */
  readonly earlier: boolean;
  /** With `githost`: also send the pictures looked at from now on (MachineVal's). Absent is false. */
  readonly pictures: boolean;
  /** With `githost`: also send what subagents started from now on do (MachineVal's). Absent is false. */
  readonly subagents: boolean;
}

/**
 * A machine one of the agent's kept sessions ran on, as the person asked about it sees it on the
 * agent's page: their answer as its sessions last had it, and their choice for this agent alone.
 */
type MachineChoice = {
  readonly machineId: string;
  readonly name: string;
  readonly transcripts: MachineAnswer;
  /** Their answer for this agent alone, in place of the machine's; null where they gave none. */
  readonly choice: "githost" | "machine" | null;
  /** With a `githost` choice: what was said before it goes too (MachineVal's). */
  readonly earlier: boolean;
  /** With a `githost` choice: the pictures it looks at there go too (MachineVal's). */
  readonly pictures: boolean;
  /** With a `githost` choice: what its subagents do there goes too (MachineVal's). */
  readonly subagents: boolean;
};

/** GET /machine-choices, at an agent's object: the machines the caller answers for there. */
interface MachineChoices {
  readonly machines: readonly MachineChoice[];
}

/** PUT /machine-choices/:id: the answer for this agent alone, or null to follow the machine's. */
interface MachineChoiceBody {
  readonly answer: "githost" | "machine" | null;
  /** With `githost`: also send what was said before (MachineVal's). Absent is false. */
  readonly earlier: boolean;
  /** With `githost`: also send the pictures looked at from now on (MachineVal's). Absent is false. */
  readonly pictures: boolean;
  /** With `githost`: also send what subagents started from now on do (MachineVal's). Absent is false. */
  readonly subagents: boolean;
}

/** GET /machines: the person's machines, those still waiting for their answer first. */
interface MachineList {
  readonly machines: readonly MachineVal[];
}

/** A machine id: what the plugin makes (a UUID), or anything as plain. */
const MACHINE_ID = /^[A-Za-z0-9-]{8,64}$/;
/** A machine's name, as a person reads it: its host name, cut to this. */
const MAX_NAME = 100;
/** Claude Code's session ids are UUIDs; anything as plain and as short is taken. */
const NATIVE_ID = /^[A-Za-z0-9-]{8,64}$/;
/** The runner a machine's session names. */
const RUNNER_PREFIX = "machine:";
/** An agent at work asks at every message, so when a machine was last used is kept this often, ms. */
const USED_EVERY = 15 * 60_000;
/**
 * The agents a machine keeps as used there (about 4 KB): past it, the one that was there longest ago goes. More than anybody
 * runs at once on one computer, or each let go would be written again at its next message.
 */
const MAX_USED = 100;
/** Machines one person keeps; past it, the oldest unasked goes, else the oldest. */
const MAX_MACHINES = 100;

const ANSWERS: readonly MachineAnswer[] = ["githost", "machine", "unasked"];

function isAnswer(value: unknown): value is MachineAnswer {
  return (
    typeof value === "string" && (ANSWERS as readonly string[]).includes(value)
  );
}

/** The runner a session on this machine names. */
function runnerOf(machineId: string): string {
  return RUNNER_PREFIX + machineId;
}

/** Is this the runner of a session on a person's own machine, started by its agent through the plugin? */
function onMachine(runner: string): boolean {
  return runner.startsWith(RUNNER_PREFIX);
}

export type {
  MachineAnswer as Answer,
  MachineRef as Ref,
  MachineVal as Val,
  MachineSession as Session,
  MachineBack as Back,
  MachineHeld as Held,
  MachineBackBody as BackBody,
  MachineBeginBody as BeginBody,
  MachineBegun as Begun,
  MachineEndBody as EndBody,
  MachineAskBody as AskBody,
  MachineAsked as Asked,
  MachineAnswerBody as AnswerBody,
  MachineList as List,
  MachineUse as Use,
  MachineChoice as Choice,
  MachineChoices as Choices,
  MachineChoiceBody as ChoiceBody,
};
export {
  RUNNER_PREFIX,
  MACHINE_ID,
  MAX_MACHINES,
  MAX_USED,
  USED_EVERY,
  MAX_NAME,
  NATIVE_ID,
  isAnswer,
  onMachine,
  runnerOf,
};
