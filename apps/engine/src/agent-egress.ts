// ContainerEgress for an agent's container (container-domain.ts): what answers it at
// http://gateway.internal. The container is on the internet and calls githost's public address as
// anyone does, with the agent's own token; here go only the calls that need something it mustn't hold
// (docs/contributing/secrets.md):
//
//   /api/runner/…      the runner protocol, with the engine's claim for this agent's container
//   /claude/v1/…       Claude's API, with the Claude key its owner gave
//   /agent-key/<session>   a saved key the agent was just given, set on this running machine's key door (githost#757)
//   /disk/<name>       the agent's saved home folder (a codespace's agents' conversations), under its own prefix in R2: each object's
//                      SHA-256 checked by R2 as it's written (x-githost-sha256), and an etag with
//                      If-Match / If-None-Match, so a write lands only over the version its writer saw
//   /disk/             the names saved there, a page at a time (?cursor= the last page's), so githostd
//                      can find and delete what a save that failed left behind
//
// Anyone in the container can call these: the agent's code can read all that githostd can. So they
// answer whose container it is (the props, set by ContainerDomain at the start), never what a call
// says, and do only what this one agent may. Whatever credential a call carries is dropped.
//
// Subrequests: the runner protocol 1, a key 1 (the machine's object, which asks githost once), the disk 1 (R2, a page of names included), Claude 3 (may it, the call, and what it
// used, handed to the container's object after the answer ends, once more if that fails: 4).
import { errorText, failureLine } from "@githost/lib/failure-line";
import * as AgentLogin from "./agent-login.ts";
import type { R2Bucket, R2Object } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { mayCallClaude } from "@githost/lib/secret-names";
import * as AgentGithost from "./agent-githost.ts";
import { GATEWAY_HOST } from "./agent-start.ts";
import * as ClaudeSlow from "./claude-slow.ts";
import * as ClaudeUsage from "./claude-usage.ts";
import type * as AgentKeys from "./agent-keys.ts";
import * as CodespaceSecrets from "./codespace-secrets.ts";
import * as Door from "./door.ts";
import * as MachineTools from "./machine-tools.ts";

/**
 * The runner protocol, without CI's part, and without what's the engine's own: `claude`, whose answer
 * holds the key, and `ended`, which starts the container again.
 */
const RUNNER_CALLS: Door.Place["calls"] = [
  ["GET", /^\/api\/runner$/],
  ["POST", /^\/api\/runner\/jobs\/take$/],
  ["POST", /^\/api\/runner\/jobs\/[A-Za-z0-9_-]+\/ack$/],
  ["POST", /^\/api\/runner\/report$/],
  ["POST", /^\/api\/runner\/sessions\/[A-Za-z0-9_-]+\/(?:state|token)$/],
  [
    "PUT",
    /^\/api\/runner\/sessions\/[A-Za-z0-9_-]+\/(?:transcript|changes|apps)$/,
  ],
  // A picture its agent looked at (githost#764).
  [
    "PUT",
    /^\/api\/runner\/sessions\/[A-Za-z0-9_-]+\/transcript\/pictures\/[0-9a-f]{64}$/,
  ],
  // What one of its subagents did, by the call that started it (githost#612).
  [
    "PUT",
    /^\/api\/runner\/sessions\/[A-Za-z0-9_-]+\/transcript\/subagents\/[A-Za-z0-9_-]{1,128}$/,
  ],
];
/**
 * A codespace's as well: what it's opened on and its devcontainer.json as it is now, for its setup, and what its
 * terminal's `git` and `gh` use, as its person. An agent's container has none of these.
 */
const CODESPACE_CALLS: Door.Place["calls"] = [
  ...RUNNER_CALLS,
  ["GET", /^\/api\/runner\/codespace$/],
  ["POST", /^\/api\/runner\/devcontainer$/],
  ["POST", /^\/api\/runner\/credential$/],
];
const RUNNER_HEADERS = [
  "accept",
  "content-digest",
  "content-length",
  "content-type",
  "user-agent",
];

/**
 * githostd's answer to githost's keep of a closed codespace's work (program#474). Once githost has it, the
 * codespace goes to sleep at once: nobody may open it now, so nothing would wake it before its end.
 */
