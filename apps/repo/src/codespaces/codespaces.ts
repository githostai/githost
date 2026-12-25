// The codespaces aspect's types: GitHub's Codespaces secrets, kept in the keys object of their level
// (the wiki's Secrets-variables-and-the-instance). One store at every level: a
// repository's in `r<repoId>`, a user's or an organization's in `a<accountId>`.
//
// A value goes in and never comes out of any API: it's kept as a box sealed to the engine's keys ring, and
// only the engine opens it, as an agent's container starts. `place` ("where it may go") is githost's one
// addition: with one, the value never goes in the environment, only through the key door toward its hosts.
import type * as Audit from "@githost/lib/audit";
import type * as KeyPlace from "@githost/lib/key-place";
import type * as KnownKeys from "@githost/lib/known-keys";
import { UNKNOWN_SHAPE } from "@githost/lib/known-keys";
import * as SecretNames from "@githost/lib/secret-names";
import type * as Keys from "../keys/keys.ts";

/** Most secrets one level keeps (GitHub's 100). */
const MAX_SECRETS = 100;
/** Most bytes of one value (GitHub's 48 KB). */
const MAX_SECRET_BYTES = 48 * 1024;
/** Most repositories one account-level secret is selected for. */
const MAX_SELECTED = 1000;
/** Most agents one person's secret is selected for: as many as repositories. */
const MAX_SELECTED_AGENTS = 1000;

/**
 * A person's own secret: all the agents they answer for, or those selected (access.md §5). An organization's
 * and a repository's are always "all": their agents follow repository roles.
 */
type Agents = "all" | "selected";

/** What a held-back secret's stand-in looks like: never anything of the value but its kind's prefix and length. */
type StandInShape = KnownKeys.Shape;

/**
 * The login a person's Remote Control sessions hold (`.credentials.json`'s text): a user secret handed only to
 * its lease's holder through the container door, never in a start's answer or an environment. lib's name.
 */
const LOGIN_NAME = SecretNames.LOGIN_NAME;

/**
 * A level's object, by GitHub's word for it: whose secrets they are. `actions`: an organization's Actions
 * secrets (GitHub's /orgs/:org/actions/secrets), kept by the same rules in an object of their own (`o<id>`),
 * their values sealed under DATA_KEYS so the repository's CI can open them for a job, where a Codespaces
 * secret's opens only in the engine.
 */
type Scope =
  | { readonly kind: "repository"; readonly repoId: number }
  | {
      readonly kind: "account";
      readonly accountId: number;
      readonly actions?: true;
    };

/**
 * The keys object a scope's secrets are in, which is also what their boxes are bound to. A repository's purge
 * empties its r<id>. Nothing deletes an account yet; whatever comes to must empty both its a<id> and its o<id>.
 */
const scopeName = (scope: Scope): string =>
  scope.kind === "repository"
    ? "r" + String(scope.repoId)
    : (scope.actions === true ? "o" : "a") + String(scope.accountId);

/** The scope a keys object's name says, or undefined for a name of none of these forms. */
function scopeOf(name: string): Scope | undefined {
  const m = /^([rao])([1-9]\d*)$/.exec(name);
  const id = Number(m?.[2]);
  if (m === null || !Number.isSafeInteger(id)) return undefined;
  return m[1] === "r"
    ? { kind: "repository", repoId: id }
    : m[1] === "o"
      ? { kind: "account", accountId: id, actions: true }
      : { kind: "account", accountId: id };
}

/** DATA_KEYS' use for an organization's Actions secret's value, bound to the organization's id. */
const ACTIONS_USE = "githost org actions secret v1";

/** What a value's box is sealed for: its level, its id and its name, so it opens nowhere else. */
const boxContext = (scope: Scope, name: string): string =>
  "codespace-secret " + scopeName(scope) + " " + name;

/**
 * POST /codespaces/may-write: whether an account may write this repository as it stands, and then whether it's
 * private, or internal, for an organization's "private" secrets.
 */
type MayWrite =
  | { readonly may: true; readonly private: boolean }
  | { readonly may: false };

