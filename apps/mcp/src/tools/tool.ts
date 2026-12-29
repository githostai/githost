// What a tool is: its name and schema as MCP lists them, the
// purpose its Domain calls carry (S(mcp, purpose) on the caller's seal), its bound (how many
// subrequests one call of it makes, at most MAX_TOOL_BOUND), and its handler. A handler makes its
// client calls through `ctx.call` and its directory reads through `ctx.directory`, each one
// subrequest (a batch is one), so the bound is the number of those it can reach;
// test/tools.test.ts counts them with fakes.
//
// Tools return data, not HTML: the Domain's values as JSON text for the model and the same as
// structured content.
import type { Reads } from "@githost/directory/read";
import type { IssuerName, Principal } from "@githost/lib/claims";
import type { DomainAccess as InboxAccess } from "@githost/repo/inbox";
import type { CollabAccess } from "@githost/repo/issues-client";
import type { ProjectAccess } from "@githost/repo/projects";
import type { DomainAccess as TenantAccess } from "@githost/repo/tenant";
import type { DomainStreamStub } from "@githost/lib/domain-fetch-stream";
import type { DomainAccess as SessionDomainAccess } from "../session/session.ts";

/** The bindings the registered tools' clients use: auth's Account namespace, repo's Repo and Inbox namespaces and its service. */
interface ToolBindings {
  /** Its calls' bodies are bytes too: a picture (machine-tools.ts). */
  readonly AccountDomain: { getByName(name: string): DomainStreamStub };
  readonly RepoDomain: CollabAccess["RepoDomain"];
  /** An owner's hub: what its agents say they're on (status-tools.ts). */
  readonly TenantDomain: TenantAccess["TenantDomain"];
  readonly InboxDomain: InboxAccess["InboxDomain"];
  /** A database Project's object (projects-tools.ts). */
  readonly ProjectDomain: ProjectAccess["ProjectDomain"];
  /** repo's service: the merged reads and the code surface (whose answers stream). */
  readonly RepoService: DomainStreamStub;
  /** mcp's own sessions: where a view's bindings are kept (S(mcp, session)). */
  readonly SessionDomain: SessionDomainAccess["SessionDomain"];
  /** This upload's tag and time (whoami's `githost`); unset where no deploy bound it. */
  readonly VERSION?:
    | { readonly tag: string; readonly timestamp: string }
    | undefined;
}

/** The MCP session a request names: its id, and the client's name as it said at initialize. */
interface ToolSession {
  readonly id: string;
  readonly clientName: string;
}

/** What a handler is given: who asks, where links point, and the one way to call a Domain. */
interface ToolContext {
  readonly bindings: ToolBindings;
  /** The verified caller, from the seal. */
  readonly principal: Principal;
  /** The public origin people's pages are on. */
  readonly links: string;
  /**
   * The request's MCP session, if it names one: a view's bindings are rows in it, so a binding is
   * only ever this connection's.
   */
  readonly session: ToolSession | undefined;
  /**
   * This call's reads of the `directory` database: names to ids and back. Each query or batch is
   * one subrequest and counts toward the tool's bound, as a client call does.
   */
  readonly directory: Reads;
  /** The run this call says it came from (RUN), which its writes to a repository name. */
  readonly run?: string | undefined;
  /**
   * The repository this call is about, with its name as asked (collab-kit.ts `resolve` notes it): an
   * error is answered only to a caller who can read it. One for each call, which the calls every
   * request may make count on (routes.ts `MCP_FIXED_CALLS`).
   */
  readonly about: {
    repo?: {
      readonly id: number;
      readonly ownerId: number;
      readonly full: string;
    };
  };
  /**
   * One client call to `callee`, made with `token`, mcp's service claim for the tool's purpose (or
   * `purpose`, one of its otherPurposes) on the caller's seal. `fn` makes exactly one client call. A Domain's 401 `grant-stale` re-verifies
   * the credential and retries `fn` once (transport-ops.ts).
   */
  call<T>(
    callee: IssuerName,
    fn: (token: string) => Promise<T>,
    purpose?: string,
  ): Promise<T>;
}