const KEEP_CALLS: Door.Place["calls"] = [
  ["POST", /^\/api\/runner\/keep\/[A-Za-z0-9_-]+$/],
];

/** What Claude Code calls, and nothing that makes or shows a key, a file or a batch. */
const CLAUDE_CALLS: Door.Place["calls"] = [
  ["POST", /^\/v1\/messages$/],
  ["POST", /^\/v1\/messages\/count_tokens$/],
  ["GET", /^\/v1\/models(?:\/[A-Za-z0-9._-]+)?$/],
];
const CLAUDE_HEADERS = [
  "accept",
  "anthropic-",
  "content-length",
  "content-type",
  "user-agent",
  "x-app",
  "x-claude-code-",
  "x-stainless-",
];

/** A saved object's name: one segment, so nothing in it climbs out of the prefix. */
const DISK_NAME = /^\/disk\/([A-Za-z0-9][A-Za-z0-9._-]{0,199})$/;

/**
 * A download of what a retired agent's machine couldn't save (crates/githostd/src/kept_zip.rs), or of what only a
 * codespace soon deleted has (last_zips.rs), on its way in pieces that become one object: the object, then nothing, an upload, or an upload's piece or its end.
 */
const DISK_UPLOAD =
  /^\/disk\/(left-[a-z0-9]{1,20}\.zip)\/uploads(?:\/([^/]{1,1024})(?:\/([1-9][0-9]{0,3}|complete))?)?$/;

interface AgentEgress {
  readonly of: AgentGithost.Of;
  /**
   * This start of the container (ContainerDomain's); absent for one started before starts had one,
   * whose intercept a deploy carried over with its old props: it may do everything but sign in.
   */
  readonly boot: string | undefined;
  readonly githost: AgentGithost.Githost;
  /** AgentLogin.login's. */
  readonly holdsLoginOf: (person: number) => Promise<boolean>;
  /** AgentLogin.login's. */
  readonly loginOf: () => Promise<number | undefined>;
  /** Agents' saved folders. */
  readonly folders: R2Bucket;
  /** Work that goes on after the answer: what a call to Claude used, handed over. */
  readonly afterwards: (work: Promise<unknown>) => void;
  /** What a call to Claude used, kept by the container's object until githost has counted it. */
  readonly owe: (used: AgentGithost.Used) => Promise<void>;
  /** Its secrets and keys as its session is launched, in place of those it had (ContainerDomain's launch). */
  readonly launch: () => Promise<
    CodespaceSecrets.AgentsSecrets | CodespaceSecrets.Unread
  >;
  readonly give: Give;
}

/** Where the saved folder of the agent whose container is `runnerId` is kept. */
const prefixOf = (runnerId: string): string => runnerId + "/";

const notServed = (): HttpError =>
  new HttpError({
    status: 404,
    type: "agent-egress",
    message:
      "gateway.internal answers /api/runner, /claude and /disk; call githost by its public address",
  });

/**
 * What a codespace's container reaches here: the runner protocol, its own disk's save, its agents' conversations as
 * githostd keeps them outside that disk (/disk/, under its own prefix), the secrets of an agent whose session runs
 * there, and githost's own programs as the machine image has them (machine-tools.ts), which anyone's machine has.
 */
interface CodespaceEgress {
  readonly of: AgentGithost.CodespaceOf;
  readonly githost: AgentGithost.Githost;
  readonly folders: R2Bucket;
  /** Save its whole disk (ContainerDomain's saveDisk). */
  readonly saveDisk: () => Promise<{
    readonly size: number;
    readonly at: number;
  }>;
  /** Put it to sleep, without waiting for its disk to be saved (ContainerDomain's kept). */
  readonly sleep: () => Promise<void>;
  /** Hosts no saved key goes to (AgentKeys.answeredElsewhere). */
  readonly elsewhere: ReadonlySet<string>;
  /** Stand-ins for the saved keys and held-back secrets of a session there, by name (ContainerDomain's hold). */
  readonly hold: (
    session: string,
    held: readonly AgentKeys.HeldKey[],
    plain: readonly string[],
    repoId: number | null,
  ) => Promise<Readonly<Record<string, string>>>;
  readonly give: Give;
}

