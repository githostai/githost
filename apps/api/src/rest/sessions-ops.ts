// An agent's sessions over REST (docs/api/runners.md):
//
//   GET   /api/v3/users/:agent/sessions                 its state and sessions, newest first
//   POST  /api/v3/users/:agent/sessions                 start it {runner?, goal?, message?, role?, program?, repos?, fresh?, size?, image?, remote_control?, model?, effort?}
//   PATCH /api/v3/users/:agent/sessions/:id             {goal, message?} or {role, program?}
//   POST  /api/v3/users/:agent/sessions/:id/renew       a fresh session in its place {goal?, message?, role?, program?, repos?}
//   POST  /api/v3/users/:agent/sessions/:id/cancel      202, stopping: that session alone (GitHub's run cancel) {remote_control?: false}
//   PUT   /api/v3/users/:agent/suspended                202, the agent suspended, session or not {reason?}
//   DELETE /api/v3/users/:agent/suspended               204, unsuspended (GitHub's user suspension)
//   PUT, GET, DELETE …/suspended with everyone_below    202, 200, 202: the agent and everyone below it
//   PUT, GET, DELETE /api/v3/user/suspended_agents      the same, all of a person's own agents
//   POST  /api/v3/users/:agent/remove                   {path}: 202 {job}, a folder removed from its home
//   POST  /api/v3/users/:agent/sessions/:id/wake        202
//   GET   /api/v3/users/:agent/sessions/:id/transcript  ?offset=N[&limit=B]: a page of its transcript
//   GET   /api/v3/users/:agent/sessions/:id/changes: what it changed and hasn't pushed, names and counts
//   GET   /api/v3/users/:agent/sessions/:id/transcript/pictures/:sha256: a picture it looked at
//   GET   /api/v3/users/:agent/sessions/:id/transcript/subagents/:call: what the subagent that call started did
//   GET   /api/v3/users/:agent/sessions/:id/transcript.jsonl: all of it, a download (202 until assembled)
//   POST  /api/v3/users/:agent/sessions/:id/usage       {turns}: the agent's own report
//   POST  /api/v3/user/sessions/:id/usage               the same, for the caller itself
//
// Thin routes over auth's session aspect at the agent's Account, on the caller's seal, as MCP's
// supervisor tools are (apps/mcp/src/tools/supervisor-tools.ts): the Account decides who may (its
// person, its chain, an administrator; the agent reads its own), checks the bodies, and queues the
// runner's job itself. api checks the shapes main's REST took, so a bad body is refused before any
// call, and answers main's shapes, with people by login.
//
// auth acts on the agent's live session. A route naming a session checks it is that one first (one
// read), so a stale id is 404 "no such live session", as main's was, and never acts on another.
//
// Subrequests, past the caller's (CALLER_CALLS): the agent by login (1); then list 2 (the page, the
// names), start 2 (the start, the names), PATCH 3 (the live session, the set, the names), renew 3,
// cancel 2, suspend 2 (with everyone below 3: names for those not reached yet), remove 2, wake 2, transcript 1, usage 1.
import { updateProfile } from "@githost/auth/account-client";
import type { RemoteControlLink } from "@githost/lib/remote-control";
import * as Budget from "@githost/auth/budget";
import * as Conversation from "@githost/rest/conversation";
import * as Session from "@githost/auth/session";
import * as Ending from "@githost/auth/ending";
import * as Started from "@githost/auth/started";
import * as BudgetClient from "@githost/auth/budget-client";
import * as SessionClient from "@githost/auth/session-client";
import type * as StopWalk from "@githost/auth/stop-walk";
import * as StopWalkClient from "@githost/auth/stop-walk-client";
import * as CredentialClient from "@githost/auth/credential-client";
import {
  agentsByLogins,
  namedByIds,
  type Named,
} from "@githost/directory/read";
import type { Principal } from "@githost/lib/claims";
import {
  EFFORT_SAID,
  MODEL_SAID,
  isEffortName,
  isModelName,
} from "@githost/lib/agent-model";
import {
  agentImagesSaid,
  isAgentImage,
  type AgentImage,
} from "@githost/lib/agent-image";
import {
  agentSizesSaid,
  isAgentSize,
  type AgentSize,
} from "@githost/lib/agent-size";
import { HttpError } from "@githost/lib/http-error";
import { onlyFields } from "@githost/rest/body";
import { suspensionShape } from "@githost/rest/suspensions";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  originOf,
  type RestCall,
} from "./rest-ops.ts";

/** Most a starter's words may be (main's MAX_MESSAGE, auth's too). */
const MAX_MESSAGE = 10_000;
/** Most a stop's why may be (auth's Stop.MAX_WHY). */
const MAX_WHY = 500;
/** A list page: main's default, and the most auth answers. */
const PAGE = 30;
const MAX_PAGE = 100;
/** A session's id, as auth mints them. */
const SESSION_ID = /^[0-9a-f]{20}$/;
/** A runner's id, "githost", or one of the owner's computers by name (auth's MAX_RUNNER_NAME). */
const MAX_RUNNER = 100;
/** A repository, `owner/name`. */
const REPO = /^[^/\s]+\/[^/\s]+$/;
/** A role: the file roles/<role>.md in its program. */
const ROLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** What a start and a renew both take; one of them alone takes the rest it names. */
const RUN_FIELDS = [
  "goal",
  "message",
  "runner",
  "role",
  "program",
  "repos",
  "model",
  "effort",
] as const;
const START_FIELDS = [
  ...RUN_FIELDS,
  "fresh",
  "wait",
  "size",
  "image",
  "remote_control",
];
const RENEW_FIELDS = [...RUN_FIELDS, "resume"];

const fail = (status: number, message: string): HttpError =>
  new HttpError({
    status,
    type: status === 404 ? "not-found" : "invalid",
    message,
  });

const notFound = (): HttpError => fail(404, "Not Found");

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A Remote Control link's state: live or not, since when, and the cause when it isn't. */
const linkOut = (link: RemoteControlLink | null): unknown =>
  link === null ? null : { ...link, since: iso(link.since) };

/** The caller's seal, and the agent the path names. */
interface Resolved {
  readonly seal: string;
  readonly callerId: number;
  readonly callerLogin: string;
  readonly callerKind: Principal["kind"];
  readonly agentId: number;
  readonly agent: string;
}