/** GitHub's: every repository, the private ones, or those selected. A repository's own is always "all". */
type Visibility = "all" | "private" | "selected";

interface SecretVal {
  readonly name: string;
  readonly createdAt: number;
  /** Its last change of any kind: who gets it as well as its value, and githost's own renewal of a sign-in. */
  readonly updatedAt: number;
  readonly updatedBy: number;
  /**
   * When its value was last saved, and by whom (githost#1072). Absent where that isn't known: the value was replaced
   * before these were kept, or an object on the release before answers.
   */
  readonly valueAt?: number | undefined;
  readonly valueBy?: number | undefined;
  /** Up by one each time someone sets the value; a holder's write-back keeps it. */
  readonly version: number;
  readonly visibility: Visibility;
  /** Where it may go; null: GitHub's own behavior, its value in the environment. */
  readonly place: KeyPlace.Place | null;
  /** Which of its person's agents use it; "all" but at a person's own account. */
  readonly agents: Agents;
}

/** A secret as GET /secrets lists it: with whether it's selected for no agent, one, or several, and for no repository. */
interface SecretListed extends SecretVal {
  readonly selectedAgents: 0 | 1 | "several";
  /** It's for the repositories selected, and none is: no start gets it. */
  readonly forNoRepo: boolean;
}

interface Secrets {
  readonly totalCount: number;
  readonly secrets: readonly SecretListed[];
}

/** GitHub's `public-key`. */
interface PublicKey {
  readonly keyId: string;
  readonly key: string;
}

/** A PUT's value as GitHub takes it, and only so: sealed to the level's public key, as `gh` sends it. */
interface ValueIn {
  readonly encrypted: string;
  readonly keyId: string;
}

/**
 * PUT /codespaces/secrets/:name. `value` absent: only the rest changes (404 when the secret doesn't exist).
 * `place` absent: kept as it was, or a new one's default (lib's newSecretDefaults); null: cleared. `selected` absent: kept; at an account level, giving it
 * sets `visibility` to "selected" unless `visibility` says otherwise.
 */
interface PutBody {
  readonly value?: ValueIn;
  readonly visibility?: Visibility;
  readonly selected?: readonly number[];
  readonly place?: KeyPlace.Place | null;
  /** A person's own secret only (422 elsewhere): absent, kept; a new one's default is lib's (newSecretDefaults). */
  readonly agents?: Agents;
  /** A person's own secret only: exactly these agents selected; giving it sets `agents` to "selected" unless it says otherwise. */
  readonly selectedAgents?: readonly number[];
}

/**
 * What every write says, for the entry written with it (migrations/codespaces 0005): who makes it, as whoever
 * decided saw them (auth for an account's, Repo for a repository's), and, at a repository's level only, whose the
 * repository is now, as with a key's.
 */
interface Write {
  readonly actor: Audit.Actor;
  readonly home: Keys.Owner | null;
}

interface PutAnswer {
  readonly created: boolean;
  readonly secret: SecretVal;
}

/** Which repositories an account-level secret is selected for. */
interface Selected {
  readonly totalCount: number;
  readonly repoIds: readonly number[];
}

/** POST /codespaces/start: what applies to a start working in `repoId` (null: no repository). */
interface StartQuery {
  readonly repoId: number | null;
  /** Whether that repository is private, for an organization's "private" secrets. */
  readonly private: boolean;
  /** The agent starting, for a person's secrets selected by agent; null (or absent): only those for "all". */
  readonly agentId?: number | null;
  /**
   * Other repositories the agent may write, for its person's own secrets: at most MAX_ASKED. Beside a `repoId`, only
   * for a secret chosen for this very agent.
   */
  readonly alsoIn?: readonly number[] | undefined;
  /** The person themself, in a codespace of their own: whichever of their agents a secret is for, it's theirs. */
  readonly person?: true | undefined;
}

/** GET /codespaces/reaching: which of an organization's secrets reach `repoId`, a page of them by name. */
interface ReachingQuery {
  readonly repoId: number;
  /** Whether it's private or internal, for an organization's "private" secrets. */
  readonly private: boolean;
  readonly limit: number;
  readonly offset: number;
}

