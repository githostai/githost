// A supervisor's tools (docs/contributing/mcp.md): what a lead does with its reports
// from its own session, onto the report's own Account in auth. Its sessions (S(mcp, session)), its
// transcript, its budget (S(mcp, budget)), and the owner's list of agents (S(mcp, agents)). Each
// Account decides whether the caller may: its person owner or its chain.
//
// A report is named by its login, `owner/name`, or by its name alone for the caller's own owner's
// agent; one directory read finds its id.
//
// start_agent with `new` makes the agent first, at its owner's Account (S(mcp, agents)): the maker's own
// Account holds the new one to its models and budget before it exists, and its home to the maker's roles.
import {
  DEFAULT_RUNS_ON,
  EFFORTS,
  EFFORT_SAID,
  MODEL_SAID,
  isEffortName,
  isModelName,
} from "@githost/lib/agent-model";
import { type Given, ROLES, isRole } from "@githost/lib/agent-roles";
import { MAX_LIMIT_MODELS } from "@githost/lib/start-limits";
import {
  AGENT_SIZES,
  agentSizesSaid,
  isAgentSize,
} from "@githost/lib/agent-size";
import {
  AGENT_IMAGES,
  agentImagesSaid,
  isAgentImage,
} from "@githost/lib/agent-image";
import * as Budget from "@githost/auth/budget";
import * as AgentsClient from "@githost/auth/agents-client";
import * as BudgetClient from "@githost/auth/budget-client";
import * as Ending from "@githost/auth/ending";
import type * as Goal from "@githost/auth/goal";
import * as GoalClient from "@githost/auth/goal-client";
import * as PlaceClient from "@githost/auth/place-client";
import * as Runner from "@githost/auth/runner";
import * as Session from "@githost/auth/session";
import * as Conversation from "@githost/rest/conversation";
import * as SessionClient from "@githost/auth/session-client";
import type * as StopWalk from "@githost/auth/stop-walk";
import * as StopWalkClient from "@githost/auth/stop-walk-client";
import {
  accountsByLogins,
  agentsByLogins,
  namedByIds,
  namedByIdsWithRepos,
  type Named,
  repoAndLogins,
  reposByIds,
} from "@githost/directory/read";
import { causeRow, isCause } from "@githost/lib/causes";
import { leftFilesWords } from "@githost/lib/held-words";
import { lacksForWords } from "@githost/lib/words-about";
import { HttpError } from "@githost/lib/http-error";
import type { Standing } from "@githost/lib/standing";
import * as ReadsClient from "@githost/repo/reads";
import * as TenantClient from "@githost/repo/tenant";
import type * as Agents from "@githost/auth/agents";
import {
  GIVING_FIELDS,
  parseGiving,
  parseStarts,
  requireKnown,
  startsOut,
  withGiven,
  type GivingBody,
  type Readable,
} from "@githost/rest/limits";
import { suspensionShape } from "@githost/rest/suspensions";
import { agentWords, agoWords, iso, loginOf } from "./collab-kit.ts";
import { isConnector } from "../caller/caller.ts";
import { budgetView } from "./session-tools.ts";
import { CODE_PURPOSE, readCode } from "./code-tools.ts";
import {
  READ,
  badArguments,
  int,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";
import { namesNow } from "./names-now.ts";
import { type Ask, type WaitingFor, waitingForOf } from "./waiting-for.ts";
import {
  type StandsView,
  UNTOLD,
  standsView,
  teamWords,
} from "./stands-kit.ts";
import {
  PROGRESS_PURPOSES,
  namesIn,
  progressOf,
  progressView,
  progressWords,
} from "./progress-kit.ts";

/** Dollars as set or given: to the cent, or as much finer as they were ($0.097, never "$0.10"). */
const asSet = (usd: number): string => {
  const micros = Math.max(0, Math.round(usd * 1e6));
  return micros % 10_000 === 0
    ? "$" + (micros / 1e6).toFixed(2)
    : "$" + (micros / 1e6).toFixed(6).replace(/0+$/, "");
};

/** What's left, rounded down to the cent: the words never claim more than is there. */
const down = (usd: number): string =>
  "$" +
  (Math.floor(Math.max(0, Math.round(usd * 1e6)) / 10_000) / 100).toFixed(2);

const WRITE_ONCE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;
const IDEMPOTENT_WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const AGENT = {
  type: "string",
  description:
    "The agent's login (an owned agent's in full, `owner/name`): one you made, or one in your tree.",
};
const EVERYONE_BELOW = {
  type: "boolean",
  description:
    "The agent and everyone below it. A person gives their own login as `agent` for all of their own agents. Default: false, that agent alone.",
};
const ROLE_NAMES = {
  enum: ROLES,
  description:
    "What it may do there, as GitHub's roles: `read`; `triage`, issues and pull requests too; `write`, any file as well, workflows and hooks included; `maintain`; `admin`.",
} as const;
const MODELS = {
  type: ["array", "null"],
  items: { type: "string" },
  maxItems: MAX_LIMIT_MODELS,
  description:
    'The models it may start agents on, each by its full name ("claude-sonnet-5-5"), matched exactly; null: any. It limits what it gives, never what it runs on itself.',
} as const;
const MAX_EFFORT = {
  type: ["string", "null"],
  enum: [...EFFORTS, null],
  description: "The most effort it may start agents at; null: any.",
} as const;
const NEW = {
  type: "object",
  description:
    'Make it first, as yours: `{}` makes one that works wherever you do, as you do. `{"repositories": ["owner/name"], "role": "write"}` keeps it to those. It never gets more than you have, and that\'s checked once, as it\'s made.',
  properties: {
    name: { type: "string", description: "Its display name." },
    repositories: {
      description:
        'Where it works from the start: a list of "owner/name", or "all" of yours, with those made later. Left out, everywhere you work.',
      anyOf: [
        { type: "string", enum: ["all"] },
        { type: "array", items: { type: "string" }, maxItems: 100 },
      ],
    },
    role: {
      ...ROLE_NAMES,
      description:
        ROLE_NAMES.description +
        " Goes with `repositories`; write unless you say, and at most your own there.",
    },
    budget_usd: {
      type: "number",
      exclusiveMinimum: 0,
      description:
        "A budget of its own, out of yours. Left out, it spends from yours.",
    },
    may_start: {
      type: "boolean",
      description:
        "Whether it may make and start agents itself. On unless you say false.",
    },
    models: MODELS,
    max_effort: MAX_EFFORT,
    secrets: {
      type: "array",
      items: { type: "string" },
      description:
        "Which of its person's Codespaces secrets it's given, by name, out of those you use yourself. Left out, it uses only those for all of that person's agents. If one is taken back from you, it goes from this agent too, unless your person leaves it there. Not for an organization's agent, which uses its repositories' secrets.",
    },
  },
  additionalProperties: false,
} as const;
const GOAL = {
  type: ["object", "null"],
  description:
    'Its goal: `text`, one sentence that will be true when the agent is done and that makes sense by itself, since it\'s what people read beside what the agent says: `{"text": "New customers can sign up with an email link"}`. With an issue that carries the work, name it too: `{"repo": "owner/name", "number": 12, "text": …}`: its comments and subscribers carry corrections to the agent. What else it should know goes in `message`.',
  properties: {
    repo: { type: "string" },
    number: { type: "integer", minimum: 1 },
    text: {
      type: "string",
      maxLength: 2000,
      description:
        "What will be true when it's done, in a sentence that makes sense by itself: up to 2,000 characters.",
    },
  },
  additionalProperties: false,
};
const MESSAGE = {
  type: "string",
  description:
    "Your words to it, up to 10,000 characters: it hears them as yours, with the goal. Name a person by their login (`@login`), since it knows nobody by another name.",
};
const ROLE = {
  type: "string",
  description:
    "Its role: the file roles/<role>.md in its program's repository, which it reads as its guide with the program's AGENTS.md, at the commit it starts on.",
};
const PROGRAM = {
  type: "string",
  description:
    "The program's repository (\"owner/name\") its role is read from. Default: the goal's repository.",
};

/** A login: bare, or an owned agent's `owner/name`. */
const LOGIN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,98}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,98})?$/;
const REPOS = {
  type: "array",
  items: { type: "string" },
  maxItems: 10,
  description:
    "The repositories its runner clones into its folder, each \"owner/name\". Default: the goal's repository alone, so name that one too when it needs it; with none in the goal, the one repository it works in, if there's exactly one.",
} as const;

/** A repository's `owner/name`. */
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
/** A session's id. */
const SESSION_ID = /^[0-9a-f]{20}$/;
/** Most a starter's words may be (the Account's MAX_MESSAGE). */
const MAX_MESSAGE = 10_000;
/** The agents one page lists. */
const AGENTS_PAGE = 50;
/** How deep `agents` looks at most (auth's MAX_TREE_DEPTH). */
const AGENTS_DEPTH_MAX = 8;
/** The sessions `agent` shows. */
const SESSIONS_SHOWN = 5;
/** The ledger rows one `budget` page shows. */
const LEDGER_PAGE = 20;

/** Micro-dollars from USD. */
const micro = (usd: number): number => Math.round(usd * 1_000_000);

/** A report, found: its id and login. */
interface Report {
  readonly id: number;
  readonly login: string;
  /** Its owner: the person or organization whose Account holds it. */
  readonly owner: number;
}

/** A report just made: which of the repositories named it wasn't given (githost#648), nearly never any. */
/** Most saved keys one start_agent passes on: a call each. */
const MAX_KEYS = 5;

interface MadeReport extends Report {
  readonly notGiven: readonly string[];
}

/** A report as the directory has it. */
interface FoundReport extends Report {
  /** Retired for good; found only where a tool asks for those too. */
  readonly retired: boolean;
  /** Whether its owner is an organization. */
  readonly ofOrg: boolean;
}

/** The owner whose agents the caller names by bare name: its own, or an agent's person owner. */
function ownerLogin(ctx: ToolContext): string {
  const login = ctx.principal.login;
  const slash = login.indexOf("/");
  return slash < 0 ? login : login.slice(0, slash);
}

/** `agent`, found in the directory (1 read), live unless `which` says otherwise, or the tool error saying why not. */
async function reportOf(
  ctx: ToolContext,
  a: ToolArgs,
  which: "live" | "retired-too" = "live",
): Promise<FoundReport | ToolResult> {
  const given = str(a, "agent");
  if (given === undefined || !LOGIN.test(given))
    return badArguments("agent is a login");
  const login = given.includes("/") ? given : ownerLogin(ctx) + "/" + given;
  const found = (await agentsByLogins(ctx.directory, [login], which)).get(
    login.toLowerCase(),
  );
  if (found === undefined)
    return toolResult(
      true,
      { error: "no agent " + login },
      "no agent " + login + " you can see",
    );
  return {
    id: found.id,
    login: found.login,
    owner: found.ownerId,
    ofOrg: found.ownerType === "Organization",
    retired: found.retiredAt !== undefined,
  };
}

const isReport = <R extends Report>(r: R | ToolResult): r is R => "id" in r;

/** `agent` and `to`, found in the directory together (1 read), or the tool error saying why not. */
async function reportPairOf(
  ctx: ToolContext,
  a: ToolArgs,
): Promise<readonly [Report, Report] | ToolResult> {
  const given = [str(a, "agent"), str(a, "to")];
  const logins: string[] = [];
  for (const [i, g] of given.entries()) {
    if (g === undefined || !LOGIN.test(g))
      return badArguments((i === 0 ? "agent" : "to") + " is a login");
    logins.push(g.includes("/") ? g : ownerLogin(ctx) + "/" + g);
  }
  const found = await agentsByLogins(ctx.directory, logins);
  const reports: Report[] = [];
  for (const login of logins) {
    const report = found.get(login.toLowerCase());
    if (report === undefined)
      return toolResult(
        true,
        { error: "no agent " + login },
        "no agent " + login + " you can see",
      );
    reports.push({
      id: report.id,
      login: report.login,
      owner: report.ownerId,
    });
  }
  const [agent, to] = reports;
  if (agent === undefined || to === undefined)
    return badArguments("agent and to are logins");
  return [agent, to];
}

/** An organization's agents, asked for by its login. */
const ORG = {
  type: "string",
  description:
    "An organization's login: its agents, from the top, if you're a member of it. Without it, the agents of your own account.",
} as const;

/** `org`, found in the directory (1 read): the organization's id, or the refusal. */
async function orgOf(
  ctx: ToolContext,
  given: string,
): Promise<number | ToolResult> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,98}$/.test(given))
    return badArguments("org is an organization's login");
  const found = (await accountsByLogins(ctx.directory, [given])).get(
    given.toLowerCase(),
  );
  if (found?.type !== "Organization")
    return badArguments("no organization " + given + " you can see");
  return found.id;
}

/**
 * Where a tree is read, and below whom: `under` (an agent: its owner's tree, below it), else `org`
 * (the organization's, from the top), else the caller's own (a person's from the top, an agent's
 * below itself, at its owner). At most 1 directory read: with both, `under` alone says where.
 */
async function treeOf(
  ctx: ToolContext,
  org: string | undefined,
  under: string | undefined,
): Promise<
  { readonly home: number; readonly under: number | null } | ToolResult
> {
  if (under !== undefined) {
    const login =
      org === undefined || under.includes("/") ? under : org + "/" + under;
    const report = await reportOf(ctx, { agent: login });
    if (!isReport(report)) return report;
    return { home: report.owner, under: report.id };
  }
  if (org !== undefined) {
    const id = await orgOf(ctx, org);
    return typeof id === "number" ? { home: id, under: null } : id;
  }
  const p = ctx.principal;
  return p.kind === "agent" && p.owner !== null
    ? { home: p.owner, under: p.id }
    : { home: p.id, under: null };
}