/** A key just given to the agent of `session`, for this running machine's key door (ContainerDomain's give). */
type Give = (
  session: string,
  key: { readonly id: string; readonly name: string },
) => Promise<CodespaceSecrets.Given>;

/** Where githostd in a codespace asks for its disk to be saved: answered {size, at} once it is. */
const SAVED_DISK = "/saved-disk";

/** Where githostd asks for the secrets of the agent whose session it's launching. */
const AGENT_SECRETS = /^\/agent-secrets\/([\w-]{1,200})$/;

/** What that agent is given (codespace-secrets.ts), by `ask`: one call to githost, and one to the machine's object. */
async function agentSecrets(
  request: Request,
  ask: () => Promise<CodespaceSecrets.AgentsSecrets | CodespaceSecrets.Unread>,
): Promise<Response> {
  if (request.method !== "POST")
    throw new HttpError({ status: 405, type: "method", message: "POST" });
  await request.body?.cancel();
  const secrets = await ask();
  if ("unread" in secrets)
    throw new HttpError({
      status: secrets.unread.final ? 409 : 503,
      type: "secrets-unread",
      message: secrets.unread.message,
    });
  return Response.json(secrets, { headers: { "cache-control": "no-store" } });
}

/** Where githostd asks for a saved key its agent was just given, while its session is there: {id, name}. */
const AGENT_KEY = /^\/agent-key\/([\w-]{1,200})$/;

/** Set on the key door, or why not. One call to the machine's object, which asks githost once. */
async function agentKey(
  request: Request,
  session: string,
  give: Give,
): Promise<Response> {
  if (request.method !== "POST")
    throw new HttpError({ status: 405, type: "method", message: "POST" });
  const body: unknown = await request.json().catch(() => undefined);
  const id: unknown = Reflect.get(Object(body), "id");
  const name: unknown = Reflect.get(Object(body), "name");
  if (typeof id !== "string" || typeof name !== "string")
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "{id, name}: a saved key's",
    });
  return Response.json(await give(session, { id, name }), {
    headers: { "cache-control": "no-store" },
  });
}

/** One image's set of githost's own programs. One R2 call. */
async function machineTools(
  request: Request,
  digest: string,
  egress: CodespaceEgress,
): Promise<Response> {
  if (request.method !== "GET")
    throw new HttpError({ status: 405, type: "method", message: "GET" });
  const found = await egress.folders.get(MachineTools.keyOf(digest));
  if (found === null) throw notServed();
  return new Response(found.body, {
    headers: {
      "content-length": String(found.size),
      "content-type": "application/gzip",
    },
  });
}

async function saveDisk(
  request: Request,
  egress: CodespaceEgress,
): Promise<Response> {
  if (request.method !== "POST")
    throw new HttpError({ status: 405, type: "method", message: "POST" });
  await request.body?.cancel();
  try {
    const { size, at } = await egress.saveDisk();
    return Response.json({ size, at });
  } catch (error) {
    console.error(
      failureLine(`codespace disk: not saved ${egress.of.runnerId}`, error),
    );
    throw new HttpError({
      status: 503,
      type: "not-saved",
      message: "The disk couldn't be saved. Try again shortly",
    });
  }
}

/** The runner protocol: githostd's calls, as this container's runner. */
async function runner(
  request: Request,
  url: URL,
  egress: AgentEgress | CodespaceEgress,
  calls: Door.Place["calls"] = "agentId" in egress.of
    ? RUNNER_CALLS
    : CODESPACE_CALLS,
): Promise<Response> {
  const place: Door.Place = {
    origin: egress.githost.origin,
    calls,
    headers: RUNNER_HEADERS,
  };
  if (!Door.allows(place, request.method, url.pathname)) throw notServed();
  return await Door.passOn(
    place,
    request,
    {
      who:
        "agentId" in egress.of
          ? "agent " + String(egress.of.agentId)
          : "codespace " + egress.of.runnerId,
      path: url.pathname,
      search: url.search,
      add: await AgentGithost.claimOf(egress.githost, egress.of),
      using: "container-claim",
      hide: [],
    },
    egress.githost.send,
  );
}