/** The caller (401 for a stranger), then the agent by its `owner/name` (404 when there's none). */
async function resolve(
  call: RestCall,
  login: string,
  write: boolean,
  /** Who may be named: a write names a live agent, but for one whose own refusal says more than "Not Found". */
  which: "live" | "retired-too" = write ? "live" : "retired-too",
): Promise<Resolved> {
  const caller = await callerOf(call, write ? WRITE_METER : READ_METER);
  if (caller.seal === undefined || caller.principal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  // A retired agent is read as it was left (its budget and ledger, its sessions and what they said),
  // so whoever comes back can see what it spent and why; nothing is written to it.
  const found = [
    ...(await agentsByLogins(call.directory, [login], which)).values(),
  ][0];
  if (found === undefined) throw notFound();
  return {
    seal: caller.seal,
    callerId: caller.principal.id,
    callerLogin: caller.principal.login,
    callerKind: caller.principal.kind,
    agentId: found.id,
    agent: found.login,
  };
}

const access = (call: RestCall, r: Resolved) => ({
  AccountDomain: call.env.AccountDomain,
  token: r.seal,
});
const ref = (r: Resolved) => ({ accountId: r.agentId });

// ---- shapes ----

/** The people a session names, by id. */
const idsOf = (s: Session.View): number[] => [
  s.startedBy,
  s.goalSetBy,
  ...(s.endedBy === null ? [] : [s.endedBy]),
  ...(s.guide === null ? [] : [s.guide.setBy]),
];

/** Logins by id, from the directory: one batch. */
async function namesOf(
  call: RestCall,
  sessions: readonly Session.View[],
): Promise<(id: number | null) => string | null> {
  const ids = [...new Set(sessions.flatMap(idsOf))];
  const named: Named = await namedByIds(call.directory, ids);
  return (id) =>
    id === null
      ? null
      : (named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? null);
}

/** Tokens by what they cost: read and written to the cache at input's price and up, read from it, and written out. */
const tokensOut = (t: Session.ModelTokens) => ({
  model: t.model,
  uncached_input_tokens: t.uncached,
  cached_input_tokens: t.cached,
  output_tokens: t.output,
});

/** A session in main's shape (sessions-routes.ts sessionOut), its people by login. */
/**
 * Why it isn't working, in a person's words (@githost/auth/ending), or null while it is. The
 * session's own record only: an agent whose budget is spent says so on the agent, not here.
 */
function endingOut(
  s: Session.View | Session.Detail,
  login: (id: number | null) => string | null,
): {
  cause: string;
  why: string;
  until: string | null;
  detail: string | null;
  next: string;
} | null {
  const renewer =
    "renewedBy" in s && s.renewedBy !== null
      ? login(s.renewedBy.startedBy)
      : null;
  const e = Ending.endingOf({
    state: s.state,
    endedWhy: s.endedWhy,
    wakeRefused: s.wakeRefused,
    failedTurn: s.failedTurn,
    waitsUntil: s.waitsUntil,
    wakeAgainAt: s.wakeAgainAt ?? null,
    queued: s.queued,
    exhausted: false,
    by: renewer ?? login(s.endedBy),
    place: s.place,
    cause: s.stopCause,
  });
  return e === null
    ? null
    : {
        cause: e.cause,
        why: e.why,
        until: iso(e.until),
        detail: e.detail,
        next: e.next,
      };
}

/**
 * What set it off when nobody started it by hand, in a workflow run's names (GitHub's `event` and
 * `triggering_actor`), with the rule that started it as a run names its workflow. Null fields for a
 * start by hand. An assignment is GitHub's `issues` (or `pull_request`) event, its assigner the actor;
 * the issue is the session's goal. docs/api/runners.md, "What started it".
 */
function causeOut(c: Session.Cause | null): {
  event: string | null;
  triggering_actor: string | null;
  rule: { repository: string; name: string } | null;
} {
  if (c === null) return { event: null, triggering_actor: null, rule: null };
  if (c.kind === "assignment")
    return {
      event: c.pull === true ? "pull_request" : "issues",
      triggering_actor: c.by.login,
      rule: null,
    };
  return {
    event: c.event,
    triggering_actor: c.by.login,
    rule: { repository: c.repo.name, name: c.hook },
  };
}

function sessionOut(
  agent: string,
  s: Session.View | Session.Detail,
  login: (id: number | null) => string | null,
) {
  return {
    id: s.id,
    agent,
    runner: s.runner,
    harness: s.harness,
    place: s.place,
    state: s.state,
    since: iso(s.since),
    started_at: iso(s.startedAt),
    started_by: login(s.startedBy),
    ...causeOut(s.cause),
    goal: s.goal,
    // It has one, which this token doesn't read.
    ...(s.goalWithheld === true ? { goal_withheld: true } : {}),
    message: s.message,
    goal_set_at: iso(s.goalSetAt),
    goal_set_by: login(s.goalSetBy),
    goal_version: s.goalVersion,
    ended_by: login(s.endedBy),
    kept: s.kept,
    // On githost because its agent's computer was "offline" or "full".
    overflowed: s.overflowed ?? null,
    ...(s.state === "asleep" && s.wakeRefused !== null
      ? {
          // Null where the token doesn't read why.
          wake_refused:
            s.wakeRefused === ""
              ? null
              : s.wakeRefused.replace(/^failed: /, ""),
        }
      : {}),
    ...("usage" in s
      ? {
          reported_usage:
            s.usage === null
              ? null
              : {
                  activity: s.usage.activity,
                  activity_since: iso(s.usage.activitySince),
                  reported_at: iso(s.usage.activityAt),
                  models: s.usage.models.map(tokensOut),
                },
          renewed_by:
            s.renewedBy === null
              ? null
              : {
                  id: s.renewedBy.id,
                  started_at: iso(s.renewedBy.startedAt),
                  started_by: login(s.renewedBy.startedBy),
                },
        }
      : {}),
    renews: s.renews,
    resumes: s.resumes,
    resumed: s.resumed,
    fresh_why: s.freshWhy,
    native_id: s.nativeId,
    workdir: s.workdir,
    ended_at: iso(s.endedAt),
    ended_why: s.endedWhy,
    unheard_since: iso(s.unheardAt),
    waiting_until: iso(s.waitsUntil),
    // Whether it runs under Remote Control; its link only for the person whose login it runs on.
    remote_control: s.remoteControl,
    // The link goes nowhere once the session isn't running.
    remote_control_url: s.state === "running" ? s.remoteControlUrl : null,
    // Whether that link is live, since when, and why not: null while it isn't running, or unsaid.
    remote_control_link: linkOut(s.remoteControlLink),
    // How the setup its repository asks for went on its machine: null for nothing to say.
    setup: s.setup,
    // What it runs on, in its harness's own words, and where each came from.
    model: s.model,
    effort: s.effort,
    model_from: s.modelFrom,
    effort_from: s.effortFrom,
    // What its newest answer really ran on; null until it has said.
    ran: s.ran,
    ending: endingOut(s, login),
    role: s.guide?.role ?? null,
    guide:
      s.guide === null
        ? null
        : {
            role: s.guide.role,
            program: s.guide.program,
            commit: s.guide.commit,
            files: s.guide.files,
            cut: s.guide.cut,
            text: s.guide.text,
            set_at:
              s.guide.setAt === s.startedAt
                ? iso(s.guide.setAt)
                : new Date(s.guide.setAt).toISOString(),
            set_by: login(s.guide.setBy),
          },
  };
}

const usd = (micro: number): number => micro / 1_000_000;

/** An agent's budget in main's shape (budget-sql.ts budgetOut). */
function budgetOut(b: Budget.State) {
  const headroom =
    b.budget === null ? null : Math.max(0, b.budget - b.spent - b.allotted);
  return {
    budget_usd: b.budget === null ? null : usd(b.budget),
    spent_usd: usd(b.spent),
    allotted_usd: usd(b.allotted),
    headroom_usd: headroom === null ? null : usd(headroom),
    exhausted: b.exhaustedAt !== null,
    exhausted_at: b.exhaustedAt === null ? null : iso(b.exhaustedAt),
    basis: "reported" as const,
    unpriced_models: b.unpriced,
  };
}

// ---- bodies ----

/**
 * `goal`: undefined when left out, null to clear, else an issue, with words too if it has them, or
 * words alone (auth's readGoal; 422).
 */
function goalOf(b: Record<string, unknown>): Session.Goal | null | undefined {
  if (!("goal" in b)) return undefined;
  const v = b["goal"];
  if (v === null) return null;
  const goal = Session.readGoal(v);
  if (goal !== undefined) return goal;
  throw fail(
    422,
    'goal is an issue {"repo": "owner/name", "number"}, or words {"text"} (up to ' +
      String(Session.MAX_GOAL_TEXT) +
      " characters), and an issue may take text too",
  );
}

function messageOf(b: Record<string, unknown>): string | null {
  const v = b["message"];
  if (v === undefined || v === null) return null;
  if (typeof v === "string" && v.length <= MAX_MESSAGE) return v;
  throw fail(422, `message is text, at most ${String(MAX_MESSAGE)} characters`);
}

/** A stop's `why`: null when left out. */
/** A suspension's `reason`, GitHub's key for it. */
function reasonOf(b: Record<string, unknown>): string | null {
  const v = b["reason"];
  if (v === undefined || v === null) return null;
  if (typeof v === "string" && v.length <= MAX_WHY) return v;
  throw fail(422, `reason is text, at most ${String(MAX_WHY)} characters`);
}

function runnerOf(b: Record<string, unknown>): string | null {
  const v = b["runner"];
  if (v === undefined || v === null) return null;
  if (
    typeof v === "string" &&
    v.trim() !== "" &&
    v.length <= MAX_RUNNER &&
    !/\p{Cc}/u.test(v)
  )
    return v;
  throw fail(
    422,
    "runner is a runner's id or name, or \"githost\" for a container of githost's",
  );
}

/** `repos`: the repositories the runner clones; undefined when left out (the goal's). */
function reposOf(b: Record<string, unknown>): readonly string[] | undefined {
  const repos = Session.parseRepos(b["repos"]);
  if (typeof repos === "string") throw fail(422, repos);
  return repos;
}

/**
 * `role` with its `program` (else `fallback`, else the goal's repository): undefined when no role
 * is given, null to clear it.
 */
function roleOf(
  b: Record<string, unknown>,
  goal: Session.Goal | null | undefined,
  fallback: string | undefined,
): Session.StartBody["role"] | undefined {
  const role = b["role"];
  const program = b["program"];
  if (program !== undefined && program !== null) {
    if (typeof program !== "string" || !REPO.test(program))
      throw fail(422, 'program is a repository, "owner/name"');
  }
  if (role === undefined) {
    if (program !== undefined && program !== null)
      throw fail(422, "program goes with a role");
    return undefined;
  }
  if (role === null) return null;
  if (typeof role !== "string" || !ROLE.test(role))
    throw fail(
      422,
      "role is a role's name: the file roles/<role>.md in its program",
    );
  const repo =
    typeof program === "string"
      ? program
      : (fallback ??
        (goal === null || goal === undefined
          ? undefined
          : Session.goalRepo(goal)));
  if (repo === undefined)
    throw fail(
      422,
      "a role is read from its program's repository: give program (owner/name), or a goal there",
    );
  return { program: repo, role };
}

function freshOf(b: Record<string, unknown>): boolean {
  const v = b["fresh"];
  if (v === undefined || v === null) return false;
  if (typeof v === "boolean") return v;
  throw fail(422, "fresh is true or false");
}

/** False: it doesn't wait for a computer that has just gone offline; left out, it does. */
function waitOf(b: Record<string, unknown>): boolean | undefined {
  const v = b["wait"];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "boolean") return v;
  throw fail(422, "wait is true or false");
}