/** The goal argument: undefined when absent, null to clear, or the message why it isn't one. */
function goalOf(a: ToolArgs): Session.Goal | null | undefined | string {
  const g = a.goal;
  if (g === undefined || g === null) return g;
  if (typeof g !== "object" || Array.isArray(g)) return "goal is an object";
  const repo: unknown = Reflect.get(g, "repo");
  const number: unknown = Reflect.get(g, "number");
  const text: unknown = Reflect.get(g, "text");
  if (
    text !== undefined &&
    (typeof text !== "string" ||
      text.trim() === "" ||
      text.length > Session.MAX_GOAL_TEXT)
  )
    return "goal.text is words, up to 2,000 characters";
  const words = typeof text === "string" ? { text } : {};
  if (repo === undefined && number === undefined)
    return typeof text === "string"
      ? { text }
      : "goal names an issue, or its words (text)";
  if (typeof repo !== "string" || !REPO.test(repo))
    return "goal.repo is owner/name";
  if (typeof number === "number" && Number.isInteger(number) && number >= 1)
    return { repo, number, ...words };
  return "goal.repo goes with an issue's number (goal.number); for a goal in words, give goal.text without goal.repo";
}

/** The message argument: undefined when absent, or the message why it isn't one. */
function messageOf(a: ToolArgs): string | undefined | { readonly bad: string } {
  const m = a.message;
  if (m === undefined) return undefined;
  if (typeof m !== "string" || m.length > MAX_MESSAGE)
    return { bad: "message is text, up to 10,000 characters" };
  return m;
}

/** The role argument with its program: undefined for none given (it keeps the one it had), or the message why it isn't one. */
function roleOf(
  a: ToolArgs,
  goal: Session.Goal | null | undefined,
): Session.StartBody["role"] | string {
  const role = str(a, "role");
  const program =
    str(a, "program") ??
    (goal === null || goal === undefined ? undefined : Session.goalRepo(goal));
  if (role === undefined) {
    return a.program === undefined ? undefined : "program goes with a role";
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(role))
    return "role is a file name under roles/";
  if (program === undefined || !REPO.test(program))
    return "a role needs its program: owner/name, or a goal in it";
  return { program, role };
}

/**
 * A `role` that's a permission's name, as `write` is, where its program has no such file: what the caller meant is the
 * access its agent has, which another argument gives (githost/githost#1187). Null where there's nothing to say; 1 call,
 * for those names alone.
 */
async function accessMeant(
  ctx: ToolContext,
  role: Session.StartBody["role"],
): Promise<string | null> {
  if (role === undefined || role === null || !isRole(role.role)) return null;
  const [owner = "", name = ""] = role.program.split("/");
  const file = role.role + ".md";
  const tree = await readCode(
    ctx,
    { owner, name },
    "tree",
    { path: "roles", recursive: false, limit: 500 },
    "start_agent",
  );
  if ("entries" in tree && tree.entries.some((e) => e.name === file))
    return null;
  return (
    "role names the guide an agent reads, a file under roles/, and there's no roles/" +
    file +
    " you can read in " +
    role.program +
    ". Nothing was started. If you meant the access it has there, leave role out: a new agent gets it in new, as " +
    '{"repositories": ["' +
    role.program +
    '"], "role": "' +
    role.role +
    '"}, and one you have already with set_access'
  );
}

/** The ids a session names. */
const sessionIds = (s: Session.View): number[] => [
  s.startedBy,
  s.goalSetBy,
  ...(s.endedBy === null ? [] : [s.endedBy]),
];

/** A session as a supervisor reads it: what it's doing and how it ended, not the runner's paths. */
/** `ending` (@githost/auth/ending) while it isn't working; nothing while it is. */
function endingOut(
  s: Session.View,
  named: Named,
): { ending?: Record<string, unknown> } {
  const e = Ending.endingOf({
    state: s.state,
    endedWhy: s.endedWhy,
    wakeRefused: s.wakeRefused,
    failedTurn: s.failedTurn,
    waitsUntil: s.waitsUntil,
    wakeAgainAt: s.wakeAgainAt ?? null,
    queued: s.queued,
    exhausted: false,
    by: loginOf(named, s.endedBy),
    place: s.place,
    cause: s.stopCause,
  });
  return e === null
    ? {}
    : {
        ending: {
          cause: e.cause,
          why: e.why,
          ...(e.until !== null ? { until: iso(e.until) } : {}),
          ...(e.detail !== null ? { detail: e.detail } : {}),
          next: e.next,
        },
      };
}

function sessionView(s: Session.View, named: Named): Record<string, unknown> {
  return {
    id: s.id,
    state: s.state,
    since: iso(s.since),
    started_at: iso(s.startedAt),
    started_by: loginOf(named, s.startedBy),
    runner: s.runner,
    goal: s.goal,
    ...(s.goalWithheld === true ? { goal_withheld: true } : {}),
    goal_set_by: loginOf(named, s.goalSetBy),
    message: s.message,
    ...(s.unheardAt !== null ? { unheard_since: iso(s.unheardAt) } : {}),
    // Asleep on its owner's Claude limit: githost wakes it then.
    ...(s.waitsUntil !== null ? { waiting_until: iso(s.waitsUntil) } : {}),
    // What it can't get past by itself, while that lasts, in the runner's own words.
    // Why it isn't working, in a person's words, with the one act beside it.
    ...endingOut(s, named),
    ...(s.state === "ended"
      ? {
          ended_at: iso(s.endedAt),
          ended_why: s.endedWhy,
          ended_by: loginOf(named, s.endedBy),
          kept: s.kept,
        }
      : {}),
    ...(s.guide !== null ? { role: s.guide.role } : {}),
    // What it runs, or ran, on, and where each came from: null until its start is prepared.
    model: s.model,
    effort: s.effort,
    model_from: s.modelFrom,
    effort_from: s.effortFrom,
    ran: s.ran ?? null,
    // Under Remote Control: whether the Claude app can reach it, since when, and why not.
    ...(s.remoteControlLink === null
      ? {}
      : {
          remote_control_link: {
            ...s.remoteControlLink,
            since: iso(s.remoteControlLink.since),
          },
        }),
    ...(s.resumes !== null
      ? { resumes: s.resumes, resumed: s.resumed, fresh_why: s.freshWhy }
      : {}),
  };
}

/** The Account access for a call: the report's Account, with the caller's claim as `token`. */
const at = (ctx: ToolContext, token: string) => ({
  AccountDomain: ctx.bindings.AccountDomain,
  token,
});

/** What start_agent makes: the new agent's bare name, its display name, and what it's given. */
interface Making {
  readonly name: string;
  readonly displayName: string | null;
  readonly giving: GivingBody;
  /** Whether it may make and start agents itself (githost#530): on unless said. */
  readonly mayStart: boolean;
  /** Which of its person's Codespaces secrets it's given (githost#159). */
  readonly secrets: readonly string[];
}

const isNames = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((n) => typeof n === "string");

/** start_agent's `new`: null for none given, or the message why it isn't right. */
function makingOf(a: ToolArgs, ctx: ToolContext): Making | null | string {
  const asked = a.new;
  if (asked === undefined) return null;
  if (typeof asked !== "object" || asked === null || Array.isArray(asked))
    return "new is an object: {} for an agent that works wherever you do";
  const b: Record<string, unknown> = Object.fromEntries(Object.entries(asked));
  let giving: GivingBody;
  try {
    requireKnown(b, [...GIVING_FIELDS, "name", "may_start", "secrets"], "new.");
    giving = parseGiving(b);
  } catch (error) {
    if (error instanceof HttpError) return error.message;
    throw error;
  }
  const displayName = b["name"] ?? null;
  if (displayName !== null && typeof displayName !== "string")
    return "new.name is text";
  const mayStart = b["may_start"] ?? true;
  if (typeof mayStart !== "boolean") return "new.may_start is true or false";
  const secrets = b["secrets"] ?? [];
  if (!isNames(secrets)) return "new.secrets is a list of secrets' names";
  const given = str(a, "agent");
  if (given === undefined || !LOGIN.test(given)) return "agent is a login";
  const slash = given.indexOf("/");
  const owner = ownerLogin(ctx);
  if (slash >= 0 && given.slice(0, slash).toLowerCase() !== owner.toLowerCase())
    return "an agent you make is " + owner + "'s: name it " + owner + "/<name>";
  return {
    name: given.slice(slash + 1),
    displayName,
    giving,
    mayStart,
    secrets,
  };
}

/** start_agent's `keys`: names of saved keys the caller has, once each, or the message why it isn't right. */
function keysIn(a: ToolArgs, ctx: ToolContext): readonly string[] | string {
  const { keys } = a;
  if (keys === undefined) return [];
  if (!isNames(keys) || keys.length > MAX_KEYS)
    return (
      "keys is a list of your saved keys' names, at most " + String(MAX_KEYS)
    );
  if (keys.length > 0 && ctx.principal.kind !== "agent")
    return "keys are those an agent has and passes on; a person gives an agent a key on their Keys page";
  return [...new Set(keys.map((k) => k.toUpperCase()))];
}

/** The caller lets `report` use each key it has by these names, at its own home (1 each). A refusal throws. */
async function passKeys(
  ctx: ToolContext,
  report: Report,
  keys: readonly string[],
): Promise<void> {
  const { owner } = ctx.principal;
  if (owner === null) return;
  // One at a time: at the first refusal the rest aren't given, and it isn't started without them.
  for (const name of keys)
    try {
      await ctx.call(
        "repo",
        (token) =>
          TenantClient.accountKeys.pass(
            { TenantDomain: ctx.bindings.TenantDomain, token },
            { tenantId: owner },
            name,
            report.id,
            { ownerId: report.owner, until: null, scope: null },
          ),
        "keys",
      );
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      throw new HttpError({
        status: error.status,
        type: error.type,
        message: "it can't have your key " + name + ": " + error.message,
      });
    }
}

/** Which of these repositories the caller reads: repo, on their claim (1 call). */
const readableBy =
  (ctx: ToolContext): Readable =>
  (names) =>
    ctx.call(
      "repo",
      (token) =>
        ReadsClient.readable(
          { RepoService: ctx.bindings.RepoService, token },
          { names },
        ),
      "reads",
    );

/**
 * Make an agent under the caller, at its owner's Account: which of the named repositories the
 * caller reads (repo, 1), then POST /agents (auth, 1). A refusal throws, in auth's words.
 */
async function makeAgent(
  ctx: ToolContext,
  making: Making,
  runner: string | null,
): Promise<MadeReport> {
  const p = ctx.principal;
  const owner = p.kind === "agent" ? p.owner : p.id;
  if (owner === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "an agent with no owner makes no agents",
    });
  try {
    const { role, repositories, budget, models, effort } = making.giving;
    const make = (given: Given | null) =>
      ctx.call(
        "auth",
        (token) =>
          // Started next, it gets its session's own token: nobody would be shown a first one.
          AgentsClient.createAgentWithoutToken(
            at(ctx, token),
            { accountId: owner },
            {
              name: making.name,
              displayName: making.displayName,
              given,
              budget,
              models,
              effort,
              mayStart: making.mayStart,
              secrets: making.secrets,
              // Refused before it's made where its start would have nowhere to go.
              start: { runner },
            },
          ),
        "agents",
      );
    const made =
      repositories === null
        ? await make(null)
        : await withGiven({ role, repositories }, readableBy(ctx), make);
    const left =
      made.notGiven === "all"
        ? ["all of its owner's repositories"]
        : [...(await reposByIds(ctx.directory, made.notGiven)).values()].map(
            (repo) => repo.owner + "/" + repo.name,
          );
    return {
      id: made.agent.accountId,
      login: made.agent.login,
      owner,
      notGiven: left,
    };
  } catch (error) {
    if (
      error instanceof HttpError &&
      error.status === 422 &&
      error.message.endsWith(" already exists")
    )
      throw new HttpError({
        status: 422,
        type: error.type,
        message:
          error.message +
          ": to start it, leave out `new`; to make another, use another name",
      });
    throw error;
  }
}

// ---- agents, agent ----

