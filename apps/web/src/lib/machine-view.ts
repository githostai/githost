// What the machine page (program#394, journey 1) reads from an agent's machine, and how it names what it
// shows: shared by the page (pages/agents/[...name]/codespace.astro) and its island (islands/Machine.tsx),
// so nothing here touches the server. lib/machine.ts says what each call answers.

import type * as Session from "@githost/auth/session";
import { type CannotStart, cannotStartOf } from "@githost/lib/cannot-start";
import type { Standing } from "@githost/lib/standing";
import { whyAsSentence } from "./codespace-words.ts";

/**
 * Why githost closed a WebSocket into the machine for good, in the words it closed it with; undefined for any
 * other close, which is joined again: a connection that dropped, a deploy, one to be asked for afresh. 4401: the
 * sign-in or token that opened it ended. 4403: it's no longer theirs to open (auth's session/shell-relay.ts).
 */
export const shutFor = (close: {
  readonly code: number;
  readonly reason: string;
}): string | undefined =>
  close.code === 4401 || close.code === 4403 ? close.reason : undefined;

/** One entry of a folder, as `ls` answers it. `mtime` is milliseconds since the epoch. */
export interface MachineEntry {
  readonly name: string;
  readonly type: "file" | "dir" | "link";
  readonly size: number;
  readonly mtime: number;
  /** A clone's branch, on a folder that is one. */
  readonly branch?: string | undefined;
}

/**
 * What a codespace of one's own was opened on, read from its repository while its machine starts, so its files
 * show before the machine can (islands/workspace/Starting.tsx).
 */
export interface StandIn {
  /** Its repository, `owner/name`. */
  readonly repo: string;
  /** The branch its clone was on when githost last looked, else the one it was made on. */
  readonly ref: string;
  /** Whether its clone may hold work that isn't on that branch: not committed, not pushed, or never looked at. */
  readonly unpushed: boolean;
}

/** The README people wrote to be read first, among a folder's entries. */
export const readmeOf = (
  entries: readonly MachineEntry[] | undefined,
): string | undefined =>
  entries?.find(
    (e) => e.type === "file" && /^readme(\.(md|markdown|txt))?$/i.test(e.name),
  )?.name;

/**
 * The rest of a repository's history: on its way to the codespace, or it couldn't be brought. `late`: it's all there,
 * and the codespace's setup ran before it was.
 */
export type History = "coming" | "missing" | "late";

/** A folder's listing: its entries, and whether it was cut short. */
export interface MachineListing {
  readonly entries: readonly MachineEntry[];
  readonly truncated: boolean;
  /** Tells its names from another listing's, for the watch; not on one cut short. */
  readonly names?: string | undefined;
  /** One's own codespace while its repository is on its way: this is one's home, until it's there. */
  readonly cloning?: boolean | undefined;
  /** One's own codespace with its repository there at its newest commit alone: how the rest of its history is. */
  readonly history?: History | undefined;
}

/** One file that changed lately, by its path in the agent's folder. */
export interface MachineChange {
  readonly path: string;
  readonly type: "file" | "dir" | "link";
  readonly size: number;
  readonly mtime: number;
}

/** A machine by its address and by what it's called: a codespace's address is its page's. */
export interface MachineNamed {
  readonly name: string;
  readonly displayName: string;
}

/** `body[key]` as a machine's names, checked; undefined where it has none, or not as auth writes them. */
export function namedOf(body: unknown, key: string): MachineNamed | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const m: unknown = Reflect.get(body, key);
  if (typeof m !== "object" || m === null) return undefined;
  const name: unknown = Reflect.get(m, "name");
  const displayName: unknown = Reflect.get(m, "displayName");
  if (
    typeof name !== "string" ||
    name === "" ||
    typeof displayName !== "string"
  )
    return undefined;
  return { name, displayName: displayName === "" ? name : displayName };
}

