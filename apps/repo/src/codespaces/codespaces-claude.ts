// The codespaces-claude aspect's wire types: the two places githost's own agent runtime reads a person's
// Claude credentials from codespace secrets (the wiki's Secrets-variables-and-the-instance).
//
// - The runtime credential: the agent owner's own CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY, at the
//   owner's account level, read by api on every spend so a rotation reaches running agents at their next call.
// - The login: REMOTE_CONTROL_CREDENTIALS_JSON, a person's user secret holding `.credentials.json`'s text, given
//   to one container start at a time under a lease, its refreshed pair written back by the holder. The lease's
//   rules are login-seed-1's (claude-login.md), moved onto the secret's row: the generation is its `version`.
//
// Only api calls these, on its own `codespaces-claude` claim, with the agent auth vouched for; auth, on its own for the
// account, asks the two that answer no box (`kept`, `login/holder`). Every box here is
// sealed to the engine's keys ring; nothing in this Worker opens one.
import type * as KeyPlace from "@githost/lib/key-place";
import * as Codespaces from "./codespaces.ts";

/** The runtime credential's names, in the order they're preferred. */
const RUNTIME_NAMES = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
type RuntimeName = (typeof RUNTIME_NAMES)[number];

/** The login's secret: githost's own name, since Claude Code has no variable for the login. */
const LOGIN_NAME = Codespaces.LOGIN_NAME;

/** How long a lease lasts without renewal: githostd renews it each minute while its session lives. */
const LEASE_MS = 5 * 60_000;

/**
 * Where the agent works (works-in.ts), for an organization's credential, which is for the repositories chosen for it:
 *
 * - `anywhere`: the account is a person's, whose credential is for the agents chosen and goes wherever they work; or
 *   the call isn't one to Claude.
 * - `unsaid`: not worked out yet. One that's for every repository is answered, and any other by name (`byRepo`), so
 *   working it out costs nothing where it doesn't matter.
 * - `repo`: the one it works in, `private` when it's a private or internal one of this account's; null: none.
 */
type RuntimeAt =
  | "anywhere"
  | "unsaid"
  | {
      readonly repo: { readonly id: number; readonly private: boolean } | null;
    };

/** POST /codespaces/claude/runtime: for which agent, as auth named it, and where it works. */
interface RuntimeAsk {
  readonly agentId: number;
  readonly at: RuntimeAt;
}

/** Why there's none for the agent: the nearest to being one is said. */
interface RuntimeWhy {
  /** One for some repositories only, and where the agent works wasn't said: ask again with that. */
  readonly byRepo?: RuntimeName;
  /** One that's for other repositories than the one it works in. */
  readonly notHere?: RuntimeName;
  /** One that's kept here, but that its person hasn't chosen this agent for. */
  readonly notChosen?: RuntimeName;
  /** One that's kept here for other hosts or calls than messages to Claude, with none to choose. */
  readonly elsewhere?: RuntimeName;
}

/** Its answer: the credential's name, its box and where it may go, or none at this level for this agent. */
interface Runtime extends RuntimeWhy {
  readonly runtime: {
    readonly name: RuntimeName;
    readonly box: string;
    /** The engine holds each call to it. Null: any call to Claude. */
    readonly place: KeyPlace.Place | null;
  } | null;
}

/**
 * POST /codespaces/claude/kept: whether `runtime` would answer that agent one, for auth to decide where its session
 * starts. Never the box.
 */
interface RuntimeKept extends RuntimeWhy {
  readonly kept: boolean;
  /** Which one, where it's kept: a Claude plan's token or an API key that's billed, so a start can say who pays. */
  readonly name?: RuntimeName;
}

/** POST /codespaces/claude/login/ask: the pair for a container start that hasn't had it, and the lease. */
interface LoginAsk {
  readonly agentId: number;
  readonly boot: string;
}

/** POST /codespaces/claude/login/hold: the start holding `generation`'s lease, still there, maybe with a refreshed pair. */
interface LoginHold {
  readonly agentId: number;
  readonly boot: string;
  readonly generation: number;
  /** A refreshed pair, sealed by the engine to this secret's context, and when it expires. */
  readonly put: { readonly box: string; readonly expiresAt: number } | null;
  /** Answer the box kept now too: the engine compares a refreshed pair with it before it's put. */
  readonly read: boolean;
  /**
   * The put is `generation`'s own pair, with what the engine learned of it since it was given. Kept only while that's
   * the login's version and nothing was written back; otherwise nothing changes, the lease included.
   */
  readonly noting: boolean;
}

/** POST /codespaces/claude/login/release: the start `boot` lets go, if it holds it. */
interface LoginRelease {
  readonly agentId: number;
  readonly boot: string;
}

/** POST /codespaces/claude/login/refuse: this agent may no longer hold the login; any lease of its goes. */
interface LoginRefuse {
  readonly agentId: number;
}

/** ask's answer. `held`: another start has it, until when (never who). `none`: no login is kept here. */
type LoginGiven =
  | {
      readonly kind: "given";
      readonly box: string;
      readonly generation: number;
      readonly until: number;
    }
  | { readonly kind: "held"; readonly until: number }
  | { readonly kind: "refused" }
  | { readonly kind: "none" };

/**
 * hold's answer. `reseeded`: its person set the login anew, given to the holder once; `lost`: the caller no
 * longer holds it; `gone`: no login is kept.
 */
type LoginHeld =
  | {
      readonly kind: "held";
      readonly until: number;
      readonly kept: boolean;
      /** The box kept now, when it was asked for (LoginHold's `read`). */
      readonly box?: string;
    }
  | {
      readonly kind: "reseeded";
      readonly box: string;
      readonly generation: number;
      readonly until: number;
    }
  | { readonly kind: "lost" }
  | { readonly kind: "gone" };

/**
 * POST /codespaces/claude/login/holder: whether the person keeps a login here, and which of their agents holds its
 * lease now, until when. Never anything of the login.
 */
interface LoginHolding {
  readonly kept: boolean;
  readonly holder: { readonly agentId: number; readonly until: number } | null;
}

export type {
  LoginAsk,
  LoginGiven,
  LoginHeld,
  LoginHold,
  LoginHolding,
  LoginRefuse,
  LoginRelease,
  Runtime,
  RuntimeAsk,
  RuntimeAt,
  RuntimeWhy,
  RuntimeKept,
  RuntimeName,
};
export { LEASE_MS, LOGIN_NAME, RUNTIME_NAMES };