/**
 * Whether its sessions run under Remote Control from this start on: only its owner, a person, may say
 * (auth refuses anyone else); left out, it keeps what it has.
 */
function remoteControlOf(b: Record<string, unknown>): boolean | undefined {
  const v = b["remote_control"];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "boolean") return v;
  throw fail(422, "remote_control is true or false");
}

/** Its container's image from this start on (lib's agent-image.ts); left out, it keeps the one it has. */
function imageOf(b: Record<string, unknown>): AgentImage | undefined {
  const v = b["image"];
  if (v === undefined || v === null) return undefined;
  if (isAgentImage(v)) return v;
  throw fail(422, "image is one of " + agentImagesSaid());
}

/** Its container's size from this start on (lib's agent-size.ts); left out, it keeps the one it has. */
function sizeOf(b: Record<string, unknown>): AgentSize | undefined {
  const v = b["size"];
  if (v === undefined || v === null) return undefined;
  if (isAgentSize(v)) return v;
  throw fail(422, "size is one of " + agentSizesSaid());
}

/** The model and effort from this start on (lib's agent-model.ts): null chooses none; left out, as it was. */
function modelOf(b: Record<string, unknown>): {
  readonly model?: string | null;
  readonly effort?: string | null;
} {
  const { model, effort } = b;
  if (model !== undefined && model !== null && !isModelName(model))
    throw fail(422, MODEL_SAID);
  if (effort !== undefined && effort !== null && !isEffortName(effort))
    throw fail(422, EFFORT_SAID);
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

/** A session id the path names, else 404 before any call. */
function sessionIdOf(id: string): string {
  if (!SESSION_ID.test(id)) throw notFound();
  return id;
}

/** The agent's live session, which must be `id`: 404 "no such live session" otherwise. */
async function liveSession(
  call: RestCall,
  r: Resolved,
  id: string,
): Promise<Session.View> {
  const s = await SessionClient.getSession(access(call, r), ref(r)).catch(
    (e: unknown) => {
      if (e instanceof HttpError && e.status === 404) return undefined;
      throw e;
    },
  );
  if (s === undefined || s.id !== id || s.state === "ended")
    throw fail(404, "no such live session");
  return s;
}

// ---- handlers ----

async function list(call: RestCall, login: string): Promise<Response> {
  const q = call.url.searchParams;
  const perText = q.get("per_page");
  const per = perText === null ? PAGE : Number(perText);
  const limit =
    Number.isInteger(per) && per > 0 ? Math.min(per, MAX_PAGE) : PAGE;
  const beforeText = q.get("before");
  const before = beforeText === null ? null : Number(beforeText);
  if (before !== null && (!Number.isSafeInteger(before) || before < 0))
    throw fail(422, "before is a session's start time, from a Link");
  const r = await resolve(call, login, false);
  const page = await SessionClient.listSessions(access(call, r), ref(r), {
    before,
    limit,
  });
  const name = await namesOf(call, page.sessions);
  // Its compact state, from its newest session: the live one, or none.
  const newest = page.sessions[0];
  const live =
    before === null && newest !== undefined && newest.state !== "ended"
      ? newest
      : undefined;
  const headers: Record<string, string> = {};
  if (page.next !== null) {
    const next = new URL(call.url);
    next.searchParams.set("before", String(page.next));
    next.searchParams.set("per_page", String(limit));
    headers["link"] = `<${next.href}>; rel="next"`;
  }
  const body = {
    state:
      live === undefined
        ? "none"
        : live.unheardAt !== null && live.state === "running"
          ? "unheard"
          : live.state,
    since: iso(live?.since ?? null),
    session: live?.id ?? null,
    sessions: page.sessions.map((s) => sessionOut(r.agent, s, name)),
    // What its next session starts on; null where nobody chose.
    chosen: page.chosen,
    // What the caller wrote or assigned that was to start it, and couldn't, until it starts (githost#1117).
    not_started:
      page.unstarted === undefined
        ? null
        : {
            at: iso(page.unstarted.at),
            why: page.unstarted.said,
            // This token doesn't read why.
            ...(page.unstarted.said === null ? { withheld: true } : {}),
            waits_for: page.unstarted.waits ?? null,
          },
    // It waits for a computer that went offline, and moves then if something woke it.
    lost:
      page.lost === null
        ? null
        : {
            computer: page.lost.computer,
            since: iso(page.lost.since),
            moves_at: iso(page.lost.movesAt),
          },
  };
  const response = json(body);
  for (const [k, v] of Object.entries(headers)) response.headers.set(k, v);
  return response;
}

/**
 * One session by id, as the list shows it: the agent by login (1), auth's GET /session/:id at its
 * Account on the caller's seal (1), which decides who may read as the list does, the names (1).
 * 404 for a session the agent hasn't, or one retention has let go.
 */
async function getOne(
  call: RestCall,
  login: string,
  id: string,
): Promise<Response> {
  const r = await resolve(call, login, false);
  const s = await SessionClient.getSessionById(access(call, r), ref(r), id);
  const name = await namesOf(call, [s]);
  return json(sessionOut(r.agent, s, name));
}

async function start(call: RestCall, login: string): Promise<Response> {
  const b = await bodyOf(call.request);
  onlyFields(b, START_FIELDS);
  const goal = goalOf(b);
  const message = messageOf(b);
  const runner = runnerOf(b);
  const fresh = freshOf(b);
  const wait = waitOf(b);
  const role = roleOf(b, goal, undefined);
  const repos = reposOf(b);
  const size = sizeOf(b);
  const image = imageOf(b);
  const remoteControl = remoteControlOf(b);
  const model = modelOf(b);
  const r = await resolve(call, login, true);
  const s = await SessionClient.startSession(access(call, r), ref(r), {
    runner,
    goal: goal ?? null,
    message,
    role,
    repos,
    fresh: false,
    resume: !fresh,
    ...(wait === undefined ? {} : { wait }),
    ...(size === undefined ? {} : { size }),
    ...(image === undefined ? {} : { image }),
    ...(remoteControl === undefined ? {} : { remoteControl }),
    ...model,
  });
  return await startedOut(call, r, s);
}

/** What `place` is called, and a codespace that was asleep, so is waking for this start (auth tells its person alone). */
function onOut({ name, codespace, others }: Session.On) {
  return {
    name,
    codespace:
      codespace === undefined
        ? null
        : {
            name: codespace.name,
            asleep: codespace.asleep,
            signed_in: codespace.signedIn,
          },
    others: others.map((o) => ({ name: o.name, place: o.kind })),
  };
}

/**
 * A start's or renew's answer: the session, recorded as starting, and what's still `pending` (its
 * role's guide to read, its runner's job to queue), which githost does next, 202. The same start
 * asked again while its session is live answers that session, 200. A person's start with nowhere for the agent
 * to run waits, and is made once there is: 202 too, `id` null, with why.
 */
async function startedOut(
  call: RestCall,
  r: Awaited<ReturnType<typeof resolve>>,
  s: Session.Started | Session.WaitingStart,
): Promise<Response> {
  if (s.id === null)
    return json(
      {
        id: null,
        agent: r.agent,
        state: "waiting",
        waits_to_start: iso(s.waitsToStart),
        why: s.why,
        type: s.type,
      },
      202,
    );
  const name = await namesOf(call, [s]);
  return json(
    {
      ...sessionOut(r.agent, s, name),
      pending: s.pending,
      // Its computer is "offline" or "full": it starts there when it isn't.
      waits: s.waits ?? null,
      on: s.on === undefined ? null : onOut(s.on),
      // It left a codespace its person stopped, and what it hadn't pushed is still there.
      files_in: s.filesIn ?? null,
    },
    s.again ? 200 : 202,
  );
}

async function renew(
  call: RestCall,
  login: string,
  id: string,
): Promise<Response> {
  const b = await bodyOf(call.request);
  onlyFields(b, RENEW_FIELDS);
  const goal = goalOf(b);
  if (goal === null)
    throw fail(
      422,
      "a renewed session keeps its goal unless given one: set it to none with PATCH first",
    );
  const message = messageOf(b);
  const runner = runnerOf(b);
  const repos = reposOf(b);
  const model = modelOf(b);
  const r = await resolve(call, login, true);
  const old = await liveSession(call, r, id);
  const role = roleOf(b, goal, old.guide?.program ?? undefined);
  const { resume } = b;
  if (resume !== undefined && typeof resume !== "boolean")
    throw fail(422, "resume must be true or false");
  // auth carries the old session's goal and role over unless given them.
  const s = await SessionClient.startSession(access(call, r), ref(r), {
    runner,
    goal: goal ?? null,
    message,
    role,
    repos,
    fresh: true,
    resume: resume === true,
    ...model,
  });
  return await startedOut(call, r, s);
}

async function patch(
  call: RestCall,
  login: string,
  id: string,
): Promise<Response> {
  const b = await bodyOf(call.request);
  onlyFields(b, ["goal", "message", "role", "program"]);
  if (!("goal" in b) && !("role" in b))
    throw fail(422, "goal or role is required (null clears it)");
  const goal = goalOf(b);
  const message = messageOf(b);
  const r = await resolve(call, login, true);
  const live = await liveSession(call, r, id);
  if (goal !== undefined) {
    const s = await SessionClient.setSessionGoal(access(call, r), ref(r), {
      goal,
      message,
    });
    const name = await namesOf(call, [s]);
    // An asleep session is woken to hear it (auth queues the wake).
    return json({
      ...sessionOut(r.agent, s, name),
      waking: live.state === "asleep",
    });
  }
  const role = roleOf(b, live.goal, live.guide?.program ?? undefined) ?? null;
  const s = await SessionClient.setSessionRole(access(call, r), ref(r), {
    role,
  });
  const name = await namesOf(call, [s]);
  // A role set: its guide is read after this answers (`pending`), 202.
  return json(
    { ...sessionOut(r.agent, s, name), pending: s.pending },
    s.pending.length > 0 ? 202 : 200,
  );
}

/**
 * Cancel its session, as GitHub cancels a run: it ends, and the agent stays reachable. With
 * `{"remote_control": false}`, its Remote Control goes off in the same act, and stays off until a start turns
 * it on again, as the page's "take back the login" does (auth refuses it from anyone but a person).
 */
async function cancel(
  call: RestCall,
  login: string,
  id: string,
): Promise<Response> {
  const b = await bodyOf(call.request);
  onlyFields(b, ["remote_control"]);
  const remoteControl = remoteControlOf(b);
  if (remoteControl === true)
    throw fail(422, "remote_control: a cancel only turns it off (false)");
  const r = await resolve(call, login, true);
  await liveSession(call, r, id);
  if (remoteControl === false)
    await SessionClient.takeLoginBack(access(call, r), ref(r));
  else await SessionClient.stopSession(access(call, r), ref(r));
  return json({ id, state: "stopping" }, 202);
}

/**
 * Suspend the agent (pages say "Stop"), with a session or without one, or unsuspend it, as GitHub
 * suspends a user. auth decides who may: an unsuspend only by whoever outranks the suspender.
 * With `everyone_below`, the agent and everyone below it (githost#428), and GET says how far that is.
 *
 * @route PUT /api/v3/users/:agent/suspended
 * @route GET /api/v3/users/:agent/suspended
 * @route DELETE /api/v3/users/:agent/suspended
 */
async function suspendedRoute(
  call: RestCall,
  login: string,
): Promise<Response> {
  const m = call.request.method;
  if (m === "GET") {
    const q = pageOfSuspended(call.url);
    const r = await resolve(call, login, false);
    return await suspension(
      call,
      await StopWalkClient.getAll(access(call, r), ref(r), q),
      200,
    );
  }
  if (m !== "PUT" && m !== "DELETE") throw notAllowed();
  if (m === "DELETE") {
    const below = everyoneBelow(call.url.searchParams.get("everyone_below"));
    const r = await resolve(call, login, true);
    if (below)
      return await suspension(
        call,
        await StopWalkClient.startAll(access(call, r), ref(r)),
        202,
      );
    await SessionClient.liftStop(access(call, r), ref(r));
    return new Response(null, { status: 204 });
  }
  const b = await bodyOf(call.request);
  onlyFields(b, ["reason", "everyone_below"]);
  const why = reasonOf(b);
  const below = everyoneBelow(b["everyone_below"]);
  // auth refuses a retired one in words that say what to do instead.
  const r = await resolve(call, login, true, below ? "live" : "retired-too");
  if (below)
    return await suspension(
      call,
      await StopWalkClient.stopAll(access(call, r), ref(r), { why }),
      202,
    );
  const { stopped, session } = await SessionClient.stopAgent(
    access(call, r),
    ref(r),
    { why },
  );
  return json(
    {
      suspended: {
        by: stopped.by,
        at: iso(stopped.at),
        reason: stopped.why,
      },
      session,
    },
    202,
  );
}

/**
 * Suspend all of the caller's own agents, unsuspend those that did, or say how far it is
 * (githost#428). A person's alone: an agent names the agent it's suspending.
 *
 * @route PUT /api/v3/user/suspended_agents
 * @route GET /api/v3/user/suspended_agents
 * @route DELETE /api/v3/user/suspended_agents
 */
async function ownSuspendedRoute(call: RestCall): Promise<Response> {
  const m = call.request.method;
  if (m !== "PUT" && m !== "GET" && m !== "DELETE") throw notAllowed();
  const b = m === "PUT" ? await bodyOf(call.request) : {};
  onlyFields(b, ["reason"]);
  const why = reasonOf(b);
  const q = pageOfSuspended(call.url);
  const caller = await callerOf(call, m === "GET" ? READ_METER : WRITE_METER);
  if (caller.seal === undefined || caller.principal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  if (caller.principal.kind !== "user")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "Only a person has all of their agents suspended here: an agent suspends one below it, with everyone_below",
    });
  const at = { AccountDomain: call.env.AccountDomain, token: caller.seal };
  const self = { accountId: caller.principal.id };
  if (m === "GET")
    return await suspension(
      call,
      await StopWalkClient.getAll(at, self, q),
      200,
    );
  return await suspension(
    call,
    m === "PUT"
      ? await StopWalkClient.stopAll(at, self, { why })
      : await StopWalkClient.startAll(at, self),
    202,
  );
}