/** What a start waits for besides what stops agents from starting on a computer. */
type Waits = Exclude<Session.MachineAskReason, CannotStart>;
/** Which machine each is said of. A record, so that a reason auth adds is one the compiler asks for here. */
const WAITS_ON: Readonly<Record<Waits, readonly Session.MachineHeld["on"][]>> =
  {
    runner: ["codespace"],
    "sign-in": ["codespace"],
    setup: ["codespace"],
    limit: ["codespace"],
    stopped: ["codespace"],
    "access-ended": ["codespace"],
    locked: ["codespace"],
    offline: ["computer"],
    full: ["codespace", "computer"],
  };
const isWaits = (why: unknown): why is Waits =>
  typeof why === "string" && Object.hasOwn(WAITS_ON, why);

/** The `held` a 409 `starting` carries, checked; undefined when nothing holds the start, or it isn't as auth writes it. */
export function heldStartOf(body: unknown): Session.MachineHeld | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const held: unknown = Reflect.get(body, "held");
  if (typeof held !== "object" || held === null) return undefined;
  const on: unknown = Reflect.get(held, "on");
  const why: unknown = Reflect.get(held, "reason");
  if (on !== "codespace" && on !== "computer") return undefined;
  const reason = isWaits(why)
    ? WAITS_ON[why].includes(on)
      ? why
      : null
    : on === "computer"
      ? cannotStartOf(why)
      : null;
  if (reason === null) return undefined;
  return {
    on,
    reason,
    mine: Reflect.get(held, "mine") === true,
    machine: namedOf(held, "machine") ?? null,
    ...(Reflect.get(held, "lasts") === true ? { lasts: true } : {}),
  };
}

/** The computer of someone's own an agent runs on, as a 409 `offline` names it. */
export interface Computer {
  /** Its id, for a link to its page in Settings. */
  readonly id: string;
  readonly name: string;
}

/** The `computer` a 409 `offline` carries, checked; undefined when it carries none, or not as auth writes it. */
export function computerOf(body: unknown): Computer | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const c: unknown = Reflect.get(body, "computer");
  if (typeof c !== "object" || c === null) return undefined;
  const id: unknown = Reflect.get(c, "id");
  const name: unknown = Reflect.get(c, "name");
  if (
    typeof id !== "string" ||
    id === "" ||
    typeof name !== "string" ||
    name === ""
  )
    return undefined;
  return { id, name };
}

/** Why a machine didn't open, as the page says it. */
export type MachineRefusal =
  | { readonly kind: "asleep" }
  /**
   * Starting: its machine opens once it runs, and isn't to be woken. `held`: what holds the start, where
   * something does.
   */
  | {
      readonly kind: "starting";
      readonly held: Session.MachineHeld | undefined;
      /** Waiting for room in a codespace: how many agents work there at a time. */
      readonly atATime?: number | undefined;
    }
  /** `line` is auth's own sentence: "Runs on c9r's Claude login, so only c9r can open its machine". */
  | { readonly kind: "login"; readonly line: string }
  | { readonly kind: "person-only" }
  /** It holds someone's own codespace secrets, so only they open it. The page names the agent itself. */
  | { readonly kind: "secrets" }
  /** No live session to wake from: none, or one still starting or stopping. */
  | { readonly kind: "no-machine" }
  /** It runs in Claude Code on its person's computer through githost's plugin: nothing here to open. */
  | { readonly kind: "in-claude-code" }
  /** It works in a codespace of the viewer's own, which opens as theirs and not through the agent. */
  | { readonly kind: "in-codespace"; readonly in: MachineNamed }
  /**
   * A month's limit is reached, its machine time's or its CI minutes', so githost starts no machine of its
   * own for it. `line` is the server's sentence, which says which, and until when.
   */
  | { readonly kind: "limit"; readonly line: string }
  /**
   * It runs on its person's own computer, which isn't connected now: githost can't wake a computer, so
   * there's nothing to press, and the page looks again. Only the computer's person is told this.
   */
  | { readonly kind: "offline"; readonly computer: Computer | undefined }
  /** No such agent, or not one you may steer: the machine says which it is to nobody. */
  | { readonly kind: "not-yours" }
  /** One's own codespace, whose last start failed. `line`: why, as a sentence. */
  | { readonly kind: "didnt-start"; readonly line: string }
  /** Signed out since the page opened. */
  | { readonly kind: "signed-out" }
  /** One's own codespace, whose person's access to its repository ended: it doesn't start or open again. */
  | { readonly kind: "access-ended" }
  /** One's own codespace, stopped until they start it: the token that made it was revoked. */
  | { readonly kind: "locked" }
  | { readonly kind: "unreachable"; readonly status: number };

