// Push hooks in Repo (docs/contributing/mods.md): a repository's
// `.githost/register.ts` registers hooks that run in the hooks leaf (apps/hooks) and can refuse a
// ref update. Named `pushhooks` apart from webhooks. The registration and its runs are this
// aspect's tables (migrations/pushhooks); the shapes the hooks leaf, the engine and repo share are
// @githost/hooks/types.
//
// Where it runs: RepoDomain's push start hands RepoService the registration (`Start`); RepoService
// calls the leaf between the engine's answer and commit (≤ 1 register and 1 judge call), and
// commit applies the verdict (`Verdict`) in its one transaction, with no call.
import type {
  DoorCall,
  Every,
  ModsPermissions,
  Registration,
  Run,
} from "@githost/hooks/types";
import type * as Acts from "../acts/acts.ts";

/** Matchers, and globs per matcher, at most (crates/engine pushhooks.rs MATCHERS, GLOBS). */
const MAX_MATCHERS = 64;
const MAX_GLOBS = 32;
/** The matchers' JSON, at most (a registration past it is refused when pushed). */
const MAX_SPEC = 4096;
/** The push option an admin skips the program's hooks with. */
const SKIP_OPTION = "githost.hooks";
const MODULE = "register.ts";
/** githost itself, for its own refusals (who may change the hooks). */
const HOST = "githost";

/** Runs kept per repository, newest first; older ones go in the transaction that adds new ones. */
const RUNS_MAX = 10_000;
/** Runs one push may record (refs × hooks, each bounded: 21 refs, 64 hooks), at most. */
const RUNS_PER_PUSH = 21 * 64;
/**
 * New register.ts files a repository may register a UTC day: each loads a new isolate in the
 * Worker Loader, billed per unique Worker per day, so a stranger's repository can't make them
 * without end. An admin's ways out (removing register.ts, `-o githost.hooks=skip`) register nothing.
 */
const REGISTERING_PER_DAY = 100;
/**
 * Different register.ts files a repository may try a UTC day (pushhooks-try.ts), counted apart from
 * those it registers, so trying one never keeps a push out. Bounded for the same reason.
 */
const TRIED_PER_DAY = 100;

/** Notices and comments one hook may make about one event, or about one commit's builds, at most. */
const EFFECTS_PER_CAUSE = 50;
/**
 * Agents one hook may ask to look now in an hour here, which wakes one that's asleep; past them they
 * hear it at their next pause. As many as it may start.
 */
const WAKES_PER_HOUR = 10;

/** The day's registrations: how many, the limit, and when the count starts again (ms, 00:00 UTC). */
interface Registering {
  readonly count: number;
  readonly limit: number;
  readonly resets: number;
}

/**
 * What a push's start hands RepoService for judging: the stored registration and its code, the
 * day's registrations, the repository's key (the leaf's isolate id), and the pusher. RepoService
 * calls the leaf only when the engine's answer or the registration gives it something to judge.
 */
interface Start {
  readonly key: string;
  /** Who pushes, as a hook sees them. */
  readonly pusher: { readonly name: string; readonly kind: string };
  readonly registration: Registration | null;
  /** register.ts's stripped code for `registration.bundle`; null when it has none. */
  readonly code: string | null;
  readonly registering: Registering;
  /** The pusher is an admin. */
  readonly admin: boolean;
  /** `-o githost.hooks=skip`, already allowed by start (an admin's, the only value). */
  readonly skip: boolean;
  /** Anyone may read the repository: its saved work is judged too (pushhooks-judge.ts judged). */
  readonly isPublic: boolean;
}

/**
 * What a judged write hands commit: the registration it was judged by (commit refuses the push
 * when the stored one changed meanwhile), the refs refused with their report-status reason, the
 * pusher's lines, the runs to record, and the registration to write if its ref applies.
 */
interface Verdict {
  /** The registration judged by: its tree and bundle; null: none was stored. */
  readonly judgedBy: {
    readonly tree: string;
    readonly bundle: string | null;
  } | null;
  readonly refused: readonly (readonly [ref: string, reason: string])[];
  readonly lines: readonly string[];
  readonly runs: readonly Run[];
  readonly registration: RegistrationWrite | null;
  /** A new register.ts was loaded to register: counted against the day's. */
  readonly registered: boolean;
}