const agents: Tool = {
  name: "agents",
  title: "Your reports",
  description:
    "How your agents are doing, as a person sees it on Home. `says` names whoever is waiting for you first, on this page or not (`elsewhere` has those that aren't), and counts the rest of the page; each row's `stands` has how that one is in words (`says`), since when, and `waits_for_you`. The agents below you, nested: those you made (a person: from the top, all of yours; `org`: an organization's, if you're a member), those they made, and so on, depth first by name. Each with its `depth` below where you asked, `creator`, `children` (how many it made: past `depth`, ask again with `under` it), its session's `state` (`starting`, `running`, `asleep`, `unheard`: running, but its deliveries go untaken; `stopping`, or `none`) and since when; `waiting_for_place: true` while it waits to start or wake because as many of its owner's agents run as may at once (githost starts it when one finishes); `waiting_for`, there when it said it can't go on without somebody's answer: `who`, `since` when, what it asked `on` (`message`, or `mention` on an issue or pull request) and the question's page (`url`, null when you can't open it), and when its start is held on your own codespace or computer (`on` `codespace` or `computer`); `now`, where its newest session stands (`state`: `running`, `asleep`, or `none` once it ended; `cause`, why it isn't working, such as `limit`, `turn-refused`, `budget`, `stopped` or `machine-lost`), null when none is known, and left out, with `now_unread` saying why, where it couldn't be read (you don't read that agent's statuses, or its home didn't answer); what it last `said` it was on (`text`, its first 300 characters, `cut: true` when there's more, and `at`, when: it may be old), null when it has said nothing; `last_active_at`, when it last did something: used Claude, began or ended a turn, said a status, or did anything on githost (a push, a comment). It can be five minutes behind in the middle of a turn, so a few minutes ago isn't a stall; `goal`, the one it was given (`sentence`, its first 300 characters; `state`: `working`, `idle` when it stopped with the goal not done, or `says_done` when it says it's met and nobody has answered; `may_answer`, whether `answer_goal` is yours to call), null when it has none; `said`, `last_active_at` and `goal` are left out where `now` is, and `stands`, `said` and `goal` for a token that doesn't read issues and pull requests, as `says` then has it; what it has spent, in `budget`; `may_start`, whether you may start it now (`start_agent`), false while it's `stopped` (by whom, when and why); and what it's `on`. `under` starts at another agent below you; `depth` 1 to 8 (default 4). Revoked agents are left out, and `says` counts them: `revoked: true` for them too. A page of 50; `next` continues.",
  inputSchema: object(
    {
      org: ORG,
      under: {
        type: "string",
        description:
          "Start below this agent (a login, yours or below you) instead of you.",
      },
      depth: {
        type: "integer",
        minimum: 1,
        maximum: AGENTS_DEPTH_MAX,
        description: "How many levels down. Default 4.",
      },
      after: {
        type: "string",
        description: "Continue after this cursor (a page's `next`).",
      },
      revoked: {
        type: "boolean",
        description: "Revoked ones too.",
      },
    },
    [],
  ),
  annotations: { title: "Your reports", ...READ },
  purpose: "agents",
  otherPurposes: ["reads", "status"],
  // The directory read for `under` or `org`, the tree, where each one's newest session stands (its owner's
  // Tenant), the names of its creators and whom they wait for, and which repositories the caller reads of
  // their goals' and questions'.
  bound: 5,
  write: false,
  async handler(a, ctx) {
    const after = str(a, "after") ?? null;
    const depth = int(a, "depth", 1, AGENTS_DEPTH_MAX);
    if (typeof depth === "string") return badArguments(depth);
    const tree = await treeOf(ctx, str(a, "org"), str(a, "under"));
    if (!("home" in tree)) return tree;
    const page = await ctx.call("auth", (token) =>
      AgentsClient.agentTree(
        at(ctx, token),
        { accountId: tree.home },
        {
          under: tree.under,
          depth: depth ?? null,
          after,
          limit: AGENTS_PAGE,
          state: a.revoked === true ? null : "active",
        },
      ),
    );
    const now = await sessionsNow(
      ctx,
      tree.home,
      page.agents.map((g) => g.key.accountId),
      // Whoever waits for the caller, whichever page they're on, said once: on the first.
      after === null ? (tree.under ?? "all") : null,
    );
    const shown = new Set(page.agents.map((g) => g.key.accountId));
    const elsewhere = (now.needing?.agents ?? []).filter(
      (n) => !shown.has(n.agentId),
    );
    const asks = [...now.asks.values()];
    const named = await namedByIds(ctx.directory, [
      ...page.agents.flatMap((g) =>
        g.creatorId === null ? [] : [g.creatorId],
      ),
      ...asks.map((x) => x.account),
      ...awaitedBy([...now.moving.values(), ...elsewhere]),
      ...elsewhere.map((n) => n.agentId),
    ]);
    const reads = await reposRead(ctx, page.agents, asks);
    const stands = page.agents.map((g) =>
      standsIn(ctx, now.moving.get(g.key.accountId), named),
    );
    const others = elsewhere.flatMap((n) => {
      const login = loginOf(named, n.agentId);
      const view = standsIn(ctx, n, named);
      return login === null || view?.waits_for_you !== true
        ? []
        : [{ login, is: n.stands?.is ?? null, stands: view }];
    });
    const told = lacksForWords(ctx.principal.token).length === 0;
    const summary = teamWords(
      page.agents.map((g, i) => ({
        login: g.key.login,
        is: now.moving.get(g.key.accountId)?.stands?.is ?? null,
        stands: stands[i] ?? null,
      })),
      {
        more: page.next !== null,
        elsewhere:
          now.needing === undefined
            ? null
            : { rows: others, more: now.needing.more },
        revoked: page.revoked ?? 0,
      },
    );
    const says = told || page.agents.length === 0 ? summary : UNTOLD;
    const answer = {
      ...(says === "" ? {} : { says }),
      ...(others.length === 0
        ? {}
        : {
            elsewhere: others.map(({ login, stands: s }) => ({
              login,
              stands: s,
            })),
          }),
      agents: page.agents.map((g, i) => ({
        login: g.key.login,
        // First, as a person reads it on Home: the rest is what it's made from. Left out where it couldn't be read.
        ...(stands[i] === undefined ? {} : { stands: stands[i] }),
        name: g.displayName,
        depth: g.depth,
        creator: loginOf(named, g.creatorId),
        children: g.children,
        state: g.session.state,
        since: iso(g.session.since),
        ...(now.waiting.has(g.key.accountId)
          ? { waiting_for_place: true as const }
          : {}),
        ...waitsFor(
          waitingForOf(
            ctx,
            g.key.login,
            now.asks.get(g.key.accountId) ?? null,
            named,
            reads.byId,
          ),
        ),
        // Absent, never null, where it couldn't be read: null says no session is known.
        ...nowOf(now, g.key.accountId),
        ...movingOf(now.moving.get(g.key.accountId), told),
        // A stop stands until it's lifted, which start_agent doesn't do: it can't start one now.
        may_start: g.mayStart && g.stop === null,
        ...(g.stop === null
          ? {}
          : {
              stopped: {
                by: g.stop.by,
                at: iso(g.stop.at),
                why: g.stop.why ?? null,
                ...(g.stop.whyWithheld === true ? { why_withheld: true } : {}),
              },
            }),
        // A goal on a repository the caller can't read says nothing of it; words, to who answers for it.
        on: goalShown(g.goal, reads.goals, g.mayStart) ? g.goal : null,
        ...(g.usage === null ? {} : { reported_usage: g.usage }),
        ...(g.budget === null ? {} : { budget: budgetView(g.budget) }),
      })),
      ...(now.unread.size === 0
        ? {}
        : {
            now_unread:
              "Where an agent stands now (`now`), what it `said`, when it was last active and its `goal` are left out for " +
              String(now.unread.size) +
              " of these: its home didn't answer, or you don't read its statuses. Left out isn't idle.",
          }),
      next: page.next,
    };
    return toolResult(false, answer, says);
  },
};

/** How one stands, to the caller; undefined where its home didn't say. */
function standsIn(
  ctx: ToolContext,
  one: Moving | undefined,
  named: Named,
): StandsView | undefined {
  const { stands: told, goal } = one ?? {};
  const [who] = one === undefined ? [] : awaitedBy([one]);
  return told === undefined || told === null
    ? undefined
    : standsView(
        told,
        ctx.principal.kind === "agent",
        goal?.state === "says_done",
        who === undefined || told.forYou ? null : loginOf(named, who),
      );
}

/** Whom each of these waits for, by id, where that's one account: whom it asked, or whose review or answer it waits for. */
const awaitedBy = (all: readonly Moving[]): readonly number[] =>
  all.flatMap(({ stands, asks }) => {
    const who =
      stands?.is === "asking"
        ? asks?.account
        : stands?.is === "waiting"
          ? stands.waits?.who
          : null;
    return who == null ? [] : [who];
  });

/**
 * Where each of `ids` stands now, from its owner's Tenant (1 call): its newest session's run as
 * kept, for those whose statuses the caller reads. `unread` holds the rest, and every one when the
 * Tenant didn't answer: never read as "no session known", which is what a null one says.
 */
async function sessionsNow(
  ctx: ToolContext,
  owner: number,
  ids: readonly number[],
  /** Also those that need the caller, below this agent or anywhere; null: only `ids`. */
  needing: number | "all" | null = null,
): Promise<{
  readonly now: ReadonlyMap<number, TenantClient.Status.AgentNow | null>;
  /** Those waiting for a place among their owner's agents running at once. */
  readonly waiting: ReadonlySet<number>;
  /** Whom each that said it's asking waits for; none for the rest. */
  readonly asks: ReadonlyMap<number, Ask>;
  /** What each last said, when it last did something, and its goal. */
  readonly moving: ReadonlyMap<number, Moving>;
  readonly unread: ReadonlySet<number>;
  /** Those that need the caller, wherever they are; undefined where that wasn't asked, or their home didn't say. */
  readonly needing?: NowRead["needing"];
}> {
  const none = {
    now: new Map(),
    waiting: new Set<number>(),
    asks: new Map(),
    moving: new Map(),
  };
  if (ids.length === 0) return { ...none, unread: new Set() };
  try {
    const answer = await ctx.call(
      "repo",
      (token) =>
        TenantClient.feedAgentsNow(
          { TenantDomain: ctx.bindings.TenantDomain, token },
          { tenantId: owner },
          ids,
          needing,
        ),
      "status",
    );
    const now = new Map(answer.agents.map((s) => [s.agentId, s.now]));
    return {
      now,
      waiting: new Set(
        answer.agents.flatMap((s) => (s.waitsForPlace ? [s.agentId] : [])),
      ),
      asks: new Map(
        answer.agents.flatMap((s) =>
          s.asks === null ? [] : [[s.agentId, s.asks] as const],
        ),
      ),
      moving: new Map(answer.agents.map((s) => [s.agentId, s])),
      unread: new Set(ids.filter((id) => !now.has(id))),
      needing: answer.needing,
    };
  } catch (error) {
    // The list stands without it, said as not read: refused, or the Tenant down or on the release before.
    if (error instanceof HttpError) return { ...none, unread: new Set(ids) };
    throw error;
  }
}

/** `waiting_for` for one agent that's waiting for somebody; nothing for the rest. */
const waitsFor = (
  w: WaitingFor | null,
): { readonly waiting_for?: WaitingFor } =>
  w === null ? {} : { waiting_for: w };

/** `now` for one agent, or nothing where it wasn't read (`now_unread` on the page says so). */
function nowOf(
  read: Awaited<ReturnType<typeof sessionsNow>>,
  agentId: number,
): { now?: ReturnType<typeof nowOut> } {
  const n = read.now.get(agentId);
  return n === undefined || read.unread.has(agentId) ? {} : { now: nowOut(n) };
}

type NowRead = Awaited<ReturnType<typeof TenantClient.feedAgentsNow>>;

/** Whether it's moving, as its home answers it. */
type Moving = Pick<
  NowRead["agents"][number],
  "said" | "lastActiveAt" | "goal" | "stands" | "asks"
>;

/** What it last said, when it last did something and its goal, as `agents` answers them; nothing where they weren't read. */
function movingOf(m: Moving | undefined, told: boolean) {
  if (m === undefined) return {};
  // Left out, never null, where the token doesn't read them: null says that there's none.
  if (!told) return { last_active_at: iso(m.lastActiveAt) };
  return {
    said:
      m.said === null
        ? null
        : {
            text: m.said.text,
            at: iso(m.said.at),
            ...(m.said.cut ? { cut: true as const } : {}),
          },
    last_active_at: iso(m.lastActiveAt),
    goal:
      m.goal === null
        ? null
        : {
            sentence: m.goal.sentence,
            state: m.goal.state,
            may_answer: m.goal.mayAnswer,
          },
  };
}

/** Where its newest session stands, as `agents` answers it: its run's state, and why it isn't working. */
function nowOut(n: TenantClient.Status.AgentNow | null) {
  return n === null
    ? null
    : { state: n.state, cause: n.cause, at: new Date(n.at).toISOString() };
}

/**
 * A goal key's repository, lower-cased: `owner/name` of `owner/name#12`; ""
 * for a goal in words (`"…"`, Session.goalKey), which names none.
 */