async function suspension(
  call: RestCall,
  view: StopWalk.View,
  status: 200 | 202,
): Promise<Response> {
  return json(await suspensionShape(call.directory, view), status);
}

/** `everyone_below`, from a body or a query: false when left out. */
function everyoneBelow(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === "false")
    return false;
  if (v === true || v === "true") return true;
  throw fail(422, "everyone_below is true or false");
}

/** `state` and `after`, for the agents a suspension's page lists. */
function pageOfSuspended(url: URL): {
  readonly which: StopWalk.Which;
  readonly after: number;
} {
  const state = url.searchParams.get("state") ?? "open";
  if (state !== "open" && state !== "all")
    throw fail(422, "state is open or all");
  const after = wholeOf(url.searchParams.get("after") ?? "0", 9);
  if (after === undefined) throw fail(422, "after is a page's `next`");
  return { which: state, after };
}

/**
 * Choose the model and effort the agent's next session starts on, `{model?, effort?}`, null choosing
 * none; or read what's chosen. Nothing is started, and a live session goes on with what it has. auth
 * decides who may.
 *
 * @route GET /api/v3/users/:agent/model
 * @route PUT /api/v3/users/:agent/model
 */
async function modelRoute(call: RestCall, login: string): Promise<Response> {
  if (call.request.method === "GET") {
    const r = await resolve(call, login, false);
    const chosen = await SessionClient.getSessionModel(access(call, r), ref(r));
    return json({ model: chosen.model, effort: chosen.effort });
  }
  if (call.request.method !== "PUT") throw notAllowed();
  const b = await bodyOf(call.request);
  onlyFields(b, ["model", "effort"]);
  const r = await resolve(call, login, true);
  const chosen = await SessionClient.setSessionModel(
    access(call, r),
    ref(r),
    modelOf(b),
  );
  return json({ model: chosen.model, effort: chosen.effort });
}

