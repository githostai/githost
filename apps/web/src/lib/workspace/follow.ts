// An agent's work as its machine tells it (program#489; crates/githostd/src/follow.rs says each message), as what a
// page that follows it needs: where to go and look (pace.ts says when), which files to mark, and what was said.
//
// A file that changes while an agent runs something wasn't always changed by it: its person may have saved it, or
// another agent there. So every changed file is marked, and the agent's face goes to one only with good reason:
// its own edit names the file, or the command it was running does.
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
}

/** What one message comes to. */
export interface Heard {
  readonly sights: readonly Sight[];
  /** Files that hold something else now, whoever changed them. */
  readonly changed: readonly string[];
  readonly said?: Said | undefined;
  readonly command?: Command | undefined;
  readonly now?: Now | undefined;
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

/** Whether a command's text names the file: its name alone, as a whole word, however it's reached. */
export function names(command: string, path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  for (
    let i = command.indexOf(name);
    i >= 0;
    i = command.indexOf(name, i + 1)
  ) {
    const before = command[i - 1] ?? " ";
    const after = command.slice(i + name.length, i + name.length + 2);
    // `day.ts` isn't named by `birthday.ts` or `day.tsx`, and is by `src/day.ts` and `day.ts.` ending a sentence.
    if (!/[\w.-]/.test(before) && !/^(?:[\w-]|\.\w)/.test(after)) return true;
  }
  return false;
}

/** How many of its latest steps are kept, to tell whose a change is. */
const KEPT = 50;

export class Follower {
  /** The file an edit names, or a command's text, by the step's id. */
  readonly #steps = new Map<
    string,
    { readonly path: string } | { readonly command: string }
  >();
  /** Commands already gone to see. */
  readonly #seen = new Set<string>();

  hear(message: unknown): Heard {
    const away = text(message, "away");
    if (away !== undefined) return { ...NOTHING, away };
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
      },
    };
  }

  #run(id: string, sights: Sight[]): void {
    if (this.#seen.has(id)) return;
    this.#seen.add(id);
    sights.push({ kind: "run", step: id });
  }

  #changed(path: string, message: unknown): Heard {
    const during = field(message, "during");
    const its = (Array.isArray(during) ? during : []).some((id: unknown) => {
      const step = typeof id === "string" ? this.#steps.get(id) : undefined;
      if (step === undefined) return false;
      return "path" in step ? step.path === path : names(step.command, path);
    });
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
    if (typed !== undefined) this.#keep(id, { command: typed });
    else if (kind === "edit" && path !== undefined) this.#keep(id, { path });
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

  #keep(id: string, step: { path: string } | { command: string }): void {
    this.#steps.set(id, step);
    if (this.#steps.size > KEPT) {
      const [first] = this.#steps.keys();
      if (first !== undefined) {
        this.#steps.delete(first);
        this.#seen.delete(first);
      }
    }
  }
}