function goalRepo(goal: string): string {
  if (goal.startsWith('"')) return "";
  return (/^[^#:]+/.exec(goal)?.[0] ?? "").toLowerCase();
}

/**
 * Whether a goal key is the caller's to see: an issue's or file's when they read its repository; one
 * in words when they answer for the agent (`may_start`: its owner, the organization's owner, or one in
 * its chain, who read its transcript too). An organization's other members see its repositories'
 * goals, not words said to agents they don't answer for.
 */
function goalShown(
  goal: string | null,
  reads: ReadonlySet<string>,
  answersFor: boolean,
): goal is string {
  if (goal === null) return false;
  return goal.startsWith('"') ? answersFor : reads.has(goalRepo(goal));
}

/**
 * Which of the page's repositories the caller reads: its goals', lower-cased as the goals name them, and
 * those asked in, by id with their names. One read, or none; a page of each is within MAX_READABLE.
 */
async function reposRead(
  ctx: ToolContext,
  agents: readonly { readonly goal: string | null }[],
  asks: readonly Ask[],
): Promise<{
  readonly goals: ReadonlySet<string>;
  readonly byId: ReadonlyMap<number, string>;
}> {
  const repos = [
    ...new Set(
      agents.flatMap((g) => (g.goal === null ? [] : [goalRepo(g.goal)])),
    ),
  ].filter((r) => /^[^/]+\/[^/]+$/.test(r));
  const ids = [
    ...new Set(asks.flatMap((x) => (x.repoId === null ? [] : [x.repoId]))),
  ];
  if (repos.length === 0 && ids.length === 0)
    return { goals: new Set(), byId: new Map() };
  const answer = await ctx.call(
    "repo",
    (token) =>
      ReadsClient.readable(
        { RepoService: ctx.bindings.RepoService, token },
        {
          names: repos.map((r) => ({
            owner: r.slice(0, r.indexOf("/")),
            name: r.slice(r.indexOf("/") + 1),
          })),
          ids,
        },
      ),
    "reads",
  );
  return {
    goals: new Set(answer.found.map((f) => f.asked.toLowerCase())),
    byId: new Map(
      answer.found.map(({ repo }) => [
        repo.repoId,
        repo.ownerLogin + "/" + repo.name,
      ]),
    ),
  };
}

const agent: Tool = {
  name: "agent",
  title: "One report",
  description:
    "How one of your reports is getting on, whole, in one call: how it `stands`, as its page says it, and whether it `waits_for_you`; what it last `said` it was on (null when it has said nothing), its newest `pull_requests` with whose move each is and whether it's `ready_to_merge` (each left out where it couldn't be read), its state and live session, whether it's `suspended` (by whom, when and the reason: `unsuspend_agent` lifts it; null when it isn't), its newest sessions (who started each, with what goal and words; how each ended, what model and effort it ran on and where each came from, and what its runner kept of its work), the model and effort `chosen` for its next session (null: nobody chose, so its role's file, else its maker, decides), the `goal` it has (its `state` is `says_done` when it says it's met and nobody has answered: `answer_goal`, with what it says shows it as `evidence`; null when it has none), what you wrote or assigned that couldn't start it (`not_started`: `at`, `why`, and `waits_for` `budget` where funding it has it start by itself on that; null once it starts, or when nothing of yours was refused), whom it's waiting for (`waiting_for`: `who`, you or anybody else; `since` when; what it asked `on`, `message`, or `mention` on an issue or pull request; and the question's page, `url`, null when you can't open it; null when it hasn't said it's waiting, which isn't a promise it isn't), and whether it `may_start` agents, on which `models` and most effort (null: any; left out when you may not read it). Its role in each repository is on that repository's Access page, and `set_access` sets both. With `everyone_below`, only how suspending it with everyone below it, or unsuspending them, is going: `counts`, `done`, and those left to look at (`agents`, 50 a page; `after` continues from `next`).",
  inputSchema: object(
    {
      agent: AGENT,
      everyone_below: EVERYONE_BELOW,
      after: {
        type: "integer",
        minimum: 0,
        description: "With `everyone_below`: a page's `next`.",
      },
    },
    ["agent"],
  ),
  annotations: { title: "One report", ...READ },
  purpose: "session",
  // What it may start is auth's `agents` route.
  otherPurposes: ["agents", "tree", ...PROGRESS_PURPOSES],
  // The directory read, its sessions, the names of people and repositories in one, what it may start, its
  // suspension (its tree), its question's repository as the caller reads it, its goal, what it last said,
  // its pull requests, how it stands at its owner's home.
  bound: 10,
  write: false,
  async handler(a, ctx) {
    const below = belowOf(a);
    if (typeof below === "string") return badArguments(below);
    if (below) return await readBelow(ctx, a);
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const [list, starts, suspended, on, progress, now] = await Promise.all([
      ctx.call("auth", (token) =>
        SessionClient.listSessions(
          at(ctx, token),
          { accountId: report.id },
          { before: null, limit: SESSIONS_SHOWN },
        ),
      ),
      startsOf(ctx, report.id),
      suspensionOf(ctx, report.id),
      ctx.call("auth", (token) =>
        GoalClient.getGoal(at(ctx, token), { accountId: report.id }),
      ),
      progressOf(ctx, report),
      sessionsNow(ctx, report.owner, [report.id]),
    ]);
    const within = namesIn(progress);
    const named = await namedByIdsWithRepos(
      ctx.directory,
      [
        ...list.sessions.flatMap(sessionIds),
        ...(list.held === null ? [] : [list.held.person]),
        ...(on.rest?.what.flatMap((w) => w.account ?? []) ?? []),
        ...within.accounts,
        ...awaitedBy([...now.moving.values()]),
      ],
      within.repos,
    );
    const stands = standsIn(ctx, now.moving.get(report.id), named);
    const newest = list.sessions[0];
    const live =
      newest !== undefined && newest.state !== "ended" ? newest : undefined;
    const ask = askOf(ctx, live, on.rest);
    const asked = await namesNow(
      ctx,
      ask === null || ask.repoId === null ? [] : [ask.repoId],
    );
    const waiting = waitingForOf(ctx, report.login, ask, named, asked.names);
    return toolResult(
      false,
      {
        agent: report.login,
        ...(stands === undefined ? {} : { stands }),
        state: live?.state ?? "none",
        since: live === undefined ? null : iso(live.since),
        session: live?.id ?? null,
        ...progressView(ctx, progress, named),
        suspended,
        goal:
          on.goal === null
            ? null
            : {
                sentence: on.goal.sentence,
                issue: on.goal.issue,
                state: on.goal.state,
                version: on.goal.version,
                evidence: on.goal.claim?.evidence ?? [],
                // Whether the answer is the caller's to give now.
                may_answer: on.mayCall,
                ...(on.withheld === true ? { withheld: true } : {}),
              },
        waiting_for: waiting,
        // What its starting session waits on a person for, on their machine; null when nothing holds it.
        held: heldView(list.held, named),
        // What the caller wrote or assigned that was to start it, and couldn't; null when nothing of theirs stands so.
        not_started: notStartedView(list.unstarted),
        // What its next session starts on; null where nobody chose.
        chosen: list.chosen,
        sessions: list.sessions.map((s) => sessionView(s, named)),
        ...(starts === undefined ? {} : startsOut(starts)),
      },
      [
        standsWords(
          ctx,
          report.login,
          live,
          newest === undefined,
          suspended,
          on,
          waiting,
          stands === undefined
            ? null
            : { ...stands, is: now.moving.get(report.id)?.stands?.is },
        ),
        ...progressWords(ctx, progress, named),
        ...(list.held === null ? [] : [heldWords(ctx, list.held, named)]),
        ...(list.unstarted === undefined
          ? []
          : [notStartedWords(report.login, list.unstarted)]),
      ].join(" "),
    );
  },
};

/**
 * What the caller wrote or assigned that couldn't start the agent, until it starts (githost#1117): when it was refused,
 * why (null with `withheld` where the caller's token doesn't read that), and what has it start by itself.
 */
function notStartedView(
  unstarted: Session.Unstarted | undefined,
): Record<string, unknown> | null {
  return unstarted === undefined
    ? null
    : {
        at: iso(unstarted.at),
        why: unstarted.said,
        ...(unstarted.said === null ? { withheld: true } : {}),
        waits_for: unstarted.waits ?? null,
      };
}

/** What an Inbox line about a refused start opens with: it has to say whose it is and what happened, and here both are said. */
const LINE_OPENS =
  /^\S+ (?:didn't start again|wasn't started(?: by your message| on \S+)?): /;

function notStartedWords(
  login: string,
  { at, said, waits }: Session.Unstarted,
): string {
  const why = said?.replace(LINE_OPENS, "").replace(/\.$/, "");
  return (
    "What you wrote or assigned " +
    agoWords(at) +
    " couldn't start it" +
    (why === undefined
      ? ", for a reason your token doesn't read."
      : ": " +
        (why.startsWith(login + " ") ? "it" + why.slice(login.length) : why) +
        ".") +
    (waits === "budget" ? " It starts by itself on that once it's funded." : "")
  );
}

/** What a starting or asleep session waits on its person for, as `agent` answers it. */
function heldView(
  held: Session.ListHeld | null,
  named: Named,
): Record<string, unknown> | null {
  return held === null
    ? null
    : {
        person: loginOf(named, held.person),
        on: held.on,
        reason: held.reason,
        machine: held.machine?.displayName ?? null,
        since: iso(held.since),
      };
}

/** Why it hasn't started, in words: what its person has to do, and where, when that's the reader. */
function heldWords(
  ctx: ToolContext,
  held: Session.ListHeld,
  named: Named,
): string {
  const yours = held.person === ctx.principal.id;
  const who = yours ? "you" : (loginOf(named, held.person) ?? "its person");
  const where =
    held.machine === null
      ? held.on === "codespace"
        ? "codespace"
        : "computer"
      : held.on + " " + held.machine.displayName;
  const their = yours ? "your " + where : who + "'s " + where;
  if (held.reason === "full")
    return (
      "It's waiting for room " +
      (held.machine === null
        ? "where it runs"
        : (held.on === "codespace" ? "in " : "on ") + where) +
      ". It starts by itself when another agent there finishes or has rested for a while."
    );
  if (held.reason === "setup")
    return (
      "It's waiting for " +
      (held.machine === null ? "the codespace it goes to" : where) +
      " to finish setting up. It starts by itself then."
    );
  if (held.reason === "stopped")
    return (
      (yours ? "You" : who) +
      " stopped " +
      (held.machine === null ? "the codespace it works in" : where) +
      ", so what it was to do there waits. Starting the codespace leaves it waiting: it goes on when " +
      (yours ? "you let it" : who + " lets it") +
      " from the codespaces page, or " +
      (yours ? "write" : "writes") +
      " to it."
    );
  if (held.reason === "access-ended")
    return (
      "It can't start in " +
      (held.machine === null ? "its codespace" : where) +
      ": your access to that codespace's repository ended. It starts by itself if you're given access again before the codespace is deleted."
    );
  if (held.reason === "locked")
    return (
      "It's waiting for " +
      (yours ? "you to put " + where + " back" : who) +
      (yours
        ? ". It has been shut since you were signed out everywhere, or the token that made it was revoked. The button is on " +
          ctx.links +
          "/codespaces"
        : " before it can start") +
      "."
    );
  if (held.reason === "limit")
    return (
      "It hasn't started: " +
      (held.machine === null ? "the codespace it goes to" : where) +
      " can't start, since " +
      (yours ? "your" : who + "'s") +
      " cloud machines have reached a limit for the month. It can once that's raised or the month turns."
    );
  const need =
    held.reason === "sign-in"
      ? // Nothing tells one that never was from one Claude has since refused (held-words.ts).
        "Nobody is signed in to Claude in " +
        their +
        ", or that sign-in has stopped working. It starts once " +
        (yours ? "you sign in" : who + " signs in") +
        " there." +
        (yours && held.machine !== null && held.on === "codespace"
          ? " Its terminal is on its page: " +
            ctx.links +
            "/codespaces/" +
            encodeURIComponent(held.machine.name)
          : "")
      : held.reason === "runner"
        ? "githost-runner isn't standing by in " +
          their +
          ". It starts when " +
          (yours ? "you run" : who + " runs") +
          " `githost-runner` there, or starts it again."
        : (yours ? "Your " : who + "'s ") +
          where +
          (held.reason === "claude-missing"
            ? " has no Claude Code, or one that's too old or won't start. The agent starts once that's put right, and the computer's page says how."
            : held.reason === "not-trusted"
              ? " has a Claude Code that doesn't trust the agents' folder. It starts once `githost-runner trust` is run there."
              : held.reason === "signing-in"
                ? " has a sign-in to Claude open in its terminal. It starts once that's finished."
                : " is offline. It starts when it's back.");
  return "It hasn't started: " + lowerFirst(need);
}

/** A sentence's words after a colon, its first letter lowercased. */
const lowerFirst = (said: string): string =>
  said.charAt(0).toLowerCase() + said.slice(1);

/**
 * An asleep session wakes when someone writes to it, but for a spent budget or its Claude limit. Where its last
 * wake was refused, a message is tried again, which is enough by itself only for some causes (causes.ts
 * `messageWakes`): for the rest, what's wrong is put right first (githost#583, #464).
 */
function asleepWords(live: Session.List["sessions"][number]): string {
  if (live.waitsUntil !== null)
    return "is asleep until its Claude limit resets, and nothing wakes it before then";
  if (live.wakeRefused !== null) {
    // Empty where the token doesn't read why.
    const said = lowerFirst(live.wakeRefused.replace(/\.$/, ""));
    const why = said === "" ? "" : ": " + said;
    const row = isCause(live.stopCause) ? causeRow(live.stopCause) : undefined;
    if (row?.next === "fund")
      return (
        "is asleep, and writing to it won't wake it until it's funded" + why
      );
    if (row?.next === "renew")
      return (
        "is asleep, and writing to it won't wake it. renew_agent starts it fresh, on the same goal" +
        why
      );
    if (
      isCause(live.stopCause) &&
      Ending.triesAgainAt(
        live.stopCause,
        live.wakeAgainAt ?? null,
        Date.now(),
      ) !== null
    )
      return "is asleep, and githost tries again by itself to wake it" + why;
    if (row?.messageWakes === true)
      return "is asleep, and wakes when someone writes to it" + why;
    return (
      (said === "" ? "is asleep, and couldn't be woken" : "is asleep" + why) +
      ". Once that's put right, writing to it wakes it"
    );
  }
  return "is asleep, and wakes when someone writes to it";
}

/** How a report stands, in a few sentences for someone who hears them rather than reads the data. */
function standsWords(
  ctx: ToolContext,
  login: string,
  live: Session.List["sessions"][number] | undefined,
  /** It has had no session at all: with a goal, nothing has begun on it (githost#583). */
  neverStarted: boolean,
  suspended: Suspension | null,
  on: Goal.Read,
  waiting: WaitingFor | null,
  /** As its home says it, and every page; null where that couldn't be read: its session says what it can. */
  stands: (StandsView & { readonly is: Standing | undefined }) | null,
): string {
  const name = agentWords(ctx, login);
  const said: string[] = [];
  if (suspended !== null) {
    const who = suspended.by === ctx.principal.login ? "You" : suspended.by;
    said.push(
      who +
        " stopped " +
        name +
        " " +
        agoWords(Date.parse(suspended.at)) +
        (suspended.reason_withheld === true
          ? ", and said why, which your token doesn't read."
          : suspended.reason === null || suspended.reason === ""
            ? "."
            : ": " + suspended.reason + "."),
    );
  } else {
    // What woke it no more, or what a message does, is the session's to say: its home has less of either.
    const refused =
      live?.state === "asleep" &&
      (live.waitsUntil !== null || live.wakeRefused !== null);
    const state =
      stands !== null && !refused && !neverStarted
        ? // Whom it asked, and when, is a sentence of its own below.
          stands.is === "asking" && waiting !== null
          ? "can't go on until it's answered"
          : stands.says
        : live === undefined
          ? neverStarted
            ? "hasn't started yet (`start_agent` starts it)"
            : "isn't running"
          : live.state === "running"
            ? live.usage?.activity === "working"
              ? "is working"
              : "is running, between steps"
            : live.state === "asleep"
              ? asleepWords(live)
              : live.state === "starting"
                ? "is starting"
                : "is stopping";
    said.push(name + " " + state + ".");
  }
  if (on.goal !== null)
    said.push(
      (on.withheld === true
        ? "It has a goal, which your token doesn't read"
        : "Its goal: " + (on.goal.sentence ?? "").replace(/\.$/, "")) +
        (on.goal.state === "says_done"
          ? on.mayCall
            ? ". It says that's done: is it done, or not yet, and why?"
            : ". It says that's done."
          : "."),
    );
  if (waiting !== null) {
    const asked =
      waiting.since === null
        ? ""
        : ", asked " + agoWords(Date.parse(waiting.since));
    said.push(
      live?.usage?.activity === "working"
        ? "It has a question for " +
            (waiting.who === null
              ? "somebody"
              : waiting.who === ctx.principal.login
                ? "you"
                : waiting.who) +
            asked +
            ", and goes on meanwhile."
        : "It's waiting for " +
            (waiting.who === null
              ? "somebody's"
              : waiting.who === ctx.principal.login
                ? "your"
                : waiting.who + "'s") +
            " answer" +
            (waiting.since === null
              ? "."
              : ", and asked " + agoWords(Date.parse(waiting.since)) + "."),
    );
  }
  return said.join(" ");
}

/**
 * Whose answer it rests on, by its own word (`send`'s or `comment`'s `asks`, githost#653): the caller's where
 * it asks several. Null when it hasn't said so. While it's in a turn, only what it asked since that began: what
 * it asked before may have been answered in its own window, which githost doesn't hear of.
 */
function askOf(
  ctx: ToolContext,
  live: Session.List["sessions"][number] | undefined,
  rest: Session.Rest | null,
): Ask | null {
  if (rest === null) return null;
  const since =
    live?.usage?.activity === "working" ? live.usage.activitySince : 0;
  const asks = rest.what.flatMap(
    ({ asks, account, answeredAt, on, repoId, thing, at = rest.at }) =>
      asks === true &&
      account !== null &&
      answeredAt === undefined &&
      at >= since
        ? [{ account, at, on, repoId, thing }]
        : [],
  );
  return asks.find((x) => x.account === ctx.principal.id) ?? asks[0] ?? null;
}

/** Who suspended an agent, when, and the reason they gave. */
interface Suspension {
  readonly by: string;
  readonly at: string;
  readonly reason: string | null;
  /** They gave one, and the caller's token doesn't read it. */
  readonly reason_withheld?: true;
}

/** Who suspended a report, when and the reason; null when it isn't (or the caller may not read its tree). */
async function suspensionOf(
  ctx: ToolContext,
  id: number,
): Promise<Suspension | null> {
  try {
    const tree = await ctx.call(
      "auth",
      (token) => AgentsClient.getTree(at(ctx, token), { accountId: id }),
      "tree",
    );
    const stopped = tree.stopped;
    return stopped === null ||
      stopped === undefined ||
      stopped.reason !== "stopped"
      ? null
      : {
          by: stopped.by,
          at: new Date(stopped.at).toISOString(),
          reason: stopped.why ?? null,
          ...(stopped.whyWithheld === true ? { reason_withheld: true } : {}),
        };
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return null;
    throw error;
  }
}

/** Whether a report starts agents, and on what, or undefined where the caller may not read it (403, 404). */
async function startsOf(
  ctx: ToolContext,
  id: number,
): Promise<Agents.Starts | undefined> {
  try {
    return await ctx.call(
      "auth",
      (token) => AgentsClient.getStarts(at(ctx, token), { accountId: id }),
      "agents",
    );
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return undefined;
    throw error;
  }
}

// ---- start, stop, renew ----

const MODEL = {
  type: ["string", "null"],
  description:
    'The model it runs on from this start on, as its harness names it (Claude Code: "claude-opus-5-5", "claude-sonnet-5-5"). Left out, it keeps the one chosen for it; null chooses none. With none chosen, its role\'s file\'s `model`, else yours.',
} as const;
const EFFORT = {
  type: ["string", "null"],
  description:
    'How hard it thinks from this start on, as its harness names it (Claude Code: "low", "medium", "high", "xhigh", "max"). Left out, it keeps the one chosen for it; null chooses none. With none chosen, its role\'s file\'s `effort`, else yours.',
} as const;

/** A start's or renew's model and effort, or why they aren't right. */
function runsOnOf(
  a: Record<string, unknown>,
):
  | { readonly model?: string | null; readonly effort?: string | null }
  | string {
  const { model, effort } = a;
  if (model !== undefined && model !== null && !isModelName(model))
    return MODEL_SAID;
  if (effort !== undefined && effort !== null && !isEffortName(effort))
    return EFFORT_SAID;
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

/**
 * That nobody chose the model of an agent that's starting, and what it goes by, for whoever pays for it (githost#1060).
 * Which one it gets isn't known yet: its role's file is read as the start is prepared (auth's fillRunsOn).
 */
function unchosenWords(started: Session.Started): string {
  return started.model === null && started.state === "starting"
    ? " Nobody chose its model: it gets its role's, else its maker's, else " +
        DEFAULT_RUNS_ON.model +
        ". `agent` says which once it's up."
    : "";
}

const startAgent: Tool = {
  name: "start_agent",
  title: "Start an agent",
  description:
    "Start an agent on a runner with a goal and your first words to it: a recorded act (started by you, with this goal, on this runner). With `new`, it makes the agent first, as yours (you're its creator, and it's in your chain), with at most what you have. Without `new`, it starts a report you have. Without `runner`, it starts where its person chose; naming one outside that is refused. Where nobody chose, it starts where it last ran; one that never ran, on a computer of its owner's when they have any (an online one with room first, else the one seen last, where the start waits), and in githost's own container only when they have none. `runner: \"githost\"` starts it in githost's own container, or is refused where it can't start there, never sent elsewhere. The answer's `on` says where it went (`kind`: `computer`, `codespace` or `githost`, and its `name`), `waits` why it can't run there yet (`offline`: it waits 15 minutes; `full`: for room; `sign-in`: for its person to sign in to Claude in that codespace; `not-standing-by`: for them to let agents work there; `stopped`: for them to let it go on in the codespace they stopped), and `on.others` where else you could start it now. A stopped report resumes its last conversation, with its memory, on the runner that holds its folder; `fresh: true` starts it fresh instead, from its record. One asleep because its Claude Code kept crashing, or for want of a budget it has since, is woken where it stopped, as its page's Start it again does.",
  inputSchema: object(
    {
      agent: {
        type: "string",
        description:
          "The agent's login (an owned agent's in full, `owner/name`, or its name alone). With `new`, the new agent's name.",
      },
      new: NEW,
      goal: GOAL,
      message: MESSAGE,
      runner: {
        type: "string",
        description:
          "A runner's id, or a computer's or codespace's name, or \"githost\" for a container of githost's, to choose it yourself; or \"codespaces\" for any of a person's own codespaces and nowhere else. Said by that person from their chat, \"codespaces\" is kept for its later starts too. Two with the name are refused, with both ids; one that isn't theirs is refused with those you may start on, and nothing is made.",
      },
      role: ROLE,
      program: PROGRAM,
      repos: REPOS,
      fresh: {
        type: "boolean",
        description:
          "true: start it fresh from its record rather than resume its last conversation.",
      },
      size: {
        enum: AGENT_SIZES,
        description:
          "In githost's own container, how big it is from this start on: " +
          agentSizesSaid() +
          ". Left out, it keeps the size it has; a new agent gets the smallest. Ask for more only for work that needs it, such as building a large project.",
      },
      image: {
        enum: AGENT_IMAGES,
        description:
          "In githost's own container, what it runs from this start on: " +
          agentImagesSaid() +
          ". Left out, it keeps the image it has; a new agent gets the standard one. Ask for web only for an agent that judges pages in WebKit.",
      },
      remote_control: {
        type: "boolean",
        description:
          "true runs its sessions under Remote Control from this start on, so a person can talk to it live from the Claude app; false stops that. Only the person whose Claude login it runs on turns it on; any person who may start the agent turns it off. While it's on, the agent works on a machine signed in to Claude as that person, so it's for an agent they'd trust with that login. Left out, it keeps what it has (off for a new agent). Such a session runs on that Claude login rather than through githost, so its spend is counted from its usage reports, after the fact: a turn can go past its budget before it's stopped.",
      },
      keys: {
        type: "array",
        items: { type: "string" },
        maxItems: MAX_KEYS,
        description:
          "Saved keys you have that it may use too, by name. It never sees one, as you don't. It has them for as long as you do, until you take them back, from this start on; whoever gave you one can say you may not pass it on.",
      },
      model: MODEL,
      effort: EFFORT,
    },
    ["agent"],
  ),
  annotations: { title: "Start an agent", ...WRITE_ONCE },
  purpose: "session",
  otherPurposes: ["agents", "reads", "keys", CODE_PURPOSE],
  // Whether a role named as a permission is a file, making it (its repositories' read, its creation) or the directory
  // read, its keys (MAX_KEYS), the start, and keeping where it runs.
  bound: 5 + MAX_KEYS,
  write: true,
  async handler(a, ctx) {
    const goal = goalOf(a);
    if (typeof goal === "string") return badArguments(goal);
    const message = messageOf(a);
    if (typeof message === "object") return badArguments(message.bad);
    const role = roleOf(a, goal);
    if (typeof role === "string") return badArguments(role);
    const repos = Session.parseRepos(a.repos);
    if (typeof repos === "string") return badArguments(repos);
    const runner = str(a, "runner") ?? null;
    if (a.fresh !== undefined && typeof a.fresh !== "boolean")
      return badArguments("fresh is true or false");
    const size = a.size;
    if (size !== undefined && !isAgentSize(size))
      return badArguments("size is one of " + agentSizesSaid());
    const image = a.image;
    if (image !== undefined && !isAgentImage(image))
      return badArguments("image is one of " + agentImagesSaid());
    const remoteControl = a.remote_control;
    if (remoteControl !== undefined && typeof remoteControl !== "boolean")
      return badArguments("remote_control is true or false");
    const runsOn = runsOnOf(a);
    if (typeof runsOn === "string") return badArguments(runsOn);
    const making = makingOf(a, ctx);
    if (typeof making === "string") return badArguments(making);
    const keys = keysIn(a, ctx);
    if (typeof keys === "string") return badArguments(keys);
    const meant = await accessMeant(ctx, role);
    if (meant !== null) return badArguments(meant);
    const newOne =
      making === null ? null : await makeAgent(ctx, making, runner);
    const report = newOne ?? (await reportOf(ctx, a));
    if (!isReport(report)) return report;
    const made = newOne !== null;
    const notGiven = newOne?.notGiven ?? [];
    const without =
      notGiven.length === 0
        ? ""
        : " It wasn't given " +
          notGiven.join(", ") +
          ": an administrator there adds it.";
    let started: Session.Started | Session.WaitingStart;
    try {
      // Before it starts, since a machine takes its keys as it does.
      await passKeys(ctx, report, keys);
      started = await ctx.call("auth", (token) =>
        SessionClient.startSession(
          at(ctx, token),
          { accountId: report.id },
          {
            runner,
            goal: goal ?? null,
            message: message ?? null,
            role,
            repos,
            fresh: false,
            resume: a.fresh !== true,
            ...(size === undefined ? {} : { size }),
            ...(image === undefined ? {} : { image }),
            ...(remoteControl === undefined ? {} : { remoteControl }),
            ...runsOn,
          },
        ),
      );
    } catch (error) {
      // Made, and it stays: what's left to do is start it.
      if (!made || !(error instanceof HttpError)) throw error;
      return toolResult(
        true,
        {
          agent: report.login,
          made,
          status: error.status,
          error: error.message,
        },
        "Made " +
          report.login +
          ", but it didn't start: " +
          error.message +
          ". Start it with start_agent, leaving out `new`." +
          without,
      );
    }
    if (started.id === null)
      return toolResult(
        false,
        {
          agent: report.login,
          made,
          session: null,
          waits_to_start: new Date(started.waitsToStart).toISOString(),
          why: started.why,
          ...(notGiven.length === 0 ? {} : { not_given: notGiven }),
        },
        (made ? "Made " + report.login + ". " : "") +
          "It hasn't started yet: " +
          started.why.replace(/\.$/, "") +
          ". It starts by itself, on what you asked, once that's done." +
          without,
      );
    const kept =
      isConnector(ctx.principal) && runner === Runner.CODESPACES_RUNNER
        ? await keepInCodespaces(ctx, report.id)
        : undefined;
    return toolResult(
      false,
      {
        agent: report.login,
        made,
        session: started.id,
        state: started.state,
        runner: started.runner,
        // Where it went: `on` has its name and what else could take it, which the session's `place` doesn't.
        ...(started.on === undefined ? {} : { on: started.on }),
        waits: started.waits ?? null,
        model: started.model,
        effort: started.effort,
        ...(started.filesIn === undefined ? {} : { files_in: started.filesIn }),
        ...(kept === undefined ? {} : { kept }),
        resumes: started.resumes,
        pending: started.pending,
        ...(notGiven.length === 0 ? {} : { not_given: notGiven }),
      },
      (made ? "Made " + report.login + ". " : "") +
        (started.state === "starting"
          ? startingWords(
              report.login,
              placeWords(started),
              // A codespace comes up for its person's start, rather than being waited for.
              started.on?.kind === "codespace" &&
                (started.waits ?? "offline") === "offline"
                ? started.on.codespace?.signedIn === false
                  ? "sign-in"
                  : undefined
                : started.waits,
              ctx.principal.kind !== "agent",
            )
          : "Started " +
            report.login +
            // A chat is told where in a sentence of its own (connector-tools).
            (isConnector(ctx.principal) && started.on !== undefined
              ? ""
              : " " + placeWords(started)) +
            ".") +
        unchosenWords(started) +
        (started.filesIn === undefined
          ? ""
          : " " + leftFilesWords(started.filesIn.name)) +
        (started.on?.others.some((o) => o.kind === "githost") === true
          ? ' To have it start on githost now instead, in a new conversation: `cancel_session`, then `start_agent` with `runner` "githost" and the same goal and message.'
          : "") +
        without,
    );
  },
};

/**
 * Their person said "in my codespaces" in a chat: it's kept, so a later wake doesn't land it on a laptop
 * (program#474). Whether it was; the start stands either way.
 */
async function keepInCodespaces(
  ctx: ToolContext,
  agentId: number,
): Promise<boolean> {
  try {
    // Only a person's own agents run in their codespaces, so the place is kept at their account.
    await ctx.call("auth", (token) =>
      PlaceClient.set(
        at(ctx, token),
        { accountId: ctx.principal.id },
        agentId,
        { place: "codespaces", runner: null },
      ),
    );
    return true;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return false;
  }
}

/** Where a start went, as a person calls it; a start asked again says only its runner. */
function placeWords(started: Pick<Session.Started, "on" | "runner">): string {
  const { on, runner } = started;
  if (on?.kind === "githost") return "in githost's own container";
  if (on?.kind === "codespace")
    return on.name === null ? "in a codespace" : "in " + on.name;
  return "on " + (on?.name ?? "runner " + runner);
}

/**
 * A start accepted and not yet running, said so it can't be read as running: what it waits for,
 * how to watch it, and that one that can't finish says so (agents read this answer literally). What githost
 * still does by itself is in the answer's `pending`. `person`: a person asked, so it waits for a computer that's off
 * however long that takes, and an agent's ends (githost/githost#1156).
 */
function startingWords(
  login: string,
  place: string,
  waits: Session.StartWaits | undefined,
  person: boolean,
): string {
  return (
    "Accepted, not yet running: " +
    login +
    " is starting " +
    place +
    waitsHow(waits, person)
  );
}

/** After the runner it starts on: what the start waits for there. */
function waitsHow(
  waits: Session.StartWaits | undefined,
  person: boolean,
): string {
  switch (waits) {
    case undefined:
      return " and runs when its runner takes it. Watch it with `agent`. A start that can't finish within ten minutes ends failed, `agent` says why, and its maker is told.";
    case "offline":
      return person
        ? ", which is off: the start waits until it's back, however long that takes. `agent` says how it stands, and `cancel_session` calls it off."
        : ", which is off: the start waits 15 minutes for it, then ends failed. `agent` says how it stands.";
    case "full":
      return ", which is full: the start waits for room. `agent` says how it stands.";
    case "sign-in":
      return ", its person's codespace, where nobody is signed in to Claude: the start waits until they sign in there. `agent` says how it stands.";
    case "not-standing-by":
      return ", its person's codespace, where they've stopped agents: the start waits until they let agents work there again. `agent` says how it stands.";
    case "claude-missing":
      return ", where Claude Code is missing, too old or won't start: the start waits until that's put right, and the computer's page says how. `agent` says how it stands.";
    case "not-trusted":
      return ", where Claude Code doesn't trust the agents' folder: the start waits until someone runs `githost-runner trust` there. `agent` says how it stands.";
    case "signing-in":
      return ", where a sign-in to Claude is open in the terminal: the start waits until it's finished. `agent` says how it stands.";
    case "limit":
      return ", its person's codespace, which is asleep and can't start: their cloud machines have reached a limit for the month. The start waits until that's raised or the month turns. `agent` says how it stands.";
    case "stopped":
      return ", its person's codespace, which they stopped: the start waits until they let it go on there. `agent` says how it stands.";
  }
}

const cancelSession: Tool = {
  name: "cancel_session",
  title: "Cancel an agent's session",
  description:
    "Cancel an agent's session, as GitHub cancels a run: \"stop what you're doing now\". Its runner pushes what's unpushed and ends the session (`agent` then says where it kept it). The agent isn't suspended: it stays reachable, and the next thing you, its owner or anyone else above it addresses to it, or a start, wakes it with its memory. Whoever may suspend it may cancel its session. To keep it from acting anywhere, `suspend_agent` (pages say Stop).",
  inputSchema: object({ agent: AGENT }, ["agent"]),
  annotations: { title: "Cancel an agent's session", ...DESTRUCTIVE },
  purpose: "session",
  // The directory read, the cancel.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    await ctx.call("auth", (token) =>
      SessionClient.stopSession(at(ctx, token), { accountId: report.id }),
    );
    return toolResult(
      false,
      { agent: report.login, state: "stopping" },
      "Canceled: its session ends when its runner answers. It isn't suspended: what you, its owner or anyone else above it next addresses to it wakes it.",
    );
  },
};

/** Where a suspension with everyone below begins: an agent, or a person for all of their own. */
type Top = Pick<Report, "id" | "login">;

const isTop = (t: Top | ToolResult): t is Top => "id" in t;

/** `everyone_below`, or why it isn't one. */
function belowOf(a: ToolArgs): boolean | string {
  const v = a["everyone_below"] ?? false;
  return typeof v === "boolean" ? v : "everyone_below is true or false";
}

/** The agent `agent` names, or the caller themself, a person who gave their own login (1 at most). */
async function topOf(ctx: ToolContext, a: ToolArgs): Promise<Top | ToolResult> {
  const { principal } = ctx;
  return principal.kind === "user" &&
    str(a, "agent")?.toLowerCase() === principal.login.toLowerCase()
    ? { id: principal.id, login: principal.login }
    : await reportOf(ctx, a);
}

/** How a suspension with everyone below stands, in words and in full (1: names). */
async function belowResult(
  ctx: ToolContext,
  top: Top,
  view: StopWalk.View,
): Promise<ToolResult> {
  const { counts, done } = view;
  const all =
    String(counts.agents) + (counts.agents === 1 ? " agent" : " agents");
  const left = String(counts.waiting + counts.stopping);
  const words =
    view.going === "stop"
      ? done
        ? `Suspended: ${all}. None of them can change anything on githost until they're unsuspended.`
        : `Suspending: ${all} found so far, ${left} not there yet. It goes on by itself; \`agent\` with \`everyone_below\` says how it stands.`
      : done
        ? `Unsuspended: ${String(counts.started)} of ${all}.`
        : `Unsuspending: ${left} of ${all} still to go. It goes on by itself; \`agent\` with \`everyone_below\` says how it stands.`;
  return toolResult(
    false,
    { agent: top.login, ...(await suspensionShape(ctx.directory, view)) },
    words,
  );
}

/** `agent` with `everyone_below`: the top, how it stands, names (3). */
async function readBelow(ctx: ToolContext, a: ToolArgs): Promise<ToolResult> {
  const after = int(a, "after", 0, 999_999_999);
  if (typeof after === "string") return badArguments(after);
  const top = await topOf(ctx, a);
  if (!isTop(top)) return top;
  const view = await ctx.call("auth", (token) =>
    StopWalkClient.getAll(
      at(ctx, token),
      { accountId: top.id },
      { which: "open", after: after ?? 0 },
    ),
  );
  return await belowResult(ctx, top, view);
}

const suspendAgent: Tool = {
  name: "suspend_agent",
  title: "Suspend an agent",
  description:
    "Suspend an agent, as GitHub suspends a user (pages say Stop): from its next request, wherever it runs, it can only save its work, to an ended branch in a repository it can write to. Nothing acts for it (no turns, wakes, schedules, CI jobs or writes) and it isn't started, until `unsuspend_agent`. Its session, if it has one, ends too, its work pushed first. The agents it made stay its own, and work on; `everyone_below` suspends them too, however many, and says how that stands: `counts`, `done`, and by name who is still ending and why, who is working outside githost, and who was spared (another owner's that you may not suspend). It goes on after this answers: `agent` with `everyone_below` reads it again. Who suspended it, when and the reason show on its page and in `agent`. Only someone who outranks whoever suspended it may unsuspend it, so a person's suspension holds against its lead.",
  inputSchema: object(
    {
      agent: AGENT,
      reason: {
        type: "string",
        maxLength: 500,
        description:
          "Why, in a sentence: kept with the suspension, for whoever finds it suspended.",
      },
      everyone_below: EVERYONE_BELOW,
    },
    ["agent"],
  ),
  annotations: { title: "Suspend an agent", ...DESTRUCTIVE },
  purpose: "session",
  // The directory read, the suspension, names for those below it not reached yet.
  bound: 3,
  write: true,
  async handler(a, ctx) {
    const below = belowOf(a);
    if (typeof below === "string") return badArguments(below);
    if (below) {
      const top = await topOf(ctx, a);
      if (!isTop(top)) return top;
      const view = await ctx.call("auth", (token) =>
        StopWalkClient.stopAll(
          at(ctx, token),
          { accountId: top.id },
          { why: str(a, "reason") ?? null },
        ),
      );
      return await belowResult(ctx, top, view);
    }
    // auth refuses a retired one in words that say what to do instead.
    const report = await reportOf(ctx, a, "retired-too");
    if (!isReport(report)) return report;
    const { stopped, session } = await ctx.call("auth", (token) =>
      SessionClient.stopAgent(
        at(ctx, token),
        { accountId: report.id },
        { why: str(a, "reason") ?? null },
      ),
    );
    return toolResult(
      false,
      {
        agent: report.login,
        suspended: {
          by: stopped.by,
          at: new Date(stopped.at).toISOString(),
          reason: stopped.why,
        },
        session: session?.id ?? null,
        state: session?.state ?? null,
      },
      session === null || session.state === "ended"
        ? "Suspended: it can change nothing on githost until it's unsuspended."
        : "Suspended: it can change nothing on githost until it's unsuspended. Its session ends when its runner answers.",
    );
  },
};

const unsuspendAgent: Tool = {
  name: "unsuspend_agent",
  title: "Unsuspend an agent",
  description:
    "Unsuspend an agent, as GitHub unsuspends a user (pages say Start it again): from its next request it acts as before, wherever it runs, and what's addressed to it wakes it. No session is started here (`start_agent` for that). With `everyone_below`, exactly those that suspended with it are unsuspended, and those that were working carry on by themselves; one with a suspension of its own keeps it. Only whoever suspended it, or someone who outranks them; a refusal says who suspended it and when. Nothing happens when it isn't suspended.",
  inputSchema: object({ agent: AGENT, everyone_below: EVERYONE_BELOW }, [
    "agent",
  ]),
  annotations: { title: "Unsuspend an agent", ...IDEMPOTENT_WRITE },
  purpose: "session",
  // The directory read, the unsuspend, names for those below it not reached yet.
  bound: 3,
  write: true,
  async handler(a, ctx) {
    const below = belowOf(a);
    if (typeof below === "string") return badArguments(below);
    if (below) {
      const top = await topOf(ctx, a);
      if (!isTop(top)) return top;
      const view = await ctx.call("auth", (token) =>
        StopWalkClient.startAll(at(ctx, token), { accountId: top.id }),
      );
      return await belowResult(ctx, top, view);
    }
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    await ctx.call("auth", (token) =>
      SessionClient.liftStop(at(ctx, token), { accountId: report.id }),
    );
    return toolResult(
      false,
      { agent: report.login, suspended: null },
      "Unsuspended: it acts as before.",
    );
  },
};

const removeFolder: Tool = {
  name: "remove_folder",
  title: "Remove a folder from an agent's home",
  description:
    "Remove a folder from a report's home, as its runner sees it: `path` relative to the agent's own folder (a clone, a build's output, a cache), never the folder itself or anything outside it. For an agent whose disk is full, or whose permissions refuse `rm`: it runs while its session runs, and a container is started for it if none is up. Whoever may stop the agent may; never the agent itself. How it went, and how much it freed, reaches you and the agent as a delivery.",
  inputSchema: object(
    {
      agent: AGENT,
      path: {
        type: "string",
        maxLength: 1024,
        description:
          "The folder, relative to the agent's own: `program/.git`, `githost/target`. No `..`, not absolute.",
      },
    },
    ["agent", "path"],
  ),
  annotations: {
    title: "Remove a folder from an agent's home",
    ...DESTRUCTIVE,
  },
  purpose: "session",
  // The directory read, the remove.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const path = str(a, "path");
    if (path === undefined || path === "")
      return badArguments("path is required: a folder inside the agent's own");
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const { job } = await ctx.call("auth", (token) =>
      SessionClient.removeFolder(
        at(ctx, token),
        { accountId: report.id },
        { path },
      ),
    );
    return toolResult(
      false,
      { agent: report.login, path, job },
      "Asked: its runner removes it, and you and the agent hear how it went, and how much it freed.",
    );
  },
};

