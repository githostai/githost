// What taking somebody off a computer's list says of the agents they started there (githost#1037), before anyone presses
// (RunnerView's Remove…) and after (runnersPost). They go on, and their person can still give them work, so the question
// names them and offers to stop them too.
import { names } from "./removal.ts";

/** Who came onto the computer on whose right, as its owner's Account keeps it: null where it doesn't know. */
interface On {
  readonly agentId: number;
  readonly letIn: number | null;
}

/** A session on the computer, as its own queue has it. `agent` is "" where the directory has no name for it. */
interface Live {
  readonly agentId: number;
  readonly agent: string;
  readonly state: string;
}

/** What's there of somebody's, as they're taken off. */
interface Theirs {
  /** The agents there on their right, itself left out where it's an agent that's taken off. */
  readonly agents: readonly string[];
  /** How many of those a stop would still stop. */
  readonly stoppable: number;
  /** Agents there that githost doesn't know who started. */
  readonly unknown: readonly string[];
  /** The one taken off is an agent at work there itself. */
  readonly itself: boolean;
}

/** The agents there on `id`'s right, by id: what a stop names. */
function idsOf(on: readonly On[], id: number): number[] {
  return on
    .filter((o) => o.letIn === id && o.agentId !== id)
    .map((o) => o.agentId);
}

function theirsOf(
  on: readonly On[],
  sessions: readonly Live[],
  id: number,
): Theirs {
  const live = sessions.filter((s) => s.state !== "ended");
  const ids = new Set(idsOf(on, id));
  const known = new Set(
    on.filter((o) => o.letIn !== null).map((o) => o.agentId),
  );
  const nameOf = (s: Live): string =>
    s.agent === "" ? "one that's gone" : s.agent;
  const theirs = live.filter((s) => ids.has(s.agentId));
  return {
    agents: theirs.map(nameOf),
    stoppable: theirs.filter((s) => s.state !== "stopping").length,
    unknown: live
      .filter((s) => s.agentId !== id && !known.has(s.agentId))
      .map(nameOf),
    itself: live.some((s) => s.agentId === id),
  };
}

/** An agent's name without its owner's, as the page's rows show it: every agent there is the computer's owner's. */
const short = (login: string): string =>
  login.slice(login.lastIndexOf("/") + 1);

/** The question before somebody comes off the list: what happens to them, then a line for each thing to weigh. */
interface Asked {
  readonly said: string;
  readonly facts: readonly { readonly lead: string; readonly text: string }[];
}

/** `online`: the computer's on, so a stop reaches it now. */
function beforeOff(login: string, theirs: Theirs, online: boolean): Asked {
  const { agents, stoppable, unknown, itself } = theirs;
  const who = short(login);
  const one = agents.length === 1;
  const facts: { lead: string; text: string }[] = [];
  if (agents.length > 0) {
    const here = names(agents.map(short));
    facts.push({
      lead: `Started by ${who} and still here:`,
      text:
        stoppable > 0
          ? `${here}.`
          : `${here}. ${one ? "It's" : "They're"} stopping now.`,
    });
    if (stoppable > 0)
      facts.push(
        {
          lead: `If you leave ${one ? "it" : "them"} running,`,
          text: `${one ? "it goes" : "they go"} on doing what ${who} asks, and can start others here.`,
        },
        online
          ? {
              lead: `If you stop ${one ? "it" : "them"},`,
              text: `${one ? "it pushes its" : "they push their"} work first.`,
            }
          : {
              lead: "This computer is offline,",
              text: `so ${one ? "it" : "they"} can't be stopped from here until it's back.`,
            },
      );
  }
  if (unknown.length > 0)
    facts.push({
      lead: "Also here, and githost doesn't know who started:",
      text: `${names(unknown.map(short))}.`,
    });
  return {
    said: itself
      ? `${who} comes off the list. It's at work here itself, so it can start others beside it until its own session ends.`
      : agents.length === 0
        ? `${who} can't start anything more on this computer.`
        : `${who} can't start agents here anymore.`,
    facts,
  };
}

/** After: they're off the list; `itself`, an agent at work there still, which can go on starting others beside it. */
function offWords(who: string, itself: boolean): string {
  return itself
    ? `${who} is off the list. It's still at work here, under Sessions, below, and can start others until its own session ends.`
    : `${who} can't start agents on this computer anymore.`;
}

/** After: they're off the list, and `stopped` of the agents they started were asked to stop. */
function stoppedWords(who: string, itself: boolean, stopped: number): string {
  const off = offWords(who, itself);
  const started = itself ? "it" : "they";
  if (stopped === 0)
    return `${off} Nothing ${started} started was left to stop.`;
  return stopped === 1
    ? `${off} The agent ${started} started was asked to stop, and pushes its work first. It leaves Sessions once it has stopped.`
    : `${off} The ${String(stopped)} agents ${started} started were asked to stop, and push their work first. Each leaves Sessions once it has stopped.`;
}

export { beforeOff, idsOf, offWords, stoppedWords, theirsOf };
export type { Asked, On, Theirs };