/** The registration a push to the default branch writes with its update (null: `.githost/` removed). */
interface RegistrationWrite {
  readonly ref: string;
  readonly registration: Registration | null;
  /** register.ts's stripped code; null keeps the stored code (a config-only change). */
  readonly code: string | null;
}

/** How the registered register.ts got onto the default branch. */
interface Landing {
  /** The act that landed it: who answers for its hooks. */
  readonly act: Acts.Def;
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  /** The pull request it merged through, by number. */
  readonly pull: number | null;
}

/** What set a run off, by its ids. */
type RunOf =
  | {
      readonly kind: "event";
      /** The event, in the repository's log, and which of GitHub's events it is. */
      readonly seq: number;
      readonly event: string;
      readonly action: string | null;
      /** Whose act it was, as it was recorded (Events.By). */
      readonly act: Acts.Id;
      readonly foreign: boolean;
    }
  | {
      readonly kind: "schedule";
      /** When it was due. */
      readonly at: number;
    };

/** One run, on githost-mod-runs. */
interface RunMessage {
  readonly kind: "mod-run";
  readonly repoId: number;
  /** push_hook_runs.seq. */
  readonly run: number;
  readonly hook: string;
  readonly of: RunOf;
}

/**
 * One stored run, as GET /push-hooks lists it. To a reader who can't write here, `agent`, `ref`, `old`
 * and `new` are "", there's no `cause`, and `message` is null.
 */
interface RunRow extends Run {
  readonly seq: number;
  readonly agent: string;
  readonly at: number;
  /** It asked githost for a change while it ran, so it may have made one, however it ended. */
  readonly wrote: boolean;
  /** A named agent's start was refused: told to everyone who can read the run, without a name. */
  readonly startRefused: boolean;
  /**
   * Why that start was refused, for a reader who could start the agent by hand; null to anyone else,
   * whose message says only "didn't start acme/fixer" (githost#680).
   */
  readonly refusal: { readonly agent: string; readonly why: string } | null;
}

/** What's scheduled, for GET /push-hooks: each schedule hook, when it's next due, and its last run. */
interface Scheduled {
  readonly hook: string;
  readonly every: Every;
  readonly at: string;
  readonly next: number;
  readonly last: {
    readonly due: number;
    readonly run: number;
    readonly at: number;
    readonly outcome: string;
  } | null;
}

/** One hook that starts a named agent, and how that start stands now for its reader (githost#476). */
interface HookStart {
  readonly hook: string;
  readonly agent: string;
  /** Whether githost could say: false where the reader couldn't start the agent by hand, or it wasn't asked. */
  readonly checked: boolean;
  /** Why its start would be refused now, a clause after "won't start <agent>: "; null: it wouldn't be, or not checked. */
  readonly problem: string | null;
}

/** How the registered register.ts landed, for its readers: names, never a credential. */
interface Landed {
  readonly by: string | null;
  readonly pull: number | null;
  /** Why the credential it landed with starts no agent; null: it could, or no hook here starts one. */
  readonly startProblem: string | null;
  /** Each hook that starts a named agent, and whether that start would be refused now, for this reader. */
  readonly starts: readonly HookStart[];
}

/**
 * GET /push-hooks: the registration (null: none), the day's registrations, and the newest runs, at
 * most `limit` + 1 (one more says there are more).
 */
interface Listing {
  readonly registration: Registration | null;
  /** What its mods may do, as the repository's own bot: what it declares, or the default. Null: none registered. */
  readonly permissions: ModsPermissions | null;
  /** Who landed it, and so answers for it. Null: not recorded. */
  readonly landed: Landed | null;
  readonly registering: Registering;
  /** Its schedule hooks: when each is next due, and its last run. */
  readonly schedules: readonly Scheduled[];
  readonly runs: readonly RunRow[];
  /** Each hook's latest run that stopped partway, wherever it is among the runs kept. */
  readonly stopped: readonly RunRow[];
  /** Each hook's latest run that failed, in the past week and by this register.ts, whatever ran since. */
  readonly failed: readonly RunRow[];
  readonly limit: number;
}

