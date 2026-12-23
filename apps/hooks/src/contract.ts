// The hooks Worker's four routes, as their callers and it agree on them (JSON in and out).
// repo calls them through client.ts; the hooks Worker loads
// each of the repository's mods beside the runtime (sandbox.ts) and returns what it answered,
// unchecked: repo checks every answer (its pushhooks-check.ts), never trusting it.
//
// Additive only across deploys: a field is added, never
// renamed or retyped, and a reader ignores what it doesn't know.
import type {
  DoorCall,
  FetchTarget,
  SandboxInput,
  SandboxEventInput,
} from "./types.ts";

/** One mod's code: the Loader caches by key, file, bundle and runtime. */
export interface ModCode {
  /** Its file's name, part of the Loader's cache id: two files that say the same share no sandbox. */
  readonly file: string;
  /** Its blob id: a new one loads a new isolate. */
  readonly bundle: string;
  /** Its code, stripped to JavaScript. Sent each call; only a cold load reads it. */
  readonly code: string;
}

/** Which repository's mod. */
export interface HooksBundle extends ModCode {
  /** The repository's stable key (its id): part of the Loader's cache id. */
  readonly key: string;
}

/** The files a push brings, each loaded in a sandbox of its own. Answered in their order. */
export interface RegisterRequest {
  readonly key: string;
  readonly mods: readonly ModCode[];
}

/** What a push asks of the mods that judge it, each in a sandbox of its own. Answered in their order. */
export interface PreReceiveRequest {
  readonly key: string;
  readonly mods: readonly (ModCode & { readonly input: SandboxInput })[];
}

export interface EventRequest extends HooksBundle {
  readonly input: SandboxEventInput;
}

/** One hook that may call out (RegisteredHook.fetch), with what its calls to githost go under. */
export interface CallRequest extends EventRequest {
  /** The run's seal, for api. It never enters the isolate. */
  readonly seal: string;
  /** Where the door lets it call: the hook's registered `fetch`, as the repository read it. */
  readonly to: readonly FetchTarget[];
  /** What it may send outside, for a hook that may call there: never entering the isolate. */
  readonly secrets: readonly ModSecret[];
  /**
   * A trial: its reads are made, a write is asked for and goes no further, and nothing is sent outside.
   * The run ends at the first of either, and the answer says each call it made.
   */
  readonly trial?: true | undefined;
}

/** An Actions secret an administrator let the mods send, and the origins it may go to. */
export interface ModSecret {
  readonly name: string;
  readonly value: string;
  readonly origins: readonly string[];
}

/** Why a call didn't run: the wall clock, or the Loader or runtime failing. */
export type NotRun = "timeout" | "threw";

/** What a mod's call came to: one that didn't run says why. /register and /pre-receive answer a list of them. */
export type HooksAnswer =
  | {
      readonly ran: true;
      /** The runtime's answer, as it gave it: the caller checks it. */
      readonly result: unknown;
      /** The call, isolate start included, timed in this Worker (the isolate's clock stands still). */
      readonly ms: number;
      /** A trial's calls, in order. */
      readonly calls?: readonly DoorCall[] | undefined;
    }
  | {
      readonly ran: false;
      readonly why: NotRun;
      readonly message: string;
      readonly ms: number;
      readonly calls?: readonly DoorCall[] | undefined;
    };

/** The routes, by path. */
export const ROUTES = {
  register: "/register",
  preReceive: "/pre-receive",
  event: "/event",
  call: "/call",
} as const;

/** The wall clock a call gets, Loader start included, before it's answered as timed out. */
export const HOOKS_WALL_MS = 5_000;

/** Each hook isolate's limits: CPU only, and no subrequests (it has no network anyway). */
export const HOOK_LIMITS = { cpuMs: 50, subRequests: 0 };

/**
 * Calls one run may make: a fixed number of the 32 Worker invocations Cloudflare allows a request.
 * Measured on githost.ai (githost#562): a run starts 5 and each call up to 4, counting a Durable Object
 * call as one, which Cloudflare's docs don't settle. So 4 calls are 21, and 8 would be 37.
 * Four reads of a pull request, at 5 or more each, all answered there too (githost#877).
 */
export const DOOR_CALLS = 4;

/** The same for a hook that may call out: it waits for answers, and reads them. */
export const CALLS_WALL_MS = 30_000;
export const CALLS_LIMITS = { cpuMs: 200, subRequests: DOOR_CALLS };