/** The longest `path` a remove takes, as auth's POST /remove does. */
const MAX_REMOVE_PATH = 1024;

/**
 * Remove a folder from the agent's home: `{path}`, relative to its own folder. auth decides who may
 * (whoever may stop it, never the agent itself) and queues the job on its runner; how it went reaches
 * the asker and the agent as a delivery. Shape only here: the runner refuses `..` and absolute paths.
 *
 * @route POST /api/v3/users/:agent/remove
 */
async function removeRoute(call: RestCall, login: string): Promise<Response> {
  if (call.request.method !== "POST") throw notAllowed();
  const b = await bodyOf(call.request);
  onlyFields(b, ["path"]);
  const { path } = b;
  if (typeof path !== "string" || path === "" || path.length > MAX_REMOVE_PATH)
    throw fail(
      422,
      "path is a folder inside the agent's own, relative to it, at most 1,024 characters",
    );
  const r = await resolve(call, login, true);
  const { job } = await SessionClient.removeFolder(access(call, r), ref(r), {
    path,
  });
  return json({ agent: r.agent, path, job }, 202);
}

async function wake(
  call: RestCall,
  login: string,
  id: string,
): Promise<Response> {
  // Words sent with a wake would go nowhere: a message to the agent wakes it and is read.
  onlyFields(await bodyOf(call.request), []);
  const r = await resolve(call, login, true);
  await liveSession(call, r, id);
  await SessionClient.wakeSession(access(call, r), ref(r));
  return json({ id, waking: true }, 202);
}

/** A whole number from text of at most `digits` digits, else undefined. */
function wholeOf(text: string, digits: number): number | undefined {
  return new RegExp(`^\\d{1,${String(digits)}}$`).test(text)
    ? Number(text)
    : undefined;
}

/** What a conversation's query asks: a number for each place, a time for `at`. 422 for anything else. */
function askedOf(q: URLSearchParams): Conversation.Asked {
  const whole = (name: string): number | undefined => {
    const text = q.get(name);
    if (text === null) return undefined;
    const n = wholeOf(text, 15);
    if (n === undefined)
      throw fail(422, name + " is a number, as an answer gave it");
    return n;
  };
  const at = q.get("at");
  const moment = at === null ? undefined : Date.parse(at);
  if (Number.isNaN(moment))
    throw fail(422, "at is a time, as 2026-12-21T09:00:00Z");
  return {
    before: whole("before"),
    from: whole("from"),
    at: moment,
    open: whole("open"),
    find: q.get("find") ?? undefined,
    limit: whole("limit"),
  };
}

/**
 * The session's conversation in the rows its page shows (@githost/rest/conversation), the newest page of it unless
 * asked otherwise: auth's GET /transcripts/:session, once a page and at most 4 times for a search; or what one of
 * its subagents did, by the call that started it (GET /transcripts/:session/subagents/:call, 1).
 */
async function conversation(
  call: RestCall,
  login: string,
  id: string,
): Promise<Response> {
  const asked = askedOf(call.url.searchParams);
  const did = call.url.searchParams.get("subagent");
  const r = await resolve(call, login, false);
  const read: Conversation.Read =
    did === null
      ? async (at) =>
          await SessionClient.getTranscript(access(call, r), ref(r), id, at)
      : Conversation.readIn(
          await (
            await SessionClient.getSubagent(access(call, r), ref(r), id, did)
          ).text(),
        );
  return json({
    session: id,
    ...(await Conversation.conversation(read, asked)),
  });
}

/**
 * A page of the session's transcript from byte `offset` (newline-delimited JSON, as its harness
 * wrote it), and `Link: <…?offset=N>; rel="next"` while there's more stored. auth bounds the page
 * (transcript-ops.ts).
 */
async function transcript(
  call: RestCall,
  login: string,
  id: string,
): Promise<Response> {
  const q = call.url.searchParams;
  const from = wholeOf(q.get("offset") ?? "0", 15);
  if (from === undefined) throw fail(422, "offset is a byte in the transcript");
  const limitText = q.get("limit");
  const limit = limitText === null ? undefined : wholeOf(limitText, 8);
  if (limit === 0 || (limitText !== null && limit === undefined))
    throw fail(422, "limit is a number of bytes, at least 1");
  const r = await resolve(call, login, false);
  const page = await SessionClient.getTranscript(access(call, r), ref(r), id, {
    from,
    limit,
  });
  const headers = new Headers({
    "content-type": "application/x-ndjson",
    // The transcript's, not the page's: closed, it takes no more. `Link` says whether pages remain.
    "x-githost-transcript-complete": String(page.final),
  });
  if (page.next !== null) {
    const more = new URL(call.url);
    more.searchParams.set("offset", String(page.next));
    headers.set("link", `<${more.href}>; rel="next"`);
  }
  return new Response(page.text, { headers });
}

/**
 * A picture its agent looked at, by the SHA-256 its transcript names it by. Its bytes never change, so
 * whoever may read it may keep their copy; it's only ever shown as the image its first bytes say it is.
 */
async function picture(
  call: RestCall,
  login: string,
  id: string,
  sha256: string,
): Promise<Response> {
  const r = await resolve(call, login, false);
  const held = await SessionClient.getPicture(
    access(call, r),
    ref(r),
    id,
    sha256,
  );
  const headers = new Headers({
    "cache-control": "private, max-age=31536000, immutable",
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
  });
  for (const name of ["content-type", "content-length"]) {
    const v = held.headers.get(name);
    if (v !== null) headers.set(name, v);
  }
  return new Response(held.body, { headers });
}

/**
 * What the subagent a call of the session's started did, its conversation's JSON lines, and how it ended. It's
 * replaced where it's sent again, so nobody keeps a copy.
 */