const reassign: Tool = {
  name: "reassign",
  title: "Hand a report to another",
  description:
    "Hand one of your reports to another of your reports: from then on it answers to `to`, which may fund, steer and stop it, and its budget goes with it: what's left of its own stays its own, and without one it spends from `to`'s from then on. `to` reads its messages and transcripts from then on, not the ones before. Only your own direct reports, both of them; deeper down, hand it on in steps. When you retire, your reports pass up to whoever answers for you; a suspension leaves them with you.",
  inputSchema: object(
    {
      agent: {
        type: "string",
        description:
          "The report to hand on: its login (an owned agent's in full, `owner/name`), one you made.",
      },
      to: {
        type: "string",
        description:
          "The report it answers to from now on: its login, another you made.",
      },
    },
    ["agent", "to"],
  ),
  annotations: { title: "Hand a report to another", ...DESTRUCTIVE },
  purpose: "agents",
  // The directory read for both, the caller's own Account's reassign (its move runs in auth's saga).
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const pair = await reportPairOf(ctx, a);
    if (!("length" in pair)) return pair;
    const [report, to] = pair;
    // The caller's own Account decides: both its own agents, `to` live.
    // A repeat while it moves answers the same.
    await ctx.call("auth", (token) =>
      AgentsClient.reassignAgent(
        at(ctx, token),
        { accountId: ctx.principal.id },
        report.id,
        { to: to.id },
      ),
    );
    return toolResult(
      false,
      { agent: report.login, to: to.login },
      report.login +
        " answers to " +
        to.login +
        " now, its budget with it; it moves over in a moment.",
    );
  },
};