/** A codespace's kept work, passed on to githost: a 2xx puts it to sleep. Two calls: githost's, then its object's. */
async function keep(
  request: Request,
  url: URL,
  egress: CodespaceEgress,
): Promise<Response> {
  const response = await runner(request, url, egress, KEEP_CALLS);
  if (response.ok)
    await egress.sleep().catch((error: unknown) => {
      // Its checks still end it: githost answers them as for any codespace whose access has ended.
      console.error(
        failureLine(
          `codespace keep: not put to sleep ${egress.of.runnerId}`,
          error,
        ),
      );
    });
  return response;
}

/**
 * An error as Claude's API words one, so Claude Code shows its message. It tries again for about an
 * hour after a 401, 403, 429 or 5xx, with the container up, and ends its turn at a 400: so what trying
 * again can't change is a 400, and what it might is a 503.
 */
function claudeError(status: number, type: string, message: string): Response {
  return Response.json({ type: "error", error: { type, message } }, { status });
}

/** The error type of a call refused because the agent's budget is spent: the runner's cause `budget`. */
const BUDGET_EXCEEDED = "budget_exceeded_error";

/**
 * The error type of a call refused because there's no Claude secret the agent may use, and what its
 * message begins with, whichever the runner finds: its cause `no-key` (githostd's harness.rs).
 */
const NO_KEY = "no_key_error";
const NO_KEY_SAYS = "This agent has no Claude secret it can use. ";

/** A call to Claude on the owner's key, once githost says this agent may. */
async function claude(
  request: Request,
  url: URL,
  egress: AgentEgress,
): Promise<Response> {
  const place: Door.Place = {
    origin: egress.githost.claudeApi,
    calls: CLAUDE_CALLS,
    headers: CLAUDE_HEADERS,
  };
  const path = url.pathname.slice("/claude".length);
  if (!Door.allows(place, request.method, path)) {
    await request.body?.cancel();
    return claudeError(
      404,
      "not_found_error",
      "githost passes on messages, token counts and models, and not this call",
    );
  }
  const came = Date.now();
  // A message call names itself: githost says whose budget lets it go, and what it used is told there.
  const call = crypto.randomUUID();
  const message =
    path === "/v1/messages" ? await messageOf(request) : undefined;
  if (message === "too large")
    return claudeError(
      413,
      "request_too_large",
      "A message's body is at most " +
        String(MESSAGE_MOST / 1024 / 1024) +
        " MB, as Claude's own API takes",
    );
  let spend: AgentGithost.Spend;
  try {
    spend = await AgentGithost.spendOf(
      egress.githost,
      egress.of,
      message === undefined ? undefined : { call, ...message.named },
    );
  } catch (error) {
    console.error(
      failureLine(
        `agent-egress: may it spend ${String(egress.of.agentId)}`,
        error,
      ),
    );
    if (!request.bodyUsed) await request.body?.cancel();
    // Claude Code tries again after a 503, and it's githost that's away, not the key.
    return claudeError(
      503,
      "api_error",
      "githost couldn't check this agent's Claude key. Try again shortly",
    );
  }
  if (!spend.may) {
    if (!request.bodyUsed) await request.body?.cancel();
    // A spent budget and a missing secret each have a type of their own, so the runner knows the cause:
    // it ends the turn (a 400), and the session sleeps until there are funds, or a secret.
    switch (spend.why) {
      case "budget":
        return claudeError(400, BUDGET_EXCEEDED, spend.message);
      case "no-key":
        return claudeError(400, NO_KEY, NO_KEY_SAYS + spend.message);
      default:
        return claudeError(400, "invalid_request_error", spend.message);
    }
  }
  if (!mayCallClaude(spend.place, request.method, path)) {
    if (!request.bodyUsed) await request.body?.cancel();
    return claudeError(
      404,
      "not_found_error",
      "This agent's Claude key is limited to other calls than this one",
    );
  }
  const allowedMs = Date.now() - came;
  const asked =
    message === undefined
      ? undefined
      : { call, budgetId: spend.budgetId, message, came, allowedMs };
  let answer: Response;
  try {
    answer = await Door.passOn(
      place,
      message === undefined ? request : resent(request, message),
      {
        who: "agent " + String(egress.of.agentId),
        path,
        search: url.search,
        add:
          spend.kind === "key"
            ? { "x-api-key": spend.key }
            : { authorization: "Bearer " + spend.key },
        using: "claude-" + spend.kind,
        hide: [spend.key],
      },
      egress.githost.send,
    );
  } catch (error) {
    // Claude Code tries again, so without this a wait spent so would look like its own.
    if (asked !== undefined)
      logSlow(
        egress,
        { ...asked, beganMs: undefined },
        undefined,
        false,
        undefined,
      );
    throw error;
  }
  const went =
    asked === undefined ? undefined : { ...asked, beganMs: Date.now() - came };
  if (went !== undefined && !answer.ok)
    logSlow(egress, went, answer.status, true, undefined);
  // Anthropic refused the key itself, which stays refused until someone gives another: its own words,
  // as a 400 (claudeError).
  if (answer.status === 401 || answer.status === 403)
    return new Response(answer.body, { status: 400, headers: answer.headers });
  return went !== undefined && answer.ok
    ? counted(answer, egress, went)
    : answer;
}

