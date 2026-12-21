// An agent's work as its machine tells it (program#489; crates/githostd/src/follow.rs says each message), as what a
// page that follows it needs: where to go and look (pace.ts says when), which files to mark, and what was said.
//
// A file that changes while an agent runs something wasn't always changed by it: its person may have saved it, or
// another agent there. So every changed file is marked, and the agent's face goes only to one the machine says is
// its own (`by`).
import type { Sight } from "./pace.ts";

/** What the agent, or somebody writing to it, said. */
export interface Said {
  readonly id: string;
  readonly by: "agent" | "other";
  readonly text: string;
  readonly at: number;
}

/** Something it's running, or ran. */
export interface Command {
  readonly id: string;
  readonly text: string;
  /** Its own reason for it. */
  readonly why: string | undefined;
  readonly began: number;
  /** What came back, once it's over. */
  readonly over:
    | { readonly result: string; readonly failed: boolean }
    | undefined;
}

/** What it's doing between things, each since when. */
export interface Now {
  readonly turn: number | undefined;
  readonly thinking: number | undefined;
  readonly waiting: number | undefined;
  /** Writing a call: a command, or what goes in a file. */
  readonly writing: boolean;
}

/** What one message comes to. */
export interface Heard {
  readonly sights: readonly Sight[];
  /** Files that hold something else now, whoever changed them. */
  readonly changed: readonly string[];
  readonly said?: Said | undefined;
  readonly command?: Command | undefined;
  readonly now?: Now | undefined;
  /** More of what it's writing: a command's text, or an edit's, as it comes. */
  readonly more?:
    | {
        readonly id: string;
        readonly text: string;
        /** All of it, in place of what came before. */
        readonly again: boolean;
      }
    | undefined;
  /** Why there's no session to follow just now. */
  readonly away?: string | undefined;
}

const NOTHING: Heard = { sights: [], changed: [] };

const field = (o: unknown, name: string): unknown =>
  typeof o === "object" && o !== null ? Reflect.get(o, name) : undefined;
const text = (o: unknown, name: string): string | undefined => {
  const v = field(o, name);
  return typeof v === "string" ? v : undefined;
};
const number = (o: unknown, name: string): number | undefined => {
  const v = field(o, name);
  return typeof v === "number" ? v : undefined;
};

/** How many of its latest commands are remembered as gone to. */
const KEPT = 50;

export class Follower {
  /** Commands already gone to see. */
  readonly #seen = new Set<string>();

  hear(message: unknown): Heard {
    const away = text(message, "away");
    if (away !== undefined) return { ...NOTHING, away };
    const writing = text(message, "writing");
    if (writing !== undefined)
      return {
        ...NOTHING,
        more: {
          id: writing,
          text: text(message, "more") ?? "",
          again: field(message, "again") === true,
        },
      };
    const now = field(message, "now");
    if (now !== undefined) return this.#now(now);
    const path = text(message, "changed");
    if (path !== undefined) return this.#changed(path, message);
    const id = text(message, "step");
    if (id !== undefined) return this.#step(id, message);
    return NOTHING;
  }

  #now(now: unknown): Heard {
    const writing = field(now, "writing");
    const path = text(writing, "path");
    const id = text(writing, "id");
    const sights: Sight[] = [];
    // It names the file before it reads or changes it, and its face can set off then.
    if (path !== undefined) sights.push({ kind: "look", path });
    // A script is written in the terminal, so that's where to be while it is.
    else if (text(writing, "tool") === "Bash" && id !== undefined)
      this.#run(id, sights);
    return {
      sights,
      changed: [],
      now: {
        turn: number(now, "turn_since"),
        thinking: number(now, "thinking_since"),
        waiting: number(now, "waiting_since"),
        writing: writing !== undefined,
      },
    };
  }

  #run(id: string, sights: Sight[]): void {
    if (this.#seen.has(id)) return;
    this.#seen.add(id);
    if (this.#seen.size > KEPT) {
      const [first] = this.#seen;
      if (first !== undefined) this.#seen.delete(first);
    }
    sights.push({ kind: "run", step: id });
  }

  #changed(path: string, message: unknown): Heard {
    const its = text(message, "by") !== undefined;
    return { sights: its ? [{ kind: "change", path }] : [], changed: [path] };
  }

  #step(id: string, message: unknown): Heard {
    const kind = text(message, "kind");
    const at = number(message, "at") ?? 0;
    const whole = field(message, "whole") === true;
    const past = field(message, "past") === true;
    if (kind === "said" || kind === "told") {
      const said: Said = {
        id,
        by: kind === "said" ? "agent" : "other",
        text: text(message, "text") ?? "",
        at,
      };
      return { ...NOTHING, said };
    }
    const path = text(message, "path");
    const typed = text(message, "command");
    const sights: Sight[] = [];
    if (typed === undefined) {
      // Where it goes to read or change. What it already did before the page came isn't gone to again.
      if (path !== undefined && !(past && whole))
        sights.push({ kind: "look", path });
      return { sights, changed: [] };
    }
    const failed = field(message, "failed") === true;
    if (!(past && whole)) {
      this.#run(id, sights);
      if (whole) sights.push({ kind: "ran", step: id, failed });
    }
    return {
      sights,
      changed: [],
      command: {
        id,
        text: typed,
        why: text(message, "why"),
        began: number(message, "began") ?? at,
        over: whole
          ? { result: text(message, "result") ?? "", failed }
          : undefined,
      },
    };
  }
}