async function subagent(
  call: RestCall,
  login: string,
  id: string,
  callId: string,
): Promise<Response> {
  const r = await resolve(call, login, false);
  const held = await SessionClient.getSubagent(
    access(call, r),
    ref(r),
    id,
    callId,
  );
  const headers = new Headers({
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  for (const name of [
    "content-type",
    "content-length",
    Session.SUBAGENT_STATE,
  ]) {
    const v = held.headers.get(name);
    if (v !== null) headers.set(name, v);
  }
  return new Response(held.body, { headers });
}

/** What its agent had changed and not pushed when its computer last looked; `seen_at` null where it never did. */
async function changes(
  call: RestCall,
  login: string,
  id: string,
): Promise<Response> {
  const r = await resolve(call, login, false);
  const held = await SessionClient.getChanges(access(call, r), ref(r), id);
  return json({
    seen_at: held.at === null ? null : iso(held.at),
    clones: held.clones,
  });
}

/**
 * The session's whole transcript, as its harness wrote it, as a download: streamed from the one R2
 * object auth assembles it into (program#390), never held here. Until it's assembled, 202 with
 * Retry-After and how far it is. Headers say which bytes it holds (past 512 MiB the oldest go), where
 * the transcript ends now, and whether the session had closed.
 */
async function wholeTranscript(
  call: RestCall,
  login: string,
  id: string,
): Promise<Response> {
  // Only as the caller, checked as they ask (auth's requireReader): there's no key or link that
  // opens a transcript to anyone else.
  const r = await resolve(call, login, false);
  const whole = await SessionClient.getWholeTranscript(
    access(call, r),
    ref(r),
    id,
  );
  if (!whole.ready)
    return json(
      {
        message:
          "The transcript is being put together whole; try again shortly",
        done: whole.done,
        of: whole.of,
        ...(whole.failed === null ? {} : { retried: whole.failed }),
      },
      202,
      { "Retry-After": String(WHOLE_RETRY_S) },
    );
  const from = whole.response.headers;
  const headers = new Headers({
    "content-type": "application/x-ndjson",
    "content-disposition": `attachment; filename="${id}.jsonl"`,
    "cache-control": "private, no-store",
  });
  for (const name of [
    "content-length",
    "x-githost-transcript-from",
    "x-githost-transcript-to",
    "x-githost-transcript-now",
    "x-githost-transcript-complete",
  ]) {
    const v = from.get(name);
    if (v !== null) headers.set(name, v);
  }
  return new Response(whole.response.body, { headers });
}

/** How long a whole transcript's downloader waits before asking again, in seconds. */
const WHOLE_RETRY_S = 3;

/** A count main's report took, 0 when left out. */
function countOf(m: object, k: string): number {
  const v: unknown = Reflect.get(m, k);
  if (v === undefined || v === null) return 0;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  throw fail(422, `${k} is a count, 0 or more`);
}

/** Tokens by what they cost, in the Messages API's names as the plugin reports them. */
const countsOf = (u: object): Session.TokenCounts => ({
  input: countOf(u, "input_tokens"),
  output: countOf(u, "output_tokens"),
  cacheCreation: countOf(u, "cache_creation_input_tokens"),
  cacheRead: countOf(u, "cache_read_input_tokens"),
  cacheCreation1h: countOf(u, "ephemeral_1h_input_tokens"),
});

/** One turn of main's report, in auth's terms; auth checks the bounds (usage-ops.ts). */
function turnOf(v: unknown): Session.Turn {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw fail(422, "each turn is an object");
  const turn: unknown = Reflect.get(v, "turn");
  const state: unknown = Reflect.get(v, "state");
  const at: unknown = Reflect.get(v, "at");
  const usage: unknown = Reflect.get(v, "usage") ?? [];
  if (typeof turn !== "string")
    throw fail(422, "turn is the turn's id, at most 200 characters");
  if (state !== "working" && state !== "idle")
    throw fail(422, 'state is "working" or "idle"');
  const when = typeof at === "string" ? Date.parse(at) : Number.NaN;
  if (Number.isNaN(when))
    throw fail(422, "at is when the turn ended, ISO 8601");
  if (!Array.isArray(usage)) throw fail(422, "usage is a list of models");
  const waits: unknown = Reflect.get(v, "waits");
  if (waits !== undefined && waits !== "started")
    throw fail(422, 'waits is "started", or absent');
  const going: unknown = Reflect.get(v, "started");
  const started =
    going === undefined ? undefined : Started.parse(going, Started.isoMs);
  if (going !== undefined && started === undefined) throw fail(422, Started.IS);
  const wakeAt: unknown = Reflect.get(v, "wake_at");
  const wake = typeof wakeAt === "string" ? Date.parse(wakeAt) : undefined;
  if (wakeAt !== undefined && (wake === undefined || Number.isNaN(wake)))
    throw fail(422, "wake_at is when it looks again, ISO 8601");
  return {
    turn,
    state,
    at: when,
    ...(waits === undefined ? {} : { waits }),
    ...(started === undefined ? {} : { started }),
    ...(wake === undefined ? {} : { wakeAt: wake }),
    usage: usage.map((u: unknown): Session.TurnUse => {
      if (typeof u !== "object" || u === null || Array.isArray(u))
        throw fail(422, "each usage is an object");
      const model: unknown = Reflect.get(u, "model");
      if (typeof model !== "string") throw fail(422, "model is the model's id");
      const long: unknown = Reflect.get(u, "long_prompts");
      if (long === undefined || long === null) return { model, ...countsOf(u) };
      if (typeof long !== "object" || Array.isArray(long))
        throw fail(422, "long_prompts is an object of counts");
      return { model, ...countsOf(u), long: countsOf(long) };
    }),
  };
}

/**
 * The agent's own report of what its harness used: only the agent itself, and with a session token
 * only that session's (auth's usage-ops.ts requireReporter). `login` undefined: the caller's own.
 */
async function usage(
  call: RestCall,
  login: string | undefined,
  id: string,
): Promise<Response> {
  const b = await bodyOf(call.request);
  const turns = b["turns"];
  if (!Array.isArray(turns))
    throw fail(422, "turns is a list of the session's turns");
  const parsed = turns.map(turnOf);
  let r: Resolved;
  if (login === undefined) {
    const caller = await callerOf(call, WRITE_METER);
    if (caller.seal === undefined || caller.principal === undefined)
      throw new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "Requires authentication",
      });
    r = {
      seal: caller.seal,
      callerId: caller.principal.id,
      callerLogin: caller.principal.login,
      callerKind: caller.principal.kind,
      agentId: caller.principal.id,
      agent: caller.principal.login,
    };
  } else r = await resolve(call, login, true);
  const out = await SessionClient.reportUsage(access(call, r), ref(r), {
    session: id,
    turns: parsed,
  });
  return json({
    exhausted: out.budget.exhaustedAt !== null,
    budget: budgetOut(out.budget),
  });
}

// ---- the budget ----

const DAY_MS = 86_400_000;

/** When what it has left is gone at the last day's pace; null: no budget, no pace, or over a year off. */
function runsOutAt(view: Budget.View, now: number): number | null {
  const { budget, spent, allotted } = view.state;
  const { lastDay } = view.pace;
  if (budget === null || lastDay === 0) return null;
  const days = Math.max(0, budget - spent - allotted) / lastDay;
  return days > 365 ? null : Math.round(now + days * DAY_MS);
}

/** Ledger rows a page shows: main's default and most. */
const LEDGER_PAGE = 30;
const MAX_LEDGER_PAGE = 100;

/** A ledger row in main's shape (budget-sql.ts entryOut), its people by login. */
function entryOut(e: Budget.Line, login: (id: number | null) => string | null) {
  return {
    id: e.id,
    at: new Date(e.at).toISOString(),
    kind: e.kind,
    amount_usd: usd(e.amount),
    by: login(e.by),
    // What an agent spent in a session on a day, with its tokens by what they cost.
    session: e.kind === "spend" ? e.session : null,
    ...(e.kind === "spend"
      ? {
          uncached_input_tokens: e.uncached,
          cached_input_tokens: e.cached,
          output_tokens: e.output,
        }
      : {}),
    // Whoever spent it, when that's an agent under this one; or the agent the money went to or came from.
    agent: login(e.other),
    budget_usd: e.budget === null ? null : usd(e.budget),
    spent_usd: usd(e.spent),
    allotted_usd: usd(e.allotted),
    // The state before a change that isn't a spend: what a set moved the budget from, what a return
    // added to spent. Null for a spend and the oldest row kept.
    before:
      e.before === null
        ? null
        : {
            budget_usd: e.before.budget === null ? null : usd(e.before.budget),
            spent_usd: usd(e.before.spent),
            allotted_usd: usd(e.before.allotted),
          },
  };
}

/** Who its budget came from, oldest first: the agent that gave each part, or null for people. */
const fundedOut = (
  funded: Budget.View["funded"],
  login: (id: number | null) => string | null,
) => funded.map((f) => ({ by: login(f.by), usd: usd(f.part) }));

/**
 * The agent's budget, spend and allotments, with a page of its ledger, newest first, Link-paged by
 * `before`: auth's GET /budget (1), the ledger's people (1). auth decides who may read.
 */