/** A line for a message call that was refused or slow, as it ends (claude-slow.ts); none for any other. */
function logSlow(
  egress: AgentEgress,
  { call, message, came, allowedMs, beganMs }: Went,
  status: number | undefined,
  whole: boolean,
  used: ClaudeUsage.Used | undefined,
): void {
  const line = ClaudeSlow.lineOf({
    agent: egress.of.agentId,
    call,
    ...message.named,
    status,
    allowedMs,
    beganMs,
    endedMs: Date.now() - came,
    whole,
    used,
  });
  if (line !== undefined) console.log(line);
}

/**
 * The most a message's body may be: Claude's own API refuses more. It's held in memory while it's read
 * for what it asks, so this bounds what one call can take of the isolate's 128 MB.
 */
const MESSAGE_MOST = 32 * 1024 * 1024;

/** A message call's body, read whole: its text, and what it asks, when that can be read. */
interface Message {
  readonly text: string;
  /**
   * The model and effort (`output_config.effort`) it asks for, held at githost to what its session
   * may use; null where it names none, or not as a string.
   */
  readonly named: {
    readonly model: string | null;
    readonly effort: string | null;
  };
  readonly asks:
    | {
        readonly model: string;
        /** The most output tokens it may be answered with. */
        readonly maxTokens: number;
        /** In fast mode, at its higher price. */
        readonly fast: boolean;
        /** In the US alone, at its higher price. */
        readonly us: boolean;
      }
    | undefined;
}

/**
 * The body of a POST /v1/messages; asks undefined when it doesn't read (Anthropic refuses it), and
 * "too large" past MESSAGE_MOST, by its stated length before it's read, or by what it came to.
 */
async function messageOf(request: Request): Promise<Message | "too large"> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MESSAGE_MOST) {
    await request.body?.cancel();
    return "too large";
  }
  const text = await request.text();
  if (text.length > MESSAGE_MOST) return "too large";
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { text, named: { model: null, effort: null }, asks: undefined };
  }
  const model: unknown = Reflect.get(Object(json), "model");
  const maxTokens: unknown = Reflect.get(Object(json), "max_tokens");
  const effort: unknown = Reflect.get(
    Object(Reflect.get(Object(json), "output_config")),
    "effort",
  );
  return {
    text,
    named: {
      model: typeof model === "string" && model !== "" ? model : null,
      effort: typeof effort === "string" && effort !== "" ? effort : null,
    },
    asks:
      typeof model === "string" &&
      typeof maxTokens === "number" &&
      Number.isSafeInteger(maxTokens) &&
      maxTokens > 0
        ? {
            model,
            maxTokens,
            fast: Reflect.get(Object(json), "speed") === "fast",
            us: Reflect.get(Object(json), "inference_geo") === "us",
          }
        : undefined,
  };
}

/** The call as it goes to Claude: its body as sent. */
function resent(request: Request, { text }: Message): Request {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    method: request.method,
    headers,
    body: text,
  });
}

