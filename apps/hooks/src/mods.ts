// What a mod (`.githost/mods/*.ts`) is written against (docs/using/mods.md, "Types"): `on`,
// each event, and `$`. Types alone: scripts/mod-types.ts makes them, with everything they name, into
// the one file githost serves. The runtime (sandbox.ts) is checked against `Dollar`, and what each
// event holds is what githost builds (github-shapes bodies.ts), so none of it is said twice.
import type { BodyOf, Repository } from "@githost/github-shapes/bodies";
import type {
  WEBHOOK_EVENTS,
  WebhookEventName,
} from "@githost/github-shapes/webhooks";
import type {
  Every,
  FetchTarget,
  HappenedName,
  HookChange,
  ModsPermissions,
  PreReceiveEvent,
  PushedPull,
  PushedWork,
  ReleasedCommit,
  ReleasedIssue,
  Schedule,
} from "./types.ts";

export type {
  HappenedName,
  HookChange,
  PreReceiveEvent,
  PushedPull,
  PushedWork,
  ReleasedCommit,
  ReleasedIssue,
  Schedule,
};

/** `export const permissions: ModPermissions = { issues: "write" }`: what this file's hooks may do. */
export type ModPermissions = ModsPermissions;

/** What a hook that reacts can do. githost does it once the hook has returned, and none of it if it throws. */
export interface Dollar {
  /** A line of the run's message: at most 20 a run. */
  log(...parts: unknown[]): void;
  /** Tell people, by login, in their inbox: at most 250 people a run, over all its notices, and 5 notices to any one. */
  notify(
    to: string | readonly string[],
    text: string,
    options?: {
      /** What it's about: a later notice with the same key replaces this one. */
      readonly key?: string | undefined;
    },
  ): void;
  /** Comment on an issue or a pull request, as the repository's bot: at most 3 a run. */
  comment(
    on: { readonly issue: number } | { readonly pull: number },
    body: string,
  ): void;
  /** Start the agent the hook's matcher names: once a run. */
  start(ask: {
    /** What to tell the agent. */
    readonly message: string;
    /** The issue it works on, by number. */
    readonly goal?: number | undefined;
    /** Which one, when the matcher's `{assignee}` or `{reviewer}` finds several: its whole login. */
    readonly agent?: string | undefined;
  }): void;
  /**
   * Call where the matcher's `fetch` says, while the hook runs: at most 4 calls. Throws when nothing
   * answered. `url` is a whole address, as `e.repository.url + "/labels"` is.
   */
  fetch(
    url: string | URL,
    init?: {
      readonly method?: string | undefined;
      readonly headers?: Readonly<Record<string, string>> | undefined;
      /** A string, as `JSON.stringify` makes. */
      readonly body?: string | undefined;
    },
  ): Promise<Response>;
}

type OneOrMore = string | readonly string[];

interface Named {
  /** What its runs are listed under; without it, the function's name. */
  readonly name?: string | undefined;
}
interface Acting extends Named {
  /** The agent `$.start` starts, by its whole login, or whom the event's issue or pull request names. */
  readonly start?:
    | string
    | { readonly assignee: OneOrMore }
    | { readonly reviewer: OneOrMore }
    | undefined;
  /** Where `$.fetch` may call: this repository's API, any public https address, or both. */
  readonly fetch?: FetchTarget | readonly FetchTarget[] | undefined;
}
interface OnRefs {
  /** Refs or globs, as `refs/heads/main`; without it, every branch. */
  readonly ref?: OneOrMore | undefined;
  /** Globs from the root; without it, every path. */
  readonly paths?: OneOrMore | undefined;
  /** Give each change's text, before and after. */
  readonly content?: boolean | undefined;
  /** Take part of a push too large to see whole. */
  readonly partial?: boolean | undefined;
}

export interface PreReceiveMatcher extends OnRefs, Named {}
export interface PushMatcher extends OnRefs, Acting {
  /** Give `e.work`: the other work on the paths this push changed. */
  readonly work?: boolean | undefined;
}
export interface EventMatcher extends Acting {
  /** Hear what anyone does, and not only what those who can write here do. */
  readonly from?: "anyone" | undefined;
}
export interface ScheduleMatcher extends Acting {
  readonly every: Every;
  /** In UTC: ":15" for every hour, "07:00" for every day and, on Mondays, every week. */
  readonly at?: string | undefined;
}

/** The whole name of what happened: a hook on `issues` hears `issues.opened` and the rest. */
type WholeName<N extends HappenedName> = N extends WebhookEventName
  ? [(typeof WEBHOOK_EVENTS)[N][number]] extends [never]
    ? N
    : `${N}.${(typeof WEBHOOK_EVENTS)[N][number]}`
  : N;