/**
 * A refusal's answer as the page reads it: its status, the JSON `{message, type}` it carries, and the rest of
 * that body, where a `starting` says what holds it and an `offline` the computer.
 */
export function refusalOf(
  status: number,
  type: string | undefined,
  message: string | undefined,
  body?: unknown,
): MachineRefusal {
  if (type === "no-machine") return { kind: "no-machine" };
  if (type === "access-ended") return { kind: "access-ended" };
  if (type === "locked") return { kind: "locked" };
  if (type === "in-claude-code") return { kind: "in-claude-code" };
  if (type === "in-codespace") {
    const codespace = namedOf(body, "codespace");
    return codespace === undefined
      ? { kind: "not-yours" }
      : { kind: "in-codespace", in: codespace };
  }
  if (type === "over-limit") {
    const why = message ?? "its account reached a limit for the month";
    return {
      kind: "limit",
      line: why.charAt(0).toUpperCase() + why.slice(1).replace(/\.$/, "") + ".",
    };
  }
  if (type === "didnt-start")
    return {
      kind: "didnt-start",
      line: whyAsSentence(message ?? "githost couldn't start it"),
    };
  if (type === "not-running") return { kind: "asleep" };
  if (type === "starting") return { kind: "starting", held: heldStartOf(body) };
  if (type === "offline")
    return { kind: "offline", computer: computerOf(body) };
  if (type === "machine-login-person-only")
    return {
      kind: "login",
      line:
        message ??
        "Runs on someone's Claude login, so only they can open its machine",
    };
  if (type === "machine-secrets-person-only") return { kind: "secrets" };
  if (type === "machine-person-only") return { kind: "person-only" };
  if (status === 409) return { kind: "no-machine" };
  if (status === 404 || status === 403) return { kind: "not-yours" };
  if (status === 401) return { kind: "signed-out" };
  return { kind: "unreachable", status };
}

/** One port something listens on in the machine, and where the page can open it. */
export interface MachinePort {
  readonly port: number;
  /** What listens, as the machine names it; null when it can't tell. */
  readonly program: string | null;
  readonly since: number | null;
  /** Whose it is, `owner/name`: null for a person's own, and where the machine doesn't say (one started before it did). */
  readonly agent: string | null;
  /** Its own address (lib's app-address.ts), where this githost serves apps; null: `gh` forwards it. */
  readonly address: string | null;
}

/** An app that stopped as its agent last did: the page says so, and offers to ask for it again. */
export interface StoppedApp {
  readonly port: number;
  readonly program: string;
  /** Its agent's Claude Code died, where otherwise the agent went to sleep. */
  readonly crashed: boolean;
  /** Whose it was, `owner/name`. */
  readonly agent: string;
}

/** A command an agent left running that was stopped as it went to sleep, having had as long as one may. */
export interface StoppedCommand {
  /** As it was run, or its beginning; null where the machine can't tell which it was. */
  readonly command: string | null;
  /** In seconds since the epoch, both. */
  readonly started: number;
  readonly stopped: number;
  /** Whose it was, `owner/name`. */
  readonly agent: string;
}

/** A codespace's memory while little of it is left, in MB. */
export interface MachineMemory {
  readonly total: number;
  /** What programs can still take, with what only keeps files at hand counted as left. */
  readonly left: number;
  /** What uses the most: all of one agent's work, or what the person has running in a terminal. */
  readonly most: {
    /** `owner/name`; null for the person's own. */
    readonly agent: string | null;
    /** The largest program of it. */
    readonly program: string;
    readonly used: number;
  } | null;
}

