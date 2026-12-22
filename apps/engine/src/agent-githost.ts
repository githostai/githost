// githost, as the runner of one agent's container, or of a person's own codespace: the engine Worker's calls
// to api's /api/runner, for the container (agent-egress.ts) and about it (container-domain.ts). There's no credential for that
// runner anywhere. Each call is signed here with the engine's own key, for a minute, and names the
// agent: auth reads what it may do from the agent's container's row every time (auth's
// runner-ops.ts verifyContainer), or names the person and their codespace, read from its record (auth's
// codespace-ops.ts verifyMachine). Sent to the instance's public origin, like a computer's, because this
// Worker binds nothing of the platform's.
import { CLAIMS_MS } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import * as KeyPlace from "@githost/lib/key-place";
import { openBox } from "@githost/lib/sealed-box";
import { mayCallClaude } from "@githost/lib/secret-names";
import type * as ClaudeUsage from "./claude-usage.ts";

/** Whose container it is. From repo's seal and row at boot, never from anything the container says. */
interface AgentOf {
  /** The container's runner, which is this object's name and its folder's prefix. */
  readonly runnerId: string;
  readonly ownerId: number;
  readonly agentId: number;
}

/** A person's own codespace, whose container it is: from repo's seal and row at boot, as an agent's. */
interface CodespaceOf {
  readonly runnerId: string;
  /** Whose it is, and the only one it opens for. */
  readonly ownerId: number;
  /** Its name. */
  readonly codespace: string;
}

/** Whose container it is, either kind: what's an agent's alone takes AgentOf. */
type MachineOf = AgentOf | CodespaceOf;

/** The account its calls and seals act for: the agent, or the codespace's person. */
const accountOf = (of: MachineOf): number =>
  "agentId" in of ? of.agentId : of.ownerId;

/** Whose it is, as a log says it. */
const saidOf = (
  of: MachineOf,
): { readonly agent: number } | { readonly codespace: string } =>
  "agentId" in of ? { agent: of.agentId } : { codespace: of.runnerId };

interface AgentGithost {
  /** The instance's public origin (RUNNER_GATEWAY). */
  readonly origin: string;
  /** The engine's service ring (SERVICE_KEYS). */
  readonly serviceKeys: string;
  /** Claude's API's origin (CLAUDE_API). */
  readonly claudeApi: string;
  /**
   * The keys ring codespace secrets are sealed to: what opens the owner's Claude credential and a person's Remote
   * Control login (KEYS_PRIVATE_KEYS), and what seals a refreshed login back (KEYS_PUBLIC_KEYS, the same value repo
   * has). Either "" or undefined: no codespace secret opens here.
   */
  readonly keys: {
    readonly open: string | undefined;
    readonly seal: string;
  };
  readonly send: (request: Request) => Promise<Response>;
}

/**
 * May the agent call Claude: with this API key, or a subscription's token; or not, and why, in words
 * its person can act on.
 */
type AgentSpend =
  | {
      readonly may: true;
      readonly kind: "key" | "token";
      readonly key: string;
      /** Where its owner lets it go: each call to Claude is held to it. Null: any. */
      readonly place: KeyPlace.Place | null;
      /** The agent whose budget let the call go, and takes what it used; undefined: githost said none. */
      readonly budgetId?: number | undefined;
    }
  | {
      readonly may: false;
      readonly message: string;
      /**
       * What the runner reads the cause from: the budget it draws on is spent, so it waits for funds
       * (`budget`), or its owner keeps no Claude secret it may use (`no-key`).
       */
      readonly why?: "budget" | "no-key" | undefined;
    };

/** What a call to Claude used, as its answer said. */
interface AgentUsed {
  /** The engine's id for it: a retry counts once. */
  readonly call: string;
  /** The budget that let it go; undefined: githost works it out. */
  readonly budgetId: number | undefined;
  readonly at: number;
  readonly usage: ClaudeUsage.Used;
}

/** The headers a call for this container carries: the claim, the account to ask, and which codespace. */
async function claimOf(
  githost: AgentGithost,
  of: MachineOf,
): Promise<Readonly<Record<string, string>>> {
  const key = await importSigningKey(githost.serviceKeys, {
    iss: "engine",
    ring: "service",
  });
  const now = Date.now();
  const claim = await signClaims(
    key,
    {
      sub: {
        kind: "service",
        purpose: "agentId" in of ? "container" : "codespace-machine",
        for: accountOf(of),
      },
      aud: ["auth"],
      exp: now + CLAIMS_MS,
      rid: crypto.randomUUID(),
    },
    now,
  );
  return {
    authorization: "Bearer " + claim,
    "x-githost-owner": String(of.ownerId),
    ...("agentId" in of ? {} : { "x-githost-codespace": of.runnerId }),
  };
}