/**
 * One of them, as someone who may list the repository's own secrets is told it: never its value, where else it
 * goes, who set it or what it's held back to, which are the organization's owners' to see.
 */
interface ReachingVal {
  readonly name: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface Reaching {
  readonly totalCount: number;
  readonly secrets: readonly ReachingVal[];
}

/** Most repositories an agent is asked about for its person's secrets, at one start: a call to each. */
const MAX_ASKED = 8;

/** Most of one secret's repositories POST /codespaces/chosen names: at MAX_SECRETS secrets, 2,000 rows. */
const MAX_CHOSEN = 20;

/**
 * POST /codespaces/chosen: a person's secrets for this agent that `repoId`, where it works, doesn't give it. With one,
 * only those chosen for this very agent.
 */
interface ChosenQuery {
  readonly agentId: number;
  readonly repoId: number | null;
  /** This one alone, for the key door's ask; null: every one. */
  readonly name: string | null;
}

interface Chosen {
  readonly name: string;
  /** Its person chose this very agent, rather than all of theirs. */
  readonly byName: boolean;
  /** The repositories it's chosen for, by id, at most MAX_CHOSEN; `more`: there are others. */
  readonly repoIds: readonly number[];
  readonly more: boolean;
}

interface ChosenAnswer {
  readonly secrets: readonly Chosen[];
}

/** POST /codespaces/use: may this start use this held-back secret now (the key door, per request). */
interface UseQuery extends StartQuery {
  readonly name: string;
}

/** Its box and where it may go, while it still applies and is still held back; else why not. */
type UseAnswer =
  | {
      readonly may: true;
      readonly box: string;
      readonly place: KeyPlace.Place;
      /** The level the box was sealed for, when a restore brought it from another (StartSecret's). */
      readonly sealedAs?: string;
    }
  | { readonly may: false; readonly message: string };

/** One of a person's secrets as an agent uses it: its name, and where it's held back to. */
interface AgentSecret {
  readonly name: string;
  readonly place: KeyPlace.Place | null;
}

/** GET /codespaces/agents/:agentId: the secrets at this level the agent uses. */
interface AgentSecrets {
  readonly secrets: readonly AgentSecret[];
}

/** Which agents a person's secret is selected for. */
interface SelectedAgents {
  readonly totalCount: number;
  readonly agentIds: readonly number[];
  /** Whether an agent passed it on to one it made, which keeps it in a list saved without that maker (githost#159). */
  readonly passedOn: boolean;
}

/** One secret as a start gets it: its box, or (with a place) no value at all. */
type StartSecret = {
  readonly name: string;
  readonly updatedAt: number;
  /** The level its box was sealed for (scopeName), when a restore brought it from another; else this one. */
  readonly sealedAs?: string;
} & (
  | { readonly box: string; readonly place: null; readonly shape: null }
  | {
      readonly box: null;
      readonly place: KeyPlace.Place;
      /** What its stand-in looks like. */
      readonly shape: StandInShape;
    }
);

interface StartAnswer {
  readonly secrets: readonly StartSecret[];
}

export type {
  AgentSecret,
  AgentSecrets,
  Agents,
  Chosen,
  ChosenAnswer,
  ChosenQuery,
  SelectedAgents,
  SecretListed,
  StandInShape,
  UseAnswer,
  UseQuery,
  PublicKey,
  PutAnswer,
  PutBody,
  Reaching,
  ReachingQuery,
  ReachingVal,
  Scope,
  SecretVal,
  Secrets,
  Selected,
  StartAnswer,
  StartQuery,
  StartSecret,
  ValueIn,
  MayWrite,
  Visibility,
  Write,
};
export {
  ACTIONS_USE,
  LOGIN_NAME,
  MAX_ASKED,
  MAX_CHOSEN,
  MAX_SECRETS,
  MAX_SECRET_BYTES,
  MAX_SELECTED,
  MAX_SELECTED_AGENTS,
  UNKNOWN_SHAPE,
  boxContext,
  scopeName,
  scopeOf,
};