const setAccess: Tool = {
  name: "set_access",
  title: "Set what an agent may do",
  description:
    'Set what an agent below you may do. With `repository`, its `role` there: at most your own, and null takes the role away, from every agent it made too. An administrator raises a role it has already, or gives back one that was taken away. `repository: "all"` with a null `role` takes its role on every repository: it keeps those given one by one, and `also_lost` names agents below it that lost theirs. Or whether it may start agents and on what: `may_start`, `models` and `max_effort`, within your own; what you leave out stays, and the agents it made keep theirs. You may give both in one call.',
  inputSchema: object(
    {
      agent: AGENT,
      repository: {
        type: "string",
        description: 'For `role`: "owner/name", or "all" with null.',
      },
      role: {
        type: ["string", "null"],
        enum: [...ROLES, null],
        description: ROLE_NAMES.description + " null: none.",
      },
      may_start: {
        type: "boolean",
        description: "Whether it may make and start agents.",
      },
      models: MODELS,
      max_effort: MAX_EFFORT,
    },
    ["agent"],
  ),
  annotations: { title: "Set what an agent may do", ...IDEMPOTENT_WRITE },
  purpose: "agents",
  otherPurposes: ["access"],
  // The directory read for the agent and one for the repository, its role, and what it may start; or, for "all", who
  // below loses theirs in place of the repository's.
  bound: 4,
  write: true,
  async handler(a, ctx) {
    const { repository, role } = a;
    if ((repository === undefined) !== (role === undefined))
      return badArguments("repository and role go together");
    if (role !== undefined && role !== null && !isRole(role))
      return badArguments("role is one of " + ROLES.join(", ") + ", or null");
    const [ownerName, name, more] =
      typeof repository === "string" ? repository.split("/") : [];
    const everywhere = repository === "all";
    if (everywhere && role !== null)
      return badArguments(
        'with repository "all", role is null: only a person gives a role on every repository',
      );
    if (
      repository !== undefined &&
      !everywhere &&
      (ownerName === undefined || name === undefined || more !== undefined)
    )
      return badArguments('repository is "owner/name"');
    let starts: Agents.StartsBody;
    try {
      starts = parseStarts(a);
    } catch (error) {
      if (error instanceof HttpError) return badArguments(error.message);
      throw error;
    }
    const startsAsked = Object.values(starts).some((v) => v !== undefined);
    if (role === undefined && !startsAsked)
      return badArguments(
        "give repository and role, or may_start, models or max_effort",
      );
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const done: string[] = [];
    let lost: TenantClient.Reach.LosingAnswer | null = null;
    if (everywhere) {
      const home = { tenantId: report.owner };
      const tenant = (token: string) => ({
        TenantDomain: ctx.bindings.TenantDomain,
        token,
      });
      // Before it's taken: afterward nothing says who had what.
      lost = await ctx.call(
        "repo",
        (token) => TenantClient.getLosing(tenant(token), home, report.id, null),
        "access",
      );
      if (lost.role !== null)
        await ctx.call(
          "repo",
          (token) =>
            TenantClient.deleteAgentAll(tenant(token), home, report.id),
          "access",
        );
      done.push(
        lost.role === null
          ? "it had no role on every repository, so nothing changed"
          : "took away its role on every repository" +
              (lost.agents.length === 0
                ? ""
                : ", and what " +
                  lost.agents
                    .map((l) => l.login ?? String(l.accountId))
                    .join(", ") +
                  (lost.next === null ? "" : " and others") +
                  " had by it"),
      );
    } else if (
      role !== undefined &&
      ownerName !== undefined &&
      name !== undefined
    ) {
      const { repo } = await repoAndLogins(ctx.directory, ownerName, name, []);
      // As its owner's Tenant answers one the caller can't see.
      if (repo === undefined)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "Not Found",
        });
      const repoId = repo.id;
      await ctx.call(
        "repo",
        async (token) => {
          const tenant = { TenantDomain: ctx.bindings.TenantDomain, token };
          const home = { tenantId: repo.ownerId };
          if (role === null)
            await TenantClient.deleteAccess(tenant, home, repoId, report.id);
          else
            await TenantClient.putAccess(tenant, home, repoId, report.id, {
              role,
            });
        },
        "access",
      );
      done.push(
        role === null
          ? "took away its role in " + ownerName + "/" + name
          : "gave it " + role + " in " + ownerName + "/" + name,
      );
    }
    const now = startsAsked
      ? await ctx.call("auth", (token) =>
          AgentsClient.setStarts(
            at(ctx, token),
            { accountId: report.id },
            starts,
          ),
        )
      : null;
    if (now !== null) done.push("set what it may start");
    return toolResult(
      false,
      {
        agent: report.login,
        ...(role === undefined ? {} : { repository, role }),
        ...(lost === null
          ? {}
          : {
              also_lost: lost.agents.map((l) => ({
                agent: l.login ?? String(l.accountId),
                role: l.role,
                repositories: l.repositories,
              })),
              also_lost_more: lost.next !== null || !lost.known,
            }),
        ...(now === null ? {} : startsOut(now)),
      },
      report.login + ": " + done.join(", and ") + ".",
    );
  },
};

