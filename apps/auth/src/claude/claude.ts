// The claude aspect's wire types: what a container's agent may do with its owner's Claude credential. The
// credential is the account's Codespaces secret (CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY), in its keys
// object (repo's codespaces-claude aspect), sealed to the engine: auth neither keeps it nor reads it.

/**
 * POST /claude-login/standing's answer: whether the container's agent may hold its person's login now. `agent` on a
 * refusal names the agent and its person when it's this account's, so its lease there can be let go.
 */
type ClaudeLoginStanding =
  | {
      readonly may: true;
      readonly agentId: number;
      readonly personId: number;
    }
  | {
      readonly may: false;
      readonly agent: {
        readonly agentId: number;
        readonly personId: number;
      } | null;
    };

/**
 * GET /claude-login's answer, for the person themself: whether they keep a Remote Control login, and which agent
 * holds its lease now, until when. Never anything of the login.
 */
interface ClaudeLoginHolding {
  readonly kept: boolean;
  readonly holder: { readonly agentId: number; readonly until: number } | null;
}

/**
 * Whether this instance runs agents in its containers (AGENT_CONTAINERS). Off, no
 * start picks a container, and no container may call Claude.
 */
function containersOn(setting: string): boolean {
  return setting === "on";
}

/** GET /claude's `?agent=` for one that isn't made yet: starting a program asks before it makes its lead. */
const NEW_AGENT = "new";

/**
 * GET /claude, for the account's own people: whether this instance runs agents in its containers and, with `?agent=`,
 * whether that agent, or one made next (`new`), could run there now. Never anything of the credential but the name it's kept as, which says who pays.
 */
interface ClaudeHere {
  readonly containers: boolean;
  /** null: no agent was named, or this instance runs no containers. */
  readonly credential:
    | {
        readonly state: "kept";
        readonly secret?: string | undefined;
        /** An organization's, for some of its repositories only: an agent has it when it works in one. */
        readonly byRepo?: true | undefined;
      }
    /** `elsewhere`: a secret kept under a credential's name, limited to other hosts or calls than messages to Claude. */
    | { readonly state: "none"; readonly elsewhere?: string | undefined }
    | { readonly state: "not-chosen"; readonly secret: string }
    | null;
}

/**
 * POST /claude/spend's answer: may this agent call Claude now, as auth sees it. It's asked for
 * every call, so an agent revoked stops at its next. A refusal's `message` is what
 * the agent's session shows. A spent budget is refused here too, once containers' spend is counted.
 */
type ClaudeSpend =
  | {
      readonly may: true;
      readonly ownerId: number;
      /** An organization's credential is for the repositories chosen for it. */
      readonly ownerType: "User" | "Organization" | "Bot";
      /** The agent the claim names: which of its owner's credentials are for it is the keys object's to say. */
      readonly agentId: number;
      /** What the agent hears if its owner keeps no credential, which api asks the keys object. */
      readonly noKey: string;
      /** The budget that let the call go, and takes what it costs; null: no call was named. */
      readonly budgetId: number | null;
    }
  | { readonly may: false; readonly why: string; readonly message: string };

/** A container's start, which calls no Claude: POST /claude/spend?start=1, with no body. */
interface ClaudeStart {
  readonly start: true;
}

/**
 * What the engine asks POST /claude/spend for: a message call, a container's start, or null (no body) for a call that
 * spends nothing, such as a token count.
 */
type ClaudeAsk = ClaudeCall | ClaudeStart | null;

/** POST /claude/spend's body, for a message call: the id its use is counted under. */
interface ClaudeCall {
  readonly call: string;
  /** The model and effort the message asks for, as the engine read its body; null: it named none. */
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
}

export type {
  ClaudeLoginHolding as LoginHolding,
  ClaudeHere as Here,
  ClaudeSpend as Spend,
  ClaudeAsk as Ask,
  ClaudeCall as Call,
  ClaudeLoginStanding as LoginStanding,
};
export { NEW_AGENT, containersOn };