/** A message call that went: its id, the budget that let it go, and what it asked. */
interface Went {
  readonly call: string;
  readonly budgetId: number | undefined;
  readonly message: Message;
  /** When it came, and how long after that githost let it go, and Claude's answer began (claude-slow.ts). */
  readonly came: number;
  readonly allowedMs: number;
  /** undefined: it never did. */
  readonly beganMs: number | undefined;
}

/**
 * A message's answer passed on as it comes, and what Claude says it used handed to the container's
 * object once it ends, which tells githost until it's counted (spend-outbox.ts): the agent's spend.
 *
 * An answer cut off on its way (the client gone, the connection broken) was still written, and billed,
 * so it's counted too: a stream at what it reckons its text came to, and a whole message that couldn't
 * be read at all at the most it could have written. Only an answer that said nothing of a model when it
 * ended, or a stream cut before it began, isn't.
 */
function counted(answer: Response, egress: AgentEgress, went: Went): Response {
  const { call, budgetId, message } = went;
  if (answer.body === null) return answer;
  const type = answer.headers.get("content-type") ?? "";
  const { body, used, ended } = ClaudeUsage.reading(
    answer.body,
    type,
    message.asks,
  );
  egress.afterwards(
    Promise.all([used, ended]).then(async ([read, whole]) => {
      logSlow(egress, went, answer.status, whole, read);
      const usage = owed(
        read,
        whole,
        type.includes("text/event-stream"),
        message,
      );
      if (usage === undefined) return;
      const spent = { call, budgetId, at: Date.now(), usage };
      try {
        // Once more, at once, if the object restarts under it: the same call twice is counted once.
        await egress.owe(spent).catch(() => egress.owe(spent));
      } catch (error) {
        console.error(
          JSON.stringify({
            event: "claude-used",
            agent: egress.of.agentId,
            call,
            usage,
            error: errorText(error),
          }),
        );
      }
    }),
  );
  return new Response(body, {
    status: answer.status,
    statusText: answer.statusText,
    headers: answer.headers,
  });
}

/**
 * What a call is counted at: what its answer said it used, read whole; for one cut off, that with its
 * output no more than it could have written (its max_tokens); and for a whole message that couldn't be
 * read, all it could have written. Undefined when there's nothing to count.
 */
function owed(
  read: ClaudeUsage.Used | undefined,
  whole: boolean,
  streamed: boolean,
  { asks }: Message,
): ClaudeUsage.Used | undefined {
  if (whole || asks === undefined) return read;
  if (read !== undefined)
    return { ...read, output: Math.min(read.output, asks.maxTokens) };
  if (streamed) return undefined;
  return {
    model: asks.model,
    input: 0,
    output: asks.maxTokens,
    cacheCreation: 0,
    cacheRead: 0,
    cacheCreation1h: 0,
    fast: asks.fast,
    us: asks.us,
    searches: 0,
  };
}

/** The object's SHA-256, hex: sent with a write, and answered with a read of one written so. */
const SHA256 = "x-githost-sha256";

const hexOf = (b: ArrayBuffer): string =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** The most names a page of the saved folder lists: R2's own most. */
const LIST_PAGE = 1000;

/** A page of the names in the agent's saved folder, from `?cursor=`. One R2 call. */
async function diskNames(
  request: Request,
  url: URL,
  egress: AgentEgress | CodespaceEgress,
): Promise<Response> {
  if (request.method !== "GET")
    throw new HttpError({ status: 405, type: "method", message: "GET" });
  const prefix = prefixOf(egress.of.runnerId);
  const cursor = url.searchParams.get("cursor");
  const page = await egress.folders.list({
    prefix,
    limit: LIST_PAGE,
    ...(cursor === null ? {} : { cursor }),
  });
  return Response.json({
    names: page.objects.map((o) => o.key.slice(prefix.length)),
    cursor: page.truncated ? page.cursor : null,
  });
}

