// Who has a key kept for a person or an organization (Settings › Keys), what used it last, and which other key
// of the same name an agent uses in its place: what the list and a key's own page say. Pure, so it's tested
// without a Worker. The server decides which key an agent uses; nothing here works that out again.
import type * as KeyPlace from "@githost/lib/key-place";

/** Who did something to a key, and when. */
export interface KeyAct {
  readonly by: string | undefined;
  readonly byViewer: boolean;
  readonly at: number;
}

/** The last use of a key that ended: whose, who ended it, and when. */
export interface KeyTaken {
  readonly who: "agent" | "workflows" | "mirror";
  /** The agent's `owner/name` and id; null for the repository's workflows or its mirror. */
  readonly agent: {
    readonly id: number;
    readonly login: string | undefined;
  } | null;
  /** Who took it away; undefined for someone the directory has no more, or a transfer. */
  readonly by: string | undefined;
  readonly byViewer: boolean;
  readonly at: number;
  /** It ended when the repository changed hands, not because someone took it away. */
  readonly transferred: boolean;
}

/** Another key of the same name: whose, and its own page. */
export interface OtherKey {
  readonly level: "repository" | "organization" | "person";
  /** `ada/atlas`, or the organization's or person's login. */
  readonly of: string;
  readonly href: string;
}

<<<<<<< HEAD
/** Where an agent was working as it used a key: in a repository, in none, or in one the reader can't open. */
export type UsedIn =
  | { readonly kind: "repository"; readonly name: string }
  | { readonly kind: "none" }
  | { readonly kind: "hidden" };

=======
>>>>>>> origin/main
/** Where an agent runs, as its last start had it. It can use keys on githost only. */
export type RunsOn = "githost" | "codespace" | "computer";

/** An agent a key was given to. */
export interface KeyHolder {
  readonly agentId: number;
  /** `owner/name`; undefined when the directory has it no more. */
  readonly login: string | undefined;
  /** Who gave it. */
  readonly from: string | undefined;
  readonly fromViewer: boolean;
  /** The last moment it may use it; null: until it's taken away. */
  readonly until: number | null;
  /** Stopped or paused by somebody: it uses no key until it's started again. */
  readonly stopped: boolean;
  /** Undefined for one that has never started, or where that isn't known. */
  readonly runsOn: RunsOn | undefined;
<<<<<<< HEAD
  /** When it last sent a request with it in each place it was working, latest first. */
  readonly used: readonly { readonly at: number; readonly in: UsedIn }[];
=======
  /** When it last sent a request with it in each repository it was working in (null: in none), latest first. */
  readonly used: readonly {
    readonly at: number;
    readonly repository: string | null;
  }[];
>>>>>>> origin/main
  /** The agents below it that it passed the key on to: they have it for as long as it does. */
  readonly passedTo: readonly {
    readonly agentId: number;
    readonly login: string | undefined;
  }[];
  /** The keys of this name it uses in place of this one, each where it's nearer. */
  readonly instead: readonly OtherKey[];
}

/** A repository an organization's key was given to: every agent that may write there has it, while it works there. */
export interface KeyRepository {
  readonly repoId: number;
  readonly name: string;
  readonly from: string | undefined;
  readonly fromViewer: boolean;
  /** How many agents may write there now. */
  readonly agents: number;
}

/** The last request anyone sent with a key. */
export interface KeyLastUse {
  readonly at: number;
  /** The agent; undefined when the directory has it no more. */
  readonly by: string | undefined;
<<<<<<< HEAD
  readonly in: UsedIn;
=======
  readonly repository: string | null;
>>>>>>> origin/main
}

/** Everyone a key was given to. */
export interface KeyHeld {
  readonly agents: readonly KeyHolder[];
  /** Always empty for a person's. */
  readonly repositories: readonly KeyRepository[];
}

export interface AccountKeyRow extends KeyHeld {
  readonly number: number;
  readonly name: string;
  readonly about: string;
  readonly hosts: readonly string[];
  readonly lastUsed: KeyLastUse | null;
}

export interface AccountKey extends AccountKeyRow {
  readonly version: number;
  readonly where: KeyPlace.Place;
  readonly saved: KeyAct;
  readonly changed: KeyAct;
  /** The last use that ended; null: none has. */
  readonly taken: KeyTaken | null;
  readonly restored: boolean;
}

/** Why an agent that runs somewhere else can't use a key it's given; undefined where it can. */
export const outOfReach = (on: RunsOn | undefined): string | undefined =>
  on === "computer"
    ? "Runs on a computer, where agents can't use keys"
    : on === "codespace"
      ? "Runs in a codespace, where agents can't use keys"
      : undefined;

const names = new Intl.ListFormat("en", { type: "conjunction" });

/** The agents one passed a key on to, by name while they're few: "rhea/docs and rhea/fixer", or "5 agents". */
export function passedText(to: KeyHolder["passedTo"]): string {
  const known = to.flatMap((a) => (a.login === undefined ? [] : [a.login]));
  return known.length === to.length && to.length <= 3
    ? names.format(known)
    : `${String(to.length)} agents`;
}

/** Whether an agent's time with a key has run out. */
export const ended = (h: Pick<KeyHolder, "until">, now: number): boolean =>
  h.until !== null && h.until <= now;

/** Who has the key now: agents whose time hasn't run out, and repositories where any agent may write. */
export function whoHas(held: KeyHeld, now: number) {
  const agents = held.agents.filter((h) => !ended(h, now));
  const repositories = held.repositories.filter((r) => r.agents > 0);
  return {
    agents,
    repositories,
    nobody: agents.length === 0 && repositories.length === 0,
    /** Agents whose time with it ran out, the latest first. */
    had: held.agents
      .filter((h) => ended(h, now))
      .toSorted((a, b) => (b.until ?? 0) - (a.until ?? 0)),
  };
}