/** What a hook on `N` is handed: the webhook's body, and the event's whole name. */
export type EventOf<N extends HappenedName> = N extends "push"
  ? PushEvent
  : N extends "release.published"
    ? ReleaseEvent
    : BodyOf<N> & { readonly event: WholeName<N> };

export type PushEvent = BodyOf<"push"> & {
  readonly event: "push";
  /** What the push changed that the hook covers. */
  readonly changes: readonly HookChange[];
  /** Some of what it covers was left out (a `partial` hook only). */
  readonly truncated: boolean;
  /** Open pull requests from the branch or into it, newest first, at most 20. */
  readonly pulls: readonly PushedPull[];
};
/** A release that's out. */
export type ReleaseEvent = BodyOf<"release.published"> & {
  readonly event: "release.published";
  /** The issues its commits name, those past the last release: open ones first, at most 100. */
  readonly issues: readonly ReleasedIssue[];
  /** Some were left out: over 100 issues, or over 1,000 commits. */
  readonly issues_truncated: boolean;
};
/** A push, for a hook with `work: true`. */
export type PushWithWork = PushEvent & {
  readonly work: readonly PushedWork[];
  readonly work_truncated: boolean;
};

export interface ScheduleEvent {
  readonly event: "schedule";
  readonly schedule: Schedule;
  /** When it was due, ISO 8601. */
  readonly due_at: string;
  readonly repository: Repository;
  /** The repository's bot, since nobody acted. */
  readonly sender: BodyOf<"issues">["sender"];
}

/** What a `pre-receive` hook answers: nothing passes, `{refuse}` refuses with what the pusher reads. */
export type PreReceiveAnswer =
  | { readonly refuse: string }
  | null
  | undefined
  | void;
/** Runs the hooks beneath this one: null when they pass. */
export type Next = (
  e?: PreReceiveEvent,
) => Promise<{ readonly refuse: string; readonly by: string } | null>;

export type PreReceiveHook = (
  $: Pick<Dollar, "log">,
  e: PreReceiveEvent,
  next: Next,
) => PreReceiveAnswer | Promise<PreReceiveAnswer>;
export type Hook<E> = ($: Dollar, e: E) => void | Promise<void>;

interface PreReceiveAdded {
  /** Answers instead when the hook throws; without it, a throw refuses the push. */
  catch(
    handler: (
      error: unknown,
      ...rest: Parameters<PreReceiveHook>
    ) => ReturnType<PreReceiveHook>,
  ): void;
}
interface Added<E> {
  /** Runs instead when the hook throws; without it, the run does nothing and says so. */
  catch(
    handler: (error: unknown, $: Dollar, e: E) => void | Promise<void>,
  ): void;
}

/** What a hook can be on: something that happened, a push before it lands, or a time. */
export type EventName = "pre-receive" | "schedule" | HappenedName;
/** What says when a hook on `N` runs, and what it may do. */
export type MatcherOf<N extends EventName> = N extends "pre-receive"
  ? PreReceiveMatcher
  : N extends "schedule"
    ? ScheduleMatcher
    : N extends "push"
      ? PushMatcher
      : EventMatcher;
/** The hook itself: `($, e)`, and `next` before a push lands. */
export type HookOf<N extends EventName> = N extends "pre-receive"
  ? PreReceiveHook
  : N extends "schedule"
    ? Hook<ScheduleEvent>
    : N extends HappenedName
      ? Hook<EventOf<N>>
      : never;
type AddedOf<N extends EventName> = N extends "pre-receive"
  ? PreReceiveAdded
  : N extends "schedule"
    ? Added<ScheduleEvent>
    : N extends HappenedName
      ? Added<EventOf<N>>
      : never;

/** Adds a hook: `on(event, matcher?, hook)`. */
export interface On {
  <N extends Exclude<EventName, "schedule">>(
    event: N,
    hook: HookOf<N>,
  ): AddedOf<N>;
  (
    event: "push",
    matcher: PushMatcher & { readonly work: true },
    hook: Hook<PushWithWork>,
  ): Added<PushWithWork>;
  // Last, since it's the one tsc explains a mistake by.
  <N extends EventName>(
    event: N,
    matcher: MatcherOf<N>,
    hook: HookOf<N>,
  ): AddedOf<N>;
}

/** What a mod's file exports: `export const register: Register = (on) => { … }`. */
export type Register = (on: On) => void | Promise<void>;