/** One call as the container's runner. */
async function callAs(
  githost: AgentGithost,
  of: MachineOf,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  return await githost.send(
    new Request(new URL(path, githost.origin), {
      method,
      headers: {
        ...(await claimOf(githost, of)),
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
      ...(signal === undefined ? {} : { signal }),
    }),
  );
}

/** How long one report of what a call used waits for githost's answer before it's tried again. */
const USED_MS = 30_000;

/**
 * What one call to Claude used, as Claude's answer said, told to the agent's record: the agent's
 * spend (claude-usage.ts), numbered `seq` in `stream` (spend-outbox.ts), so it's counted once
 * however often it's told; or that the stream is over, and its number needn't be kept. One call.
 * "refused" when githost won't take it, however often it's told, "unproven" when it's the claim it
 * doesn't take; throws when it's away or busy.
 */
async function used(
  githost: AgentGithost,
  of: AgentOf,
  what:
    | (AgentUsed & { readonly stream: string; readonly seq: number })
    | { readonly over: string },
): Promise<"taken" | "refused" | "unproven"> {
  const response = await callAs(
    githost,
    of,
    "POST",
    "/api/runner/claude/used",
    { agent: of.agentId, ...what },
    AbortSignal.timeout(USED_MS),
  );
  await response.body?.cancel();
  const { status } = response;
  if (response.ok) return "taken";
  if (status === 401 || status === 403) return "unproven";
  if (
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 425 &&
    status !== 429
  )
    return "refused";
  throw new Error("githost answered " + String(status));
}

/** What an account's codespace secret is bound to: as repo's Codespaces.boxContext, at an account's level. */
const secretContext = (accountId: number, name: string): string =>
  "codespace-secret a" + String(accountId) + " " + name;

const ANTHROPIC = "https://api.anthropic.com";
/** A key or token nobody could take for a real one. */
const MADE_UP = /^(?:sk-ant-(?:oat01-)?)?stand-in-/;
/**
 * A Claude subscription's token (`claude setup-token`), which only a site administrator may keep
 * (lib's secret-names.ts): Claude Code takes it as CLAUDE_CODE_OAUTH_TOKEN, and Anthropic as a bearer.
 */
const SUBSCRIPTION_TOKEN = /^sk-ant-o[ar]t/;

/** How every key of Anthropic's begins (platform.claude.com, "Get an API key"). */
const ANTHROPICS = /^sk-ant-/;

/** Whether this key or token may go to CLAUDE_API: to Anthropic any, and to a stand-in only a made-up one. */
const maySend = (githost: AgentGithost, key: string): boolean =>
  githost.claudeApi === ANTHROPIC || MADE_UP.test(key);

/**
 * `spend`, unless it would send a real key somewhere that isn't Anthropic: a test instance's CLAUDE_API
 * names a stand-in, and one left there would be handed every key.
 */
function onlyToAnthropic(githost: AgentGithost, spend: AgentSpend): AgentSpend {
  if (!spend.may || maySend(githost, spend.key)) return spend;
  console.error(
    JSON.stringify({
      event: "claude-api",
      message:
        "CLAUDE_API isn't " +
        ANTHROPIC +
        ", so only a made-up key (stand-in-…) is sent there. This one wasn't",
      kind: spend.kind,
    }),
  );
  return {
    may: false,
    message:
      "This githost is set to call a stand-in for Claude, so it won't send a real key",
  };
}

/**
 * May this agent call Claude now, and with what key: asked before every call (`ask`: a message's id,
 * which its budget is asked for, or undefined for one that spends nothing) and every start, and
 * kept by nobody, so a key removed or an agent revoked stops at the next. Throws when githost doesn't
 * answer, which is no answer about the key.
 */
async function spendOf(
  githost: AgentGithost,
  of: AgentOf,
  ask:
    | {
        readonly call: string;
        readonly model: string | null;
        readonly effort: string | null;
      }
    | { readonly start: true }
    | undefined,
): Promise<AgentSpend> {
  const response = await callAs(githost, of, "POST", "/api/runner/claude", ask);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("githost answered " + String(response.status));
  }
  const answer: unknown = await response.json();
  const part = (name: string): unknown => Reflect.get(Object(answer), name);
  if (part("may") !== true) {
    const message = part("message");
    const why = part("why");
    return {
      may: false,
      message:
        typeof message === "string"
          ? message
          : "This agent may not call Claude",
      why: why === "budget" || why === "no-key" ? why : undefined,
    };
  }
  const budgetId = part("budgetId");
  const from = (spend: AgentSpend): AgentSpend =>
    spend.may && typeof budgetId === "number" ? { ...spend, budgetId } : spend;
  const box = part("box");
  const name = part("name");
  // The owner's own Codespaces secret (the wiki's Secrets-variables-and-the-instance), opened in memory for this
  // call only. A value pasted with a trailing newline is the same token.
  if (name !== "CLAUDE_CODE_OAUTH_TOKEN" && name !== "ANTHROPIC_API_KEY")
    throw new Error("githost answered a Claude credential with no name");
  const key =
    typeof box === "string" && githost.keys.open !== undefined
      ? (
          await openBox(githost.keys.open, secretContext(of.ownerId, name), box)
        )?.trim()
      : undefined;
  if (key === undefined || key === "")
    return {
      may: false,
      message:
        "githost can't open this agent's " +
        name +
        " codespace secret: set it again",
      why: "no-key",
    };
  const place = placeIn(part("place"));
  // Kept with no limits, only its form says whose it is: another service's isn't sent to Claude.
  if (
    name === "ANTHROPIC_API_KEY" &&
    place === null &&
    !ANTHROPICS.test(key) &&
    !MADE_UP.test(key)
  )
    return {
      may: false,
      message:
        "ANTHROPIC_API_KEY isn't in the form of Anthropic's keys, which begin with sk-ant-, so agents can't run on it. To run them on githost, save a Claude API key under that name. A key for another service can be kept under Settings › Keys",
      why: "no-key",
    };
  return from(
    onlyToAnthropic(githost, {
      may: true,
      kind:
        name === "CLAUDE_CODE_OAUTH_TOKEN" || SUBSCRIPTION_TOKEN.test(key)
          ? "token"
          : "key",
      key,
      place,
    }),
  );
}

