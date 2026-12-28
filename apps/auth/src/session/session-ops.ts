// The session aspect's ops (docs/contributing/runners.md; ported from the gateway's Account session methods and
// src/runners/sessions-routes.ts). At an agent's own object: its sessions on its owner's runners,
// the record of what is; the runner's RunnerQueue (repo) holds what githost wants there, and is told
// by its typed client only. At an owner's object: each agent's compact state as told (PUT
// /session/listed), with the runner its live session is on (RunnerPlacement, which pick counts).
//
// Who may: start, stop, set a goal or role, and wake it (mayRun): the agent's person owner, an
// account in its chain, or a site administrator (its own Account says so, one call, asked only when
// nothing nearer settles it). Reads: the agent itself, its person owner or its chain (reads make no
// call). Anyone else is answered 404, as if there were no such agent.
//
// Interleaving: the awaits are an administrator's check, the owner's pick, a seal's signing, the
// RunnerQueue's enqueue and the home Tenant's delivery. After each, what
// a write rests on is read again, and the writes run in one synchronous transaction. A start is
// recorded before its enqueue and undone here when the enqueue fails (failPrepare).
//
// A goal or role set anew by someone else is a line in the agent's Inbox (the gateway's, reason
// `goal`), so a running agent hears it in its channel and an asleep one may be woken by it. It's
// queued in the change's transaction (session/line) and sent from the agent's queue after the
// request, so the request's calls stay as its row says.
import { failureLine, wordsShown } from "@githost/lib/failure-line";
import {
  ownWords,
  withBrief,
  withEarlierStart,
  wordsOfStarter,
} from "@githost/lib/start-words";
import { type DiskFolder, diskLargestOf } from "@githost/lib/disk-largest";
import type * as Audit from "@githost/lib/audit";
import * as Ending from "./ending.ts";
import {
  GITHOST_AWAY,
  GOAL_UNASKED,
  causeOfWire,
  causeRow,
  isCause,
  type Cause,
  NOT_RUNNING,
  NOT_RUNNING_SPENT,
  NOT_RUNNING_START,
  QUESTION_OPEN,
  type HeldOnPerson,
} from "@githost/lib/causes";
import { type DeletedWith, lostThere } from "@githost/lib/codespace-deleted";
import { largerSize } from "@githost/lib/codespace-machines";
import { agentImagesSaid, isAgentImage } from "@githost/lib/agent-image";
import {
  CLAUDE_CODE_SMALL_MODEL,
  DEFAULT_RUNS_ON,
  FALLBACK_MODEL,
  EFFORT_SAID,
  MODEL_SAID,
  isEffortName,
  isModelName,
  type ModelChoice,
} from "@githost/lib/agent-model";
import {
  type AgentSize,
  DEFAULT_AGENT_SIZE,
  agentSizesSaid,
  isAgentSize,
} from "@githost/lib/agent-size";
import { waitsForPlace, type MachineState } from "@githost/lib/machine-state";
import type { SqlStorage } from "@cloudflare/workers-types";
import {
  accountsByIds,
  type DirectoryRepo,
  isAgentId,
  namedByIds,
  repoByName,
  reposByIds,
} from "@githost/directory/read";
import { markAgentStopped } from "@githost/directory/accounts";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import { meetEffort, meetModels } from "@githost/lib/start-limits";
import * as Goal from "../goal/goal.ts";
import type { GoalMessage } from "../goal/goal-actor.ts";
import * as GoalSql from "../goal/goal-sql.ts";
import * as GoalToldOps from "../goal/goal-told-ops.ts";
import { gitIdentity } from "@githost/lib/git-identity";
import { HttpError } from "@githost/lib/http-error";
import { reasonOf } from "@githost/lib/reason";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  remoteControlLinkOf,
  type RemoteControlLink,
} from "@githost/lib/remote-control";
import * as Queue from "@githost/lib/queue";
import * as ChainSince from "@githost/lib/chain-since";
import type { Principal } from "@githost/lib/claims";
import * as InboxClient from "@githost/repo/inbox";
import { SETUP_LOG, type SessionSetup } from "@githost/lib/session-setup";
import * as IssuesClient from "@githost/repo/issues-client";
import * as Inbound from "@githost/lib/inbound";
import * as StartsClient from "@githost/repo/starts-client";
import * as TenantClient from "@githost/repo/tenant";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as RunnerQueue from "@githost/repo/runner-queue";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as TunnelToken from "./tunnel-token.ts";
import * as AccountSql from "../account/account-sql.ts";
import { agentPage } from "../account/names.ts";
import type * as Agents from "../agents/agents.ts";
import * as AgentsClient from "../agents/agents-client.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "../audit/audit-acts.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as Budget from "../budget/budget.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as BudgetSpendOps from "../budget/budget-spend-ops.ts";
import * as BudgetToldOps from "../budget/budget-told-ops.ts";
import * as Ledger from "../budget/ledger.ts";
import * as LedgerSql from "../budget/ledger-sql.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import type * as Credential from "../credential/credential.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as OpenedWithOps from "../credential/opened-with-ops.ts";
import * as EndingOps from "../credential/ending-ops.ts";
import * as CodespaceClient from "../codespace/codespace-client.ts";
import type * as Codespace from "../codespace/codespace.ts";
import * as LeftOps from "../left/left-ops.ts";
import * as LetIn from "../runner/let-in.ts";
import * as PickRefused from "../runner/pick-refused.ts";
import * as RunnerClient from "../runner/runner-client.ts";
import * as RepoStandsSql from "../repo-stands/repo-stands-sql.ts";
import * as Runner from "../runner/runner.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import { signService, type Acting } from "../sign.ts";
import * as Stop from "../stop/stop.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as StopSql from "../stop/stop-sql.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import type { Ingest } from "@githost/repo/tenant";
import * as LateOps from "../question/late-ops.ts";
import * as QuestionOps from "../question/question-ops.ts";
import * as QuestionSql from "../question/question-sql.ts";
import * as TimerOps from "../timer/timer-ops.ts";
import * as TranscriptOps from "../transcript/transcript-ops.ts";
import * as TranscriptTasks from "../transcript/transcript-tasks.ts";
import * as UsageOps from "../usage/usage-ops.ts";
import * as Machine from "../machine/machine.ts";
import * as MachineLimitOps from "../plan/machine-limit-ops.ts";
import * as MachineSql from "../machine/machine-sql.ts";
import { failedWhy } from "@githost/lib/failed-turn";
import * as OwedOps from "./owed-ops.ts";
import * as TellingOps from "./telling-ops.ts";
import * as OnMachineOps from "./on-machine-ops.ts";
import * as GoalRepoOps from "./goal-repo-ops.ts";
import { type Reading, readingOf, sessionAs } from "./reading.ts";
import * as Session from "./session.ts";
import * as SessionClient from "./session-client.ts";
import type * as WaitingStart from "../waiting-start/waiting-start.ts";
import * as WaitingStartClient from "../waiting-start/waiting-start-client.ts";
import * as WaitingStartQueue from "../waiting-start/waiting-start-queue.ts";
import * as WaitingStartSql from "../waiting-start/waiting-start-sql.ts";
import * as SessionSql from "./session-sql.ts";
import * as ShellRelay from "./shell-relay.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** A suspended agent's start: lifting the suspension is its own act. */
const suspended = (mark: Stop.Mark): HttpError =>
  new HttpError({
    status: 409,
    type: "suspended",
    message:
      "Suspended by " +
      mark.by.login +
      " at " +
      new Date(mark.at).toISOString() +
      ": lift it first, then start it",
  });

const noSession = (): HttpError =>
  new HttpError({
    status: 404,
    type: "no-session",
    message: "No such live session",
  });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

// ---- Bodies

const RUNNER_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A start's runner: an id, "githost", or one of the owner's computers by name (Runner.MAX_RUNNER_NAME). */
const isRunnerAsked = (v: string): boolean =>
  RUNNER_ID.test(v) ||
  (v.trim() !== "" && v.length <= Runner.MAX_RUNNER_NAME && !/\p{Cc}/u.test(v));
/** A role's name: the file `<roles>/<role>.md` in its program (the gateway's guide.ts ROLE). */
const ROLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROGRAM = /^[^/\s]+\/[^/\s]+$/;

function parseGoal(value: unknown): Session.Goal | null {
  if (value === null) return null;
  const goal = Session.readGoal(value);
  if (goal === undefined)
    throw invalid(
      'goal: an issue {"repo": "owner/name", "number"}, words {"text"}, or null',
    );
  return goal;
}

function parseMessage(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > Session.MAX_MESSAGE)
    throw invalid(
      "message: text, at most " + String(Session.MAX_MESSAGE) + " characters",
    );
  return value;
}

/** A role to read from a program, or null for none. */
type SessionRoleAsk = NonNullable<Session.StartBody["role"]>;

/** A guide as read from its program, before it's set on a session. */
type SessionGuideRead = Omit<Session.Guide, "setAt" | "setBy">;
/** A guide as read, with what its program gives its agents (for the start's job, never kept). */
type SessionGuideKit = SessionGuideRead & {
  readonly kit: RunnerQueue.JobKit | null;
  /** The model and effort its role's file names. */
  readonly runsOn: ModelChoice;
};

function parseRole(value: unknown): SessionRoleAsk | null {
  if (value === null) return null;
  if (
    !Session.isRecord(value) ||
    typeof value.role !== "string" ||
    !ROLE.test(value.role) ||
    typeof value.program !== "string" ||
    !PROGRAM.test(value.program)
  )
    throw invalid(
      'role: {"program": "owner/name", "role"}, the file roles/<role>.md there, or null',
    );
  return { program: value.program, role: value.role };
}

/** POST /session's body. */
function parseStartBody(body: unknown): Session.StartBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { runner, goal, message, role, fresh, resume, size, image } = body;
  const { remoteControl, wait } = body;
  const { model, effort } = parseModelBody(body);
  const repos = Session.parseRepos(body.repos);
  if (typeof repos === "string") throw invalid(repos);
  if (runner !== null && (typeof runner !== "string" || !isRunnerAsked(runner)))
    throw invalid(
      "runner: a runner's id or name, \"githost\" for its container, or null for the owner's pick",
    );
  if (typeof fresh !== "boolean") throw invalid("fresh: true or false");
  if (typeof resume !== "boolean") throw invalid("resume: true or false");
  if (wait !== undefined && wait !== null && typeof wait !== "boolean")
    throw invalid("wait: true, false, or left out");
  if (size !== undefined && size !== null && !isAgentSize(size))
    throw invalid("size: one of " + agentSizesSaid() + ", or left out");
  if (image !== undefined && image !== null && !isAgentImage(image))
    throw invalid("image: one of " + agentImagesSaid() + ", or left out");
  if (
    remoteControl !== undefined &&
    remoteControl !== null &&
    typeof remoteControl !== "boolean"
  )
    throw invalid("remoteControl: true, false, or left out");
  return {
    runner,
    goal: parseGoal(goal),
    message: parseMessage(message),
    ...(role === undefined ? {} : { role: parseRole(role) }),
    repos,
    fresh,
    resume,
    ...(typeof wait === "boolean" ? { wait } : {}),
    ...(size === undefined || size === null ? {} : { size }),
    ...(image === undefined || image === null ? {} : { image }),
    ...(typeof remoteControl === "boolean" ? { remoteControl } : {}),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

/** POST /session/program's body; `pressOf` reads the press's act, by the person it acts for. */
function parseProgramStart(
  body: unknown,
  pressOf: (cause: unknown) => Audit.Cause,
): Session.ProgramStart {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { id, login } = body;
  if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id))
    throw invalid("id: the start's id");
  if (typeof login !== "string" || login === "")
    throw invalid("login: whoever pressed Start");
  const goal = parseGoal(body.goal);
  const message = parseMessage(body.message);
  const role = parseRole(body.role);
  if (goal === null || message === null || role === null)
    throw invalid("goal, message and role: what the lead starts on");
  return { id, login, goal, message, role, cause: pressOf(body.cause) };
}

/** PUT /session/model's body, and a start's: each a harness's word, null, or left out. */
function parseModelBody(body: unknown): Session.ModelBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { model, effort } = body;
  if (model !== undefined && model !== null && !isModelName(model))
    throw invalid(MODEL_SAID);
  if (effort !== undefined && effort !== null && !isEffortName(effort))
    throw invalid(EFFORT_SAID);
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

/** PUT /session/goal's body. */
function parseGoalBody(body: unknown): Session.GoalBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  return { goal: parseGoal(body.goal), message: parseMessage(body.message) };
}

/** PUT /session/role's body. */
function parseRoleBody(body: unknown): Session.RoleBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  return { role: parseRole(body.role) };
}

const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** What else a wake names beside its first, as the session keeps it; null when only one thing woke it. */
const alsoOf = (body: Session.WakeCheckBody): Session.WokenAlso | null =>
  body.count === undefined || body.count < 2
    ? null
    : { count: body.count, also: body.also ?? [] };

/** Who a wake was for: the first who caused it, itself only when no one else did (its own message, a handover), or no one. */
const wokenByOf = (
  body: Session.WakeCheckBody,
  agentId: number,
): number | null =>
  body.authors.find((a) => a !== agentId) ?? body.authors[0] ?? null;

/** POST /session/covered's body. */
function parseCoveredBody(body: unknown): Session.CoveredBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  if (body.wrote !== undefined && !Inbound.isWakeWrote(body.wrote))
    throw invalid("wrote: {by, at, on} each");
  return { wrote: body.wrote };
}

/** POST /session/wake-check's body. */
function parseWakeCheckBody(body: unknown): Session.WakeCheckBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { authors } = body;
  if (!Array.isArray(authors) || !authors.every(Inbound.isAuthor))
    throw invalid("authors: a list of ids");
  if (authors.length > 100) throw invalid("authors: at most 100");
  if (body.from !== undefined && !Inbound.isWakeFrom(body.from))
    throw invalid("from: {by, what, …} as a wake names it");
  if (body.also !== undefined && !Inbound.isWakeAlso(body.also))
    throw invalid(
      `also: at most ${String(Inbound.WAKE_ALSO)} of what a wake names`,
    );
  if (body.count !== undefined && !isId(body.count))
    throw invalid("count: a number of lines");
  if (body.asked !== undefined && !Inbound.isWakeAsked(body.asked))
    throw invalid("asked: {by, at}");
  if (body.wrote !== undefined && !Inbound.isWakeWrote(body.wrote))
    throw invalid("wrote: {by, at, on} each");
  if (body.newest !== undefined && !isTime(body.newest))
    throw invalid("newest: a time");
  if (body.again !== undefined && !isTime(body.again))
    throw invalid("again: a time");
  if (!isTime(body.at)) throw invalid("at: a time");
  return {
    authors,
    from: body.from,
    also: body.also,
    count: body.count,
    asked: body.asked,
    wrote: body.wrote,
    newest: body.newest,
    again: body.again,
    at: body.at,
  };
}

/** POST /session/heard's body. */
function parseHeardBody(body: unknown): Session.HeardBody {
  if (!Session.isRecord(body) || !isTime(body.at)) throw invalid("at: a time");
  if (body.gone !== undefined && body.gone !== true)
    throw invalid("gone: true or absent");
  if (body.gaveUp !== undefined && body.gaveUp !== true)
    throw invalid("gaveUp: true or absent");
  if (body.gaveUp === true) return { at: body.at, gaveUp: true };
  if (body.gone === true) return { at: body.at, gone: true };
  if (body.window !== undefined && body.window !== true)
    throw invalid("window: true or absent");
  return body.window === true ? { at: body.at, window: true } : { at: body.at };
}

/** PUT /session/listed's body: what the runner's placement needs, and nothing else. */
function parseListedBody(body: unknown): Session.ListedBody {
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { agentId, generation, compact, runner, startedBy } = body;
  if (!isId(agentId)) throw invalid("agentId: an agent's id");
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  )
    throw invalid("generation: a count");
  if (
    runner !== null &&
    (typeof runner !== "string" || !RUNNER_ID.test(runner))
  )
    throw invalid("runner: a runner's id or null");
  if (startedBy !== null && !isId(startedBy))
    throw invalid("startedBy: an account's id or null");
  if (
    !Session.isRecord(compact) ||
    !Session.isCompactState(compact.state) ||
    !(compact.since === null || isTime(compact.since)) ||
    !(compact.session === null || typeof compact.session === "string")
  )
    throw invalid("compact: {state, since, session}");
  return {
    agentId,
    generation,
    compact: {
      state: compact.state,
      since: compact.since,
      session: compact.session,
    },
    runner,
    startedBy,
  };
}

// ---- Who may

/** The agent, read afresh: 404 for anything but an agent. */
function refreshAgent(
  context: Account.Context,
): Account.BotDef & Account.ValFields {
  const entity = AccountSql.select(context.sql);
  if (entity === undefined || entity.type !== "Bot") throw notFound();
  context.entity = entity;
  return entity;
}

/** The agent's chain, creator first: empty when it has no tree row. */
function chainOf(context: Account.Context): readonly number[] {
  return (
    AgentsSql.selectTree(context.sql, context.entity.accountId)?.chain ?? []
  );
}

/**
 * mayRun: the principal acting when it is this agent's person owner, an account in its chain, or a
 * site administrator (one call to its own Account, only when nothing nearer
 * settles it). 404 otherwise, as if there were no such agent.
 */
async function requireMayRun(
  access: Account.ContextAccess,
): Promise<Principal> {
  const { context } = access;
  if (context.entity.type !== "Bot") throw notFound();
  const principal = AccountOps.principalOf(access);
  if (principal === undefined || principal.id === context.entity.accountId)
    throw notFound();
  // A session started, steered or woken hands the agent's standing to a runner: never on a
  // fine-grained token, which is narrower.
  AccountOps.requireFullCredential(access);
  if (AccountOps.isPersonOwner(access)) return principal;
  if (await AccountOps.isChainMember(access, chainOf(context)))
    return principal;
  if (await AccountOps.letInAsAdmin(access)) return principal;
  throw notFound();
}

/**
 * Who may say what an agent is for (its bio): the agent itself, in a session too, since a bio gives
 * nothing to anyone; an owner of its organization; or whoever may set its goal (requireMayRun).
 */
async function requireMayDescribe(
  access: Account.ContextAccess,
): Promise<void> {
  AccountOps.requireFullCredential(access);
  if (AccountOps.isSelf(access) || (await AccountOps.isOrgOwner(access)))
    return;
  await requireMayRun(access);
}

/**
 * Who may read its sessions: the agent itself, its person owner, its chain (still a member, 1), an
 * owner of its organization (1), as may read its budget. 404 otherwise.
 */
async function requireReader(access: Account.ContextAccess): Promise<Reading> {
  if (!(await isReader(access))) throw notFound();
  return readingOf(access);
}

/**
 * Whether the caller may read its sessions, as requireReader judges it (2 calls at most). But for the agent itself it's
 * the rule for who may start it (StopOps.standingsOf), and the front says by it whether assigning the agent starts it
 * (packages/rest reach.ts `can_start`): change one, and look at the other.
 */
async function isReader(access: Account.ContextAccess): Promise<boolean> {
  const { context } = access;
  if (context.entity.type !== "Bot") return false;
  if (AccountOps.isSelf(access) || AccountOps.isPersonOwner(access))
    return true;
  // Its chain, or else an owner of its organization, who may start, stop and fund it (1 either way).
  const chain = chainOf(context);
  const principal = AccountOps.principalOf(access);
  if (principal !== undefined && chain.includes(principal.id))
    return await AccountOps.isChainMember(access, chain);
  return await AccountOps.isOrgOwner(access);
}

/** A service caller acting for `id`, by id: the queue consumers' and the agents' own messages. */
function requireActingFor(access: Account.ContextAccess, id: number): void {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for" ||
    caller.opened.claims.acting.id !== id
  )
    throw forbidden("Acting for another account");
}

// ---- The agent's record

/** A new session's id: 20 hex characters. */
function newSessionId(): string {
  return [...crypto.getRandomValues(new Uint8Array(10))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The agent as its runner's job names it: its login, its git identity (`<id>+<login>@noreply`), and
 * whether it may be held to a budget, which the runner must be able to keep: its own, or, for one
 * another agent made, one above it that it spends from (budget-spend-ops.ts). Whether that one has a
 * limit isn't known here without asking it, so any agent's agent counts as held.
 */
function jobAgentOf(
  context: Account.Context,
  agent: Account.Val,
  remoteControl: boolean = SessionSql.selectRemoteControl(
    context.sql,
    agent.accountId,
  ),
): Session.JobAgent {
  const chain = AgentsSql.selectTree(context.sql, agent.accountId)?.chain ?? [];
  // What its session was started on: its runner's container is a new one at each wake, and knows no more.
  const runs = SessionSql.selectLive(context.sql, agent.accountId);
  return {
    login: agent.login,
    ...gitIdentity(agent.login, agent.accountId, context.env.PUBLIC_ORIGIN),
    budget:
      LedgerSql.booksOf(context).limited || chain.some((id) => isAgentId(id)),
    ...(remoteControl ? { remote_control: true as const } : {}),
    ...runsOnOf(runs),
    ...otherModelsOf(context, runs),
  };
}

/**
 * The other models its harness may turn to, by the limit its session is held to, so githost's door
 * doesn't refuse them (1 row). Its small calls go to its own model when the limit leaves out the one
 * Claude Code uses for them. On githost's default, which some organizations can't use, it's given the one to
 * go on with there, unless somebody chose the model or its role names it.
 */
function otherModelsOf(
  context: Account.Context,
  runs: Session.Val | undefined,
): Pick<Session.JobAgent, "small_model" | "fallback_model"> {
  if (typeof runs?.model !== "string") return {};
  const limit = SessionSql.selectLiveLimit(
    context.sql,
    context.entity.accountId,
  );
  const models = limit?.models ?? null;
  const may = (model: string): boolean =>
    models === null || models.includes(model);
  const unchosen = runs.modelFrom === "default" || runs.modelFrom === "creator";
  return {
    ...(may(CLAUDE_CODE_SMALL_MODEL) ? {} : { small_model: runs.model }),
    ...(unchosen && runs.model === DEFAULT_RUNS_ON.model && may(FALLBACK_MODEL)
      ? { fallback_model: FALLBACK_MODEL }
      : {}),
  };
}

/**
 * Whether the agent's next start runs on the caller's own Claude login: they're the person it answers to, and they
 * turned its Remote Control on (claude-login-ops' check on every ask for the login).
 */
function nextOnTheirLogin(access: Account.ContextAccess): boolean {
  const { context } = access;
  const principal = AccountOps.principalOf(access);
  return (
    principal?.kind === "user" &&
    principal.id === loginPersonOf(context) &&
    principal.id ===
      SessionSql.selectRemoteControlBy(context.sql, context.entity.accountId)
  );
}

/** The person whose Claude login this agent's Remote Control runs on: the one it answers to. */
function loginPersonOf(context: Account.Context): number | undefined {
  return context.entity.type === "Bot"
    ? EndingOps.personOf(context, context.entity)
    : undefined;
}
/** A session's model and effort as a job names them: each absent where it has none recorded. */
const runsOnOf = (
  s: ModelChoice | undefined,
): Pick<Session.JobAgent, "model" | "effort"> => ({
  ...(typeof s?.model === "string" ? { model: s.model } : {}),
  ...(typeof s?.effort === "string" ? { effort: s.effort } : {}),
});

/**
 * Whether this caller may turn the agent's Remote Control on or off. On, its sessions run on the
 * Claude login of the person it answers to (EndingOps.personOf), so only that person turns it on, by
 * their own hand, never an agent or another owner. Off spends nothing, so any person who
 * may start the agent turns it off.
 */
function requireMaySetRemoteControl(
  access: Account.ContextAccess,
  by: Stop.Standing,
  on: boolean,
): void {
  const principal = AccountOps.principalOf(access);
  const person = principal?.kind === "user" && by.rank !== "agent";
  const theirs = by.id === loginPersonOf(access.context);
  if (person && (!on || theirs)) return;
  throw new HttpError({
    status: 403,
    type: "remote-control-login-person-only",
    message: on
      ? "Only the person whose Claude login it would run on turns an agent's Remote Control on"
      : "Only a person turns an agent's Remote Control off",
  });
}

/** The agent's compact state, read from its sessions (SessionSql.selectCompact). */
function compactNow(context: Account.Context): Session.Compact {
  return SessionSql.selectCompact(context.sql, context.entity.accountId);
}

/**
 * After a change to the agent's sessions or its marks: its home hears each change of its run, against
 * the run it was last told (SessionState's told columns), and each session that ended since, once
 * (SessionSql.takeUntold): an end with another session after it is told as its own run first, so
 * nothing that reads runs loses its conclusion. A blip between two tellings (running, asleep, running
 * again) is told as where it came to. Its owner hears only that the computer it runs on changed, or whom it
 * was started for there, as a renewal by somebody else changes it (githost#1037): then
 * the listed mark is set, and the one session/listed message queued if it wasn't. SessionState is
 * written only when it's told or a mark changes. Call it in the transaction of the change, or from
 * session/told for a runner's move (sessionMoved). Whether its home is told, which queues the stream's
 * delivery. `always`: its home is told its run as it stands, changed or not.
 */
function recompact(
  context: Account.Context,
  /** A session of the agent as the change left it: the open one when it's live (SessionSql.isLive). */
  known?: Session.Val,
  always?: boolean,
): boolean {
  const { sql } = context;
  const accountId = context.entity.accountId;
  let open =
    known !== undefined && SessionSql.isLive(known)
      ? known
      : SessionSql.selectOpen(sql, accountId);
  // A question asked where the agent no longer is, is over with it.
  if (QuestionOps.settle(context, open, Date.now()))
    open = SessionSql.selectOpen(sql, accountId);
  const next = SessionSql.compactOf(sql, accountId, open);
  const computer =
    open === undefined || next.state === "none" || next.state === "stopping"
      ? null
      : runnerOf(open);
  const ends = tellEnds(context, next);
  const row = SessionSql.ensureState(sql, accountId);
  // Nothing told yet: its home has heard of no run, as for an agent just made.
  const before = Session.toldOf(row) ?? NOTHING_TOLD;
  // Held by a spent budget only while it's asleep: anything else it does is past that.
  const heldAt = next.state === "asleep" ? row.heldAt : null;
  // Stopped by someone: read once, for what its home is told and why a message would wait.
  const marked =
    context.entity.type === "Bot" &&
    context.entity.retiredAt === null &&
    StopSql.selectMark(sql, accountId) !== undefined;
  const against = againstOf(context, heldAt, open, marked);
  const { stopped, trying } = against;
  const offline = offlineTold(stopped, open, marked);
  const said =
    offline !== null || trying !== null
      ? JSON.stringify(trying === null ? { offline } : { offline, trying })
      : stopped === null
        ? null
        : JSON.stringify(stopped);
  const ask = SessionSql.machineAskIn(row);
  tellWaitsIfChanged(
    context,
    row,
    waitsOf(context, against, marked, standing(ask, open), open),
    marked,
  );
  // No session for a Remote Control link to be of, or none wanted: the line that said it was down is
  // over. Not at a sleep, or one that can't come up would be news again after each wake.
  if (
    row.linkTold !== null &&
    (open === undefined || !SessionSql.selectRemoteControl(sql, accountId))
  )
    lookAtLink(context, null, Date.now());
  if (row.owed !== null) OwedOps.look(context, row.owed, open);
  const moved =
    before.state !== next.state ||
    before.since !== next.since ||
    before.session !== next.session;
  // Why its run isn't working changes without a move when a sleeping session's wake is refused.
  const told =
    always === true ||
    row.toldState === null ||
    ends ||
    moved ||
    said !== row.stopped ||
    before.cause !== next.cause ||
    before.last !== next.last;
  // Between turns is said of the session as it was: a move of its state is past it.
  const resting = moved ? null : row.restingSince;
  const owned = context.entity.type === "Bot";
  const elsewhere = moved && before.computer !== computer;
  // Whom it's for changes with its session, or when it's taken over, which forgets whom was told (handOver). It's
  // worked out only then, since that reads its chain and a runner's every move comes through here.
  const starter =
    owned &&
    computer !== null &&
    open !== undefined &&
    (elsewhere || before.session !== next.session || row.toldStarter === null)
      ? startsFor(context, open)
      : null;
  const listed =
    owned && (elsewhere || (starter !== null && row.toldStarter !== starter));
  if (said !== row.stopped || heldAt !== row.heldAt || listed || told)
    SessionSql.writeState(sql, accountId, {
      stopped: said,
      heldAt,
      listed,
      starter,
      told: told ? { ...next, computer } : undefined,
    });
  if (moved && row.restingSince !== null)
    SessionSql.setResting(sql, accountId, null);
  if (listed && row.listedDirty === 0) queueListed(context);
  if (!told) return false;
  // Whoever stopped it with the agents around it hears that its session ended.
  if (moved && before.state === "stopping") StopOps.tellRoots(context);
  if (moved && next.state === "none") BudgetToldOps.ended(context);
  recordRun(context, next, stopped, offline, trying, resting, open, ask);
  return true;
}

/**
 * The computer the agent sleeps on for being offline and nothing else, as its home is told it: it goes on when that's
 * back, or starts somewhere else, so it's told as waiting and not as stopped (githost#944). Null otherwise.
 */
function offlineTold(
  stopped: Ingest.AgentStopped | null,
  open: Session.Val | undefined,
  marked: boolean,
): Ingest.AgentOffline | null {
  if (marked || (stopped !== null && stopped.cause !== "machine-lost"))
    return null;
  const lost = lostAsleep(open);
  const computer = LOST_WHY.exec(lost?.wakeRefused ?? "")?.[1];
  return lost === undefined || computer === undefined
    ? null
    : {
        account: lost.runnerOwnerId,
        computer,
        since: lost.offlineAt ?? lost.since,
      };
}

/**
 * Why a message to the agent would wait now (githost#200): stopped by someone (a stop mark on it or
 * a tree above it), or what keeps its session from working as its home is told it (`stopped`: a
 * spent budget, its provider's limit, a lost machine...), or that its session is over and githost isn't about to try
 * again, which only whoever may start it changes, with whether its budget is spent too (githost#1144: its home counts
 * neither as a stop where somebody ended the session), or else its start held on a person, on their
 * machine (`held`), or a question open in it (`live`; one it slept on is over, githost#760). `why` is null while what's sent to it is taken
 * up, and for a retired agent, whose messages go to who stands in for it.
 */
function waitsOf(
  context: Account.Context,
  { stopped, retries, spent, newest }: ReturnType<typeof againstOf>,
  marked: boolean,
  held: Session.MachineAsk | null,
  live: Session.Val | undefined,
): Waits {
  const { entity } = context;
  if (entity.type !== "Bot" || entity.retiredAt !== null) return { why: null };
  if (marked) return { why: "stopped" };
  const cause = stopped?.cause;
  if (
    live === undefined &&
    newest !== undefined &&
    !retries &&
    held === null &&
    (cause === undefined || cause === "budget")
  ) {
    if (spent || cause === "budget") return { why: NOT_RUNNING_SPENT };
    const starts = personStarts(context, newest);
    return { why: starts ? NOT_RUNNING : NOT_RUNNING_START };
  }
  // Its last turn failed and it's still up: what's sent to it begins another (githost#915).
  const up = live !== undefined && live.failedTurn !== null;
  if (
    cause !== undefined &&
    !(up && cause === live.failedTurn.cause) &&
    !(isCause(cause) && causeRow(cause).messageWakes === true)
  )
    return { why: cause };
  if (held === null) {
    if (live?.state !== "running" || live.asking === null) return { why: null };
    const person = loginPersonOf(context);
    return person === undefined
      ? { why: null }
      : {
          why: QUESTION_OPEN,
          on: { machine: live.asking.for, personId: person },
        };
  }
  return {
    why:
      held.reason !== "full"
        ? HELD_WHY[held.reason]
        : held.on === "computer"
          ? "computer-full"
          : "codespace-full",
    on: { machine: held.runner.displayName, personId: held.account },
  };
}

/** How many of an agent's newest sessions are looked through for one that ran (personStarts). */
const STARTS_LOOKED_AT = 5;

/**
 * Whether what its person writes now would start the agent, whose `newest` session is over: goesOnAfter's answer, or
 * startByMessage's where it never began, in a fixed number of reads. Where that many starts in a row never ran and
 * there are more behind them, no: starting it again always works, and a message said to start it might not.
 */
function personStarts(context: Account.Context, newest: Session.Val): boolean {
  const { sql, entity } = context;
  const began = (session: Session.Val): boolean =>
    session.nativeId !== null || Machine.onMachine(session.runner);
  let last: Session.Val | undefined = newest;
  if (!began(newest)) {
    const few = SessionSql.selectNewestFew(
      sql,
      entity.accountId,
      STARTS_LOOKED_AT,
    );
    last = few.find(began);
    if (last === undefined) return few.length < STARTS_LOOKED_AT;
  }
  if (Machine.onMachine(last.runner)) return false;
  return (
    (last.endedBy !== null && goesOnFrom(sql, last)) ||
    beganUnderAnother(context, last)
  );
}

/** Why a message to an agent would wait, and what only the person it waits for is told: which machine of theirs, or what kind of question. */
interface Waits {
  readonly why: string | null;
  readonly on?: { readonly machine: string; readonly personId: number };
}

/** A hold on a person as what's said to whoever writes to the agent names it (waitWords). */
const HELD_WHY: Readonly<
  Record<Exclude<Session.MachineAskReason, "full">, HeldOnPerson>
> = {
  stopped: "codespace-stopped",
  "sign-in": "codespace-sign-in",
  limit: "codespace-limit",
  setup: "codespace-setup",
  locked: "codespace-shut",
  "access-ended": "codespace-shut",
  runner: "codespace-runner",
  offline: "computer-offline",
  "claude-missing": "computer-claude-missing",
  "not-trusted": "computer-not-trusted",
  "signing-in": "computer-signing-in",
};

/**
 * In recompact's transaction: when why a message would wait changed from what the agent's Inbox was
 * last told, it's kept and the Inbox told (session/waits). A run that moves with no cause either
 * way (running, asleep, running) costs nothing past the row recompact read.
 */
function tellWaitsIfChanged(
  context: Account.Context,
  row: Session.StateRow,
  { why: waits, on }: Waits,
  marked: boolean,
): void {
  if (context.entity.type !== "Bot") return;
  if (waits === row.toldWaits) return;
  const now = Date.now();
  SessionSql.setToldWaits(context.sql, context.entity.accountId, waits);
  // Someone stopped it: nobody is asked for money for it any more.
  if (marked) BudgetOps.settleAsk(context);
  QueueSql.enqueue(
    context.sql,
    {
      type: "session/waits",
      waits,
      ...(on === undefined ? {} : { on }),
      at: now,
    },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
  // Stopped or started again, which is as seldom as a revoke: a comment that mentions it says so too,
  // from the directory it resolves the name in. What changes as it works (its budget, its computer) doesn't
  // go there: that would be a write to the one shared database for every agent's sleep.
  const stoppedNow = waits === "stopped";
  if (stoppedNow !== (row.toldWaits === "stopped"))
    QueueSql.enqueue(
      context.sql,
      { type: "session/stop-mark", stopped: stoppedNow, at: now },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
    );
}

/** The run its home knows of before it's told one: none, on no computer. */
const NOTHING_TOLD: Session.Told = {
  state: "none",
  since: null,
  session: null,
  cause: null,
  last: null,
  computer: null,
};

/**
 * Each session that ended since its home was last told, other than the one its run now names, told
 * as a run of its own, oldest first: what it came to and why. Whether any was. In recompact's
 * transaction, before the run as it stands.
 */
function tellEnds(context: Account.Context, next: Session.Run): boolean {
  const { entity } = context;
  const ends = SessionSql.takeUntold(context.sql, entity.accountId).filter(
    (e) => e.id !== next.last,
  );
  if (entity.type !== "Bot" || ends.length === 0) return false;
  const now = Date.now();
  for (const end of ends)
    StreamOps.record(
      context,
      {
        type: "account/run",
        accountId: entity.accountId,
        state: "none",
        since: end.endedAt,
        session: null,
        resting: null,
        cause: isCause(end.stopCause) ? end.stopCause : null,
        last: end.id,
        asks: null,
        asksAt: null,
        asksOn: null,
        asksRepo: null,
        asksThing: null,
        asksMachine: null,
        asksMachineName: null,
        answered: null,
        answeredAt: null,
        // Its newer run, told after this, says whether the agent waits.
        waits: true,
        goal: null,
        stopped: null,
        offline: null,
      },
      now,
    );
  return true;
}

/**
 * The runner a live session is on, for its owner (RunnerPlacement): a computer or codespace, whose load is counted by
 * it, or its container on githost, beside which the agents it starts begin (githost#870). Null when none is live, or
 * it's in a person's own Claude Code.
 */
function runnerOf(session: Session.Val | undefined): string | null {
  return session === undefined || Machine.onMachine(session.runner)
    ? null
    : session.runner;
}

/**
 * What stopped the agent that nobody chose, and what it's about, or null while it works, rests with
 * nothing against it, or was stopped by someone. Its home counts the agents stopped by one thing
 * together, so `about` is the one thing that would put it right (the wiki's What-the-main-pages-read). A budget
 * above it is known spent here by what it refused: its last turn, or a wake (`heldAt`). Its own being
 * spent is enough by itself, with a session still open or none yet: no call of its goes until it's funded.
 * While githost is going to try again by itself, it hasn't stopped (gaveUpOn): `trying` says what for, and when.
 * `retries`: it's going to, with or without a time known. `spent`: its own budget is, whatever stopped it, somebody's
 * End session included. `newest`: the session judged, open or its last.
 */
function againstOf(
  context: Account.Context,
  heldAt: number | null,
  /** Its newest session not ended (SessionSql.selectOpen). */
  open: Session.Val | undefined,
  /** A stop mark is on it or a tree above it (StopSql.selectMark), read by the caller. */
  marked: boolean,
): {
  readonly stopped: Ingest.AgentStopped | null;
  readonly trying: NonNullable<Ingest.AccountRunEvent["trying"]> | null;
  readonly retries: boolean;
  readonly spent: boolean;
  readonly newest: Session.Val | undefined;
} {
  const nothing = {
    stopped: null,
    trying: null,
    retries: false,
    spent: false,
    newest: undefined,
  };
  const { sql, entity } = context;
  const { accountId } = entity;
  if (entity.type !== "Bot" || entity.retiredAt !== null) return nothing;
  if (marked) return nothing;
  const session = open ?? SessionSql.selectNewest(sql, accountId);
  const budgetId = LedgerSql.selectFrom(sql, accountId);
  const spentAt =
    budgetId === accountId
      ? Ledger.spentAt(LedgerSql.booksOf(context))
      : heldAt;
  const spent = budgetId === accountId && spentAt !== null;
  const ending =
    session === undefined
      ? null
      : Ending.endingOf({
          state: session.state,
          endedWhy: session.endedWhy,
          wakeRefused: session.wakeRefused,
          waitsUntil: session.waitsUntil,
          wakeAgainAt: session.wakeAgainAt,
          exhausted: spentAt !== null,
          by: null,
          cause: session.stopCause,
          failedTurn: session.failedTurn,
        });
  if (ending === null && spent)
    return {
      stopped: {
        cause: "budget",
        about: budgetAbout(context, budgetId),
        since: spentAt,
        until: null,
      },
      trying: null,
      retries: false,
      spent,
      newest: session,
    };
  if (session === undefined || ending === null || !Ending.folds(ending.cause))
    return { ...nothing, spent, newest: session };
  const { cause, until } = ending;
  const since =
    cause === "budget" && spentAt !== null
      ? spentAt
      : (session.endedAt ?? session.failedTurn?.at ?? session.since);
  if (Ending.isTrying(ending))
    return {
      stopped: null,
      trying: until === null ? null : { cause, since, until },
      retries: true,
      spent,
      newest: session,
    };
  return {
    stopped: {
      cause,
      about: aboutOf(context, session, cause, budgetId),
      since,
      until,
    },
    trying: null,
    retries: false,
    spent,
    newest: session,
  };
}

/** Who a spent budget waits on: the account whose it is, or for its own, whoever last gave it money, or made it. */
function budgetAbout(
  context: Account.Context,
  budgetId: number | undefined,
): Ingest.AgentStopped["about"] {
  const { accountId } = context.entity;
  const account = (id: number): Ingest.AgentStopped["about"] => ({
    kind: "account",
    id: String(id),
  });
  if (budgetId !== undefined && budgetId !== accountId)
    return account(budgetId);
  const given = LedgerSql.booksOf(context).lastGiven;
  return account(
    given?.otherId ??
      given?.byId ??
      AgentsSql.selectTree(context.sql, accountId)?.creatorId ??
      accountId,
  );
}

/** The one thing that would put a stop right. */
function aboutOf(
  context: Account.Context,
  session: Session.Val,
  cause: Ending.Cause,
  budgetId: number | undefined,
): Ingest.AgentStopped["about"] {
  const { accountId, ownerId } = context.entity;
  const account = (id: number): Ingest.AgentStopped["about"] => ({
    kind: "account",
    id: String(id),
  });
  switch (cause) {
    case "budget":
      return budgetAbout(context, budgetId);
    case "limit":
      // No session says which Claude login it's on, only whose: githost's own container runs on its
      // owner's key, Remote Control on the login of the person it answers to, a computer on its own.
      if (session.metered) return account(ownerId ?? accountId);
      if (session.remoteControl)
        return account(loginPersonOf(context) ?? ownerId ?? accountId);
      return {
        kind: "runner",
        id: session.runner,
        of: session.runnerOwnerId,
      };
    // One person's sign-in, whichever of their agents it stopped.
    case "sign-in-refused":
      return account(loginPersonOf(context) ?? ownerId ?? accountId);
    case "machine-lost":
    case "computer-removed":
    case "codespace-deleted":
    case "credential":
    case "no-githost":
    case "githost-away":
    case "disk-full":
      // A container is its agent's alone.
      return session.metered
        ? account(accountId)
        : {
            kind: "runner",
            id: session.runner,
            of: session.runnerOwnerId,
          };
    case "no-machine":
    case "machine-minutes":
    case "machine-limit":
    case "never-taken":
    // One outage stops every agent of its owner's: one line for them all.
    case "provider-away":
      return account(ownerId ?? accountId);
    default:
      return account(accountId);
  }
}

/** How far apart a machine's queue's clock and the Account's may be, for whether a hold is about this start. */
const CLOCKS_APART_MS = 5_000;

/**
 * A start or a wake held on its person stands for its ask while its live session is starting or asleep: it
 * can't run to ask.
 * One kept from an earlier start, held before this one began, isn't about it (1 R).
 */
function heldAskOf(
  context: Account.Context,
  live: Session.Val | undefined,
): Session.MachineAsk | null {
  return live?.state === "starting" || live?.state === "asleep"
    ? standing(
        SessionSql.selectMachineAsk(context.sql, context.entity.accountId),
        live,
      )
    : null;
}

/**
 * Whether a wake held on a computer asks nobody: the computer went offline under the agent, so it goes on once that's
 * back, or starts somewhere else, and nobody has to turn the computer on or start the agent again (githost#237).
 */
const goesOnItself = (
  ask: Session.MachineAsk,
  live: Session.Val | undefined,
): boolean => ask.reason === "offline" && lostAsleep(live) !== undefined;

/** `kept`, where it stands for `live`'s ask (heldAskOf). */
function standing(
  kept: Session.MachineAsk | null,
  live: Session.Val | undefined,
): Session.MachineAsk | null {
  if (live?.state !== "starting" && live?.state !== "asleep") return null;
  return kept !== null && kept.at >= live.since - CLOCKS_APART_MS ? kept : null;
}

/** How much of what was asked goes to the agent's home, cut here so that a long request never leaves its account whole. */
const MAX_ASKED = 200;

/**
 * How what its person asked for begins, while the start waits for their computer: so that Home can say what they'd be
 * calling off (githost/githost#1156). Only where the person it waits on is the one who asked: somebody else's words
 * aren't theirs to read for owning the computer.
 */
const wordsAsked = (
  held: Session.MachineAsk,
  live: Session.Val | undefined,
  goal: Goal.Val | undefined,
): { readonly asksWords?: string } => {
  // Set as it was started, by whoever started it, the goal is what they asked for, and the message its brief.
  const sentence =
    goal !== undefined &&
    live !== undefined &&
    goal.issue === null &&
    goal.setBy === held.account &&
    goal.setAt >= live.startedAt
      ? goal.sentence
      : "";
  const words = [sentence, wordsOfStarter(live?.message ?? "")?.trim() ?? ""]
    .filter((w) => w !== "")
    .join("\n\n");
  return held.lasts === true && words !== "" && live?.goalSetBy === held.account
    ? { asksWords: Ending.cutTo(words, MAX_ASKED) }
    : {};
};

/**
 * Tell the agent's home Tenant its run (account/run): its compact state and what its live session
 * is on, where either changes. The listing row's run until step 5's run transitions replace it.
 */
function recordRun(
  context: Account.Context,
  compact: Session.Run,
  stopped: Ingest.AgentStopped | null,
  offline: Ingest.AgentOffline | null,
  trying: NonNullable<Ingest.AccountRunEvent["trying"]> | null,
  resting: number | null,
  open: Session.Val | undefined,
  ask: Session.MachineAsk | null,
): void {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  // The newest not ended is the live one, unless it's stopping over another still live.
  const live =
    open?.state === "stopping"
      ? SessionSql.selectLive(context.sql, agent.accountId)
      : open;
  const now = Date.now();
  const rest =
    live === undefined ? null : GoalSql.selectRest(context.sql, live);
  const holds = standing(ask, live);
  const held = holds !== null && goesOnItself(holds, live) ? null : holds;
  // A question open in its session comes before what its last turn's end said: that turn is over.
  const asks =
    held === null
      ? (questionOf(context, live) ?? asksOf(rest, turnOf(live)))
      : null;
  const answered = held === null ? answeredOf(rest) : null;
  const window =
    live !== undefined && OnMachineOps.asleepOnMachine(live)
      ? MachineSql.selectSessionMachine(context.sql, agent.accountId, live.id)
      : undefined;
  StreamOps.record(
    context,
    {
      type: "account/run",
      accountId: agent.accountId,
      state: compact.state,
      since: compact.since,
      session: compact.session,
      resting: compact.state === "running" ? resting : null,
      ...restsOf(compact, resting, live, rest),
      cause: compact.cause,
      last: compact.last,
      ...(compact.unbegun === true ? { unbegun: true } : {}),
      ...(held !== null
        ? {
            asks: held.account,
            asksAt: held.at,
            // On their codespace or computer, why, and which.
            asksOn: held.on,
            asksRepo: null,
            asksThing: held.reason,
            asksMachine: held.runner.name,
            asksMachineName: held.runner.displayName,
            ...(held.lasts === true ? { asksLasts: true } : {}),
            ...wordsAsked(
              held,
              live,
              GoalSql.select(context.sql, agent.accountId),
            ),
          }
        : {
            asks: asks?.account ?? null,
            asksAt: asks?.at ?? null,
            // What it asked on: a message, a mention in a repository's issue or pull request, or its session.
            asksOn: asks?.on ?? null,
            asksRepo: asks?.repoId ?? null,
            asksThing: asks?.thing ?? null,
            asksMachine: null,
            asksMachineName: null,
          }),
      answered: answered?.account ?? null,
      answeredAt: answered?.at ?? null,
      waits: (rest ?? restOfLast(context, compact))?.as === "waiting",
      goal:
        live === undefined || live.goal === null
          ? null
          : Session.goalKey(live.goal),
      // On a computer that's offline it waits, and isn't stopped.
      stopped: offline === null ? stopped : null,
      offline,
      ...(trying === null ? {} : { trying }),
      // Open or closed, githost can't wake it there: its lists say where to go (githost#981).
      ...(window === undefined
        ? {}
        : {
            window: {
              account: window.askedId,
              // The lists tell it to that person alone, so by the name they gave it.
              computer: window.called ?? window.name,
            },
          }),
    },
    now,
  );
  StreamOps.scheduleRecorded(context, now);
}

/** Told by what else its rest says: what it started, and when it wakes. */
const TOLD_APART: ReadonlySet<string> = new Set(["background", "wake"]);

/**
 * What it waits on, while it's told as between turns and while it sleeps: what it said as its last turn ended still
 * stands then, but for what it had started, which went with its machine (githost#981). Nothing where its plugin
 * hasn't said.
 */
function restsOf(
  compact: Session.Run,
  resting: number | null,
  live: Session.Val | undefined,
  rest: Session.Rest | null,
): { readonly rests?: NonNullable<Ingest.AccountRunEvent["rests"]> } {
  const doing = live?.doing ?? null;
  const asleep = compact.state === "asleep";
  if (
    doing?.activity !== "idle" ||
    (asleep ? rest === null : compact.state !== "running" || resting === null)
  )
    return {};
  const { started, wakeAt } = doing;
  const waits = rest?.as === "waiting" ? rest : null;
  // A command counts for two hours, and a server runs on: its plugin then says that it rests on nothing (githost#1155).
  const counts = rest === null || waits !== null;
  // Whoever has written back since isn't waited for any more.
  const whose = new Set(
    waits?.what.flatMap((w) =>
      w.account === null || w.answeredAt !== undefined ? [] : [w.account],
    ),
  );
  const [who] = whose;
  // Nor is a kind whose every asker's question they've answered, as its page says (web's rest-words.ts).
  const over = (kind: string): boolean => {
    const on = waits?.what.filter((w) => w.on === kind) ?? [];
    return on.length > 0 && on.every((w) => w.answeredAt !== undefined);
  };
  return {
    rests: {
      ...(whose.size === 1 && who !== undefined ? { who } : {}),
      on: waits?.on.filter((k) => !TOLD_APART.has(k) && !over(k)) ?? [],
      until: wakeAt,
      // A plugin that said only that something still runs didn't count it: one at least.
      started:
        !asleep &&
        counts &&
        (started !== null || (doing.waits === "started" && wakeAt === null))
          ? {
              count: started?.count ?? 1,
              kind: started?.kind ?? null,
              since: started?.since ?? null,
            }
          : null,
    },
  };
}

/** What the session that just ended said at its last turn's end, with none live. */
function restOfLast(
  context: Account.Context,
  compact: Session.Run,
): Session.Rest | null {
  return compact.last === null
    ? null
    : GoalSql.selectRest(context.sql, {
        accountId: context.entity.accountId,
        id: compact.last,
      });
}

/**
 * The question Claude Code has open in its live session, or had as that fell asleep (githost#760), as its home
 * hears it: an ask on its `session`, of the person who may answer, and `late` where they still may on its page
 * (githost#1004). The kind stays here, since the lists are read by the agents and people above it too. Null for none.
 */
function questionOf(
  context: Account.Context,
  live: Session.Val | undefined,
): QuestionTold | null {
  if (live === undefined) return null;
  const past =
    live.state === "asleep"
      ? QuestionSql.selectLate(context.sql).filter(LateOps.isLate)
      : [];
  if (past.length === 0 && live.asking === null) return null;
  const account = loginPersonOf(context);
  const late =
    account === undefined
      ? undefined
      : LateOps.oldestFor(context, past, account);
  if (late !== undefined && account !== undefined)
    return {
      account,
      at: late.firstAskedAt ?? late.askedAt,
      on: "session",
      repoId: null,
      thing: "late",
    };
  return account === undefined || live.asking === null
    ? null
    : {
        account,
        at: live.asking.since,
        on: "session",
        repoId: null,
        thing: "question",
      };
}

/** A question open in a session, as an ask its home is told. */
interface QuestionTold {
  readonly account: number;
  readonly at: number;
  readonly on: "session";
  readonly repoId: null;
  /** `late`: its session fell asleep on it, and it can still be answered. */
  readonly thing: "question" | "late";
}

/** When a turn of its under way began, by this clock; null between turns, or where its session isn't up. */
const turnOf = (live: Session.Val | undefined): number | null =>
  live !== undefined &&
  live.state === "running" &&
  live.doing !== null &&
  live.doing.activity === "working" &&
  live.doing.activitySince >= live.since
    ? live.doing.activitySince
    : null;

/** Something it asked and hasn't heard back on, and since when. */
interface Asked extends Session.RestOn {
  readonly account: number;
  readonly at: number;
}

/**
 * Whom its rest says it can't go on without, and on what: the first thing it waits on that it marked as
 * asking (`send`'s or `comment`'s asks), with an account. Null for none, or no rest. With `turn`, when the turn
 * under way began, only what it has asked since (githost#157): an earlier question may be what this turn is
 * about, as when its person answered it where the agent runs, which githost doesn't hear.
 */
function asksOf(
  rest: Session.Rest | null,
  turn: number | null = null,
): Asked | null {
  if (rest === null || rest.as !== "waiting") return null;
  for (const w of rest.what) {
    const at = w.at ?? rest.at;
    if (
      w.asks === true &&
      w.account !== null &&
      w.answeredAt === undefined &&
      (turn === null || at >= turn)
    )
      return { ...w, account: w.account, at };
  }
  return null;
}

/**
 * Whom it asked has written back, and it hasn't gone on: the newest, where it waits for no one else. A merge is no word to
 * it (githost#981), and neither is closing its question unanswered (githost#1089).
 */
function answeredOf(
  rest: Session.Rest | null,
): { readonly account: number; readonly at: number } | null {
  if (rest === null || rest.as !== "waiting" || asksOf(rest) !== null)
    return null;
  return rest.what.reduce<{ account: number; at: number } | null>(
    (last, w) =>
      w.account !== null &&
      w.answeredAt !== undefined &&
      w.merged !== true &&
      w.closed !== true &&
      w.answeredAt > (last?.at ?? 0)
        ? { account: w.account, at: w.answeredAt }
        : last,
    null,
  );
}

/** When a wait of its was last over, by a word or a merge: its home hears of either, since what it rests on follows. */
const lastOver = (rest: Session.Rest | null): number =>
  Math.max(0, ...(rest?.what.map((w) => w.answeredAt ?? 0) ?? []));

/**
 * What waits for the agent holds words of someone it said it can't go on without, written since it asked:
 * it waits for them no more, whether or not it can go on now (githost#666). Anything they wrote where it
 * asked, or a message, counts: whether that's the answer is the agent's to say, by asking again.
 * Never for a key it asked for: only giving it, or a no, answers that, and the agent is told of either. A review it
 * waits for is answered by what the reviewer writes on that pull request, which their review is (githost#1028).
 */
function takeAnswers(
  context: Account.Context,
  wrote: readonly Inbound.WakeWrote[],
): void {
  if (wrote.length === 0) return;
  context.storage.transactionSync(() => {
    const live = SessionSql.selectLive(context.sql, context.entity.accountId);
    const rest =
      live === undefined ? null : GoalSql.selectRest(context.sql, live);
    if (live === undefined || rest === null || rest.as !== "waiting") return;
    const answer = (w: Session.RestOn): Inbound.WakeWrote | undefined =>
      (w.on === "review" || (w.asks === true && w.on !== "key")) &&
      w.answeredAt === undefined
        ? wrote.find(
            (x) =>
              x.by === w.account &&
              answersIt(x, w, w.at ?? rest.at) &&
              (x.on === null
                ? w.on !== "review"
                : x.on.repoId === w.repoId &&
                  String(x.on.number) === w.thing?.split("/")[1]),
          )
        : undefined;
    const what = rest.what.map((w) => {
      const by = answer(w);
      return by === undefined
        ? w
        : {
            ...w,
            answeredAt: by.at,
            ...(by.closed === true ? { closed: true as const } : {}),
          };
    });
    if (what.some((w, i) => w !== rest.what[i]))
      setRest(context, live, { ...rest, what });
  });
}

/**
 * Somebody merged a pull request of the agent's: it waits for a review of it no more, whoever that was asked of. The
 * wait ends now, and not when they turned on the auto-merge that did it. In the caller's transaction.
 */
function takeMerge(
  context: Account.Context,
  merge: Pick<Goal.OnPull, "by" | "repoId" | "number">,
  now: number,
): void {
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  const rest =
    live === undefined ? null : GoalSql.selectRest(context.sql, live);
  if (live === undefined || rest === null || rest.as !== "waiting") return;
  const ended = (w: Session.RestOn): boolean =>
    w.on === "review" &&
    w.answeredAt === undefined &&
    w.repoId === merge.repoId &&
    w.thing === "pull/" + String(merge.number);
  if (!rest.what.some(ended)) return;
  setRest(context, live, {
    ...rest,
    what: rest.what.map((w) =>
      ended(w) ? { ...w, account: merge.by, answeredAt: now, merged: true } : w,
    ),
  });
}

/**
 * Whether what somebody wrote, `x`, can answer `w`, asked `at`. A message says what it answers where it was written
 * under one question, or on a page that showed those by then (githost#955): another still waits, since they may never
 * have seen it. Else whatever they wrote since does.
 */
function answersIt(
  x: Inbound.WakeWrote,
  w: Session.RestOn,
  at: number,
): boolean {
  if (x.answers === undefined || w.on !== "message")
    return (x.covers ?? x.at) >= at;
  // One kept before a question had an id: any answer counts.
  return w.thing === null || w.thing === "message/" + x.answers;
}

/** Whether two things waited on are the same thing, whenever each was said. */
const sameWait = (a: Session.RestOn, b: Session.RestOn): boolean =>
  a.account === b.account &&
  a.on === b.on &&
  a.repoId === b.repoId &&
  a.thing === b.thing;

/** Whether two asks are the same ask, for whether its home hears again. */
const sameAsk = (a: Asked | null, b: Asked | null): boolean =>
  a === null || b === null ? a === b : sameWait(a, b) && a.at === b.at;

/**
 * Keep a session's rest as it's said, with nothing else that keeping it does (keepRest); its home hears
 * whom it asks where that changed. Call it in a transaction.
 */
function setRest(
  context: Account.Context,
  live: Session.Ref,
  rest: Session.Rest,
): void {
  const prior = GoalSql.selectRest(context.sql, live);
  // A question still standing keeps the time it was first asked: its page counts "Waiting for you" from it,
  // as its home's row does (githost#684), whatever else the rest now says. Not from before its goal last moved
  // (a "not yet", a new version), whose rest goes with it (goal-ops restFor): said again since, it's asked anew.
  // The goal is read only where one stands.
  const stood =
    prior === null || prior.as !== "waiting"
      ? []
      : prior.what.filter((w) => w.asks === true && w.answeredAt === undefined);
  const still =
    prior !== null && stood.length > 0 && goalStill(context, prior.at);
  const since = (w: Session.RestOn): number => {
    const was = still ? stood.find((s) => sameWait(s, w)) : undefined;
    return was === undefined ? rest.at : (was.at ?? prior?.at ?? rest.at);
  };
  const what = rest.what.map((w) =>
    w.asks === true && w.at === undefined ? { ...w, at: since(w) } : w,
  );
  const next: Session.Rest = { ...rest, what };
  const [before, asks] = [asksOf(prior), asksOf(next)];
  const keeps =
    still && before !== null && asks !== null && sameWait(before, asks);
  GoalSql.setRest(context.sql, live, keeps ? { ...next, at: prior.at } : next);
  if (
    !sameAsk(asks, before) ||
    answeredOf(prior)?.at !== answeredOf(next)?.at ||
    lastOver(prior) !== lastOver(next)
  ) {
    if (asks !== null) restsOnAsk(context, live);
    recordNow(context);
  }
}

/**
 * It asked somebody and its turn is over: its home is told of the rest with the question, and not once that has
 * lasted RESTING_TOLD_MS, or lists would say it's working while its page says whom it waits for (githost#1026).
 * Before the recordNow that tells it.
 */
function restsOnAsk(context: Account.Context, ref: Session.Ref): void {
  const compact = compactNow(context);
  const session = SessionSql.select(context.sql, ref);
  if (
    compact.state === "running" &&
    compact.session === ref.id &&
    session !== undefined &&
    session.doing !== null &&
    session.doing.activity === "idle" &&
    session.doing.activitySince >= session.since
  )
    SessionSql.setResting(
      context.sql,
      ref.accountId,
      session.doing.activitySince,
    );
}

// Whether the agent's goal hasn't moved since `at`: no goal, or one last moved at or before it.
function goalStill(context: Account.Context, at: number): boolean {
  const goal = GoalSql.select(context.sql, context.entity.accountId);
  return goal === undefined || at >= goal.stateAt;
}

/**
 * A start of its held on its person, or no longer (null), as its codespace's or computer's queue says
 * (PUT /session/machine-ask, githost/program#474): kept, and its home hears where that changed, as
 * setRest's ask does. Said again with the same ask, nothing is written.
 */
function setMachineAsk(
  access: Account.ContextAccess,
  ask: Session.MachineAsk | null,
): void {
  const { context } = access;
  const { accountId } = context.entity;
  context.storage.transactionSync(() => {
    const before = SessionSql.selectMachineAsk(context.sql, accountId);
    if (sameMachineAsk(before, ask)) return;
    SessionSql.setMachineAsk(context.sql, accountId, ask);
    recordNow(context);
  });
}

/** Whether two machine asks say the same; `at` moves nothing a reader sees while the rest stands. */
const sameMachineAsk = (
  a: Session.MachineAsk | null,
  b: Session.MachineAsk | null,
): boolean =>
  a === null || b === null
    ? a === b
    : a.account === b.account &&
      a.on === b.on &&
      a.reason === b.reason &&
      a.lasts === b.lasts &&
      a.runner.name === b.runner.name &&
      a.runner.displayName === b.runner.displayName;

/**
 * Its money moved: what stopped it may have changed, though its run didn't. Its home hears when it
 * did. Call it in the transaction of the change.
 */
function restop(context: Account.Context): void {
  recompact(context);
}

/** Tell the agent's home its run as it stands, changed or not. */
function recordNow(context: Account.Context): void {
  recompact(context, undefined, true);
}

/**
 * Its session's activity moved, as the plugin or a call said (usage-ops.ts noteTurn), `now` its since:
 * a turn's end is told its home once it has lasted RESTING_TOLD_MS (session/resting), or at once where a
 * question of its is open, and a turn's start at once if its home was told of the rest before it, or of a
 * question. One check waits for each agent's session at most, so a conversation's many short turns queue nothing more than the first's. Call it in the
 * transaction of the change.
 */
function activityMoved(
  context: Account.Context,
  ref: Session.Ref,
  activity: Session.Activity,
  now: number,
): void {
  if (activity === "idle") {
    QueueSql.ensure(
      context.sql,
      { type: "session/resting", session: ref.id },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now + Session.RESTING_TOLD_MS,
      },
    );
    // A question still open is told now, and that it rests on it: as the turn began its home was told of neither.
    if (asksOf(GoalSql.selectRest(context.sql, ref)) !== null) {
      restsOnAsk(context, ref);
      recordNow(context);
    }
    return;
  }
  const row = SessionSql.selectState(context.sql, ref.accountId);
  if (row === undefined) return;
  // A question is told as it's asked, before the rest it leads to is: its home hears that this turn is past it.
  const asked = asksOf(GoalSql.selectRest(context.sql, ref)) !== null;
  // So is the turn before it that Claude refused.
  const failed = SessionSql.setFailedTurn(context.sql, ref, null);
  if (row.restingSince === null && !asked && !failed) return;
  if (row.restingSince !== null)
    SessionSql.setResting(context.sql, ref.accountId, null);
  recordNow(context);
}

/**
 * A session between turns said again what it still has going: its home, told already that it's between turns,
 * hears that too.
 */
function restsMoved(context: Account.Context, ref: Session.Ref): void {
  const row = SessionSql.selectState(context.sql, ref.accountId);
  if (row !== undefined && row.restingSince !== null) recordNow(context);
}

/**
 * The check after a turn's end (session/resting): if the session is still between turns and has been
 * for RESTING_TOLD_MS by `now`, its home is told so, and lists say it's resting. The session's own
 * page said so already. Between turns for less, the check waits again until that's lasted; in a turn,
 * or past it in its state, it's nothing.
 */
function tellResting(
  context: Account.Context,
  message: { readonly session: string },
  now: number,
): void {
  context.storage.transactionSync(() => {
    const { accountId } = context.entity;
    const row = SessionSql.selectState(context.sql, accountId);
    const compact = compactNow(context);
    const open = SessionSql.selectOpen(context.sql, accountId);
    if (
      row === undefined ||
      row.restingSince !== null ||
      compact.state !== "running" ||
      compact.session !== message.session ||
      open === undefined ||
      open.id !== message.session ||
      open.doing === null ||
      open.doing.activity !== "idle" ||
      open.doing.activitySince < open.since
    )
      return;
    const since = open.doing.activitySince;
    const due = since + Session.RESTING_TOLD_MS;
    if (now < due) {
      QueueSql.ensure(
        context.sql,
        { type: "session/resting", session: message.session },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
      );
      return;
    }
    SessionSql.setResting(context.sql, accountId, since);
    recordNow(context);
  });
}

/**
 * What the owner's listing keeps of a live agent, told its home as it stands: its run, its spend, its
 * chosen model and effort, its goal and its machine. In a transaction.
 */
function tellListing(context: Account.Context, now: number): void {
  relist(context);
  recordNow(context);
  BudgetToldOps.retell(context);
  AgentsOps.recordChoice(context, now);
  GoalToldOps.changed(context, now);
  tellMachine(context, now, true);
}

/**
 * The owner is to hear again where the agent's live session runs: the listed mark is set and the
 * generation goes up, and the one session/listed message is queued if the mark wasn't set. Call it in a
 * transaction. Nothing for an account that isn't an agent.
 */
function relist(context: Account.Context): void {
  if (context.entity.type !== "Bot") return;
  if (SessionSql.markListed(context.sql, context.entity.accountId))
    queueListed(context);
}

function queueListed(context: Account.Context): void {
  QueueSql.enqueue(
    context.sql,
    { type: "session/listed" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * What the session is doing, as its plugin last said, unless it isn't up: then it isn't
 * working, whatever that said. A turn's end that never reached githost (it slept, stopped or was
 * held at its budget meanwhile) would otherwise read as busy for good.
 */
function activityOf(doing: Session.Doing, session: Session.Val): Session.Doing {
  if (session.state === "running" || session.state === "starting") return doing;
  // What it started goes with it once it isn't up: it isn't waiting on anything of its own.
  const ended = { ...doing, waits: null, started: null, wakeAt: null };
  if (doing.activity !== "working") return ended;
  return {
    ...ended,
    activity: "idle",
    activitySince: Math.max(doing.activitySince, session.since),
  };
}

/** How long after a turn the last of its conversation may still be on its way from where it ran. */
const TURN_ARRIVES_MS = 30_000;

/**
 * Where the session's turn is, as far as its plugin has said. `arriving`: it has ended, and githostd may not have
 * sent the last of it yet. A session that isn't up has sent it: that comes before it's put to sleep or ended.
 */
function turnStage(
  context: Account.Context,
  ref: Session.Ref,
  now: number,
): "working" | "arriving" | "over" {
  const session = SessionSql.select(context.sql, ref);
  if (
    session === undefined ||
    (session.state !== "running" && session.state !== "starting")
  )
    return "over";
  const { doing } = session;
  // Nothing heard: its turn is what its conversation says it is.
  if (doing?.activity !== "idle") return "working";
  return now - doing.activitySince < TURN_ARRIVES_MS ? "arriving" : "over";
}

/** The agent's compact state, read from its sessions. */
function compactOf(context: Account.Context): Session.Compact {
  return compactNow(context);
}

/** A renewed session as it was before its renew: what an undo puts back. */
interface SessionRenewed {
  readonly ref: Session.Ref;
  readonly state: Session.State;
  readonly since: number;
}

/**
 * `ref` goes on after all: its renewal `renewal` didn't start. The agent's Inbox was told at that start that `ref` was
 * left, and refuses it since, so it's told the other way round, and `ref` answers again for what it took in
 * (githost#1018). In the transaction that puts `ref` back, after it: nothing is said where `ref` wasn't put back.
 */
function goesOnAfterAll(
  context: Account.Context,
  ref: Session.Ref,
  renewal: string,
  now: number,
): void {
  const live = SessionSql.selectLive(context.sql, ref.accountId);
  if (live?.id !== ref.id) return;
  QueueSql.enqueue(
    context.sql,
    { type: "session/left", session: renewal, at: now, next: { to: ref.id } },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
  // Asleep, it asks for nothing itself: what came for the one that didn't start is judged now, and wakes it.
  if (live.state === "asleep")
    QueueSql.enqueue(
      context.sql,
      { type: "session/asleep", session: ref.id, at: now },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
    );
}

/**
 * Undo a start: the session ended, a renewed one as it was, and a stop it lifted back as it stood.
 * An agent stopped, revoked or retired meanwhile has its renewed session stopped instead. A start that was itself asked
 * to stop isn't undone: call it only for one still starting. Synchronous: one transaction.
 */
function undo(
  context: Account.Context,
  ref: Session.Ref,
  why: string,
  renewed: SessionRenewed | null,
  now: number,
): void {
  AuditActs.following(context, now, "start-undone", () => {
    const { endedBy, runner } = SessionSql.select(context.sql, ref) ?? {};
    SessionSql.move(context.sql, ref, "ended", now, {
      why,
      cause: Ending.causeOfEnd(why, null),
    });
    TranscriptOps.sessionEnded(context, ref.id, now);
    if (runner !== undefined) leaveAgain(context, runner, now);
    if (renewed !== null) {
      SessionSql.revert(context.sql, renewed.ref, renewed.state, renewed.since);
      const agent = refreshAgent(context);
      const stopped = StopOps.factOf(context);
      if (
        stopped !== null ||
        agent.revokedAt !== null ||
        agent.retiredAt !== null
      )
        stopEnded(
          context,
          { id: endedBy ?? undefined, login: stopped?.by },
          now,
        );
      else goesOnAfterAll(context, renewed.ref, ref.id, now);
    }
    endSeals(context, now);
    if (StopOps.restore(context, ref.id)) AgentsOps.bumpVersion(context, now);
    recompact(context);
  });
}

// ---- The runner's queue

/** The RunnerQueue access for this agent: a service seal from auth for `purpose`, for the agent. */
async function runnerQueueAccess(
  access: RunnerAccess,
  purpose: "session" | "wake" | "machine",
): Promise<RunnerQueue.DomainAccess> {
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose,
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
  return { RunnerQueueDomain: context.env.RunnerQueueDomain, token };
}

/** A RunnerQueue's refusal (409), as the caller hears it; anything else as it came. */
function refusalOf(error: unknown): unknown {
  if (!(error instanceof HttpError) || error.status !== 409) return error;
  switch (error.type) {
    case "revoked":
      return new HttpError({
        status: 422,
        type: "no-runner",
        message: "Its computer was removed: start it on another one",
      });
    case "wrong-owner":
    case "wrong-agent":
      return new HttpError({
        status: 422,
        type: "no-runner",
        message: "No such runner for this agent's owner",
      });
    case "busy":
      return new HttpError({
        status: 409,
        type: "busy",
        message: "This agent's last session on that runner is still stopping",
      });
    case "no-plugin":
      return new HttpError({
        status: 422,
        type: "no-plugin",
        message:
          "This agent has a budget, and its runner couldn't count what it spends or stop it there. " +
          "Update githost-runner on that computer, take `plugin_dir` out of its config.json if it's there, and restart it",
      });
    case "jobs-full":
    case "sessions-full":
      return new HttpError({
        status: 503,
        type: error.type,
        message: "That runner holds as many jobs or sessions as it may",
      });
    default:
      return new HttpError({
        status: 409,
        type: error.type ?? "refused",
        message: "The runner refused: " + (error.type ?? error.message),
      });
  }
}

/**
 * The goal a start begins with: the one it was given (`given`), else the one its last session had: a renew's, a resumed
 * conversation's, or a stopped or failed one's started again (a restart from the Agents page or a person's connector
 * names none). Saying it once is enough. The agent's own goal says it, so one called done or cleared isn't taken up
 * again; an agent whose goal was set before goals were the agent's has it only on those sessions. A session on a
 * person's own machine starts with none, so it's passed over unless it was given one.
 */
function goalOfStart(
  sql: SqlStorage,
  accountId: number,
  given: Session.Goal | null,
  renewed: Session.Val | undefined,
  last: Session.Val | undefined,
): Session.Goal | null {
  if (given !== null) return given;
  const own = GoalSql.select(sql, accountId);
  if (own !== undefined)
    return Goal.isHeld(own.state) ? Goal.toSession(own) : null;
  return (
    renewed?.goal ??
    last?.goal ??
    SessionSql.selectLastGoal(sql, accountId) ??
    null
  );
}

/**
 * The repository its goal has it work in: the goal's, and with none held, the last one's. A goal called done or cleared
 * ends no turn, and a question about that work is still work there. Its own row says it, which only somebody above the
 * agent sets.
 */
function worksFor(
  sql: SqlStorage,
  accountId: number,
  goal: Session.Goal | null,
): string | null {
  if (goal !== null) return Session.goalRepo(goal) ?? null;
  return GoalSql.select(sql, accountId)?.issue?.repository ?? null;
}

/**
 * The repositories a session goes on with from its last one, its goal's first: it may have been given that goal since.
 * One whose folder another has already is left out, as the runner would clone only the first (parseRepos). None stays none.
 */
function withGoals(
  kept: readonly string[],
  goal: Session.Goal | null,
): readonly string[] {
  const repo = goal === null ? undefined : Session.goalRepo(goal);
  if (repo === undefined || kept.length === 0) return kept;
  const folder = (r: string): string =>
    r.slice(r.indexOf("/") + 1).toLowerCase();
  return [repo, ...kept.filter((r) => folder(r) !== folder(repo))];
}

/**
 * The repositories a job clones, as this instance serves them: those named (none, for an empty list), else the goal's.
 * undefined: the start named none, and withOnlyRepo may choose.
 */
function reposOf(
  named: readonly string[] | undefined,
  goal: Session.Goal | null,
  origin: string,
): RunnerQueue.JobSpec["repos"] {
  const repo = goal === null ? undefined : Session.goalRepo(goal);
  const repos = named ?? (repo === undefined ? undefined : [repo]);
  return repos?.map((r) => ({
    url: origin.replace(/\/+$/, "") + "/" + r + ".git",
  }));
}

/**
 * Queue a wake for `session` on its runner, by `by` (the agent itself, for one githost wakes). `asked`:
 * it's `by`'s own act just now, not githost's in their name, so in a codespace they stopped it goes on.
 * `pressed`: the wake is all they asked for (Wake, or Start it again), so its computer gives the agent words to
 * carry on with, whatever stopped it (githost#844). One told of a change hears that from its line instead.
 */
async function enqueueWake(
  access: RunnerAccess,
  session: Session.Val,
  by: Pick<Principal, "id" | "login">,
  {
    asked,
    pressed,
    cut,
  }: {
    readonly asked: boolean;
    readonly pressed?: boolean | undefined;
    readonly cut?: string | undefined;
  },
): Promise<void> {
  const { context } = access;
  // A session on a person's own machine has no runner githost can ask: it wakes when they resume it.
  if (Machine.onMachine(session.runner)) return;
  const agent = refreshAgent(context);
  // Taken over since that conversation began: its wake check begins it afresh (renewTakenOver).
  if (session.state === "asleep" && beganUnderAnother(context, session)) {
    const at = Date.now();
    await context.env.WakeQueue.send({
      kind: "wake",
      agentId: agent.accountId,
      authors: [by.id],
      ...(asked ? { asked: { by: by.id, at } } : {}),
      reasons: ["taken-over"],
      at,
    } satisfies Inbound.WakeQueueMessage);
    return;
  }
  // Its person asks now, so a try that githost had begun by itself is theirs: they hear how it goes.
  if (
    session.state === "asleep" &&
    session.earlyTry !== null &&
    (asked || by.id === personOf(context, agent))
  )
    SessionSql.setEarlyTry(context.sql, session, null);
  // What its runner had last said of it before this wake is asked.
  const heard = SessionSql.select(context.sql, session)?.lastMoveSeq;
  const queue = await runnerQueueAccess(access, "session");
  await RunnerQueueClient.enqueue(
    queue,
    { runnerId: session.runner },
    {
      spec: {
        kind: "wake",
        agent: jobAgentOf(context, agent),
        session: session.id,
        by: by.login,
        ...(pressed === true ? { pressed: true as const } : {}),
        ...(cut === undefined ? {} : { cut }),
      },
      agentId: agent.accountId,
      ownerId: agent.ownerId,
      ...(asked ? { asked: { by: by.id, at: Date.now() } } : {}),
    },
  );
  // Queued: the session says who woke it ("Woken by …"). Unless it was refused already, which can come
  // back while the queue is still answering: nothing woke it, and the mark would read as a wake still
  // on its way (the page's Waking).
  const now = Date.now();
  context.storage.transactionSync(() => {
    const s = SessionSql.select(context.sql, session);
    if (s === undefined || (s.state === "asleep" && s.lastMoveSeq !== heard))
      return;
    SessionSql.markWoken(context.sql, session, by.id, now);
    // Taken over while its runner's queue was asked: handOver saw no wake to stop.
    if (
      s.state === "asleep" &&
      s.place !== "githost" &&
      beganUnderAnother(context, s)
    )
      stopEnded(context, { id: loginPersonOf(context), login: undefined }, now);
  });
}

/**
 * An asleep session gets a wake (its goal or role set anew); a refusal leaves the change standing.
 * One with nothing left of its budget isn't woken: funding it wakes it, and it hears the change then.
 * Never throws: the change is saved, and its line is on its way to the agent's Inbox (session/line), which wakes it
 * too. So a failed wake only makes it hear later, and isn't the caller's failure (githost#858).
 */
async function wakeIfAsleep(
  access: RunnerAccess,
  session: Session.Val,
  by: Pick<Principal, "id" | "login">,
): Promise<void> {
  if (session.state !== "asleep") return;
  try {
    const { spentAt } = await BudgetSpendOps.standing(
      access.context,
      access.rid,
    );
    if (spentAt !== null) return;
    await enqueueWake(access, session, by, {
      asked: by.id !== access.context.entity.accountId,
    });
  } catch (error) {
    console.error(
      failureLine(`session: waking it to hear a change ${session.id}`, error),
    );
  }
}

// ---- Routes at the agent

/** The caller's own seal, as a front passed it on or as it came. */
function callerSeal(access: Account.ContextAccess): string {
  const { caller } = access;
  if (caller.kind !== "claims") throw notFound();
  const { claims } = caller.opened;
  const seal =
    claims.kind === "service" && claims.acting.kind === "on"
      ? claims.acting.seal
      : caller.seal;
  if (seal === undefined) throw notFound();
  return seal;
}

/**
 * A role's program, and a seal for its Repo acting as `acting` (1: the repository's id). 422 when
 * there's no such repository.
 */
async function guideRepo(
  context: Account.Context,
  rid: string,
  acting: Acting,
  role: SessionRoleAsk,
): Promise<{ readonly repoId: number; readonly access: StartsAccess }> {
  const [owner = "", name = ""] = role.program.split("/");
  const repo = await repoByName(context.directory, owner, name);
  if (repo === undefined) throw guideUnseen(role);
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["repo"],
    acting,
    rid,
  });
  return {
    repoId: repo.id,
    access: { RepoDomain: context.env.RepoDomain, token },
  };
}

type StartsAccess = Parameters<typeof StartsClient.readGuide>[0];

/** 422: no repository by the program's name that the starter can read. */
const guideUnseen = (role: SessionRoleAsk): HttpError =>
  new HttpError({
    status: 422,
    type: "no-role",
    message: "role: there's no repository " + role.program + " you can read",
  });

/**
 * The starter's owner, an agent's, where the Repo finds its standing to judge the guide read made for it
 * by id from its queue; null for a person, or a starter that isn't the caller (the caller is the
 * starter wherever a guide is asked for).
 */
function ownerOfStarter(
  access: Account.ContextAccess,
  starter: number,
): number | null {
  const p = AccountOps.principalOf(access);
  return p === undefined || p.id !== starter ? null : p.owner;
}

/**
 * A guide's read or check refused, as the starter hears it: 422 no-role when the role isn't there
 * for them (they can't read its program, or it names no such role), saying which: an agent never
 * starts without the instructions it was given. 503 when the repository doesn't answer.
 */
function guideRefusal(
  error: unknown,
  role: SessionRoleAsk,
  repoId: number,
): HttpError {
  if (!(error instanceof HttpError) || error.status >= 500) {
    console.error(
      failureLine(`session/role: reading the guide ${String(repoId)}`, error),
    );
    return new HttpError({
      status: 503,
      type: "unavailable",
      message: role.program + " didn't answer for the role's guide: try again",
    });
  }
  if (error.status === 422)
    return new HttpError({
      status: 422,
      type: "no-role",
      message: "role: " + error.message + " (in " + role.program + ")",
    });
  if (error.status === 403 || error.status === 404) return guideUnseen(role);
  return error;
}

/**
 * Whether the starter may have a role's guide, asked on their own seal without reading it (2: the
 * repository's id, then its Repo's GET /starts/guide/check, which reads no role's file). The guide itself is
 * read from the session's queue (session/prepare), where a program's engine may take minutes to
 * answer, acting for the starter by id: their seal lives only as long as this request.
 */
async function checkGuide(
  access: Account.ContextAccess,
  role: SessionRoleAsk,
): Promise<void> {
  const repo = await guideRepo(
    access.context,
    access.rid,
    { on: callerSeal(access) },
    role,
  );
  try {
    await StartsClient.checkGuide(repo.access, repo.repoId, role.role);
  } catch (error) {
    throw guideRefusal(error, role, repo.repoId);
  }
}

/**
 * A role's guide, read from its program's repository now, as `acting` may read it (2: the
 * repository's id, then its Repo's GET /starts/guide). Refused as guideRefusal says.
 */
async function readGuide(
  context: Account.Context,
  rid: string,
  acting: Acting,
  role: SessionRoleAsk,
  /** The starter's owner when it's an agent, as the Repo judges the read by (StartsClient.readGuide). */
  owner: number | null,
): Promise<SessionGuideKit> {
  const repo = await guideRepo(context, rid, acting, role);
  try {
    const read = await StartsClient.readGuide(
      repo.access,
      repo.repoId,
      role.role,
      owner,
    );
    return {
      ...read,
      program: role.program,
    };
  } catch (error) {
    throw guideRefusal(error, role, repo.repoId);
  }
}

/** Record a role's guide on a session. */
function writeGuide(
  context: Account.Context,
  ref: Session.Ref,
  guide: SessionGuideRead,
  by: number,
  now: number,
): void {
  SessionSql.upsertGuide(context.sql, ref, {
    role: guide.role,
    program: guide.program,
    commit: guide.commit,
    files: guide.files,
    cut: guide.cut,
    text: guide.text,
    by,
    now,
  });
}

/**
 * The last session that ran, if a start asking to resume goes on from it: stopped, or ended for a restart
 * that never ran. Wherever the start runs, it keeps that one's role, goal and whether it keeps transcripts;
 * the conversation only where the runner the owner picks is the one it ran on (startAs; a runner named by
 * its name is known only then). Starts since that never ran (refused, or given up before their container
 * came) have no conversation of their own, so they don't stand between the agent and the one it had; nor
 * does one on a person's own machine, which no runner can go on from.
 */
function resumable(
  sql: SqlStorage,
  accountId: number,
  body: Pick<Session.StartBody, "resume">,
): Session.Val | undefined {
  const last = body.resume
    ? SessionSql.selectLastRan(sql, accountId)
    : undefined;
  return last !== undefined && goesOnFrom(sql, last) ? last : undefined;
}

/** Whether a start asking to resume goes on from `last`, the last session that ran (resumable). */
function goesOnFrom(sql: SqlStorage, last: Session.Val): boolean {
  return (
    last.state === "ended" &&
    // Or not confirmed: its runner stops what's left of it before it takes a job.
    (last.stopCause === "stopped" ||
      last.stopCause === "stop-unconfirmed" ||
      last.stopCause === "repo-deleted" ||
      // Or ended for a restart that was to go on with its conversation and never ran (githost#1014). The last asked
      // for says which: a fresh session asked for since an earlier restart failed is still a fresh one.
      (last.stopCause === "renewed" &&
        SessionSql.selectLastRenewal(sql, last)?.neverWentOn === true)) &&
    last.nativeId !== null
  );
}

/**
 * Whether the conversation of `session` began before the person the agent answers to now was above it: somebody
 * took it over since, and that person can't read it (requireReader). Handed from one agent to another of the
 * same person's, it's theirs as before.
 */
function beganUnderAnother(
  context: Account.Context,
  session: Session.Val,
): boolean {
  const from = SessionSql.selectFrom(context.sql, {
    accountId: context.entity.accountId,
    id: session.id,
  });
  return from !== undefined && beforeItsPerson(context, from);
}

/** Whether `at` was before the person the agent answers to now was above it. */
function beforeItsPerson(context: Account.Context, at: number): boolean {
  const { sql, entity } = context;
  const person = chainOf(context).at(-1);
  return (
    person !== undefined &&
    at <
      ChainSince.sinceOf(AgentsSql.selectSince(sql, entity.accountId), person)
  );
}

/**
 * Whose standing githost starts the agent on after `session`: whoever started that session, or, taken over since,
 * the person who took it over, though whoever started it may still be there (githost#835).
 */
function startsFor(context: Account.Context, session: Session.Val): number {
  const person = chainOf(context).at(-1);
  return person !== undefined && beganUnderAnother(context, session)
    ? person
    : session.startedBy;
}

/** Who took the agent over, by login, and when: what a start of an agent somebody took over is told (1 call). */
async function takenOver(
  context: Account.Context,
): Promise<{ readonly by: string; readonly at: string } | undefined> {
  const { sql, entity, directory } = context;
  const person = chainOf(context).at(-1);
  if (person === undefined) return undefined;
  const at = ChainSince.sinceOf(
    AgentsSql.selectSince(sql, entity.accountId),
    person,
  );
  const { accounts } = await namedByIds(directory, [person]);
  return {
    by: accounts.get(person)?.login ?? "somebody else",
    at: new Date(at).toISOString(),
  };
}

/**
 * The last session that ran, when its computer was taken off githost under it: its conversation stayed
 * there, so a start begins a new one, with the same role unless it's given another.
 */
function leftBehind(
  sql: SqlStorage,
  accountId: number,
  body: Session.StartBody,
): Session.Val | undefined {
  const last = body.resume
    ? SessionSql.selectLastRan(sql, accountId)
    : undefined;
  return last?.state === "ended" && tookItsMachine(last.stopCause)
    ? last
    : undefined;
}

/** Whether an end says its machine is off githost for good: a computer removed, or a codespace deleted. */
const tookItsMachine = (cause: string | null | undefined): boolean =>
  cause === "computer-removed" || cause === "codespace-deleted";

/**
 * POST /session: start the agent's session (`fresh`: renew its live one, in the same folder on the
 * same runner; `resume`: resume its last stopped session's conversation, on that runner, if it
 * can). Recorded here as starting, and answered then (202), with what's still `pending`: its role's
 * guide to read and its runner's job to queue, which the agent's own queue does (session/prepare),
 * since a program's engine may take minutes to read a guide. Named no runner and resuming or
 * renewing none, the owner picks one (1 call). A goal's repository says how the transcript is kept
 * (2 calls), and whether the starter may have a role's guide is asked of its program (2).
 *
 * The same start asked again by the same caller while its session is live answers that session
 * (200), so a client that lost the answer can ask again; another start is busy (409).
 *
 * A suspended agent isn't started (409 `suspended`, naming who suspended it and when): its
 * suspension is lifted first (DELETE /stop), as its own act. A suspension that comes while this
 * waits refuses it too.
 *
 * With no session live and nowhere for the agent to run, a person's start waits with all it asked, and is tried
 * again once there's somewhere (startAsked, githost#870).
 */
async function startSession(
  access: Account.ContextAccess,
  body: Session.StartBody,
  now: number,
): Promise<Session.Started | Session.WaitingStart> {
  const { context } = access;
  const mark = StopOps.markOf(context);
  const by = await StopOps.standingOf(access);
  if (mark !== undefined) throw suspended(mark);
  if (body.remoteControl !== undefined)
    requireMaySetRemoteControl(access, by, body.remoteControl);
  // Being above it lets an agent steer and stop it; a new session takes its switch (may start agents),
  // and runs on the models and effort it may start agents on (#236).
  const limit =
    by.rank === "agent"
      ? limitOf(await AgentsOps.requireStartsAgents(access, by))
      : undefined;
  const key = await startKey(by, body);
  const live = SessionSql.selectLive(context.sql, context.entity.accountId);
  const again = startedAgain(access, key, live);
  if (again !== undefined) return again;
  const budget = await BudgetSpendOps.standing(context, access.rid);
  // Written to and then started, nothing has run yet: this start takes that one's place, with what it asks.
  // The message waits in the agent's Inbox, so the new session reads it too.
  const first = body.fresh ? undefined : begunByMessage(context, live);
  if (first !== undefined && first.state !== "starting")
    throw begunAsWritten(context.entity.login);
  // Taken over while it slept: it begins afresh where it is, with what this start says (renewTakenOver).
  const taken =
    live !== undefined &&
    live.state === "asleep" &&
    !Machine.onMachine(live.runner) &&
    goneAsleep(live) === undefined &&
    beganUnderAnother(context, live);
  // Its model isn't there, and this start names another: woken, or up as it is (githost#915), it would ask for the
  // same one again.
  const anotherModel =
    live !== undefined &&
    ((Session.stoppedAsleep(live) && live.stopCause === "no-model") ||
      live.failedTurn?.cause === "no-model") &&
    !Machine.onMachine(live.runner) &&
    typeof body.model === "string";
  // An agent's start is refused, as whoever asked is at work and can say so. So is a site administrator's, who starts
  // it only while they are one, and one that turns Remote Control on or off, which takes its person's own hand.
  const waits =
    live === undefined &&
    !body.fresh &&
    by.rank !== "agent" &&
    by.admin !== true &&
    body.remoteControl === undefined;
  const asked: WaitingStart.Asked | undefined = waits
    ? { by: { id: by.id, kind: "user", login: by.login }, at: now, body }
    : undefined;
  return await orWaits(
    startAs(
      access,
      by,
      // One a message began has never run, so there's nothing to resume.
      first === undefined && !taken && !anotherModel
        ? body
        : { ...body, fresh: true, resume: false },
      {
        budget,
        limit,
        asked: true,
        first: first?.id,
        asleep: (taken || anotherModel) && live.state === "asleep",
        waits: asked,
      },
      null,
      now,
      key,
    ),
    now,
  );
}

/** A start by hand's answer, or that it waits (githost#870). */
async function orWaits(
  start: Promise<Session.Started>,
  now: number,
): Promise<Session.Started | Session.WaitingStart> {
  try {
    return await start;
  } catch (error) {
    if (!(error instanceof StartWaits)) throw error;
    return {
      id: null,
      waitsToStart: now,
      why: error.message,
      type: error.type ?? "no-runner",
    };
  }
}

/** Its live session, if a message to an agent that had never run began it (startByMessage) and it's still on that. */
const begunByMessage = (
  { sql, entity }: Account.Context,
  live: Session.Val | undefined,
): Session.Val | undefined =>
  live !== undefined &&
  live.state !== "asleep" &&
  live.wokenFrom?.what === "message" &&
  SessionSql.selectModStart(sql, entity.accountId, "m" + live.wokenFrom.id)
    ?.session === live.id
    ? live
    : undefined;

/** Refused as busy, for whoever may not know that what was written to it began it: nothing here says to stop it. */
const begunAsWritten = (login: string): HttpError =>
  new HttpError({
    status: 409,
    type: "busy",
    message:
      login +
      " was started already, by a message to it. To give it more to do, set its goal or write to it",
  });

/**
 * What a start by hand asked, as a key: whoever asked it and the whole body, so only the very same
 * start answers the session it started.
 */
async function startKey(
  by: Stop.Standing,
  body: Session.StartBody,
): Promise<string> {
  const said = JSON.stringify([
    by.id,
    body.runner,
    body.goal,
    body.message,
    // As the model below: null is no role, left out the one it had.
    body.role === undefined ? "kept" : [body.role],
    body.repos ?? null,
    body.fresh,
    body.resume,
    body.size ?? null,
    body.image ?? null,
    body.remoteControl ?? null,
    // Left out and null differ: null chooses nothing.
    body.model === undefined ? "kept" : [body.model],
    body.effort === undefined ? "kept" : [body.effort],
  ]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(said),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The live session this very start already started, answered again; undefined when it's none. */
function startedAgain(
  access: Account.ContextAccess,
  key: string,
  live: Session.Val | undefined,
): Session.Started | undefined {
  const { context } = access;
  if (
    live === undefined ||
    SessionSql.selectStartKey(context.sql, live) !== key
  )
    return undefined;
  return {
    ...viewFor(access, readingOf(access), live),
    pending: pendingOf(context, live),
    again: true,
  };
}

/** What's still to do before a session's start or recast is done (SessionPrepare). */
function pendingOf(
  context: Account.Context,
  ref: Session.Ref,
): Session.Pending[] {
  const p = SessionSql.selectPrepare(context.sql, ref);
  if (p === undefined) return [];
  return [
    ...(p.role === undefined ? [] : ["guide" as const]),
    ...(p.job === undefined ? [] : ["runner" as const]),
  ];
}

/** How long a start's or recast's preparation is tried before its session fails (or the recast is let go). */
const PREPARE_MS = 10 * 60_000;

/** The runner's job a start queues once its guide is read: RunnerQueue's enqueue body. */
type PrepareJob = Parameters<typeof RunnerQueueClient.enqueue>[2];

/**
 * The start itself, once whoever starts it (`by`) is known to be allowed to: the same for a start by
 * hand and a mod's (startByMod), when nothing stopped it; a stop made meanwhile refuses it. `was`:
 * the budget it spends from as it stood. `cause`: a mod's, recorded on the session. `key`: a start by
 * hand's (startKey).
 */
async function startAs(
  access: Account.ContextAccess,
  by: Stop.Standing,
  body: Session.StartBody,
  was: {
    readonly budget: Budget.Standing;
    /** What the agent that starts it may start agents on; undefined where nothing limits it. */
    readonly limit: Session.ModelLimit | undefined;
    /**
     * The start is `by`'s own act just now (a start by hand, an issue they assigned), not githost
     * starting it again in their name: only then does it bring their own codespace up (program#474).
     */
    readonly asked: boolean;
    /** The session a message began, whose place it takes while that one hasn't come up (startSession). */
    readonly first?: string | undefined;
    /** It renews a session only while that sleeps: come up meanwhile, it keeps its turn. */
    readonly asleep?: boolean | undefined;
    /** What asked for it, which waits at its owner when there's nowhere for it to run (githost#870). */
    readonly start?: WaitingStart.Start | undefined;
    /** The same for a start by hand: what it asked, which waits with the agent. */
    readonly waits?: WaitingStart.Asked | undefined;
    /** That one, tried again: the owner it waited at. */
    readonly waited?: { readonly ownerId: number } | undefined;
  },
  cause: Session.Cause | null,
  now: number,
  key: string | undefined,
  /** Set when githost starts it for `by`, who isn't the caller: their owner, when they're an agent. */
  onBehalf?: { readonly owner: number | null },
): Promise<Session.Started> {
  const { context } = access;
  // Its caller's own start, not githost's for somebody, nor what a mod or an assignment set off.
  const pressed = onBehalf === undefined && cause === null;
  requireStartWithin(context, by, was.limit, body);
  // Words alone name no repository: nothing says its transcripts are off.
  const goalRepo = body.goal === null ? undefined : Session.goalRepo(body.goal);
  const asked =
    goalRepo === undefined
      ? null
      : await GoalRepoOps.keptDays(access, goalRepo);
  // The role asked (null: none), else the one the renewed or resumed session has, read again as its program has
  // it now: a resumed conversation still needs its instructions after its next compaction. Whether
  // the starter may have it is asked now; the guide is read from the queue.
  const self = context.entity.accountId;
  const held = body.fresh
    ? SessionSql.selectLive(context.sql, self)
    : (resumable(context.sql, self, body) ??
      leftBehind(context.sql, self, body) ??
      goneAsleep(SessionSql.selectLive(context.sql, self)));
  const checked = body.role === undefined ? (held?.guide ?? null) : body.role;
  // On someone's behalf there's no seal of theirs to ask on: the read from the queue, made as them,
  // is what says whether they may have it.
  if (checked !== null && onBehalf === undefined)
    await checkGuide(access, { program: checked.program, role: checked.role });
  let agent = requireRunnable(context, was.budget);
  const { sql } = context;
  const accountId = agent.accountId;
  let live = SessionSql.selectLive(sql, accountId);
  let renewed: Session.Val | undefined;
  let resumes: Session.Val | undefined;
  // Asleep on a computer that's offline and hasn't come back: it starts elsewhere, if it may.
  let movesFrom: Session.Val | undefined;
  // Asleep in a codespace, and the start names where it goes: it leaves if its person stopped that one.
  let inCodespace: Session.Val | undefined;
  if (body.fresh) {
    // Any live session, one still starting too: one whose runner never answered is renewed, not
    // left stuck (a plain start over it is busy). Its queue ends its start in the fresh job's place.
    if (live === undefined) throw noSession();
    if (Machine.onMachine(live.runner))
      throw new HttpError({
        status: 422,
        type: "on-machine",
        message:
          "This session runs on someone's own machine, so it's renewed there: start a new conversation in Claude Code",
      });
    renewed = live;
    // Restarted: it ends, and goes on with the same conversation. Not one that hasn't begun any.
    if (body.resume && live.nativeId !== null) resumes = live;
  } else if (live === undefined || !OnMachineOps.asleepOnMachine(live)) {
    // Asleep only for want of budget, and funded since (requireRunnable refused it otherwise): it's
    // woken where it stopped, with its memory, rather than refused as busy (githost#126).
    // Asleep only for want of a Claude secret or sign-in that works: the same, once its owner keeps one
    // it can use. Until then the pick refuses, saying which to choose.
    if (
      live !== undefined &&
      (Session.waitsOnBudget(live) || Session.waitsOnKey(live))
    )
      return await goOnThere(access, agent, live, by, body, was, now, pressed);
    // Stopped by anything else, such as a turn Claude refused or a Claude Code that kept crashing: the same, as its
    // page's Wake does (githost#240, #821). Its computer gone, or its codespace and the start names somewhere else,
    // what's below decides where it goes.
    if (
      live !== undefined &&
      Session.stoppedAsleep(live) &&
      goneAsleep(live) === undefined &&
      (live.place !== "codespace" || startsHere(live, body.runner))
    ) {
      if (startsHere(live, body.runner) && asksAnother(live, body))
        throw goesOnAsItWas(agent.login);
      return await goOnThere(access, agent, live, by, body, was, now, pressed);
    }
    if (
      live !== undefined &&
      (lostAsleep(live) ??
        // Stopped by its person, it waits there however long that is, unless a start says where else, or not to wait.
        (body.runner === null && body.wait !== false
          ? undefined
          : goneAsleep(live))) !== undefined &&
      (await shortOf(access, live.runner)) === "offline"
    ) {
      // Named nowhere else, it waits for its computer first, as anything else that wakes it does. Something new
      // to do can't be held with it, so that's refused, saying how to have it now.
      if (body.runner === null && body.wait !== false && now < movesAt(live)) {
        if (body.goal !== null || body.message !== null)
          throw waitsFirst(access, live);
        moveLater(context, live);
        return { ...(await wakeHeld(access, live, by, was)), waits: "offline" };
      }
      movesFrom = live;
    } else if (
      live !== undefined &&
      live.state === "asleep" &&
      live.place === "codespace" &&
      body.runner !== null
    )
      // It leaves a codespace its person stopped, as it leaves a computer that's gone: the pick refuses any other.
      inCodespace = live;
    else if (live !== undefined) throw busy();
    // A last session whose computer was removed under it goes on with its role and goal elsewhere.
    resumes =
      movesFrom ??
      inCodespace ??
      resumable(sql, accountId, body) ??
      leftBehind(sql, accountId, body);
  } else resumes = resumable(sql, accountId, body);
  // Asked of the owner whether a runner is named or not: a computer takes only those its list allows,
  // a resumed or renewed session's included. One named, by its id or its name, is asked for as named:
  // the id it is decides whether the renewal stays put and whether the stopped session resumes.
  const {
    id: runner,
    container,
    overflowed,
    waits,
    on,
    stoppedIn,
  } = await pickRunner(access, agent, by, {
    // One in place of the start a message made is picked as any start, so a place chosen since is never passed over;
    // with none, it stays where that one is.
    runner:
      body.runner ??
      (was.first === undefined ? (renewed?.runner ?? null) : null),
    renews: renewed !== undefined && was.first === undefined,
    resumes:
      (was.first === undefined ? resumes?.runner : renewed?.runner) ?? null,
    asked: was.asked,
    leaves: inCodespace !== undefined,
    // Begun afresh for whoever pressed Start: a place chosen for it isn't passed over either. A wake that begins it
    // afresh has no choice of theirs to go by, and goes on where it is.
    stays: was.asleep === true && pressed && body.runner === null,
    start:
      was.waits === undefined
        ? was.start
        : {
            kind: "asked-start",
            key: Inbound.ASKED_KEY,
            agentId: accountId,
            by: was.waits.by,
            on:
              body.goal !== null && "repo" in body.goal
                ? { repo: body.goal.repo, number: body.goal.number }
                : null,
            at: was.waits.at,
            waited: was.waited,
          },
    waits: was.waits,
    goal: goalOfStart(sql, accountId, body.goal, renewed, resumes),
  });
  if (renewed !== undefined && runner !== renewed.runner) {
    // It can wait there for hours, as for a laptop that's shut, so what's said is how to have it elsewhere.
    if (was.first !== undefined)
      throw new HttpError({
        status: 409,
        type: "busy",
        message:
          agent.login +
          " was started already, by a message to it, and hasn't come up yet. To run it somewhere else, cancel that start, then start it there",
      });
    if (was.asleep === true) throw startsWhereItIs(agent.login);
    throw new HttpError({
      status: 422,
      type: "wrong-runner",
      message: "A renewed session stays on its runner",
    });
  }
  if (inCodespace !== undefined) {
    if (stoppedIn === undefined) throw busy();
    if (runner === inCodespace.runner) {
      // The one it's in: it goes on there where this is its person's word that it may, or waits for that. Something
      // new to do can't go with it, as for any live session.
      if (body.goal !== null || body.message !== null) throw busy();
      return {
        ...(await wakeHeld(access, inCodespace, by, was)),
        on,
        ...(waits === undefined ? {} : { waits }),
      };
    }
    movesFrom = inCodespace;
  }
  if (movesFrom !== undefined) requireElsewhere(access, movesFrom, runner);
  // Its last session, whose role and goal it goes on with. Its conversation is on the machine it ran on,
  // so a start anywhere else begins a new one.
  const last = resumes;
  // Somebody else answers for it now, who may not read that conversation: this one begins afresh, as a renewed
  // one does, and is told nothing the last was (githost#835).
  const before = renewed ?? last;
  const taken =
    before !== undefined && beganUnderAnother(context, before)
      ? await takenOver(context)
      : undefined;
  const theirs = taken !== undefined;
  if (resumes?.runner !== runner || theirs) resumes = undefined;
  if (body.size !== undefined && container === null)
    throw new HttpError({
      status: 422,
      type: "no-size",
      message:
        "A size is for an agent in githost's own container; this one runs on a computer, which has the size it has",
    });
  if (body.image !== undefined && container === null)
    throw new HttpError({
      status: 422,
      type: "no-image",
      message:
        "An image is for an agent in githost's own container; this one runs on a computer, which has what it has",
    });
  // After the await: what the record holds now decides. A revoke or retire meanwhile refuses,
  // and nothing has been recorded yet, so nothing is left live.
  agent = requireRunnable(context, was.budget);
  live = SessionSql.selectLive(sql, accountId);
  // One asleep on a person's own machine: this start, a window at work, takes over from it (asleepOnMachine).
  const left =
    live !== undefined && OnMachineOps.asleepOnMachine(live) ? live : undefined;
  // One asleep on a computer that's gone, still as it was: this start leaves it (leaveLost).
  const lost =
    live !== undefined &&
    movesFrom !== undefined &&
    live.id === movesFrom.id &&
    live.state === "asleep" &&
    live.runner === movesFrom.runner
      ? live
      : undefined;
  // Come up meanwhile, it may have the message already: nobody asked to renew one that's at work.
  // Nor is one that another start put in its place.
  if (was.first !== undefined) {
    if (live?.id !== was.first) throw busy();
    if (live.state !== "starting") throw begunAsWritten(agent.login);
  }
  if (renewed === undefined ? live !== (left ?? lost) : live?.id !== renewed.id)
    throw busy();
  if (was.asleep === true && live?.state !== "asleep") throw busy();
  const ref = { accountId, id: newSessionId() };
  // The role it runs with, as the record holds it now: a role set anew on the renewed session while
  // this waited is the one read, its guide still to read there or read already.
  const current = renewed ?? last;
  const renewedNow =
    renewed === undefined ? undefined : SessionSql.select(sql, renewed);
  const recast =
    renewed === undefined
      ? undefined
      : SessionSql.selectPrepare(sql, renewed)?.role;
  const role =
    body.role === undefined
      ? (recast ?? (renewedNow ?? current)?.guide ?? null)
      : body.role;
  const agentGoal = GoalSql.select(sql, accountId);
  const goal = goalOfStart(sql, accountId, body.goal, renewed, last);
  // A goal's repository says how long the transcript is kept; without one, a renewed or resumed
  // session's setting carries over. A resumed conversation's log holds what was said before, so
  // one that kept none still keeps none.
  const carried =
    before === undefined
      ? null
      : TranscriptOps.transcriptOf(context, before.id).keepDays;
  const keepDays =
    resumes !== undefined && carried === 0
      ? 0
      : body.goal === null
        ? carried
        : asked;
  // Its computer gone or removed under it, it begins a new conversation here that knows nothing of the last: it's
  // told what that one was started with, and that it moved (githost#237). Whoever starts it now may not be who
  // said that, so it goes as words of the session it left, never as theirs.
  const movedOff =
    last !== undefined &&
    resumes === undefined &&
    (last === movesFrom ||
      tookItsMachine(
        Ending.endedOf(last.endedWhy, null, null, null, last.stopCause)?.cause,
      ))
      ? last
      : undefined;
  // Or it was stopped, and is started on another machine: a new conversation too, which is told the same
  // of the one it was stopped in (githost#742).
  const without = resumes === undefined && !theirs ? last : undefined;
  // Given something new to do, it's no longer what it's doing.
  // A start that was to go on from it and never ran leaves what it was given to do for this one.
  // One that goes on with that conversation takes only what such a start was given, and not where somebody
  // stopped that start, words and all: the conversation has heard its own.
  const toldLast =
    body.goal === null && body.message === null && last !== undefined && !theirs
      ? [SessionSql.selectNeverWentOn(sql, accountId, last), without].find(
          (s) =>
            typeof s?.message === "string" &&
            (resumes === undefined || s.endedBy === null),
        )
      : undefined;
  /** The agent's own goal, where that's what it starts on. */
  const itsGoal =
    agentGoal !== undefined &&
    goal !== null &&
    Session.goalKey(Goal.toSession(agentGoal)) === Session.goalKey(goal)
      ? agentGoal
      : undefined;
  // A Not yet that conversation may not have heard, or that this one, beginning anew, can't know of.
  const notYet =
    itsGoal === undefined ? undefined : Goal.standingNotYet(itsGoal);
  const tellsNotYet =
    notYet !== undefined &&
    (resumes === undefined || !heardSince(resumes, notYet.at));
  // Words a goal or an answer brought are only as good as that goal: what it says now is told in their place.
  const earlier =
    toldLast === undefined
      ? undefined
      : agentGoal === undefined ||
          (toldLast.goalVersion === 0 && agentGoal.setAt <= toldLast.startedAt)
        ? { words: toldLast.message, by: toldLast.goalSetBy }
        : // Going on, it's told the goal's brief below, if it hasn't heard it.
          tellsNotYet || resumes !== undefined || !Goal.isHeld(agentGoal.state)
          ? undefined
          : { words: Goal.briefOf(agentGoal.body), by: agentGoal.setBy };
  const toldBefore = earlier?.words ?? null;
  // Whose words the session is recorded with: who reads them goes by that (readsBrief), whoever starts it now.
  const saidBy = toldBefore === null ? by.id : (earlier?.by ?? by.id);
  // Set before this start, its goal says only a sentence by itself: its brief goes too, to a conversation that
  // hasn't been told it, unless it's from before somebody else took the agent over (githost#831).
  const brief =
    itsGoal === undefined ||
    beforeItsPerson(context, itsGoal.setAt) ||
    tellsNotYet ||
    toldBefore !== null ||
    (resumes !== undefined && heardSince(resumes, itsGoal.setAt))
      ? null
      : Goal.briefOf(itsGoal.body);
  const tellsBrief = brief !== null && brief !== body.message;
  // Going on, what a start that never ran was given to say is said with this one, as somebody else's where it is.
  const carriedOn =
    resumes === undefined || toldBefore === null
      ? undefined
      : saidBy === by.id
        ? toldBefore
        : withEarlierStart(toldBefore);
  // With words of whoever starts it, before them, saying where it's somebody else's. Alone, it's told as the words of
  // whoever wrote it: this start's, or its goal's, once this start is recorded.
  const briefIsTheirs = itsGoal !== undefined && itsGoal.setBy !== by.id;
  const saysMore = body.message !== null && body.message.trim() !== "";
  const message =
    tellsBrief && (saysMore || !briefIsTheirs)
      ? withBrief(body.message, brief, briefIsTheirs)
      : (carriedOn ?? body.message);
  // Taken over since, it's told where its unpushed work is and whether that will be saved, and nothing that was
  // said there.
  const leftWork =
    without ??
    (theirs && last !== undefined && last.runner !== runner ? last : undefined);
  const from =
    leftWork === undefined
      ? undefined
      : {
          session: leftWork.id,
          computer: goneComputer(leftWork),
          ...(!theirs &&
          TranscriptOps.transcriptOf(context, leftWork.id).bytes > 0
            ? { transcript: true as const }
            : {}),
          message: toldBefore ?? undefined,
          saves: savesOf(leftWork, leftWork.id === lost?.id),
          saved: savedOf(leftWork),
          unsaved:
            leftWork.kept?.some((k) => k.result === "failed") === true ||
            Inbound.leftOutOf(leftWork.kept) > 0
              ? (true as const)
              : undefined,
          deleted: leftWork.deletedWith ?? undefined,
        };
  const origin = context.env.PUBLIC_ORIGIN;
  // Given nothing new to do, it goes on with the repositories its last session was started with: in a new folder,
  // on another machine, it has none of them until they're cloned there (githost#237). Taken over since, it's told
  // nothing that session was started with (githost#835). A renew keeps the list for a move after it.
  const kept =
    body.goal === null && before !== undefined && !theirs
      ? SessionSql.selectRepos(sql, before)
      : undefined;
  const repos =
    body.repos ??
    (last === undefined || resumes !== undefined || kept === undefined
      ? undefined
      : withGoals(kept, goal));
  const job: PrepareJob = {
    spec: {
      kind:
        renewed !== undefined
          ? "fresh"
          : resumes !== undefined
            ? "resume"
            : "start",
      agent: jobAgentOf(
        context,
        agent,
        body.remoteControl ?? SessionSql.selectRemoteControl(sql, accountId),
      ),
      session: ref.id,
      by: by.login,
      ends: renewed?.id,
      resumes: resumes?.id,
      native_id: resumes?.nativeId ?? undefined,
      goal: goal ?? undefined,
      message: message ?? undefined,
      // A person's own, on a computer: it waits there until that's back, and an agent hears within minutes that its
      // couldn't start (githost#1156).
      ...(was.asked && !isAgentId(by.id) && on.kind === "computer"
        ? { lasts: true as const }
        : {}),
      ...(movedOff === undefined ? { stopped_on: from } : { moved_from: from }),
      taken_over: taken,
      // Told that what stands under its name is its own. Not one taken over, which is told whom it answers to now.
      ...(resumes === undefined &&
      !theirs &&
      SessionSql.everBegan(sql, accountId)
        ? { worked_before: true as const }
        : {}),
      // Resumed, it's in the folder it has, with the clones it kept there.
      repos: reposOf(repos, goal, origin),
      // Off: the runner uploads none (and an append would be refused).
      ...(keepDays === 0 ? { transcripts: false as const } : {}),
    },
    agentId: accountId,
    ownerId: agent.ownerId,
    // Only their own act lets an agent go on in a codespace they stopped: a hook's start, or githost
    // starting it again in their name, waits there.
    ...(was.asked ? { asked: { by: by.id, at: now } } : {}),
    ...(container === null
      ? {}
      : {
          container: {
            ...container,
            ...(body.size === undefined ? {} : { size: body.size }),
            ...(body.image === undefined ? {} : { image: body.image }),
          },
        }),
  };
  const lifted = AuditActs.byCaller(access, now, () => {
    // Stopped while it was being started: it stays stopped.
    StopOps.requireSameStops(context, []);
    // Started on a goal, that's the agent's: the one it has already isn't set again.
    if (
      body.goal !== null &&
      (agentGoal === undefined ||
        !Goal.isHeld(agentGoal.state) ||
        Session.goalKey(Goal.toSession(agentGoal)) !==
          Session.goalKey(body.goal))
    ) {
      GoalSql.set(sql, accountId, Goal.ofSession(body.goal, body.message), {
        by: by.id,
        now,
      });
      GoalToldOps.changed(context, now);
    }
    if (renewed !== undefined)
      SessionSql.move(sql, renewed, "stopping", now, { by: by.id });
    if (left !== undefined)
      OnMachineOps.endMachineSession(context, left, "renewed", now, "renewed");
    if (lost !== undefined) leaveLost(context, lost, now);
    if (body.remoteControl !== undefined)
      SessionSql.setRemoteControl(
        sql,
        accountId,
        body.remoteControl ? { by: by.id, at: now } : undefined,
      );
    leaveFolder(context, runner, now);
    // Again in the transaction, for a choice made meanwhile.
    requireStartWithin(context, by, was.limit, body);
    const chosen = choose(context, body, by.id, now);
    // Read before this start is recorded: it goes on from the same one.
    const goesOnFrom = without ?? resumes;
    const neverWentOn =
      goesOnFrom === undefined
        ? undefined
        : SessionSql.selectNeverWentOn(sql, accountId, goesOnFrom);
    SessionSql.insert(
      sql,
      {
        ...ref,
        chosen,
        runner,
        runnerOwnerId: agent.ownerId,
        startedBy: by.id,
        goal,
        // Kept on, so another move has it too.
        message: message ?? toldBefore,
        saidBy,
        renews: renewed?.id ?? null,
        resumes: resumes?.id ?? null,
        overflowed,
        cause,
        place: on.kind,
        limit: was.limit,
        startKey: key,
        // On a person's own sign-in, its calls don't pass githost's door.
        metered:
          container !== null &&
          !(
            body.remoteControl ?? SessionSql.selectRemoteControl(sql, accountId)
          ),
      },
      now,
    );
    const named = body.repos ?? kept;
    if (named !== undefined) SessionSql.setRepos(sql, ref, named);
    // Set as its caller's words after the start's own, so githost's plugin says them as the session begins.
    if (tellsNotYet && agentGoal !== undefined)
      SessionSql.setGoal(sql, ref, {
        goal,
        message: Goal.notYetWords(
          notYet.reason,
          resumes === undefined && !beforeItsPerson(context, agentGoal.setAt)
            ? Goal.briefOf(agentGoal.body)
            : null,
          agentGoal.setBy !== notYet.by,
        ),
        by: notYet.by,
        now,
      });
    if (tellsBrief && itsGoal !== undefined && briefIsTheirs && !saysMore)
      SessionSql.setGoal(sql, ref, {
        goal,
        message: brief,
        by: itsGoal.setBy,
        now,
      });
    // Its machine, as its codespace shows it (program#394): a container keeps its size until a start
    // names another; a computer is no machine of githost's.
    SessionSql.setMachineSize(
      sql,
      accountId,
      container === null
        ? null
        : (body.size ??
            SessionSql.selectMachine(sql, accountId).size ??
            DEFAULT_AGENT_SIZE),
    );
    if (container !== null) machineStarting(context, now);
    // Its size, or whose login it runs on, may have changed with no transition.
    tellMachine(context, now);
    TranscriptOps.begin(context, ref.id, keepDays);
    // What the session before it took in is asked about, or given again where this one can't know of it.
    if (goesOnFrom !== undefined) {
      const next =
        without === undefined
          ? { to: ref.id }
          : { since: unknownSince(context, without) };
      // One that was to go on from it and never ran holds what it took in, if its Inbox has heard so.
      for (const session of neverWentOn === undefined
        ? [goesOnFrom.id]
        : [goesOnFrom.id, neverWentOn.id])
        QueueSql.enqueue(
          sql,
          { type: "session/left", session, at: now, next },
          { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
        );
    }
    // Its guide read and its job queued from its own queue, so this answers now.
    SessionSql.upsertPrepare(sql, ref, {
      session: ref.id,
      byId: by.id,
      byLogin: by.login,
      byOwner:
        onBehalf === undefined ? ownerOfStarter(access, by.id) : onBehalf.owner,
      role:
        role === null ? undefined : { program: role.program, role: role.role },
      job: JSON.stringify(job),
      recast: undefined,
      limit: was.limit,
      askedAt: now,
      giveUpAt: now + PREPARE_MS,
    });
    enqueuePrepare(context, ref.id, 0, now);
    moveOldToPast(context);
    const lifted = StopOps.lift(context, ref.id);
    if (lifted) AgentsOps.bumpVersion(context, now);
    recompact(context);
    return lifted;
  });
  // Not delivered, it's queued: the agent's requests wait (grant-pending) until its home has it.
  if (lifted) await StreamOps.deliverNow(context, access.rid);
  const started = SessionSql.select(sql, ref);
  if (started === undefined) throw noSession();
  return {
    ...viewFor(access, readingOf(access), started),
    pending: pendingOf(context, ref),
    again: false,
    on,
    ...(waits === undefined ? {} : { waits }),
    // Which codespace that is, is its person's alone to hear.
    ...(lost === undefined || stoppedIn === undefined
      ? {}
      : { filesIn: { name: by.id === agent.ownerId ? stoppedIn : null } }),
  };
}

/**
 * The agent's oldest sessions past those it keeps become past ones (SessionPast), read as before with
 * their transcripts; what only a session that may go on needs is let go. In a start's transaction.
 */
function moveOldToPast(context: Account.Context): void {
  const { sql } = context;
  const { accountId } = context.entity;
  const past = SessionSql.prune(
    sql,
    accountId,
    (session) =>
      MachineSql.selectSessionMachine(sql, accountId, session)?.askedId ?? null,
  );
  MachineSql.deleteSessionMachines(sql, accountId, past);
  GoalSql.forgetRests(sql, accountId, past);
  SessionSql.forgetTurnMarks(sql, accountId, past);
}

/** Queue the session's preparation, after `attempt` failed tries, at `at`. Call it in a transaction. */
function enqueuePrepare(
  context: Account.Context,
  session: string,
  attempt: number,
  at: number,
): void {
  QueueSql.enqueue(
    context.sql,
    { type: "session/prepare", session, attempt },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: at },
  );
}

/** The wait before a preparation's next try, after `attempt` failures: 2 s, doubling, at most a minute. */
function prepareRetryMs(attempt: number): number {
  return Math.min(2_000 * 2 ** Math.min(attempt, 10), 60_000);
}

/**
 * The session/prepare message: read the role's guide still to read, as whoever asked may (2), and
 * record it; then choose the repository of a start that names none (withOnlyRepo, 3), read a start's devcontainer.json from its goal's repository (withDevcontainer, 2), with what its
 * wiki is (wikiBeside, 2), and queue its job on its runner (1); one back on githost because its computer was removed tells whoever
 * answers for it so (1, githost#237). A recast's guide is said to the agent
 * (session/line) and wakes it if asleep (its budget asked, then 1), as setRole did when it read the guide itself. Tried
 * again with backoff; a refusal that will answer the same (no such role, a runner that refuses), or
 * PREPARE_MS gone by, fails the start (its session ends `failed: …`), or lets a recast go with the
 * role as it was. Done or let go, its row goes. Never throws.
 */
async function tellPrepare(
  context: Account.Context,
  message: { readonly session: string; readonly attempt?: number | undefined },
): Promise<void> {
  const { sql } = context;
  const ref = { accountId: context.entity.accountId, id: message.session };
  const access = { context, rid: crypto.randomUUID() };
  const p = SessionSql.selectPrepare(sql, ref);
  if (p === undefined) return;
  const open = (): Session.Val | undefined => {
    const s = SessionSql.select(sql, ref);
    // A start's job goes only to a session still starting; a recast's guide to one still live.
    const ok =
      s !== undefined &&
      (s.state === "starting" ||
        (p.job === undefined &&
          (s.state === "running" || s.state === "asleep")));
    return ok ? s : undefined;
  };
  if (open() === undefined) {
    context.storage.transactionSync(() => SessionSql.deletePrepare(sql, ref));
    return;
  }
  let why: string;
  try {
    if (p.role !== undefined) {
      const guide = await readGuide(
        context,
        access.rid,
        { for: p.byId },
        p.role,
        p.byOwner,
      );
      // After the await: a recast asked meanwhile is read next; this one is let go.
      const now = Date.now();
      const after = context.storage.transactionSync(() => {
        const still = SessionSql.selectPrepare(sql, ref);
        const session = open();
        if (
          session === undefined ||
          still === undefined ||
          still.role?.role !== p.role?.role ||
          still.role?.program !== p.role?.program ||
          still.askedAt !== p.askedAt
        )
          return undefined;
        // Set when it was asked (a start's startedAt, a recast's request), as it was read then.
        writeGuide(context, ref, guide, still.byId, still.askedAt);
        // A start's alone: a recast's session goes on with what it runs on, and its next takes these.
        SessionSql.fillRunsOn(sql, ref, guide.runsOn, "role");
        if (still.recast !== undefined && p.byId !== context.entity.accountId) {
          const set = SessionSql.select(sql, ref);
          TellingOps.enqueueLine(context, {
            kind: "role",
            session: ref.id,
            role: set?.guide?.role ?? null,
            now:
              set?.guide === null || set?.guide === undefined
                ? ""
                : set.guide.role + "@" + set.guide.commit,
            was: still.recast.was,
            by: p.byId,
            at: set?.guide?.setAt ?? now,
          });
        }
        const job =
          still.job === undefined
            ? undefined
            : withKit(JSON.parse(still.job) as PrepareJob, guide.kit);
        const rest = { ...still, role: undefined, job, recast: undefined };
        if (job === undefined) SessionSql.deletePrepare(sql, ref);
        else
          SessionSql.upsertPrepare(sql, ref, {
            ...rest,
            job: JSON.stringify(job),
          });
        return { session: SessionSql.select(sql, ref), recast: still.recast };
      });
      if (after === undefined) return;
      if (after.recast !== undefined && after.session !== undefined)
        await wakeIfAsleep(access, after.session, {
          id: p.byId,
          login: p.byLogin,
        });
    }
    const next = SessionSql.selectPrepare(sql, ref);
    if (next?.job === undefined || next.role !== undefined) return;
    if (open() === undefined) {
      context.storage.transactionSync(() => SessionSql.deletePrepare(sql, ref));
      return;
    }
    await fillRunsOn(access, ref);
    requireFilledWithin(context, ref, next);
    const kept = await withOnlyRepo(
      context,
      access.rid,
      JSON.parse(next.job) as PrepareJob,
    );
    // Side by side: what's said of the wiki adds nothing to the wait for the other.
    const [read, wiki] = await Promise.all([
      withDevcontainer(
        context,
        access.rid,
        kept,
        open()?.place === "codespace",
      ),
      wikiBeside(context, access.rid, kept),
    ]);
    const job =
      wiki === undefined ? read : { ...read, spec: { ...read.spec, wiki } };
    // After both awaits: the session as it stands now.
    const ready = open();
    if (ready === undefined) {
      context.storage.transactionSync(() => SessionSql.deletePrepare(sql, ref));
      return;
    }
    const queue = await runnerQueueAccess(access, "session");
    try {
      await RunnerQueueClient.enqueue(
        queue,
        { runnerId: ready.runner },
        {
          ...job,
          spec: {
            ...job.spec,
            agent: {
              ...job.spec.agent,
              ...runsOnOf(ready),
              ...otherModelsOf(context, ready),
            },
          },
        },
      );
    } catch (error) {
      throw refusalOf(error);
    }
    context.storage.transactionSync(() => SessionSql.deletePrepare(sql, ref));
    // Ended while its job was on the way: a stop that got there first found nothing to stop. Its runner may as well have
    // begun it by now, or its queue put it to sleep, and those go on.
    const since = SessionSql.select(sql, ref)?.state;
    if (since === "stopping" || since === "ended") {
      await queueStop(access, ready, undefined);
      return;
    }
    // Back on githost, its computer removed: whoever answers for it hears, once (githost#237).
    if (ready.overflowed === "removed" && context.entity.type === "Bot")
      OwedOps.owe(
        context,
        {
          to: personOf(context, context.entity),
          as: "person",
          kind: "removed-moved",
          session: ready.id,
          title:
            context.entity.login +
            " runs on githost now, since the computer it ran on was removed. Choose a computer for it on its page to keep it on one.",
          url: agentPage(context.entity.login),
        },
        Date.now(),
      );
    return;
  } catch (error) {
    why = error instanceof Error ? error.message : String(error);
    const final =
      error instanceof HttpError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408 &&
      error.status !== 429;
    const attempt = message.attempt ?? 0;
    const now = Date.now();
    if (!final && now + prepareRetryMs(attempt) < p.giveUpAt) {
      console.error(
        failureLine(`session/prepare: will try again ${ref.id}`, error),
      );
      context.storage.transactionSync(() =>
        enqueuePrepare(
          context,
          ref.id,
          attempt + 1,
          now + prepareRetryMs(attempt),
        ),
      );
      return;
    }
    console.error(failureLine(`session/prepare: failed ${ref.id}`, error));
  }
  await failPrepare(access, ref, why, Date.now());
}

/**
 * 403 unless what a start runs on, as `body` chooses over what's chosen for it, lies within `limit`:
 * what the agent starting it may start agents on.
 */
function requireStartWithin(
  context: Account.Context,
  by: Stop.Standing,
  limit: Session.ModelLimit | undefined,
  body: Session.ModelBody,
): void {
  if (limit === undefined) return;
  const was = SessionSql.selectModelChoice(
    context.sql,
    context.entity.accountId,
  );
  AgentsOps.requireChoiceWithin(by.login, limit, {
    model: body.model === undefined ? was.model : body.model,
    effort: body.effort === undefined ? was.effort : body.effort,
  });
}

/** What both of two limits allow; undefined where neither limits. */
function narrower(
  a: Session.ModelLimit | undefined,
  b: Session.ModelLimit | undefined,
): Session.ModelLimit | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return {
    models: meetModels(a.models, b.models),
    effort: meetEffort(a.effort, b.effort),
  };
}

/** What an agent may start agents on, as a start keeps it; undefined where it's any. */
function limitOf({
  models,
  effort,
}: Agents.Limits): Session.ModelLimit | undefined {
  return models === null && effort === null ? undefined : { models, effort };
}

/**
 * 403, so its start fails saying so, unless what a start was filled in with (its role's file's, its
 * maker's, githost's default) lies within what the agent that started it may start agents on. What was
 * chosen was checked as it was asked.
 */
function requireFilledWithin(
  context: Account.Context,
  ref: Session.Ref,
  p: SessionSql.Prepare,
): void {
  if (p.limit === undefined) return;
  const s = SessionSql.select(context.sql, ref);
  if (s === undefined) return;
  AgentsOps.requireChoiceWithin(p.byLogin, p.limit, {
    model: s.model,
    effort: s.effort,
  });
}

/**
 * Give a starting session what neither a choice nor its role's file said: what the agent that made it
 * runs on (GET /session/runs-on there, 1), or githost's default for one a person made. Its maker,
 * never whoever starts, renews or wakes it, so who does that changes nothing.
 */
async function fillRunsOn(
  access: RunnerAccess,
  ref: Session.Ref,
): Promise<void> {
  const { context } = access;
  const s = SessionSql.select(context.sql, ref);
  if (s === undefined || (s.model !== null && s.effort !== null)) return;
  const maker = chainOf(context)[0];
  let runs: ModelChoice | undefined;
  if (maker !== undefined && isAgentId(maker)) {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "session",
      aud: ["auth"],
      acting: { for: ref.accountId },
      rid: access.rid,
    });
    try {
      runs = await SessionClient.getRunsOn(
        { AccountDomain: context.env.AccountDomain, token },
        { accountId: maker },
      );
    } catch (error) {
      // Its maker's account is gone: nobody above has said. Anything else is tried again.
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
    }
  }
  context.storage.transactionSync(() => {
    if (runs !== undefined)
      SessionSql.fillRunsOn(context.sql, ref, runs, "creator");
    SessionSql.fillRunsOn(context.sql, ref, DEFAULT_RUNS_ON, "default");
  });
}

/**
 * GET /session/runs-on, at an agent: what it runs on, for one it made that nobody chose for. Its newest
 * session's, else what's chosen for its next. Null where githost doesn't know, as for one connected from
 * its own machine: what that runs on is its harness's, and nobody may be told it's the same.
 */
function runsOn(access: Account.ContextAccess): ModelChoice {
  const { context } = access;
  if (context.entity.type !== "Bot") throw notFound();
  const { accountId } = context.entity;
  const ran = SessionSql.selectRunsOn(context.sql, accountId);
  if (ran !== undefined) return ran;
  return SessionSql.selectModelChoice(context.sql, accountId);
}

/**
 * GET /session/ran, at an agent: the runner its last session that ran was on, for its owner to say where
 * its next goes (Place.nextOf). One in somebody's own Claude Code doesn't count: no start goes back there.
 */
function lastRan(access: Pick<Account.ContextAccess, "context">): {
  readonly ran: Runner.LastRan | null;
} {
  const { sql, entity } = access.context;
  const last = SessionSql.selectLastRan(sql, entity.accountId);
  return {
    ran:
      last === undefined
        ? null
        : {
            runner: last.runner,
            onGithost: last.place === null ? null : last.place === "githost",
          },
  };
}

/** GET /session/model: what's chosen for its next session, for whoever may read its sessions. */
async function chosen(access: Account.ContextAccess): Promise<ModelChoice> {
  await requireReader(access);
  return SessionSql.selectModelChoice(
    access.context.sql,
    access.context.entity.accountId,
  );
}

/**
 * What's chosen for the agent once `body` is taken: written, and told to its home, when it changes. In
 * a transaction.
 */
function choose(
  context: Account.Context,
  body: Session.ModelBody,
  by: number,
  now: number,
): ModelChoice {
  const { accountId } = context.entity;
  const before = SessionSql.selectModelChoice(context.sql, accountId);
  const after = {
    model: body.model === undefined ? before.model : body.model,
    effort: body.effort === undefined ? before.effort : body.effort,
  };
  if (after.model === before.model && after.effort === before.effort)
    return before;
  SessionSql.setModelChoice(context.sql, accountId, after, by, now);
  AuditSql.entry(context.sql, {
    what: "model",
    who: { kind: "account", id: accountId },
    on: { kind: "agent", id: accountId },
    before: { ...before },
    after: { ...after },
  });
  AgentsOps.recordChoice(context, now);
  return after;
}

/**
 * PUT /session/model: choose the model and effort its next session starts on. Nothing is started or
 * woken, and a session that's live goes on with what it has. An agent's choice is held to its own
 * `models` and `effort` (1); a person's isn't.
 */
async function setModel(
  access: Account.ContextAccess,
  body: Session.ModelBody,
  now: number,
): Promise<ModelChoice> {
  if (body.model === undefined && body.effort === undefined)
    throw invalid("model or effort is required (null: choose none)");
  // Whoever may start it, an organization's owner included: it's what their next start runs on.
  const by = await StopOps.standingOf(access);
  // An agent chooses within what it may give (#236), as it would at a start.
  const limit =
    by.rank === "agent"
      ? limitOf(await AgentsOps.startsAt(access, by.id))
      : undefined;
  refreshAgent(access.context);
  return AuditActs.byCaller(access, now, () => {
    const chosen = choose(access.context, body, by.id, now);
    if (limit !== undefined)
      AgentsOps.requireChoiceWithin(by.login, limit, chosen);
    // Said after a start that waits was asked for: it's what that one runs on.
    for (const what of ["model", "effort"] as const)
      if (body[what] !== undefined)
        WaitingStartSql.dropAsked(access.context.sql, what);
    return chosen;
  });
}

/** The job kinds that begin a session, and so read what its repository has for one: its devcontainer.json, its wiki. */
const BEGINS: ReadonlySet<RunnerQueue.JobKind> = new Set([
  "start",
  "fresh",
  "resume",
]);

/** The repository the agent's machine was last started for, by id: told to its home when it changed. */
function noteMachineRepo(
  context: Account.Context,
  repoId: number | null,
): void {
  context.storage.transactionSync(() => {
    if (
      SessionSql.setMachineRepo(context.sql, context.entity.accountId, repoId)
    )
      tellMachine(context, Date.now());
  });
}

/** The machine's size, raised to what its repository's setup needs at least, as its runner's queue raises the machine's (#945). */
function noteMachineSizeAtLeast(
  context: Account.Context,
  least: AgentSize,
): void {
  const { sql, entity } = context;
  context.storage.transactionSync(() => {
    const now = SessionSql.selectMachine(sql, entity.accountId).size;
    const size = largerSize(now ?? DEFAULT_AGENT_SIZE, least);
    if (SessionSql.setMachineSize(sql, entity.accountId, size))
      tellMachine(context, Date.now());
  });
}

/** The one repository of this instance a job clones, as `owner/name` (reposOf): none for none, or for several. */
function onlyRepo(
  repos: RunnerQueue.JobSpec["repos"],
  origin: string,
): string | undefined {
  const [one, ...more] = repos ?? [];
  if (one === undefined || more.length > 0) return undefined;
  const from = origin.replace(/\/+$/, "") + "/";
  return one.url.startsWith(from) && one.url.endsWith(".git")
    ? one.url.slice(from.length, -".git".length)
    : undefined;
}

/**
 * A start's job with the repository it clones, where it named none and its goal names none, as one begun by a message:
 * the one its agent works in, where its home knows of exactly one (Views.Writes' `only`: 1), read now as the agent may
 * (its id's name, 1; its Repo's GET /starts/unasked, 1), so a name it may no longer see isn't told it. With several
 * there's no one to choose: nothing is cloned, and githostd says so in its first words. A resumed conversation has its
 * folder already, so nothing is chosen for it.
 */
async function withOnlyRepo(
  context: Account.Context,
  rid: string,
  job: PrepareJob,
): Promise<PrepareJob> {
  const { spec } = job;
  const agent = context.entity;
  if (
    spec.repos !== undefined ||
    (spec.kind !== "start" && spec.kind !== "fresh") ||
    agent.type !== "Bot"
  )
    return job;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["repo"],
    acting: { for: agent.accountId },
    rid,
  });
  let repo: DirectoryRepo | undefined;
  try {
    const { only } = await TenantClient.agentWrites(
      { TenantDomain: context.env.TenantDomain, token },
      { tenantId: agent.ownerId },
      [],
    );
    if (only === null) return job;
    repo = (await reposByIds(context.directory, [only])).get(only);
    if (repo === undefined) return job;
    await StartsClient.readUnasked(
      { RepoDomain: context.env.RepoDomain, token },
      repo.id,
      null,
      { ownerId: agent.ownerId, chain: chainOf(context) },
    );
  } catch (error) {
    // Refused, it starts with nothing cloned; not answered, or asked to wait, the start is tried again.
    if (isFinalRefusal(error)) return job;
    throw error;
  }
  const repos = reposOf(
    [repo.owner + "/" + repo.name],
    null,
    context.env.PUBLIC_ORIGIN,
  );
  return { ...job, spec: { ...spec, repos } };
}

/**
 * A start's job with its goal repository's devcontainer.json (lib's devcontainer.ts), read now as the
 * agent may read it, with its chain (2: the repository's id, then its Repo's GET /starts/unasked). A goal that names
 * no repository reads the one repository the start clones, as a codespace is always of one; with several
 * there's no one to choose, and it starts on the default image. githostd
 * applies it in the container, and its hostRequirements raise the container's size, never lower it.
 * Only for githost's own container, whose machine it configures, and only as a session begins: a wake
 * keeps what its start read, as a codespace keeps its config until it's rebuilt. A repository the agent
 * can't read (gone, or not its own) starts without one, as its clone will fail and say so. For another owner's repository, or a fork, the Repo answers one that applies nothing.
 * In its person's codespace it brings only whose the files are, for its session to begin in the clone (githost#1034).
 */
async function withDevcontainer(
  context: Account.Context,
  rid: string,
  job: PrepareJob,
  inCodespace: boolean,
): Promise<PrepareJob> {
  const { spec, container } = job;
  const agent = context.entity;
  const goal = spec.goal;
  if (
    (container === undefined && !inCodespace) ||
    !BEGINS.has(spec.kind) ||
    agent.type !== "Bot"
  )
    return job;
  // Its machine is its person's codespace, whose repository, setup and size are the person's.
  const noteRepo = (id: number | null): void => {
    if (container !== undefined) noteMachineRepo(context, id);
  };
  const of =
    goal !== undefined && "repo" in goal
      ? goal.repo
      : onlyRepo(spec.repos, context.env.PUBLIC_ORIGIN);
  if (of === undefined) {
    noteRepo(null);
    return job;
  }
  const [owner = "", name = ""] = of.split("/");
  const repo = await repoByName(context.directory, owner, name);
  // What its codespace is of, as GitHub's is of one repository: the one this start is for.
  noteRepo(repo?.id ?? null);
  if (repo === undefined) return job;
  // Read as the agent alone, with its chain: the file goes only into its machine, which clones the repository anyway,
  // and who may start it was judged at the start with the starter's own claims. A read as the starter guards nothing
  // more (#477), and a starter's chain is gone by now.
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["repo"],
    acting: { for: agent.accountId },
    rid,
  });
  let read: Awaited<ReturnType<typeof StartsClient.readUnasked>>;
  try {
    read = await StartsClient.readUnasked(
      { RepoDomain: context.env.RepoDomain, token },
      repo.id,
      null,
      { ownerId: agent.ownerId, chain: chainOf(context) },
      inCodespace ? "codespace" : "githost",
    );
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) {
      console.error(
        failureLine(
          `session/prepare: no devcontainer read ${String(repo.id)} ${String(error.status)} ${String(error.type)}`,
          error,
        ),
      );
      return job;
    }
    throw error;
  }
  // Whose settings and instructions its session begins with, where it clones this repository and no other (#942).
  const url = reposOf([of], null, context.env.PUBLIC_ORIGIN)?.[0]?.url;
  const only = spec.repos?.length === 1 && spec.repos[0]?.url === url;
  const begun: PrepareJob =
    url === undefined || !only
      ? job
      : {
          ...job,
          spec: {
            ...spec,
            begins_in: { url, stranger: read.stranger ?? undefined },
          },
        };
  const setup = read.devcontainer;
  if (setup === null || container === undefined) return begun;
  if (setup.size !== undefined) noteMachineSizeAtLeast(context, setup.size);
  return {
    ...begun,
    spec: { ...begun.spec, devcontainer: setup.devcontainer },
    container: {
      ...container,
      ...(setup.size === undefined ? {} : { sizeAtLeast: setup.size }),
      // An image the start named wins over the file's, as a machine type named at create does.
      ...(setup.image === undefined || container.image !== undefined
        ? {}
        : { image: setup.image }),
    },
  };
}

/** The longest a start waits to hear of its repository's wiki. */
const WIKI_WAIT_MS = 3_000;

/**
 * The wiki of the repository a start clones for its goal, or of the one it clones, where the agent may read it and it
 * has pages (2: the wiki's id, then its Repo's GET /starts/wiki): githostd clones it beside the code once the session runs
 * (githost/program#477). undefined for none, and wherever it can't be told in time: a start never fails for its
 * wiki, nor waits on one that doesn't answer. Never throws.
 */
async function wikiBeside(
  context: Account.Context,
  rid: string,
  { spec }: PrepareJob,
): Promise<RunnerQueue.JobWiki | undefined> {
  const agent = context.entity;
  if (!BEGINS.has(spec.kind) || agent.type !== "Bot") return undefined;
  const goal = spec.goal;
  const of =
    goal !== undefined && "repo" in goal
      ? goal.repo
      : onlyRepo(spec.repos, context.env.PUBLIC_ORIGIN);
  // Beside the code: a start told to clone other repositories than its goal's has none of it here.
  const code =
    of === undefined
      ? undefined
      : reposOf([of], null, context.env.PUBLIC_ORIGIN)?.[0]?.url;
  if (
    of === undefined ||
    code === undefined ||
    spec.repos?.some((r) => r.url === code) !== true
  )
    return undefined;
  const ask = async (): Promise<RunnerQueue.JobWiki | undefined> => {
    const [owner = "", name = ""] = of.split("/");
    const wiki = await repoByName(context.directory, owner, name + ".wiki");
    if (wiki === undefined) return undefined;
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "session",
      aud: ["repo"],
      acting: { for: agent.accountId },
      rid,
    });
    const there = await StartsClient.readWiki(
      { RepoDomain: context.env.RepoDomain, token },
      wiki.id,
      { ownerId: agent.ownerId, chain: chainOf(context) },
    );
    return there === null
      ? undefined
      : { url: code.replace(/\.git$/, ".wiki.git"), bytes: there.bytes };
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      ask(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("no answer in time")),
          WIKI_WAIT_MS,
        );
      }),
    ]);
  } catch (error) {
    // Turned off, or not this agent's to read: nothing to say of it.
    if (!(error instanceof HttpError && error.status < 500))
      console.error(failureLine(`session/prepare: no wiki read ${of}`, error));
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** A start's job with what its program gives its agents (its kit), read with the guide. */
function withKit(job: PrepareJob, kit: SessionGuideKit["kit"]): PrepareJob {
  return kit === null ? job : { ...job, spec: { ...job.spec, kit } };
}

/**
 * A preparation that can't be done: a start's session ends `failed: <why>` (the one it renewed goes
 * back to asleep, or to starting if its runner never answered its start), so no start is left starting; a recast is let go, its session keeping
 * the role it had. Its row goes either way. Whoever made the agent hears (1), as of a start its
 * runner refuses: the caller was answered 202 long before, and nobody else is looking.
 */
async function failPrepare(
  access: RunnerAccess,
  ref: Session.Ref,
  why: string,
  now: number,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const p = SessionSql.selectPrepare(sql, ref);
  const session = SessionSql.select(sql, ref);
  context.storage.transactionSync(() => SessionSql.deletePrepare(sql, ref));
  if (p === undefined || session === undefined) return;
  const agent = context.entity;
  if (p.job === undefined || session.state !== "starting") {
    // A recast let go: the role it was asked for isn't there, or couldn't be read in time.
    if (
      p.role !== undefined &&
      session.state !== "ended" &&
      agent.type === "Bot"
    )
      await TellingOps.tellMaker(
        access,
        agent,
        agent.login +
          " keeps its role: " +
          p.role.role +
          " couldn't be read: " +
          Session.wordsOf(why),
        "role-refused",
        now,
      );
    return;
  }
  const renewed =
    session.renews === null
      ? undefined
      : SessionSql.select(sql, {
          accountId: ref.accountId,
          id: session.renews,
        });
  undo(
    context,
    ref,
    "failed: " + why,
    renewed === undefined
      ? null
      : {
          ref: renewed,
          state: renewed.nativeId === null ? "starting" : "asleep",
          since: now,
        },
    now,
  );
  if (agent.type === "Bot")
    TellingOps.oweMaker(
      context,
      agent,
      ref.id,
      TellingOps.failure(
        context,
        agent,
        "start",
        { cause: Ending.causeOfEnd("failed: " + why, null), detail: why },
        session.cause === null ? undefined : broughtBy(session.cause),
      ),
      "ended",
      now,
    );
}

/**
 * POST /session/mod: a repository's mod asked to start this agent (`$.start`, githost-mod-start), and
 * what it was answered: the session started, why not, in a sentence the hook's run shows, or both when
 * it has a session already, whose agent the repository then tells (githost#568). Asked again with the
 * same key, it answers as it did the first time and starts nothing.
 *
 * A refusal of the agent's own (who answers for the mod, its budget, its stop) is an answer. Anything else (a repository or a runner's queue that didn't answer) is thrown, so the
 * message is tried again.
 */
async function startByMod(
  access: Account.ContextAccess,
  m: Inbound.ModStartMessage,
  now: number,
): Promise<Session.ModStart> {
  const { sql, entity } = access.context;
  const had = SessionSql.selectModStart(sql, entity.accountId, m.key);
  if (had !== undefined) return had;
  let answer: Session.ModStart;
  try {
    const { session, at } = await modStart(access, m, now);
    answer = {
      key: m.key,
      session,
      why: at === "work" ? entity.login + " is already at work" : null,
    };
  } catch (error) {
    if (
      !(error instanceof HttpError) ||
      error.status >= 500 ||
      error.status === 408 ||
      error.status === 429
    )
      throw error;
    answer = { key: m.key, session: null, why: modWhy(error, entity.login) };
  }
  return SessionSql.insertModStart(sql, entity.accountId, answer, Date.now());
}

/** assignStart's refusal of whoever may not start the agent at all. */
const NOT_THEIRS = "not-theirs";

/**
 * POST /session/assign: someone assigned this agent an issue or a pull request (githost-mod-start's
 * assign-start; program#393 journey 4), and githost starts it as them with that as its goal, as a
 * start by hand would be checked: the assigner must be able to start it by hand, it isn't suspended,
 * and it has budget left. Asked again with the same key, it answers as it did and starts nothing.
 *
 * Running or asleep, it's left as it is: it hears the assignment as any assignee does (an asleep one
 * wakes to it, by the wake rules), and its goal stays the one its lead gave it. That holds for a
 * session asleep in a window on someone's machine too: nobody pressed for this start, and the window
 * may still be working (a program's session between turns), so taking it over would leave two at work
 * (githost#725). A start by hand still takes over from it. A start that can't
 * happen is told to the assigner, in Notifications, linking the issue (1). Anything that may pass on
 * another try (a call that didn't answer) is thrown, so the message is tried again.
 */
async function startByAssign(
  access: Account.ContextAccess,
  m: Inbound.AssignStartMessage,
  now: number,
): Promise<Session.ModStart> {
  const { context } = access;
  const { sql, entity } = context;
  const had = SessionSql.selectModStart(sql, entity.accountId, m.key);
  if (had !== undefined) {
    if (m.waited !== undefined) waitOver(context, m);
    return had;
  }
  const running: Session.ModStart = {
    key: m.key,
    session: null,
    why: entity.login + " is already running, and hears the assignment",
  };
  const live = SessionSql.selectLive(sql, entity.accountId);
  if (m.waited === undefined && live === undefined && startAskedFor(context))
    return { ...running, why: START_WAITS };
  const over = await assignOver(access, m, live);
  if (over !== undefined) {
    waitOver(context, m);
    if (over.tell && entity.type === "Bot")
      await tellNotAssigned(access, entity, m, over.why, false, now);
    return SessionSql.insertModStart(
      sql,
      entity.accountId,
      { key: m.key, session: null, why: over.why },
      now,
    );
  }
  if (live !== undefined) {
    waitOver(context, m);
    return SessionSql.insertModStart(
      sql,
      entity.accountId,
      OnMachineOps.asleepOnMachine(live)
        ? {
            ...running,
            why:
              entity.login +
              " is in a window on its machine, and hears the assignment there",
          }
        : running,
      now,
    );
  }
  let answer: Session.ModStart;
  try {
    const started = await assignStart(access, m, now);
    answer = { key: m.key, session: started.id, why: null };
    await reactSeen(access, m);
  } catch (error) {
    if (
      !(error instanceof HttpError) ||
      error.status >= 500 ||
      error.status === 408 ||
      error.status === 429
    )
      throw error;
    // Started meanwhile by someone else: it hears the assignment like any running agent.
    if (error.type === "busy") {
      waitOver(context, m);
      return SessionSql.insertModStart(sql, entity.accountId, running, now);
    }
    const why = assignWhy(error, entity.login);
    if (error instanceof StartWaits) {
      // Not kept as this assignment's answer: it has none yet. Said once, the first time.
      if (
        entity.type === "Bot" &&
        m.waited === undefined &&
        SessionSql.selectLive(sql, entity.accountId) === undefined
      )
        await TellingOps.tellNotStarted(
          access,
          entity,
          m.by.id,
          {
            title: waitsLine(entity.login, issueName(m), why),
            url: issueUrl(m),
          },
          false,
          now,
        );
      return { key: m.key, session: null, why };
    }
    waitOver(context, m);
    answer = { key: m.key, session: null, why };
    if (entity.type === "Bot")
      await tellNotAssigned(
        access,
        entity,
        m,
        why,
        error.type === NOT_THEIRS || error.type === "revoked",
        now,
      );
  }
  return SessionSql.insertModStart(sql, entity.accountId, answer, Date.now());
}

/** Whether `m` waited at an owner the agent no longer has: a key saved there starts nobody else's agent. */
const waitedElsewhere = (
  { entity }: Account.Context,
  { waited }: WaitingStart.Start,
): boolean =>
  waited !== undefined &&
  (entity.type !== "Bot" || entity.ownerId !== waited.ownerId);

/** What asked for `m` has its answer, so nothing of it waits: here, nor at its owner if it's a second try. */
const waitOver = (context: Account.Context, m: WaitingStart.Start): void => {
  WaitingStartQueue.end(context, m.key, m.at, m.waited?.ownerId);
};

/** A start refused for want of anywhere to run, with what asked for it waiting at the agent's owner (githost#870). */
class StartWaits extends HttpError {}

/** Told whoever asked, as their start begins to wait. `why` is a clause (assignWhy). */
const waitsLine = (login: string, on: string, why: string): string =>
  login +
  " hasn't started on " +
  on +
  " yet, and starts by itself once it can: " +
  why;

/**
 * Its owner said that `start` waits, and what would have ended a wait came while it was asked: the agent was stopped,
 * revoked or retired, or began some other way. That stands, so this one is over there too.
 */
function requireWaitsStill(
  context: Account.Context,
  agent: Account.BotDef,
  start: WaitingStart.Start,
): void {
  const now = refreshAgent(context);
  const mark = StopOps.markOf(context);
  const gone = now.revokedAt !== null || now.retiredAt !== null;
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (mark === undefined && !gone && live === undefined) return;
  WaitingStartQueue.end(context, start.key, start.at, agent.ownerId);
  if (mark !== undefined) throw suspended(mark);
  if (gone)
    throw new HttpError({
      status: 422,
      type: "revoked",
      message: "This agent is revoked or retired",
    });
  throw busy();
}

/**
 * Whether somebody pressed Start and that waits for somewhere to run: it's what starts the agent, with the goal and
 * role it was given, and what's written or assigned meanwhile is in its Inbox for the session to read.
 */
const startAskedFor = ({ sql }: Account.Context): boolean =>
  WaitingStartSql.selectAsked(sql) !== undefined;

const START_WAITS =
  "somebody pressed Start on it already, and that starts it once there's somewhere for it to run";

/**
 * POST /session/asked: a start by hand that waited, tried again now that there may be somewhere for the agent to run
 * (githost#870). It's made as whoever pressed Start, judged from the beginning as another person's start is: they
 * could still start it, it isn't suspended, and it has budget left. What they asked is read here, so once the
 * wait is over (it was stopped, retired, or started some other way) nothing starts, however late this comes. One
 * that can't be made any more is told to them, in Notifications (1).
 */
async function startAsked(
  access: Account.ContextAccess,
  m: Inbound.AskedStartMessage,
  now: number,
): Promise<Session.ModStart> {
  const { context } = access;
  const { sql, entity } = context;
  const asked = WaitingStartSql.selectAsked(sql);
  const left = (why: string): Session.ModStart => {
    // The press that was judged, and not one made meanwhile.
    waitOver(context, { ...m, at: asked?.at ?? m.at });
    return { key: m.key, session: null, why };
  };
  if (asked === undefined) return left("it was called off");
  if (waitedElsewhere(context, m)) return left("it has another owner now");
  const { by: person, body, program } = asked;
  const [by] = await StopOps.standingsOf(access, [person]);
  if (by === null || by === undefined)
    return left("whoever pressed Start can't start it");
  const key = await startKey(by, body);
  const began = (session: string): Session.ModStart => {
    WaitingStartSql.endHere(sql, null, null);
    if (program !== undefined)
      SessionSql.insertModStart(
        sql,
        entity.accountId,
        { key: programKey(program), session, why: null },
        Date.now(),
      );
    return { key: m.key, session, why: null };
  };
  // Begun, and the invocation died before that was kept.
  const live = SessionSql.selectLive(sql, entity.accountId);
  const again = startedAgain(access, key, live);
  if (again !== undefined) return began(again.id);
  if (live !== undefined) return left("a session is open");
  try {
    const mark = StopOps.markOf(context);
    if (mark !== undefined) throw suspended(mark);
    const budget = await BudgetSpendOps.standing(context, access.rid);
    // A goal it was given since is what it's for now.
    const goal = GoalSql.select(sql, entity.accountId);
    const since = goal !== undefined && goal.setAt > asked.at;
    const { id } = await startAs(
      access,
      by,
      since ? { ...body, goal: null } : body,
      {
        budget,
        limit: undefined,
        asked: true,
        waits: asked,
        waited: m.waited,
      },
      null,
      now,
      key,
      { owner: null },
    );
    return began(id);
  } catch (error) {
    if (!isFinalRefusal(error) || !(error instanceof HttpError)) throw error;
    if (error.type === "busy") return left("a session is open");
    const why = assignWhy(error, entity.login);
    if (error instanceof StartWaits) return { key: m.key, session: null, why };
    if (entity.type === "Bot")
      await TellingOps.tellNotStarted(
        access,
        entity,
        person.id,
        {
          title: entity.login + " wasn't started: " + why,
          url: agentPage(entity.login),
        },
        error.type === "revoked",
        now,
      );
    return left(why);
  }
}

/** Why a message doesn't start this agent as one that has never been at work; undefined when it may. */
function begunAlready(
  { sql, entity }: Account.Context,
  m: Pick<Inbound.MessageStartMessage, "at">,
): string | undefined {
  if (entity.type !== "Bot" || entity.retiredAt !== null) return "retired";
  if (SessionSql.selectOpen(sql, entity.accountId) !== undefined)
    return "a session is open";
  if (SessionSql.everBegan(sql, entity.accountId)) return "it has run";
  if (CredentialSql.everUsed(sql, entity.accountId))
    return "its own credential has been used";
  // A start that never came up isn't having run. Only what's written after it ended tries again, so one message
  // makes one try, and nothing written before somebody called it off starts it.
  const newest = SessionSql.selectNewest(sql, entity.accountId);
  return newest !== undefined && m.at <= (newest.endedAt ?? Infinity)
    ? "written before its last start ended"
    : undefined;
}

/**
 * POST /session/first: someone wrote to this agent, which has never called its Inbox (githost#813), and githost
 * starts it as them, as a start by hand would be checked, where Start would put it. Its words stay in its Inbox,
 * where the session reads who wrote them. One that has ever been at work is left as it is: it may be at work
 * somewhere else, on its own token, and a start would put a second one beside it. One that a credential hasn't
 * been used for yet isn't told apart from one nobody runs.
 *
 * A writer who could have started it is told why it wasn't, in Notifications (1); anyone else hears nothing, as
 * they'd learn how it stands. What may pass on another try is thrown, so the message is tried again.
 */
async function startByMessage(
  access: Account.ContextAccess,
  m: Inbound.MessageStartMessage,
  now: number,
): Promise<Session.ModStart> {
  const { context } = access;
  const { sql, entity } = context;
  const had = SessionSql.selectModStart(sql, entity.accountId, m.key);
  if (had !== undefined) {
    if (m.waited !== undefined) waitOver(context, m);
    return had;
  }
  const left = (why: string): Session.ModStart => {
    // What waited is over, if this did.
    waitOver(context, m);
    return { key: m.key, session: null, why };
  };
  if (waitedElsewhere(context, m)) return left("it has another owner now");
  // Not kept: what makes it so doesn't change back, but for a session that's open, and then the message is older
  // than its end.
  const begun = begunAlready(context, m);
  if (begun !== undefined) return left(begun);
  if (m.waited === undefined && startAskedFor(context))
    return { key: m.key, session: null, why: START_WAITS };
  const [by] = await StopOps.standingsOf(access, [m.by]);
  if (by === null || by === undefined) return left("the writer can't start it");
  let answer: Session.ModStart;
  try {
    const mark = StopOps.markOf(context);
    // Lifting a stop is a deliberate start, as with an assignment.
    if (mark !== undefined)
      throw refusedByAssign(
        "it was stopped by " + mark.by.login + "; start it again first",
      );
    const limit =
      by.rank === "agent"
        ? limitOf(await AgentsOps.requireStartsNow(access, by))
        : undefined;
    const budget = await BudgetSpendOps.standing(context, access.rid);
    // After those calls: a window or a script of its own may have begun meanwhile.
    const since = begunAlready(context, m);
    if (since !== undefined) return left(since);
    const started = await startAs(
      access,
      by,
      // On the goal it was made with, if it has one (startAs).
      {
        runner: null,
        goal: null,
        message: null,
        fresh: false,
        resume: false,
      },
      // A person's message is their act; an agent's is not, as with an assignment.
      { budget, limit, asked: m.by.kind !== "agent", start: m },
      null,
      now,
      undefined,
      { owner: m.byOwner },
    );
    answer = { key: m.key, session: started.id, why: null };
    SessionSql.markWoken(
      sql,
      { accountId: entity.accountId, id: started.id },
      m.by.id,
      now,
      { by: m.by.id, what: "message", id: m.message },
    );
  } catch (error) {
    if (!isFinalRefusal(error) || !(error instanceof HttpError)) throw error;
    // Started meanwhile by someone else: that session reads the message.
    if (error.type === "busy") return left("a session is open");
    const why = assignWhy(error, entity.login);
    if (error instanceof StartWaits) {
      // A way to run may have arrived as this was refused, and started it already.
      const begunSince = begunAlready(context, m);
      if (begunSince !== undefined) return left(begunSince);
      // Not kept as this message's answer: it has none yet. Said once, the first time.
      if (entity.type === "Bot" && m.waited === undefined)
        await TellingOps.tellNotStarted(
          access,
          entity,
          m.by.id,
          {
            title: waitsLine(entity.login, "your message", why),
            url: agentPage(entity.login),
          },
          false,
          now,
        );
      return { key: m.key, session: null, why };
    }
    // Over, if it waited: said to whoever wrote, below.
    answer = left(why);
    if (entity.type === "Bot")
      await TellingOps.tellNotStarted(
        access,
        entity,
        m.by.id,
        {
          title: entity.login + " wasn't started by your message: " + why,
          url: agentPage(entity.login),
        },
        error.type === "revoked",
        now,
      );
  }
  return SessionSql.insertModStart(sql, entity.accountId, answer, Date.now());
}

/**
 * POST /session/program: a program's lead started for `person`, who pressed Start (proposal-steps.ts), as a start
 * by hand would be judged: they could start it themselves, it isn't suspended, and it has budget left. What it
 * answered is kept by the start's id, so a try whose answer was lost is answered the same session, live or
 * over, and never begins a second. With nowhere for the lead to run it waits, as any person's start does, and
 * answers no session yet (githost#870).
 */
async function startByProgram(
  access: Account.ContextAccess,
  person: number,
  m: Session.ProgramStart,
  now: number,
): Promise<Session.ProgramStarted> {
  const { context } = access;
  const { sql, entity } = context;
  const key = programKey(m.id);
  const had = SessionSql.selectModStart(sql, entity.accountId, key);
  if (had !== undefined && had.session !== null)
    return { session: had.session };
  const [by] = await StopOps.standingsOf(access, [
    { id: person, kind: "user", login: m.login },
  ]);
  if (by === null || by === undefined)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "You can't start " + entity.login,
    });
  const mark = StopOps.markOf(context);
  if (mark !== undefined) throw suspended(mark);
  const body: Session.StartBody = {
    // Where it runs was just chosen for it.
    runner: null,
    goal: m.goal,
    message: m.message,
    role: m.role,
    fresh: false,
    resume: false,
  };
  const start = await startKey(by, body);
  // Begun, and the invocation died before it was kept.
  const again = startedAgain(
    access,
    start,
    SessionSql.selectLive(sql, entity.accountId),
  );
  const { id } =
    again ??
    (await orWaits(
      startAs(
        access,
        by,
        body,
        {
          budget: await BudgetSpendOps.standing(context, access.rid),
          limit: undefined,
          asked: true,
          waits: {
            by: { id: person, kind: "user", login: m.login },
            at: now,
            body,
            program: m.id,
          },
        },
        null,
        now,
        start,
        { owner: null },
      ),
      now,
    ));
  if (id === null) return { session: null };
  SessionSql.insertModStart(
    sql,
    entity.accountId,
    { key, session: id, why: null },
    Date.now(),
  );
  return { session: id };
}

/** A program's start by its id, among what this agent's starts were answered. */
const programKey = (id: string): string => "program:" + id;

const issueName = (m: Inbound.AssignStartMessage): string =>
  m.repo.name + "#" + String(m.issue);

const issueUrl = (m: Inbound.AssignStartMessage): string =>
  "/" + m.repo.name + (m.pull ? "/pull/" : "/issues/") + String(m.issue);

/** Tell the assigner why nothing was started. `once`: whatever else stands about it. */
async function tellNotAssigned(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  m: Inbound.AssignStartMessage,
  why: string,
  once: boolean,
  now: number,
): Promise<void> {
  await TellingOps.tellNotStarted(
    access,
    agent,
    m.by.id,
    {
      title: agent.login + " wasn't started on " + issueName(m) + ": " + why,
      url: issueUrl(m),
    },
    once,
    now,
  );
}

/**
 * Why an assignment that waited for somewhere to run starts nothing now (1 call): the agent has another owner, or
 * the issue was closed or given to somebody else meanwhile, which its assigner hears. Undefined for one that didn't
 * wait, and for one that still stands.
 */
async function assignOver(
  access: Account.ContextAccess,
  m: Inbound.AssignStartMessage,
  live: Session.Val | undefined,
): Promise<{ readonly why: string; readonly tell: boolean } | undefined> {
  const { context } = access;
  if (m.waited === undefined || live !== undefined) return undefined;
  if (waitedElsewhere(context, m))
    return { why: "it has another owner now", tell: false };
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
  const stands = await IssuesClient.stillAssigned(
    { RepoDomain: context.env.RepoDomain, token },
    m.repo.repoId,
    m.issue,
  );
  return stands.stands
    ? undefined
    : {
        why: "it was closed, or given to somebody else, before there was somewhere to run",
        tell: true,
      };
}

/**
 * An assignment's start, as the assigner (StopOps.standingsOf, as a mod's lander is judged; an agent
 * that may start agents), with the issue as its goal. A stopped conversation is resumed,
 * so it keeps what it knew and its role; else it starts fresh.
 */
async function assignStart(
  access: Account.ContextAccess,
  m: Inbound.AssignStartMessage,
  now: number,
): Promise<Session.View> {
  const { context } = access;
  const { entity } = context;
  const [by] = await StopOps.standingsOf(access, [m.by]);
  if (by === null || by === undefined)
    throw new HttpError({
      status: 403,
      type: NOT_THEIRS,
      message:
        m.by.login +
        " can't start " +
        entity.login +
        (m.by.kind === "agent"
          ? ": it isn't in " + entity.login + "'s chain"
          : ": only its owner, an owner of its organization, or someone in its chain can"),
    });
  // An assignment never lifts a stop, even from someone who may: lifting one is a deliberate start,
  // and an assignment is a side effect (githost#137).
  const mark = StopOps.markOf(context);
  if (mark !== undefined)
    throw refusedByAssign(
      entity.login +
        " was stopped by " +
        mark.by.login +
        "; start it again first",
    );
  const limit =
    by.rank === "agent"
      ? limitOf(await AgentsOps.requireStartsNow(access, by))
      : undefined;
  const budget = await BudgetSpendOps.standing(context, access.rid);
  const cause: Session.AssignmentCause = {
    kind: "assignment",
    repo: { repoId: m.repo.repoId, name: m.repo.name },
    issue: m.issue,
    ...(m.pull ? { pull: true as const } : {}),
    by: { accountId: m.by.id, login: m.by.login },
  };
  const body: Session.StartBody = {
    runner: null,
    goal: { repo: m.repo.name, number: m.issue },
    message: TellingOps.assignLine(cause),
    fresh: false,
    resume: true,
  };
  return await startAs(
    access,
    by,
    body,
    // An issue a person assigned is their act; an agent's assigning is not.
    { budget, limit, asked: m.by.kind !== "agent", start: m },
    cause,
    now,
    undefined,
    { owner: m.byOwner },
  );
}

/**
 * 👀 on the issue or pull request, as the agent, once it's started: what a GitHub user sees when the
 * coding agent they assigned picks the work up (1). Best effort: the start stands without it, and a
 * reaction the agent can't make (it can't read the repository) is only logged.
 */
async function reactSeen(
  access: Account.ContextAccess,
  m: Inbound.AssignStartMessage,
): Promise<void> {
  const { context } = access;
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "session",
      aud: ["repo"],
      acting: { for: context.entity.accountId },
      rid: access.rid,
    });
    await IssuesClient.pickedUp(
      { RepoDomain: context.env.RepoDomain, token },
      m.repo.repoId,
      m.issue,
      refreshAgent(context).ownerId,
    );
  } catch (error) {
    console.error(
      failureLine(
        `session/assign: the 👀 on ${m.repo.name} ${String(m.issue)}`,
        error,
      ),
    );
  }
}

const refusedByAssign = (message: string): HttpError =>
  new HttpError({ status: 422, type: "assign-start", message });

/** A refusal of an assignment's start, as a clause after "wasn't started on …: ". */
function assignWhy(error: HttpError, login: string): string {
  if (error.type === "revoked") return login + " is retired or revoked";
  const m = error.message.replace(/: lift it first, then start it$/, "");
  return m.charAt(0).toLowerCase() + m.slice(1);
}

/**
 * A mod's start, as whoever landed its file, who must be able to start this agent by hand
 * (StopOps.standingsOf, 1; an agent that may start agents, ≤ 1): landing the file is what
 * makes its hooks theirs, whoever wrote it. A mod lifts no stop, and starts only an agent with a
 * budget and something left of it. The session hears the hook's words under a line saying what started it, and keeps
 * that (`cause`).
 *
 * An agent that has a session keeps it, its goal too, and is at `work`: the repository tells it the
 * hook's words, as an assignment is heard (startByAssign says why one in a window isn't taken over).
 * One held asleep, for want of a budget or a key or by crashes, is woken as any start wakes it.
 */
async function modStart(
  access: Account.ContextAccess,
  m: Inbound.ModStartMessage,
  now: number,
): Promise<{ readonly session: string; readonly at: "start" | "work" }> {
  const { context } = access;
  const { entity } = context;
  const [lander] = await StopOps.standingsOf(access, [m.lander]);
  if (lander === null || lander === undefined)
    throw refusedByMod(
      m.lander.login +
        ", who put the mod in place, couldn't start " +
        entity.login +
        " by hand, and a mod starts only an agent that whoever put it in place could",
    );
  const limit =
    lander.rank === "agent"
      ? limitOf(await AgentsOps.requireStartsAgents(access, lander))
      : undefined;
  if (m.picker !== undefined) await refuseOwnPick(access, m.picker);
  const mark = StopOps.markOf(context);
  if (mark !== undefined)
    throw refusedByMod(
      entity.login +
        " is stopped, and a mod can't start it until someone starts it again",
    );
  const budget = await BudgetSpendOps.standing(context, access.rid, 2);
  if (budget.state.budget === null)
    throw refusedByMod(
      entity.login + " has no budget, and a mod starts only an agent with one",
    );
  const live = SessionSql.selectLive(context.sql, entity.accountId);
  if (
    live !== undefined &&
    !Session.waitsOnBudget(live) &&
    !Session.waitsOnKey(live) &&
    !Session.keptCrashing(live)
  )
    return { session: live.id, at: "work" };
  const cause: Session.ModCause = {
    kind: "mod",
    repo: { repoId: m.repo.repoId, name: m.repo.name },
    run: m.run,
    hook: m.hook,
    event: m.cause.event,
    subject: m.cause.subject,
    by: m.cause.by,
    brought: m.cause.brought,
    ...(m.cause.fork === true ? { fork: true } : {}),
    ...(m.picker === undefined
      ? {}
      : { picker: { accountId: m.picker.id, login: m.picker.login } }),
  };
  const body: Session.StartBody = {
    runner: null,
    goal: m.goal === null ? null : { repo: m.repo.name, number: m.goal },
    message:
      TellingOps.modLine(cause) + (m.message === "" ? "" : "\n\n" + m.message),
    fresh: false,
    resume: false,
  };
  try {
    const { id } = await startAs(
      access,
      lander,
      body,
      // A mod lands it, not the person just now.
      { budget, limit, asked: false },
      cause,
      now,
      undefined,
    );
    // Woken where it was held, it goes on with what it had, and hears none of `body`.
    return { session: id, at: id === live?.id ? "work" : "start" };
  } catch (error) {
    // Something else started it meanwhile.
    const other =
      error instanceof HttpError && error.type === "busy"
        ? SessionSql.selectLive(context.sql, entity.accountId)
        : undefined;
    if (other === undefined) throw error;
    return { session: other.id, at: "work" };
  }
}

/**
 * A mod starts no agent that its own chain picked (githost#168; docs/contributing/mods.md,
 * "Starting and waking agents"): an assignment or review request made by the agent itself, by an agent above it, or by one it
 * made (or one they made), so agents can't set each other off in a loop. Below it is the picker's own
 * chain's to say (GET /tree there, 1); a person or an account with no tree has none.
 */
async function refuseOwnPick(
  access: Account.ContextAccess,
  picker: Inbound.ModStartPerson,
): Promise<void> {
  const { context } = access;
  const { entity } = context;
  const refuse = (): never => {
    throw refusedByMod(
      entity.login +
        " was picked by " +
        (picker.id === entity.accountId
          ? "itself"
          : picker.login + ", an agent in its own chain") +
        ", and a mod doesn't start an agent its own chain picked",
    );
  };
  if (picker.id === entity.accountId) refuse();
  if (picker.kind !== "agent") return;
  const above =
    AgentsSql.selectTree(context.sql, entity.accountId)?.chain ?? [];
  if (above.includes(picker.id)) refuse();
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "mod-start",
    aud: ["auth"],
    acting: { for: entity.accountId },
    rid: access.rid,
  });
  try {
    const tree = await AgentsClient.getTree(
      { AccountDomain: context.env.AccountDomain, token },
      { accountId: picker.id },
    );
    if (tree.chain.includes(entity.accountId)) refuse();
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return;
    throw error;
  }
}

/** What brought on a start nobody made by hand, as a failed one's line says it. */
const broughtBy = (c: Session.Cause): string =>
  c.kind === "assignment"
    ? c.by.login + " assigned it " + c.repo.name + "#" + String(c.issue)
    : "hook " + c.hook + " in " + c.repo.name + " asked";

const refusedByMod = (message: string): HttpError =>
  new HttpError({ status: 422, type: "mod-start", message });

/**
 * A refusal of a mod's start in the words of the docs' list (docs/using/mods.md, `$.start`), for the
 * hook's run, where it follows "didn't start <agent>: ": the start by hand's own words are said to
 * whoever asked, and some begin with a capital or tell them to stop or renew it.
 */
function modWhy(error: HttpError, login: string): string {
  if (error.type === "revoked") return login + " is retired or revoked";
  const m = error.message;
  return m.charAt(0).toLowerCase() + m.slice(1);
}

/** The agent, if it may start a session: not revoked or retired, with something left of its budget (422). */
function requireRunnable(
  context: Account.Context,
  budget: Budget.Standing,
): Account.BotDef & Account.Val {
  const agent = refreshAgent(context);
  if (agent.revokedAt !== null || agent.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "revoked",
      message: "This agent is revoked or retired",
    });
  requireUnspent(agent, BudgetSpendOps.again(context, budget));
  return agent;
}

/**
 * Refuse (422) to have an agent run when nothing is left of the budget it spends from, whoever asks:
 * funding it comes first. It says how much of its own it handed to other agents, which it didn't spend.
 */
function requireUnspent(
  agent: Account.BotDef & Account.Val,
  { budgetId, spentAt, state }: Budget.Standing,
): void {
  if (spentAt === null) return;
  throw spent(agent, { budgetId, state });
}

function spent(
  agent: Account.BotDef & Account.Val,
  { budgetId, state }: Pick<Budget.Standing, "budgetId" | "state">,
): HttpError {
  if (budgetId !== agent.accountId)
    return new HttpError({
      status: 422,
      type: "budget",
      message:
        agent.login +
        " has no budget of its own, and the budget above it that it spends from is spent: fund that one, or give " +
        agent.login +
        " a budget of its own",
    });
  return new HttpError({
    status: 422,
    type: "budget",
    message:
      agent.login +
      " has nothing left of its " +
      (state.budget === null ? "" : Budget.usd(state.budget) + " ") +
      "budget" +
      (state.allotted === 0
        ? ""
        : " (it handed " + Budget.usd(state.allotted) + " to agents it made)") +
      ": fund it first",
  });
}

/** Whether a start that names `runner`, or nowhere, leaves a session where it is. */
const startsHere = (live: Session.Val, runner: string | null): boolean =>
  runner === null ||
  runner === live.runner ||
  (runner === Runner.CONTAINER_RUNNER && live.place === "githost") ||
  (runner === Runner.CODESPACES_RUNNER && live.place === "codespace");

/** Whether a start asks for something a sleeping session's wake can't change about what it runs as. */
function asksAnother(live: Session.Val, body: Session.StartBody): boolean {
  const { role } = body;
  const sameRole =
    role === undefined ||
    (role === null
      ? live.guide === null
      : live.guide?.role === role.role && live.guide.program === role.program);
  return (
    !sameRole ||
    typeof body.model === "string" ||
    typeof body.effort === "string" ||
    body.repos !== undefined ||
    body.size !== undefined ||
    body.image !== undefined ||
    body.remoteControl !== undefined
  );
}

/** After an await: `live` is still the agent's session and still asleep, or what the start says would go to another. */
function requireAsleepStill(context: Account.Context, live: Session.Val): void {
  const now = SessionSql.selectLive(context.sql, context.entity.accountId);
  if (now?.id !== live.id || now.state !== "asleep") throw busy();
}

const goesOnAsItWas = (login: string): HttpError =>
  new HttpError({
    status: 409,
    type: "busy",
    message:
      login +
      " is asleep, and a start goes on with its conversation as it was. To change what it runs as, stop its session first, then start it",
  });

/** Asleep in one place, and started with another named, or chosen for it since. */
const startsWhereItIs = (login: string): HttpError =>
  new HttpError({
    status: 409,
    type: "busy",
    message:
      login +
      " is asleep, and starts again where it is. To run it somewhere else, stop its session first, then start it there",
  });

/**
 * A start on a session something stopped, where that session is: its owner is asked whether it may still run there
 * (1 call). A place somebody named, or chose for it since, as the Start form does before it starts it, is never
 * passed over when they press Start. While what's chosen allows where it is, it waits there for a computer that's off.
 */
async function goOnThere(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  live: Session.Val,
  by: Pick<Principal, "id" | "login">,
  body: Session.StartBody,
  was: { readonly asked: boolean },
  now: number,
  pressed: boolean,
): Promise<Session.Started> {
  if (!startsHere(live, body.runner)) throw startsWhereItIs(agent.login);
  await pickRunner(access, agent, by, {
    runner: live.runner,
    renews: false,
    resumes: live.runner,
    asked: was.asked,
    stays: pressed && body.runner === null,
    goal: body.goal ?? live.goal,
  });
  requireAsleepStill(access.context, live);
  return await goOn(access, live, by, body, was, now);
}

/**
 * A start on a session something stopped: what the start says goes to it, as a goal set anew does, and it's
 * woken with its conversation (wakeHeld). Words alone leave its goal, and that goal's brief, as they were.
 */
async function goOn(
  access: Account.ContextAccess,
  live: Session.Val,
  by: Pick<Principal, "id" | "login">,
  body: Pick<Session.StartBody, "goal" | "message">,
  was: { readonly asked: boolean },
  now: number,
): Promise<Session.Started> {
  const { context } = access;
  const said = (body.message ?? "").trim() !== "";
  const another =
    body.goal !== null &&
    Session.goalKey(body.goal) !== Session.goalKey(live.goal);
  if (was.asked && (said || another))
    AuditActs.byCaller(access, now, () => {
      if (another)
        return giveGoal(
          context,
          live,
          { goal: body.goal, message: body.message },
          by.id,
          now,
        );
      return followGoal(context, {
        goal: live.goal,
        message: body.message,
        by: by.id,
        now,
      });
    });
  return await wakeHeld(access, live, by, was);
}

/**
 * A start on a session asleep, or waiting for its computer: its wake, and the session.
 */
async function wakeHeld(
  access: Account.ContextAccess,
  live: Session.Val,
  by: Pick<Principal, "id" | "login">,
  was: { readonly asked: boolean },
): Promise<Session.Started> {
  await enqueueWake(access, live, by, {
    asked: was.asked,
    pressed: was.asked,
  });
  const woken = SessionSql.select(access.context.sql, live) ?? live;
  return {
    ...viewFor(access, readingOf(access), woken),
    pending: pendingOf(access.context, live),
    again: false,
  };
}

/**
 * `live`, when it's asleep because its computer went offline (repo's link-actor.ts lostWhy), on a computer
 * githost runs and not someone's own machine; else undefined. Whether that computer is still gone is
 * its queue's to say (shortOf), since one that came back leaves the words in place.
 */
function lostAsleep(live: Session.Val | undefined): Session.Val | undefined {
  return live !== undefined &&
    live.state === "asleep" &&
    !Machine.onMachine(live.runner) &&
    LOST_WHY.test(live.wakeRefused ?? "")
    ? live
    : undefined;
}

/**
 * `live`, when lostAsleep has it or when its person stopped githost-runner on its computer (link-actor.ts
 * stoppedWhy). Nothing moves the second by itself, since its person meant it to stop there: only a start that
 * says where else (githost#237).
 */
function goneAsleep(live: Session.Val | undefined): Session.Val | undefined {
  return live !== undefined &&
    live.state === "asleep" &&
    !Machine.onMachine(live.runner) &&
    goneComputer(live) !== undefined
    ? live
    : undefined;
}

/** The computer a session is asleep on for being offline, lost or stopped by its person, by name. */
function goneComputer(session: Session.Val): string | undefined {
  const why = session.wakeRefused ?? "";
  return (LOST_WHY.exec(why) ?? STOPPED_WHY.exec(why))?.[1];
}

/** That computer as the caller is told of it: by name where they may be (mayName). */
const computerFor = (
  access: Account.ContextAccess,
  session: Session.Val,
): string =>
  (mayName(access, session.runnerOwnerId)
    ? goneComputer(session)
    : undefined) ?? "its computer";

/**
 * How long an agent waits for its computer, from when it went offline, before anything that wakes it
 * starts it somewhere else: most of these gaps are a closed lid or a dropped network, and a move begins a new
 * conversation (githost#237, product-head). A person's start that names another place doesn't wait.
 */
const LOST_WAIT_MS = 15 * 60_000;

/**
 * When `lost`, asleep on a computer that's offline, may be moved: counted from when the computer left, which is what its
 * page says, and not from when githost gave the session up some minutes later (githost#926).
 */
const movesAt = (lost: Session.Val): number =>
  (lost.offlineAt ?? lost.since) + LOST_WAIT_MS;

/** Something woke `lost` before it may move: asked again then, once, whatever else wakes it meanwhile. */
function moveLater(context: Account.Context, lost: Session.Val): void {
  context.storage.transactionSync(() => {
    QueueSql.ensure(
      context.sql,
      { type: "session/move", session: lost.id },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: movesAt(lost) },
    );
  });
}

/**
 * session/move: the agent has waited for its computer. Still asleep on it, the wake that found it so is asked
 * again as the Inbox's own is (githost-wake, 1), and wakeCheck moves it, or leaves it where nowhere else is
 * allowed. The computer back, the session gone or another in its place, nothing is asked. Nor is it where the
 * computer came back and went again meanwhile and nothing has woken it since; woken since, it waits anew.
 */
async function askMove(
  context: Account.Context,
  message: { readonly session: string },
): Promise<void> {
  const { accountId } = context.entity;
  const lost = lostAsleep(SessionSql.selectLive(context.sql, accountId));
  if (lost === undefined || lost.id !== message.session) return;
  if (lost.wokenAt === null || lost.wokenAt < lost.since) return;
  const now = Date.now();
  if (now < movesAt(lost)) {
    moveLater(context, lost);
    return;
  }
  // As it was woken: whoever did, and what for, is what the session it moves to says.
  await context.env.WakeQueue.send({
    kind: "wake",
    agentId: accountId,
    authors: lost.wokenBy === null ? [] : [lost.wokenBy],
    from: lost.wokenFrom ?? undefined,
    also: lost.wokenAlso?.also,
    count: lost.wokenAlso?.count,
    reasons: ["computer-offline"],
    at: now,
  } satisfies Inbound.WakeQueueMessage);
}

/** Its live session, where that waits for a computer that's offline, and when it moves. */
function lostOf(
  access: Account.ContextAccess,
  open: Session.Val | undefined,
  /** Its computer as its queue answers (offlineOf), which knows when it left: the agent may have slept long before. */
  offline: Session.Offline | null,
): Session.Lost | null {
  const lost = lostAsleep(open);
  const computer = LOST_WHY.exec(lost?.wakeRefused ?? "")?.[1];
  if (lost === undefined || computer === undefined) return null;
  const waits = QueueSql.waits(access.context.sql, {
    type: "session/move",
    session: lost.id,
  });
  return {
    account: lost.runnerOwnerId,
    computer: mayName(access, lost.runnerOwnerId) ? computer : null,
    since: offline?.since ?? lost.offlineAt ?? lost.since,
    movesAt: waits ? movesAt(lost) : null,
  };
}

/**
 * Why a session left on a computer that was offline, or in a codespace its person stopped, ended: the agent
 * went on somewhere else (leaveLost).
 */
const whyMoved = (from: Session.Val): string =>
  from.place === "codespace"
    ? "moved: its codespace was stopped"
    : "moved: its computer was offline";

/**
 * The end to record for `session`, which `end` says was stopped: left on a computer that was offline, or in
 * a codespace its person stopped (leaveLost), it moved, and nobody stopped it; or its repository's deletion
 * ended it (githost#628). Any other end stands as said.
 */
function stoppedEnd(
  context: Account.Context,
  session: Session.Val,
  end: { readonly why: string | null; readonly cause: Cause | null },
): { readonly why: string | null; readonly cause: Cause | null } {
  if (end.cause !== "stopped") return end;
  if (session.stopsBy !== null)
    return { why: whyMoved(session), cause: "moved" };
  return RepoStandsSql.waitsForRepo(context.sql, session.id)
    ? { why: "stopped: its repository was deleted", cause: "repo-deleted" }
    : end;
}

/** How long a session left on a computer that's gone waits for it to come back and push its work. */
const LOST_STOP_MS = 24 * 3600_000;

/**
 * A start finds its agent asleep on a computer that's gone (githost#237), and `runner` is where the pick
 * put it instead: picked there again, nowhere else may take it, so it waits for that computer, and says
 * so (409).
 */
function requireElsewhere(
  access: Account.ContextAccess,
  from: Session.Val,
  runner: string,
): void {
  const { context } = access;
  if (runner !== from.runner) return;
  const computer = computerFor(access, from);
  throw new HttpError({
    status: 409,
    type: "waits-for-computer",
    message:
      context.entity.login +
      " is asleep on " +
      computer +
      ", which is offline, and there's nowhere else it may start: it carries on there when " +
      computer +
      " is back",
  });
}

/**
 * In the transaction that records the session that takes its place: the session asleep on a computer
 * that's gone is stopping, and session/stop tells its computer, whose queue holds the stop until it's back:
 * githostd pushes what it hadn't pushed then, while its token still works. A day on, a computer that hasn't
 * come back won't, and the session ends here with its token (tellStop), rather than keep a credential
 * alive for a machine that's gone. A codespace its person stopped isn't started for it: its queue ends the
 * session there at once, with the wake it held, and what it hadn't pushed stays on that codespace's disk.
 */
function leaveLost(
  context: Account.Context,
  from: Session.Val,
  now: number,
): void {
  // By nobody: whoever started it elsewhere, or woke it, didn't end it, and neither its page nor its
  // computer's terminal says they did (stoppedEnd).
  SessionSql.move(context.sql, from, "stopping", now, {
    stopsBy: now + LOST_STOP_MS,
  });
  QueueSql.enqueue(
    context.sql,
    { type: "session/stop", session: from.id },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

/**
 * In the transaction that starts an agent on `runner`: where it ran last, if that's another machine githost runs, has
 * its folder still, and what it hadn't pushed is saved from there while it goes on (githost#780). One still stopping
 * there is asked about once it has ended (sessionMoved). On `runner`, its folder is what it works in again.
 */
function leaveFolder(
  context: Account.Context,
  runner: string,
  now: number,
): void {
  const { sql, entity } = context;
  const last = SessionSql.selectNewestOnRunner(sql, entity.accountId);
  SessionSql.clearLeft(sql, entity.accountId, runner);
  if (last === undefined || last.runner === runner || !isGithosts(last.place))
    return;
  SessionSql.markLeft(sql, last, now);
  if (last.state === "ended")
    askFolder(context, { ...last, leftAt: now }, undefined, now);
}

/**
 * In the transaction that undoes a start on `runner`: the agent never went back there, so what it had left there, if it
 * ran somewhere else since, is still to be asked for (leaveFolder).
 */
function leaveAgain(
  context: Account.Context,
  runner: string,
  now: number,
): void {
  const { sql, entity } = context;
  const last = SessionSql.selectLastRan(sql, entity.accountId);
  const there = SessionSql.selectLastRanOn(sql, entity.accountId, runner);
  if (there === undefined || last?.runner === runner) return;
  if (!isGithosts(there.place)) return;
  SessionSql.markLeft(sql, there, now);
  askLeft(context, there, now);
}

/** A machine githost runs, whose agents' folders it keeps: its own, or a person's codespace. */
const isGithosts = (place: Session.Val["place"]): boolean =>
  place === "githost" || place === "codespace";

/**
 * What an agent started somewhere else is told of what it left in `from`: that it's saved now, or when its codespace
 * next starts (leaveFolder). Undefined where its end saved it, or it's on a computer. `resting`: it was asleep in a
 * codespace its person stopped (leaveLost).
 */
const savesOf = (
  from: Session.Val,
  resting: boolean,
): "now" | "next-start" | undefined => {
  if (!isGithosts(from.place) || !(resting || leftUnsaved(from)))
    return undefined;
  return from.place === "githost" ? "now" : "next-start";
};

/** The most branches a start's job names, as its queue takes them (runner-queue-parse.ts). */
const MAX_SAVED_TOLD = 10;

/** The branches its session's end there saved work on; undefined for none. */
function savedOf(
  from: Session.Val,
): readonly { readonly repo: string; readonly ref: string }[] | undefined {
  const saved = (from.kept ?? []).flatMap((k) =>
    k.result === null && k.ref !== null
      ? [{ repo: k.repository ?? k.repo, ref: k.ref }]
      : [],
  );
  return saved.length === 0 ? undefined : saved.slice(0, MAX_SAVED_TOLD);
}

/** 409: started with something new to do, on a computer that has only just gone offline. */
function waitsFirst(
  access: Account.ContextAccess,
  lost: Session.Val,
): HttpError {
  const computer = computerFor(access, lost);
  return new HttpError({
    status: 409,
    type: "waits-for-computer",
    message:
      `It's asleep on ${computer}, which has only just gone offline, and waits up to 15 minutes for it before it ` +
      "starts anywhere else. To start it now, name where in `runner`, or send `wait` false",
  });
}

const busy = (): HttpError =>
  new HttpError({
    status: 409,
    type: "busy",
    message: "This agent has a live session: stop or renew it",
  });

/**
 * The owner's pick of a runner for this agent's start (1 call): the one named, its container, or one
 * of the owner's computers that `by` may start agents on; 422, with what to do about it, when there's
 * none, or the one named won't take `by`. An agent that runs on a computer or else on githost goes there
 * when the computer is off or full, as the computer's own queue says (2 calls more), or can't start any agent
 * now. One whose conversation is there waits for it unless it's off, since anywhere else it would begin a new one.
 * So does any while somebody is signing in to Claude there, which is usually over in minutes (githost#639).
 * For a codespace asleep, whether a limit keeps it so is asked of its owner's Tenant (1 call more).
 */
async function pickRunner(
  access: Account.ContextAccess,
  agent: Account.BotDef,
  by: { readonly id: number; readonly login: string },
  ask: {
    readonly runner: string | null;
    readonly renews: boolean;
    readonly resumes: string | null;
    readonly asked: boolean;
    /** It's to leave the codespace its session is asleep in, which only one its person stopped lets it. */
    readonly leaves?: boolean;
    /** It's asleep at `runner` and the start named nowhere: only while the place chosen for it still allows that. */
    readonly stays?: boolean;
    /** What asked for the start, to wait at the owner when there's nowhere. */
    readonly start?: WaitingStart.Start | undefined;
    /** What a start by hand asked, kept here while it waits. */
    readonly waits?: WaitingStart.Asked | undefined;
    /** The goal it starts on, whose repository may decide which Claude credential it has. */
    readonly goal: Session.Goal | null;
  },
): Promise<{
  readonly id: string;
  readonly container: Runner.Container | null;
  /** Why it's on githost rather than on the computer it runs on first, or on another computer than its conversation's. */
  readonly overflowed?: Session.Overflow;
  /** Why it can't run there yet. */
  readonly waits?: Session.StartWaits;
  readonly on: Session.On;
  /** The codespace its conversation is in, where its person had stopped it (Runner.Pick). */
  readonly stoppedIn: string | undefined;
}> {
  const { waits: asked, goal, ...pick } = ask;
  const { runner } = ask;
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["auth"],
    acting: { for: agent.accountId },
    rid: access.rid,
  });
  const owner = { AccountDomain: context.env.AccountDomain, token };
  const works: Runner.Works = {
    goal: worksFor(context.sql, agent.accountId, goal),
    chain: AgentsSql.selectTree(context.sql, agent.accountId)?.chain ?? [],
  };
  const picked = await RunnerClient.pickRunner(
    owner,
    { accountId: agent.ownerId },
    {
      agentId: agent.accountId,
      by: by.id,
      ...pick,
      ran: lastRan(access).ran,
      works,
    },
  );
  if (!picked.picked) {
    if (picked.why === "live")
      throw ask.stays === true ? startsWhereItIs(agent.login) : busy();
    const refused = PickRefused.refused(
      picked,
      agent.login,
      by.login,
      runner,
      picked.signInAt,
    );
    if (ask.start === undefined) throw refused;
    if (picked.startWaits !== true) {
      // Its owner forgot what waited of this kind: this one had taken its place there.
      WaitingStartSql.endKindHere(context.sql, ask.start.kind, ask.start.at);
      throw refused;
    }
    requireWaitsStill(context, agent, ask.start);
    // Tried again, it's here already, or was called off while its owner looked.
    if (ask.start.waited === undefined)
      WaitingStartSql.putHere(context.sql, ask.start, asked);
    const { status, type, message } = refused;
    throw new StartWaits({ status, type, message });
  }
  // Its owner has forgotten what waited, as it found this place. One by hand tried again keeps what it asked until
  // it has started (startAsked): a try that dies on the way is made again from it.
  if (ask.start?.kind !== "asked-start" || ask.start.waited === undefined)
    WaitingStartSql.endHere(context.sql, null, null);
  const { id, container, stoppedIn } = picked;
  const at = { id, container, stoppedIn };
  // On another computer than its conversation's, which is offline, or back on githost, its computer
  // removed: said on the session as a start on githost for want of a computer is (githost#237).
  const moved = picked.moved === undefined ? {} : { overflowed: picked.moved };
  const onGithost: Session.On = { kind: "githost", name: null, others: [] };
  if (container !== null) return { ...at, on: onGithost, ...moved };
  const codespace = picked.kind === "codespace";
  const on: Session.On = {
    kind: codespace ? "codespace" : "computer",
    // Which codespace, and how it stands, is its person's alone to hear (program#474): one test for all of it.
    ...(codespace && by.id !== agent.ownerId
      ? { name: null }
      : {
          name: picked.name,
          ...(picked.codespace === undefined
            ? {}
            : {
                codespace: {
                  ...picked.codespace,
                  asleep: picked.asleep === true,
                },
              }),
        }),
    others: (picked.others ?? []).map(({ name, kind }) => ({
      name,
      kind: kind === "codespace" ? ("codespace" as const) : "computer",
    })),
  };
  if (picked.overflows === true) {
    const short = await shortOf(access, id);
    if (short === undefined) return { ...at, on, ...moved };
    const there = await RunnerClient.pickRunner(
      owner,
      { accountId: agent.ownerId },
      {
        agentId: agent.accountId,
        by: by.id,
        runner: Runner.CONTAINER_RUNNER,
        works,
      },
    );
    // No credential kept for it: it waits for the computer.
    if (!there.picked) return { ...at, waits: short, on };
    // Its conversation is there, and moving would cost it that: it waits, and a start that names githost goes now.
    if (short === "signing-in" || (short !== "offline" && ask.resumes === id))
      return {
        ...at,
        waits: short,
        on: {
          ...on,
          others: [...on.others, { name: "githost", kind: "githost" }],
        },
      };
    return {
      id: there.id,
      container: there.container,
      stoppedIn,
      overflowed: short,
      on: onGithost,
    };
  }
  // Asleep, a limit for the month keeps it so, and what its person would do there waits for that (githost#163).
  if (
    picked.asleep === true &&
    picked.waits !== "stopped" &&
    (await MachineLimitOps.isReached(context, agent.ownerId, access.rid))
  )
    return { ...at, waits: "limit", on, ...moved };
  // In its person's codespaces, what it waits for there; one asleep is waking for it, not off.
  if (picked.waits !== undefined)
    return { ...at, waits: picked.waits, on, ...moved };
  if (picked.wakes !== undefined) return { ...at, on, ...moved };
  // A codespace that's up is within reach, whatever its runner's record last heard: only one asleep has to wake.
  if (codespace ? picked.asleep === true : !picked.online)
    return { ...at, waits: "offline", on };
  if (picked.cannotStart !== null)
    return { ...at, waits: picked.cannotStart, on };
  return picked.live >= picked.capacity
    ? { ...at, waits: "full", on }
    : { ...at, on, ...moved };
}

/**
 * The computer its live session is on, while that's offline, as the computer's queue says (1 call). Asked of one at
 * work or between turns too: it's put to sleep only once its computer has been gone for five minutes (repo's
 * link-actor.ts), and until then what's written to it isn't read either (githost#926).
 */
async function offlineOf(
  access: Account.ContextAccess,
  open: Session.Val | undefined,
): Promise<Session.Offline | null> {
  if (
    (open?.state !== "asleep" && open?.state !== "running") ||
    !runsOnComputer(open)
  )
    return null;
  const gone = await computerGone(access, open);
  return gone === null
    ? null
    : {
        account: open.runnerOwnerId,
        computer: mayName(access, open.runnerOwnerId) ? gone.name : null,
        since: gone.at,
      };
}

/** Whether it's on somebody's computer, under `githost-runner`: a computer can go away without a word. */
const runsOnComputer = (s: Session.Val): boolean =>
  s.place === "computer" && !Machine.onMachine(s.runner);

/** What its computer is called and when it left, while it's offline, as its queue says (1 call); null too when that can't be read. */
async function computerGone(
  access: RunnerAccess,
  session: Session.Val,
): Promise<RunnerQueue.Placement["gone"]> {
  try {
    const queue = await runnerQueueAccess(access, "session");
    const { online, gone } = await RunnerQueueClient.placement(queue, {
      runnerId: session.runner,
    });
    return online ? null : gone;
  } catch (error) {
    // Whoever asks goes on without it: a page is read, and a session nothing takes for is marked.
    console.error(
      failureLine("session: whether its computer is online", error),
    );
    return null;
  }
}

/** Why a computer can't take a start now, as its own queue says (1 call); undefined when it can. */
async function shortOf(
  access: Account.ContextAccess,
  runnerId: string,
): Promise<Session.Short | undefined> {
  const queue = await runnerQueueAccess(access, "session");
  const now = await RunnerQueueClient.placement(queue, { runnerId });
  if (!now.online) return "offline";
  if (now.cannotStart !== null) return now.cannotStart;
  return now.room === 0 ? "full" : undefined;
}

/**
 * PUT /stop: stop the agent, with a session or without one (DELETE /session is the same for one that
 * has a session, 404 without). The stop is recorded (StopOps.putStop), so from its next request every
 * token of the agent's own may save its work and nothing else, until it's started again
 * (startSession) or its stop is lifted (liftStop).
 *
 * Its session is stopping, which keeps its runner's tokens good until the runner answers (an hour
 * at most), so its work is pushed home; asked again past that hour, it's ended here. The grant
 * version goes up and reaches the home Tenant first (1), so seals minted before the stop are
 * refused; then the runner's stop job (1), queued again when it's
 * asked again, since the first may never have reached the runner. A runner with nothing
 * to stop ends it here; any other refusal is said, and the session stays stopping. A delivery that
 * failed is queued, and said (503) after the job is queued. A retired agent is refused (422). The
 * agents it made stay its own: a lift gives it back whole (retiring is what passes them up).
 */
async function stopAgent(
  access: Account.ContextAccess,
  params: SessionStopParams,
): Promise<Session.Stopped> {
  const { now } = params;
  const by = await StopOps.standingOf(access);
  const { context } = access;
  const agent = refreshAgent(context);
  // Its session was stopped as it was retired, and its runs were left to finish: "stopped" would say
  // they're cut off.
  if (agent.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "revoked",
      message:
        "This agent is retired, so there's nothing to stop. CI runs it started before that finish; to cut them off from githost, revoke it, and to end one, cancel it",
    });
  const open = SessionSql.selectOpen(context.sql, agent.accountId);
  // Past the hour (its tokens are done), it's ended here, as when the runner has nothing to stop.
  const overdue = open !== undefined && Session.isOverdue(open, now);
  access.admitted.reason ??= reasonOf(params.why);
  const changed = AuditActs.byCaller(access, now, () => {
    const stopped = StopOps.putStop(context, by, params.why, now);
    const stopping = open !== undefined && open.state !== "stopping";
    // A person's stop is the reason from here on, and a restore doesn't lift it.
    const last = open ?? SessionSql.selectNewest(context.sql, agent.accountId);
    if (last !== undefined) RepoStandsSql.letGo(context.sql, last.id);
    if (stopping) askToStop(context, open, by, now, now + STOP_AGAIN_MS);
    if (stopped || stopping) AgentsOps.bumpVersion(context, now);
    if (overdue) endOverdue(context, open, now);
    recompact(context);
    return stopped || stopping;
  });
  const delivered = changed
    ? await StreamOps.deliverNow(context, access.rid)
    : "done";
  if (open !== undefined && !overdue) await tellStopNow(access, open, by.login);
  if (delivered === "failed") throw undelivered("The agent is stopped");
  // Whose stop stands: this one, or one above it made before.
  const stopped = StopOps.homeFactOf(context) ?? {
    at: now,
    by: by.login,
    why: params.why,
    top: null,
  };
  const last =
    open === undefined ? undefined : SessionSql.select(context.sql, open);
  return {
    stopped,
    session: last === undefined ? null : { id: last.id, state: last.state },
  };
}

/** What a retired agent's page says once its codespace went with work still to save there. */
const GONE_UNSAVED_WHY =
  "retired; its codespace was deleted before what it hadn't pushed was saved";

/** And once that codespace has started, and the agent's folder wasn't in it. */
const NOT_THERE_WHY =
  "retired; its folder wasn't in its codespace any more when that next started";

const SAVES_LATER_WHY =
  "retired; what it hadn't pushed is saved when its codespace next starts";

/** Whether `session` is a retired agent's in a person's codespace, whose disk keeps its work until it's saved. */
const savesThere = (context: Account.Context, session: Session.Val): boolean =>
  context.entity.type === "Bot" &&
  context.entity.retiredAt !== null &&
  context.entity.revokedAt === null &&
  session.place === "codespace";

const UNSAVED_WHY =
  "retired; its machine didn't say it saved what it hadn't pushed";

/** Why it isn't on githost, as the agent's page says it: "It wasn't pushed: …" (web's left-words.ts). */
const UNANSWERED_WHY = "its machine didn't answer";

const SAVING_WHY = "retired; what it hadn't pushed is being saved";

/**
 * Whether something `last` had may never have been pushed, and can still be saved: it ran, its end named nothing it
 * saved, a failure, or a file another try may read, and its codespace wasn't deleted.
 */
const leftUnsaved = (last: Session.Val): boolean =>
  last.state === "ended" &&
  last.deletedWith === null &&
  last.nativeId !== null &&
  (last.kept === null ||
    last.kept.some((k) => k.result === "failed" || k.again === true));

/** In the caller's transaction: what a session left on githost's own machine is saved, or won't be (askFolder). */
function endSaving(
  context: Account.Context,
  session: Session.Ref,
  why: string | null,
  now: number,
): void {
  SessionSql.clearRetiredWork(context.sql, session, why);
  endSeals(context, now);
}

const OVERDUE_WHY =
  "stopped; its runner didn't finish stopping within the hour";

/** A session left on a computer that's gone, which didn't come back to stop it within a day (leaveLost). */
const LOST_OVERDUE_WHY =
  "stopped; its computer didn't come back within a day to push what it hadn't pushed";

/** End a session its runner didn't finish stopping in its hour, or its day. Call it in a transaction. */
function endOverdue(
  context: Account.Context,
  session: Session.Val,
  now: number,
): void {
  if (savesThere(context, session)) {
    // Its codespace is asleep: nothing runs, and what it hadn't pushed is on that disk until the next start.
    SessionSql.move(context.sql, session, "ended", now, {
      why: SAVES_LATER_WHY,
      cause: "retired",
    });
    SessionSql.setRetiredWork(context.sql, session, "later", SAVES_LATER_WHY);
  } else {
    const why = session.stopsBy === null ? OVERDUE_WHY : LOST_OVERDUE_WHY;
    SessionSql.move(context.sql, session, "ended", now, {
      why,
      cause: "stop-unconfirmed",
    });
    askLeft(context, session, now);
    // One it left has an hour of its own to be saved in (askFolder), which says so if nothing answers then either.
    if (session.leftAt === null) noteUnanswered(context, session, now);
  }
  recompact(context);
  TranscriptOps.sessionEnded(context, session.id, now);
  endSeals(context, now);
}

/**
 * In the caller's transaction: nothing answered a retired agent's retire on githost's own machine in its hour, so its
 * folder is there still, and nobody knows what was saved. Its page says so, and its machine is asked again a day on, as
 * for any it couldn't save. A late answer still settles it (noteSaved).
 */
function noteUnanswered(
  context: Account.Context,
  session: Session.Val,
  now: number,
): void {
  const { entity, sql } = context;
  if (
    entity.type !== "Bot" ||
    entity.retiredAt === null ||
    session.place !== "githost" ||
    !SessionSql.everRan(sql, session.accountId)
  )
    return;
  if (LeftOps.note(context, session.runner, null, UNANSWERED_WHY, "unsaved"))
    askSaved(context, session, now + SAVE_AGAIN_MS);
}

/**
 * A session just ended. A retired agent stood at its home only so this session could save its
 * work, so now its home hears it has ended, from the agent's queue. Call it in the
 * transaction that ends the session.
 */
function endSeals(context: Account.Context, now: number): void {
  const { entity } = context;
  if (entity.type !== "Bot" || entity.retiredAt === null) return;
  if (AgentsOps.bumpVersion(context, now))
    StreamOps.scheduleDelivery(context, now, 0);
}

/** PUT /stop's: when, and why in the suspender's words. */
interface SessionStopParams {
  readonly now: number;
  /** In the stopper's words: '' when they gave none. */
  readonly why: string;
}

/**
 * DELETE /session: end the agent's open session, and only that (404 `no-session` without one). Its
 * runner pushes what's unpushed and ends it (the stop job, 1), as a suspension's does; past its hour
 * it's ended here. The agent isn't suspended: its other tokens, wherever it runs, go on as before,
 * and the agents it made stay its own. Whoever may suspend it may (StopOps.standingOf). A retired
 * agent is refused (422), as a suspension is.
 *
 * `remoteControlOff`: its Remote Control goes off in the same write, by a person (requireMaySetRemoteControl). Ending
 * the session alone leaves it on, and the agent's next start is given the person's Claude login again. With no open
 * session that's all it does.
 *
 * `unbegun`: only a start nothing has taken yet (409 `begun` once something has), so that calling one off as its
 * computer comes back never ends what has begun (githost/githost#1156).
 */
async function endSession(
  access: Account.ContextAccess,
  now: number,
  { remoteControlOff = false, unbegun = false } = {},
): Promise<void> {
  const by = await StopOps.standingOf(access);
  if (remoteControlOff) requireMaySetRemoteControl(access, by, false);
  const { context } = access;
  const agent = refreshAgent(context);
  requireNotRetired(agent);
  const open = SessionSql.selectOpen(context.sql, agent.accountId);
  if (open === undefined) {
    if (!remoteControlOff) throw noSession();
    AuditActs.byCaller(access, now, () => {
      SessionSql.setRemoteControl(context.sql, agent.accountId, undefined);
    });
    return;
  }
  if (unbegun && open.state !== "starting")
    throw new HttpError({
      status: 409,
      type: "begun",
      message: "It isn't waiting to start anymore",
    });
  const overdue = Session.isOverdue(open, now);
  const changed = AuditActs.byCaller(access, now, () => {
    if (remoteControlOff)
      SessionSql.setRemoteControl(context.sql, agent.accountId, undefined);
    const stopping = open.state !== "stopping";
    if (stopping) askToStop(context, open, by, now, now + STOP_AGAIN_MS);
    // Ending with its repository, or kept asleep by it, and now by someone's own word: a restore doesn't bring it back.
    RepoStandsSql.letGo(context.sql, open.id);
    if (overdue) endOverdue(context, open, now);
    recompact(context);
    return stopping || overdue;
  });
  // Its owner's list hears the session's state (1); a failure stays queued, and the end stands.
  if (changed) await StreamOps.deliverNow(context, access.rid);
  if (!overdue) await tellStopNow(access, open, by.login);
}

/** PUT /stop's body: none, or `{why}` (a string of at most Stop.MAX_WHY characters, or null). */
function parseStopBody(body: unknown): { readonly why: string } {
  if (body === null) return { why: "" };
  if (!Session.isRecord(body)) throw invalid("Expected an object");
  const { why } = body;
  if (why === undefined || why === null) return { why: "" };
  if (typeof why !== "string" || why.length > Stop.MAX_WHY)
    throw invalid(
      "why: at most " + String(Stop.MAX_WHY) + " characters, or null",
    );
  return { why: why.trim() };
}

const undelivered = (saved: string): HttpError =>
  new HttpError({
    status: 503,
    type: "grant-undelivered",
    message:
      saved +
      ". It can do nothing until this reaches its home, which is queued; we're retrying",
  });

/**
 * DELETE /stop: let a stopped agent work again without starting a session, as one working outside
 * githost on its own token does. Whoever may start it again may (StopOps.requireMayLift). Its home
 * hears before this answers (1). A stop it's under with the agents around it is lifted from it alone.
 * Nothing when it isn't stopped. A retired agent's stays (422): it's
 * what keeps its last session to saving its work.
 */
async function liftStop(
  access: Account.ContextAccess,
  now: number,
): Promise<void> {
  const { context } = access;
  const held = StopOps.marksOf(context);
  const by = await StopOps.standingOf(access);
  if (held.length === 0) return;
  const lifted = AuditActs.byCaller(access, now, () => {
    requireNotRetired(refreshAgent(context));
    StopOps.requireSameStops(context, held);
    // Its own, and each it's under with the agents around it, which stay stopped: all or none.
    const trees = StopSql.selectTrees(context.sql, context.entity.accountId);
    for (const mark of StopOps.marksOf(context))
      StopOps.requireMayLift(context, by, mark);
    const roots = trees.map((t) => t.root.id);
    for (const root of roots) StopOps.liftTree(context, root);
    const lifted = StopOps.lift(context, "") || roots.length > 0;
    if (roots.length > 0) StopOps.tellRoots(context, roots);
    if (lifted) {
      AgentsOps.bumpVersion(context, now);
      // Its run didn't move, and a message to it needn't wait any more.
      recompact(context);
    }
    return lifted;
  });
  if (lifted && (await StreamOps.deliverNow(context, access.rid)) === "failed")
    throw undelivered("The stop is lifted");
}

function requireNotRetired(agent: Account.Val): void {
  if (agent.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "revoked",
      message: "This agent is retired",
    });
}

/** A RunnerQueue's refusals of a stop that say there's nothing there to stop. */
const NOTHING_TO_STOP: ReadonlySet<string> = new Set([
  "no-session",
  "ended",
  // The runner was removed, or is another owner's now: no job reaches it.
  "revoked",
  "wrong-owner",
]);

/** The agent's own object, and the request it acts in: what a call to its runner's queue needs. */
type RunnerAccess = Pick<Account.ContextAccess, "context" | "rid">;

/**
 * Queue the stop of `open` on its runner (1), which keeps one waiting; nothing there to stop ends it.
 * A retired agent's is a retire: the runner ends it the same way, then reclaims the agent's folder
 * once its work is kept. `by`: the login of who stopped it, undefined when githost did.
 */
async function queueStop(
  access: RunnerAccess,
  open: Session.Val,
  by: string | undefined,
): Promise<void> {
  const { context } = access;
  // On a person's own machine there's no runner to tell: it's over here, and the stop that stands
  // refuses what its plugin asks of githost from now on.
  if (Machine.onMachine(open.runner)) {
    const ended = by !== undefined && StopOps.markOf(context) === undefined;
    context.storage.transactionSync(() =>
      OnMachineOps.endMachineSession(
        context,
        open,
        ended ? OnMachineOps.ENDED_BY_HAND : "stopped",
        Date.now(),
        "stopped",
      ),
    );
    return;
  }
  const agent = refreshAgent(context);
  try {
    const queue = await runnerQueueAccess(access, "session");
    await RunnerQueueClient.enqueue(
      queue,
      { runnerId: open.runner },
      {
        spec: {
          kind: agent.retiredAt === null ? "stop" : "retire",
          agent: jobAgentOf(context, agent),
          session: open.id,
          by,
          // Nobody stopped it: it went on somewhere else while this computer was offline (leaveLost).
          ...(TellingOps.movedOffComputer(open) === undefined
            ? {}
            : { moved: true as const }),
        },
        agentId: agent.accountId,
        ownerId: agent.ownerId,
      },
    );
  } catch (error) {
    if (
      !(error instanceof HttpError) ||
      error.status !== 409 ||
      !NOTHING_TO_STOP.has(error.type ?? "")
    )
      throw error;
    // The runner has no live session to stop (it ended there, or the runner is gone): it's over.
    const now = Date.now();
    context.storage.transactionSync(() => {
      const ended = SessionSql.move(context.sql, open, "ended", now, {
        ...stoppedEnd(context, open, {
          why:
            "stopped; the runner had nothing to stop (" +
            (error.type ?? "refused") +
            ")",
          cause: "stopped",
        }),
      });
      recompact(context);
      TranscriptOps.sessionEnded(context, open.id, now);
      // Retired while its runner was asked for a stop, which asks nothing of its folder.
      const since =
        agent.retiredAt === null && refreshAgent(context).retiredAt !== null;
      if (ended !== undefined && since) askEnded(context, ended, now);
      endSeals(context, now);
    });
  }
}

/**
 * The agent is revoked or retired, or its creator left its organization (stopCreatorLeft): its open
 * session is stopping, and its runner is told from
 * the agent's queue (session/stop), so it stops working and spending there too. Whether the agent may
 * still save its work is its token's (Session.mayHoldToken): a retired one's may, a revoked one's
 * not. Call it in the transaction that ends the account, or that puts a renewed session back after
 * one did (undo). True when it has an open session.
 */
function stopEnded(
  context: Account.Context,
  by: {
    readonly id: number | undefined;
    readonly login: string | undefined;
  },
  now: number,
): boolean {
  const open = SessionSql.selectOpen(context.sql, context.entity.accountId);
  if (open === undefined) return false;
  if (open.state === "stopping") queueTellStop(context, open.id, by.login, now);
  else askToStop(context, open, by, now, now);
  recompact(context);
  return true;
}

/**
 * Tell its runner of a stop that's saved, on the request's own call (1). Never throws: the agent's queue tells the
 * runner again until the session has ended (askToStop), so the stop stands, and the answer says it's stopping
 * (githost#858).
 */
async function tellStopNow(
  access: RunnerAccess,
  open: Session.Val,
  by: string | undefined,
): Promise<void> {
  try {
    await queueStop(access, open, by);
  } catch (error) {
    console.error(
      failureLine(`session: telling its runner to stop ${open.id}`, error),
    );
  }
}

/** How long after a stop its runner is told again from the agent's queue, in case the stop's own call never got there. */
const STOP_AGAIN_MS = 30_000;

/** Have the agent's queue tell a session's runner to stop it (session/stop), at `at`. */
function queueTellStop(
  context: Account.Context,
  session: string,
  by: string | undefined,
  at: number,
): void {
  QueueSql.enqueue(
    context.sql,
    { type: "session/stop", session, by },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: at },
  );
}

/**
 * The agent's open session is asked to stop, by somebody or something that ends the agent's work: every such end moves
 * it here. Its runner is told from the agent's queue at `tellAt`, in the same transaction, so a stop that's recorded
 * always reaches the runner; a caller that tells it at once (queueStop) gives a later time.
 *
 * The session it renewed may be running still, since a runner ends that one only as it begins the renewal, which it may
 * not have heard of, or may refuse. So that one's runner is told to stop it too, and a renewal refused later doesn't
 * put it back (sessionMoved). Call it in the transaction of the end.
 */
function askToStop(
  context: Account.Context,
  open: Session.Val,
  by: {
    readonly id: number | undefined;
    readonly login: string | undefined;
  },
  now: number,
  tellAt: number,
): void {
  const { sql } = context;
  SessionSql.move(sql, open, "stopping", now, { by: by.id });
  // Before its own: a retire's first job saves the folder and lets it go, and that's this one's work.
  let { renews } = open;
  while (renews !== null) {
    const before = SessionSql.select(sql, {
      accountId: open.accountId,
      id: renews,
    });
    if (before?.state !== "stopping") break;
    queueTellStop(context, before.id, by.login, now);
    ({ renews } = before);
  }
  queueTellStop(context, open.id, by.login, tellAt);
}

/** A runner, and whether the person taking the agent over may start agents there: asked before the change (takesPerson). */
interface TakesPerson {
  readonly runner: string;
  /** Not to be told apart from no, where its owner didn't answer. */
  readonly takes: boolean;
  readonly name: string | undefined;
}

/**
 * Before the agent answers to the person at the top of `chain`: whether the computer it's at work on takes them, as
 * its owner says (1 call, Runner.mayStartOn). Undefined, and nothing asked, where that person is at the top already, or
 * the agent isn't at work on a runner of somebody's. No answer is a no: the agent stops, which a message undoes.
 */
async function takesPerson(
  access: RunnerAccess,
  chain: readonly number[],
): Promise<TakesPerson | undefined> {
  const { context, rid } = access;
  const { sql, entity } = context;
  const person = chain.at(-1);
  if (
    entity.type !== "Bot" ||
    person === undefined ||
    person === chainOf(context).at(-1)
  )
    return undefined;
  const open = SessionSql.selectOpen(sql, entity.accountId);
  if (open === undefined || !onSomebodys(open)) return undefined;
  const { runner } = open;
  try {
    const { takes, name } = await RunnerClient.takes(
      {
        AccountDomain: context.env.AccountDomain,
        token: await signService({
          keys: context.env.SERVICE_KEYS,
          purpose: "session",
          aud: ["auth"],
          acting: { for: entity.accountId },
          rid,
        }),
      },
      { accountId: entity.ownerId },
      runner,
      person,
    );
    return { runner, takes, name };
  } catch (error) {
    console.error(
      failureLine(
        `session: whether a computer takes a person ${runner}`,
        error,
      ),
    );
    return { runner, takes: false, name: undefined };
  }
}

/**
 * At work on a computer somebody added, or in their codespace, or about to be: a wake asked of it since it slept may
 * wait there still, past the check that would begin it afresh. Not githost's own machine, nor a window with no runner.
 */
const onSomebodys = (open: Session.Val): boolean =>
  open.place !== "githost" &&
  !Machine.onMachine(open.runner) &&
  (open.state !== "asleep" || awakeSince(open) !== Infinity);

/** What came of an agent's session as another person took it over (handOver). */
interface HandedOver {
  /** Whose Claude sign-in it ran on under Remote Control, off now. */
  readonly loginOf: number | undefined;
  /** It had a session, which stopped, wherever it was. */
  readonly stopped: boolean;
  /** It was stopped on a computer: the computer's name, where it's known, and why, where it's one of these. */
  readonly stoppedOn:
    | {
        readonly name: string | undefined;
        /** `not-theirs`: its owner said it doesn't take the new person. `window`: it was in Claude Code there, with no runner. */
        readonly why: "not-theirs" | "window" | undefined;
      }
    | undefined;
}

/**
 * The agent may answer to another person now, by its chain as it's just been written; `was` headed it before.
 *
 * Remote Control somebody else turned on goes off, since its sessions run on their Claude sign-in, and one running on
 * it is stopping (stopEnded), so nobody new tells it anything more. One asleep holds no sign-in, and wakes without it.
 * The machine itself opens for nobody but them until its next start (the engine's SECRETS_OF).
 *
 * At work on a computer, it runs commands there as whoever's computer it is, so it's stopped too unless `there` says
 * the new person may start agents on that same computer. Asleep there, its next wake begins it afresh as the new
 * person (renewTakenOver), which the same rule refuses.
 *
 * Open in Claude Code on somebody else's computer with no runner, asleep or not, it ends too: the token it's connected
 * by has just ended (CredentialOps.endTakenOver), so its window can't say so. Its Inbox closes what it listens by.
 *
 * Call it in the transaction of the change.
 */
function handOver(
  context: Account.Context,
  to: {
    /** Who heads the chain it had. */
    readonly was: number | undefined;
    /** Who adopted it, by login; undefined for one below the agent that was adopted. */
    readonly by: string | undefined;
    readonly there: TakesPerson | undefined;
  },
  now: number,
): HandedOver {
  const { sql, entity } = context;
  const person = loginPersonOf(context);
  const remote = SessionSql.selectRemoteControlBy(sql, entity.accountId);
  const loginOf = remote === person ? undefined : remote;
  if (loginOf !== undefined)
    SessionSql.setRemoteControl(sql, entity.accountId, undefined);
  const open = SessionSql.selectOpen(sql, entity.accountId);
  const window =
    open !== undefined && person !== to.was && Machine.onMachine(open.runner)
      ? MachineSql.selectSessionMachine(sql, entity.accountId, open.id)
      : undefined;
  const windowEnds = window !== undefined && window.askedId !== person;
  // What was asked is of the runner it was on then.
  const there = to.there?.runner === open?.runner ? to.there : undefined;
  const refused =
    open !== undefined &&
    person !== to.was &&
    onSomebodys(open) &&
    !(loginOf === undefined && there?.takes === true);
  const stopped =
    open !== undefined &&
    (refused ||
      windowEnds ||
      (loginOf !== undefined &&
        open.place === "githost" &&
        open.state !== "asleep"));
  if (stopped) {
    // By the new person, so a message starts it again as after any stop (goesOnAfter).
    stopEnded(context, { id: person, login: to.by }, now);
  }
  if (windowEnds) {
    QueueSql.enqueue(
      sql,
      { type: "session/asleep", session: window.session, at: now, ended: true },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
    );
    return {
      loginOf,
      stopped,
      stoppedOn: { name: window.name, why: "window" },
    };
  }
  // On the same computer still, for somebody else from now on: its owner hears whom (githost#1037).
  // Forgotten too, so its next session is told again whoever that is for.
  if (open !== undefined && !stopped && person !== to.was) {
    SessionSql.forgetStarter(sql, entity.accountId);
    relist(context);
  }
  return {
    loginOf,
    stopped,
    stoppedOn: refused
      ? {
          name: there?.name,
          why:
            there?.name !== undefined && !there.takes
              ? "not-theirs"
              : undefined,
        }
      : undefined,
  };
}

/**
 * The person at the top of this organization's agent's chain, `memberId`, left the organization (POST
 * /tokens/made-by, from its member-left walk): the organization stops it, as an owner's Stop would.
 * From its next request its tokens may only save its work, and in githost's container its
 * next call to Claude is refused. Its open session is stopping, and its runner is sent the stop from
 * the agent's queue (session/stop). Only an owner lifts it, by starting it again, and an adopt does
 * (StopOps.liftCreatorLeft). Nothing for an agent its person owns, one headed by someone else, or one
 * revoked or retired. Whether its version went up, for the route to deliver. Call it under an act.
 */
function stopCreatorLeft(
  context: Account.Context,
  memberId: number,
  now: number,
): boolean {
  const { entity } = context;
  if (
    entity.type !== "Bot" ||
    entity.revokedAt !== null ||
    entity.retiredAt !== null ||
    entity.ownerId === memberId ||
    chainOf(context).at(-1) !== memberId
  )
    return false;
  const slash = entity.login.indexOf("/");
  const org = {
    id: entity.ownerId,
    login: slash > 0 ? entity.login.slice(0, slash) : entity.login,
  };
  const stopped = StopOps.putStop(
    context,
    { ...org, rank: "owner" },
    Stop.CREATOR_LEFT_WHY,
    now,
  );
  const stopping = stopEnded(context, org, now);
  return (stopped || stopping) && AgentsOps.bumpVersion(context, now);
}

/**
 * The session/stop message, at the agent: tell the session's runner to stop it (1), unless it has
 * ended; past its hour, whoever should hear is found, or told (1). Must not be lost: whatever the failure, it's tried again with backoff while the session is
 * open, since it goes on spending until its runner hears. Told, it looks again when the runner's hour
 * is up, and ends a session still stopping then, telling the runner a last time in case it never
 * heard. Never throws.
 */
async function tellStop(
  context: Account.Context,
  message: {
    readonly session: string;
    readonly by?: string | undefined;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const ref = { accountId: context.entity.accountId, id: message.session };
  const session = SessionSql.select(context.sql, ref);
  if (session === undefined || session.state === "ended") return;
  if (Machine.onMachine(session.runner)) {
    // Its account ended, or its creator left (stopEnded): the machine's session ends here.
    const agent = refreshAgent(context);
    const retired = agent.retiredAt !== null;
    context.storage.transactionSync(() => {
      OnMachineOps.endMachineSession(
        context,
        session,
        retired ? "retired" : agent.revokedAt !== null ? "revoked" : "stopped",
        Date.now(),
        retired ? "retired" : agent.revokedAt !== null ? "revoked" : "stopped",
      );
    });
    return;
  }
  const stillOpen = (): boolean =>
    SessionSql.select(context.sql, ref)?.state === "stopping";
  // Its runner's hour, or the day a session left on a computer that's gone waits for it (leaveLost).
  const endsAt = Session.endsBy(session);
  const overdue = Session.isOverdue(session, Date.now());
  let asked = false;
  try {
    await queueStop({ context, rid: crypto.randomUUID() }, session, message.by);
    asked = true;
    if (!overdue && stillOpen())
      QueueSql.enqueue(
        context.sql,
        { type: "session/stop", session: session.id, by: message.by },
        { priority: Queue.PRIORITY_FOREGROUND, scheduled: endsAt },
      );
    if (!overdue) return;
  } catch (error) {
    console.error(failureLine("session/stop: failed", error));
  }
  if (overdue) {
    const now = Date.now();
    const ended = context.storage.transactionSync(() => {
      if (!stillOpen()) return false;
      endOverdue(context, session, now);
      // Its codespace may not have heard, or may be gone: asked until it answers for the work there.
      if (!asked && savesThere(context, session))
        askSaved(context, session, now);
      // Left on a computer that's gone: its stop still waits there, and githostd keeps the folder when
      // it comes back, but its token has ended, so nothing it hadn't pushed reaches githost. Its person
      // hears where that work is, as a computer's removal says it (githost#245).
      const agent = context.entity;
      if (agent.type === "Bot" && session.stopsBy !== null)
        TellingOps.queueUnsaved(
          context,
          agent,
          TellingOps.lostLeftLine(agent, session),
          now,
        );
      return true;
    });
    if (ended && context.entity.type === "Bot") {
      const access = { context, rid: crypto.randomUUID() };
      if (session.stopsBy === null && !savesThere(context, session))
        await TellingOps.tellStopUnconfirmed(
          access,
          context.entity,
          session.id,
          now,
        );
    }
    return;
  }
  const attempt = message.attempt ?? 0;
  QueueSql.enqueue(
    context.sql,
    {
      type: "session/stop",
      session: message.session,
      by: message.by,
      attempt: attempt + 1,
    },
    {
      priority: Queue.PRIORITY_FOREGROUND,
      scheduled: Date.now() + Session.listedRetryMs(attempt),
      failing: true,
    },
  );
}

/**
 * Retired: each machine that has a folder of the agent's is told from the agent's queue (session/retire), so it saves
 * what's unsaved there and lets the folder go. That's its last session's, and each it left to go on somewhere else
 * (leaveFolder). One still open is retired by its own stop (stopEnded), or once it ends (askLeft). Call it in the
 * retire's transaction. True when one is being saved from githost's own machine: its token then stands again for that,
 * and the agent stands stopped (githost#780).
 */
function reclaimFolders(
  context: Account.Context,
  by: { readonly login: string | undefined },
  now: number,
): boolean {
  const { sql, entity } = context;
  const last = SessionSql.selectNewestOnRunner(sql, entity.accountId);
  const left = SessionSql.selectLeft(sql, entity.accountId);
  const folders = [
    ...(last === undefined ? [] : [last]),
    ...left.filter((s) => s.id !== last?.id),
  ].filter((s) => s.state === "ended");
  // Each is asked, whatever the one before came to.
  return folders
    .map((session) => askFolder(context, session, by.login, now))
    .includes(true);
}

/** In the transaction that ended `ref`: one its agent had left is asked about now. */
function askLeft(
  context: Account.Context,
  ref: Session.Ref,
  now: number,
): void {
  const session = SessionSql.select(context.sql, ref);
  if (session?.state === "ended" && session.leftAt !== null)
    askFolder(context, session, undefined, now);
}

/**
 * In the transaction that ended `session`: an agent retired while it ended, by an earlier stop or by itself, has had
 * nobody asked for its folder. The retire counted on this session's stop to ask (reclaimFolders), and a stop asks
 * nothing of one that has ended (tellStop). Not one that ended as a retire's answer, nor one whose renewal is still open:
 * that one's stop is the retire.
 */
function askEnded(
  context: Account.Context,
  session: Session.Val,
  now: number,
): void {
  const { entity, sql } = context;
  if (
    entity.type === "Bot" &&
    entity.retiredAt !== null &&
    session.stopCause !== "retired" &&
    SessionSql.selectOpen(sql, session.accountId) === undefined
  )
    askFolder(context, session, undefined, now);
}

/**
 * In the caller's transaction: the machine `session` ended on is asked, from the agent's queue (session/retire), for
 * its folder there. A retired agent's is saved and let go. A live agent's, which it left to go on somewhere else, is
 * saved and stays; there's nothing to ask where it was saved as it ended. What a stop while it slept leaves is unsaved
 * (repo's jobs-ops.ts enqueue). True when it's to be saved on githost's own machine, which has an hour for it; in a
 * codespace it waits for that to next start.
 */
function askFolder(
  context: Account.Context,
  session: Session.Val,
  by: string | undefined,
  now: number,
): boolean {
  const { entity, sql } = context;
  if (entity.type !== "Bot") return false;
  const retired = entity.retiredAt !== null;
  const unsaved =
    entity.revokedAt === null &&
    isGithosts(session.place) &&
    leftUnsaved(session);
  if (!retired && !unsaved) return false;
  const saving = unsaved && session.place === "githost";
  if (unsaved)
    SessionSql.setRetiredWork(
      sql,
      session,
      "later",
      retired ? (saving ? SAVING_WHY : SAVES_LATER_WHY) : null,
    );
  if (saving)
    QueueSql.enqueue(
      sql,
      { type: "session/retire", session: session.id, over: true },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: now + Session.LAST_HOUR_MS,
      },
    );
  QueueSql.enqueue(
    sql,
    { type: "session/retire", session: session.id, by },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
  return saving;
}

/**
 * The session/retire message, for an ended session whose machine still has its agent's folder (askFolder): queue a job
 * for it on that session's runner (1), which notes the session again if it has forgotten it. A retired agent's is a
 * retire, which reclaims the folder once its work is kept. A live one's is a save, which leaves the folder; nothing is
 * asked once it's saved, or once the agent works there again (leaveFolder). Tried again with backoff until the job is
 * in or refused for good. Never throws.
 */
async function tellRetire(
  context: Account.Context,
  message: {
    readonly session: string;
    readonly by?: string | undefined;
    readonly over?: boolean | undefined;
    readonly again?: boolean | undefined;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const agent = refreshAgent(context);
  const session = SessionSql.select(context.sql, {
    accountId: agent.accountId,
    id: message.session,
  });
  if (session === undefined) return;
  const retired = agent.retiredAt !== null;
  const waits = session.retiredWork === "later";
  if (!retired && (agent.revokedAt !== null || !waits)) return;
  // Answered since, or deleted by its person: its machine isn't started for nothing.
  if (
    message.again === true &&
    retired &&
    session.place === "githost" &&
    !LeftOps.asksAgain(context)
  )
    return;
  const saving = session.place === "githost" && waits;
  const why = retired ? UNSAVED_WHY : null;
  // It wasn't saved, and nobody goes on asking: a live agent hears it, as it was told it would be.
  const unsaved = (work: "later" | "gone"): void => {
    context.storage.transactionSync(() => {
      if (work === "gone")
        SessionSql.setRetiredWork(
          context.sql,
          session,
          "gone",
          retired ? GONE_UNSAVED_WHY : null,
        );
      else {
        const now = Date.now();
        endSaving(context, session, why, now);
        noteUnanswered(context, session, now);
      }
      if (!retired) TellingOps.queueSaved(context, agent, session, work, null);
    });
  };
  if (message.over === true) {
    // Asked for anew since, by the agent's retire: that has an hour of its own.
    if (saving && !Session.mayHoldToken(agent, session, Date.now()))
      unsaved("later");
    return;
  }
  let done: boolean;
  try {
    const queue = await runnerQueueAccess(
      { context, rid: crypto.randomUUID() },
      "session",
    );
    await RunnerQueueClient.enqueue(
      queue,
      { runnerId: session.runner },
      {
        spec: {
          kind: retired ? "retire" : "save",
          agent: jobAgentOf(context, agent),
          session: session.id,
          by: message.by,
        },
        agentId: agent.accountId,
        ownerId: agent.ownerId,
      },
    );
    done = true;
  } catch (error) {
    done = isFinalRefusal(error);
    // Its codespace is gone, and what was only there with it. Refused for anything else, the work is there still.
    if (done && saving) unsaved("later");
    else if (done && waits) {
      if (error instanceof HttpError && error.type === "revoked")
        unsaved("gone");
      else
        context.storage.transactionSync(() => {
          askSaved(context, session, Date.now() + SAVE_AGAIN_MS);
        });
    }
    const type = error instanceof HttpError ? error.type : undefined;
    // Its machine was deleted, and nothing was left to save there: as it should be.
    const log = type === "revoked" && !waits ? console.info : console.error;
    log(
      done ? "session/retire: refused" : "session/retire: failed",
      agent.accountId,
      session.id,
      session.place,
      type,
      waits ? "its work isn't saved" : "nothing was waiting to be saved",
      error,
    );
  }
  if (done) return;
  const attempt = message.attempt ?? 0;
  context.storage.transactionSync(() => {
    QueueSql.enqueue(
      context.sql,
      {
        type: "session/retire",
        session: message.session,
        by: message.by,
        again: message.again,
        attempt: attempt + 1,
      },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  });
}

/**
 * PUT /session/goal: its live session's goal (and words) set anew, an act recorded as when and by
 * whom. An asleep session is woken to hear it (1), unless its goal was only taken away; a running one
 * reads it at its next turn.
 */
async function setGoal(
  access: Account.ContextAccess,
  body: Session.GoalBody,
  now: number,
): Promise<Session.View> {
  const by = await requireMayRun(access);
  const { context } = access;
  const agent = refreshAgent(context);
  const goalRepo = body.goal === null ? undefined : Session.goalRepo(body.goal);
  if (goalRepo !== undefined) await GoalRepoOps.requireOpens(access, goalRepo);
  // Read after that, or the goal could go to a session that ended meanwhile.
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (live === undefined) throw noSession();
  const after = AuditActs.byCaller(access, now, () =>
    giveGoal(context, live, body, by.id, now),
  );
  if (after === undefined) throw noSession();
  if (!leavesNothing(body)) await wakeIfAsleep(access, after, by);
  return viewFor(access, readingOf(access), after);
}

/** Set the agent's goal, which `live` follows. In the caller's transaction. */
function giveGoal(
  context: Account.Context,
  live: Session.Val,
  body: Session.GoalBody,
  by: number,
  now: number,
): Session.Val | undefined {
  const { accountId } = context.entity;
  // The agent's goal is the record (goal-sql.ts); its session's follows it.
  const held = GoalSql.select(context.sql, accountId);
  const act = { by, now };
  if (body.goal !== null)
    GoalSql.set(
      context.sql,
      accountId,
      Goal.ofSession(body.goal, body.message),
      act,
    );
  else if (held !== undefined && Goal.isHeld(held.state))
    GoalSql.clear(context.sql, accountId, act);
  GoalToldOps.changed(context, now);
  const set = followGoal(context, { ...body, ...act });
  // That it was set, and its version: never the words, which stay where they can be taken out.
  if (set !== undefined)
    AuditSql.entry(context.sql, {
      what: "goal",
      who: { kind: "account", id: accountId },
      on: { kind: "agent", id: accountId },
      before: {
        session: live.id,
        version: live.goalVersion,
        set: live.goal !== null,
      },
      after: {
        session: set.id,
        version: set.goalVersion,
        set: set.goal !== null,
      },
    });
  return set;
}

/** Whether a goal's change gives its agent nothing to do: it has none now, and nobody said anything with it. */
const leavesNothing = (to: Session.GoalBody): boolean =>
  to.goal === null && (to.message ?? "").trim() === "";

/**
 * Whether a turn of its began or ended after `at`, so what was said then should have reached its
 * conversation: the plugin says a goal between turns. One stopped just as that turn ended may not have
 * heard. Not known, no: said twice is better than never.
 */
const heardSince = (session: Session.Val, at: number): boolean =>
  session.doing !== null && session.doing.activitySince > at;

/** What the live session is told of its agent's goal. */
interface GoalFollowed extends Session.GoalBody {
  readonly by: number;
  readonly now: number;
  /** What its line says, where that isn't the goal alone: a call on it. */
  readonly said?: string | undefined;
}

/**
 * The live session's goal follows its agent's: set anew, shown on its owner's list, and a line queued
 * for the agent. The session after, or undefined when none is live. Call it in the change's
 * transaction.
 */
function followGoal(
  context: Account.Context,
  to: GoalFollowed,
): Session.Val | undefined {
  const { accountId } = context.entity;
  const live = SessionSql.selectLive(context.sql, accountId);
  if (live === undefined) return undefined;
  const set = SessionSql.setGoal(context.sql, live, {
    goal: to.goal,
    message: to.message,
    by: to.by,
    now: to.now,
  });
  if (set === undefined) return undefined;
  // Its owner's listing shows what it's on, and what was asked while its start waits: told when either changed.
  if (
    Session.goalKey(set.goal) !== Session.goalKey(live.goal) ||
    set.message !== live.message
  )
    recordNow(context);
  if (to.by !== accountId)
    TellingOps.enqueueLine(context, {
      kind: "goal",
      session: set.id,
      version: set.goalVersion,
      now: to.said ?? Session.goalKey(set.goal),
      was: Session.goalKey(live.goal),
      ...(leavesNothing(to) ? { over: true as const } : {}),
      by: to.by,
      at: to.now,
    });
  return set;
}

/**
 * PUT /session/role: its live session's role set anew, or cleared (null). Set anew, whether the
 * caller may have its guide is asked of its program (2), and the guide is read from the agent's own
 * queue (session/prepare), `pending` until then: its setAt is strictly later than the last, so each
 * recast is said, and an asleep session is woken to hear it (1). Cleared, it's done here.
 */
async function setRole(
  access: Account.ContextAccess,
  body: Session.RoleBody,
  now: number,
): Promise<Session.Started> {
  const by = await requireMayRun(access);
  const { context } = access;
  const agent = refreshAgent(context);
  const accountId = agent.accountId;
  if (SessionSql.selectLive(context.sql, accountId) === undefined)
    throw noSession();
  const role = body.role;
  if (role !== null) {
    // A start still to be prepared is filled in from this role's file: held to what an agent recasting
    // it may start agents on (#236), as well as to what its starter may (its Account, 1). Read for every
    // agent's recast, since a start may begin while the guide is checked.
    const recaster = isAgentId(by.id)
      ? limitOf(await AgentsOps.startsAt(access, by.id))
      : undefined;
    await checkGuide(access, role);
    // After the await: the session live now is the one recast.
    const live = SessionSql.selectLive(context.sql, accountId);
    if (live === undefined) throw noSession();
    context.storage.transactionSync(() => {
      const p = SessionSql.selectPrepare(context.sql, live);
      SessionSql.upsertPrepare(context.sql, live, {
        session: live.id,
        byId: by.id,
        byLogin: by.login,
        byOwner: ownerOfStarter(access, by.id),
        role: { program: role.program, role: role.role },
        job: p?.job,
        recast: { at: now, was: p?.recast?.was ?? live.guide?.role ?? "" },
        limit: narrower(p?.limit, recaster),
        askedAt: now,
        giveUpAt: Math.max(p?.giveUpAt ?? 0, now + PREPARE_MS),
      });
      enqueuePrepare(context, live.id, 0, now);
    });
    return {
      ...viewFor(access, readingOf(access), live),
      pending: pendingOf(context, live),
      again: false,
    };
  }
  const live = SessionSql.selectLive(context.sql, accountId);
  if (live === undefined) throw noSession();
  const after = context.storage.transactionSync(() => {
    // A role still to be read for it isn't, now that it has none.
    const p = SessionSql.selectPrepare(context.sql, live);
    if (p !== undefined)
      if (p.job === undefined) SessionSql.deletePrepare(context.sql, live);
      else
        SessionSql.upsertPrepare(context.sql, live, {
          ...p,
          role: undefined,
          recast: undefined,
        });
    SessionSql.clearGuide(context.sql, live);
    const set = SessionSql.select(context.sql, live);
    if (set !== undefined && by.id !== agent.accountId)
      TellingOps.enqueueLine(context, {
        kind: "role",
        session: set.id,
        role: set.guide?.role ?? null,
        now: set.guide === null ? "" : set.guide.role + "@" + set.guide.commit,
        was: live.guide?.role ?? "",
        by: by.id,
        at: set.guide?.setAt ?? now,
      });
    return set;
  });
  if (after === undefined) throw noSession();
  await wakeIfAsleep(access, after, by);
  return {
    ...viewFor(access, readingOf(access), after),
    pending: pendingOf(context, after),
    again: false,
  };
}

/** What an agent is told whose last turn Claude refused, as somebody presses Wake while its session is up. */
const tryAgain = (login: string, cause: Cause): string =>
  "Your last turn ended on an error before you were done: " +
  (cause === "no-model"
    ? "there was no model by the name you run on"
    : "Claude refused it") +
  ". " +
  login +
  " pressed Wake, so try again, in the same conversation. If something you sent caused it, such as a file or a picture that's too large, go on without it. Say what went wrong to whoever you answer to if it matters to them, and carry on from where you stopped. If you had finished, end your turn.";

/**
 * POST /session/wake: wake its asleep (or running) session now (1), unless nothing is left of its
 * budget. One asleep on a computer that has been offline for LOST_WAIT_MS starts elsewhere instead, where it
 * may (startElsewhere's calls in place of the wake's one); before then it waits, and moves then.
 */
async function wakeSession(
  access: Account.ContextAccess,
  now: number,
): Promise<void> {
  const by = await requireMayRun(access);
  const { context } = access;
  const budget = await BudgetSpendOps.standing(context, access.rid);
  const agent = refreshAgent(context);
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (live === undefined || live.state === "starting") throw noSession();
  requireUnspent(agent, budget);
  // Asleep on a computer that's gone: started elsewhere where it may be, as a delivery's wake does.
  if (lostAsleep(live) !== undefined && now < movesAt(live))
    moveLater(context, live);
  else if (lostAsleep(live) !== undefined) {
    const moved = await startElsewhere(
      access,
      live,
      { by: by.id, from: null, also: null },
      budget,
      now,
    );
    if (moved !== undefined) return;
  }
  // Claude refused its last turn and it's still up: the press begins its next turn where it is, as a message
  // does, so whoever is at its computer keeps their window (githost#915). Its own word to itself, as a timer's is.
  // One that takes no messages can't hear it there: its page offers to start it again (restart).
  const failed = live.failedTurn;
  if (failed !== null) {
    context.storage.transactionSync(() => {
      const told: GoalMessage = {
        type: "goal/message",
        // One for each failure, however often it's pressed.
        id: live.id + failed.at.toString(16).padStart(12, "0"),
        to: agent.accountId,
        from: agent.accountId,
        at: now,
        text: tryAgain(by.login, failed.cause),
      };
      QueueSql.enqueue(context.sql, told, {
        priority: Queue.PRIORITY_FOREGROUND,
      });
    });
    return;
  }
  try {
    await enqueueWake(access, live, by, { asked: true, pressed: true });
  } catch (error) {
    throw refusalOf(error);
  }
}

/**
 * Who may reach the agent's machine: its person owner, or a person in its chain (mayRun without its
 * site-administrator branch), on a full credential; and where it runs on someone's Claude login, only
 * that person (Remote Control's `setBy`, as its link is shown). 404 to anyone else, as if there were no such agent.
 */
/** Who passed the machine rule, and the agent whose machine it is, as requireMachineOpener found them. */
interface MachineOpener {
  readonly principal: Principal;
  readonly agent: ReturnType<typeof refreshAgent>;
}

async function requireMachineOpener(
  access: Account.ContextAccess,
  // Whether a refusal names whose Claude login it runs on (1): a read that only asks may they needn't.
  named = true,
): Promise<MachineOpener> {
  const { context } = access;
  if (context.entity.type !== "Bot") throw notFound();
  const principal = AccountOps.principalOf(access);
  if (principal === undefined || principal.id === context.entity.accountId)
    throw notFound();
  AccountOps.requireFullCredential(access);
  // No agent outside its chain, and no site administrator, who could otherwise read any person's agent's work
  // and use their saved keys through it. One who needs in can stop the agent, or impersonate,
  // both on the record.
  if (
    !AccountOps.isPersonOwner(access) &&
    !(await AccountOps.isChainMember(access, chainOf(context)))
  )
    throw notFound();
  if (principal.kind !== "user")
    throw new HttpError({
      status: 403,
      type: "machine-person-only",
      message: "Only a person opens an agent's machine, from its page",
    });
  const agent = refreshAgent(context);
  await requireLoginPerson(access, agent, principal.id, named);
  return { principal, agent };
}

/**
 * The machine rule for person `personId` named by something other than the caller's own seal: a
 * codespace's tunnel token (tunnel-token.ts), which says whom it was minted for. The same rule as
 * requireMachineOpener, asked now, so a person no longer in the chain, or a machine since put on someone
 * else's Claude login, is refused within the token's life: its person owner, or a person in its chain
 * who is still a member of its organization; never an agent or a site administrator. 404 otherwise.
 * The person stands for this check alone, never as a principal anything else is done or signed as.
 */
async function requireMachineOpenerFor(
  access: ShellRelay.Asking,
  personId: number,
  // As requireMachineOpener's.
  named = true,
): Promise<ReturnType<typeof refreshAgent>> {
  const { context } = access;
  const entity = context.entity;
  if (
    entity.type !== "Bot" ||
    personId === entity.accountId ||
    isAgentId(personId)
  )
    throw notFound();
  const owner = personId === entity.ownerId;
  const inChain =
    !owner &&
    chainOf(context).includes(personId) &&
    (await AccountOps.orgStandingOf(access, entity.ownerId, personId)).member;
  if (!owner && !inChain) throw notFound();
  const agent = refreshAgent(context);
  await requireLoginPerson(access, agent, personId, named);
  return agent;
}

/**
 * As much of the machine rule as this object's own rows say, for `personId` whom it let in: still its owner or in its
 * chain, and not on somebody else's Claude login. Whether they're still in its organization is asked elsewhere.
 */
function mayStillOpen(context: Account.Context, personId: number): boolean {
  const { entity, sql } = context;
  if (entity.type !== "Bot") return false;
  if (personId !== entity.ownerId && !chainOf(context).includes(personId))
    return false;
  const loginOf = SessionSql.selectRemoteControlBy(sql, entity.accountId);
  return loginOf === undefined || loginOf === personId;
}

/**
 * On someone's Claude login, whose file a shell there can read (githost#111): only the person who turned
 * Remote Control on, whose login it runs on, opens the machine. 403 for anyone else, with their name.
 */
async function requireLoginPerson(
  access: Pick<Account.ContextAccess, "context">,
  agent: ReturnType<typeof refreshAgent>,
  personId: number,
  named = true,
): Promise<void> {
  const { context } = access;
  const loginOf = SessionSql.selectRemoteControlBy(
    context.sql,
    agent.accountId,
  );
  if (loginOf === undefined || loginOf === personId) return;
  // Said with their name, as the page says it (1, only on this refusal).
  const login = named
    ? (
        await accountsByIds(context.directory, [loginOf]).catch(() => undefined)
      )?.get(loginOf)?.login
    : undefined;
  throw new HttpError({
    status: 403,
    type: "machine-login-person-only",
    message:
      login === undefined
        ? "It runs on someone's Claude login, so only they can open its codespace"
        : "Runs on " +
          login +
          "'s Claude login, so only " +
          login +
          " can open its codespace",
  });
}

/**
 * POST /machine/wake: wake an asleep agent's machine for a visit, not the agent (program#394, "Wake its
 * machine"): its runner's queue gets an `open` job, which boots its container, restores its folder and
 * serves githostd's door, and starts no session, so nothing of its budget is spent. 202; the page then
 * asks the door until it answers. Only a container runner's: a computer of someone's is theirs to reach.
 */
async function wakeMachine(access: Account.ContextAccess): Promise<void> {
  await wakeFor(access, await requireMachineOpener(access));
}

/** wakeMachine for one who has passed the machine rule already. */
async function wakeFor(
  access: Account.ContextAccess,
  { principal, agent }: MachineOpener,
): Promise<void> {
  const { context } = access;
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  // Already starting (opening its page may have woken it): its machine is on its way, and the page, asking
  // again, says it's starting.
  if (live?.state === "starting") return;
  if (
    live === undefined ||
    live.state === "stopping" ||
    Machine.onMachine(live.runner)
  )
    throw new HttpError({
      status: 409,
      type: "no-machine",
      message: "It has no machine to wake: start it first",
    });
  if (live.state === "running") return;
  await MachineLimitOps.requireRoomToWake(access, agent.ownerId);
  const queue = await runnerQueueAccess(access, "machine");
  try {
    await RunnerQueueClient.enqueue(
      queue,
      { runnerId: live.runner },
      {
        spec: {
          kind: "open",
          agent: jobAgentOf(context, agent),
          session: live.id,
          by: principal.login,
        },
        agentId: agent.accountId,
        ownerId: agent.ownerId,
      },
    );
  } catch (error) {
    throw refusalOf(error);
  }
  context.storage.transactionSync(() => {
    machineStarting(context, Date.now());
  });
}

/**
 * Its machine as of `at`, told by its runner or by what was just asked of it. A transition writes it and
 * tells its home; the same again, or an older word arriving late, writes nothing. The
 * caller's transaction.
 */
function noteMachine(
  context: Account.Context,
  state: MachineState,
  at: number,
  idleMinutes: number | null,
): void {
  const { sql } = context;
  const { accountId } = context.entity;
  let held = SessionSql.selectMachineTold(sql, accountId);
  if (held === undefined) {
    // Nearly always there: a machine is told of only after a start made it.
    SessionSql.ensureState(sql, accountId);
    held = { machine: SessionSql.selectMachine(sql, accountId), told: null };
  }
  const was = held.machine;
  // The same again, or an older word arriving late, changes nothing.
  if (
    (was.since !== null && was.since > at) ||
    (was.state === state && was.idleMinutes === idleMinutes)
  )
    return;
  const said = machineSaid(sql, accountId, {
    ...was,
    state,
    since: at,
    idleMinutes,
  });
  const told = JSON.stringify(said);
  SessionSql.setMachineState(sql, accountId, state, at, idleMinutes, told);
  if (context.entity.type === "Bot" && told !== held.told)
    recordMachine(context, said, Date.now());
}

/**
 * Its machine was asked up: Starting, unless it's up already, or asked for before and still waiting for a
 * place. Its runner says when it answers.
 */
function machineStarting(context: Account.Context, at: number): void {
  const { state, idleMinutes } = SessionSql.selectMachine(
    context.sql,
    context.entity.accountId,
  );
  if (state !== "Available" && state !== "Queued")
    noteMachine(context, "Starting", at, idleMinutes);
}

/**
 * POST /session/codespace: the agent's machine changed state (repo's machine-ops.ts, on a transition only).
 * No calls.
 */
function runnerMachine(
  access: Account.ContextAccess,
  body: Inbound.RunnerMachineMessage,
): void {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  context.storage.transactionSync(() => {
    noteMachine(context, body.state, body.at, body.idleMinutes);
  });
}

/** A commit asked for from a page, by the person who asked: whatever the page said of its author is replaced. */
function committedBy(
  access: Account.ContextAccess,
  person: MachineOpener["principal"],
  request: Request,
): Request {
  const { name, email } = gitIdentity(
    person.login,
    person.id,
    access.context.env.PUBLIC_ORIGIN,
  );
  const url = new URL(request.url);
  url.searchParams.set("author_name", name);
  url.searchParams.set("author_email", email);
  return new Request(url, request);
}

/** Whether a page only hears from the machine by it: of changes to what it has open, or what the agent does. */
const hears = (op: string): boolean => op === "watch" || op === "follow";

/** What a machine call records on the agent's stream: arriving, a shell, a file taken out, put in or changed. */
function machineActOf(
  op: string,
  request: Request,
): "open" | "shell" | "take" | "put" | "change" | null {
  const url = new URL(request.url);
  if (op === "shell" || op === "tunnel") return "shell";
  if (op === "commit") return "change";
  // A save of what was opened, and a folder made or something moved or deleted, is work on what's there.
  if (op === "file" && request.method === "PUT")
    return request.headers.has("if-match") || url.searchParams.has("act")
      ? "change"
      : "put";
  if (op === "tar" || (op === "file" && url.searchParams.get("take") === "1"))
    return "take";
  // Listed again by the page itself, on news that something in it changed, it's no arrival.
  if (
    op === "ls" &&
    (url.searchParams.get("path") ?? "") === "" &&
    url.searchParams.get("auto") !== "1"
  )
    return "open";
  return null;
}

/**
 * GET /machine/:op, PUT /machine/:op: a person in the agent's machine (program#394, journey 1), carried
 * to its container through its runner's queue (1). Who may: its person owner, or a person in its chain
 * (mayRun without its site-administrator branch), by their own hand. An agent whose sessions run on someone's Claude login (Remote Control) has that
 * login on its disk, and since githost#111 a shell there can read it, so its machine opens only for that
 * person (#394). A shell holds the agent's own token, so its acts are the agent's: each
 * arrival, shell and file in or out goes on the agent's stream, by who did it (rule 4).
 */
async function openMachine(
  access: Account.ContextAccess,
  op: string,
  request: Request,
  now: number,
): Promise<Response> {
  // A tunnel comes only by its own route, on its token (openTunnel). An app is shown in a codespace of a person's own
  // alone so far: what they'd do in it here is on nobody's record, and doesn't keep the machine up.
  if (op === "tunnel" || op === "view") throw notFound();
  const { principal, agent } = await requireMachineOpener(access);
  // One request is over before anything could end it: only what stays open has an end to follow.
  const tokenId =
    request.headers.get("upgrade") === null
      ? null
      : await requireStanding(
          access,
          principal.id,
          OpenedWithOps.ofCall(access, request),
        );
  return await carryMachine(
    access,
    principal.id,
    tokenId,
    agent,
    op,
    op === "commit" ? committedBy(access, principal, request) : request,
    now,
  );
}

/**
 * GET /machine/tunnel: `gh codespace ssh` and `cp` into the agent's codespace (program#394), its WebSocket
 * the Dev Tunnels relay gh dials (`clientRelayUri`), carried to githostd's door `tunnel`, which serves the
 * SSH inside it. web brings it on its own claim for no one: the tunnel's only credential is its `connect`
 * token (tunnel-token.ts, `x-githost-tunnel`), for this agent, and the person it names must pass the
 * machine rule now (requireMachineOpenerFor), and the token gh used still stand, and both again every
 * minute it stays open. That person stands for this machine alone, as the visitor recorded and the one the
 * container checks its secrets' person against; never as a principal anything else is done as. 404 for any token that isn't right.
 */
async function openTunnel(
  access: Account.ContextAccess,
  request: Request,
  now: number,
): Promise<Response> {
  const { context } = access;
  const opened = await TunnelToken.verifyTunnelToken(
    context.env.SERVICE_KEYS,
    request.headers.get("x-githost-tunnel") ?? "",
    {
      purpose: "connect",
      accountId: context.entity.accountId,
      codespace: undefined,
    },
    now,
  );
  if (opened === undefined) throw notFound();
  const agent = await requireMachineOpenerFor(access, opened.by);
  const tokenId = await requireStanding(access, opened.by, {
    token: opened.openedWith,
  });
  return await carryMachine(
    access,
    opened.by,
    tokenId,
    agent,
    "tunnel",
    request,
    now,
    "tunnel-relay-client",
  );
}

/**
 * The codespace of `by`'s own that this session's runner is, and what holds a start there: asked of the
 * runner's owner (1), for this session's own runner alone, and only when `by` is that owner, since only
 * they may learn their codespace's name and why. Undefined for anyone else, any other runner, or an answer
 * that doesn't come.
 */
async function theirCodespace(
  access: Account.ContextAccess,
  by: number,
  agent: ReturnType<typeof refreshAgent>,
  live: Session.Val,
): Promise<Codespace.Held | undefined> {
  const { context } = access;
  if (by !== live.runnerOwnerId) return undefined;
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "codespace-held",
      aud: ["auth"],
      acting: { for: agent.accountId },
      rid: access.rid,
    });
    return await CodespaceClient.heldIn(
      { AccountDomain: context.env.AccountDomain, token },
      { accountId: live.runnerOwnerId },
      live.runner,
    );
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    return undefined;
  }
}

/**
 * The 409 `starting` for a machine that's starting, with `held` when something holds the start, as `by` may read
 * it (heldOf). A response rather than a thrown error, since a thrown one's body carries only its type and message
 * to the page.
 */
function startingFor(
  context: Account.Context,
  by: number,
  live: Session.Val,
): Response {
  const held = heldOf(context, live, by);
  return Response.json(
    {
      type: "starting",
      message: "It's starting, and its machine opens once it runs",
      ...(held === null
        ? {}
        : {
            held: {
              on: held.on,
              reason: held.reason,
              mine: held.person === by,
              machine: held.machine,
              ...(held.lasts === true ? { lasts: true } : {}),
            } satisfies Session.MachineHeld,
          }),
    },
    { status: 409 },
  );
}

/** Whether `error` is an object's own no, rather than one that couldn't be asked. */
const refusedIt = (error: unknown): boolean =>
  error instanceof HttpError && (error.status === 403 || error.status === 404);

/**
 * The id of what person `by` opens the machine with, while it stands: their Account's to say (1). Undefined
 * once it has ended; throws when it can't be asked.
 */
async function standingId(
  access: Pick<Account.ContextAccess, "context" | "rid">,
  by: number,
  openedWith: Credential.OpenedWith,
): Promise<string | undefined> {
  const { env } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "machine",
    aud: ["auth"],
    acting: { for: by },
    rid: access.rid,
  });
  try {
    const standing = await CredentialClient.stands(
      { AccountDomain: env.AccountDomain, token },
      { accountId: by },
      openedWith,
    );
    return standing.token ?? undefined;
  } catch (error) {
    // Their Account isn't there any more, and nothing of theirs stands without it.
    if (refusedIt(error)) return undefined;
    throw error;
  }
}

/** standingId, for a call that goes no further without it: 403 `credential-ended`. */
async function requireStanding(
  access: Account.ContextAccess,
  by: number,
  openedWith: Credential.OpenedWith,
): Promise<string> {
  const id = await standingId(access, by, openedWith);
  if (id === undefined) throw OpenedWithOps.ended();
  return id;
}

/**
 * Whether person `by` may stay in the agent's machine, on what they opened it with: whether that stands, their
 * Account's to say (1), and the machine rule (whether they're still in its organization, 1). Asked every minute
 * while it's open. What can't be asked throws.
 */
async function stillLetIn(
  access: ShellRelay.Asking,
  by: number,
  tokenId: string,
): Promise<ShellRelay.Answer> {
  if ((await standingId(access, by, { token: tokenId })) === undefined)
    return ShellRelay.CREDENTIAL_ENDED;
  try {
    await requireMachineOpenerFor(access, by, false);
    return null;
  } catch (error) {
    if (refusedIt(error)) return ShellRelay.NOT_YOURS;
    throw error;
  }
}

/**
 * One call into the agent's machine for person `by`, whom the gate let in: carried through its runner's
 * queue (1), recorded on the agent's stream once the machine has done it, and a shell's or tunnel's
 * WebSocket relayed here while `tokenId`, what they opened it with, stands and they may be there (stillLetIn).
 * `tokenId` null: a call that opens none. `protocol`: the subprotocol the 101 says.
 */
async function carryMachine(
  access: Account.ContextAccess,
  by: number,
  tokenId: string | null,
  agent: ReturnType<typeof refreshAgent>,
  op: string,
  request: Request,
  now: number,
  protocol?: string,
): Promise<Response> {
  const { context } = access;
  // Running, or asleep with its machine woken for a visit (wakeMachine): the container answers which.
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  // Starting, or held until it may stand by: not asleep, so a page mustn't offer to wake it.
  if (live?.state === "starting") return startingFor(context, by, live);
  // No session at all, or one ending: there's no machine to wake, and a page that offered Wake would wake
  // nothing (program#474, 1452). Its machine comes with a session.
  if (
    live === undefined ||
    (live.state !== "running" && live.state !== "asleep")
  )
    throw new HttpError({
      status: 409,
      type: "no-machine",
      message: "It has no machine: start it first",
    });
  // In Claude Code on someone's computer through githost's plugin, with no githost-runner there: no githostd,
  // so no door to open, asleep or not. Not "not-running", which a page reads as asleep and offers to wake.
  if (Machine.onMachine(live.runner))
    throw new HttpError({
      status: 409,
      type: "in-claude-code",
      message:
        "It runs in Claude Code on its person's computer, through githost's plugin, so there's no machine to open here",
    });
  const { token } = await runnerQueueAccess(access, "machine");
  if (token === undefined) throw notFound();
  const res = await RunnerQueueClient.machine(
    { RunnerQueueDomain: context.env.RunnerQueueDomain, token },
    { runnerId: live.runner },
    op,
    request,
    // It works as the agent, on the clock its session keeps.
    { person: by, zone: null },
  );
  // A person's codespace opens only as that person's own, never through an agent working in it, so its queue
  // answers this as a missing one. To the person whose codespace it is, that says where to open it (1 more).
  if (res.status === 404) {
    const theirs = await theirCodespace(access, by, agent, live);
    if (theirs !== undefined)
      return Response.json(
        {
          type: "in-codespace",
          message: `It works in your codespace ${theirs.displayName}, and opens there`,
          codespace: {
            name: theirs.name,
            displayName: theirs.displayName,
          },
        },
        { status: 409 },
      );
  }
  const record = (what: string, at: number): void => {
    AuditActs.byCaller(access, at, () => {
      AuditSql.entry(context.sql, {
        what: "machine",
        who: { kind: "account", id: by },
        on: { kind: "agent", id: agent.accountId },
        before: null,
        after: { op: what, session: live.id },
      });
    });
  };
  // Recorded once the machine has done it: a call it refused did nothing there.
  const act = machineActOf(op, request);
  if (act !== null && (res.ok || res.status === 101)) record(act, now);
  if (res.status !== 101 || res.webSocket === null) return res;
  if (tokenId === null) throw ShellRelay.unasked(res.webSocket);
  // A shell is relayed here, so its end is seen and recorded where its start was (rule 4): the visit's
  // "to" doesn't rest on anything that ends with an isolate.
  return ShellRelay.relay(res.webSocket, {
    storage: context.storage,
    // An adoption, a move up its tree or Remote Control turned on is written here, so it closes at once.
    here: () => (mayStillOpen(context, by) ? null : ShellRelay.NOT_YOURS),
    away: {
      openedWith: String(by) + ":" + tokenId,
      ask: (asking) => stillLetIn(asking, by, tokenId),
    },
    ended: () => {
      // Hearing of what goes on there is no visit, so its end isn't one's either.
      if (!hears(op)) record("closed", Date.now());
    },
    protocol,
  });
}

// ---- Its codespace (program#394, GitHub's Codespaces REST)

/** Its machine as its home is told it: whose Claude login it runs on added (1 read); null while it has none. */
function machineSaid(
  sql: SqlStorage,
  accountId: number,
  machine: Session.Machine,
): Session.MachineListed | null {
  const { size, state, since, idleMinutes, repoId } = machine;
  // A start in a container keeps all three at once.
  if (size === null || state === null || since === null) return null;
  return {
    size,
    loginOf: SessionSql.selectRemoteControlBy(sql, accountId) ?? null,
    repoId,
    state,
    since,
    idleMinutes,
  };
}

/** Its machine as it stands: null while it has none. */
function machineNow(
  sql: SqlStorage,
  accountId: number,
): Session.MachineListed | null {
  return machineSaid(sql, accountId, SessionSql.selectMachine(sql, accountId));
}

/** Record account/machine on the agent's stream, for its home (§6: one log row, one coalesced stream message). */
function recordMachine(
  context: Account.Context,
  machine: Session.MachineListed | null,
  now: number,
): void {
  StreamOps.record(
    context,
    { type: "account/machine", accountId: context.entity.accountId, machine },
    now,
  );
  StreamOps.schedulePending(context, now);
}

/**
 * Tell the agent's home its machine where it changed (account/machine): the listing row's copy, which
 * GitHub's codespace lists read (docs/contributing/runners.md). What was told last is kept, so each change is told
 * once whichever write made it; `again` tells it as it stands (its stream started over). Call it in the
 * transaction of the change.
 */
function tellMachine(
  context: Account.Context,
  now: number,
  again = false,
): void {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const machine = machineNow(context.sql, agent.accountId);
  const told = SessionSql.setMachineTold(
    context.sql,
    agent.accountId,
    JSON.stringify(machine),
  );
  if (told || again) recordMachine(context, machine, now);
}

/**
 * GET /codespace, at the agent: its machine as GitHub's codespace shows it, for one who may open it
 * (requireMachineOpener: anyone else 404, or 403 where it runs on another's Claude login). 404 while it
 * has no machine. Its state is as last told: no container is asked.
 */
async function codespaceOf(
  access: Account.ContextAccess,
  internal = false,
): Promise<Session.Codespace> {
  return await codespaceFor(
    access,
    await requireMachineOpener(access),
    internal,
  );
}

/** codespaceOf for one who has passed the machine rule already: its machine as it stands now. */
async function codespaceFor(
  access: Account.ContextAccess,
  { agent, principal }: MachineOpener,
  internal = false,
): Promise<Session.Codespace> {
  const { context } = access;
  const { sql } = context;
  const machine = machineNow(sql, agent.accountId);
  if (machine === null || !hasSession(context, agent)) throw notFound();
  return {
    agentId: agent.accountId,
    ownerId: agent.ownerId,
    displayName: agent.name,
    createdAt: agent.createdAt,
    session: compactNow(context),
    machine,
    tunnel: internal
      ? await tunnelTokens(
          context,
          agent.accountId,
          principal.id,
          OpenedWithOps.requireToken(access),
        )
      : null,
  };
}

/**
 * Whether its machine is one anybody could start or open: it comes with a session, one still stopping included. So an
 * agent whose last one ended, revoked and retired agents' included, has none, and no list of codespaces has it
 * (listing-sql.ts WITH_MACHINE, githost#1012).
 */
function hasSession(
  context: Account.Context,
  agent: ReturnType<typeof refreshAgent>,
): boolean {
  return (
    agent.retiredAt === null &&
    SessionSql.selectOpen(context.sql, agent.accountId) !== undefined
  );
}

/**
 * The agent's codespace, for one who may open its machine (requireMachineOpener), asked before anything
 * else a codespace call does: 404 while it has none, so a start, a stop and a read agree on whether a
 * codespace is there, whatever its agent is doing.
 */
async function requireCodespace(
  access: Account.ContextAccess,
): Promise<MachineOpener> {
  const opener = await requireMachineOpener(access);
  const { agent } = opener;
  if (
    !hasSession(access.context, agent) ||
    machineNow(access.context.sql, agent.accountId) === null
  )
    throw notFound();
  return opener;
}

/**
 * A codespace's tunnel tokens for `by`, who has just passed the machine rule (gh's `?internal=true`):
 * one to open the relay, one for the Dev Tunnels management routes (tunnel-token.ts), both on the token they
 * asked with, `openedWith`. Signed, not stored.
 */
async function tunnelTokens(
  context: Account.Context,
  agentId: number,
  by: number,
  openedWith: string,
): Promise<Session.CodespaceTunnel> {
  const now = Date.now();
  const keys = context.env.SERVICE_KEYS;
  const connect = await TunnelToken.mintTunnelToken(
    keys,
    {
      purpose: "connect",
      accountId: agentId,
      codespace: undefined,
      by,
      openedWith,
    },
    now,
  );
  const ports = await TunnelToken.mintTunnelToken(
    keys,
    {
      purpose: "ports",
      accountId: agentId,
      codespace: undefined,
      by,
      openedWith,
    },
    now,
  );
  return { connect: connect.token, ports: ports.token, expiresAt: connect.exp };
}

/**
 * The agent's tunnel, for the Dev Tunnels management routes (api's `/tunnels/{id}`, program#394): `token`
 * must be a `ports` tunnel token for this agent (tunnel-token.ts), and the person it names must pass the
 * machine rule now (requireMachineOpenerFor), on a token of theirs that still stands. 404 otherwise, or 403
 * once that token ended. Answers the agent and
 * the person, for the management call to go on, and what listens in the machine where the call asks for it.
 */
async function tunnelOf(
  access: Account.ContextAccess,
  token: string,
  ports: boolean,
): Promise<Session.OpenedTunnel> {
  const { context } = access;
  const opened = await TunnelToken.verifyTunnelToken(
    context.env.SERVICE_KEYS,
    token,
    {
      purpose: "ports",
      accountId: context.entity.accountId,
      codespace: undefined,
    },
    Date.now(),
  );
  if (opened === undefined) throw notFound();
  const agent = await requireMachineOpenerFor(access, opened.by);
  await requireStanding(access, opened.by, { token: opened.openedWith });
  return {
    agentId: agent.accountId,
    by: opened.by,
    ports: ports ? await portsOpen(access, opened.by, agent) : null,
  };
}

/** Most ports a machine's answer is read for: more than anyone would look through. */
const MAX_PORTS = 1000;

/**
 * What listens in the agent's machine now, for person `by`, whom the machine rule let in: asked of its
 * door through its runner's queue (1). None while its machine isn't up or is starting, since nothing listens there then.
 */
async function portsOpen(
  access: Account.ContextAccess,
  by: number,
  agent: ReturnType<typeof refreshAgent>,
): Promise<readonly Session.OpenPort[]> {
  let res: Response;
  try {
    res = await carryMachine(
      access,
      by,
      null,
      agent,
      "ports",
      new Request("https://account.local/machine/ports"),
      Date.now(),
    );
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.type === "not-running" ||
        error.type === "no-machine" ||
        error.type === "in-claude-code")
    )
      return [];
    throw error;
  }
  return await portsAnswered(res, agent.accountId);
}

/**
 * What listens in a machine, from its door's answer to `ports` (an agent's or a person's own codespace's,
 * `whose` its Account, for the log): none while it's starting or not running; a 403 passed on, and which
 * codespace of the caller's own it works in, where the ports are; anything else logged and 502.
 */
async function portsAnswered(
  res: Response,
  whose: number,
): Promise<readonly Session.OpenPort[]> {
  const body: unknown = await res.json().catch(() => null);
  const said = Session.isRecord(body) ? body : {};
  if (res.ok && Array.isArray(said.ports))
    return said.ports.slice(0, MAX_PORTS).flatMap(openPortOf);
  // Starting, or not running: nothing listens there yet.
  if (said.type === "not-running" || said.type === "starting") return [];
  if (
    (res.status === 403 ||
      (res.status === 409 && said.type === "in-codespace")) &&
    typeof said.message === "string"
  )
    throw new HttpError({
      status: res.status,
      type: typeof said.type === "string" ? said.type : "forbidden",
      message: said.message,
    });
  console.error(
    "session/ports: the machine's answer",
    whose,
    res.status,
    typeof said.type === "string" ? said.type : typeof body,
    typeof said.message === "string" ? wordsShown(said.message) : "",
  );
  throw new HttpError({
    status: 502,
    type: "machine-unanswered",
    message: "Its machine didn't say which ports are open: try again",
  });
}

/** One port as the door says it; none for anything else. */
function openPortOf(value: unknown): Session.OpenPort[] {
  if (!Session.isRecord(value)) return [];
  const { port, program, since } = value;
  if (
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return [];
  return [
    {
      port,
      program: typeof program === "string" ? program.slice(0, 64) : null,
      since: typeof since === "number" ? since : null,
    },
  ];
}

/**
 * POST /codespace/start: GitHub's start of a codespace is waking the agent's machine, not the agent
 * (wakeMachine: an `open` job, 1): then its codespace, Starting. A running agent's is up already. 409
 * `no-machine` with no live session.
 */
async function startCodespace(
  access: Account.ContextAccess,
): Promise<Session.Codespace> {
  const opener = await requireCodespace(access);
  await wakeFor(access, opener);
  return await codespaceFor(access, opener);
}

/**
 * POST /codespace/stop: GitHub's stop. A machine call never ends an agent's work, so while its agent
 * works there (starting, running or stopping) it's 409 `agent-working`; an asleep agent's machine, woken
 * for a visit, is asked to save and go down (its container's `down`, 1). Then its codespace:
 * ShuttingDown until its container is gone, or Shutdown if it already was.
 */
async function stopCodespace(
  access: Account.ContextAccess,
): Promise<Session.Codespace> {
  const opener = await requireCodespace(access);
  const { agent } = opener;
  const { context } = access;
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (live !== undefined && live.state !== "asleep")
    throw new HttpError({
      status: 409,
      type: "agent-working",
      message: "Its agent is working in it: stop the agent to stop its machine",
    });
  if (live !== undefined) {
    const { token } = await runnerQueueAccess(access, "machine");
    if (token === undefined) throw notFound();
    const res = await RunnerQueueClient.machine(
      { RunnerQueueDomain: context.env.RunnerQueueDomain, token },
      { runnerId: live.runner },
      "down",
      new Request("https://account.local/machine/down", { method: "POST" }),
      null,
    );
    if (!res.ok) {
      await res.body?.cancel();
      // The container's own check: its runner had a job open, or a session that had just started.
      if (res.status === 409)
        throw new HttpError({
          status: 409,
          type: "agent-working",
          message:
            "Its agent is working in it: stop the agent to stop its machine",
        });
      throw new HttpError({
        status: 502,
        type: "machine-unanswered",
        message: "Its machine didn't answer the stop: try again",
      });
    }
    const body: unknown = await res.json();
    const stopping = Session.isRecord(body) && body.stopping === true;
    context.storage.transactionSync(() => {
      noteMachine(
        context,
        stopping ? "ShuttingDown" : "Shutdown",
        Date.now(),
        SessionSql.selectMachine(context.sql, agent.accountId).idleMinutes,
      );
    });
  }
  return await codespaceFor(access, opener);
}

/**
 * Whether this caller, who may see the agent's sessions and goal, reads the brief `by` gave it at `at`:
 * a session's `message`, a goal's body. A session hears it first, so it's the transcript's first words:
 * read, as the transcript is, by its person owner and its chain with a full credential, and by whoever
 * wrote it; someone who came to be above it later reads the briefs given from then on. The agent reads
 * it on any credential of its own, since it was said to the agent: githost's plugin hands it over as
 * the session starts. Anyone else who may see the session or the goal (an owner of its organization,
 * a site administrator, someone's fine-grained token) gets it without them. Callers have
 * settled that whoever is in its chain is still a member (requireReader, requireMayRun).
 */
function readsBrief(
  access: Account.ContextAccess,
  by: number,
  at: number,
): boolean {
  const principal = AccountOps.principalOf(access);
  return (
    readsEveryBrief(access, at) ||
    (principal !== undefined && principal.token === null && principal.id === by)
  );
}

/** Whether this caller reads a brief given at `at` whoever wrote it: readsBrief, but for its writer. */
function readsEveryBrief(access: Account.ContextAccess, at: number): boolean {
  // It was said to the agent: the agent reads it on any credential of its own.
  if (AccountOps.isSelf(access)) return true;
  const { sql, entity } = access.context;
  const principal = AccountOps.principalOf(access);
  return (
    principal !== undefined &&
    principal.token === null &&
    (AccountOps.isPersonOwner(access) ||
      (chainOf(access.context).includes(principal.id) &&
        at >=
          ChainSince.sinceOf(
            AgentsSql.selectSince(sql, entity.accountId),
            principal.id,
          )))
  );
}

/** A session as this caller reads it: what `reading` has, and its brief where they may read that (readsBrief). */
function viewFor(
  access: Account.ContextAccess,
  reading: Reading,
  session: Session.Val,
): Session.View {
  const { sql, entity } = access.context;
  // Its place in githost's container: one started since on a computer waits for none.
  const queued =
    session.place === "githost" &&
    waitsForPlace(
      session.state,
      SessionSql.selectMachine(sql, entity.accountId).state,
    );
  const view = Session.viewOf(session);
  return sessionAs(
    {
      ...view,
      // For having started it, they read what they said, and not the brief somebody else wrote that went before it.
      message:
        view.message === null || readsEveryBrief(access, session.goalSetAt)
          ? view.message
          : ownWords(view.message),
      wakeRefused: wakeRefusedAs(session, () =>
        mayName(access, session.runnerOwnerId),
      ),
      ...(queued ? { queued } : {}),
    },
    reading,
    // Whoever last set its goal wrote it: the start, or a goal set since, which replaces it (followGoal). A start that
    // kept an earlier one's words has them under whoever said those (startAs).
    readsBrief(access, session.goalSetBy, session.goalSetAt),
  );
}

/** GET /session: its newest session; 404 when it has none. */
async function getSession(
  access: Account.ContextAccess,
): Promise<Session.View> {
  const reading = await requireReader(access);
  const { context } = access;
  const newest = currentOf(context.sql, context.entity.accountId);
  if (newest === undefined)
    throw new HttpError({
      status: 404,
      type: "no-session",
      message: "No session",
    });
  return withLink(access, viewFor(access, reading, newest), newest);
}

/**
 * The view with its Remote Control link, for the one person it opens for: the person whose Claude
 * login it runs on (loginPersonOf). Anyone else reads `remoteControl` alone, so the link of a
 * session of that person's own claude.ai account goes no further than them. So does what kind of question
 * is open in it (githost#760): anyone else reads that it waits, and since when.
 */
function withLink<V extends Session.View>(
  access: Account.ContextAccess,
  view: V,
  session: Session.Val,
): V {
  if (session.link === null && session.asking === null) return view;
  const principal = AccountOps.principalOf(access);
  const theirs =
    principal?.kind === "user" &&
    principal.id === loginPersonOf(access.context);
  return theirs
    ? {
        ...view,
        remoteControlUrl: session.link,
        asking: view.asking === null ? null : session.asking,
      }
    : view;
}

/**
 * GET /session/reach: the agent as a comment box sees it, for a front acting on a viewer's seal: what
 * its own rows hold, `manage` from the seal, and whether the viewer reads its sessions anywhere
 * (`sees`, 2 calls at most). To anyone else the front shows it only where the agent works, on a
 * repository they both reach. 404 for a retired or revoked agent, or no viewer.
 */
async function reachOf(access: Account.ContextAccess): Promise<Session.Reach> {
  const { context } = access;
  const agent = context.entity;
  const viewer = AccountOps.principalOf(access);
  if (
    agent.type !== "Bot" ||
    viewer === undefined ||
    agent.revokedAt !== null ||
    agent.retiredAt !== null
  )
    throw notFound();
  const tree = AgentsSql.selectTree(context.sql, agent.accountId);
  const chain = tree?.chain ?? [];
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  const sees = await isReader(access);
  const manage = AccountOps.isPersonOwner(access) || chain.includes(viewer.id);
  return {
    ownerId: agent.ownerId,
    creatorId: tree?.creatorId ?? null,
    chain,
    session:
      live === undefined
        ? null
        : {
            state: live.state,
            goal: readingOf(access).words ? live.goal : null,
            machine: Machine.onMachine(live.runner),
          },
    halted: StopOps.markOf(context) !== undefined,
    startsAgain:
      live === undefined &&
      manage &&
      typeof goesOnAfter(context, { by: viewer.id, at: Date.now() }) !==
        "string",
    held: sees ? heldOf(context, live, personAsking(access)) : null,
    limitedUntil: sees ? (live?.waitsUntil ?? null) : null,
    // With a question open it takes nothing until that's answered: a restart isn't what it needs.
    unheardAt:
      sees && live?.state === "running" && live.asking === null
        ? live.unheardAt
        : null,
    asks: sees && live?.state === "running" && live.asking !== null,
    exhausted:
      (await BudgetSpendOps.standing(context, access.rid)).spentAt !== null,
    manage,
    sees,
  };
}

/**
 * The agent's current session: the newest not ended, else its newest. Not simply the newest: a renewal
 * that didn't start ended after its old session was put back to work, and that one is the agent's.
 */
function currentOf(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  return (
    SessionSql.selectOpen(sql, accountId) ??
    SessionSql.list(sql, accountId, null, 1)[0]
  );
}

/**
 * The agent's current session for whoami (currentOf), or null, with its brief whole: what a session is told of a
 * longer one ends by sending the agent here (Goal.briefOf). Only for such a one is its goal read, a row.
 */
function currentSession(context: Account.Context): Session.View | null {
  const { entity, sql } = context;
  if (entity.type !== "Bot") return null;
  const newest = currentOf(sql, entity.accountId);
  if (newest === undefined) return null;
  const view = {
    ...Session.viewOf(newest),
    // The agent itself reads this.
    wakeRefused: wakeRefusedAs(newest, () =>
      isShared(context, entity, newest.runnerOwnerId),
    ),
  };
  if (view.message === null || view.message.length < Session.MAX_MESSAGE)
    return view;
  const goal = GoalSql.select(sql, entity.accountId);
  return goal === undefined
    ? view
    : { ...view, message: Goal.whole(view.message, goal.body) };
}

/** What the start by hand that waits asked, with its words for whoever would read them on the session it starts. */
function waitsOnFor(
  access: Account.ContextAccess,
  reading: Reading,
): Session.WaitsOn | null {
  const asked = WaitingStartSql.selectAsked(access.context.sql);
  if (asked === undefined) return null;
  const { by, at, body } = asked;
  return {
    goal: reading.words ? body.goal : null,
    message: readsBrief(access, by.id, at) ? body.message : null,
  };
}

/** Whether its organization's owners have heard that it waits (1). When that can't be read, the page doesn't say so. */
async function ownersTold(access: Account.ContextAccess): Promise<boolean> {
  const { entity, env } = access.context;
  if (entity.type !== "Bot") return false;
  try {
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "session",
      aud: ["auth"],
      acting: { for: entity.accountId },
      rid: access.rid,
    });
    const { told } = await WaitingStartClient.told(
      { AccountDomain: env.AccountDomain, token },
      { accountId: entity.ownerId },
    );
    return told;
  } catch (error) {
    console.error(
      failureLine("session/list: whether the owners were told", error),
    );
    return false;
  }
}

/** GET /session/list?before=&limit=: a page of its sessions, the one not ended first, then newest first. */
async function listSessions(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Session.List> {
  const reading = await requireReader(access);
  const limitText = params.get("limit");
  const limit = limitText === null ? Session.LIST_PAGE : Number(limitText);
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > Session.MAX_LIST_PAGE
  )
    throw invalid("limit: 1 to " + String(Session.MAX_LIST_PAGE));
  const beforeText = params.get("before");
  const before = beforeText === null ? null : Number(beforeText);
  if (before !== null && (!Number.isSafeInteger(before) || before < 0))
    throw invalid("before: a start time");
  const { context } = access;
  // The session not ended comes first, then the rest by start. A run taken back in the window its
  // person typed in (githost#315) is older than the one it ended, and readers take the first session
  // as where the agent stands now. It's kept off every later page, so no page shows it twice.
  const open = SessionSql.selectOpen(context.sql, context.entity.accountId);
  const first = before === null ? open : undefined;
  const rows = SessionSql.listEver(
    context.sql,
    context.entity.accountId,
    before,
    limit + 2,
  ).filter((s) => s.id !== open?.id);
  const rest = rows.slice(0, first === undefined ? limit : limit - 1);
  const page = first === undefined ? rest : [first, ...rest];
  // Where the next page starts: after the last of the rest, or from the top when the open session
  // filled this one alone.
  const next =
    rows.length > rest.length
      ? (rest.at(-1)?.startedAt ?? Number.MAX_SAFE_INTEGER)
      : null;
  const [details, offline] = await Promise.all([
    detailsOf(access, reading, page),
    offlineOf(access, open),
  ]);
  const goesOn =
    open === undefined
      ? resumable(context.sql, context.entity.accountId, { resume: true })
      : undefined;
  const waits = WaitingStartSql.selectHere(context.sql)[0];
  const reader = AccountOps.principalOf(access)?.id;
  const unstarted =
    reader === undefined ? undefined : OwedOps.unstartedFor(context, reader);
  return {
    sessions: page.flatMap((row, i) => {
      const detail = details[i];
      return detail === undefined ? [] : [withLink(access, detail, row)];
    }),
    chosen: SessionSql.selectModelChoice(context.sql, context.entity.accountId),
    yourLogin: nextOnTheirLogin(access),
    begun:
      open !== undefined ||
      SessionSql.everBegan(context.sql, context.entity.accountId) ||
      CredentialSql.everUsed(context.sql, context.entity.accountId),
    afresh: goesOn !== undefined && beganUnderAnother(context, goesOn),
    held: heldOf(context, open, personAsking(access)),
    lost: lostOf(access, open, offline),
    offline,
    window: windowOf(access, open),
    timer: TimerOps.next(access, open, Date.now()),
    tasks: TranscriptTasks.now(access, open),
    waitsToStart: waits?.at ?? null,
    waitsOn: waitsOnFor(access, reading),
    ownersTold: waits !== undefined && (await ownersTold(access)),
    ...(unstarted === undefined
      ? {}
      : {
          unstarted: reading.words ? unstarted : { ...unstarted, said: null },
        }),
    next,
  };
}

/**
 * The window `open` is asleep in, by the name its person gave the computer, to that person alone (1 R for one that is).
 * It goes by who the machine asks, not by mayName: a window's session counts its runner as the agent's owner's, so for an
 * organization's agent mayName would tell every reader the name of a member's own laptop.
 */
function windowOf(
  access: Account.ContextAccess,
  open: Session.Val | undefined,
): Session.Window | null {
  if (open === undefined || !OnMachineOps.asleepOnMachine(open)) return null;
  const machine = MachineSql.selectSessionMachine(
    access.context.sql,
    open.accountId,
    open.id,
  );
  if (machine === undefined) return null;
  const its = personAsking(access) === machine.askedId;
  return {
    account: machine.askedId,
    computer: its ? (machine.called ?? machine.name) : null,
  };
}

/** The person asking, by account id; undefined for an agent, or nobody. */
const personAsking = (access: Account.ContextAccess): number | undefined => {
  const principal = AccountOps.principalOf(access);
  return principal?.kind === "user" ? principal.id : undefined;
};

/** Whether a computer of `ownerId`'s is `agent`'s organization's: nobody's in particular (1 R where it's its owner's). */
const isShared = (
  context: Account.Context,
  agent: Account.BotDef,
  ownerId: number,
): boolean =>
  ownerId === agent.ownerId && personOf(context, agent) !== agent.ownerId;

/**
 * Whether the caller, who may read the agent's sessions, is told the name of a computer of `ownerId`'s: the person
 * whose own it is, and everyone where it's an organization's (githost#994). A person's often says who they are.
 */
const mayName = (access: Account.ContextAccess, ownerId: number): boolean => {
  const { entity } = access.context;
  return (
    personAsking(access) === ownerId ||
    (entity.type === "Bot" && isShared(access.context, entity, ownerId))
  );
};

/** Why a session is asleep, with its computer's name where `named` says the reader is told it, else "its computer". */
function wakeRefusedAs(
  { wakeRefused }: Session.Val,
  named: () => boolean,
): string | null {
  if (wakeRefused === null) return null;
  // Said anew, never replaced in place: a computer may be called "machine", or "lost".
  const unnamed = LOST_WHY.test(wakeRefused)
    ? "machine-lost: its computer went offline"
    : STOPPED_WHY.test(wakeRefused)
      ? "its computer was stopped by its person"
      : undefined;
  return unnamed === undefined || named() ? wakeRefused : unnamed;
}

/**
 * What its starting or asleep session waits on its person for (program#474), as `viewer`, who may read its
 * sessions or open its machine, may see it: which codespace or computer only to that person, whose machine
 * it is to anyone else (1 R). Its organization's computer is nobody's in particular, so it's named to them
 * all (githost#763; 1 R more).
 */
function heldOf(
  context: Account.Context,
  open: Session.Val | undefined,
  viewer: number | undefined,
): Session.ListHeld | null {
  const agent = context.entity;
  if (agent.type !== "Bot") return null;
  const ask = heldAskOf(context, open);
  if (ask === null) return null;
  if (goesOnItself(ask, open)) return null;
  const theirs = viewer === ask.account;
  // Its owner's, and its owner isn't the person it answers to: an organization's.
  const shared = ask.on === "computer" && isShared(context, agent, ask.account);
  return {
    person: ask.account,
    on: ask.on,
    // That their access ended is theirs to know.
    reason: !theirs && ask.reason === "access-ended" ? "locked" : ask.reason,
    machine:
      theirs || shared
        ? { name: ask.runner.name, displayName: ask.runner.displayName }
        : null,
    since: ask.at,
    ...(ask.lasts === true ? { lasts: true } : {}),
  };
}

/** Sessions with what each used, by model (1 call for each budget the agent has spent from but its own). */
async function detailsOf(
  access: Account.ContextAccess,
  reading: Reading,
  sessions: readonly Session.Val[],
): Promise<Session.Detail[]> {
  const { context, rid } = access;
  const { accountId } = context.entity;
  const used =
    sessions.length === 0
      ? []
      : await BudgetSpendOps.usedOf(context, rid, {
          by: "session",
          sessions: sessions.map((s) => s.id),
        });
  return sessions.map((session) => {
    const { id, doing } = session;
    return {
      ...viewFor(access, reading, session),
      usage:
        doing === null
          ? null
          : {
              ...activityOf(doing, session),
              models: used
                .filter((u) => u.key === id && u.model !== "")
                .map(UsageOps.modelOf)
                .sort((a, b) => (a.model < b.model ? -1 : 1)),
            },
      renewedBy: SessionSql.selectRenewedBy(context.sql, { accountId, id }),
    };
  });
}

/** GET /session/:id: one of the agent's sessions with its usage, for who may read GET /session. */
async function sessionById(
  access: Account.ContextAccess,
  id: string,
): Promise<Session.ById> {
  const reading = await requireReader(access);
  const { context } = access;
  const session =
    id === "" || id.length > 128
      ? undefined
      : SessionSql.selectEver(context.sql, {
          accountId: context.entity.accountId,
          id,
        });
  if (session === undefined)
    throw new HttpError({
      status: 404,
      type: "no-session",
      message: "No such session",
    });
  const [detail] = await detailsOf(access, reading, [session]);
  if (detail === undefined) throw noSession();
  return {
    ...withLink(access, detail, session),
    transcriptDeleted: TranscriptOps.deletionOf(context, id),
  };
}

/**
 * GET /session/token?session=: a token for the session, for the runner that holds it (its runner
 * claims name the session's runner and owner). Minted by the credential aspect, an hour; refused
 * once the session ended (a retired agent's stopping one, for an hour after the retire). One whose work is still to
 * be saved in a codespace gets what saves it alone (saveToken, 1).
 */
async function sessionToken(
  access: Account.ContextAccess,
  session: string,
  now: number,
): Promise<Session.Token> {
  const { caller, context } = access;
  if (caller.kind !== "claims" || caller.opened.claims.kind !== "runner")
    throw forbidden("Only a runner holds a session's token");
  const claims = caller.opened.claims;
  const agent = context.entity;
  if (agent.type !== "Bot") return { refused: "no-session" };
  const row = SessionSql.select(context.sql, {
    accountId: agent.accountId,
    id: session,
  });
  if (
    row === undefined ||
    row.runner !== claims.runner ||
    row.runnerOwnerId !== claims.owner
  )
    return { refused: "no-session" };
  if (Session.mayHoldToken(agent, row, now))
    return await CredentialOps.mintSessionToken(context, { session, now });
  return row.retiredWork === "later" &&
    row.place === "codespace" &&
    agent.retiredAt !== null &&
    agent.revokedAt === null
    ? await saveToken(access, agent, row)
    : { refused: "ended" };
}

/**
 * What saves a retired agent's work from its person's codespace, once its own token is over (1): that person's, for
 * one new ref (codespace-save-ops.ts).
 */
async function saveToken(
  access: RunnerAccess,
  agent: Account.BotDef,
  session: Session.Val,
): Promise<Session.Token> {
  const { env } = access.context;
  try {
    return await CodespaceClient.saveCredential(
      {
        AccountDomain: env.AccountDomain,
        token: await signService({
          keys: env.SERVICE_KEYS,
          purpose: "retired-work",
          aud: ["auth"],
          acting: { for: agent.accountId },
          rid: access.rid,
        }),
      },
      { accountId: session.runnerOwnerId },
      { codespace: session.runner, agent: agent.login },
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      return { refused: "ended" };
    throw error;
  }
}

/**
 * GET /session/ends: whether the agent should still be running, for a runner of its owner's. The
 * engine asks of a container's agent each minute and ends the container itself, since nothing inside
 * one can be relied on to stop. Its own rows: a revoke reaches each agent below at its own object.
 * Also auth's own, for its owner (`budget`), which asks before every call a container makes to Claude.
 * Spent: the budget it spends from, its own or one above it (1 call, and 1 for each it's passed on to),
 * asked only when nothing else ends it: a stop holds whether or not that can be reached. And who turned its Remote Control
 * on, for the Claude login store's check on every call.
 */
async function endsOf(access: Account.ContextAccess): Promise<Session.Ends> {
  const { context } = access;
  const ended = endedOf(access);
  const agent = context.entity;
  if (agent.type !== "Bot") throw notFound();
  const { accountId, ownerId } = agent;
  return {
    ...ended,
    // Saving what it left on githost's own machine calls no Claude, and a spent budget doesn't end it.
    spentAt:
      ended.revokedAt === null &&
      ended.retiredAt === null &&
      ended.stoppedAt === null &&
      !SessionSql.isSaving(context.sql, accountId)
        ? (await BudgetSpendOps.standing(context, access.rid)).spentAt
        : null,
    ...remoteControlOf(context.sql, accountId),
    personId:
      AgentsSql.selectTree(context.sql, accountId)?.chain.at(-1) ?? ownerId,
  };
}

/**
 * Since when somebody has ended the agent: revoked, retired or stopped, each null while it isn't. For a
 * runner of its owner's, or auth acting for its owner (`budget`). 404 for anyone else. Its own rows.
 */
function endedOf(
  access: Account.ContextAccess,
): Pick<Session.Ends, "revokedAt" | "retiredAt" | "stoppedAt"> {
  const { caller, context } = access;
  const agent = context.entity;
  if (agent.type !== "Bot" || caller.kind !== "claims") throw notFound();
  const { claims } = caller.opened;
  const runner = claims.kind === "runner" && claims.owner === agent.ownerId;
  const auth =
    caller.opened.iss === "auth" &&
    claims.kind === "service" &&
    claims.purpose === "budget" &&
    claims.acting.kind === "for" &&
    claims.acting.id === agent.ownerId;
  if (!runner && !auth) throw notFound();
  return {
    revokedAt: agent.revokedAt,
    retiredAt: agent.retiredAt,
    stoppedAt: StopSql.selectMark(context.sql, agent.accountId)?.at ?? null,
  };
}

/**
 * GET /session/start-of: for auth's own call from the agent's owner (`start-secrets`, POST
 * /runner/start-secrets), what a container start's codespace secrets are chosen by. 404 for an agent
 * revoked, retired or stopped, or with no session open, so a start that's over gets nothing.
 */
function startOf(
  access: Account.ContextAccess,
  on: Session.StartOn | undefined,
): Session.StartOf {
  const { caller, context } = access;
  const agent = context.entity;
  if (agent.type !== "Bot" || caller.kind !== "claims") throw notFound();
  const { claims } = caller.opened;
  if (
    caller.opened.iss !== "auth" ||
    claims.kind !== "service" ||
    claims.purpose !== "start-secrets" ||
    claims.acting.kind !== "for" ||
    claims.acting.id !== agent.ownerId
  )
    throw notFound();
  if (
    agent.revokedAt !== null ||
    agent.retiredAt !== null ||
    StopSql.selectMark(context.sql, agent.accountId) !== undefined
  )
    throw notFound();
  // One that's stopping may still push its work there, but is given nothing new.
  const open =
    on === undefined
      ? SessionSql.selectOpen(context.sql, agent.accountId)
      : SessionSql.selectLive(context.sql, agent.accountId);
  if (
    open === undefined ||
    (on !== undefined &&
      (open.id !== on.session ||
        open.runner !== on.runner ||
        open.runnerOwnerId !== claims.acting.id))
  )
    throw notFound();
  return {
    personId: EndingOps.personOf(context, agent),
    // Who caps its role, nearest first, as its seals carry them: R's secrets only if it may write R as it stands.
    chain: AgentsSql.selectTree(context.sql, agent.accountId)?.chain ?? [],
    repo: open.goal === null ? null : (Session.goalRepo(open.goal) ?? null),
    worksFor: worksFor(context.sql, agent.accountId, open.goal),
    ...remoteControlOf(context.sql, agent.accountId),
  };
}

/** Whether the agent runs under Remote Control, and who turned it on, as /session/ends says them. */
function remoteControlOf(
  sql: SqlStorage,
  accountId: number,
): Pick<Session.Ends, "remoteControl" | "remoteControlBy"> {
  const by = SessionSql.selectRemoteControlBy(sql, accountId) ?? null;
  return { remoteControl: by !== null, remoteControlBy: by };
}

/** POST /remove's body: `{path}`, a folder in the agent's home (the runner queue checks its shape). */
function parseRemoveBody(body: unknown): { readonly path: string } {
  const path: unknown = Reflect.get(Object(body), "path");
  if (typeof path !== "string" || path === "" || path.length > 1024)
    throw invalid("path: a folder inside the agent's own, relative to it");
  return { path };
}

/**
 * POST /remove: remove a folder from the agent's home, as a job on the runner of its newest session
 * on one (1), its container booted for it if none is up. Whoever may stop it may (StopOps.standingOf: its
 * owner, its chain, an organization's owner, an administrator); never the agent itself, whose
 * permissions are someone's decision. Its answer comes later, as a delivery (runnerRemoved).
 */
async function removeFolder(
  access: Account.ContextAccess,
  path: string,
): Promise<{ readonly job: string }> {
  const by = await StopOps.standingOf(access);
  const { context } = access;
  const agent = refreshAgent(context);
  if (agent.retiredAt !== null)
    throw new HttpError({
      status: 422,
      type: "retired",
      message: "This agent is retired: its folder is gone, or going",
    });
  const last = SessionSql.selectNewestOnRunner(context.sql, agent.accountId);
  if (last === undefined)
    throw new HttpError({
      status: 422,
      type: "no-session",
      message:
        "This agent has never run on a runner, so it has no folder there",
    });
  const queue = await runnerQueueAccess(access, "session");
  const queued = await RunnerQueueClient.enqueue(
    queue,
    { runnerId: last.runner },
    {
      spec: {
        kind: "remove",
        agent: jobAgentOf(context, agent),
        session: last.id,
        path,
        by: by.login,
        by_id: by.id,
      },
      agentId: agent.accountId,
      ownerId: agent.ownerId,
    },
  );
  return { job: queued.jobId };
}

/**
 * POST /session/claude-saved: a person saved a Claude secret, or gave this agent one (repo's claude-saved-actor.ts,
 * githost#744). Its session goes on where it stopped, woken by them, as Start would have it, when that's all it
 * waits for: asleep for want of one since before the save, and in a container of its own. In a codespace or on a
 * computer it's the Claude Code there that has to be signed in, which no secret changes. What a start refuses (a
 * spent budget, no secret for this agent) leaves it asleep, as it was told already.
 */
async function claudeSaved(
  access: Account.ContextAccess,
  body: Inbound.ClaudeSavedMessage,
): Promise<void> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  // At whoever keeps the secret: their agents that have nowhere to run yet (githost#870).
  if (context.entity.type !== "Bot") {
    context.storage.transactionSync(() => {
      WaitingStartQueue.look(context.sql);
    });
    return;
  }
  const waits = (): Session.Val | undefined => {
    const live = SessionSql.selectLive(context.sql, body.agentId);
    return live !== undefined &&
      Session.waitsOnKey(live) &&
      live.since <= body.at + CLOCKS_APART_MS &&
      // Told already (a queue can say a thing twice), or started since by hand.
      (live.wokenAt === null || live.wokenAt < body.at) &&
      !Machine.onMachine(live.runner) &&
      StopOps.markOf(context) === undefined
      ? live
      : undefined;
  };
  const asleep = waits();
  if (asleep === undefined) return;
  try {
    const budget = await BudgetSpendOps.standing(context, access.rid);
    const agent = requireRunnable(context, budget);
    const { container } = await pickRunner(access, agent, body.by, {
      runner: asleep.runner,
      renews: true,
      resumes: null,
      asked: false,
      goal: asleep.goal,
    });
    if (container === null) return;
  } catch (error) {
    if (!isFinalRefusal(error)) throw error;
    console.info(
      "session/claude-saved: stays asleep",
      body.agentId,
      error instanceof HttpError ? error.type : "",
    );
    return;
  }
  // After the awaits: its session as it stands now.
  const live = waits();
  // Saving a secret asks nothing of this agent: githost wakes it in their name.
  if (live?.id === asleep.id)
    await enqueueWake(access, live, body.by, { asked: false });
}

/** A wait that ends within this is left to end: a try would hardly come sooner. */
const SOON_OVER_MS = 5 * 60_000;

/**
 * POST /session/limit-passed: the Claude limit it sleeps on may have lifted early, as another agent on the same sign-in
 * got an answer (githost#1049). It tries once, woken by githost as at the reset. Only on the limit the word is about,
 * and asleep since before that answer: one refused after it knows better. Nobody asked for the try, so it's told only
 * if it gets through (isBack), and one that comes to nothing leaves its wait as it was (triedInVain).
 */
async function limitPassed(
  access: Account.ContextAccess,
  body: Inbound.LimitPassedMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  if (context.entity.type !== "Bot") return;
  const live = SessionSql.selectLive(context.sql, body.agentId);
  if (
    live === undefined ||
    live.state !== "asleep" ||
    live.waitsUntil !== body.until ||
    live.waitsUntil <= now + SOON_OVER_MS ||
    live.since >= body.at ||
    // Asked awake already, by this word said twice or by somebody.
    (live.wokenAt !== null && live.wokenAt >= live.since) ||
    Machine.onMachine(live.runner) ||
    lostAsleep(live) !== undefined ||
    StopOps.markOf(context) !== undefined
  )
    return;
  // Before the wake: its session can be up before the queue has answered.
  SessionSql.setEarlyTry(context.sql, live, live.waitsUntil);
  const woken = await wakeFromQueue(context, live, "session/limit-passed");
  if (woken === "woken") return;
  SessionSql.setEarlyTry(context.sql, live, null);
  if (woken === "later")
    throw new HttpError({
      status: 503,
      type: "wake-unasked",
      message: "its computer's queue didn't take the wake",
      retryAfter: 10,
    });
}

/**
 * POST /session/key-given: the agent was given a saved key (repo's key-given-actor.ts, githost#757). In a machine
 * that's running, a job sets it (1), and runnerKey tells how that went. One that isn't sets it as it next starts:
 * telling an agent that asked (1) wakes it, so it has the key by the time it reads the line, which says so. On a
 * computer no saved key is ever set.
 */
async function keyGiven(
  access: Account.ContextAccess,
  body: Inbound.KeyGivenMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  const agent = refreshAgent(context);
  if (agent.retiredAt !== null) return;
  const { key: id, name, asked } = body;
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  let refused: string | undefined = "not-up";
  if (live !== undefined)
    try {
      await RunnerQueueClient.enqueue(
        await runnerQueueAccess(access, "session"),
        { runnerId: live.runner },
        {
          spec: {
            kind: "key",
            agent: jobAgentOf(context, agent),
            session: live.id,
            key: { id, name, asked },
          },
          agentId: agent.accountId,
          ownerId: agent.ownerId,
        },
      );
      return;
    } catch (error) {
      if (!isFinalRefusal(error)) throw error;
      refused = error instanceof HttpError ? error.type : undefined;
    }
  if (refused === "no-keys-here")
    await tellKey(
      access,
      agent,
      name +
        " was given to you, but it can't be used on this computer: a saved key is set only in githost's own machines and in codespaces",
      asked,
      "given:" + id,
      now,
    );
  else if (asked)
    await tellKey(
      access,
      agent,
      "You've been given " +
        name +
        ", which you asked for. Your machine sets $" +
        name +
        " as it starts, so you should have it now. If it isn't set, your machine was already starting when the key was given, and sets it at its next start",
      asked,
      "given:" + id,
      now,
    );
}

/** POST /session/key-declined: the agent's ask for a key was answered with a no: told (1), which wakes it. */
async function keyDeclined(
  access: Account.ContextAccess,
  body: Inbound.KeyDeclinedMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const { ask, name, by, because } = body;
  await tellKey(
    access,
    agent,
    "You won't be given " +
      name +
      ", which you asked for: " +
      (by === null
        ? (because ?? "the ask has ended")
        : by +
          " said no" +
          (because === null
            ? ". Go on without it, or ask again if you can say more of why you need it"
            : ": “" + because + "”")),
    true,
    "declined:" + ask,
    now,
  );
}

/** Up to three by name, and how many more. */
const listed = (hosts: readonly string[]): string => {
  const named = hosts.slice(0, 3);
  const more = hosts.length - named.length;
  return new Intl.ListFormat("en").format(
    more === 0 ? named : [...named, String(more) + " more"],
  );
};

/** Why a key given to an agent at work isn't in its machine, after "was given to you, but isn't set here". */
const KEY_NOT_SET: Readonly<Record<Inbound.KeyNotSet, string>> = {
  "next-start": " yet: your machine sets it when it next starts",
  "name-taken":
    ": another key or secret of that name is. Your machine's next start sets the nearer of the two",
  "no-room":
    ": your machine has no room for more hosts. Its next start may have, once a key you don't need is taken away",
  "no-host":
    ": it's only for githost's own hosts or Claude's, which no saved key is sent to",
  "not-given":
    ": it isn't for you where you're working now, or was taken back since",
};

/** POST /session/runner-key: what became of a key given while its machine ran (repo's answer-actor.ts): told (1). */
async function runnerKey(
  access: Account.ContextAccess,
  body: Inbound.RunnerKeyMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const { name, notSet, asked, hosts } = body;
  await tellKey(
    access,
    agent,
    notSet === null
      ? "You have " +
          name +
          ": $" +
          name +
          " is set in each command you run from now on. It's a stand-in, not the key: use it as you would the key, and githost puts the real one in on the way to " +
          (hosts.length === 0 ? "the hosts it's for" : listed(hosts)) +
          ", and nowhere else. What you started before doesn't have it"
      : name + " was given to you, but isn't set here" + KEY_NOT_SET[notSet],
    asked,
    body.job,
    now,
  );
}

/**
 * One line to the agent about a key it was given (1). One that asked is woken by it. Said again for the same `event`,
 * it's the same line. Must arrive: a failure throws, so the message is tried again.
 */
const tellKey = (
  access: Account.ContextAccess,
  agent: Account.BotDef,
  said: string,
  asked: boolean,
  event: string,
  now: number,
): Promise<void> =>
  TellingOps.deliverAbout(
    access,
    agent,
    agent.accountId,
    said,
    asked ? "key-asked" : "key",
    now,
    undefined,
    event,
  );

/**
 * The computer the agent sleeps on is back: nothing stands against its session now, so its home, its page and
 * whoever writes to it hear that it rests, and no more that it waits for the computer (githost#944). Not where the
 * computer went again since, or the session sleeps for something else.
 */
function waitsNoMore(
  context: Account.Context,
  body: Inbound.RunnerBackMessage,
): void {
  const lost = lostAsleep(
    SessionSql.selectLive(context.sql, context.entity.accountId),
  );
  if (
    lost === undefined ||
    lost.runner !== body.runner ||
    (lost.offlineAt !== null && lost.offlineAt > body.leftAt)
  )
    return;
  context.storage.transactionSync(() => {
    SessionSql.setWakeRefused(context.sql, lost, null, null);
    recompact(context);
  });
}

/**
 * POST /session/back: a computer whose going offline stopped the agent is back (repo's link-actor.ts
 * link/back). The line its maker got for that incident (lostFold) says so now, and leaves their list: one
 * delivery, which changes only a line that's there. Each agent the computer stopped is told, so every
 * maker who got the line hears, whether or not they own the computer (githost#229). A maker that's an
 * agent got a line of its own, which doesn't fold, so there's nothing to settle. The computer's owner's
 * login, for its page, from the directory (1).
 */
async function runnerBack(
  access: Account.ContextAccess,
  body: Inbound.RunnerBackMessage,
): Promise<void> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  if (context.entity.type !== "Bot") return;
  waitsNoMore(context, body);
  const maker = AgentsSql.selectTree(
    context.sql,
    context.entity.accountId,
  )?.creatorId;
  // The computer's page: its owner's, or its organization's, which its members can read too.
  const owner = (await accountsByIds(context.directory, [body.ownerId])).get(
    body.ownerId,
  );
  const page =
    owner === undefined
      ? TellingOps.AGENTS_PAGE
      : (owner.type === "Organization"
          ? "/orgs/" + encodeURIComponent(owner.login)
          : "") +
        "/settings/runners/" +
        encodeURIComponent(body.runner);
  // Whoever oweLost told: its maker, and a person whose own computer it is.
  const told = new Set([
    maker,
    owner?.type === "User" ? body.ownerId : undefined,
  ]);
  for (const to of told) {
    if (to === undefined || isAgentId(to)) continue;
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "deliver",
      aud: ["repo"],
      acting: { for: to },
      rid: access.rid,
    });
    await InboxClient.deliver(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: to },
      {
        event: "runner-back:" + body.runner + ":" + String(body.at),
        repo: null,
        subject: {
          type: "AccountNotice",
          id: "runner-lost:" + body.runner + ":" + String(body.leftAt),
          title: body.name + " is back online",
          url: page,
        },
        reason: "account",
        involved: null,
        actor: null,
        retiredMentionId: null,
        watch: null,
        state: null,
        look: false,
        settled: true,
        admin: false,
        reach: null,
        at: body.at,
      },
    );
  }
}

/**
 * POST /session/removed: a remove job's answer (repo's answer-actor.ts). Whoever asked hears how it
 * went (1), and the agent (1), whose folder it was.
 */
async function runnerRemoved(
  access: Account.ContextAccess,
  body: Inbound.RunnerRemovedMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const what = body.ok
    ? "Removed " +
      body.path +
      " from " +
      agent.login +
      "'s folder, freeing " +
      gb(body.bytes ?? 0) +
      (body.saved === false
        ? ", but it's not yet out of its saved home" +
          (body.why === null ? "" : " (" + body.why + ")") +
          ": the next save drops it"
        : "")
    : "Couldn't remove " +
      body.path +
      " from " +
      agent.login +
      "'s folder: " +
      (body.why ?? "its runner didn't say why");
  if (body.by !== null && body.by !== agent.accountId)
    await TellingOps.tellAbout(access, agent, body.by, what, "removed", now);
  await TellingOps.tellAbout(
    access,
    agent,
    agent.accountId,
    what,
    "removed",
    now,
  );
}

/** Bytes as people read a disk: GB, one decimal place. */
const gb = (bytes: number): string => (bytes / 1e9).toFixed(1) + " GB";

/** What takes the most of a disk, as a sentence; nothing where that wasn't counted. */
function largestWords(folders: readonly DiskFolder[] | undefined): string {
  if (folders === undefined) return "";
  const named = folders.map((f) => f.path + " (" + gb(f.bytes) + ")");
  return (
    (named.length === 1
      ? "Its largest folder is "
      : "Its largest folders are ") +
    new Intl.ListFormat("en").format(named) +
    ". "
  );
}

/**
 * POST /session/disk: what the agent's container's disk came to (repo's disk-ops.ts). The agent hears
 * that it's filling, so it can free space while it still can (1). Whoever made it, who can start it again
 * larger, hears only what the agent hasn't put right (githost#891): the disk is still low a while later, or
 * is full, or the agent is asleep. Room again takes that back.
 */
async function runnerDisk(
  access: Account.ContextAccess,
  body: Inbound.RunnerDiskMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (body.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  if (body.says === "room") {
    OwedOps.madeRoom(context);
    return;
  }
  const asleep =
    SessionSql.selectLive(context.sql, agent.accountId)?.state === "asleep";
  const state =
    body.says === "full"
      ? "full"
      : body.free < body.total * 0.05
        ? "nearly full"
        : "filling";
  const is =
    " disk is " +
    state +
    ": " +
    gb(body.free) +
    " free of " +
    gb(body.total) +
    " (" +
    String(Math.floor((body.free / body.total) * 100)) +
    "%). ";
  const largest = largestWords(diskLargestOf(body.largest));
  const makerHears = body.says !== "low" || asleep;
  if (body.says !== "still-low")
    await TellingOps.tellAbout(
      access,
      agent,
      agent.accountId,
      "Your" +
        is +
        largest +
        "Free space now: remove clones, build output and caches you no longer need. Once it's full, " +
        "nothing can run, rm included, and your work since the last save can't be kept. " +
        (makerHears
          ? "Whoever made you has been told."
          : "Whoever made you is told if it's still low in 10 minutes."),
      "disk",
      now,
    );
  // As it is once the agent has been told: a session that ended meanwhile took its disk with it.
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (live === undefined || !makerHears) return;
  TellingOps.oweMaker(
    context,
    agent,
    live.id,
    agent.login +
      "'s" +
      is +
      (body.says === "still-low"
        ? "It was told to free space, and hasn't freed enough. "
        : asleep
          ? "It's asleep, so it isn't freeing any. "
          : "It has been told to free space. ") +
      largest +
      "To give it more, stop it and start it again with a larger size. It keeps its files and its " +
      "conversation, but anything it's running is cut off.",
    "disk",
    now,
  );
}

/**
 * POST /session/limited: the agent's container stops at `endsAt` (ms) because its account used the
 * month's machine time (the engine's container-life.ts, by api's /api/runner/limited). The agent hears
 * it at once, in the turn it's in (1); asleep, it has no work to save and hears nothing. Throws when that fails, and the
 * engine says it again: the same `endsAt` is one line however often it's said.
 */
async function machineLimited(
  access: Account.ContextAccess,
  endsAt: number,
  now: number,
): Promise<void> {
  // Its owner's runner alone: 404 for anyone else.
  endedOf(access);
  const agent = access.context.entity;
  if (agent.type !== "Bot") return;
  const live = SessionSql.selectLive(access.context.sql, agent.accountId);
  if (live === undefined || live.state === "asleep") return;
  const minutes = Math.max(1, Math.round((endsAt - now) / 60_000));
  await TellingOps.deliverAbout(
    access,
    agent,
    agent.accountId,
    // What to do and by when comes first.
    "Save your work now: this machine stops in " +
      (minutes === 1 ? "a minute" : String(minutes) + " minutes") +
      ", at this account's monthly limit on cloud machines. You carry on when the limit is raised or the month turns.",
    "machine-limit",
    now,
    undefined,
    endsAt,
  );
}

/** How a lost computer's queue words why its sessions are asleep (repo's link-actor.ts lostWhy). */
const LOST_WHY = /^machine-lost: (.+) went offline$/;
/** Why a session is asleep on a computer its person stopped, by name (repo's link-actor.ts stoppedWhy). */
const STOPPED_WHY = /^(.+) was stopped by its person$/;

/**
 * The person who answers for the agent: the first up its chain, else its owner. Work left on its
 * computer is theirs to get back; an agent above it can't reach there.
 */
function personOf(context: Account.Context, agent: Account.BotDef): number {
  const chain = AgentsSql.selectTree(context.sql, agent.accountId)?.chain;
  return chain?.find((id) => !isAgentId(id)) ?? agent.ownerId;
}

/**
 * A turn ran (its usage came in, priced: Claude answered it) on a session whose newest move was a
 * failure: it's back at work, so the failure is cleared. The runner says a failure as the session
 * sleeps, and a return only at its next plain sleep, which an agent working steadily may not reach for
 * an hour, read meanwhile as failed. Only a turn since the session last woke counts: one before it is
 * the failed turn's own report. A quick one is over before its runner says the session runs, so it's counted from
 * when the wake was asked, whichever githost hears of first (githost#821).
 */
function turnRan(context: Account.Context, ref: Session.Ref, at: number): void {
  const session = SessionSql.select(context.sql, ref);
  if (session === undefined || at < awakeSince(session)) return;
  tellAnswered(context, session, at);
  // Tried before its limit's reset, it got through: that reset holds it no more.
  if (triesEarly(session, at)) SessionSql.setEarlyTry(context.sql, ref, 0);
  if (session.wakeRefused === null) return;
  SessionSql.setWakeRefused(context.sql, ref, null, null);
  // Whoever has a line that it failed reads there that it's back.
  OwedOps.lookNow(context);
}

/**
 * Claude answered its first turn since it came up: its home hears whose sign-in that's on, and what limit it had slept
 * on, so that others asleep on it go on sooner (githost#1049). Once each time it comes up, not each turn. A session on
 * a person's own machine is on a sign-in githost doesn't know. Call it in a transaction.
 */
function tellAnswered(
  context: Account.Context,
  session: Session.Val,
  at: number,
): void {
  const { sql, entity } = context;
  if (entity.type !== "Bot" || Machine.onMachine(session.runner)) return;
  // Each waking clears it (moveSession), but for a turn heard of before the move that says it runs.
  const told = session.answerToldAt;
  if (told !== null && (session.state !== "asleep" || told > session.since))
    return;
  const now = Date.now();
  // A quick turn is over before its runner says that it runs: its wait still stands then.
  const slept =
    session.state === "asleep" ? session.waitsUntil : session.wokeFrom;
  SessionSql.setAnswerTold(sql, session, now);
  StreamOps.record(
    context,
    {
      type: "account/answered",
      accountId: entity.accountId,
      about: aboutOf(context, session, "limit", undefined),
      waited: slept !== null && slept > now ? slept : null,
      // By its machine's clock, which may run fast.
      answeredAt: Math.min(at, now),
    },
    now,
  );
  StreamOps.scheduleRecorded(context, now);
}

/** From when a turn is one since `session` last woke: the wake asked of it, or its running move; asleep and unasked, never. */
function awakeSince({
  state,
  since,
  wokenAt,
}: Pick<Session.Val, "state" | "since" | "wokenAt">): number {
  if (state === "running") return Math.min(since, wokenAt ?? since);
  return state === "asleep" && wokenAt !== null && wokenAt >= since
    ? wokenAt
    : Infinity;
}

/**
 * Whether a move is the agent back at work, for whoever heard it wasn't: running after a wait on the
 * limit, or a plain sleep after a refused wake, since a turn got through. Running alone doesn't say so
 * after a refused wake: a wake its runner refuses runs first too. Nor while githost tries it before its limit resets:
 * nobody asked for that, so only one that got through is told, as it next sleeps.
 */
function isBack(
  before: Session.Val,
  body: Session.MovedBody,
  until: number | null,
  now: number,
): boolean {
  return body.state === "running"
    ? before.state !== "starting" &&
        before.waitsUntil !== null &&
        !triesEarly(before, now)
    : body.state === "asleep" &&
        until === null &&
        body.why === null &&
        (before.wakeRefused !== null ||
          // Its machine stopped under the try (cut): only Claude's answer says that it got through.
          (body.cut === undefined
            ? before.earlyTry !== null
            : before.earlyTry === 0));
}

/** Whether githost is trying it before its Claude limit resets, and Claude hasn't answered it (limitPassed). */
const triesEarly = ({ earlyTry }: Session.Val, now: number): boolean =>
  earlyTry !== null && earlyTry > now;

/**
 * Why a machine couldn't bring an agent up, where the wake at its limit's reset may well do better and nobody has
 * anything to do before then. Any other cause is told as ever: its computer left or was stopped, or its sign-in is bad.
 */
const NOT_BROUGHT_UP: ReadonlySet<Cause> = new Set([
  "wake-refused",
  "no-machine",
  "role-unread",
  "secrets-unread",
  "memory-failed",
]);

/**
 * Whether its machine couldn't bring it up for a try nobody asked for (limitPassed): it waits for its limit's reset as
 * before, and nothing failed for anybody to hear of. It's said of one that ran first, and of one still asleep.
 */
function triedInVain(
  body: Session.MovedBody,
  session: Session.Val,
  now: number,
): boolean {
  if (
    body.state !== "asleep" ||
    body.why === null ||
    body.why === Inbound.NOT_RENEWED ||
    (session.state !== "running" && session.state !== "asleep") ||
    !triesEarly(session, now)
  )
    return false;
  const cause = causeOfMove(body, session);
  return cause !== null && NOT_BROUGHT_UP.has(cause);
}

/**
 * Why a move left it not working (causeSaid). In githost's own container there's no sign-in for anyone to
 * redo in place. It calls Claude with its owner's kept key or sign-in (`metered`), so one Claude turned away is
 * `key-refused` (githost#470); or, on Remote Control, with the sign-in its person saved for that, so it's
 * `sign-in-refused`, saved again somewhere else. On a person's own machine they sign in there: `credential`.
 */
function causeOfMove(
  body: Session.MovedBody,
  { metered, place }: Pick<Session.Val, "metered" | "place">,
): Cause | null {
  const cause = causeSaid(body);
  if (cause !== "credential") return cause;
  if (metered) return "key-refused";
  return place === "githost" ? "sign-in-refused" : cause;
}

/**
 * A move's cause: what its runner named, else (or where that's a general one) what its words say, so the session keeps one whoever
 * its runner is. Null for a move that needs none. One auth's table doesn't have yet is read as none.
 */
function causeSaid(body: Session.MovedBody): Cause | null {
  const named = causeOfWire(body.cause);
  if (body.state === "ended") return Ending.causeOfEnd(body.why ?? "", named);
  return body.state === "asleep" && body.why !== null
    ? Ending.causeOfRefusal(body.why, named)
    : null;
}

/** The longest a limit holds an agent asleep: a week's limit, and a day to spare. */
const MAX_WAIT_MS = 8 * 24 * 3_600_000;

/** How soon an agent is woken when its limit had already reset by the time githost heard of it. */
const LATE_WAIT_MS = 60_000;

/**
 * When an asleep move's wait on its owner's Claude limit ends; null: it doesn't wait. One already past
 * ends in a minute, on githost's clock, so an agent heard from late is still woken. The same sleep said
 * again is no move, so it neither moves the wake nor adds one.
 */
function waitOf(body: Session.MovedBody, now: number): number | null {
  const until = body.until;
  if (body.state !== "asleep" || body.why !== null) return null;
  if (typeof until !== "number" || !Number.isSafeInteger(until)) return null;
  return until > now ? Math.min(until, now + MAX_WAIT_MS) : now + LATE_WAIT_MS;
}

/**
 * The agent's own queue at the end of a wait (session/waited): its session, still asleep on the
 * limit, is woken by githost for the agent to carry on (wakeFromQueue's calls). A wait moved later since is queued again
 * for then; a session that ran or ended since, or a spent budget, ends it here. A refused wake ends
 * the wait (the runner's answer is the session's next move); one that may pass is tried again. A
 * queued wake leaves the wait on the session until it runs.
 */
async function tellWaited(
  context: Account.Context,
  message: { readonly session: string; readonly attempt?: number | undefined },
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (
    live === undefined ||
    live.id !== message.session ||
    live.state !== "asleep" ||
    live.waitsUntil === null
  )
    return;
  const now = Date.now();
  if (live.waitsUntil > now) {
    QueueSql.enqueue(
      context.sql,
      { type: "session/waited", session: live.id },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: live.waitsUntil },
    );
    return;
  }
  // The wait stays on the session until it runs (its running move clears it), so that move is said
  // to be back at work. Past `until`, it no longer holds a wake.
  const attempt = (message.attempt ?? 0) + 1;
  const woken = await wakeFromQueue(context, live, "session/waited");
  if (woken === "refused")
    context.storage.transactionSync(() => {
      SessionSql.setWaitsUntil(context.sql, live, null);
      recompact(context);
    });
  if (woken === "later")
    QueueSql.enqueue(
      context.sql,
      { type: "session/waited", session: live.id, attempt },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: now + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
}

/**
 * The agent's own queue, as a session its machine stopped under goes to sleep (session/cut): woken to
 * carry on, the wake saying how it stopped, so the agent checks its work first. Not when anything holds
 * it: it ran, slept on a limit or ended since, the agent was stopped, its goal is done or cleared (there
 * is nothing to carry on with), or its budget is spent (held, as any wake is, till it's funded).
 */
async function tellCut(
  context: Account.Context,
  message: {
    readonly session: string;
    readonly how: string;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const live = SessionSql.selectLive(context.sql, agent.accountId);
  if (
    live === undefined ||
    live.id !== message.session ||
    live.state !== "asleep" ||
    live.waitsUntil !== null ||
    StopOps.factOf(context) !== null
  )
    return;
  const goal = GoalSql.select(context.sql, agent.accountId);
  // What it was told and its model never heard is owed to it, whatever its goal.
  if (
    goal !== undefined &&
    !Goal.isHeld(goal.state) &&
    message.how !== GITHOST_AWAY
  )
    return;
  // Woken only to ask about its goal: one at rest has been asked about since, or there's nothing to ask.
  if (message.how === GOAL_UNASKED && goal?.state !== "working") return;
  const woken = await wakeFromQueue(context, live, "session/cut", message.how);
  if (woken === "later") {
    const attempt = (message.attempt ?? 0) + 1;
    QueueSql.enqueue(
      context.sql,
      { type: "session/cut", session: live.id, how: message.how, attempt },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  }
}

/** A spent budget keeps the agent asleep though something waits for it: its home counts it from now. */
function heldBack(context: Account.Context, now: number): void {
  const { accountId } = context.entity;
  context.storage.transactionSync(() => {
    if (SessionSql.ensureState(context.sql, accountId).heldAt !== null) return;
    SessionSql.setHeld(context.sql, accountId, now);
    recompact(context);
  });
}

/**
 * Wake an asleep session from the agent's own queue, as itself, unless its budget is spent or the repository it works
 * in is deleted, whose restore wakes it (the budget it spends from,
 * at most Budget.MAX_PASSES, and the wake, 1). `later`: it may pass when tried again.
 */
async function wakeFromQueue(
  context: Account.Context,
  live: Session.Val,
  what: string,
  cut?: string,
): Promise<"woken" | "refused" | "later"> {
  const agent = context.entity;
  if (RepoStandsSql.holdsBack(context.sql, live.id)) return "refused";
  try {
    const budget = await BudgetSpendOps.standing(context, crypto.randomUUID());
    if (budget.spentAt !== null) {
      heldBack(context, Date.now());
      return "refused";
    }
    await enqueueWake(
      { context, rid: crypto.randomUUID() },
      live,
      { id: agent.accountId, login: agent.login },
      { asked: false, cut },
    );
    return "woken";
  } catch (error) {
    console.error(
      failureLine(`${what}: waking ${String(agent.accountId)}`, error),
    );
    return error instanceof HttpError && error.status < 500
      ? "refused"
      : "later";
  }
}

/**
 * Keep a session's rest, and the look it asked for in place of any it asked for before. The same rest
 * said again is the one it has: since when it began, and no row written. Said again after whoever it asked
 * wrote back, it's a new one: it asks them again. Call it in a transaction.
 */
function keepRest(
  context: Account.Context,
  live: Session.Ref,
  rest: Session.Rest,
): void {
  const { sql } = context;
  const before = GoalSql.selectRest(sql, live);
  const same = (of: Session.Rest): string =>
    JSON.stringify([
      of.as,
      of.on,
      of.what.map((w) => [
        w.on,
        w.account,
        w.repoId,
        w.thing,
        w.asks === true,
        w.answeredAt ?? null,
      ]),
      of.personOnly,
      of.wakeAt,
      of.lookAt,
    ]);
  if (before !== null && same(before) === same(rest)) return;
  const look = (at: number) =>
    ({ type: "goal/look", session: live.id, at }) as const;
  const looked = before?.lookAt ?? null;
  if (looked !== null && looked !== rest.lookAt)
    QueueSql.delete(sql, look(looked));
  if (rest.lookAt !== null && rest.lookAt !== looked)
    QueueSql.enqueue(sql, look(rest.lookAt), {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: rest.lookAt,
    });
  setRest(context, live, rest);
}

/** Wake an asleep session now for what its rest asked (`at`: its lookAt), as session/rested does. */
function enqueueRestedWake(
  context: Account.Context,
  live: Session.Ref,
  at: number,
): void {
  QueueSql.enqueue(
    context.sql,
    { type: "session/rested", session: live.id, wakeAt: at },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
}

/**
 * What a session rested on has stopped counting (session/rested): woken if it's asleep, for the line that asks it
 * to look at its goal again. Running, it takes that line itself; on its owner's Claude limit,
 * the limit's reset does (session/waited).
 */
async function tellRested(
  context: Account.Context,
  message: {
    readonly session: string;
    readonly wakeAt: number;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const { sql, entity } = context;
  const live = SessionSql.selectLive(sql, entity.accountId);
  const now = Date.now();
  const rest = live === undefined ? null : GoalSql.selectRest(sql, live);
  if (
    entity.type !== "Bot" ||
    live === undefined ||
    live.id !== message.session ||
    live.state !== "asleep" ||
    (live.waitsUntil !== null && live.waitsUntil > now) ||
    StopOps.markOf(context) !== undefined ||
    rest?.lookAt !== message.wakeAt
  )
    return;
  if ((await wakeFromQueue(context, live, "session/rested")) !== "later")
    return;
  const attempt = (message.attempt ?? 0) + 1;
  QueueSql.enqueue(
    sql,
    {
      type: "session/rested",
      session: live.id,
      wakeAt: message.wakeAt,
      attempt,
    },
    {
      priority: Queue.PRIORITY_FOREGROUND,
      scheduled: now + Session.listedRetryMs(attempt),
      failing: true,
    },
  );
}

/**
 * session/told: tell the agent's home what its runner's moves did since it was last told (recompact),
 * and deliver whatever else waits for it.
 */
function tellMoved(context: Account.Context, now: number): void {
  context.storage.transactionSync(() => {
    if (!recompact(context)) StreamOps.schedulePending(context, now);
  });
}

/**
 * Who hears of what an ended session left where it ran: the agent, and its person where work couldn't be pushed. In the
 * move's own step, so a request that stops right after it loses none of them (githost#1092).
 */
function queueLeft(
  context: Account.Context,
  agent: Account.BotDef,
  session: Session.Val,
  /** The session as the move left it; undefined where it moved nothing. */
  moved: Session.Val | undefined,
  body: Pick<Session.MovedBody, "kept"> & {
    readonly cause: Ending.Cause | null;
  },
  /** What became of it, where the agent hears that from this answer. */
  work: Inbound.RetiredWork | undefined,
  now: number,
): void {
  if (work !== undefined)
    TellingOps.queueSaved(
      context,
      agent,
      session,
      work,
      body.kept ?? session.kept,
    );
  // Said once: as it ended, or, ended before its codespace could look, at the first try there.
  // On githost's own machine a retired agent's people hear what to do about it instead (left-ops.ts).
  const left =
    !(body.cause === "retired" && session.place === "githost") &&
    (moved?.state === "ended" ||
      (session.retiredWork === "later" && session.kept === null))
      ? TellingOps.leftLine(agent, body.kept)
      : undefined;
  // The computer it was moved off is back: the agent, at work somewhere else, hears where what it left there is, or
  // it does that work again; and so does its person (githost#237).
  const back =
    moved?.state === "ended" && moved.stopCause === "moved"
      ? TellingOps.movedOffComputer(session)
      : undefined;
  if (back !== undefined) {
    TellingOps.queueSaved(
      context,
      agent,
      session,
      left === undefined ? "saved" : "left",
      body.kept,
    );
    if (left === undefined)
      TellingOps.queueMovedSaved(context, agent, session, back, body.kept);
  }
  if (left !== undefined)
    TellingOps.queueUnsaved(
      context,
      agent,
      left,
      now,
      back === undefined ? undefined : TellingOps.movedFold(session),
    );
}

/**
 * POST /session/moved: a runner moved the session (the githost-session-moved consumer, auth
 * `runner-queue/moved` for this agent). Applied when its seq is past the last applied, by the runner
 * the session is on; anything else changes nothing. A move to asleep tells the agent's Inbox, from its
 * queue (session/asleep), which ends its dead take and judges a wake at once; so does an end with no
 * session open after it, which the Inbox also hears as the session gone (githost#279). But not when it's a wake its runner refused
 * (its `why`): nothing was taken, and judging at once would wake it again as soon as it was refused,
 * for as long as the runner refused. Its Inbox already has the next try, at backoff. Instead the
 * session keeps why, and the first refusal since it last ran tells whoever made the agent (1).
 *
 * Asleep with `until` and no why: its turn met its owner's Claude limit, which resets then. It's
 * asleep as any other, so its Inbox is told, but nothing wakes it before `until` (wakeCheck):
 * the agent's own queue wakes it then (session/waited), and whoever made it hears it's waiting and
 * until when (1), each time a wait begins.
 */
async function sessionMoved(
  access: Account.ContextAccess,
  said: Session.MovedBody,
  now: number,
): Promise<void> {
  const { context } = access;
  // A failed turn's own text is the transcript's: kept, told and shown as its cause alone.
  const heard = {
    ...said,
    why: said.why === null ? null : failedWhy(said.why),
  };
  requireActingFor(access, context.entity.accountId);
  if (heard.agentId !== context.entity.accountId)
    throw invalid("agentId: this agent's");
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const ref = { accountId: agent.accountId, id: heard.session };
  const session = SessionSql.select(context.sql, ref);
  if (session === undefined || session.runner !== heard.runner) return;
  const inVain = triedInVain(heard, session, now);
  const body = inVain
    ? { ...heard, why: null, until: session.earlyTry }
    : heard;
  const notRenewed = body.why === Inbound.NOT_RENEWED;
  // A renewal of it still starting here: its end, which the queue sends first, hasn't been applied yet
  // (a retry put it behind), or it was itself renewed and that one's refusal is on its way. Taken now,
  // the revert would be skipped for good and the old session left stopping while it runs; refused,
  // this move comes back after that end.
  if (notRenewed && session.state === "stopping") {
    const live = SessionSql.selectLive(context.sql, ref.accountId);
    if (live?.state === "starting" && live.renews !== null)
      throw new HttpError({
        status: 503,
        type: "renewal-unsettled",
        message: "the renewal's new session hasn't ended here yet",
        retryAfter: 2,
      });
  }
  const until = waitOf(body, now);
  // Set inside the write below: a property, since a closure's assignment to a `let` isn't seen here.
  const caught: {
    notRenewed: boolean;
    resaid: boolean;
    /** A wake was refused, for the same reason as before or another. */
    refused: boolean;
    /** What became of what it left here, for the agent to hear. */
    left?: Inbound.RetiredWork | undefined;
  } = { notRenewed: false, resaid: false, refused: false };
  const cause = causeOfMove(body, session);
  const again =
    body.state === "asleep" && body.why !== null && cause !== null
      ? Ending.triesAgainAt(cause, session.wakeAgainAt, now)
      : null;
  const moved = context.storage.transactionSync(() => {
    if (body.seq <= session.lastMoveSeq) return undefined;
    // A renewal that didn't start: its runner never said it ended the old session, so that one goes
    // back from the stopping its renew put it in (`Inbound.NOT_RENEWED`). Not if the agent was
    // stopped, revoked or retired since, its renewal was itself asked to stop (askToStop), another session of its is
    // live, or somebody took the agent over meanwhile (handOver): that stopping stands.
    if (
      notRenewed &&
      session.state === "stopping" &&
      SessionSql.selectLive(context.sql, ref.accountId) === undefined
    ) {
      const agent = refreshAgent(context);
      const mayWork =
        StopOps.factOf(context) === null &&
        agent.revokedAt === null &&
        agent.retiredAt === null;
      const renewal = SessionSql.selectLastRenewal(context.sql, ref);
      if (
        (renewal !== undefined && renewal.stoppingAt !== null) ||
        (mayWork && beganUnderAnother(context, session))
      )
        // Its runner may have been told of the renewal's stop alone, as when its person stops everything on a computer.
        queueTellStop(context, ref.id, undefined, now);
      else if (mayWork) {
        SessionSql.revert(context.sql, ref, body.state, now);
        caught.notRenewed = true;
        // There is one: only a start that renews `ref` puts it in the stopping this takes it out of.
        if (renewal !== undefined)
          goesOnAfterAll(context, ref, renewal.id, now);
        // Asleep on its owner's limit: the wake at its reset may have come and gone meanwhile.
        if (body.state === "asleep" && session.waitsUntil !== null)
          QueueSql.enqueue(
            context.sql,
            { type: "session/waited", session: ref.id },
            {
              priority: Queue.PRIORITY_FOREGROUND,
              scheduled: Math.max(now, session.waitsUntil),
            },
          );
      }
    }
    // A resuming session's runner says whether it resumed, as its first running move's why.
    if (
      body.state === "running" &&
      body.why !== null &&
      !notRenewed &&
      session.resumes !== null
    )
      SessionSql.setResumed(context.sql, ref, body.why);
    const after = SessionSql.move(context.sql, ref, body.state, now, {
      ...(body.state === "ended"
        ? stoppedEnd(context, session, { why: body.why, cause })
        : { why: null, cause: null }),
      nativeId: body.nativeId,
      workdir: body.workdir,
      kept: inRepositories(body.kept),
      // Its runner's person stopped everything on it (githost#245): who, as an agent's own stop says.
      by: body.state === "stopping" ? body.by : undefined,
      // Read just before this transaction; unless the revert above moved it since.
      before: caught.notRenewed ? undefined : session,
      said: {
        seq: body.seq,
        until,
        refused: body.why,
        refusedCause: cause,
      },
    });
    // Nothing moved: only that this one was heard, so a retry of it changes nothing.
    if (after === undefined)
      SessionSql.advanceMoveSeq(context.sql, ref, body.seq);
    if (body.state === "ended" && cause === "retired")
      noteSaved(context, session, body, after === undefined, now);
    // A save's answer: nothing of the session moves.
    else if (body.state === "ended" && after === undefined) {
      const work = Inbound.retiredWorkOf(body.work);
      if (work !== undefined)
        caught.left = noteLeft(context, session, body, work, now);
    }
    if (body.state === "ended" && body.deleted !== undefined)
      caught.left ??= noteDeleted(
        context,
        session,
        body.deleted,
        after === undefined,
      );
    // Asleep already, and now refused a wake: the sleep hasn't changed, but why it goes on has.
    // The wake it was asked is over, refused as before or not: nothing woke it, so nothing says so.
    // Whether or not the move wrote its row, as one with a new native id does.
    if (
      !notRenewed &&
      session.state === "asleep" &&
      body.state === "asleep" &&
      body.why !== null
    ) {
      SessionSql.clearWoken(
        context.sql,
        ref,
        needsNews({ ...session, wakeRefused: body.why, stopCause: cause }),
      );
      if (
        after === undefined &&
        (body.why !== session.wakeRefused || cause !== session.stopCause)
      ) {
        SessionSql.setWakeRefused(context.sql, ref, body.why, cause);
        caught.resaid = true;
      }
      caught.refused = true;
    }
    // Refused where it slept, the try before its limit's reset is over too, whatever refused it.
    if (
      session.state === "asleep" &&
      session.earlyTry !== null &&
      body.state === "asleep" &&
      heard.why !== null
    ) {
      SessionSql.setEarlyTry(context.sql, ref, null);
      if (inVain) SessionSql.clearWoken(context.sql, ref, false);
    }
    // When its computer left, where that's why it sleeps: it may have slept long before.
    const leftAt = TellingOps.lostAt(body.incident);
    if (
      body.state === "asleep" &&
      leftAt !== undefined &&
      SessionSql.setOfflineAt(context.sql, ref, leftAt) &&
      after === undefined
    )
      caught.resaid = true;
    // What it ran on, even on a move that changed nothing else: told each time it changes.
    if (body.ran !== null) SessionSql.setRan(context.sql, ref, body.ran);
    // Whether its link is live, likewise.
    if (body.remoteControlLink !== null)
      noteLink(context, ref, body.remoteControlLink, now);
    // The question open in it, or that it's gone, likewise.
    if (
      (body.asking !== null || session.asking !== null) &&
      SessionSql.setAsking(context.sql, ref, body.asking) &&
      after === undefined
    )
      recordNow(context);
    noteSetup(context, session, body.setup ?? null, now);
    noteFailedTurn(context, session, body, now, after === undefined);
    // Its link, which only the login's person reads (withLink), likewise.
    if (body.remoteControlUrl !== null)
      SessionSql.setRemoteControlUrl(context.sql, ref, body.remoteControlUrl);
    // Its home is told off this request (session/told): the move wrote its row as untold, and the
    // pass tells its run from the rows, with every end since told once (recompact). Only the telling
    // moves there. What the move decides (whether it applies, a refused wake, what a stop holds) is
    // decided here and reads the rows here: don't move a check into the pass for the read it saves.
    // Ensured, so a burst of moves leaves one pass.
    if (after !== undefined || caught.resaid || caught.notRenewed)
      QueueSql.ensure(
        context.sql,
        { type: "session/told" },
        { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
      );
    if (after?.state === "asleep" && until !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "session/waited", session: ref.id },
        { priority: Queue.PRIORITY_FOREGROUND, scheduled: until },
      );
    if (again !== null) lookAfterTry(context, ref.id, again);
    // Its turn was over before it was said to be up: the check its end asked for may have found it not up yet.
    if (
      after?.state === "running" &&
      session.state !== "running" &&
      after.doing?.activity === "idle" &&
      after.doing.activitySince === after.since
    )
      activityMoved(context, ref, "idle", now);
    // Its Claude Code is gone, and a timer of its own that came due before it ran is still to be said.
    if (after?.state === "asleep" || after?.state === "ended")
      TimerOps.lookAfter(context, ref.id, now);
    // Its machine stopped under its turn: woken to carry on, unless something holds it (tellCut).
    if (after?.state === "asleep" && until === null && body.cut !== undefined)
      QueueSql.enqueue(
        context.sql,
        { type: "session/cut", session: ref.id, how: body.cut },
        { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
      );
    if (after?.state === "ended") {
      TranscriptOps.sessionEnded(context, ref.id, after.endedAt ?? now);
      if (session.leftAt !== null) askLeft(context, ref, now);
      else askEnded(context, after, now);
      endSeals(context, now);
      // Its computer was taken off githost: a seal verified with its token before goes stale now, as a
      // stop's does, so nothing goes on in its name for the minute a seal is cached.
      if (tookItsMachine(cause)) AgentsOps.bumpVersion(context, now);
    }
    // Asleep, whyever, or ended with nothing open after it: whatever take its plugin held is dead. Its
    // Inbox ends it and judges what waits, keeping the backoff of wakes already said, so a refused wake
    // isn't asked again at once. Ended, it's also told the session is gone, so nothing that session
    // still says takes a message from it (githost#279). A renew's end leaves the new one open, which
    // goes on with the take. One whose session never began has an Inbox nobody listened to, and only
    // this makes it judge messages at all. Queued with the move, so a lost call is tried again.
    const ended =
      after?.state === "ended" &&
      SessionSql.selectOpen(context.sql, ref.accountId) === undefined;
    // One put back asleep has been said so already (goesOnAfterAll).
    if (after?.state === "asleep" || caught.resaid || ended)
      QueueSql.enqueue(
        context.sql,
        {
          type: "session/asleep",
          session: ref.id,
          at: now,
          ...(ended ? { ended: true } : {}),
        },
        { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
      );
    queueLeft(
      context,
      agent,
      session,
      after,
      { ...body, cause },
      caught.left,
      now,
    );
    return after;
  });
  // Back at work after a wait or a refused wake: whoever made it hears (1). Told its renewal didn't
  // start, they hear this one goes on, unless it was put back to sleep, which did no work.
  // Where they have a line that says it isn't, that one says so (owed-ops.ts).
  if (
    (caught.notRenewed
      ? body.state === "running"
      : moved !== undefined && isBack(session, body, until, now)) &&
    !TellingOps.makerHasLine(context)
  )
    await TellingOps.tellMaker(
      access,
      agent,
      agent.login +
        (caught.notRenewed
          ? " is back at work in its session: its renewal didn't start, so that one goes on"
          : " is back at work"),
      "resumed",
      now,
    );
  // Ended unasked, or its start failed: whoever made it hears (1).
  if (moved?.state === "ended" && cause !== null) {
    const starting = session.state === "starting";
    if (cause === "stop-unconfirmed")
      await TellingOps.tellStopUnconfirmed(access, agent, session.id, now);
    else if (!causeRow(cause).asked)
      TellingOps.oweMaker(
        context,
        agent,
        ref.id,
        TellingOps.failure(context, agent, starting ? "start" : "stopped", {
          cause,
          detail: body.why,
        }),
        "ended",
        now,
        TellingOps.foldOf(cause, starting, body.incident ?? undefined),
      );
  }
  const backAsleep = caught.notRenewed && body.state === "asleep";
  if (moved?.state !== "asleep" && !backAsleep && !caught.refused) return;
  if (body.why !== null && !backAsleep) {
    const lost = TellingOps.lostFold(body.why, body.incident);
    // Asleep already as it went, it wasn't stopped by that: whoever wrote to it reads why it's quiet on its page.
    if (
      lost !== undefined &&
      session.state !== "asleep" &&
      !restsWithNothing(session)
    )
      TellingOps.oweLost(context, agent, session, lost, now);
    // While githost is going to try again by itself, nobody has anything to do (stillRefused, or the last
    // refusal, tells them). Refused again for the same reason, it's told already (OwedOps.owe).
    else if (lost === undefined && cause !== null && again === null)
      TellingOps.oweWakeRefused(
        context,
        agent,
        ref.id,
        { cause, detail: body.why },
        now,
      );
  }
  // Each time a wait begins: once a reset, and once more for each try its person asked for before it.
  else if (
    until !== null &&
    session.waitsUntil === null &&
    !backAsleep &&
    !triesEarly(session, now)
  )
    await TellingOps.tellWaiting(access, agent, until, now);
}

/**
 * Whether a session is between turns with nothing of its own going, as its plugin last said: its computer leaving
 * then cuts nothing off, so nobody is told it stopped (githost#944). One that has said nothing may be at work.
 */
const restsWithNothing = (session: Session.Val): boolean =>
  session.doing !== null &&
  session.doing.activity === "idle" &&
  session.doing.waits === null;

/**
 * What was kept of each repository, for the session's record. The files in none are the left aspect's alone, and so are
 * the downloads: what one lacks is named to whoever may have it, and goes when it does (left-ops.ts).
 */
const inRepositories = (
  kept: Session.MovedBody["kept"],
): Session.MovedBody["kept"] =>
  kept
    ?.filter((k) => k.repo !== Inbound.NO_REPOSITORY)
    .map((k) => ({ ...k, download: undefined })) ?? null;

/** How long after a try that couldn't save all of a retired agent's work the next is asked for. */
const SAVE_AGAIN_MS = 24 * 3600_000;

/**
 * In the caller's transaction: what a retire's answer says of the agent's work in a person's codespace. While some of
 * it is still to save it's asked for again a day on, which waits there for the codespace's next start. That ends once
 * it's saved, or never can be. An answer that says nothing of it leaves that as it was.
 */
function noteSaved(
  context: Account.Context,
  session: Session.Val,
  body: Session.MovedBody,
  /** It had ended already, so its move wrote nothing. */
  ended: boolean,
  now: number,
): void {
  const { sql } = context;
  const kept = inRepositories(body.kept);
  if (ended && kept !== null && kept.length > 0)
    SessionSql.setKept(sql, session, kept);
  const work = Inbound.retiredWorkOf(body.work);
  if (work === undefined) return;
  // On githost's own machine: whatever came of it, that was its try (askFolder).
  if (session.place === "githost") {
    if (session.retiredWork === "later")
      endSaving(context, session, body.why ?? "retired", now);
    const saved = work !== "later" && work !== "left";
    const unsaved = body.kept?.some(Inbound.isUnsaved) === true;
    // Kept, though nothing ever ran in it: nobody's work.
    if (!saved && !unsaved && !SessionSql.everRan(sql, session.accountId)) {
      LeftOps.queueForget(context, session.runner);
      return;
    }
    // What it couldn't save is in its saved folder alone, for its people to download (left-ops.ts).
    if (
      LeftOps.note(
        context,
        session.runner,
        body.kept,
        body.why ?? "retired",
        !saved ? "unsaved" : work === "saved" ? "saved" : "none",
      )
    )
      askSaved(context, session, now + SAVE_AGAIN_MS);
    return;
  }
  const waited = session.retiredWork === "later";
  if (work === "later") {
    if (!savesThere(context, session)) return;
    askSaved(context, session, now + SAVE_AGAIN_MS);
  } else if (
    !waited &&
    // Saved before, or never there: a folder or a codespace gone since took nothing with it.
    (work === "gone" || work === "none") &&
    (session.retiredWork === "saved" || session.nativeId === null)
  )
    return;
  SessionSql.setRetiredWork(
    sql,
    session,
    work,
    waited && work === "gone"
      ? GONE_UNSAVED_WHY
      : waited && work === "none"
        ? NOT_THERE_WHY
        : (body.why ?? "retired"),
  );
}

/**
 * In the caller's transaction: what a save's answer says of what an agent left on this machine as it went on somewhere
 * else (askFolder). What there is to tell the agent; undefined for nothing: it works there again, or it's asked again.
 * It never lets a folder go: on githost's own machine one try is made, and the agent's retire makes the next.
 */
function noteLeft(
  context: Account.Context,
  session: Session.Val,
  body: Session.MovedBody,
  work: Inbound.RetiredWork,
  now: number,
): Inbound.RetiredWork | undefined {
  const { sql } = context;
  if (body.kept !== null && body.kept.length > 0)
    SessionSql.setKept(sql, session, body.kept);
  if (session.retiredWork !== "later") return undefined;
  // Retired since: its retire is asked there too, and tries again.
  const retired =
    context.entity.type === "Bot" && context.entity.retiredAt !== null;
  if (work === "later" && retired) return undefined;
  if (session.place === "githost") endSaving(context, session, null, now);
  else if (work === "later") {
    askSaved(context, session, now + SAVE_AGAIN_MS);
    // Its first try there is told of, and each after it only once it comes to something.
    return session.kept === null && body.kept !== null ? work : undefined;
  } else SessionSql.setRetiredWork(sql, session, work, null);
  return retired ? undefined : work;
}

/**
 * In the caller's transaction: what went with its codespace. What there is to tell the agent now: nothing where this is
 * its newest session, since its next start says it.
 */
function noteDeleted(
  context: Account.Context,
  session: Session.Val,
  deleted: DeletedWith,
  /** It had ended already. */
  ended: boolean,
): Inbound.RetiredWork | undefined {
  const { sql, entity } = context;
  if (session.deletedWith !== null) return undefined;
  // It had saved everything before, so there's nothing to say nobody looked at.
  if (ended && deleted.found === null && !leftUnsaved(session))
    return undefined;
  SessionSql.setDeletedWith(sql, session, deleted);
  // Its home was told of its end before: that it never began is news there (githost#981).
  if (ended && session.nativeId === null) recordNow(context);
  return ended &&
    entity.type === "Bot" &&
    entity.retiredAt === null &&
    // A save still asked for there is answered by itself, and that answer tells the agent (noteLeft).
    session.retiredWork !== "later" &&
    SessionSql.selectNewest(sql, session.accountId)?.id !== session.id &&
    lostThere(deleted.found)
    ? "gone"
    : undefined;
}

/**
 * In the caller's transaction: its machine is asked again, at `at`, to save what its agent left there. One ask waits at
 * a time: an answer that comes after its hour ran out moves the one that's waiting (noteUnanswered).
 */
function askSaved(
  context: Account.Context,
  session: Session.Ref,
  at: number,
): void {
  QueueSql.replace(
    context.sql,
    { type: "session/retire", session: session.id, again: true },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: at },
  );
}

/**
 * In the caller's transaction: a running session that nothing takes for is marked unheard. If it
 * still is UNHEARD_TOLD_MS later, whoever answers for it hears (tellUnheard). One that came up less than
 * COMING_UP_MS ago is looked at again when it's had that long (lookUnheard), and marked then if it's still
 * so. `wake`: when what waits for it was said to, or null for a turn its plugin never reported.
 */
function markUnheard(
  context: Account.Context,
  live: Session.Val,
  wake: number | null,
  now: number,
): void {
  const due = live.since + Session.COMING_UP_MS;
  if (now < due) {
    QueueSql.ensure(
      context.sql,
      { type: "session/coming-up", session: live.id, wake },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
    return;
  }
  if (!SessionSql.markUnheard(context.sql, live, now)) return;
  recompact(context);
  QueueSql.enqueue(
    context.sql,
    { type: "session/unheard", session: live.id, at: now },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + Session.UNHEARD_TOLD_MS,
    },
  );
}

/**
 * In the caller's transaction: look at `at` whether the session took what it's woken for, said to it at
 * `wake` (lookUnheard). The Inbox can't be left to ask: its tries for the same causes go on through
 * sleeps, further apart each time, so an agent that never listens is soon asked about no more (#280).
 */
function lookAfterWake(
  context: Account.Context,
  live: Session.Val,
  wake: number,
  at: number,
): void {
  QueueSql.ensure(
    context.sql,
    { type: "session/coming-up", session: live.id, wake },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/**
 * The session/coming-up message, COMING_UP_MS after the session came up: if it still runs and what
 * asked for the mark still holds (no take since the wake, or no word from its plugin), it's marked. One
 * that slept and came up again since has its own time to come up (markUnheard).
 *
 * One on a computer that's offline isn't marked (1 call): a mark offers a restart, which does nothing there, and its
 * computer's queue puts it to sleep soon, saying why (githost#926).
 */
async function lookUnheard(
  context: Account.Context,
  message: { readonly session: string; readonly wake: number | null },
  now: number,
): Promise<void> {
  const before = SessionSql.selectLive(context.sql, context.entity.accountId);
  if (
    before?.id === message.session &&
    before.state === "running" &&
    before.unheardAt === null &&
    runsOnComputer(before) &&
    !heardFor(context, before, message.wake) &&
    (await computerGone({ context, rid: crypto.randomUUID() }, before)) !== null
  )
    return;
  context.storage.transactionSync(() => {
    const { accountId } = context.entity;
    const live = SessionSql.selectLive(context.sql, accountId);
    if (live?.id !== message.session) return;
    // The wake for it is still on its way: its machine boots, or is offline. Looked at again after as long
    // again, so one held for days is looked at a few times. A refused one is over (clearWoken), and so is
    // one that ran and slept again: its Inbox asks for that.
    if (
      live.state === "asleep" &&
      live.wokenAt !== null &&
      live.wokenAt >= live.since &&
      message.wake !== null
    )
      lookAfterWake(
        context,
        live,
        message.wake,
        now + Math.max(Session.COMING_UP_MS, now - live.wokenAt),
      );
    if (live.state !== "running") return;
    if (!heardFor(context, live, message.wake))
      markUnheard(context, live, message.wake, now);
  });
}

/** Whether something took for it since `wake`; for null, whether its plugin has said anything since it came up. */
const heardFor = (
  context: Account.Context,
  live: Session.Val,
  wake: number | null,
): boolean =>
  wake === null
    ? heardSinceUp(live)
    : wake <=
      (SessionSql.selectState(context.sql, live.accountId)?.heardAt ?? 0);

/**
 * Whether its plugin has said anything since the session last came up: a turn or a call
 * (usage-ops.ts noteTurn). `activitySince` is githost's clock, set when the activity changes;
 * `activityAt` is the plugin's, for the same activity said again.
 */
function heardSinceUp(s: Session.Val): boolean {
  return (
    s.doing !== null &&
    (s.doing.activitySince >= s.since || s.doing.activityAt >= s.since)
  );
}

/**
 * In the caller's transaction: its runner sent a turn's transcript, and its plugin hasn't said
 * anything since the session came up. The plugin couldn't reach githost (#470), so the turn ran
 * without reading its session, and nothing sent to it is taken either. It's marked unheard, as when
 * nothing takes what waits (wakeCheck), before anything has been sent to it. That covers a start,
 * whose goal is in its prompt. Reads nothing beyond the row it's given, and writes nothing while the
 * plugin is heard.
 */
function turnUnheard(
  context: Account.Context,
  s: Session.Val,
  now: number,
): void {
  if (s.state !== "running" || s.unheardAt !== null || heardSinceUp(s)) return;
  markUnheard(context, s, null, now);
}

/**
 * In the caller's transaction: its plugin reports for the first time since the session came up.
 * If the session was marked unheard meanwhile, its plugin has reached githost now, so the mark goes.
 */
function pluginHeard(
  context: Account.Context,
  s: Session.Val,
  now: number,
): void {
  if (s.unheardAt === null || heardSinceUp(s)) return;
  if (!SessionSql.markHeard(context.sql, s)) return;
  SessionSql.logUnheard(s, s.unheardAt, now, "listen");
  recompact(context);
}

/** Whether an asleep session was given what waited and never took it (causes.ts needsNews). */
function needsNews(asleep: Session.Val): boolean {
  const ending = Ending.endingOf({
    state: "asleep",
    endedWhy: null,
    wakeRefused: asleep.wakeRefused,
    waitsUntil: asleep.waitsUntil,
    wakeAgainAt: null,
    exhausted: false,
    by: null,
    cause: asleep.stopCause,
  });
  return ending !== null && causeRow(ending.cause).needsNews === true;
}

/**
 * Whether an asleep session gave up on all that waits, whose newest came at `newest`: its Inbox offers
 * that again as it sleeps, and waking for it would start it over and over.
 */
const triedAlready = (live: Session.Val, newest: number | undefined): boolean =>
  live.state === "asleep" &&
  newest !== undefined &&
  newest <= live.since &&
  needsNews(live);

/**
 * Whether the person it answers to has written to it since `since`: they may know that its Claude limit has lifted
 * early, so it tries once (githost#1049). Refused again, it sleeps from then, until the date Claude gives now. Not
 * for an agent's message: agents write often, and each would be another refused try. `asked` names only the newest
 * from anyone it answers to, so an agent above it writing just after its person would hide them: their own message
 * is looked for as well.
 */
function personAskedSince(
  context: Account.Context,
  agent: Account.BotDef,
  { asked, wrote = [] }: Session.WakeCheckBody,
  since: number,
): boolean {
  const said = [
    ...(asked === undefined ? [] : [asked]),
    ...wrote.filter((w) => w.on === null),
  ].filter((w) => w.at > since);
  if (said.length === 0) return false;
  const person = personOf(context, agent);
  return said.some((w) => w.by === person);
}

/**
 * When its Inbox tries next, kept as each try is judged, whatever that comes to. Not for one whose computer went
 * offline: that one waits for the computer, and moves (movesAt).
 */
function noteAgain(context: Account.Context, at: number | null): void {
  context.storage.transactionSync(() => {
    const live = SessionSql.selectLive(context.sql, context.entity.accountId);
    if (live === undefined || Machine.onMachine(live.runner)) return;
    const again = lostAsleep(live) === undefined ? at : null;
    if (again === live.wakeAgainAt) return;
    SessionSql.setWakeAgainAt(context.sql, live, again);
    if (live.state !== "asleep" || live.wakeRefused === null) return;
    // Its home's listing says when, too. This try may come to no refusal of its own (its budget spent by then, say),
    // so what follows the next is asked for here as well.
    recompact(context);
    if (again !== null) lookAfterTry(context, live.id, again);
  });
}

/** In the caller's transaction: just after githost was to try again at `at`, whether it did is looked at (stillRefused). */
const lookAfterTry = (
  context: Account.Context,
  session: string,
  at: number,
): void => {
  QueueSql.ensure(
    context.sql,
    { type: "session/still-refused", session, at },
    {
      priority: Queue.PRIORITY_FOREGROUND,
      scheduled: at + Ending.AGAIN_LATE_MS,
    },
  );
};

/**
 * The session/still-refused message: githost was to try again at `message.at` and hasn't, and no newer try was
 * said, so none is coming. Its page says why it stays asleep, and whoever answers for it hears.
 */
function stillRefused(
  context: Account.Context,
  message: { readonly session: string; readonly at: number },
): void {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  context.storage.transactionSync(() => {
    const live = SessionSql.selectLive(context.sql, agent.accountId);
    if (live?.id === message.session && live.wakeAgainAt === message.at)
      gaveUpOn(context, agent, live, Date.now());
  });
}

/** In the caller's transaction: githost won't try again by itself to wake `live`, whose last wake was refused. */
function gaveUpOn(
  context: Account.Context,
  agent: Account.BotDef,
  live: Session.Val,
  now: number,
): void {
  SessionSql.setWakeAgainAt(context.sql, live, null);
  const { stopCause: cause, wakeRefused: detail } = live;
  if (live.state !== "asleep" || cause === null || detail === null) return;
  if (causeRow(cause).passes !== true || lostAsleep(live) !== undefined) return;
  recompact(context);
  TellingOps.oweWakeRefused(context, agent, live.id, { cause, detail }, now);
}

/**
 * POST /session/wake-check (the wake consumer, auth `inbox/wake` for this agent): something addressed
 * to the agent waits; does it wake, and where does its session run? Whoever caused it, an asleep
 * session wakes, unless the budget it spends from is spent, it's asleep on its owner's Claude
 * limit, or it never took what waits and nothing newer has come (triedAlready). What's addressed to it is its
 * Inbox's to say, after its mutes and its roles.
 * With no live session, one someone canceled may be gone on with (wakeCanceled).
 * Running: nothing takes its deliveries, so it's marked unheard (unless a take came since, and once it's
 * had time to come up, and on somebody's computer once that would be known to be offline), never woken. The budget it spends from says how it stands (1 call, and 1 for each it's passed on to).
 */
async function wakeCheck(
  access: Account.ContextAccess,
  body: Session.WakeCheckBody,
  now: number,
): Promise<Session.WakeCheck> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  const agent = context.entity;
  if (agent.type !== "Bot") return { wake: false, why: "no-session" };
  takeAnswers(context, body.wrote ?? []);
  noteAgain(context, body.again ?? null);
  const up = (): Session.Val | undefined => {
    const live = SessionSql.selectLive(context.sql, agent.accountId);
    return live?.state === "starting" ? undefined : live;
  };
  // Its start waits in a codespace its person stopped, and they've written to it: their word lets it go on,
  // as it does an agent stopped in the middle of its turn (repo's codespace-ops.ts, asked).
  const waits = SessionSql.selectLive(context.sql, agent.accountId);
  if (
    waits?.state === "starting" &&
    body.asked?.by === agent.ownerId &&
    heldAskOf(context, waits)?.reason === "stopped"
  )
    return {
      wake: true,
      runner: waits.runner,
      session: waits.id,
      ownerId: agent.ownerId,
      agent: jobAgentOf(context, agent),
    };
  if (up() === undefined) return await wakeCanceled(access, agent, body, now);
  const budget = await BudgetSpendOps.standing(context, access.rid);
  // After the await: its session as it stands now.
  const live = up();
  if (live === undefined) return { wake: false, why: "no-session" };
  // Asleep on a person's own machine: nothing githost can wake; resumed there, it's running again.
  if (Machine.onMachine(live.runner) && live.state !== "running")
    return { wake: false, why: "no-session" };
  if (budget.spentAt !== null) {
    if (live.state === "asleep") heldBack(context, now);
    return { wake: false, why: "budget" };
  }
  // Asleep on its owner's Claude limit: githost wakes it when that resets (session/waited).
  if (
    live.state === "asleep" &&
    live.waitsUntil !== null &&
    now < live.waitsUntil &&
    !personAskedSince(context, agent, body, live.since)
  )
    return { wake: false, why: "waiting" };
  if (triedAlready(live, body.newest)) return { wake: false, why: "tried" };
  // Asleep on a computer that's offline: its wake is held there, and once it has waited long enough it starts
  // elsewhere if it may.
  if (lostAsleep(live) !== undefined && now < movesAt(live))
    moveLater(context, live);
  else if (lostAsleep(live) !== undefined) {
    // Whoever asked, else whoever woke it, as below.
    const by = body.asked?.by ?? wokenByOf(body, agent.accountId);
    const moved = await startElsewhere(
      access,
      live,
      by === null
        ? undefined
        : {
            by,
            from: body.from?.by === by ? body.from : null,
            also: alsoOf(body),
          },
      budget,
      now,
    );
    if (moved !== undefined) return moved;
  }
  if (live.state === "running") {
    // A take since this wake was said: it's listening, whatever came first.
    const state = SessionSql.ensureState(context.sql, agent.accountId);
    if (body.at > state.heardAt && live.unheardAt === null)
      context.storage.transactionSync(() => {
        // Its computer may be what's gone, and nobody knows that until it has been silent for some minutes.
        if (runsOnComputer(live))
          lookAfterWake(
            context,
            live,
            body.at,
            now + Session.COMPUTER_SILENT_MS,
          );
        else markUnheard(context, live, body.at, now);
      });
    return { wake: false, why: "running" };
  }
  if (beganUnderAnother(context, live))
    return await renewTakenOver(access, live, body, budget, now);
  // The consumer queues this wake: the session says who it was for ("Woken by …").
  const by = wokenByOf(body, agent.accountId);
  const from = body.from?.by === by ? body.from : undefined;
  const theirs =
    live.earlyTry !== null &&
    personAskedSince(context, agent, body, live.since);
  context.storage.transactionSync(() => {
    // Its person wrote, so a try that githost had begun by itself is theirs: they hear how it goes.
    if (theirs) SessionSql.setEarlyTry(context.sql, live, null);
    SessionSql.markWoken(
      context.sql,
      live,
      by,
      now,
      from ?? null,
      alsoOf(body),
    );
    lookAfterWake(context, live, body.at, now + Session.COMING_UP_MS);
  });
  return {
    wake: true,
    runner: live.runner,
    session: live.id,
    ownerId: agent.ownerId,
    agent: jobAgentOf(context, agent),
  };
}

/**
 * Something wakes an agent that somebody took over while it slept, or was at work: it begins afresh in the same
 * folder, as Renew… does, since whoever it answers to now can't read the conversation it had (githost#835). It
 * starts as the person who took it over, whatever woke it. A refusal leaves it asleep, with why (afreshRefused), and
 * what waits waits for the next wake. Calls: that person's login (1) and standing (1), and the start's own.
 */
async function renewTakenOver(
  access: Account.ContextAccess,
  live: Session.Val,
  body: Session.WakeCheckBody,
  budget: Budget.Standing,
  now: number,
): Promise<Session.WakeCheck> {
  const { context } = access;
  const { accountId } = context.entity;
  const not = (why: string): Session.WakeCheck => {
    console.info(
      "session/wake-check: an agent taken over isn't begun afresh",
      accountId,
      why,
    );
    return { wake: false, why: "no-session" };
  };
  const person = chainOf(context).at(-1);
  const by = person === undefined ? null : await standingNow(access, person);
  if (by === null) return not("the person it answers to can't start it");
  try {
    const started = await startAs(
      access,
      by,
      {
        runner: null,
        goal: null,
        message: null,
        fresh: true,
        resume: false,
      },
      {
        budget,
        limit: undefined,
        asked: body.asked?.by === by.id,
        asleep: true,
      },
      null,
      now,
      undefined,
      { owner: null },
    );
    const woken = wokenByOf(body, accountId);
    context.storage.transactionSync(() => {
      SessionSql.markWoken(
        context.sql,
        { accountId, id: started.id },
        woken,
        now,
        body.from?.by === woken ? body.from : null,
        alsoOf(body),
      );
    });
    return { wake: false, why: "started" };
  } catch (error) {
    if (!(error instanceof HttpError) || !isFinalRefusal(error)) throw error;
    // It came up, was stopped or was revoked meanwhile: nothing went wrong.
    if (error.status !== 409 && error.type !== "revoked")
      afreshRefused(context, live, error, now);
    return not(error.type ?? "refused");
  }
}

/** Why an agent can't begin afresh on the machine it sleeps on, by the refusal of that machine (runner's pick-refused.ts). */
const NO_MACHINE_CAUSE: Readonly<Record<string, Cause>> = {
  "not-allowed": "not-theirs",
  // Its owner has that machine no more, or a person chose somewhere else for it since: it's stopped, then started there.
  "no-runner": "not-theirs",
  "not-there": "not-theirs",
  "no-container": "no-key",
};

/** `live`, taken over while it slept, couldn't begin afresh: its page says why, and the person who answers for it hears (1). */
function afreshRefused(
  context: Account.Context,
  live: Session.Val,
  error: HttpError,
  now: number,
): void {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const cause =
    NO_MACHINE_CAUSE[error.type ?? ""] ??
    (isCause(error.type)
      ? error.type
      : Ending.causeOfRefusal(error.message, null));
  context.storage.transactionSync(() => {
    const still = SessionSql.selectLive(context.sql, agent.accountId);
    if (still?.id !== live.id || still.state !== "asleep") return;
    SessionSql.setWakeRefused(context.sql, still, error.message, cause);
    recompact(context);
    // The person's, and not whoever made it: it was to start as them, and only a person can put this right.
    OwedOps.owe(
      context,
      {
        to: personOf(context, agent),
        as: "person",
        kind: "wake-refused",
        session: still.id,
        ...TellingOps.failure(context, agent, "wake", {
          cause,
          detail: error.message,
        }),
      },
      now,
    );
  });
}

/**
 * Its last session was canceled, or stopped by a suspension since lifted, which leaves the agent
 * reachable: something addressed to it after that, by its owner or someone in its chain, or a message from an
 * owner of its organization (ownerAsked), starts it again, going on with the same conversation. Checks, what it follows and what anyone else writes
 * to it wait until it runs, or a cancel wouldn't hold.
 *
 * It starts on the standing of whoever started the canceled session, as they stand now, since the
 * conversation ran on their terms: whoever canceled it only wanted it to stop. They may no longer be
 * able to start it, as when they've left the organization and somebody took the agent over (githost#835):
 * then it starts as whoever asked, if they may start it themselves, as pressing Start would. An owner of its
 * organization who isn't above it always starts it as themselves: on the starter's standing, their message would
 * run it on a member's computer that they may not use by hand (githost#902).
 *
 * One start for a cancel, however many messages come: the new session is live at once, and only what
 * came after the newest session began counts. A refusal is an answer, not a failure: what's
 * waiting still waits, and whoever asked is told why, once for what they wrote and each reason (githost#902). Calls: the starter's login (1), an organization's people or an agent's limits
 * (1 each), the budget (wakeCheck's own), the owner's runner pick (1).
 */
async function wakeCanceled(
  access: Account.ContextAccess,
  bot: Account.BotDef & Account.Val,
  body: Session.WakeCheckBody,
  now: number,
): Promise<Session.WakeCheck> {
  // Each answer that starts nothing is logged with why, so a message that didn't start the agent
  // can be read from the logs.
  const not = (
    why: string,
    answer: Session.WakeCheck = { wake: false, why: "no-session" },
  ): Session.WakeCheck => {
    console.info(
      "session/wake-check: a canceled session isn't gone on with",
      context.entity.accountId,
      why,
    );
    return answer;
  };
  const { context } = access;
  const who = await whoAsked(access, bot, body);
  if (typeof who === "string") return not(who);
  const { asked, canceled, owner } = who;
  const tell = async (error: HttpError): Promise<void> => {
    const title =
      bot.login + " didn't start again: " + assignWhy(error, bot.login);
    // What waits is judged again with each thing that comes: they've heard of this one, unless something else is in
    // the way now, as when it's been funded and has no computer to start on.
    const told = OwedOps.unstartedFor(context, asked.by);
    if (told !== undefined && told.at >= asked.at && told.said === title)
      return;
    await TellingOps.tellNotStarted(
      access,
      bot,
      asked.by,
      {
        title,
        url: agentPage(bot.login),
        // Funding tells its Inbox, which has what waits judged again.
        ...(error.type === "budget" ? { waits: "budget" } : {}),
      },
      error.type === "revoked",
      now,
      asked.at,
    );
  };
  // Its person's word since it was stopped has it try.
  if (
    canceled.waitsUntil !== null &&
    now < canceled.waitsUntil &&
    !personAskedSince(
      context,
      bot,
      body,
      SessionSql.selectStoppedAt(context.sql, canceled) ?? Infinity,
    )
  )
    return not("waiting", { wake: false, why: "waiting" });
  const budget = await BudgetSpendOps.standing(context, access.rid);
  if (budget.spentAt !== null) {
    await tell(spent(bot, budget));
    return not("budget", { wake: false, why: "budget" });
  }
  const starter = startsFor(context, canceled);
  const by =
    owner ??
    (await standingNow(access, starter)) ??
    (asked.by === starter ? null : await standingNow(access, asked.by));
  if (by === null)
    return not("neither its starter nor whoever asked can start it now");
  const agent = by.rank === "agent";
  try {
    const limit =
      by.rank === "agent"
        ? limitOf(await AgentsOps.requireStartsAgents(access, by))
        : undefined;
    // After the awaits: started, suspended or retired meanwhile, it's left as it is.
    const still = goesOnAfter(context, asked, owner !== undefined);
    if (typeof still === "string" || still.id !== canceled.id)
      return not("started, stopped or retired meanwhile");
    const started = await startAs(
      access,
      by,
      {
        runner: null,
        goal: null,
        message: null,
        fresh: false,
        resume: true,
      },
      // githost wakes it in their name: nobody acts now.
      { budget, limit, asked: false },
      null,
      now,
      undefined,
      { owner: agent ? context.entity.ownerId : null },
    );
    context.storage.transactionSync(() => {
      SessionSql.markWoken(
        context.sql,
        { accountId: context.entity.accountId, id: started.id },
        asked.by,
        now,
        body.from?.by === asked.by ? body.from : null,
        alsoOf(body),
      );
    });
    return { wake: false, why: "started" };
  } catch (error) {
    if (!isFinalRefusal(error)) {
      console.error(
        failureLine(
          "session/wake-check: going on with a canceled session failed",
          error,
        ),
      );
      throw error;
    }
    if (!(error instanceof HttpError)) return not("refused");
    // Started meanwhile: that session reads what they wrote.
    if (error.type !== "busy") await tell(error);
    return not(error.type ?? "refused");
  }
}

/** Whose word starts a canceled agent again, and the session it goes on from; or why nobody's does, for the logs. */
async function whoAsked(
  access: Account.ContextAccess,
  bot: Account.BotDef,
  body: Session.WakeCheckBody,
): Promise<
  | {
      readonly asked: Inbound.WakeAsked;
      readonly canceled: Session.Val;
      /** What they are to it, where they asked as an owner of its organization. */
      readonly owner: Stop.Standing | undefined;
    }
  | string
> {
  const { context } = access;
  const asked = askedOf(context, body);
  let why = "nobody it answers to asked";
  if (asked !== undefined) {
    const canceled = goesOnAfter(context, asked);
    if (typeof canceled !== "string")
      return { asked, canceled, owner: undefined };
    why = canceled;
  }
  const written = await ownerAsked(access, bot, body);
  if (written === undefined) return why;
  // Judged again after the awaits, and by when the owner wrote, which may be before the newest message.
  const canceled = goesOnAfter(context, written.asked, true);
  return typeof canceled === "string" ? canceled : { ...written, canceled };
}

/**
 * The newest message to an organization's agent from an owner of the organization who isn't above the agent, and what
 * they are to it as it's about to start: they may start it by hand, so their message does too (githost#902).
 * Only a person's own message counts. An agent's never does, or two agents writing to each other would undo
 * somebody's End session. A person's own agent has no such owners. Calls: the writers' logins (1) and the
 * organization's people (1), and none where no message could start it.
 */
async function ownerAsked(
  access: Account.ContextAccess,
  bot: Account.BotDef,
  body: Session.WakeCheckBody,
): Promise<
  | { readonly asked: Inbound.WakeAsked; readonly owner: Stop.Standing }
  | undefined
> {
  const written = outsideWrote(access.context, bot, body.wrote ?? []);
  const newest = written[0];
  if (
    newest === undefined ||
    typeof goesOnAfter(access.context, newest, true) === "string"
  )
    return undefined;
  return (await ofOwners(access, written))[0];
}

/** The messages to an organization's agent that people who aren't above it wrote, newest first; a person's own has none. */
function outsideWrote(
  context: Account.Context,
  bot: Account.BotDef,
  wrote: readonly Inbound.WakeWrote[],
): readonly Inbound.WakeWrote[] {
  // Most checks carry no message from anybody else, so they read nothing here.
  const messages = wrote.filter(
    (w) => w.on === null && !isAgentId(w.by) && w.by !== bot.ownerId,
  );
  if (messages.length === 0) return [];
  const chain = chainOf(context);
  if (chain.length === 0 || chain.at(-1) === bot.ownerId) return [];
  return messages
    .filter((w) => !chain.includes(w.by))
    .toSorted((a, b) => b.at - a.at);
}

/** Those of `written` by owners of the agent's organization as it is now, and what they are to it (2 calls). */
async function ofOwners(
  access: Account.ContextAccess,
  written: readonly Inbound.WakeWrote[],
): Promise<
  readonly {
    readonly asked: Inbound.WakeAsked;
    readonly owner: Stop.Standing;
  }[]
> {
  const { accounts } = await namedByIds(
    access.context.directory,
    written.map((w) => w.by),
  );
  const people = [...accounts.values()].map(({ id, login }) => ({
    id,
    kind: "user" as const,
    login,
  }));
  const standings = await StopOps.standingsOf(access, people);
  return written.flatMap(({ by, at }) => {
    const owner = standings.find((s) => s?.id === by);
    return owner?.rank === "owner" ? [{ asked: { by, at }, owner }] : [];
  });
}

/** What `id` is to this agent now; null where they're gone or couldn't start it. 2 calls at most. */
async function standingNow(
  access: Account.ContextAccess,
  id: number,
): Promise<Stop.Standing | null> {
  const login = await starterLogin(access.context, id);
  if (login === undefined) return null;
  const kind = isAgentId(id) ? "agent" : "user";
  const [by] = await StopOps.standingsOf(access, [{ id, kind, login }]);
  return by ?? null;
}

/**
 * Who started a session, by login: a person's, or an agent's (githost#279). An agent's id is never an
 * account's, so `accountsByIds` alone reads an agent that started it as gone. One directory read.
 */
async function starterLogin(
  context: Account.Context,
  starter: number,
): Promise<string | undefined> {
  const named = await namedByIds(context.directory, [starter]);
  return (isAgentId(starter) ? named.agents : named.accounts).get(starter)
    ?.login;
}

/**
 * Started again after a stop of everyone under one above it (stop-walk-ops.ts resume): the session
 * that stop ended at work, `stopped`, goes on with its conversation, on the standing of whoever started
 * it as they stand now, as after a cancel (wakeCanceled). `ending`: that session hasn't ended yet. Why
 * it couldn't, for a person to read. Undefined when it went on, or there's nothing to go on with: it
 * was stopped again, or has a newer session.
 *
 * `null`: it wasn't working, so its Inbox is asked to judge what came while it was stopped (queued:
 * session/asleep).
 */
async function goOnAfterStop(
  context: Account.Context,
  stopped: string | null,
  now: number,
): Promise<"ending" | { readonly refused: string } | undefined> {
  const { sql, entity } = context;
  const rid = crypto.randomUUID();
  if (entity.type !== "Bot") return undefined;
  if (stopped === null) {
    const last = SessionSql.selectNewest(sql, entity.accountId);
    if (last === undefined || StopOps.markOf(context) !== undefined)
      return undefined;
    context.storage.transactionSync(() =>
      QueueSql.enqueue(
        sql,
        { type: "session/asleep", session: last.id, at: now, again: true },
        { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
      ),
    );
    return undefined;
  }
  const due = (): Session.Val | "ending" | undefined => {
    if (entity.retiredAt !== null || entity.revokedAt !== null)
      return undefined;
    if (StopOps.markOf(context) !== undefined) return undefined;
    const open = SessionSql.selectOpen(sql, entity.accountId);
    if (open !== undefined)
      return open.state === "stopping" ? "ending" : undefined;
    const last = resumable(sql, entity.accountId, { resume: true });
    return last?.id === stopped ? last : undefined;
  };
  const last = due();
  if (last === undefined || last === "ending") return last;
  if (RepoStandsSql.holdsBack(sql, last.id))
    return {
      refused:
        "the repository it worked in was deleted. If that's restored, it goes on",
    };
  const access: Account.ContextAccess = {
    context,
    caller: { kind: "anonymous" },
    rid,
    admitted: { onlyAsAdmin: false, reason: undefined },
  };
  const budget = await BudgetSpendOps.standing(context, rid);
  if (budget.spentAt !== null) return { refused: "its budget is spent" };
  const starter = startsFor(context, last);
  const login = await starterLogin(context, starter);
  const agent = isAgentId(starter);
  const [by] =
    login === undefined
      ? []
      : await StopOps.standingsOf(access, [
          { id: starter, kind: agent ? "agent" : "user", login },
        ]);
  if (by === null || by === undefined)
    return {
      refused: (login ?? "whoever started it") + " may not start it anymore",
    };
  try {
    const limit =
      by.rank === "agent"
        ? limitOf(await AgentsOps.requireStartsAgents(access, by))
        : undefined;
    // After the awaits: started, stopped or retired meanwhile, it's left as it is.
    const still = due();
    if (still === "ending" || still?.id !== last.id) return undefined;
    await startAs(
      access,
      by,
      { runner: null, goal: null, message: null, fresh: false, resume: true },
      // githost goes on in the starter's name: nobody acts now.
      { budget, limit, asked: false },
      null,
      now,
      undefined,
      { owner: agent ? entity.ownerId : null },
    );
    // Whichever brought it back, the stop or the repository, it goes on once.
    RepoStandsSql.letGo(sql, last.id);
    return undefined;
  } catch (error) {
    if (!isFinalRefusal(error) || !(error instanceof HttpError)) throw error;
    return { refused: error.message };
  }
}

/** A move that doesn't happen, said in the log: the wake goes to its computer as any other. */
function stays(why: string): undefined {
  console.info(
    "session/wake: an agent asleep on a computer that's gone stays there",
    why,
  );
  return undefined;
}

/** Who woke the session a move starts, and what for, as its page says "Woken by …". */
interface Woken {
  readonly by: number;
  readonly from: Inbound.WakeFrom | null;
  readonly also: Session.WokenAlso | null;
}

/**
 * Something woke an agent asleep on a computer that went offline (githost#237): it starts somewhere
 * else, as whoever started the session it leaves, never as whoever woke it, since anyone may write to an
 * agent and mustn't move it by that. startAs asks the computer's queue whether it's still gone, picks
 * where else that starter may start it, and leaves the old session stopping (leaveLost). Undefined where
 * it stays: the computer is back, nowhere else is allowed, or the starter may no longer start it; the
 * wake then goes to its computer as any other. Calls: the starter's login (1), their standing (1, and 1
 * for an agent's limits), the start's own, and its person told (1).
 */
async function startElsewhere(
  access: Account.ContextAccess,
  live: Session.Val,
  woken: Woken | undefined,
  budget: Budget.Standing,
  now: number,
): Promise<Session.WakeCheck | undefined> {
  const { context } = access;
  const starter = startsFor(context, live);
  const login = await starterLogin(context, starter);
  if (login === undefined) return stays("its starter is gone");
  const agent = isAgentId(starter);
  const [by] = await StopOps.standingsOf(access, [
    { id: starter, kind: agent ? "agent" : "user", login },
  ]);
  if (by === null || by === undefined)
    return stays("its starter may no longer start it");
  try {
    const limit =
      by.rank === "agent"
        ? limitOf(await AgentsOps.requireStartsAgents(access, by))
        : undefined;
    const started = await startAs(
      access,
      by,
      {
        runner: null,
        goal: null,
        message: null,
        role: null,
        fresh: false,
        resume: false,
      },
      // githost moves it in the starter's name: nobody acts now.
      { budget, limit, asked: false },
      null,
      now,
      undefined,
      { owner: agent ? context.entity.ownerId : null },
    );
    if (woken !== undefined)
      context.storage.transactionSync(() => {
        SessionSql.markWoken(
          context.sql,
          { accountId: context.entity.accountId, id: started.id },
          woken.by,
          now,
          woken.from,
          woken.also,
        );
      });
    // Whoever answers for it heard it stopped with its computer, to start again when that's back: now it
    // has moved, and they hear where, and why (githost#237).
    const gone = LOST_WHY.exec(live.wakeRefused ?? "")?.[1];
    if (gone !== undefined && context.entity.type === "Bot")
      await TellingOps.tellAbout(
        access,
        context.entity,
        personOf(context, context.entity),
        TellingOps.movedWords(context.entity.login, gone, started.on?.kind),
        "lost-moved",
        now,
        TellingOps.movedFold(live),
      );
    return { wake: false, why: "started" };
  } catch (error) {
    if (
      !(
        error instanceof HttpError &&
        (error.type === "busy" || error.type === "waits-for-computer")
      ) &&
      !isFinalRefusal(error)
    )
      throw error;
    // busy: its computer is back; waits-for-computer: nowhere else it may go; else the starter may not.
    console.info(
      "session/wake: an agent asleep on a computer that's gone stays there",
      error instanceof HttpError ? error.type : "",
    );
    return undefined;
  }
}

/**
 * Who asked, of what waits: the newest its Inbox knows someone it answers to addressed to it. Just taken over, its Inbox
 * may not have heard by whom yet (tree/step tells it), so a message from someone in its chain as it is here counts too:
 * they often write as soon as they've taken it over, and nothing would judge that message again (githost#835).
 */
function askedOf(
  context: Account.Context,
  body: Session.WakeCheckBody,
): Inbound.WakeAsked | undefined {
  const { asked } = body;
  // Only messages can name somebody new. Most checks carry none, so they read nothing here.
  const messages = (body.wrote ?? []).filter((w) => w.on === null);
  if (messages.length === 0) return asked;
  const above = [context.entity.ownerId, ...chainOf(context)];
  if (asked !== undefined && above.includes(asked.by)) return asked;
  const ran = SessionSql.selectLastRan(context.sql, context.entity.accountId);
  if (ran === undefined || !beganUnderAnother(context, ran)) return asked;
  let newest: Inbound.WakeAsked | undefined;
  for (const w of messages)
    if (above.includes(w.by) && (newest === undefined || w.at > newest.at))
      newest = { by: w.by, at: w.at };
  return newest ?? asked;
}

/**
 * The canceled session that `asked` starts the agent again from; or why it doesn't, for the logs. `owner`: they're to
 * be an owner of its organization, which the caller asks (ownerAsked), so they needn't be above the agent.
 */
function goesOnAfter(
  context: Account.Context,
  asked: Inbound.WakeAsked,
  owner = false,
): Session.Val | string {
  const { sql, entity } = context;
  if (entity.type !== "Bot" || entity.retiredAt !== null) return "retired";
  // Suspended: nothing starts it until that's lifted. One still stopping is asked about again.
  if (StopOps.markOf(context) !== undefined) return "stopped";
  if (SessionSql.selectOpen(sql, entity.accountId) !== undefined)
    return "a session is open";
  // Else only who it answers to, as its chain is now: anyone else may write to it, and mustn't undo a cancel.
  if (
    !owner &&
    asked.by !== entity.ownerId &&
    !chainOf(context).includes(asked.by)
  )
    return "asked by someone it doesn't answer to";
  const ran = SessionSql.selectLastRan(sql, entity.accountId);
  // Somebody took it over since: it begins afresh, so how its last session ended keeps nothing from starting. That
  // one often ended with the computer it was on, which left with the person who left (githost#835).
  const afresh =
    ran?.state === "ended" && beganUnderAnother(context, ran) ? ran : undefined;
  const last = afresh ?? resumable(sql, entity.accountId, { resume: true });
  if (last === undefined)
    return (
      "its last session can't be gone on with: " +
      (ran === undefined
        ? "none ran"
        : String(ran.state) +
          ", " +
          String(ran.endedWhy) +
          (ran.nativeId === null ? ", no conversation" : ""))
    );
  if (last.endedBy === null && afresh === undefined)
    return "its last session ended by itself";
  const newest = SessionSql.selectNewest(sql, entity.accountId);
  // One that ran since, as on a person's own machine, is what it would go on from, and can't be.
  if (
    newest === undefined ||
    (newest.id !== last.id && newest.nativeId !== null)
  )
    return "a newer session ran";
  const since = Math.max(
    SessionSql.selectStoppedAt(sql, last) ?? Infinity,
    newest.startedAt,
    // What they wrote before it answered to them doesn't start it as they take it over.
    owner
      ? 0
      : ChainSince.sinceOf(
          AgentsSql.selectSince(sql, entity.accountId),
          asked.by,
        ),
  );
  return asked.at > since
    ? last
    : "asked before it was stopped, or before it answered to them";
}

/** Whether an owner's message starts it again now, or once the cancel it came after has ended its session: that's asked once. */
function startsOnceEnded(
  context: Account.Context,
  asked: Inbound.WakeAsked,
): boolean {
  const { sql, entity } = context;
  const open = SessionSql.selectOpen(sql, entity.accountId);
  return open?.state === "stopping"
    ? asked.at > (SessionSql.selectStoppedAt(sql, open) ?? Infinity)
    : typeof goesOnAfter(context, asked, true) !== "string";
}

/**
 * POST /session/covered (the wake consumer, auth `inbox/wake` for this agent): whether a budget with
 * something left covers it, its own or one above it (1 call, and 1 for each it's passed on to). Else which of the
 * messages that wait would start it again after a cancel, as owners of its organization wrote them (2): whether it then
 * starts, and why it can't, is wakeCheck's to say (githost#902). One that's only asleep isn't woken for them: an owner
 * can't do that by hand, and it would go on where it is, on what may be a member's own Claude plan.
 */
async function covered(
  access: Account.ContextAccess,
  body: Session.CoveredBody,
): Promise<Session.Covered> {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (context.entity.type !== "Bot") return { covered: false };
  const budget = await BudgetSpendOps.standing(context, access.rid);
  if (budget.state.budget !== null && budget.spentAt === null)
    return { covered: true };
  const written = outsideWrote(context, context.entity, body.wrote ?? []);
  const newest = written[0];
  if (newest === undefined || !startsOnceEnded(context, newest))
    return { covered: false };
  const messages = (await ofOwners(access, written))
    .map((w) => w.asked)
    .filter((asked) => startsOnceEnded(context, asked));
  return { covered: false, ...(messages.length === 0 ? {} : { messages }) };
}

/**
 * POST /session/heard with `gaveUp`: its Inbox woke it for what waits as often as it tries, and nothing
 * took it (githost#280). Asleep again after each, it was never up long enough to be marked unheard
 * (lookUnheard), so its page would say it's resting, and nobody would know. It's asleep as one that
 * never answered (causes.ts `unanswered`), and whoever made it hears (1). Not where its sleep has a reason of
 * its own, which was said already, nor while a wake for it is still on its way.
 * `at`: when its Inbox gave up.
 */
function neverTook(
  access: Account.ContextAccess,
  at: number,
  now: number,
): void {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const cause = "unanswered";
  context.storage.transactionSync(() => {
    const live = SessionSql.selectLive(context.sql, agent.accountId);
    const state = SessionSql.selectState(context.sql, agent.accountId);
    // Refused each time, for a cause that might have passed: nobody was told while it was tried again.
    if (live?.state === "asleep" && live.wakeRefused !== null)
      gaveUpOn(context, agent, live, now);
    if (
      live?.state !== "asleep" ||
      Machine.onMachine(live.runner) ||
      live.wakeRefused !== null ||
      live.waitsUntil !== null ||
      live.wokenAt === null ||
      live.wokenAt >= live.since ||
      // The word came late: it was woken again since, or took what waited.
      live.wokenAt >= at ||
      (state?.heardAt ?? 0) >= live.wokenAt ||
      StopOps.markOf(context) !== undefined ||
      heldAskOf(context, live) !== null ||
      (state?.heldAt ?? null) !== null
    )
      return;
    SessionSql.setWakeRefused(context.sql, live, NEVER_TOOK, cause);
    recompact(context);
    TellingOps.oweWakeRefused(
      context,
      agent,
      live.id,
      { cause, detail: NEVER_TOOK },
      now,
    );
  });
}

/** Why its sleep goes on, as its runner says it of one that never began (githostd's cause.rs). */
const NEVER_TOOK =
  "It hasn't answered since it was last started, though it was tried again.";

/**
 * POST /session/heard (the wake consumer, a took): something takes its deliveries again. The take's
 * time is kept, so a wake from before it, delivered after it, marks nothing; its live session is no
 * longer unheard. A session on a person's own machine has no runner to say whether it's there, so
 * this does: gone, it's asleep; its own window taking again, it's running. Something else of the agent's that
 * takes, such as a window whose session hasn't begun, says nothing of that one.
 */
function sessionHeard(
  access: Account.ContextAccess,
  body: Session.HeardBody,
): void {
  const { context } = access;
  requireActingFor(access, context.entity.accountId);
  if (context.entity.type !== "Bot") return;
  const accountId = context.entity.accountId;
  context.storage.transactionSync(() => {
    const live = SessionSql.selectLive(context.sql, accountId);
    if (body.gone === true) {
      // Not one begun, or heard from, since.
      if (
        live?.state === "running" &&
        Machine.onMachine(live.runner) &&
        live.since <= body.at &&
        (SessionSql.selectState(context.sql, accountId)?.heardAt ?? 0) < body.at
      ) {
        SessionSql.move(context.sql, live, "asleep", Date.now(), {});
        recompact(context);
      }
      return;
    }
    SessionSql.noteHeard(context.sql, accountId, body.at);
    if (live === undefined) return;
    // No try is coming any more, which its home was told of an agent asleep on a refused wake (againstOf).
    const calledOff =
      live.wakeAgainAt !== null &&
      live.state === "asleep" &&
      live.wakeRefused !== null;
    if (live.wakeAgainAt !== null)
      SessionSql.setWakeAgainAt(context.sql, live, null);
    const back =
      body.window === true &&
      OnMachineOps.asleepOnMachine(live) &&
      live.since <= body.at;
    // Its machine back from a nap records nothing, as a runner's plain wake doesn't: the timeline is
    // for what someone did, and "resumed" is a person picking the conversation up (beginOnMachine).
    if (back) SessionSql.move(context.sql, live, "running", Date.now(), {});
    const heard = SessionSql.markHeard(context.sql, live);
    if (heard) SessionSql.logUnheard(live, live.unheardAt, body.at, "listen");
    if (heard || back || calledOff) recompact(context);
  });
}

/**
 * The session/unheard message, UNHEARD_TOLD_MS after a running session was marked unheard: if it
 * still is (the same mark, `at`), the nearest above it who is taking deliveries hears so, once. Its
 * creator, else the next up its chain, else the person heading it; an agent above that is unheard,
 * ended, stopped or out of budget is passed over, since a line to it would wait unread. One read of
 * their listing rows (1); what's owed has a send of its own, which also settles the line once the agent is heard,
 * stopped or retired (OwedOps, githost#1173). Agents a machine left together fold into one line for a
 * person (the runner, and when). Never throws: a send that may pass later queues its own successor.
 */
async function tellUnheard(
  context: Account.Context,
  message: {
    readonly session: string;
    readonly at: number;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const { sql, entity: agent } = context;
  if (agent.type !== "Bot") return;
  const still = (): Session.Val | undefined => {
    const live = SessionSql.selectLive(sql, agent.accountId);
    return live?.id === message.session &&
      live.state === "running" &&
      live.unheardAt === message.at &&
      StopOps.markOf(context) === undefined
      ? live
      : undefined;
  };
  if (still() === undefined) return;
  const access = { context, rid: crypto.randomUUID() };
  try {
    const to = await TellingOps.hearingAbove(access, agent);
    if (to === undefined) return;
    context.storage.transactionSync(() => {
      // Heard, or stopped, while whoever hears of it was looked for.
      const live = still();
      if (live === undefined) return;
      const minutes = String(Math.round(Session.UNHEARD_TOLD_MS / 60_000));
      OwedOps.owe(
        context,
        {
          to,
          as: "above",
          kind: "unheard",
          session: live.id,
          title: Machine.onMachine(live.runner)
            ? agent.login +
              " is running on its person's own machine but hasn't taken its messages for " +
              minutes +
              " minutes: Claude Code there may be closed, or its githost plugin stopped"
            : agent.login +
              " is running but hasn't taken its messages for " +
              minutes +
              " minutes: its machine may have stopped answering, or the plugin that hands them over",
          url: agentPage(agent.login),
          fold: {
            incident:
              "unheard:" +
              live.runner +
              ":" +
              String(Math.floor(message.at / Session.UNHEARD_TOLD_MS)),
            many:
              "{n} of your agents are running but haven't taken their messages for " +
              minutes +
              " minutes",
          },
        },
        message.at,
      );
    });
  } catch (error) {
    const refused = isFinalRefusal(error);
    console.error(
      failureLine(
        "session/unheard: " + (refused ? "refused" : "failed"),
        error,
      ),
    );
    if (refused) return;
    const attempt = (message.attempt ?? 0) + 1;
    context.storage.transactionSync(() => {
      QueueSql.enqueue(
        sql,
        {
          type: "session/unheard",
          session: message.session,
          at: message.at,
          attempt,
        },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: Date.now() + Session.listedRetryMs(attempt),
          failing: true,
        },
      );
    });
  }
}

/** Queue a look at the agent's Remote Control link (tellLink), in the caller's transaction. */
function lookAtLink(
  context: Account.Context,
  since: number | null,
  scheduled: number,
): void {
  QueueSql.ensure(
    context.sql,
    { type: "session/link", since },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled },
  );
}

/**
 * In sessionMoved's transaction: whether Claude refused the last turn of a session that's still up, as its runner
 * says it (githost#915). Its home hears as it changes, so its page and its person's Home say so while whoever is at
 * its computer keeps the session. A turn begun since is past it, whichever of the two githost hears of first: both
 * times are of the clock of the computer it's on.
 */
function noteFailedTurn(
  context: Account.Context,
  session: Session.Val,
  body: Session.MovedBody,
  now: number,
  /** The move changed nothing else, so nothing else tells its home. */
  alone: boolean,
): void {
  const { doing } = session;
  // A move between states has cleared it, in its own update.
  const kept = body.state === session.state ? session.failedTurn : null;
  const said = body.state === "running" ? (body.failedTurn ?? null) : null;
  const past =
    said !== null &&
    doing?.activity === "working" &&
    doing.activityAt > said.at;
  const failed =
    said === null || past ? null : { ...said, at: Math.min(said.at, now) };
  // Most moves say nothing new of it: no row for those.
  if (JSON.stringify(failed) === JSON.stringify(kept)) return;
  if (SessionSql.setFailedTurn(context.sql, session, failed) && alone)
    recordNow(context);
}

/**
 * In sessionMoved's transaction: how its machine's setup went (githost#569). One that stopped partway is told to
 * the agent too, in its session, since it's working without what the rest would have installed. Once for each
 * thing that failed, however many new machines fail the same way: its page says how the last one went.
 */
function noteSetup(
  context: Account.Context,
  session: Session.Val,
  setup: SessionSetup | null,
  now: number,
): void {
  // Most moves say what the last one did, and `session` was read just before: no row for those.
  if (JSON.stringify(setup) === JSON.stringify(session.setup)) return;
  const ref = { accountId: session.accountId, id: session.id };
  SessionSql.setSetup(context.sql, ref, setup);
  const failed = setup?.failed;
  if (
    failed === undefined ||
    !SessionSql.setSetupTold(context.sql, ref, failed)
  )
    return;
  // The agent's own word to itself, as a timer's is (timer-ops.ts): nobody else said it.
  const told: GoalMessage = {
    type: "goal/message",
    id: crypto.randomUUID().replaceAll("-", ""),
    to: ref.accountId,
    from: ref.accountId,
    at: now,
    text:
      "Your repository's setup stopped on this machine: " +
      failed +
      ". What came after it didn't run, so a tool you expect may be missing. What it printed is in " +
      SETUP_LOG +
      ". Put right what your work needs and carry on. If the repository's devcontainer.json is wrong, fix it there or tell whoever can, since each new machine runs it again.",
  };
  QueueSql.enqueue(context.sql, told, { priority: Queue.PRIORITY_BACKGROUND });
}

/**
 * In sessionMoved's transaction: whether the session's link is live, as its runner says it. Newly down,
 * it's looked at again in LINK_TOLD_MS; live again after its person was told, they hear it's over.
 */
function noteLink(
  context: Account.Context,
  ref: Session.Ref,
  link: RemoteControlLink,
  now: number,
): void {
  if (!SessionSql.setRemoteControlLink(context.sql, ref, link)) return;
  if (!link.live) lookAtLink(context, link.since, now + Session.LINK_TOLD_MS);
  else if (
    typeof SessionSql.selectState(context.sql, ref.accountId)?.linkTold ===
    "string"
  )
    lookAtLink(context, null, now);
}

/**
 * The session/link message (githost#280): the agent's Remote Control link as it stands, told to the
 * person whose Claude login it runs on, who alone can use it (1 call). Still down as it was at `since`,
 * they hear so. One they were told of, and live now, or of an agent with no session open or no Remote
 * Control any more: the line is marked done. One line an agent, however often its link drops or its
 * session sleeps meanwhile, said again only when there's something else to do about it. The mark is
 * kept before the line is sent, so a link that comes back meanwhile is told as over. Never throws: a
 * send that may pass later queues its own successor.
 */
async function tellLink(
  context: Account.Context,
  message: {
    readonly since: number | null;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const { sql, entity: agent } = context;
  if (agent.type !== "Bot") return;
  const { accountId } = agent;
  const kept = SessionSql.selectState(sql, accountId)?.linkTold ?? null;
  const told =
    kept === null ? undefined : remoteControlLinkOf(JSON.parse(kept));
  const open = SessionSql.selectOpen(sql, accountId);
  // Null unless it's running.
  const link = open?.remoteControlLink ?? null;
  const to = loginPersonOf(context);
  if (to === undefined) return;
  const access = { context, rid: crypto.randomUUID() };
  const line = { incident: "remote-control:" + String(accountId) };
  const over =
    link?.live === true
      ? agent.login + "'s Remote Control link is back"
      : open === undefined
        ? agent.login + " isn't running now"
        : !SessionSql.selectRemoteControl(sql, accountId)
          ? agent.login + "'s Remote Control is off"
          : undefined;
  try {
    if (over !== undefined) {
      if (told === undefined) return;
      await TellingOps.deliverAbout(
        access,
        agent,
        to,
        over,
        "link-over",
        Date.now(),
        line,
        told.since,
        { settled: true },
      );
      SessionSql.setLinkTold(sql, accountId, null);
      return;
    }
    // Asleep, or another drop since, with a look of its own.
    if (link === null || link.live || link.since !== message.since) return;
    // Its person has the line, and it says what there is to do. The same drop is a send tried again.
    if (
      told?.live === false &&
      told.since !== link.since &&
      TellingOps.LINK_DOWN[told.cause].act ===
        TellingOps.LINK_DOWN[link.cause].act
    )
      return;
    // Being stopped: its end says what there is to say.
    if (StopOps.markOf(context) !== undefined) return;
    if (told?.since !== link.since)
      SessionSql.setLinkTold(sql, accountId, link);
    await TellingOps.deliverAbout(
      access,
      agent,
      to,
      TellingOps.linkDownLine(context, agent, link.cause),
      "link-down",
      Date.now(),
      line,
      link.since,
    );
  } catch (error) {
    const refused = isFinalRefusal(error);
    console.error(
      failureLine("session/link: " + (refused ? "refused" : "failed"), error),
    );
    if (refused) {
      // Nothing more to say of a line that can't be sent: not asked again at each move.
      if (over !== undefined) SessionSql.setLinkTold(sql, accountId, null);
      return;
    }
    const attempt = (message.attempt ?? 0) + 1;
    QueueSql.enqueue(
      sql,
      { type: "session/link", since: message.since, attempt },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  }
}

/** Whether a refusal answers the same however often it's asked: a 4xx, but a timeout or a throttle. */
const isFinalRefusal = (error: unknown): boolean =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

/**
 * The session/listed message, at the agent: tell its owner its compact state and the computer its live
 * session is on (runnerOf), as they stand when this runs (1), for the owner's RunnerPlacement alone: its
 * state for the owner's lists is the home Tenant's (account/run, account/spend, account/standing). Must
 * not be lost: the listed mark stays set until the owner has the generation
 * this told, so a push that fails stays pending. The mark clears only when the PUT landed (or was
 * refused for good, as a 404 for an owner that doesn't list it) and the generation is still the one
 * sent; else this queues its own successor (now after a change meanwhile, with backoff after a
 * failure). Never throws. `attempt` counts the failures before it.
 */
async function tellListed(
  context: Account.Context,
  attempt: number,
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const { sql } = context;
  const row = SessionSql.selectState(sql, agent.accountId);
  if (row === undefined || row.listedDirty === 0) return;
  const tellLater = (told: boolean): void => {
    QueueSql.enqueue(
      sql,
      { type: "session/listed", attempt: told ? 0 : attempt + 1 },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + (told ? 0 : Session.listedRetryMs(attempt)),
        failing: told ? undefined : true,
      },
    );
  };
  const live = SessionSql.selectLive(sql, agent.accountId);
  const body: Session.ListedBody = {
    agentId: agent.accountId,
    generation: row.listedGeneration,
    compact: compactNow(context),
    runner: runnerOf(live),
    startedBy: live === undefined ? null : startsFor(context, live),
  };
  let told: boolean;
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "session",
      aud: ["auth"],
      acting: { for: agent.accountId },
      rid: crypto.randomUUID(),
    });
    await SessionClient.putSessionListed(
      { AccountDomain: context.env.AccountDomain, token },
      { accountId: agent.ownerId },
      body,
    );
    told = true;
  } catch (error) {
    told = isFinalRefusal(error);
    // A refusal for good is by design (an owner that doesn't list this agent: 404) and lets the
    // message go, so it's no error; one that may pass later is retried, and is.
    if (told && error instanceof HttpError)
      console.info(
        "session/listed: refused, let go",
        agent.accountId,
        error.status,
        error.type,
      );
    else console.error(failureLine("session/listed: failed", error));
  }
  context.storage.transactionSync(() => {
    if (told && SessionSql.clearListed(sql, agent.accountId, body.generation))
      return;
    tellLater(told);
  });
}

/**
 * Tell the agent's Inbox its session `message.session` sleeps, ended or is started again after a stop
 * (session/asleep): it ends the session's take and judges what waits. A send that may pass later queues
 * its own successor with backoff; one refused for good is logged and let go.
 */
async function tellAsleep(
  context: Account.Context,
  message: {
    readonly type: "session/asleep";
    readonly session: string;
    readonly at: number;
    readonly again?: true | undefined;
    readonly ended?: true | undefined;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const attempt = message.attempt ?? 0;
  const runner = SessionSql.select(context.sql, {
    accountId: agent.accountId,
    id: message.session,
  })?.runner;
  const goal = GoalSql.select(context.sql, agent.accountId);
  let done: boolean;
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "asleep",
      aud: ["repo"],
      acting: { for: agent.accountId },
      rid: crypto.randomUUID(),
    });
    await InboxClient.asleep(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: agent.accountId },
      {
        sessionId: message.session,
        at: message.at,
        // Where it ran: the Inbox asks that runner's queue whether a session it holds asleep is running
        // again before it refuses its takes (githost#229).
        ...(runner === undefined ? {} : { runner }),
        ...(message.again === true ? { again: true } : {}),
        ...(message.ended === true ? { ended: true } : {}),
        // A merge of its pull request wakes it then, to finish or to say it's done (githost#1039).
        ...(goal !== undefined && Goal.isOpen(goal.state)
          ? { goalOpen: true }
          : {}),
      },
    );
    done = true;
  } catch (error) {
    done = isFinalRefusal(error);
    console.error(
      failureLine(
        done ? "session/asleep: refused" : "session/asleep: failed",
        error,
      ),
    );
  }
  if (done) return;
  const now = Date.now();
  context.storage.transactionSync(() => {
    QueueSql.enqueue(
      context.sql,
      { ...message, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: now + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  });
}

/**
 * Whether `session` was put back since its Inbox was to hear that `next` went on from it (goesOnAfterAll): it's the
 * one at work, or was renewed again since, and what it took in isn't the failed one's.
 */
function wasPutBack(
  context: Account.Context,
  session: string,
  next: { readonly since: number } | { readonly to: string },
): boolean {
  const { accountId } = context.entity;
  if (SessionSql.selectLive(context.sql, accountId)?.id === session)
    return true;
  if ("since" in next) return false;
  const to = SessionSql.select(context.sql, { accountId, id: next.to });
  return to?.renews === session && to.state === "ended" && to.nativeId === null;
}

/** session/left: tell the agent's Inbox another session went on from this one (githost#742). */
async function tellLeft(
  context: Account.Context,
  message: {
    readonly type: "session/left";
    readonly session: string;
    readonly at: number;
    readonly next: { readonly since: number } | { readonly to: string };
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const attempt = message.attempt ?? 0;
  if (attempt > 0 && wasPutBack(context, message.session, message.next)) return;
  let done: boolean;
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "asleep",
      aud: ["repo"],
      acting: { for: agent.accountId },
      rid: crypto.randomUUID(),
    });
    await InboxClient.left(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: agent.accountId },
      { sessionId: message.session, at: message.at, next: message.next },
    );
    done = true;
  } catch (error) {
    done = isFinalRefusal(error);
    console.error(
      failureLine(
        done ? "session/left: refused" : "session/left: failed",
        error,
      ),
    );
  }
  if (done) return;
  const now = Date.now();
  context.storage.transactionSync(() => {
    QueueSql.enqueue(
      context.sql,
      { ...message, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: now + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  });
}

/** session/stop-mark: whether someone has stopped the agent, copied into the directory (githost#200). */
async function markStopped(
  context: Account.Context,
  message: {
    readonly type: "session/stop-mark";
    readonly stopped: boolean;
    readonly at: number;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  if (context.entity.type !== "Bot") return;
  try {
    await markAgentStopped(
      { reads: context.directory, expected: DIRECTORY_MIGRATIONS },
      context.entity.accountId,
      { stopped: message.stopped, at: message.at },
    );
    return;
  } catch (error) {
    console.error(failureLine("session/stop-mark: failed", error));
  }
  const attempt = message.attempt ?? 0;
  const now = Date.now();
  context.storage.transactionSync(() => {
    QueueSql.enqueue(
      context.sql,
      { ...message, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: now + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  });
}

/** How far a computer's clock may be from githost's, and how long an acknowledgment may take to come. */
const LEFT_ROOM_MS = 2 * 60_000;

/**
 * From when on what a session took in is unknown to the one that starts without its conversation
 * (githost#742): what githost's copy of its transcript ends before, which the new one can read. With no
 * copy, only what its last turn was at work on: since that turn began, or ended. One that went on from
 * another and was gone before any of its own came answers for what that one took in too, so it's asked
 * of that one's copy.
 */
function unknownSince(context: Account.Context, left: Session.Val): number {
  const { accountId } = context.entity;
  let said = TranscriptOps.lastSaidAt(context, left.id);
  let at = left;
  // Each step goes to an older session, and none that keeps no transcript is asked for one.
  while (
    said === undefined &&
    at.resumes !== null &&
    TranscriptOps.transcriptOf(context, at.id).keepDays !== 0
  ) {
    const before = SessionSql.select(context.sql, {
      accountId,
      id: at.resumes,
    });
    if (before === undefined) break;
    at = before;
    said = TranscriptOps.lastSaidAt(context, at.id);
  }
  return (said ?? left.doing?.activitySince ?? left.startedAt) - LEFT_ROOM_MS;
}

/** session/waits: tell the agent's Inbox why a message to it would wait now (githost#200). */
async function tellWaits(
  context: Account.Context,
  message: {
    readonly type: "session/waits";
    readonly waits: string | null;
    readonly on?: { readonly machine: string; readonly personId: number };
    readonly at: number;
    readonly attempt?: number | undefined;
  },
): Promise<void> {
  const agent = context.entity;
  if (agent.type !== "Bot") return;
  const attempt = message.attempt ?? 0;
  let done: boolean;
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "waits",
      aud: ["repo"],
      acting: { for: agent.accountId },
      rid: crypto.randomUUID(),
    });
    await InboxClient.waits(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: agent.accountId },
      { waits: message.waits, on: message.on, at: message.at },
    );
    done = true;
  } catch (error) {
    done = isFinalRefusal(error);
    console.error(
      failureLine(
        done ? "session/waits: refused" : "session/waits: failed",
        error,
      ),
    );
  }
  if (done) return;
  const now = Date.now();
  context.storage.transactionSync(() => {
    QueueSql.enqueue(
      context.sql,
      { ...message, attempt: attempt + 1 },
      {
        priority: Queue.PRIORITY_FOREGROUND,
        scheduled: now + Session.listedRetryMs(attempt),
        failing: true,
      },
    );
  });
}

// ---- At the owner

/**
 * PUT /session/listed: an agent of this owner's told its compact state and runner (auth `session`,
 * for that agent). Unless a newer generation is here: where its live session runs (RunnerPlacement),
 * or that it runs nowhere.
 */
function putListed(
  access: Account.ContextAccess,
  body: Session.ListedBody,
  now: number,
): void {
  const { context } = access;
  requireActingFor(access, body.agentId);
  if (context.entity.type === "Bot") throw notFound();
  const owned = AgentsSql.selectOwned(context.sql, body.agentId);
  if (owned === undefined || !owned.made) throw notFound();
  const accountId = context.entity.accountId;
  context.storage.transactionSync(() => {
    if (!AgentsSql.putGeneration(context.sql, body.agentId, body.generation))
      return;
    if (body.runner === null)
      RunnerSql.unplace(context.sql, accountId, body.agentId);
    else
      LetIn.place(context.sql, {
        accountId,
        agentId: body.agentId,
        runnerId: body.runner,
        since: body.compact.since ?? now,
        startedBy: body.startedBy,
      });
  });
}

export type {
  RunnerAccess,
  HandedOver,
  MachineOpener,
  SessionRenewed as Renewed,
  SessionRoleAsk as RoleAsk,
};
export {
  answeredOf,
  LOST_WHY,
  goneComputer,
  beforeItsPerson,
  beganUnderAnother,
  busy,
  endSeals,
  forbidden,
  moveOldToPast,
  newSessionId,
  noSession,
  recompact,
  requireRunnable,
  personOf,
  mayStillOpen,
  goOnAfterStop,
  chainOf,
  enqueueRestedWake,
  chosen,
  restop,
  openMachine,
  openTunnel,
  portsAnswered,
  wakeMachine,
  codespaceOf,
  recordNow,
  requireMachineOpener,
  requireMachineOpenerFor,
  refusedIt,
  standingId,
  tunnelOf,
  startCodespace,
  stopCodespace,
  tellPrepare,
  startAsked,
  startByAssign,
  startByMessage,
  stillRefused,
  startByProgram,
  startByMod,
  compactOf,
  currentSession,
  getSession,
  listSessions,
  sessionById,
  parseGoalBody,
  parseHeardBody,
  parseListedBody,
  parseModelBody,
  lastRan,
  runsOn,
  setModel,
  parseRoleBody,
  parseStopBody,
  parseStartBody,
  parseProgramStart,
  parseCoveredBody,
  parseWakeCheckBody,
  putListed,
  relist,
  sessionHeard,
  neverTook,
  parseRemoveBody,
  removeFolder,
  runnerDisk,
  noteMachine,
  runnerMachine,
  runnerRemoved,
  claudeSaved,
  limitPassed,
  keyDeclined,
  keyGiven,
  runnerKey,
  runnerBack,
  machineLimited,
  sessionMoved,
  tellMoved,
  reachOf,
  endedOf,
  endsOf,
  startOf,
  sessionToken,
  followGoal,
  keepRest,
  setMachineAsk,
  sameWait,
  setRest,
  takeAnswers,
  takeMerge,
  requireActingFor,
  runnerQueueAccess,
  tellRested,
  tellUnheard,
  tellLink,
  isFinalRefusal,
  refreshAgent,
  requireMayDescribe,
  requireMayRun,
  readsBrief,
  isReader,
  requireReader,
  setGoal,
  setRole,
  wakeIfAsleep,
  startSession,
  liftStop,
  handOver,
  takesPerson,
  endSession,
  stopAgent,
  reclaimFolders,
  stopCreatorLeft,
  stopEnded,
  wakeFromQueue,
  tellRetire,
  tellAsleep,
  tellLeft,
  tellWaits,
  markStopped,
  tellStop,
  tellCut,
  tellWaited,
  turnRan,
  lookUnheard,
  turnUnheard,
  pluginHeard,
  heardSinceUp,
  turnStage,
  tellListed,
  tellListing,
  wakeCheck,
  activityMoved,
  restsMoved,
  tellResting,
  covered,
  wakeSession,
  askMove,
  otherModelsOf,
};
