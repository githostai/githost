// An agent's work as its machine tells it (program#489; crates/githostd/src/follow.rs says each message), as what a
// page that follows it needs: where to go and look (pace.ts says when), which files to mark, and what was said.
//
// A file that changes while an agent runs something wasn't always changed by it: its person may have saved it, or
// another agent there. So every changed file is marked, and the agent's face goes only to one the machine says is
// its own (`by`).
import { type Picture, picturesOf, wordsTold } from "@githost/lib/transcript";
import type { Sight } from "./pace.ts";

/** What the agent, or somebody writing to it, said. */
export interface Said {
  readonly id: string;
  readonly by: "agent" | "other";
  readonly text: string;
  readonly at: number;
  /** What it looked at just before it said this, and the session githost keeps them by. */
  readonly pictures: readonly Picture[];
  readonly session: string | undefined;
  /** It read a picture's file before saying this, and its machine doesn't say which picture (one not updated). */
  readonly untold: boolean;
}

/** Something it's running, or ran. */
export interface Command {
  readonly id: string;
  readonly text: string;
  /** Its own reason for it. */
  readonly why: string | undefined;
  readonly began: number;
  /** How long it had run when this was said, by the machine's clock, which needn't agree with the page's. */
  readonly ranFor: number;
  /** What came back, once it's over. */
  readonly over:
    | { readonly result: string; readonly failed: boolean }
    | undefined;
}

/** What it's doing between things, each since when. */
export interface Now {
  readonly turn: number | undefined;
  /** Claude Code has a question open for its person, such as whether it may run a command. Nothing goes on until then. */
  readonly asking: boolean;
  readonly thinking: number | undefined;
  /** Waiting on its model: a request has gone, and none of the answer has come yet. */
  readonly waiting: number | undefined;
  /** Writing a call: its tool, and the file once that's known. */
  readonly writing:
    | { readonly tool: string | undefined; readonly path: string | undefined }
    | undefined;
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
  /** Where the agent's folder is on its machine, which the tree starts at. */
  readonly folder?: string | undefined;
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

/** The files Claude Code shows its model as pictures. */
const PICTURE_FILE = /\.(png|jpe?g|gif|webp)$/i;

/**
 * Going to a file it reads or changes. One outside its folder, such as a picture it took for its person, comes as its
 * whole path, and the files here can't open it: a picture shows with what the agent says instead.
 */
const looked = (path: string): readonly Sight[] =>
  /^(?:[/\\]|[A-Za-z]:)/.test(path) ? [] : [{ kind: "look", path }];

export class Follower {
  /** Commands already gone to see. */
  readonly #seen = new Set<string>();
  /** It has read a picture's file since anybody last said something. */
  #pictured = false;

  hear(message: unknown): Heard {
    const away = text(message, "away");
    if (away !== undefined) return { ...NOTHING, away };
    const folder = text(message, "folder");
    if (folder !== undefined) return { ...NOTHING, folder };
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
    if (path !== undefined) sights.push(...looked(path));
    // A script is written in the terminal, so that's where to be while it is.
    else if (text(writing, "tool") === "Bash" && id !== undefined)
      this.#run(id, sights);
    return {
      sights,
      changed: [],
      now: {
        turn: number(now, "turn_since"),
        asking: field(now, "asking") !== undefined,
        thinking: number(now, "thinking_since"),
        waiting: number(now, "waiting_since"),
        writing:
          writing === undefined
            ? undefined
            : { tool: text(writing, "tool"), path },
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
      const its = text(message, "text") ?? "";
      const words = kind === "said" ? its.trim() : wordsTold(its);
      if (words === null || words === "") return NOTHING;
      const by = kind === "said" ? "agent" : "other";
      const pictures = picturesOf(field(message, "pictures"));
      const untold = this.#pictured && by === "agent" && pictures.length === 0;
      this.#pictured = false;
      return {
        ...NOTHING,
        said: {
          id,
          by,
          text: words,
          at,
          pictures,
          session: text(message, "session"),
          untold,
        },
      };
    }
    const path = text(message, "path");
    if (
      kind === "read" &&
      whole &&
      field(message, "failed") !== true &&
      PICTURE_FILE.test(path ?? "")
    )
      this.#pictured = true;
    const typed = text(message, "command");
    const sights: Sight[] = [];
    if (typed === undefined) {
      // Where it goes to read or change. What it already did before the page came isn't gone to again.
      if (path !== undefined && !(past && whole)) sights.push(...looked(path));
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
        ranFor: Math.max(0, at - (number(message, "began") ?? at)),
        over: whole
          ? { result: text(message, "result") ?? "", failed }
          : undefined,
      },
    };
  }
}

/** A command as the agent wrote it, with its folder's place on the machine said as the tree says it: from the folder. */
export function inFolder(command: string, folder: string | undefined): string {
  if (folder === undefined || folder === "" || folder === "/") return command;
  const at = folder.replace(/\/+$/, "");
  const said = command.replaceAll(`${at}/`, "").replaceAll(at, ".");
  // Still being written: the start of the folder's path waits until it's whole, and then goes.
  const whole = `${at}/`;
  for (let n = Math.min(whole.length - 1, said.length); n > 1; n--)
    if (said.endsWith(whole.slice(0, n))) return said.slice(0, -n);
  return said;
}