const retireAgent: Tool = {
  name: "retire_agent",
  title: "Retire an agent",
  description:
    "End a report for good: its tokens end at once, what it held moves up to you, and the agents it made become yours. It can't be restored. A session a runner is running is stopped, and its unpushed work kept on an ended branch.",
  inputSchema: object({ agent: AGENT }, ["agent"]),
  annotations: { title: "Retire an agent", ...DESTRUCTIVE },
  purpose: "agents",
  // The directory read, the Account's POST /retire (its own fan-out runs in auth's saga).
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const report = await reportOf(ctx, a, "retired-too");
    if (!isReport(report)) return report;
    // The Account decides who may (its owner, its chain, an organization's owner, an
    // administrator), of one retired already too: a repeat changes nothing there, and it says so.
    // The directory hears of a retirement a moment after, so only the Account's answer is sure.
    const answer = await ctx.call("auth", (token) =>
      AgentsClient.retireAgent(
        at(ctx, token),
        { accountId: report.id },
        { reason: null },
      ),
    );
    if (answer.already)
      return toolResult(
        false,
        { agent: report.login, retired: true, already: true },
        report.login + " is already retired: nothing changed.",
      );
    return toolResult(
      false,
      { agent: report.login, retired: true },
      "Retired " +
        report.login +
        ": what it held moves to you, a page at a time.",
    );
  },
};

const renewAgent: Tool = {
  name: "renew_agent",
  title: "Renew an agent",
  description:
    "A fresh session for a report, in the same folder on the same runner, replacing its live one: a clean context with the work in place. With `keep_conversation`, it's restarted instead: it goes on with the same conversation, for one that's running and takes nothing in. Its goal and role carry over unless you give them; its role's guide is read again, as the program has it now.",
  inputSchema: object(
    {
      agent: AGENT,
      goal: GOAL,
      message: MESSAGE,
      role: ROLE,
      program: PROGRAM,
      repos: REPOS,
      model: MODEL,
      effort: EFFORT,
      keep_conversation: {
        type: "boolean",
        description:
          "Go on with the same conversation, rather than begin a fresh one.",
      },
    },
    ["agent"],
  ),
  annotations: { title: "Renew an agent", ...WRITE_ONCE },
  purpose: "session",
  otherPurposes: [CODE_PURPOSE],
  // Whether a role named as a permission is a file, the directory read, the renew.
  bound: 3,
  write: true,
  async handler(a, ctx) {
    const goal = goalOf(a);
    if (typeof goal === "string") return badArguments(goal);
    const message = messageOf(a);
    if (typeof message === "object") return badArguments(message.bad);
    const role = roleOf(a, goal);
    if (typeof role === "string") return badArguments(role);
    const repos = Session.parseRepos(a.repos);
    if (typeof repos === "string") return badArguments(repos);
    const runsOn = runsOnOf(a);
    if (typeof runsOn === "string") return badArguments(runsOn);
    if (
      a.keep_conversation !== undefined &&
      typeof a.keep_conversation !== "boolean"
    )
      return badArguments("keep_conversation: true or false");
    const meant = await accessMeant(ctx, role);
    if (meant !== null) return badArguments(meant);
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const renewed = await ctx.call("auth", (token) =>
      SessionClient.startSession(
        at(ctx, token),
        { accountId: report.id },
        {
          runner: null,
          goal: goal ?? null,
          message: message ?? null,
          role,
          repos,
          fresh: true,
          resume: a.keep_conversation === true,
          ...runsOn,
        },
      ),
    );
    return toolResult(
      false,
      {
        agent: report.login,
        session: renewed.id,
        state: renewed.state,
        renews: renewed.renews,
        pending: renewed.pending,
      },
      "Renewed " +
        report.login +
        ". " +
        startingWords(
          report.login,
          placeWords(renewed),
          renewed.waits,
          ctx.principal.kind !== "agent",
        ),
    );
  },
};

// ---- transcript ----

/** What `transcript`'s arguments ask for, or the message why they don't. */
function conversationAsked(a: ToolArgs): Conversation.Asked | string {
  const places: Partial<Record<"before" | "from" | "open", number>> = {};
  for (const name of ["before", "from", "open"] as const) {
    const place = int(a, name, 0, Number.MAX_SAFE_INTEGER);
    if (typeof place === "string") return place;
    if (place !== undefined) places[name] = place;
  }
  const limit = int(a, "limit", 1, Conversation.MAX_ROWS);
  if (typeof limit === "string") return limit;
  const when = str(a, "at");
  const moment = when === undefined ? undefined : Date.parse(when);
  if (Number.isNaN(moment)) return "at is a time, as 2026-12-21T09:00:00Z";
  return { ...places, limit, at: moment, find: str(a, "find") };
}