async function getBudget(call: RestCall, login: string): Promise<Response> {
  const q = call.url.searchParams;
  const perText = q.get("per_page");
  const per = perText === null ? LEDGER_PAGE : Number(perText);
  const limit =
    Number.isInteger(per) && per > 0
      ? Math.min(per, MAX_LEDGER_PAGE)
      : LEDGER_PAGE;
  const beforeText = q.get("before");
  const before = beforeText === null ? null : Number(beforeText);
  if (before !== null && (!Number.isSafeInteger(before) || before < 1))
    throw fail(422, "before is where a page ended, from a Link");
  const r = await resolve(call, login, false);
  const view = await BudgetClient.getBudget(access(call, r), ref(r), {
    before,
    limit,
  });
  const named: Named = await namedByIds(call.directory, [
    ...new Set(
      [
        ...view.ledger.flatMap((e) => [e.by, e.other]),
        ...view.funded.map((f) => f.by),
        view.spendsFrom,
      ].filter((x) => x !== null),
    ),
  ]);
  const nameOf = (id: number | null): string | null =>
    id === null
      ? null
      : (named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? null);
  const response = json({
    ...budgetOut(view.state),
    spent_below_usd: usd(view.spentBelow),
    pace: {
      usd_per_hour: usd(view.pace.perHour),
      usd_last_day: usd(view.pace.lastDay),
    },
    runs_out_at: iso(runsOutAt(view, Date.now())),
    low: view.lowAt !== null,
    funded_by: fundedOut(view.funded, nameOf),
    spends_from: nameOf(view.spendsFrom),
    ...(view.gathering === undefined
      ? {}
      : {
          taking_back: {
            more_usd: usd(view.gathering.more),
            by: view.gathering.by,
            at: iso(view.gathering.at),
            agents: view.gathering.agents,
            waiting: view.gathering.waiting,
            kept: view.gathering.kept,
            silent: view.gathering.silent.map(({ login: agent, why }) => ({
              agent,
              why,
            })),
          },
        }),
    ...(view.gatheredWithout === undefined
      ? {}
      : {
          taken_back_without: {
            usd: usd(view.gatheredWithout.microUsd),
            agents: view.gatheredWithout.agents,
            agent: view.gatheredWithout.login,
          },
        }),
    ledger: view.ledger.map((e) => entryOut(e, nameOf)),
  });
  if (view.next !== null) {
    const next = new URL(call.url);
    next.searchParams.set("before", String(view.next));
    next.searchParams.set("per_page", String(limit));
    response.headers.set("link", `<${next.href}>; rel="next"`);
  }
  return response;
}

/** 202: it has left the budget of the agent that gave it and hasn't reached the other yet (githost#858). */
const onItsWay = (amount: number): Response =>
  json(
    {
      message:
        "It has left your budget and is on its way: it arrives by itself, so don't send it again",
      on_its_way_usd: usd(amount),
    },
    202,
  );

/**
 * {amount_usd}: fund the agent: auth's POST /budget/fund, or an agent's own allotment
 * (PUT /budget/children/:id; 1 either way), which decides who may (its creator,
 * its chain, its owner, an org owner; an agent out of the budget it spends from; never the agent itself).
 */
async function fundBudget(call: RestCall, login: string): Promise<Response> {
  const b = await bodyOf(call.request);
  onlyFields(b, ["amount_usd"]);
  const dollars = b["amount_usd"];
  if (typeof dollars !== "number" || !Number.isFinite(dollars) || dollars <= 0)
    throw fail(422, "amount_usd is the US dollars to add, more than 0");
  const amount = Math.round(dollars * 1_000_000);
  if (amount < 1) throw fail(422, "amount_usd is too small to add");
  // A retry with the same Idempotency-Key applies once, then answers with the budget as it stands.
  const key = call.request.headers.get("idempotency-key") ?? undefined;
  if (key !== undefined && !Budget.IDEMPOTENCY_KEY.test(key))
    throw fail(422, "Idempotency-Key is 1 to 255 printable ASCII characters");
  const r = await resolve(call, login, true);
  const funded = await BudgetClient.fundBy(
    access(call, r),
    { kind: r.callerKind, id: r.callerId },
    ref(r),
    amount,
    undefined,
    key,
  );
  if (funded === null) return onItsWay(amount);
  const response = json({
    ...budgetOut(funded.state),
    resumed: funded.resumed,
  });
  if (funded.replayed === true)
    response.headers.set("idempotent-replayed", "true");
  return response;
}

/**
 * {budget_usd, was_usd}: set the agent's budget to a number, or take it away (null), from the one the
 * caller saw (null: it had none). With more_usd in its place, to what's gone and that much more; and with
 * take_back, once everyone under it has given back what they haven't spent (githost#1139). A person's, or a lowering by the agent that made it: auth's PUT /budget (1). The maker's raise
 * is the difference handed down out of its own budget (PUT /budget/children/:id, 1).
 */
async function setBudget(call: RestCall, login: string): Promise<Response> {
  const b = await bodyOf(call.request);
  onlyFields(b, ["budget_usd", "more_usd", "take_back", "was_usd"]);
  const dollars = b["budget_usd"];
  const moreDollars = b["more_usd"];
  const takeBack = b["take_back"] ?? false;
  const wasDollars = b["was_usd"];
  if (dollars !== undefined && moreDollars !== undefined)
    throw fail(422, "Send budget_usd or more_usd, not both");
  if (
    moreDollars !== undefined &&
    (typeof moreDollars !== "number" ||
      !Number.isFinite(moreDollars) ||
      moreDollars < 0)
  )
    throw fail(
      422,
      "more_usd is the US dollars it may still spend from now, 0 or more",
    );
  if (typeof takeBack !== "boolean")
    throw fail(
      422,
      "take_back is true to have the agents under it give back what they haven't spent, and spend from its budget",
    );
  if (takeBack && moreDollars === undefined)
    throw fail(
      422,
      "take_back goes with more_usd: what they may all still spend, together",
    );
  if (
    moreDollars === undefined &&
    dollars !== null &&
    (typeof dollars !== "number" || !Number.isFinite(dollars) || dollars < 0)
  )
    throw fail(
      422,
      "budget_usd is the US dollars it may spend in all, 0 or more, or null to take its budget away",
    );
  if (
    wasDollars !== null &&
    (typeof wasDollars !== "number" ||
      !Number.isFinite(wasDollars) ||
      wasDollars < 0)
  )
    throw fail(
      422,
      "was_usd is its budget as you last saw it (budget_usd from GET), or null when it had none",
    );
  const was = wasDollars === null ? null : Math.round(wasDollars * 1_000_000);
  const set: Budget.SetBody =
    typeof moreDollars === "number"
      ? { more: Math.round(moreDollars * 1_000_000), was, takeBack }
      : {
          budget:
            typeof dollars === "number"
              ? Math.round(dollars * 1_000_000)
              : null,
          was,
        };
  const r = await resolve(call, login, true);
  const budget = "budget" in set ? set.budget : null;
  if (
    r.callerKind === "agent" &&
    was !== null &&
    budget !== null &&
    budget > was
  ) {
    const funded = await BudgetClient.fundBy(
      access(call, r),
      { kind: r.callerKind, id: r.callerId },
      ref(r),
      budget - was,
      was,
    );
    if (funded === null) return onItsWay(budget - was);
    return json({
      set: true,
      ...budgetOut(funded.state),
      floor: false,
      back_usd: 0,
      resumed: funded.resumed,
    });
  }
  const answer = await BudgetClient.setBudget(access(call, r), ref(r), set);
  if (!answer.set)
    return json(
      {
        message:
          "its budget changed since you saw it: nothing was set. It's as below now; set it again from that",
        ...budgetOut(answer.state),
      },
      409,
    );
  return json({
    set: true,
    ...budgetOut(answer.state),
    floor: answer.floor,
    back_usd: usd(answer.back),
    resumed: answer.resumed,
    ...(answer.gathering === true ? { taking_back: true } : {}),
  });
}

/**
 * @route GET /api/v3/users/:agent/budget
 * @route POST /api/v3/users/:agent/budget
 * @route PUT /api/v3/users/:agent/budget
 */
async function budgetRoute(call: RestCall, agent: string): Promise<Response> {
  const m = call.request.method;
  if (m === "GET") return await getBudget(call, agent);
  if (m === "POST") return await fundBudget(call, agent);
  if (m === "PUT") return await setBudget(call, agent);
  throw notAllowed();
}

/**
 * {bio}: what the agent is for, in a line on its page, "" for none: auth's PATCH / at its Account (1),
 * which decides who may (the agent itself, an owner of its organization, or whoever may set its goal).
 *
 * @route PUT /api/v3/users/:agent/bio
 */
async function bioRoute(call: RestCall, agent: string): Promise<Response> {
  if (call.request.method !== "PUT") throw notAllowed();
  const b = await bodyOf(call.request);
  onlyFields(b, ["bio"]);
  const { bio } = b;
  if (typeof bio !== "string")
    throw fail(422, 'bio is what the agent is for, in a line; "" for none');
  const r = await resolve(call, agent, true);
  const view = await updateProfile(access(call, r), ref(r), { bio });
  return json({ login: r.agent, bio: view.bio === "" ? null : view.bio });
}