/** The place githost answered with a credential; none from an api deployed before it said one. */
function placeIn(value: unknown): KeyPlace.Place | null {
  if (value === null || value === undefined) return null;
  const place = KeyPlace.readPlace(value);
  if (typeof place === "string")
    throw new Error("githost answered a Claude credential's place: " + place);
  return place;
}

/**
 * Whether Anthropic still takes the key (GET /v1/models, which costs nothing), asked as a container
 * starts: a key withdrawn since it was given refuses the start in Anthropic's words, rather than
 * starting a container whose every call fails. undefined when it takes the key, or doesn't answer
 * well, which is no word about the key. Only for an API key, sent only where spendOf allowed it, and not for one
 * whose owner left this call out: the agent's first message finds a bad one.
 */
async function keyRefused(
  githost: AgentGithost,
  spend: AgentSpend,
): Promise<string | undefined> {
  if (
    !spend.may ||
    spend.kind !== "key" ||
    !mayCallClaude(spend.place, "GET", "/v1/models")
  )
    return undefined;
  let response: Response;
  try {
    response = await githost.send(
      new Request(githost.claudeApi + "/v1/models?limit=1", {
        headers: { "x-api-key": spend.key, "anthropic-version": "2023-06-01" },
        redirect: "manual",
      }),
    );
  } catch {
    return undefined;
  }
  if (response.status !== 401 && response.status !== 403) {
    await response.body?.cancel();
    return undefined;
  }
  const answer: unknown = await response.json().catch(() => null);
  const said: unknown = Reflect.get(
    Object(Reflect.get(Object(answer), "error")),
    "message",
  );
  return (
    "Anthropic refused this agent's Claude key: " +
    (typeof said === "string"
      ? said.split(spend.key).join("[the key]").slice(0, 300)
      : "set another")
  );
}

export type {
  AgentGithost as Githost,
  AgentOf as Of,
  CodespaceOf,
  MachineOf,
  AgentSpend as Spend,
  AgentUsed as Used,
};
export {
  accountOf,
  callAs,
  claimOf,
  keyRefused,
  maySend,
  saidOf,
  secretContext,
  spendOf,
  used,
};