/** One object of what this container saved: read, written whole, or deleted. One R2 call. */
async function disk(
  request: Request,
  url: URL,
  egress: AgentEgress | CodespaceEgress,
): Promise<Response> {
  if (url.pathname === "/disk/") return await diskNames(request, url, egress);
  const name = DISK_NAME.exec(url.pathname)?.[1];
  if (name === undefined) throw notServed();
  const key = prefixOf(egress.of.runnerId) + name;
  switch (request.method) {
    case "GET": {
      const found = await egress.folders.get(key);
      if (found === null)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "Nothing is saved by that name",
        });
      const sha256 = found.checksums.sha256;
      return new Response(found.body, {
        headers: {
          "content-length": String(found.size),
          "content-type": "application/octet-stream",
          etag: found.httpEtag,
          // What R2 checked as it took the object: the container checks what it got against it.
          ...(sha256 === undefined ? {} : { [SHA256]: hexOf(sha256) }),
        },
      });
    }
    case "PUT": {
      // R2 takes a stream only with its length. An empty object has no body.
      if (
        request.body !== null &&
        request.headers.get("content-length") === null
      ) {
        await request.body.cancel();
        throw new HttpError({
          status: 411,
          type: "length-required",
          message: "Say how long it is (Content-Length)",
        });
      }
      // R2 refuses bytes that aren't what the container hashed: nothing damaged on the way is kept.
      const sha256 = request.headers.get(SHA256);
      if (sha256 !== null && !/^[0-9a-f]{64}$/.test(sha256)) {
        await request.body?.cancel();
        throw new HttpError({
          status: 400,
          type: "contract",
          message: SHA256 + " is 64 lowercase hex digits",
        });
      }
      // Written only over the version the container last saw (or only where there's none), so two
      // containers saving one agent can't both win: githostd's manifest (memory.rs).
      const onlyIf = new Headers();
      for (const h of ["if-match", "if-none-match"]) {
        const v = request.headers.get(h);
        if (v !== null) onlyIf.set(h, v);
      }
      let put: R2Object | null;
      try {
        // put with onlyIf answers null when the condition fails: called apart, its overload says so.
        const hashed = sha256 === null ? {} : { sha256 };
        put =
          [...onlyIf.keys()].length === 0
            ? await egress.folders.put(key, request.body, hashed)
            : await egress.folders.put(key, request.body, {
                ...hashed,
                onlyIf,
              });
      } catch (e) {
        if (sha256 === null) throw e;
        throw new HttpError({
          status: 422,
          type: "damaged",
          message: `Not kept: R2 didn't take it as the bytes hashed (${e instanceof Error ? e.message : String(e)})`,
        });
      }
      if (put === null)
        throw new HttpError({
          status: 412,
          type: "precondition",
          message: "Not kept: it was written since by someone else",
        });
      return new Response(null, {
        status: 204,
        headers: { etag: put.httpEtag },
      });
    }
    case "DELETE":
      await egress.folders.delete(key);
      return new Response(null, { status: 204 });
    default:
      throw new HttpError({
        status: 405,
        type: "method",
        message: "GET, PUT or DELETE",
      });
  }
}

/**
 * One step of an upload in pieces: begun, a piece, finished or given up. One R2 call; a finish asked again, two. One
 * nobody finishes is R2's to drop, after 7 days.
 */
async function diskUpload(
  request: Request,
  [, name, upload, step]: RegExpExecArray,
  egress: AgentEgress | CodespaceEgress,
): Promise<Response> {
  const key = prefixOf(egress.of.runnerId) + String(name);
  if (upload === undefined) {
    if (request.method !== "POST") throw notServed();
    const { uploadId } = await egress.folders.createMultipartUpload(key);
    return Response.json({ uploadId }, { status: 201 });
  }
  const up = egress.folders.resumeMultipartUpload(
    key,
    decodeURIComponent(upload),
  );
  if (step === undefined) {
    if (request.method !== "DELETE") throw notServed();
    await up.abort();
    return new Response(null, { status: 204 });
  }
  if (step === "complete") {
    if (request.method !== "POST") throw notServed();
    const { etags, bytes } = finishOf(await request.json());
    try {
      await up.complete(etags.map((etag, i) => ({ partNumber: i + 1, etag })));
    } catch (error) {
      // Finished before, its answer lost: the upload is gone and the object is there.
      const there = await egress.folders.head(key);
      if (there?.size !== bytes) throw error;
    }
    return new Response(null, { status: 204 });
  }
  if (request.method !== "PUT" || request.body === null) throw notServed();
  // R2 takes a stream only with its length.
  if (request.headers.get("content-length") === null) {
    await request.body.cancel();
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "Say how long it is (Content-Length)",
    });
  }
  const { etag } = await up.uploadPart(Number(step), request.body);
  return Response.json({ etag });
}