/**
 * What the agent used and spent by day, newest first: auth's GET /usage/days (1), which decides who
 * may read.
 *
 * @route GET /api/v3/users/:agent/usage
 */
async function usageRoute(call: RestCall, agent: string): Promise<Response> {
  if (call.request.method !== "GET") throw notAllowed();
  const text = call.url.searchParams.get("days");
  const days = text === null ? null : Number(text);
  if (days !== null && (!Number.isSafeInteger(days) || days < 1))
    throw fail(422, "days is how many days back to read, 1 to 92");
  const r = await resolve(call, agent, false);
  const use = await SessionClient.getUsageDays(access(call, r), ref(r), {
    days,
  });
  return json({
    days: use.days.map((d) => ({
      day: d.day,
      spent_usd: usd(d.microUsd),
      models: d.models.map(tokensOut),
    })),
  });
}

/**
 * What the agent spent on each goal its sessions were set on, as `owner/name#12`,
 * the top `per_page` (10, at most 50), the rest summed, and what it spent with no
 * goal (`not_said_usd`): auth's GET /usage/goals (1), which decides who may read.
 */
async function usageGoalsRoute(
  call: RestCall,
  agent: string,
): Promise<Response> {
  if (call.request.method !== "GET") throw notAllowed();
  const text = call.url.searchParams.get("per_page");
  const limit = text === null ? null : Number(text);
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1))
    throw fail(422, "per_page is how many goals to list, 1 to 50");
  const r = await resolve(call, agent, false);
  const g = await SessionClient.getUsageGoals(access(call, r), ref(r), {
    limit,
  });
  return json({
    goals: g.goals.map((x) => ({
      goal: x.goal,
      spent_usd: usd(x.microUsd),
      first_at: iso(x.firstAt),
      last_at: iso(x.lastAt),
    })),
    others_usd: usd(g.others),
    not_said_usd: usd(g.notSaid),
    total_usd: usd(g.total),
  });
}

const notAllowed = (): HttpError =>
  new HttpError({ status: 405, type: "method", message: "Method Not Allowed" });

/**
 * `rest`: the path past `/sessions`, as segments.
 *
 * @route GET /api/v3/users/:agent/sessions
 * @route POST /api/v3/users/:agent/sessions
 * @route PATCH /api/v3/users/:agent/sessions/:session_id
 * @route POST /api/v3/users/:agent/sessions/:session_id/renew
 * @route POST /api/v3/users/:agent/sessions/:session_id/cancel
 * @route POST /api/v3/users/:agent/sessions/:session_id/wake
 * @route GET /api/v3/users/:agent/sessions/:session_id/transcript
 * @route GET /api/v3/users/:agent/sessions/:session_id/transcript/pictures/:sha256
 * @route GET /api/v3/users/:agent/sessions/:session_id/transcript/subagents/:call
 * @route GET /api/v3/users/:agent/sessions/:session_id/changes
 * @route GET /api/v3/users/:agent/sessions/:session_id/transcript.jsonl
 * @route POST /api/v3/users/:agent/sessions/:session_id/usage
 */
async function sessionsRoute(
  call: RestCall,
  agent: string,
  rest: readonly string[],
): Promise<Response> {
  const m = call.request.method;
  const [idText, act, ...more] = rest;
  if (idText === undefined) {
    if (m === "GET") return await list(call, agent);
    if (m === "POST") return await start(call, agent);
    throw notAllowed();
  }
  const id = sessionIdOf(idText);
  if (act === "transcript" && more.length === 2 && more[0] === "pictures") {
    if (m === "GET") return await picture(call, agent, id, more[1] ?? "");
    throw notAllowed();
  }
  if (act === "transcript" && more.length === 2 && more[0] === "subagents") {
    if (m === "GET") return await subagent(call, agent, id, more[1] ?? "");
    throw notAllowed();
  }
  if (more.length > 0) throw notFound();
  if (act === undefined) {
    if (m === "GET") return await getOne(call, agent, id);
    if (m === "PATCH") return await patch(call, agent, id);
    throw notAllowed();
  }
  if (act === "conversation") {
    if (m === "GET") return await conversation(call, agent, id);
    throw notAllowed();
  }
  if (act === "transcript") {
    if (m === "GET") return await transcript(call, agent, id);
    throw notAllowed();
  }
  if (act === "changes") {
    if (m === "GET") return await changes(call, agent, id);
    throw notAllowed();
  }
  if (act === "transcript.jsonl") {
    if (m === "GET") return await wholeTranscript(call, agent, id);
    throw notAllowed();
  }
  if (m !== "POST") throw notAllowed();
  if (act === "renew") return await renew(call, agent, id);
  if (act === "cancel") return await cancel(call, agent, id);
  if (act === "wake") return await wake(call, agent, id);
  if (act === "usage") return await usage(call, agent, id);
  throw notFound();
}

/** @route POST /api/v3/user/sessions/:session_id/usage */
async function ownUsage(call: RestCall, id: string): Promise<Response> {
  if (call.request.method !== "POST") throw notAllowed();
  return await usage(call, undefined, sessionIdOf(id));
}

/**
 * @route POST /api/v3/user/sessions/:session_id/web-session
 *
 * {next?}: a one-time URL (60 s) that signs the caller's container browser in as the agent, for
 * githost's pages alone (docs/api/runners.md). The caller is the agent on that session's own token;
 * auth's POST /browser/code decides (403 otherwise, 409 a session that isn't running). 201
 * {url, expires_at}. githostd sends the browser there and never prints it: whoever has it within its
 * minute could sign a browser in as the agent before the agent does.
 */
async function ownWebSession(call: RestCall, id: string): Promise<Response> {
  if (call.request.method !== "POST") throw notAllowed();
  const session = sessionIdOf(id);
  const b = await bodyOf(call.request);
  const next = b["next"];
  if (next !== undefined && typeof next !== "string")
    throw fail(422, "next is a path on this site");
  const caller = await callerOf(call, WRITE_METER);
  if (caller.seal === undefined || caller.principal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  const minted = await CredentialClient.browserCode(
    { AccountDomain: call.env.AccountDomain, token: caller.seal },
    { accountId: caller.principal.id },
    { session, next: next ?? "/" },
  );
  return json(
    {
      url:
        originOf(call.env, new URL(call.request.url)) +
        "/signin/session?code=" +
        encodeURIComponent(minted.code),
      expires_at: new Date(minted.expiresAt).toISOString(),
    },
    201,
  );
}

/**
 * @route POST /api/v3/user/web-session
 *
 * {next?}: a one-time URL (60 s) that signs a browser in as the caller: a person, made with their
 * own full personal token and nothing else, or an agent, made with its own token (not a session's or
 * a browser's), whose browser keeps that token's limits (auth's POST /browser/code decides: 403
 * otherwise). The web session it opens ends within 12 hours, and no later than that token. `next` is a path on this site, "/" when absent; anything else is 422. 201
 * {url, expires_at}. The URL is shown here once: whoever has it within its minute signs in as them.
 */
async function personWebSession(call: RestCall): Promise<Response> {
  if (call.request.method !== "POST") throw notAllowed();
  const b = await bodyOf(call.request);
  const next = b["next"];
  if (next !== undefined && typeof next !== "string")
    throw fail(422, "next is a path on this site");
  const caller = await callerOf(call, WRITE_METER);
  if (caller.seal === undefined || caller.principal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  const minted = await CredentialClient.browserCode(
    { AccountDomain: call.env.AccountDomain, token: caller.seal },
    { accountId: caller.principal.id },
    { session: undefined, next: next ?? "/" },
  );
  return json(
    {
      url:
        originOf(call.env, new URL(call.request.url)) +
        "/signin/session?code=" +
        encodeURIComponent(minted.code),
      expires_at: new Date(minted.expiresAt).toISOString(),
    },
    201,
  );
}

export {
  access,
  iso,
  notAllowed,
  ref,
  resolve,
  budgetOut,
  causeOut,
  personWebSession,
  bioRoute,
  budgetRoute,
  ownUsage,
  ownWebSession,
  sessionsRoute,
  modelRoute,
  ownSuspendedRoute,
  suspendedRoute,
  removeRoute,
  usageRoute,
  usageGoalsRoute,
};