const transcript: Tool = {
  name: "transcript",
  title: "A report's transcript",
  description:
    "Read what was said and done in a report's session, as its page shows it. You get its newest session's newest rows: the last one is what it's doing now. Each has its `place`, when, and its `kind`: `said` (the agent), `told` (whoever is at its terminal), `brief` (who started it, its goal, their words), `delivery` (what githost brought it), `goal` and `githost` (githost's own words to it), `tool` (what it used, `with` what, the start of its `answer`; `ended` when it `failed`, was `refused` or left `unanswered`), `note`. Pages are short: `earlier` has how many rows come before and the `before` that reads them, `later` the `from` that reads on, where a live session's new rows will be. What ends in … was shortened, and `cut` says from how long: `open` its `place` to read it whole, with the rows beside it. To check something you were told, `find` a word: the rows with it, newest first, back to `searched_back_to`. With `save: true` you get, in place of the rows, a shell command that saves the whole log, byte for byte, to a file in your workspace. It signs in as you (`$GITHOST_TOKEN`, or else git's credential for githost).",
  inputSchema: object(
    {
      agent: AGENT,
      session: {
        type: "string",
        description: "A session's id (from `agent`). Default: the newest.",
      },
      find: {
        type: "string",
        description:
          "Words to look for, in what was said and what tools were given and answered.",
      },
      open: {
        type: "integer",
        minimum: 0,
        description: "A row's `place`, to read it whole.",
      },
      before: {
        type: "integer",
        minimum: 0,
        description:
          "The rows before this place; with `find`, search on from there.",
      },
      from: {
        type: "integer",
        minimum: 0,
        description: "The rows from this place on.",
      },
      at: {
        type: "string",
        description: "The rows from this time on, as 2026-12-21T09:00:00Z.",
      },
      subagent: {
        type: "string",
        description:
          "What a subagent did, once finished: the `subagent` of the row that started it.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: Conversation.MAX_ROWS,
        description:
          "Rows a page at most. Default 30; long ones make it fewer.",
      },
      save: {
        type: "boolean",
        description: "Answers a command that saves the whole log to a file.",
      },
    },
    ["agent"],
  ),
  annotations: { title: "A report's transcript", ...READ },
  purpose: "session",
  // The directory read, the newest session when none is named, the page (a search reads back as far as 4).
  bound: 2 + Conversation.BOUNDS.conversation,
  write: false,
  async handler(a, ctx) {
    const named = str(a, "session");
    if (
      a.session !== undefined &&
      (named === undefined || !SESSION_ID.test(named))
    )
      return badArguments("session is a session's id");
    const asked = conversationAsked(a);
    if (typeof asked === "string") return badArguments(asked);
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    let session = named;
    if (session === undefined) {
      const list = await ctx.call("auth", (token) =>
        SessionClient.listSessions(
          at(ctx, token),
          { accountId: report.id },
          { before: null, limit: 1 },
        ),
      );
      session = list.sessions[0]?.id;
      if (session === undefined)
        return toolResult(
          true,
          { error: "no sessions" },
          "transcript: " + report.login + " has had no session",
        );
    }
    const id = session;
    if (a.save === true) {
      // No link or key: the download is the caller's own request, checked as it's made
      // (requirements.md, "Every mechanism": a transcript is its agent's, its owner's and its
      // chain's only, so a pasted URL reads nothing and losing access ends it at once).
      const url =
        ctx.links +
        "/api/v3/users/" +
        report.login +
        "/sessions/" +
        id +
        "/transcript.jsonl";
      const file = id + ".jsonl";
      // The caller's token never appears here: GITHOST_TOKEN when it's set, else git's credential
      // for githost (a githostd session's helper, which hands out the session's own token).
      const credential =
        "t=${GITHOST_TOKEN:-$(printf 'url=" +
        ctx.links +
        "\\n\\n' | git credential fill 2>/dev/null | sed -n 's/^password=//p')}; ";
      return toolResult(
        false,
        {
          agent: report.login,
          session: id,
          url,
          file,
          // 202 while it's put together whole: asked again every 3 s, for 3 minutes at most.
          command:
            credential +
            // On curl's stdin: its arguments are any process's on that machine to read.
            `for i in $(seq 60); do c=$(printf 'header = "Authorization: Bearer %s"' "$t" | curl -sS -K - -o ` +
            file +
            " -w '%{http_code}' '" +
            url +
            '\'); [ "$c" = 200 ] && break; [ "$c" = 202 ] || { echo "HTTP $c"; break; }; sleep 3; done',
        },
        "Run `command` to save " +
          report.login +
          "'s transcript of session " +
          id +
          " to " +
          file +
          ", downloaded as you.",
      );
    }
    const did = str(a, "subagent");
    const read: Conversation.Read =
      did === undefined
        ? (where) =>
            ctx.call("auth", (token) =>
              SessionClient.getTranscript(
                at(ctx, token),
                { accountId: report.id },
                id,
                where,
              ),
            )
        : Conversation.readIn(
            await ctx.call("auth", async (token) =>
              (
                await SessionClient.getSubagent(
                  at(ctx, token),
                  { accountId: report.id },
                  id,
                  did,
                )
              ).text(),
            ),
          );
    return toolResult(false, {
      agent: report.login,
      session: id,
      ...(did === undefined ? {} : { subagent: did }),
      ...(await Conversation.conversation(read, asked)),
    });
  },
};

// ---- budget, fund ----

/** A ledger row as a supervisor reads it: USD, and who acted. */
function ledgerView(e: Budget.Line, named: Named): Record<string, unknown> {
  const usd = (n: number) => n / 1_000_000;
  const before = e.before;
  return {
    id: e.id,
    at: iso(e.at),
    kind: e.kind,
    amount_usd: usd(e.amount),
    by: loginOf(named, e.by),
    ...(e.other === null ? {} : { with: loginOf(named, e.other) }),
    ...(e.session === null ? {} : { session: e.session }),
    ...(e.kind === "spend"
      ? {
          uncached_input_tokens: e.uncached,
          cached_input_tokens: e.cached,
          output_tokens: e.output,
        }
      : {}),
    // A set says what it moved the budget from.
    ...(e.kind === "set" && before !== null
      ? { from_usd: before.budget === null ? null : usd(before.budget) }
      : {}),
    // What came back is amount_usd.
    ...(e.kind === "returned" && before !== null
      ? { spent_usd: usd(e.spent - before.spent) }
      : {}),
  };
}

const budget: Tool = {
  name: "budget",
  title: "A budget and its ledger",
  description:
    "An agent's budget (yours, or a report's): what it may spend in US dollars at list prices, what it and the agents without a budget of their own below it have spent, what it handed down to agents with one, and what's left (`headroom_usd`); with its ledger, newest first. A `spend` is what an agent spent in one session on one day, with its tokens: `with` names it when it's another agent spending from this budget. A `set` says what it moved the budget from (`from_usd`); a `removed` took it away, and its amount is what was left; `returned` is what came back from an agent this one gave it to, with what that one had spent or handed on of it by then (`spent_usd`), and `left` what a retired agent had left of what people gave it. `budget_usd` is null for an agent with no budget of its own: it spends from `spends_from`'s.",
  inputSchema: object(
    {
      agent: AGENT,
      before: {
        type: "integer",
        minimum: 1,
        description: "Older ledger rows: a page's `next`.",
      },
    },
    ["agent"],
  ),
  annotations: { title: "A budget and its ledger", ...READ },
  purpose: "budget",
  // The directory read, the budget, the ledger's people.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    const before = a.before ?? null;
    if (
      before !== null &&
      (typeof before !== "number" || !Number.isInteger(before) || before < 1)
    )
      return badArguments("before is a page's `next`");
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const view = await ctx.call("auth", (token) =>
      BudgetClient.getBudget(
        at(ctx, token),
        { accountId: report.id },
        { before, limit: LEDGER_PAGE },
      ),
    );
    const named = await namedByIds(ctx.directory, [
      view.spendsFrom,
      ...view.ledger.flatMap((e) => [
        ...(e.by === null ? [] : [e.by]),
        ...(e.other === null ? [] : [e.other]),
      ]),
    ]);
    return toolResult(false, {
      agent: report.login,
      ...budgetView(view.state),
      spends_from: loginOf(named, view.spendsFrom),
      ledger: view.ledger.map((e) => ledgerView(e, named)),
      next: view.next,
    });
  },
};

/** It has left the caller's budget and hasn't reached `login` yet (githost#858). */
const onItsWay = (login: string, amount: number) =>
  toolResult(
    false,
    { agent: login, on_its_way_usd: amount / 1e6 },
    asSet(amount / 1e6) +
      " has left your budget and is on its way to " +
      login +
      ". It arrives by itself, so don't send it again.",
  );

const fund: Tool = {
  name: "fund",
  title: "Fund an agent",
  description:
    "Give a report more budget, in US dollars at list prices: out of the budget you spend from (an agent funds the agents it made; what's left of your part comes back when it's lowered or retires). One with no budget of its own gets one: from then on it spends from that. One that had spent its budget goes on where it stopped, with its memory: its session is told.",
  inputSchema: object(
    {
      agent: AGENT,
      amount_usd: {
        type: "number",
        exclusiveMinimum: 0,
        description: "US dollars to add.",
      },
      key: {
        type: "string",
        minLength: 1,
        maxLength: 255,
        description:
          "Any text naming this funding, so asking again (after a timeout, say) adds it once: the same key and amount for the same agent moves nothing and answers with its budget as it stands. Optional.",
      },
    },
    ["agent", "amount_usd"],
  ),
  annotations: { title: "Fund an agent", ...WRITE_ONCE },
  purpose: "budget",
  // The directory read, the fund.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const usd = a.amount_usd;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0)
      return badArguments("amount_usd is a positive number");
    const amount = micro(usd);
    if (amount < 1) return badArguments("amount_usd is too small to add");
    const key = a.key;
    if (
      key !== undefined &&
      (typeof key !== "string" || !Budget.IDEMPOTENCY_KEY.test(key))
    )
      return badArguments("key is 1 to 255 printable ASCII characters");
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    const funded = await ctx.call("auth", (token) =>
      BudgetClient.fundBy(
        at(ctx, token),
        ctx.principal,
        { accountId: report.id },
        amount,
        undefined,
        key,
      ),
    );
    if (funded === null) return onItsWay(report.login, amount);
    const view = budgetView(funded.state);
    const headroom = view.headroom_usd;
    return toolResult(
      false,
      {
        agent: report.login,
        ...view,
        resumed: funded.resumed,
        ...(funded.replayed === true ? { already: true } : {}),
      },
      (funded.replayed === true
        ? "Already funded under that key, nothing added: "
        : "Funded ") +
        report.login +
        (typeof headroom === "number"
          ? ": " + down(headroom) + " to spend"
          : "") +
        (funded.resumed ? "; it goes on." : "."),
    );
  },
};

const setBudget: Tool = {
  name: "set_budget",
  title: "Set an agent's budget",
  description:
    "Set a report's budget to a number of US dollars at list prices, up or down, while it works. Give `was_usd`, its budget_usd as you last read it (null when it had none): if it changed since, nothing is set and you get it as it stands. Never below what it has spent and handed on: asked for less, it's set to that, and it stops, as running out does. Lowered, it takes what people gave first, then other agents' parts, newest first, then its maker's, and each goes back to whoever gave it. It hears who set it and what it has left. An agent lowers the agents it made, never below what people gave them, and raises them out of its own budget. `budget_usd` null takes its budget away: what's left goes back the same way, and it spends from its maker's budget, or with no limit when a person made it. An agent takes away only a budget that came from money it could lower, never one a person gave.",
  inputSchema: object(
    {
      agent: AGENT,
      budget_usd: {
        type: ["number", "null"],
        minimum: 0,
        description:
          "US dollars it may spend in all; null takes its budget away.",
      },
      was_usd: {
        type: ["number", "null"],
        minimum: 0,
        description:
          "Its budget_usd as you last read it; null when it had none.",
      },
    },
    ["agent", "budget_usd", "was_usd"],
  ),
  annotations: { title: "Set an agent's budget", ...WRITE_ONCE },
  purpose: "budget",
  // The directory read, the set (or a maker's allotment).
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const usd = a.budget_usd;
    const wasUsd = a.was_usd;
    if (
      usd !== null &&
      (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0)
    )
      return badArguments(
        "budget_usd is a number, 0 or more, or null to take its budget away",
      );
    if (
      wasUsd !== null &&
      (typeof wasUsd !== "number" || !Number.isFinite(wasUsd) || wasUsd < 0)
    )
      return badArguments(
        "was_usd is its budget_usd as you last read it, or null when it had none",
      );
    const amount = usd === null ? null : micro(usd);
    const was = wasUsd === null ? null : micro(wasUsd);
    const report = await reportOf(ctx, a);
    if (!isReport(report)) return report;
    // An agent raising one it made hands the difference down out of its own budget.
    if (
      ctx.principal.kind === "agent" &&
      was !== null &&
      amount !== null &&
      amount > was
    ) {
      const funded = await ctx.call("auth", (token) =>
        BudgetClient.fundBy(
          at(ctx, token),
          ctx.principal,
          { accountId: report.id },
          amount - was,
          was,
        ),
      );
      if (funded === null) return onItsWay(report.login, amount - was);
      const view = budgetView(funded.state);
      return toolResult(
        false,
        { agent: report.login, set: true, ...view, resumed: funded.resumed },
        "Set " + report.login + "'s budget to " + asSet(amount / 1e6) + ".",
      );
    }
    const answer = await ctx.call("auth", (token) =>
      BudgetClient.setBudget(
        at(ctx, token),
        { accountId: report.id },
        {
          budget: amount,
          was,
        },
      ),
    );
    const view = budgetView(answer.state);
    const { budget: stands } = answer.state;
    const now = (stands ?? 0) / 1e6;
    if (!answer.set)
      return toolResult(
        true,
        { agent: report.login, set: false, ...view },
        report.login +
          "'s budget changed since you read it, so nothing was set. " +
          (stands === null ? "It has none" : "It's " + asSet(now)) +
          " now: set it again from that.",
      );
    const headroom = view.headroom_usd;
    return toolResult(
      false,
      {
        agent: report.login,
        set: true,
        ...view,
        floor: answer.floor,
        back_usd: answer.back / 1e6,
        resumed: answer.resumed,
      },
      (amount === null
        ? report.login +
          " has no budget of its own now: it spends from its maker's, or with no limit if a person made it"
        : "Set " + report.login + "'s budget to " + asSet(now)) +
        (answer.floor
          ? ", what it had already spent and handed on, so it stops until it's raised"
          : typeof headroom === "number"
            ? ": " + down(headroom) + " left"
            : "") +
        (answer.back > 0
          ? "; " +
            asSet(answer.back / 1e6) +
            " goes back to " +
            (amount === null
              ? "the agents that gave it"
              : "the agent that made it")
          : "") +
        (answer.resumed ? "; it goes on." : "."),
    );
  },
};

export {
  ORG,
  treeOf,
  agent,
  agents,
  budget,
  fund,
  setBudget,
  renewAgent,
  reassign,
  retireAgent,
  AGENT,
  GOAL,
  MESSAGE,
  WRITE_ONCE,
  at,
  goalOf,
  isReport,
  messageOf,
  ownerLogin,
  reportOf,
  setAccess,
  startAgent,
  removeFolder,
  cancelSession,
  suspendAgent,
  unsuspendAgent,
  transcript,
};