/** `GET /-/machine/ports`: what listens, and the name `gh codespace ports forward -c` knows the machine by. */
export interface MachinePorts {
  readonly ports: readonly MachinePort[];
  readonly stopped: readonly StoppedApp[];
  /** Until their agent is next woken. */
  readonly commands: readonly StoppedCommand[];
  readonly codespace: string;
  /** On a person's own computer, what it's called (empty where it has no name); null in a machine of githost's. */
  readonly computer: string | null;
  /** Null while there's room, and from a githost-runner that doesn't say. */
  readonly memory: MachineMemory | null;
}

/**
 * Whose machine a page reaches: an agent's, by its `owner/name`, or a person's own codespace, by its name. With
 * `as`, an agent's place in that codespace, by its session there: the agent's own folder, and shells that work as it.
 * Or, by the login of one with no session there, the folder it left (`isLeft`), where shells and commits are the person's.
 */
export type Whose =
  | { readonly agent: string; readonly codespace?: never; readonly as?: never }
  | {
      readonly codespace: string;
      readonly as?: string | undefined;
      readonly agent?: never;
    };

/** Whether it's a person's own files and terminals, and no agent's. */
export const isOwn = (whose: Whose): boolean =>
  whose.agent === undefined && whose.as === undefined;

/** Whether it's the folder that an agent with no session there left: a session's id has no slash, and a login does. */
export const isLeft = (whose: Whose): boolean =>
  whose.as?.includes("/") === true;

/** Whether nobody works there but the person, so what's done there is theirs. */
export const isPersons = (whose: Whose): boolean =>
  isOwn(whose) || isLeft(whose);

/** What a page calls the machine: an agent's is "tide's machine", and a person's own codespace is its name. */
export const placeOf = (whose: Whose, short: string): string =>
  whose.agent !== undefined
    ? `${short}'s machine`
    : whose.as !== undefined
      ? "your codespace"
      : short;

/** What a page calls the folder there: "tide's folder", or a person's own codespace by its name. */
export const folderOf = (whose: Whose, short: string): string =>
  isOwn(whose) ? short : `${short}'s folder`;

/** One string for each folder, for what a page keeps of it in the browser. */
export const whoseKey = (whose: Whose): string =>
  whose.agent ??
  `codespace:${whose.codespace}${whose.as === undefined ? "" : `:${whose.as}`}`;

/** The title a terminal has while githost-runner runs in it (githostd's standing_by.rs). */
export const RUNNER_TITLE = "githost-runner";

/** How an agent is, as Home, the lists and its own page say it (githost#981), in words for the viewer. */
export interface AgentStands {
  readonly is: Standing;
  readonly words: string;
  /** Its mark and color, as a StateLabel's session state (components/states.ts), where it's drawn as a label. */
  readonly mark: string | null;
  /** The viewer has something to do before it goes on. */
  readonly yours: boolean;
  /** It asked them something and works on meanwhile. */
  readonly asked: boolean;
  /** Something keeps it from working or hearing until somebody acts. */
  readonly trouble: boolean;
  /** It's as true while its session sleeps. */
  readonly lasts: boolean;
  /** It waits for the viewer's review: "Waiting for you" doesn't say what for. */
  readonly review: boolean;
}

/** What an agent asked the viewer: a message's words, or a comment's and where to answer it. */
export interface AskedHere {
  readonly text: string;
  /** The issue or pull request it asked on, opened at the question; null for a message, which its box here answers. */
  readonly on: { readonly href: string; readonly name: string } | null;
}

/** Whether what a machine tells was written has `message` in it: messages an agent reads together are told as one, a blank line between them. */
export const tellsOf = (told: string, message: string): boolean =>
  `\n\n${told.trim()}\n\n`.includes(`\n\n${message.trim()}\n\n`);

