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
  /** It's at work now and began before it had this key: it can use it from its next start. */
  readonly fromNextStart: boolean;
  /** When it last sent a request with it, and the repository it was working in (null: none). */
  readonly lastUsed: {
    readonly at: number;
    readonly repository: string | null;
  } | null;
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
  readonly repository: string | null;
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
    /** The one whose time ran out last, to say why nobody has it. */
    lastEnded: held.agents
      .filter((h) => ended(h, now))
      .toSorted((a, b) => (b.until ?? 0) - (a.until ?? 0))[0],
  };
}