/**
 * The argument a write takes for the run it came from, on every tool whose words keep their session
 * (githost#315, #127). githost's plugin gives it, from a person's own computer; a runner's session needs none.
 */
const RUN = {
  type: "string",
  pattern: "^[0-9a-f]{20}$",
  description: "Your run, which githost's plugin fills in. Leave it out.",
} as const;

/** The run a call of `tool` names, where it's one that takes RUN. */
function runOf(tool: Tool, args: ToolArgs): string | undefined {
  const properties = tool.inputSchema["properties"];
  return isObject(properties) && properties["session"] === RUN
    ? str(args, "session")
    : undefined;
}

type ToolArgs = Readonly<Record<string, unknown>>;

/** A tool result: text for the model, the same data as structured content. */
interface ToolResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly structuredContent: Readonly<Record<string, unknown>>;
  readonly isError?: true;
}

interface Tool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: Readonly<Record<string, boolean | string>>;
  /** The purpose its service claims carry: what the callee's route accepts. */
  readonly purpose: string;
  /**
   * Other purposes a call of it may name (`ctx.call`'s third argument), when one tool reads two
   * surfaces (pull_files: the pull on collab, its diff on code). Any other is refused.
   */
  readonly otherPurposes?: readonly string[] | undefined;
  /** Subrequests one call makes at most (client calls and directory reads): 1 to MAX_TOOL_BOUND. */
  readonly bound: number;
  /** Charged as a write (auth's secondary limit). */
  readonly write: boolean;
  /** Its `markdown` or `body`, and its `comments`', tell whom they name: an answer says who they didn't. */
  readonly tells?: true | undefined;
  /**
   * A view's tool: `show` draws a view (`_meta.ui.resourceUri`), `app` is called only by a view.
   * Listed only to clients that draw views.
   */
  readonly view?: "show" | "app" | undefined;
  /** A view tool's page (a ui:// resource). */
  readonly resource?: string | undefined;
  handler(args: ToolArgs, ctx: ToolContext): Promise<ToolResult>;
}

/** The most a result's text may be: under claude.ai's ~150,000 characters and Claude Code's 25,000-token default, with room. */
const MAX_TEXT = 90_000;

/** No text field is cut shorter than this to make a result fit. */
const MIN_FIELD = 200;
const CUT_MARK = "… (cut: ";
const CUT_NOTE =
  "long text fields were cut to fit this result: ask for less (a smaller page, one item) to read them whole";

/** Whether a string is one fitResult cut. */
function isCut(s: string): boolean {
  return s.includes(CUT_MARK) && s.endsWith(" more characters)");
}

/** How many strings in `v` fitResult cut. */
function cutCount(v: unknown): number {
  if (typeof v === "string") return isCut(v) ? 1 : 0;
  if (Array.isArray(v)) return v.reduce((n: number, x) => n + cutCount(x), 0);
  if (v !== null && typeof v === "object")
    return Object.values(v).reduce((n: number, x) => n + cutCount(x), 0);
  return 0;
}

/** `v` with every string longer than `limit` cut to it, saying how much went. */
function cutTo(v: unknown, limit: number): unknown {
  if (typeof v === "string")
    return v.length > limit
      ? v.slice(0, limit) +
          CUT_MARK +
          String(v.length - limit) +
          " more characters)"
      : v;
  if (Array.isArray(v)) return v.map((x) => cutTo(x, limit));
  if (v !== null && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, cutTo(x, limit)]),
    );
  return v;
}