/** What an agent was started with, and what a person and it last said to each other, before the page was opened. */
export interface SaidBefore {
  /** The message it was started with, or its goal in words; null for neither. */
  readonly started: string | null;
  /** Where all of their messages are. */
  readonly all: string;
  /** Oldest first. */
  readonly said: readonly {
    readonly id: string;
    readonly by: "you" | "agent";
    readonly text: string;
    readonly at: number | null;
    /** Where the rest of it is, for one that's cut short. */
    readonly rest: string | null;
    /** A message of theirs the agent hasn't read, as the page was made. */
    readonly unread: boolean;
  }[];
}

/** An agent at work in a person's own codespace, as its page shows it. */
export interface AgentThere {
  readonly session: string;
  readonly login: string;
  readonly name: string;
  /** Its session's, not whether it's in the middle of something, which its place says. */
  readonly state: "starting" | "awake" | "asleep" | "stopping";
  /** What it was in the middle of waits, since its codespace's person stopped it. */
  readonly held: boolean;
  /**
   * What its start waits for: its person, to sign in to Claude there or run githost-runner, or room among the agents
   * there, which comes by itself.
   */
  readonly needs: "sign-in" | "runner" | "room" | null;
  /** How it is, as githost has it (lib/workspace/doing.ts); null where githost couldn't say. */
  readonly stands: AgentStands | null;
  /** What it asked the viewer, where they haven't answered; null for nothing, and where githost has no words of it. */
  readonly question: AskedHere | null;
  /** Where it waits for room: how many agents work there at a time. */
  readonly atATime: number | null;
  /** Its mark, drawn for day and night (lib/critters). */
  readonly mark: { readonly day: string; readonly night: string };
}

/**
 * An agent's place in a codespace of one's own, by the agent's `owner/name`: its session ends and it stays, and it
 * has one live session at most (auth's SessionOneLive), so a link kept for a week still opens whatever it's doing.
 */
export const placeInCodespace = (codespace: string, login: string): string =>
  `/codespaces/${encodeURIComponent(codespace)}?agent=${login.split("/").map(encodeURIComponent).join("/")}`;

/** A call to a machine, from the page: `/-/machine/<op>?agent=…&…`, or `?codespace=…` for a person's own. */
export function machineUrl(
  whose: Whose,
  op:
    | "agents"
    | "go-on"
    | "end"
    | "tell"
    | "ls"
    | "file"
    | "draft"
    | "commit"
    | "tar"
    | "lately"
    | "limit"
    | "ports"
    | "changes"
    | "crashes"
    | "disk"
    | "diff"
    | "names"
    | "search"
    | "watch"
    | "follow"
    | "view"
    | "unpushed"
    | "clear"
    | "shell"
    | "wake",
  query: Readonly<Record<string, string>> = {},
): string {
  const at: Record<string, string> =
    whose.agent !== undefined
      ? { agent: whose.agent }
      : {
          codespace: whose.codespace,
          ...(whose.as === undefined ? {} : { as: whose.as }),
        };
  return `/-/machine/${op}?${new URLSearchParams({ ...at, ...query }).toString()}`;
}

/** The computer an answer came from (`x-computer-id`, `x-computer-name`); undefined from a machine of githost's. */
export function answeredBy(headers: Headers): Computer | undefined {
  const id = headers.get("x-computer-id") ?? "";
  if (id === "") return undefined;
  try {
    const name = decodeURIComponent(headers.get("x-computer-name") ?? "");
    return { id, name: name === "" ? "your computer" : name };
  } catch {
    return { id, name: "your computer" };
  }
}

/**
 * When the month's machine time is, or will be, used up, as the codespace's answers say (`x-limited-at`,
 * ms); null where they say nothing.
 */
export function limitedAtOf(headers: Headers): number | null {
  const at = Number(headers.get("x-limited-at") ?? "");
  return Number.isSafeInteger(at) && at > 0 ? at : null;
}

/**
 * How long until an open codespace's page asks again whether it's still up: every half minute, so one that slept
 * isn't said to be running for long. Asking keeps no idle machine up. Sooner when the month's limit is about to
 * be reached, so the page says so then.
 */
export function limitLookMs(limitedAt: number | null, now: number): number {
  const look = 30_000;
  if (limitedAt === null || limitedAt <= now) return look;
  return Math.min(look, Math.max(1_000, limitedAt - now));
}