/** What finishes an upload: its pieces' etags in order, and the size of the whole. */
function finishOf(body: unknown): {
  readonly etags: readonly string[];
  readonly bytes: number;
} {
  if (
    typeof body === "object" &&
    body !== null &&
    "etags" in body &&
    "bytes" in body
  ) {
    const { etags, bytes } = body;
    if (
      typeof bytes === "number" &&
      Array.isArray(etags) &&
      etags.every((x) => typeof x === "string")
    )
      return { etags, bytes };
  }
  throw new HttpError({
    status: 400,
    type: "contract",
    message: "Finishing takes {etags, bytes}",
  });
}

/** An agent's container's call to gateway.internal, or to login.internal for the owner's sign-in. */
async function agentEgress(
  request: Request,
  egress: AgentEgress,
): Promise<Response> {
  const url = new URL(request.url);
  try {
    // The owner's sign-in has a host of its own.
    if (url.hostname === AgentLogin.LOGIN_HOST) {
      const { boot } = egress;
      if (boot === undefined)
        throw new HttpError({
          status: 404,
          message: "This container's start can't be given the sign-in",
        });
      return await AgentLogin.login(request, url, { ...egress, boot });
    }
    if (url.hostname !== GATEWAY_HOST) throw notServed();
    const given = AGENT_KEY.exec(url.pathname)?.[1];
    if (given !== undefined) return await agentKey(request, given, egress.give);
    // Whichever session it names: the machine is one agent's, and so are its secrets.
    if (AGENT_SECRETS.test(url.pathname))
      return await agentSecrets(request, egress.launch);
    if (url.pathname.startsWith("/claude/"))
      return await claude(request, url, egress);
    const upload = DISK_UPLOAD.exec(url.pathname);
    if (upload !== null) return await diskUpload(request, upload, egress);
    if (url.pathname.startsWith("/disk/"))
      return await disk(request, url, egress);
    return await runner(request, url, egress);
  } catch (error) {
    if (!request.bodyUsed) await request.body?.cancel();
    throw error;
  }
}

/**
 * A person's codespace's call to gateway.internal: the runner protocol, the answer to a keep of its work, and a save of
 * its disk, of its agents' conversations, or of its person's downloads. Claude there is
 * signed in by its person and called by Claude Code itself, and no key of anyone's is given to it.
 */
async function codespaceEgress(
  request: Request,
  egress: CodespaceEgress,
): Promise<Response> {
  const url = new URL(request.url);
  try {
    if (url.hostname !== GATEWAY_HOST) throw notServed();
    if (url.pathname === SAVED_DISK) return await saveDisk(request, egress);
    const upload = DISK_UPLOAD.exec(url.pathname);
    if (upload !== null) return await diskUpload(request, upload, egress);
    if (url.pathname.startsWith("/disk/"))
      return await disk(request, url, egress);
    const tools = MachineTools.TOOLS_PATH.exec(url.pathname)?.[1];
    if (tools !== undefined) return await machineTools(request, tools, egress);
    const given = AGENT_KEY.exec(url.pathname)?.[1];
    if (given !== undefined) return await agentKey(request, given, egress.give);
    const session = AGENT_SECRETS.exec(url.pathname)?.[1];
    if (session !== undefined)
      return await agentSecrets(request, () =>
        CodespaceSecrets.forAgent(
          egress.githost,
          egress.of,
          session,
          egress.githost.keys.open,
          egress.elsewhere,
          (held, plain, repoId) => egress.hold(session, held, plain, repoId),
        ),
      );
    if (
      KEEP_CALLS.some(
        ([method, path]) =>
          method === request.method && path.test(url.pathname),
      )
    )
      return await keep(request, url, egress);
    return await runner(request, url, egress);
  } catch (error) {
    if (!request.bodyUsed) await request.body?.cancel();
    throw error;
  }
}

export type { AgentEgress as Egress, CodespaceEgress };
export { agentEgress, codespaceEgress, prefixOf };
