// The hooks Worker's four routes, as their callers and it agree on them (JSON in and out).
// repo calls them through client.ts; the hooks Worker loads
// the repository's register.ts beside the runtime (sandbox.ts) and returns what it answered,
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

/** Which repository's register.ts, and its code: the Loader caches by key, bundle and runtime. */
export interface HooksBundle {
  /** The repository's stable key (its id): part of the Loader's cache id. */
  readonly key: string;
  /** register.ts's blob id: a new one loads a new isolate. */
  readonly bundle: string;
  /** register.ts, stripped to JavaScript. Sent each call; only a cold load reads it. */
  readonly code: string;
}

export type RegisterRequest = HooksBundle;

export interface PreReceiveRequest extends HooksBundle {
  readonly input: SandboxInput;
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

/** What a route answers, always 200 with one of these: a call that didn't run says why. */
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