/** A path inside the agent's folder, joined: `""` is the folder itself. */
export function joinPath(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

/**
 * Whether a changed file is somebody's work, rather than what a program keeps for itself: one in a folder such as
 * `.cache`, outside every clone. In a clone, `.github` and its like are work.
 */
export const isWork = (
  path: string,
  clones: readonly { readonly path: string }[],
): boolean =>
  clones.some((c) => c.path === "" || path.startsWith(`${c.path}/`)) ||
  !path
    .split("/")
    .slice(0, -1)
    .some((dir) => dir.startsWith("."));

/** The folder a path is in (`""` for the agent's folder), and its last part. */
export function splitPath(path: string): {
  readonly dir: string;
  readonly name: string;
} {
  const i = path.lastIndexOf("/");
  return i < 0
    ? { dir: "", name: path }
    : { dir: path.slice(0, i), name: path.slice(i + 1) };
}

/** How a file is shown: Markdown rendered, an image as an image, a log tailing, text as text, or only offered to take out. */
export type FileLook = "markdown" | "image" | "log" | "text" | "binary";

const MARKDOWN = /\.(md|markdown|mdown|mkdn|mkd)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;
const LOG = /(\.log|\.out|\.err)$/i;
const BINARY =
  /\.(gz|tgz|zip|xz|zst|bz2|tar|pack|idx|wasm|so|a|o|rlib|bin|exe|dylib|pdf|woff2?|ttf|otf|ico|mp[34]|mov|webm|sqlite3?|db)$/i;

/** How the page shows `path`, by its name; a text file still being written follows itself too (see `live`). */
export function lookOf(path: string): FileLook {
  if (MARKDOWN.test(path)) return "markdown";
  if (IMAGE.test(path)) return "image";
  if (LOG.test(path)) return "log";
  if (BINARY.test(path)) return "binary";
  return "text";
}

/** How long after its last write a log still reads as being written. */
export const LIVE_FOR_MS = 30_000;

/** Whether a log changed so recently that it's still being written: within the last 30 seconds. */
export function live(mtime: number, now: number): boolean {
  return now - mtime < LIVE_FOR_MS;
}

/** A tail's first read: the last 64 KiB of a log, so a 2 GB log opens as fast as a short one. */
export const TAIL_BYTES = 64 * 1024;
/** What the page reads of a file to show it: up to 1 MiB, the door's largest answer. */
export const SHOW_BYTES = 1024 * 1024;

/** Bytes' `Content-Digest` (RFC 9530), as the codespace's door sends and checks it: `sha-256=:<base64>:`. */
export async function contentDigest(bytes: ArrayBuffer): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let raw = "";
  for (const b of sum) raw += String.fromCharCode(b);
  return `sha-256=:${btoa(raw)}:`;
}

/** Whether `bytes` are what a response's `Content-Digest` says; true where it gave no sha-256. */
export async function digestHolds(
  header: string | null,
  bytes: ArrayBuffer,
): Promise<boolean> {
  const said = (header ?? "")
    .split(",")
    .map((p) => p.trim())
    .find((p) => p.toLowerCase().startsWith("sha-256="));
  if (said === undefined) return true;
  return said === (await contentDigest(bytes));
}

/**
 * A read from the codespace, checked against its `Content-Digest`: read again once where the bytes
 * that arrived aren't the ones the door sent. A second mismatch is said as damage.
 */
export async function readChecked(
  url: string,
): Promise<
  | { readonly ok: true; readonly res: Response; readonly bytes: ArrayBuffer }
  | { readonly ok: false; readonly res: Response | undefined }
> {
  for (let tries = 0; tries < 2; tries++) {
    const res = await fetch(url, { credentials: "same-origin" });
    if (!res.ok) return { ok: false, res };
    const bytes = await res.arrayBuffer();
    if (await digestHolds(res.headers.get("content-digest"), bytes))
      return { ok: true, res, bytes };
  }
  return { ok: false, res: undefined };
}