/** A secret a repository's mods may send, as it's listed: its name and where it may go, never its value. */
interface ModSecretGrant {
  readonly name: string;
  readonly origins: readonly string[];
  readonly updatedAt: number;
}

/** What one hook would have done. */
interface TriedHook {
  readonly hook: string;
  readonly event: string;
  /** Whether it ran; `why` says why not. */
  readonly ran: boolean;
  readonly why: string | null;
  /** `stopped`: it went as far as its first call that isn't a read. Null: it didn't run. */
  readonly outcome: Run["outcome"] | null;
  /** What it threw, or why it didn't finish. */
  readonly message: string | null;
  readonly logs: readonly string[];
  readonly ms: number;
  readonly comments: readonly {
    readonly on: { readonly pull: number } | { readonly issue: number };
    /** Whole, under the line that says which mod wrote it. */
    readonly body: string;
    /** Why githost wouldn't make it; null: it would. */
    readonly refused: string | null;
  }[];
  readonly notices: readonly {
    readonly to: readonly string[];
    readonly text: string;
    readonly key: string;
    /** Those of `to` who wouldn't hear: no such account, or they can't read this repository. */
    readonly unheard: readonly string[];
    /** Those a trial didn't look up, past the first 64. */
    readonly unchecked: readonly string[];
  }[];
  readonly start: {
    /** Null: the event names none that the matcher takes. */
    readonly agent: string | null;
    readonly goal: number | null;
    readonly message: string;
    /** Why it wouldn't start now. Null with `checked`: it would. */
    readonly refused: string | null;
    readonly checked: boolean;
  } | null;
  /** Each call it made through $.fetch, the last maybe stopped. */
  readonly calls: readonly DoorCall[];
}

/** What a trial on the past answers: a few of its events, newest first, and where to go on from. */
interface PastTrial extends Pick<Trial, "file" | "answers"> {
  /** Each hook, and why it isn't tried on the past; null: it is. */
  readonly hooks: readonly {
    readonly hook: string;
    readonly event: string;
    readonly why: string | null;
  }[];
  /** The events some hook ran on, each with the hooks that did. */
  readonly events: readonly {
    readonly on: Trial["on"];
    readonly hooks: readonly TriedHook[];
  }[];
  /** Events whose issue, pull request or comment is no longer here. */
  readonly gone: number;
  /** `on.past.before` for the next few; null: that's all of them. */
  readonly next: number | null;
  /** How far back this answer and those before it have looked. */
  readonly through: number;
}

/** What a trial answers. */
interface Trial {
  readonly file: {
    readonly from: "code" | "ref" | "registered";
    readonly permissions: ModsPermissions;
  };
  /** Who'd answer for it: whoever landed it, or tries it. */
  readonly answers: string | null;
  readonly on: {
    readonly event: string;
    /** Its id in the log, for a trial of the same one; null: made up, or a schedule. */
    readonly id: number | null;
    readonly from: "past" | "made-up" | "schedule";
    readonly at: number;
    readonly by: string | null;
    /** Whether they can write here now, which is what's known of them. Null: a schedule, which nobody is. */
    readonly writes: boolean | null;
    readonly number: number | null;
    readonly title: string | null;
  };
  /** What the hooks were given. */
  readonly payload: Readonly<Record<string, unknown>>;
  readonly hooks: readonly TriedHook[];
}

export type {
  PastTrial,
  Trial,
  TriedHook,
  ModSecretGrant,
  RunMessage,
  RunOf,
  HookStart,
  Landed,
  Landing,
  Listing,
  Registering,
  RegistrationWrite,
  RunRow,
  Scheduled,
  Start,
  Verdict,
};
export {
  EFFECTS_PER_CAUSE,
  WAKES_PER_HOUR,
  HOST,
  MAX_GLOBS,
  MAX_MATCHERS,
  MAX_SPEC,
  MODULE,
  REGISTERING_PER_DAY,
  RUNS_MAX,
  RUNS_PER_PUSH,
  SKIP_OPTION,
  TRIED_PER_DAY,
};