/** The longest string in `v`. */
function longestString(v: unknown): number {
  if (typeof v === "string") return v.length;
  if (Array.isArray(v))
    return v.reduce((n: number, x) => Math.max(n, longestString(x)), 0);
  if (v !== null && typeof v === "object")
    return Object.values(v).reduce(
      (n: number, x) => Math.max(n, longestString(x)),
      0,
    );
  return 0;
}

/**
 * `data` with its longest strings cut, all to one length, so its JSON fits in `max` characters,
 * and how many were cut; undefined when even that can't fit it (its structure alone is too big).
 * A cut string ends "… (cut: N more characters)": nothing is cut without saying so.
 */
function fitResult(
  data: Readonly<Record<string, unknown>>,
  max: number,
): { data: Record<string, unknown>; cut: number } | undefined {
  const size = (v: unknown) => JSON.stringify(v).length;
  if (size(data) <= max) return { data: { ...data }, cut: 0 };
  if (size(cutTo(data, MIN_FIELD)) > max) return undefined;
  // The size only grows with the length kept: a binary search finds the longest that fits.
  let lo = MIN_FIELD;
  let hi = longestString(data);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size(cutTo(data, mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  const out = cutTo(data, lo) as Record<string, unknown>;
  return { data: out, cut: cutCount(out) };
}

/**
 * A tool result: the data as JSON text for the model, and the same as structured content. Over
 * MAX_TEXT, its longest text fields are cut to fit and `cut` says how many (fitResult); only a
 * result whose structure alone is over is refused, with how to ask for less.
 */
function toolResult(
  isError: boolean,
  given: Readonly<Record<string, unknown>>,
  lead?: string,
): ToolResult {
  let data: Readonly<Record<string, unknown>> = given;
  let text = JSON.stringify(data);
  if (text.length > MAX_TEXT) {
    const fit = fitResult(
      { ...given, cut: { fields: 0, note: CUT_NOTE } },
      MAX_TEXT,
    );
    if (fit !== undefined) {
      data = { ...fit.data, cut: { fields: fit.cut, note: CUT_NOTE } };
      text = JSON.stringify(data);
    }
  }
  if (text.length > MAX_TEXT) {
    const msg =
      "the result is over " +
      String(MAX_TEXT) +
      " characters: ask for less (a narrower path, a smaller limit, the next page)";
    return {
      content: [{ type: "text", text: msg }],
      structuredContent: { error: msg },
      isError: true,
    };
  }
  if (lead !== undefined && lead !== "") text = lead + "\n" + text;
  return {
    content: [{ type: "text", text }],
    structuredContent: data,
    ...(isError ? { isError: true as const } : {}),
  };
}

/**
 * An answer whose text says more than its data has those words in the data too, as `says`. Claude Code gives the model
 * only the structured content, so words kept to the text went unheard: asked where a program would run, Claude said it
 * hadn't been told (githost/program#492).
 */
function sayingInData(result: ToolResult): ToolResult {
  // A refusal's words are its data's `error`.
  if (result.isError === true) return result;
  const json = JSON.stringify(result.structuredContent);
  const says = result.content
    .map((c) =>
      c.text.endsWith(json) ? c.text.slice(0, -json.length).trimEnd() : c.text,
    )
    // A text that is only data, said shorter there (`session`), isn't words.
    .filter((t) => t !== "" && !t.startsWith("{"))
    .join("\n");
  return says === ""
    ? result
    : {
        ...result,
        structuredContent: { ...result.structuredContent, says },
      };
}

/** A time as githost's answers write one. */
const A_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/**
 * An answer to a person's chat that holds a time also says what time it is: a chat may not know, and told only
 * "2026-12-22T04:55:42Z", Claude said "04:55 UTC on 22 December" to somebody whose evening it was (githost#583).
 */
function sayingNow(result: ToolResult, now: number): ToolResult {
  if (!result.content.some((c) => A_TIME.test(c.text))) return result;
  const said = `It's ${new Date(now).toISOString()} now. Times here are UTC, which isn't how this person reads a clock: say how long ago or how far off each is.`;
  return {
    ...result,
    content: [...result.content, { type: "text", text: said }],
    structuredContent: { ...result.structuredContent, now: said },
  };
}

/** Arguments that can't be used: a tool error the model can act on, with no call made. */
function badArguments(message: string): ToolResult {
  return toolResult(true, { error: message }, message);
}

/** A Domain's refusal, as a tool error the model can act on. */
function failed(
  status: number,
  type: string | undefined,
  message: string,
  what: string,
): ToolResult {
  return toolResult(
    true,
    { status, error: message, ...(type === undefined ? {} : { type }) },
    what + ": " + String(status) + " " + message,
  );
}

/** A JSON Schema object of `properties`, `required` listed, nothing else allowed. */
function object(
  properties: Readonly<Record<string, unknown>>,
  required: readonly string[],
): Readonly<Record<string, unknown>> {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

const READ = { readOnlyHint: true, openWorldHint: false } as const;

/** A non-empty string argument. */
function str(a: ToolArgs, k: string): string | undefined {
  const v = a[k];
  return typeof v === "string" && v !== "" ? v : undefined;
}

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Two names for one thing, either of them taken. What a text is called: the issue tools say `markdown`, the pull requests'
 * `body`, as GitHub does; `send` says `text`, and starting an agent `message`. Haiku 5.5 sent a `message` 8 times in 40
 * sessions, and was refused (githost#1041). And an agent is the `login` that `agents` lists it by: each of 14 leads asked
 * `agent` for one by that name, was refused, and 5 of them never asked again (githost#1178).
 */
const WORDS = [
  ["markdown", "body"],
  ["body", "markdown"],
  ["text", "message"],
  ["message", "text"],
  ["agent", "login"],
] as const;

/** How many single-letter edits turn `a` into `b`. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next.push(
        Math.min(
          (row[j] ?? 0) + 1,
          (next[j - 1] ?? 0) + 1,
          (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    row = next;
  }
  return row[b.length] ?? 0;
}

/** Why `key` isn't an argument, naming the real one closest to it, or listing them all. */
function unknownArgument(key: string, known: readonly string[]): string {
  const lower = key.toLowerCase();
  const [closest] = known
    .map((k) => ({ k, d: distance(lower, k.toLowerCase()) }))
    .filter(
      ({ k, d }) =>
        d <= Math.max(2, Math.floor(k.length / 3)) ||
        k.includes(lower) ||
        lower.includes(k),
    )
    .sort((x, y) => x.d - y.d);
  return closest !== undefined
    ? `no argument ${key}: did you mean ${closest.k}?`
    : `no argument ${key}: this tool takes ${known.join(", ")}`;
}

/** Whether `schema` takes `kind`, and nothing a text could be. */
const takesOnly = (
  schema: Readonly<Record<string, unknown>>,
  kind: "integer" | "boolean",
): boolean => {
  const { type } = schema;
  return (
    type === kind ||
    (Array.isArray(type) && type.includes(kind) && !type.includes("string"))
  );
};

/** A whole number's digits, or `true` or `false`, as what `schema` takes; else the text. */
function scalar(schema: Readonly<Record<string, unknown>>, v: string): unknown {
  if (takesOnly(schema, "boolean") && (v === "true" || v === "false"))
    return v === "true";
  const n =
    takesOnly(schema, "integer") && /^-?\d+$/.test(v) ? Number(v) : undefined;
  return Number.isSafeInteger(n) ? n : v;
}

/** The list or object `text` holds as JSON, where `schema` takes that and no text; else the text. */
function parsed(
  schema: Readonly<Record<string, unknown>>,
  text: string,
): unknown {
  const { type } = schema;
  if (type !== "array" && type !== "object") return text;
  try {
    const v: unknown = JSON.parse(text);
    return (type === "array" ? Array.isArray(v) : isObject(v)) ? v : text;
  } catch {
    return text;
  }
}

/**
 * `v` with each whole number or boolean `schema` asks for read from its text too, at any depth:
 * "111" is 111, "true" is true. A client that doesn't know an argument (a session that began before
 * it did, githost#710) sends it as text.
 */
function numbered(schema: unknown, v: unknown): unknown {
  if (!isObject(schema)) return v;
  if (typeof v === "string") return scalar(schema, v);
  if (Array.isArray(v)) return v.map((x) => numbered(schema["items"], x));
  const { properties } = schema;
  if (!isObject(v) || !isObject(properties)) return v;
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => [
      k,
      numbered(Object.hasOwn(properties, k) ? properties[k] : undefined, x),
    ]),
  );
}

/**
 * The arguments as `schema` names them: a text is taken as `markdown` or `body`, and an agent as `agent` or `login`,
 * whichever the tool calls it, in the items of a list too, a whole number as its digits (numbered), and a list or an object as its JSON (parsed). The message when one is given both, saying different things,
 * or when one isn't in a schema that allows nothing else: a misnamed argument would otherwise be
 * dropped, and the call answer something other than what was asked.
 */
function named(
  schema: Readonly<Record<string, unknown>>,
  args: ToolArgs,
): ToolArgs | string {
  const properties = schema["properties"];
  if (!isObject(properties)) return args;
  let out = args;
  for (const [ours, other] of WORDS) {
    if (!(ours in properties) || other in properties || !(other in args))
      continue;
    const { [other]: given, ...rest } = out;
    if (rest[ours] !== undefined && rest[ours] !== given)
      return `${ours} and ${other} are the same thing: give one`;
    out = { ...rest, [ours]: given };
  }
  if (schema["additionalProperties"] === false) {
    const known = Object.keys(properties);
    const unknown = Object.keys(out).find((k) => !Object.hasOwn(properties, k));
    if (unknown !== undefined) return unknownArgument(unknown, known);
  }
  // A call without one is refused, so its schema is shown: on 73, three agents said `goal_done` with nothing,
  // were taken at their word, and never read what it asks for (githost#1118). An installed plugin is refused the same
  // way, so test/plugin-calls.test.ts holds what the tools it calls require (githost#931).
  const required = schema["required"];
  const missing = Array.isArray(required)
    ? required.find(
        (k): k is string => typeof k === "string" && out[k] === undefined,
      )
    : undefined;
  if (missing !== undefined)
    return `missing argument ${missing}: this takes ${Object.keys(properties).join(", ")}`;
  for (const [key, property] of Object.entries(properties)) {
    if (!isObject(property)) continue;
    const given = out[key];
    const list = typeof given === "string" ? parsed(property, given) : given;
    if (list !== given) out = { ...out, [key]: list };
    if (!isObject(property["items"])) continue;
    if (!Array.isArray(list)) continue;
    const items: unknown[] = [];
    for (const item of list) {
      const read: unknown = isObject(item)
        ? named(property["items"], item)
        : item;
      if (isObject(item) && typeof read === "string") return read;
      items.push(read);
    }
    out = { ...out, [key]: items };
  }
  const read = numbered(schema, out);
  return isObject(read) ? read : out;
}

/** An integer argument in [lo, hi]; the message when it's out of range; undefined when absent. */
function int(
  a: ToolArgs,
  k: string,
  lo: number,
  hi: number,
): number | undefined | string {
  const v = a[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi)
    return k + " must be an integer from " + String(lo) + " to " + String(hi);
  return v;
}

export type {
  Tool,
  ToolArgs,
  ToolBindings,
  ToolContext,
  ToolResult,
  ToolSession,
};
export {
  MAX_TEXT,
  READ,
  RUN,
  runOf,
  badArguments,
  isObject,
  named,
  failed,
  fitResult,
  int,
  object,
  sayingInData,
  sayingNow,
  str,
  toolResult,
};
