// The runner protocol at api, `/api/runner/…` (docs/api/runners.md), called
// by a registered runner with its credential (`Authorization: Bearer
// ghn_…`). Pull, never listen. The wire is snake_case, as githostd
// speaks it (crates/githostd/src/api.rs):
//
//   GET  /api/runner                         → the runner, as githost has it
//   POST /api/runner/join, /join/answer, /join/collect → how a computer gets its credential (runner-join.ts)
//   GET  /api/runner/codespace               → {codespace}: what a person's codespace is opened on, for its githostd as it comes up
//   DELETE /api/runner                       → 204: the computer removes itself (githostd's `leave`); then its credential is the one 401
//   GET  /api/runner/channel (WebSocket)     → a computer's jobs pushed down it, {"kind":"job","job"}; "ping" → "pong"
//   GET  /api/runner/door/:id (WebSocket)    → a computer's answer to one call into its machine door, dialed back
//   POST /api/runner/jobs/take {wait}        → {job} or {job: null} after waiting ≤ 50 s; leased (a container's)
//                                                 a codespace's has standing_by {on, choice} too, and comes back when that changes
//   POST /api/runner/jobs/:id/ack {ok, …}    → {job}
//   POST /api/runner/sessions/:id/state {state: running|asleep, why?, until?}   why: its last turn failed
//                                                                  until: asleep on a Claude limit till then (ms)
//   POST /api/runner/ci/take {repoId, jobId} → a workflow job its queue handed this computer, whole (ci-take.ts)
//   POST /api/runner/report {sessions, folders, disk_free, budgets, conditions, versions?, claude_signed_in?, cannot_start?, platform?: {os, arch},
//        workflows?: {refused: string | null}, disk_largest?: [{path, bytes}]} → {stop, unknown}
//        a codespace's: {unpushed?, standing_by?: {on, saw}} → standing_by {on, choice} (docs/contributing/runners.md)
//        and held [login, …]: the agents its person's Stop holds there, until they let them go on
//        and wants_room: true, here and from take, while a start or a wake waits for a place and every one is taken
//   POST /api/runner/devcontainer {path, text} → {devcontainer}: a devcontainer.json as it is on the machine, read
//        as githost reads one (lib's devcontainer.ts)
//   POST /api/runner/sessions/:id/token      → {token, expires_at (unix s)}; 409 once it has ended
//   POST /api/runner/credential              → a codespace's: {token, expires_at (unix s), login}, its person's for every
//        repository they can reach; or {token: null, why: no-access | not-allowed, by: login or null}; 503 when it can't be asked
//   POST /api/runner/keep/:id {clones: [{path, repository?|url?, own?, kept: {ref, sha}} | {…, nothing} | {…, failed} | {…, unkept}], failed?}
//        a codespace's answer to its keep, once its person's access ended → 204 (program#474)
//   PUT  /api/runner/sessions/:id/transcript?offset=N[&final=1]  (raw bytes, ≤ 4 MiB)
//   PUT  /api/runner/sessions/:id/transcript/pictures/:sha256  (the picture's bytes, ≤ 4 MiB)
//   PUT  /api/runner/sessions/:id/transcript/subagents/:call?state=finished|cut-off  (JSON lines, ≤ 4 MiB): what the
//        subagent that call started did; Content-Digest as an append's
//   PUT  /api/runner/sessions/:id/changes {clones: [{path, branch, commits, total, unsure, files}]}  (≤ 128 KiB)
//        Content-Digest: its sha256; 422 and none of it kept when it arrived changed (githost/githost#423)
//        → {bytes, final}; 409 {have} when offset isn't where it ends; 409 {final: true} once closed
//   PUT  /api/runner/sessions/:id/apps {apps: [{port, program}]}: what it has listening on its machine (program#474)
//   POST /api/runner/claude                  → may this container's agent call Claude, and with what key
//   POST /api/runner/claude/used {agent, stream, seq, call, at, usage} → what one of its calls used: its spend,
//        counted once by its number; or {agent, over: stream}: every report of that container's is answered
//   POST /api/runner/ended {cut?, failed?, crash?: {saved_at}, ran_start?, ran_from?, ran_to?} → {}: this container is gone, and the rest of its run (ms)
//   POST /api/runner/ran {ran_start, ran_from, ran_to} → {}: a running container's minutes so far
//   POST /api/runner/unsaved {at, unsaved: {since, saved_at, stopping, kept_up} | null} → {}: a codespace's disk can't be saved, or is again
//   POST /api/runner/limited {ends_at} → {}: a running container stops then (ms), for the month's limit
//
// A container githost runs an agent in has no credential. The engine Worker stands between it and here
// (apps/engine/src/agent-egress.ts) and signs a claim for each call it passes on, naming the agent, with
// the owner's id in OWNER_HEADER: auth's POST /runner/container at that owner turns it into the same
// seal. The header grants nothing: another account has no container for that agent. A person's own codespace is
// the same with a claim for its person and its runner's id in CODESPACE_HEADER, at auth's POST
// /codespaces/machine; its start's `secrets` are its person's, and the engine-only calls about an agent (`claude`, `claude-login`) refuse it. `claude`,
// `claude/used`, `ended`, `ran` and `limited` are the engine's alone: the first's answer holds the key sealed to the
// engine, the second is the agent's spend, and the third starts the container again.
//
// Every request first turns the credential into the runner's seal at its owner's Account (auth's
// POST /runner/verify, 1): the credential's tail names the owner, its hash a runner there not
// removed, and the owner a person or org not revoked or retired; anything else is the one 401. A
// credential that doesn't verify charges its address (AnonLimiter's verify key, as caller-ops.ts
// charges one): past the limit, 429. The seal then goes to the runner's RunnerQueue, which checks it
// names this runner and its owner and that the queue isn't revoked, and acts only on this runner's
// jobs and sessions; a session's token and transcript go to the agent's Account with the same seal,
// which checks the session is on this runner.
//
// A computer removes itself (DELETE /api/runner) as its owner's removal does (rest/runners-ops.ts
// `remove`): auth's POST /runner/leave at its owner revokes the row the credential's hash finds, then
// its RunnerQueue is revoked on the seal verify answered, so it takes nothing more. No runner id is
// read from the request. A container is its agent's and isn't removed: 404.
//
// Subrequests, each bounded by construction: verify 1 (and the limiter 1 on a failure); view 1 + the
// directory's names 1, and for a container its agent's Account 1; ack, state, report and ended 1; token and transcript 1 + the agent's Account 1; leave 1 + the queue's revoke 1, or the limiter 1 when auth refuses it. A
// take is 1, and when it finds nothing and the runner waits, the queue's channel 1 and at most
// TAKE_RETRIES takes more, each after the channel says something is ready: 6 at most, however long
// the wait.
//
// Unasked calls: none. A take holds its queue's socket for at most WAIT_MAX_S, and asks for the job again at most
// TAKE_RETRIES times, which its route declares.
//
// Access ends: with the take, within WAIT_MAX_S. A computer's own socket is its queue's (repo's link-ops.ts).
import { failureLine } from "@githost/lib/failure-line";
import { cannotStartOf } from "@githost/lib/cannot-start";
import { diskLargestOf } from "@githost/lib/disk-largest";
import { ciTake } from "./ci-take.ts";
import { isIdleMinutes } from "@githost/lib/machine-state";
import * as RunnerJoin from "./runner-join.ts";
import * as SecretsOps from "./secrets-ops.ts";
import type * as Claude from "@githost/auth/claude";
import type * as Codespace from "@githost/auth/codespace";
import * as CodespaceClient from "@githost/auth/codespace-client";
import * as ClaudeClient from "@githost/auth/claude-client";
import type * as CodespacesClaude from "@githost/repo/codespaces-claude";
import * as CodespacesClaudeClient from "@githost/repo/codespaces-claude-client";
import * as WorksIn from "@githost/repo/works-in";
import type * as Runner from "@githost/auth/runner";
import * as RunnerClient from "@githost/auth/runner-client";
import * as SessionAppsClient from "@githost/auth/session-apps-client";
import * as SessionClient from "@githost/auth/session-client";
import * as Credential from "@githost/auth/credential";
import { namedByIds, reposByIds, type Reads } from "@githost/directory/read";
import * as Inbound from "@githost/lib/inbound";
import { machineSetupOf } from "@githost/lib/machine-setup";
import { machineUnsavedOf } from "@githost/lib/machine-unsaved";
import { agentFoldersOf } from "@githost/lib/agent-folders";
import { machineUnpushedOf } from "@githost/lib/machine-unpushed";
import { ranOnOf } from "@githost/lib/agent-model";
import { sessionAskingOf } from "@githost/lib/session-asking";
import { sessionFailedTurnOf } from "@githost/lib/session-failed-turn";
import { sessionSetupOf } from "@githost/lib/session-setup";
import { isCause, type Cause } from "@githost/lib/causes";
import { BodyChanged } from "@githost/lib/body-changed";
import { CONTENT_DIGEST, sha256OfDigest } from "@githost/lib/content-digest";
import { HttpError } from "@githost/lib/http-error";
import { chargeVerify } from "@githost/lib/shed";
import {
  devcontainerStart,
  isDevcontainerPath,
} from "@githost/lib/devcontainer";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import {
  notForAgent,
  notForClaude,
  notForRepo,
} from "@githost/lib/secret-names";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as RunnerQueue from "@githost/repo/runner-queue";
import { remoteControlLinkOf } from "@githost/lib/remote-control";
import { updateOf, versionsOf } from "@githost/lib/runner-versions";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import { limitOn } from "@githost/lib/limits";

/** The longest a take waits for a job, seconds (main's WAIT_MAX_S). */
const WAIT_MAX_S = 50;
/** Takes after the first, each when the channel says a job is ready; past them, null. */
const TAKE_RETRIES = 4;
/** An append's most bytes (auth's Transcript.MAX_PIECE, which checks it again). */
const MAX_PIECE = 4 * 1024 * 1024;

/** Whose container an engine's claim is for: the account's id. */
const OWNER_HEADER = "x-githost-owner";
/** Which of that person's own codespaces, by its runner's id, when the claim is for one. */
const CODESPACE_HEADER = "x-githost-codespace";
/** A claim, where a runner's credential would be (lib's claims.ts). */
const CLAIM = /^v\d+\./;

/** A runner call: the request and api's bindings. */
interface ProtocolCall {
  readonly env: Bindings;
  /** The request's one Reads of the directory, made where it starts (@githost/directory/read). */
  readonly directory: Reads;
  readonly request: Request;
  readonly url: URL;
}

/** The runner the credential verified as, and its seal for the calls that follow. */
interface Verified {
  readonly seal: string;
  readonly runnerId: string;
  readonly ownerId: number;
  /** The person who added it, whose folders it reports. */
  readonly createdBy: number;
}

/** A refusal in the protocol's shape: `{"error"}` with its status, as main answered. */
function refuse(status: number, message: string): HttpError {
  return new HttpError({ status, type: "runner", message });
}

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function credentialOf(call: ProtocolCall): string {
  const credential = /^(?:Bearer|token) (.+)$/i
    .exec(call.request.headers.get("authorization") ?? "")?.[1]
    ?.trim();
  if (credential === undefined || credential === "")
    throw refuse(401, "a runner credential is required");
  return credential;
}

/** The engine's claim for a container, and the account whose it is; undefined for anything else. */
function containerOf(
  call: ProtocolCall,
  credential: string,
):
  | {
      readonly access: {
        readonly AccountDomain: Bindings["AccountDomain"];
        readonly token: string;
      };
      readonly ref: { readonly accountId: number };
    }
  | undefined {
  const owner = call.request.headers.get(OWNER_HEADER) ?? "";
  return CLAIM.test(credential) && /^[1-9]\d{0,14}$/.test(owner)
    ? {
        access: { AccountDomain: call.env.AccountDomain, token: credential },
        ref: { accountId: Number(owner) },
      }
    : undefined;
}

/** The person's own codespace an engine's claim is about, by its runner's id; null: an agent's container. */
function codespaceOf(call: ProtocolCall): string | null {
  const id = call.request.headers.get(CODESPACE_HEADER);
  return id === "" ? null : id;
}

/** A credential that doesn't verify charges its address, as everywhere: past the limit, 429. */
async function badCredential(call: ProtocolCall): Promise<HttpError> {
  const ip = call.request.headers.get("cf-connecting-ip");
  return (await chargeVerify(
    limitOn(call.env.LimitDomain, "VerifyLimiter"),
    ip,
  ))
    ? refuse(401, "bad runner credential")
    : refuse(429, "too many bad runner credentials from this address");
}

const isRefusedCredential = (error: unknown): boolean =>
  error instanceof HttpError && (error.status === 401 || error.status === 403);

/**
 * What the engine asks for: a message call ({call}), a container's start ({start: true}), or null with no body: a call
 * that spends nothing, such as a token count.
 */
async function askOf(request: Request): Promise<Claude.Ask> {
  const text = await request.text();
  if (text === "") return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw refuse(400, "The body isn't JSON");
  }
  if (Reflect.get(Object(body), "start") === true) return { start: true };
  const call: unknown = Reflect.get(Object(body), "call");
  // A body that names no call asks as an empty one does: the claim is checked at auth before
  // anything else, so a caller whose claim doesn't verify is refused and charged for that.
  if (call === undefined) return null;
  if (typeof call !== "string") throw refuse(400, "Expected {call}");
  const named = (name: string): string | null => {
    const value: unknown = Reflect.get(Object(body), name);
    if (value === undefined || value === null) return null;
    if (typeof value !== "string")
      throw refuse(400, "Expected {" + name + "} as a name");
    return value;
  };
  return { call, model: named("model"), effort: named("effort") };
}

/** api's claim to an account's keys object, for Claude's two paths there (repo's codespaces-claude aspect). */
async function keysAccess(
  call: ProtocolCall,
): Promise<CodespacesClaudeClient.Access> {
  return {
    KeysDomain: call.env.KeysDomain,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: "codespaces-claude",
        acting: { kind: "anonymous" },
        rid: crypto.randomUUID(),
      },
      Date.now(),
    ),
  };
}

/**
 * POST /api/runner/claude: the engine's ask for a container's agent, on its claim and nothing else: auth's spend at
 * the owner (1), then the owner's own codespace secret, CLAUDE_CODE_OAUTH_TOKEN else ANTHROPIC_API_KEY, from the
 * owner's keys object (1), for the agent auth's answer names: asked on every call, so a rotation, or taking the agent
 * off the secret, applies at its next call. None, or one that isn't for this agent, is a refusal saying which.
 *
 * An organization's is for the repositories chosen for it. Where that isn't all of them, where the agent works is worked
 * out (workedAt, at most 11) and the keys object asked again (1): each call too, so a goal that moves, or a choice of
 * repositories that changes, applies at the next. At most 14. A container's start calls no Claude, and may be only to
 * save the work of an agent that was stopped, so it isn't held to that: its start's pick was, and each call is.
 */
async function claude(call: ProtocolCall): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  if (container === undefined) throw refuse(404, "Not Found");
  const asked = await askOf(call.request);
  try {
    const spend = await ClaudeClient.spend(
      container.access,
      container.ref,
      asked,
    );
    if (!spend.may) return answer(spend);
    if (spend.ownerId !== container.ref.accountId)
      throw refuse(404, "Not Found");
    const { noKey, agentId, ownerType: _type, ...may } = spend;
    const keys = await keysAccess(call);
    const runtime = (at: CodespacesClaude.RuntimeAt) =>
      CodespacesClaudeClient.runtime(keys, container.ref, { agentId, at });
    const starts = asked !== null && "start" in asked;
    let secret = await runtime(
      spend.ownerType === "Organization" && !starts ? "unsaid" : "anywhere",
    );
    let at: WorksIn.WorksIn = { repo: null };
    if (secret.byRepo !== undefined) {
      at = await workedAt(call, container);
      secret = await runtime(WorksIn.toldTo(at, container.ref.accountId));
    }
    if (secret.runtime !== null)
      return answer({
        ...may,
        box: secret.runtime.box,
        name: secret.runtime.name,
        place: secret.runtime.place,
      });
    const { notHere, notChosen, elsewhere } = secret;
    return answer({
      may: false,
      why: "no-key",
      message:
        notHere !== undefined
          ? notForRepo(notHere, {
              repo:
                at.repo !== null && at.byGoal
                  ? at.repo.owner + "/" + at.repo.name
                  : null,
              nowhere: at.repo === null,
            })
          : notChosen !== undefined
            ? notForAgent(notChosen)
            : elsewhere !== undefined
              ? notForClaude(elsewhere)
              : noKey,
    });
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/**
 * Where a container's agent works, as its goal and those above it are now: auth's word at the owner (1, which reads the
 * agent), then works-in.ts (at most 10). None for one that was stopped or has no session.
 */
async function workedAt(
  call: ProtocolCall,
  { access, ref }: NonNullable<ReturnType<typeof containerOf>>,
): Promise<WorksIn.WorksIn> {
  let start: Runner.StartSecrets;
  try {
    start = await RunnerClient.startSecrets(access, ref);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      return { repo: null };
    throw error;
  }
  const { env, directory } = call;
  const token = await serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "codespaces-start",
      acting: { kind: "for", id: start.agentId },
      rid: crypto.randomUUID(),
    },
    Date.now(),
  );
  return await WorksIn.worksIn(
    {
      RepoDomain: env.RepoDomain,
      TenantDomain: env.TenantDomain,
      directory,
      token,
    },
    { homeId: ref.accountId, chain: start.chain, goal: start.worksFor },
  );
}

/** A container start's id, as the engine made it. */
function bootIn(body: Record<string, unknown>): string {
  const boot = body["boot"];
  if (typeof boot !== "string" || !/^[0-9a-f-]{36}$/.test(boot))
    throw refuse(400, "boot: the container start's id");
  return boot;
}

/** Whose sign-in the engine put in that machine, as it lets the lease go; undefined where it names nobody. */
function lenderIn(body: Record<string, unknown>): number | undefined {
  const id = body["personId"];
  if (id === undefined) return undefined;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
    throw refuse(400, "personId: whose login it is");
  return id;
}

function generationIn(body: Record<string, unknown>): number {
  const g = body["generation"];
  if (typeof g !== "number" || !Number.isSafeInteger(g) || g < 1)
    throw refuse(400, "generation: the lease's");
  return g;
}

function boxIn(body: Record<string, unknown>): string {
  const box = body["box"];
  if (typeof box !== "string" || box === "" || box.length > 65_536)
    throw refuse(400, "box: sealed by the engine");
  return box;
}

function expiresAtIn(body: Record<string, unknown>): number {
  const at = body["expiresAt"];
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 1)
    throw refuse(400, "expiresAt: when the pair expires, ms");
  return at;
}

/**
 * The Remote Control login for a container's agent, on the engine's claim for that container alone
 * (docs/contributing/secrets.md). Each is auth's standing at the owner (1: the agent may
 * hold its person's login, and who that person is) then one call to that person's keys object (1), where the login
 * is their REMOTE_CONTROL_CREDENTIALS_JSON and its lease is kept. An agent that may not hold it loses any lease it
 * had there instead. One letting go of its lease does so at the person the engine names: whose login is in that
 * machine, though the agent may answer to another by now (a takeover, githost#847). Only that start's own lease goes.
 * Every box is sealed to the engine; nothing here opens one.
 */
async function claudeLogin(
  call: ProtocolCall,
  action: "ask" | "put" | "renew" | "release",
): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  if (container === undefined) throw refuse(404, "Not Found");
  const { access, ref } = container;
  const body = await bodyOf(call.request);
  const boot = bootIn(body);
  try {
    const stands = await ClaudeClient.loginStanding(access, ref);
    const keys = await keysAccess(call);
    const lender = action === "release" ? lenderIn(body) : undefined;
    if (lender !== undefined) {
      const agentId = stands.may ? stands.agentId : stands.agent?.agentId;
      if (agentId !== undefined)
        await CodespacesClaudeClient.release(
          keys,
          { accountId: lender },
          { agentId, boot },
        );
      return new Response(null, { status: 204 });
    }
    if (!stands.may) {
      if (stands.agent !== null)
        await CodespacesClaudeClient.refuse(
          keys,
          { accountId: stands.agent.personId },
          { agentId: stands.agent.agentId },
        );
      return answer({ kind: "refused" });
    }
    const { agentId, personId } = stands;
    const person = { accountId: personId };
    switch (action) {
      case "ask": {
        const given = await CodespacesClaudeClient.ask(keys, person, {
          agentId,
          boot,
        });
        if (given.kind === "none") return answer({ kind: "refused" });
        return answer({ ...given, personId });
      }
      case "put":
      case "renew": {
        const held = await CodespacesClaudeClient.hold(keys, person, {
          agentId,
          boot,
          generation: generationIn(body),
          put:
            action === "put"
              ? { box: boxIn(body), expiresAt: expiresAtIn(body) }
              : null,
          read: body["read"] === true,
          noting: body["noting"] === true,
        });
        if (held.again === true)
          console.log(
            JSON.stringify({
              event: "claude-login-again",
              agentId,
              personId,
            }),
          );
        const { again: _, ...told } = held;
        return answer({ ...told, personId });
      }
      case "release":
        await CodespacesClaudeClient.release(keys, person, { agentId, boot });
        return new Response(null, { status: 204 });
    }
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/**
 * POST /api/runner/secrets: the codespace secrets a container's start gets (secrets-ops.ts), on the engine's
 * claim for that container alone. In a person's own codespace, {session} asks for those of the agent whose
 * session that is there. Answered no-store: boxes only the engine opens.
 */
async function secrets(call: ProtocolCall): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  if (container === undefined) throw refuse(404, "Not Found");
  const codespace = codespaceOf(call);
  const { session } = await bodyOf(call.request);
  const of = {
    env: call.env,
    directory: call.directory,
    ...container,
    codespace,
  };
  if (codespace !== null && session !== undefined)
    return await agentSecrets(call, of, codespace, session);
  try {
    const response = answer(await SecretsOps.startSecrets(of));
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/** An agent's session in a person's own codespace: the codespace's queue says whose it is (verify 1, 1). */
async function agentThere(
  call: ProtocolCall,
  codespace: string,
  session: unknown,
): Promise<SecretsOps.AgentThere> {
  if (typeof session !== "string" || !/^[\w-]{1,200}$/.test(session))
    throw refuse(400, "session: a session's id");
  const agentId = await agentOf(call, await verify(call), session);
  return { codespace, agentId, session };
}

/** An agent's secrets in a person's own codespace. */
async function agentSecrets(
  call: ProtocolCall,
  of: Parameters<typeof SecretsOps.forAgent>[0],
  codespace: string,
  session: unknown,
): Promise<Response> {
  const given = await SecretsOps.forAgent(
    of,
    await agentThere(call, codespace, session),
  );
  if (given === undefined)
    throw refuse(
      409,
      "no secrets are given to that session: it isn't its agent's live one here, or its person may not use this codespace now",
    );
  const response = answer(given);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/**
 * POST /api/runner/secrets/use {secret, session?}: the key door's ask for one use of a held-back codespace secret
 * (secrets-ops.ts useSecret), on the engine's claim for that container alone. `session`: in a person's
 * own codespace, the agent's session whose stand-in it is, as the engine kept it. Answered no-store: a box only the
 * engine opens, and a verdict that's true only now.
 */
async function secretUse(call: ProtocolCall): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  if (container === undefined) throw refuse(404, "Not Found");
  const { secret, session } = await bodyOf(call.request);
  if (typeof secret !== "string")
    throw refuse(400, "secret: the stand-in's id, <scope>:<NAME>");
  const codespace = codespaceOf(call);
  if (codespace === null && session !== undefined)
    throw refuse(400, "session: only in a person's own codespace");
  try {
    const response = answer(
      await SecretsOps.useSecret(
        {
          env: call.env,
          directory: call.directory,
          ...container,
          codespace,
        },
        {
          secret,
          agent:
            codespace === null || session === undefined
              ? undefined
              : await agentThere(call, codespace, session),
        },
      ),
    );
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/**
 * POST /api/runner/session-keys/use {session, repoId, use}: the key door's ask for one use of a saved key by an agent's
 * session in a person's own codespace (secrets-ops.ts useKeyThere), on the engine's claim for that codespace alone.
 * `repoId`: where the agent works, as githost said at the session's launch and the engine kept.
 */
async function sessionKeyUse(call: ProtocolCall): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  const codespace = codespaceOf(call);
  if (container === undefined || codespace === null)
    throw refuse(404, "Not Found");
  const { session, repoId, use } = await bodyOf(call.request);
  if (typeof use !== "object" || use === null)
    throw refuse(400, "use: one request, and its key");
  const key: unknown = Reflect.get(use, "key");
  if (typeof key !== "string") throw refuse(400, "use.key: a key's id");
  if (repoId !== null && !(typeof repoId === "number" && repoId > 0))
    throw refuse(400, "repoId: a repository's id, or null");
  try {
    const response = answer(
      await SecretsOps.useKeyThere(
        { env: call.env, directory: call.directory, ...container, codespace },
        await agentThere(call, codespace, session),
        { repoId, use: { ...use, key } },
      ),
    );
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/**
 * POST /api/runner/secrets/key {key, repoId, instead, session?}: may an agent at work have a key it was just given
 * (secrets-ops.ts keyThere), on the engine's claim for its container alone; `session`, in a person's own codespace.
 */
async function secretsKey(call: ProtocolCall): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  if (container === undefined) throw refuse(404, "Not Found");
  const { key, repoId, instead, session } = await bodyOf(call.request);
  if (typeof key !== "string") throw refuse(400, "key: a key's id");
  if (repoId !== null && !(typeof repoId === "number" && repoId > 0))
    throw refuse(400, "repoId: a repository's id, or null");
  if (instead !== null && typeof instead !== "string")
    throw refuse(400, "instead: a key's id, or null");
  const codespace = codespaceOf(call);
  if ((codespace === null) !== (session === undefined))
    throw refuse(400, "session: in a person's own codespace, and only there");
  try {
    const response = answer(
      await SecretsOps.keyThere(
        { env: call.env, directory: call.directory, ...container, codespace },
        codespace === null
          ? undefined
          : await agentThere(call, codespace, session),
        { key, repoId, instead },
      ),
    );
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/**
 * POST /api/runner/claude/used: the engine's count of what one call of a container's agent to Claude
 * used, read from Claude's answer: that agent's spend, at its own Account (auth's POST /usage/claude),
 * on the engine's claim for that container alone. The engine tells it until it's answered, numbered so
 * it's counted once (its spend-outbox.ts): a 4xx is never told again, and anything else is.
 */
async function claudeUsed(call: ProtocolCall): Promise<Response> {
  const container = containerOf(call, credentialOf(call));
  if (container === undefined) throw refuse(404, "Not Found");
  const { agent, ...used } = await bodyOf(call.request);
  if (typeof agent !== "number" || !Number.isSafeInteger(agent) || agent < 1)
    throw refuse(400, "agent: the container's agent's id");
  try {
    return answer(
      await SessionClient.claudeUsed(
        container.access,
        { accountId: agent },
        used,
      ),
    );
  } catch (error) {
    if (isRefusedCredential(error)) throw await badCredential(call);
    throw error;
  }
}

/** The credential to the runner's seal; 401 for none or a bad one, 429 when its address is over. */
async function verify(call: ProtocolCall): Promise<Verified> {
  const credential = credentialOf(call);
  const container = containerOf(call, credential);
  if (container !== undefined) {
    try {
      const codespace = codespaceOf(call);
      const v =
        codespace === null
          ? await RunnerClient.verifyContainer(container.access, container.ref)
          : await CodespaceClient.verifyMachine(
              container.access,
              container.ref,
              codespace,
            );
      return {
        seal: v.seal,
        runnerId: v.runner,
        ownerId: v.ownerId,
        createdBy: v.createdBy,
      };
    } catch (error) {
      if (isRefusedCredential(error)) throw await badCredential(call);
      throw error;
    }
  }
  const parsed = Credential.parse(credential);
  if (parsed !== undefined && parsed.kind === "n") {
    try {
      const v = await RunnerClient.verifyRunner(
        { AccountDomain: call.env.AccountDomain, token: credential },
        { accountId: parsed.accountId },
      );
      return {
        seal: v.seal,
        runnerId: v.runner,
        ownerId: v.ownerId,
        createdBy: v.createdBy,
      };
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 401) throw error;
    }
  }
  throw await badCredential(call);
}

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw refuse(400, "body must be JSON");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw refuse(400, "body must be a JSON object");
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = x;
  return out;
}

const str = (v: unknown, max = 200): string | undefined =>
  typeof v === "string" && v.length <= max ? v : undefined;

function fieldsOf(v: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof v === "object" && v !== null && !Array.isArray(v))
    for (const [k, x] of Object.entries(v)) out[k] = x;
  return out;
}

/**
 * The repository a kept entry's work went to, `owner/name`, from the URL the runner pushed to
 * (`https://<host>/<owner>/<name>.git`): githostd sends it, and the session's record links the branch
 * there. RunnerQueue checks the name's shape.
 */
function repositoryOf(url: string | undefined): string | undefined {
  if (url === undefined || !URL.canParse(url)) return undefined;
  const path = new URL(url).pathname
    .replace(/^\/+/, "")
    .replace(/\.git\/?$/, "")
    .replace(/\/+$/, "");
  return path.includes("/") ? path : undefined;
}

/** What a runner kept of a session's work, each repository's, or undefined for no list. */
const keptOf = (value: unknown): RunnerQueue.KeptWork[] | undefined =>
  Array.isArray(value)
    ? value.slice(0, 50).flatMap((k: unknown) => {
        const o = fieldsOf(k);
        const repo = str(o["repo"], 300);
        if (repo === undefined) return [];
        const repository = repositoryOf(str(o["url"], 500));
        const ref = str(o["ref"], 300);
        const sha = str(o["sha"], 64);
        const download = Inbound.leftDownloadOf(o["download"]);
        const leftOut = Inbound.leftOutCountOf(o["left_out"]);
        const r = o["result"];
        const result: RunnerQueue.KeptWork["result"] =
          r === "nothing" || r === "skipped" || r === "failed" ? r : undefined;
        const notes = Array.isArray(o["notes"])
          ? o["notes"]
              .slice(0, 3)
              .flatMap((n: unknown) =>
                typeof n === "string" ? [n.slice(0, 300)] : [],
              )
          : [];
        return [
          {
            repo,
            ...(repository !== undefined ? { repository } : {}),
            ...(ref !== undefined && sha !== undefined ? { ref, sha } : {}),
            ...(result !== undefined ? { result } : {}),
            ...(notes.length > 0 ? { notes } : {}),
            ...(download !== undefined ? { download } : {}),
            ...(leftOut !== undefined ? { left_out: leftOut } : {}),
            // Its why is the first of the notes.
            ...(typeof o["again"] === "string" ? { again: true } : {}),
          },
        ];
      })
    : undefined;

/**
 * A renewal's old session, as githostd's `ended` says it: its end's answer where it was there, null
 * where it wasn't on this runner. Anything else says nothing was ended.
 */
function renewedOf(value: unknown): RunnerQueue.RenewedOld | undefined {
  if (value === null) return { kind: "not-here" };
  const o = fieldsOf(value);
  return o["ok"] === true
    ? { kind: "ended", kept: keptOf(o["kept"]) }
    : undefined;
}

/**
 * A runner's `cause`, when the causes table has it: passed on, so what it named reaches the session
 * before its words do. One the table doesn't have is none.
 */
const causeOf = (v: unknown): Cause | undefined => (isCause(v) ? v : undefined);

/** A job's answer, checked as main checked it: only what the protocol names crosses into storage. */
function resultOf(b: Record<string, unknown>): RunnerQueue.JobResult {
  if (typeof b["ok"] !== "boolean")
    throw refuse(422, "ok is required: true or false");
  const swept = Array.isArray(b["swept"])
    ? b["swept"].slice(0, 50).flatMap((k: unknown) => {
        const o = fieldsOf(k);
        const command = str(o["command"], 500);
        const pid = o["pid"];
        return typeof pid === "number" && command !== undefined
          ? [{ pid, command }]
          : [];
      })
    : undefined;
  const rec = fieldsOf(b["reclaimed"]);
  const path = str(rec["path"], 1000);
  const bytes = rec["bytes"];
  const reclaimed =
    typeof bytes === "number" && path !== undefined
      ? { bytes, path }
      : undefined;
  const resumed = b["resumed"];
  return {
    ok: b["ok"],
    native_id: str(b["native_id"]),
    workdir: str(b["workdir"], 1000),
    remote_control_url: linkOf(b["remote_control_url"]),
    error: str(b["error"], 2000),
    resumed: typeof resumed === "boolean" ? resumed : undefined,
    why: str(b["why"], 500),
    cause: causeOf(b["cause"]),
    kept: keptOf(b["kept"]),
    swept,
    reclaimed,
    saved: typeof b["saved"] === "boolean" ? b["saved"] : undefined,
    key:
      b["key"] === "set" || b["key"] === "already"
        ? b["key"]
        : Inbound.keyNotSetOf(b["key"]),
    hosts: b["key"] === "set" ? Inbound.keyHostsOf(b["hosts"]) : undefined,
    work: Inbound.retiredWorkOf(b["work"]),
    // Cut, not dropped: a long reason still says the save failed.
    save_failed:
      typeof b["save_failed"] === "string"
        ? b["save_failed"].slice(0, 500)
        : undefined,
    ended: renewedOf(b["ended"]),
  };
}

/** A session's Remote Control link, or undefined for none or anything that isn't one (dropped, never refused). */
const linkOf = (value: unknown): string | undefined =>
  RunnerQueueClient.isRemoteControlUrl(value) ? value : undefined;

/** A report's `machine`; one that isn't a state it may say is dropped, never refused. */
function machineOf(value: unknown): RunnerQueue.Report["machine"] {
  const o = fieldsOf(value);
  const state = o["state"];
  const idle = o["idle_timeout_minutes"];
  if (state !== "Starting" && state !== "Available" && state !== "ShuttingDown")
    return undefined;
  return {
    state,
    idle_timeout_minutes: isIdleMinutes(idle) ? idle : null,
  };
}

/**
 * What `reportOf` answers: each of a report's fields, though it be undefined, so one the queue reads can't be left out
 * here unseen, as `update` was (githost#1177). `added_by` is auth's word, and is added after.
 */
type WholeReport = {
  readonly [
    K in Exclude<keyof Required<RunnerQueue.Report>, "added_by">
  ]: RunnerQueue.Report[K];
};

/** A report, checked as main checked it: 413 past the caps, 422 for a session or folder misshapen. */
function reportOf(b: Record<string, unknown>): WholeReport {
  const sessions = Array.isArray(b["sessions"]) ? b["sessions"] : [];
  const folders = Array.isArray(b["folders"]) ? b["folders"] : [];
  if (
    sessions.length > RunnerQueueClient.REPORT_MAX_SESSIONS ||
    folders.length > RunnerQueueClient.REPORT_MAX_FOLDERS
  )
    throw refuse(
      413,
      `a report carries at most ${String(RunnerQueueClient.REPORT_MAX_SESSIONS)} sessions and ${String(RunnerQueueClient.REPORT_MAX_FOLDERS)} folders`,
    );
  const diskFree = b["disk_free"];
  const diskTotal = b["disk_total"];
  return {
    sessions: sessions.map((s: unknown) => {
      const o = fieldsOf(s);
      const session = str(o["session"], 64);
      const agent = str(o["agent"], 100);
      const state = o["state"];
      if (
        session === undefined ||
        agent === undefined ||
        (state !== "running" && state !== "asleep" && state !== "ended")
      )
        throw refuse(
          422,
          'each session is {"session", "agent", "state": "running" | "asleep" | "ended", "native_id"?, "why"?}',
        );
      return {
        session,
        agent,
        state,
        native_id: str(o["native_id"]),
        remote_control_url: linkOf(o["remote_control_url"]),
        remote_control_link: remoteControlLinkOf(o["remote_control_link"]),
        ran: ranOnOf(o["ran"]),
        asking: sessionAskingOf(o["asking"]),
        setup: sessionSetupOf(o["setup"]),
        failed_turn: sessionFailedTurnOf(o["failed_turn"]),
        why: str(o["why"], 500),
        cause: causeOf(o["cause"]),
      };
    }),
    folders: folders.map((f: unknown) => {
      const o = fieldsOf(f);
      const agent = str(o["agent"], 100);
      const bytes = o["bytes"];
      if (agent === undefined || typeof bytes !== "number" || bytes < 0)
        throw refuse(422, 'each folder is {"agent", "bytes"}');
      return { agent, bytes };
    }),
    disk_free: typeof diskFree === "number" ? diskFree : undefined,
    disk_total: typeof diskTotal === "number" ? diskTotal : undefined,
    disk_largest: diskLargestOf(b["disk_largest"]),
    budgets: b["budgets"] === true,
    // What stands on the computer (its queue keeps the first few, each cut to a sentence).
    conditions: Array.isArray(b["conditions"])
      ? b["conditions"].filter((c): c is string => typeof c === "string")
      : [],
    // What it runs: a field that isn't a version is dropped, never refused.
    versions: versionsOf(b["versions"]),
    update: updateOf(b["update"]),
    // What it is, and whether it takes workflow jobs (githost#463): what isn't one is not said, never refused.
    platform: RunnerQueueClient.platformOf(b["platform"]),
    workflows: RunnerQueueClient.reportWorkflowsOf(b["workflows"]),
    machine: machineOf(b["machine"]),
    claude_signed_in:
      typeof b["claude_signed_in"] === "boolean"
        ? b["claude_signed_in"]
        : undefined,
    // What stops every agent from starting there: a word that isn't one is no word, never refused.
    cannot_start: cannotStartOf(b["cannot_start"]) ?? undefined,
    setup: machineSetupOf(b["setup"]),
    // What was never pushed there, as it goes to sleep; null while it's up, or where it can't be read.
    unpushed:
      b["unpushed"] === undefined
        ? undefined
        : (machineUnpushedOf(b["unpushed"]) ?? null),
    // What agents' folders hold there: said after a look alone, so nothing said leaves what was.
    agent_folders: agentFoldersOf(b["agent_folders"]),
    standing_by: chosenOf(b["standing_by"]),
    // How many it runs at once, from its own config file; its queue checks the range.
    capacity: typeof b["capacity"] === "number" ? b["capacity"] : undefined,
  };
}

/** What a codespace's person chose in its terminal, and the number of the choice it saw. */
function chosenOf(value: unknown): RunnerQueue.Report["standing_by"] {
  if (value === undefined) return undefined;
  const o = fieldsOf(value);
  const [on, saw] = [o["on"], o["saw"]];
  if (typeof on !== "boolean" || typeof saw !== "number")
    throw refuse(422, 'standing_by is {"on", "saw"}');
  return { on, saw };
}

const queueAccess = (
  call: ProtocolCall,
  who: Verified,
): RunnerQueue.DomainAccess => ({
  RunnerQueueDomain: call.env.RunnerQueueDomain,
  token: who.seal,
});

/** The later of a runner's last report and its last ask for work, ms; null when neither is known. */
function lastHeard(
  seenAt: number | null,
  askedAt: number | null,
): number | null {
  const heard = Math.max(seenAt ?? 0, askedAt ?? 0);
  return heard > 0 ? heard : null;
}

/**
 * GET /api/runner/codespace: what a person's own codespace is opened on, asked once as its githostd comes up. Apart
 * from GET /api/runner, which the engine asks each minute and which reads no repository.
 */
async function codespace(call: ProtocolCall, who: Verified): Promise<Response> {
  const { on, ...opened } = await CodespaceClient.opened(
    { AccountDomain: call.env.AccountDomain, token: who.seal },
    { accountId: who.ownerId },
  );
  const repo =
    on === null
      ? undefined
      : (await reposByIds(call.directory, [on.repoId])).get(on.repoId);
  return answer({
    codespace: {
      name: opened.name,
      page: opened.page,
      login: opened.login,
      git: opened.git,
      repository:
        on === null || repo === undefined
          ? null
          : { name: repo.owner + "/" + repo.name, ref: on.ref },
      // Deleted since: there's no name left to say.
      refused:
        on !== null && repo === undefined
          ? "Its repository isn't there anymore"
          : opened.refused,
      devcontainer: opened.devcontainer,
    },
  });
}

/** GET /api/runner: the runner and its live sessions, each agent by its login. */
async function view(call: ProtocolCall, who: Verified): Promise<Response> {
  const v = await RunnerQueueClient.view(queueAccess(call, who), {
    runnerId: who.runnerId,
  });
  const named = await namedByIds(call.directory, [
    v.runner.ownerId,
    ...v.sessions.map((s) => s.agentId),
  ]);
  const owner = named.accounts.get(v.runner.ownerId);
  const { agentId } = v.runner;
  const ends =
    agentId === null
      ? undefined
      : await SessionClient.getEnds(
          { AccountDomain: call.env.AccountDomain, token: who.seal },
          { accountId: agentId },
        );
  // A person's own codespace ends with the month's machine time alone: it isn't any one agent's.
  const machineEnds =
    v.runner.kind === "codespace" ? { limited_at: v.limitedAt } : undefined;
  return answer({
    id: v.runner.runnerId,
    name: v.runner.name,
    kind: v.runner.kind,
    capacity: v.runner.capacity,
    owner: { login: owner?.login ?? "", type: v.runner.ownerType },
    mcp_url: `${call.env.MCP_ORIGIN.trim().replace(/\/+$/, "")}/mcp`,
    sessions: v.sessions.map((s) => ({
      session: s.id,
      agent: named.agents.get(s.agentId)?.login ?? "",
      state: s.state,
      native_id: s.nativeId,
    })),
    open_jobs: v.openJobs,
    // When it was last heard from (ms), reporting or asking for work: the engine ends a container
    // whose githostd has gone silent. Asking counts too, so a report path failing on githost's side
    // doesn't make a live githostd look dead.
    seen_at: lastHeard(v.runner.seenAt, v.askedAt),
    // When it last asked for work (ms), alone: githostd's main loop asks every 25 s or so and never
    // waits on a save, a clone or a job, which a report can. Its silence with work open is a dead one.
    asked_at: v.askedAt,
    // A computer's: whether its socket is open and heard now, and when and how it last left
    // ("shutdown" or "failed"; docs/contributing/runners.md). A container's online is false: it takes over HTTP.
    online: v.online,
    // The repositories whose `self-hosted` workflow jobs it takes, as `owner/name` when they were
    // offered: githost-runner lists them in its terminal as it starts (githost#463).
    workflow_repos: v.workflowRepos.map((r) => r.fullName),
    left_at: v.runner.leftAt,
    left_how: v.runner.leftHow,
    // A container's one agent, or a codespace's time, for the engine, which ends the container (its container-life.ts).
    ...(ends === undefined
      ? machineEnds === undefined
        ? {}
        : { ends: machineEnds }
      : {
          ends: {
            revoked_at: ends.revokedAt,
            retired_at: ends.retiredAt,
            stopped_at: ends.stoppedAt,
            spent_at: ends.spentAt,
            // Its owner's cloud machines' monthly limit: past, or to come at what runs now.
            limited_at: v.limitedAt,
          },
        }),
  });
}

/**
 * Wait on the queue's channel until it says a job is ready or `ms` pass: true when it said so. The
 * socket is closed either way. A queue that answers no socket (a fake, a runtime without one) waits
 * nothing: the take answers null and the runner asks again.
 */
async function readyWithin(
  call: ProtocolCall,
  who: Verified,
  ms: number,
  socket: { current: WebSocket | null },
): Promise<boolean> {
  if (socket.current === null) {
    const stub = call.env.RunnerQueueDomain.getByName(
      RunnerQueueClient.objectName({ runnerId: who.runnerId }),
    );
    const r = await stub.fetch("https://runner-queue.local/channel", {
      headers: { ...formatAuthorization(who.seal), Upgrade: "websocket" },
    });
    const ws = r.webSocket;
    if (r.status !== 101 || ws === null) return false;
    ws.accept();
    socket.current = ws;
  }
  const ws = socket.current;
  return await new Promise<boolean>((resolve) => {
    const done = (ready: boolean): void => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
      resolve(ready);
    };
    const onMessage = (): void => done(true);
    const onClose = (): void => done(false);
    const timer = setTimeout(() => done(false), ms);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
  });
}

/** POST /api/runner/jobs/take {wait}: the next job, leased, or null after waiting up to `wait` s. */
async function take(call: ProtocolCall, who: Verified): Promise<Response> {
  const b = await bodyOf(call.request);
  const wait = b["wait"] ?? 0;
  if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0)
    throw refuse(
      422,
      `wait must be a number of seconds, 0 to ${String(WAIT_MAX_S)}`,
    );
  // The container's size, as githostd says it (GITHOST_SIZE): passed on as it is, and judged there.
  const said = b["size"];
  const size = typeof said === "string" && said.length <= 32 ? said : undefined;
  const access = queueAccess(call, who);
  const ref = { runnerId: who.runnerId };
  const first = await RunnerQueueClient.take(access, ref, size);
  if (first.job !== null || wait === 0) return answer(first);
  const until = Date.now() + Math.min(wait, WAIT_MAX_S) * 1000;
  const socket: { current: WebSocket | null } = { current: null };
  try {
    for (let i = 0; i < TAKE_RETRIES; i++) {
      const left = until - Date.now();
      if (left <= 0) break;
      if (!(await readyWithin(call, who, left, socket))) break;
      const next = await RunnerQueueClient.take(access, ref, size);
      // Its page was pressed meanwhile: githostd hears it now, not at its next report.
      if (
        next.job !== null ||
        next.standing_by?.choice !== first.standing_by?.choice ||
        (next.wants_room === true && first.wants_room !== true)
      )
        return answer(next);
    }
  } finally {
    socket.current?.close(1000, "taken");
  }
  return answer({ ...first, job: null });
}

/**
 * GET /api/runner/channel: a computer's own socket (docs/contributing/runners.md), passed through to its queue's
 * `GET /socket` as it comes. Its jobs are pushed down it, so it never polls; its open socket is its
 * being online, and its close or silence is how githost sees it gone. A Hibernatable WebSocket at the
 * queue: this invocation ends once the socket is handed over. A container takes over HTTP (409).
 */
async function channel(call: ProtocolCall, who: Verified): Promise<Response> {
  if (call.request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
    throw refuse(426, "the channel is a WebSocket: send Upgrade: websocket");
  const stub = call.env.RunnerQueueDomain.getByName(
    RunnerQueueClient.objectName({ runnerId: who.runnerId }),
  );
  const r = await stub.fetch("https://runner-queue.local/socket", {
    headers: { ...formatAuthorization(who.seal), Upgrade: "websocket" },
  });
  if (r.status === 101 && r.webSocket !== null) return r;
  const body = await r.json<unknown>().catch((): unknown => null);
  const message: unknown = Reflect.get(Object(body), "message");
  throw refuse(
    r.status === 101 ? 502 : r.status,
    typeof message === "string" ? message : "the channel couldn't be opened",
  );
}

/**
 * GET /api/runner/door/:id: a computer dialing back for one call into its machine door (door_bridge.rs), which its
 * queue asked for down its socket. Passed through to that same queue's `GET /door/:id`, which pairs it with the
 * page's call, so only the runner the call was asked of can answer it (404 for any other, and once taken).
 */
async function door(
  call: ProtocolCall,
  who: Verified,
  id: string,
): Promise<Response> {
  if (call.request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
    throw refuse(
      426,
      "a door's answer is a WebSocket: send Upgrade: websocket",
    );
  if (!/^[0-9a-f]{64}$/.test(id)) throw refuse(404, "Not Found");
  const stub = call.env.RunnerQueueDomain.getByName(
    RunnerQueueClient.objectName({ runnerId: who.runnerId }),
  );
  const r = await stub.fetch("https://runner-queue.local/door/" + id, {
    headers: { ...formatAuthorization(who.seal), Upgrade: "websocket" },
  });
  if (r.status === 101 && r.webSocket !== null) return r;
  throw refuse(r.status === 101 ? 502 : r.status, "Not Found");
}

/** POST /api/runner/jobs/:id/ack. */
async function ack(
  call: ProtocolCall,
  who: Verified,
  jobId: string,
): Promise<Response> {
  if (!/^[0-9a-f]{16}$/.test(jobId)) throw refuse(404, "no such job");
  const result = resultOf(await bodyOf(call.request));
  try {
    const out = await RunnerQueueClient.ack(
      queueAccess(call, who),
      { runnerId: who.runnerId },
      jobId,
      result,
    );
    return answer({
      job: { id: out.job.id, kind: out.job.kind, state: out.job.state },
    });
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      throw refuse(404, "no such job");
    throw error;
  }
}

/**
 * DELETE /api/runner: the computer removes itself, on its credential alone. auth's POST /runner/leave
 * at its owner (1) finds the runner by the credential, as verify does, and revokes it, recorded as
 * removed by itself; a refusal there (the runner removed since verify, or its owner) charges the
 * address as any bad credential does. Then the RunnerQueue verify named is revoked (1) on the runner's
 * seal, as the owner's removal revokes it.
 */
async function leave(call: ProtocolCall, who: Verified): Promise<Response> {
  try {
    await RunnerClient.leaveRunner(
      { AccountDomain: call.env.AccountDomain, token: credentialOf(call) },
      { accountId: who.ownerId },
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 401) throw error;
    throw await badCredential(call);
  }
  await RunnerQueueClient.revoke(queueAccess(call, who), {
    runnerId: who.runnerId,
  });
  return new Response(null, { status: 204 });
}

/**
 * POST /api/runner/next-version {version, target}: which githost-runner the computer may update to by itself
 * (githost#1182). auth's POST /runner/next-version at its owner (1) finds the computer by the credential, as verify
 * does, and reads the body, refusing anything else in it. {version, sum}, or 204 for none.
 */
async function nextVersion(
  call: ProtocolCall,
  who: Verified,
): Promise<Response> {
  const asks = await bodyOf(call.request);
  try {
    const offer = await RunnerClient.nextVersion(
      { AccountDomain: call.env.AccountDomain, token: credentialOf(call) },
      { accountId: who.ownerId },
      asks,
    );
    return offer === undefined
      ? new Response(null, { status: 204 })
      : answer(offer);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 401) throw error;
    throw await badCredential(call);
  }
}

/** A runner's `until`, when it's a time: anything else is no wait, never a refused report. */
const untilOf = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;

/** POST /api/runner/sessions/:id/state {state, why?, until?, cause?}. */
async function state(
  call: ProtocolCall,
  who: Verified,
  session: string,
): Promise<Response> {
  const b = await bodyOf(call.request);
  const to = b["state"];
  if (to !== "running" && to !== "asleep")
    throw refuse(422, 'state must be "running" or "asleep"');
  if (to === "asleep") logKeptUp(session, b["kept_up"]);
  try {
    await RunnerQueueClient.state(
      queueAccess(call, who),
      { runnerId: who.runnerId },
      session,
      {
        state: to,
        why: to === "asleep" ? str(b["why"], 500) : undefined,
        cause: to === "asleep" ? causeOf(b["cause"]) : undefined,
        until: to === "asleep" ? untilOf(b["until"]) : undefined,
        cut:
          to === "asleep" &&
          (b["cause"] === "machine-stopped" ||
            b["cause"] === "harness-failed" ||
            b["cause"] === "command-stopped" ||
            b["cause"] === "githost-away" ||
            // A codespace's wakes again once its person has signed in; anywhere else its queue goes by `why`.
            b["cause"] === "credential")
            ? b["cause"]
            : to === "asleep" &&
                b["goal_unasked"] === true &&
                b["cause"] === undefined &&
                b["why"] === undefined
              ? "goal-unasked"
              : undefined,
        after_turn:
          to === "asleep" &&
          b["cause"] === "harness-failed" &&
          b["after_turn"] === true
            ? true
            : undefined,
      },
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      throw refuse(404, "no such session on this runner");
    throw error;
  }
  return answer({ session });
}

/**
 * A session that stayed up for an app its agent left listening says which and for how long as it falls asleep.
 * Logged, to see how often that is and what it comes to (githost/program#474), and kept nowhere.
 */
function logKeptUp(session: string, said: unknown): void {
  const port: unknown = Reflect.get(Object(said), "port");
  const seconds: unknown = Reflect.get(Object(said), "seconds");
  if (typeof port === "number" && typeof seconds === "number")
    console.log("session " + session + ": kept up for an app", {
      port,
      seconds,
    });
}

/**
 * A report's `warnings`: what went wrong on the computer since its last one, as its runner says it.
 * Logged for whoever looks into it, bounded, and kept nowhere: what a person has to hear comes typed,
 * with the session it's about.
 */
function logWarnings(runnerId: string, warnings: unknown): void {
  if (!Array.isArray(warnings)) return;
  const said = warnings
    .filter((w): w is string => typeof w === "string")
    .slice(0, 20)
    .map((w) => w.slice(0, 300));
  if (said.length > 0)
    console.warn("runner " + runnerId + ": its report warns", said);
}

/** POST /api/runner/report. */
async function report(call: ProtocolCall, who: Verified): Promise<Response> {
  const said = await bodyOf(call.request);
  const body = reportOf(said);
  logWarnings(who.runnerId, said["warnings"]);
  const out = await RunnerQueueClient.report(
    queueAccess(call, who),
    { runnerId: who.runnerId },
    // Who may read what its folders hold is auth's word, never the computer's own.
    { ...body, added_by: who.createdBy },
  );
  return answer({
    stop: out.stop,
    unknown: out.unknown,
    // Workflow jobs of repositories the computer was taken back from (githost#463).
    ...(out.stop_workflows === undefined
      ? {}
      : { stop_workflows: out.stop_workflows }),
    ...(out.standing_by === undefined ? {} : { standing_by: out.standing_by }),
    ...(out.held === undefined ? {} : { held: out.held }),
    ...(out.wants_room === undefined ? {} : { wants_room: out.wants_room }),
  });
}

/**
 * POST /api/runner/devcontainer: the file as it is in a codespace's folder, for a setup run again after somebody
 * changed it there. Only read: nothing is kept, and what it says to run is the machine's to run.
 */
async function devcontainer(call: ProtocolCall): Promise<Response> {
  const { path, text } = await bodyOf(call.request);
  if (typeof path !== "string" || !isDevcontainerPath(path))
    throw refuse(400, "path: where Codespaces looks for a devcontainer.json");
  if (typeof text !== "string") throw refuse(400, "text: the file's text");
  // No commit: it may never have been committed.
  const read = await devcontainerStart(path, "", text);
  return answer({ devcontainer: read.devcontainer });
}

/** POST /api/runner/ended: the engine's word that a container is gone, on its claim and nothing else. */
async function ended(call: ProtocolCall, who: Verified): Promise<Response> {
  const b = await bodyOf(call.request);
  const ran = ranOf(b);
  await RunnerQueueClient.ended(
    queueAccess(call, who),
    { runnerId: who.runnerId },
    {
      cut: str(b["cut"], 500),
      failed: b["failed"] === true,
      ...(ran === undefined ? {} : { ran }),
      ...(b["crash"] === undefined
        ? {}
        : { crash: { savedAt: savedAtOf(b["crash"]) } }),
    },
  );
  return answer({});
}

/** When a crashed codespace's disk was last saved, ms; null: never. */
function savedAtOf(crash: unknown): number | null {
  const at: unknown = Reflect.get(Object(crash), "saved_at");
  return typeof at === "number" ? at : null;
}

/** When a container ran, for its minutes: passed on as said, and checked where they're charged. */
function ranOf(
  b: Record<string, unknown>,
): { start: number; from: number; to: number } | undefined {
  const from = b["ran_from"];
  const to = b["ran_to"];
  const start = b["ran_start"] ?? from;
  return typeof start === "number" &&
    typeof from === "number" &&
    typeof to === "number"
    ? { start, from, to }
    : undefined;
}

/** POST /api/runner/ran: a running container's minutes so far, on the engine's claim alone. */
async function ran(call: ProtocolCall, who: Verified): Promise<Response> {
  const r = ranOf(await bodyOf(call.request));
  if (r === undefined)
    throw refuse(400, "ran_start, ran_from and ran_to: times in ms");
  await RunnerQueueClient.ran(
    queueAccess(call, who),
    { runnerId: who.runnerId },
    r,
  );
  return answer({});
}

/** POST /api/runner/unsaved: whether a codespace's disk can be saved, on the engine's claim alone (githost/githost#882). */
async function unsaved(call: ProtocolCall, who: Verified): Promise<Response> {
  const { at, unsaved: said } = await bodyOf(call.request);
  const field = (name: string): unknown => Reflect.get(Object(said), name);
  const read =
    said === null
      ? null
      : machineUnsavedOf({
          since: field("since"),
          savedAt: field("saved_at"),
          stopping: field("stopping"),
          keptUp: field("kept_up"),
        });
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0)
    throw refuse(400, "at: a time in ms");
  if (read === undefined)
    throw refuse(
      400,
      "unsaved: {since, saved_at, stopping, kept_up}, or null once it's saved",
    );
  await RunnerQueueClient.unsaved(
    queueAccess(call, who),
    { runnerId: who.runnerId },
    { at, unsaved: read },
  );
  return answer({});
}

/**
 * POST /api/runner/limited: the month's machine time ran out, and this container stops at `ends_at`
 * (ms): its agent is told, on the engine's claim alone.
 */
async function limited(call: ProtocolCall, who: Verified): Promise<Response> {
  const endsAt = (await bodyOf(call.request))["ends_at"];
  if (typeof endsAt !== "number" || !Number.isSafeInteger(endsAt))
    throw refuse(400, "ends_at: a time in ms");
  const { runner } = await RunnerQueueClient.view(queueAccess(call, who), {
    runnerId: who.runnerId,
  });
  // A person's own codespace is no one agent's: its page says when the time runs out.
  if (runner.kind === "codespace") return answer({});
  if (runner.agentId === null) throw refuse(404, "Not Found");
  await SessionClient.machineLimited(
    { AccountDomain: call.env.AccountDomain, token: who.seal },
    { accountId: runner.agentId },
    { endsAt },
  );
  return answer({});
}

/** The agent whose session it is on this runner; 404 when it isn't one of this runner's. */
async function agentOf(
  call: ProtocolCall,
  who: Verified,
  session: string,
): Promise<number> {
  try {
    const a = await RunnerQueueClient.agent(
      queueAccess(call, who),
      { runnerId: who.runnerId },
      session,
    );
    return a.agentId;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      throw refuse(404, "no such session on this runner");
    throw error;
  }
}

/**
 * POST /api/runner/sessions/:id/token: an hour-long token for a session on this runner; or, for a retired agent's
 * that has ended with work still to save in a codespace, what creates `ref` alone, half an hour.
 */
async function token(
  call: ProtocolCall,
  who: Verified,
  session: string,
): Promise<Response> {
  const agentId = await agentOf(call, who, session);
  const t = await SessionClient.getSessionToken(
    { AccountDomain: call.env.AccountDomain, token: who.seal },
    { accountId: agentId },
    { session },
  );
  if ("refused" in t)
    throw t.refused === "ended"
      ? refuse(409, "the session has ended")
      : refuse(404, "no such session on this runner");
  // Unix seconds, as githostd reads it.
  return answer({
    token: t.token,
    expires_at: Math.floor(t.expiresAt / 1000),
    ...(t.ref === undefined ? {} : { ref: t.ref }),
  });
}

/**
 * POST /api/runner/credential: what `git` and `gh` use in a codespace's terminal, or why there's none, with
 * who decided by name. 404 for a runner that isn't a codespace. When its repository or that repository's
 * owner can't be asked, a 503 that says so: githostd says to try again, and never that access has ended.
 */
async function credential(
  call: ProtocolCall,
  who: Verified,
): Promise<Response> {
  let given: Codespace.Credential;
  try {
    given = await CodespaceClient.credential(
      { AccountDomain: call.env.AccountDomain, token: who.seal },
      { accountId: who.ownerId },
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      throw refuse(404, "Not Found");
    console.error(failureLine("runner credential: can't be asked", error));
    return answer(
      { error: "githost couldn't check this codespace's access just now" },
      503,
    );
  }
  if (given.token !== null)
    return answer({
      token: given.token,
      expires_at: Math.floor(given.expiresAt / 1000),
      login: given.login,
    });
  if (given.why !== "not-allowed")
    return answer({ token: null, why: given.why });
  const by =
    given.by === null
      ? null
      : ((await namedByIds(call.directory, [given.by])).accounts.get(given.by)
          ?.login ?? null);
  return answer({ token: null, why: given.why, by });
}

/**
 * POST /api/runner/keep/:id: a codespace's githostd's answer to its keep (program#474, 1307), passed to its
 * person's Account as it came, which reads it. 404 for a runner that isn't that codespace, or another keep.
 */
async function kept(
  call: ProtocolCall,
  who: Verified,
  id: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  const clones = body["clones"];
  const downloads = body["downloads"];
  const failed = body["failed"];
  if (
    (!Array.isArray(clones) && !Array.isArray(downloads)) ||
    (failed !== undefined && typeof failed !== "string")
  )
    throw refuse(
      422,
      "the answer is {clones, failed?} or {downloads, failed?}",
    );
  await CodespaceClient.kept(
    { AccountDomain: call.env.AccountDomain, token: who.seal },
    { accountId: who.ownerId },
    id,
    // auth reads each clone or download, and refuses what isn't one (422), which is answered as it came.
    {
      ...(Array.isArray(downloads)
        ? { downloads }
        : {
            clones: Array.isArray(clones) ? clones.filter(isCloneShaped) : [],
          }),
      ...(failed === undefined ? {} : { failed }),
    },
  );
  return new Response(null, { status: 204 });
}

/** Whether `v` has a clone's shape, for auth to read: an object with a path. */
function isCloneShaped(v: unknown): v is Codespace.KeepClone {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof Reflect.get(v, "path") === "string"
  );
}

/** The request's bytes, at most MAX_PIECE: 413 past it, by Content-Length or as they arrive. */
async function bytesOf(request: Request): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  const tooBig = (): HttpError =>
    refuse(413, `an append is at most ${String(MAX_PIECE)} bytes`);
  if (declared !== null && Number(declared) > MAX_PIECE) throw tooBig();
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    const value: unknown = read.value;
    if (!(value instanceof Uint8Array))
      throw refuse(422, "an append's body is bytes");
    length += value.byteLength;
    if (length > MAX_PIECE) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * Refuse an append that isn't the one its sender hashed, before any of it is kept: what crosses from a
 * container can arrive at its full length with blocks out of place (githost/githost#423). One that
 * states no hash can't be checked, so it's refused too: every githostd states one.
 */
async function requireUnchanged(
  request: Request,
  bytes: Uint8Array,
): Promise<void> {
  const stated = request.headers.get(CONTENT_DIGEST);
  const sent = stated === null ? undefined : sha256OfDigest(stated);
  if (sent === undefined)
    throw refuse(
      400,
      "an append states its sha256 in Content-Digest (sha-256=:<base64>:)",
    );
  const arrived = [
    ...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  ]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  if (arrived === sent) return;
  const { message } = new BodyChanged(bytes.byteLength, { arrived, sent });
  console.warn(`runner protocol: a transcript's append: ${message}`);
  throw refuse(422, message);
}

/** PUT /api/runner/sessions/:id/transcript?offset=N[&final=1]: an append, at the transcript's end. */
async function transcript(
  call: ProtocolCall,
  who: Verified,
  session: string,
): Promise<Response> {
  const offsetText = call.url.searchParams.get("offset") ?? "";
  if (!/^\d{1,15}$/.test(offsetText))
    throw refuse(422, "offset is required: the byte the append starts at");
  const final = call.url.searchParams.get("final") === "1";
  const bytes = await bytesOf(call.request);
  await requireUnchanged(call.request, bytes);
  const agentId = await agentOf(call, who, session);
  const r = await SessionClient.appendTranscript(
    { AccountDomain: call.env.AccountDomain, token: who.seal },
    { accountId: agentId },
    session,
    bytes,
    { start: Number(offsetText), final },
  );
  if ("bytes" in r) return answer({ bytes: r.bytes, final: r.final });
  if ("have" in r)
    return answer(
      { error: "the transcript doesn't end there", have: r.have },
      409,
    );
  if (r.refused === "closed" || r.refused === "deleted")
    return answer({ error: "the transcript is closed", final: true }, 409);
  if (r.refused === "too-big")
    throw refuse(413, "the transcript is as long as it may be");
  throw refuse(404, "no such session on this runner");
}

/** PUT /api/runner/sessions/:id/transcript/pictures/:sha256: a picture its agent looked at, its bytes the body. */
async function picture(
  call: ProtocolCall,
  who: Verified,
  session: string,
  sha256: string,
): Promise<Response> {
  const bytes = await bytesOf(call.request);
  const agentId = await agentOf(call, who, session);
  const r = await SessionClient.putPicture(
    { AccountDomain: call.env.AccountDomain, token: who.seal },
    { accountId: agentId },
    session,
    sha256,
    bytes,
  );
  if ("kept" in r) return answer({ ok: true });
  // For good, all of them: the conversation goes without it.
  if (r.refused === "not-a-picture")
    throw refuse(415, "a picture is a PNG, JPEG, GIF or WebP");
  if (r.refused === "no-session")
    throw refuse(404, "no such session on this runner");
  throw refuse(409, "this session's pictures aren't kept");
}

/**
 * PUT /api/runner/sessions/:id/transcript/subagents/:call?state=: what the subagent that call started did, its
 * conversation's JSON lines, in place of what was there (githost/githost#612).
 */
async function subagent(
  call: ProtocolCall,
  who: Verified,
  session: string,
  callId: string,
): Promise<Response> {
  const state = call.url.searchParams.get("state");
  if (state !== "finished" && state !== "cut-off")
    throw refuse(400, "state is finished or cut-off");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(callId)) throw refuse(404, "Not Found");
  const bytes = await bytesOf(call.request);
  await requireUnchanged(call.request, bytes);
  const agentId = await agentOf(call, who, session);
  const r = await SessionClient.putSubagent(
    { AccountDomain: call.env.AccountDomain, token: who.seal },
    { accountId: agentId },
    session,
    callId,
    state,
    bytes,
  );
  if ("kept" in r) return answer({ ok: true });
  // For good, all of them.
  if (r.refused === "no-session")
    throw refuse(404, "no such session on this runner");
  if (r.refused === "full")
    throw refuse(409, "this session has as many subagents' as githost keeps");
  throw refuse(409, "this session's conversation isn't kept");
}

/** PUT /api/runner/sessions/:id/changes {clones}: what its agent has changed and not pushed, replaced whole. */
async function changes(
  call: ProtocolCall,
  who: Verified,
  session: string,
): Promise<Response> {
  const bytes = await bytesOf(call.request);
  const agentId = await agentOf(call, who, session);
  const r = await SessionClient.putChanges(
    { AccountDomain: call.env.AccountDomain, token: who.seal },
    { accountId: agentId },
    session,
    bytes,
  );
  if ("at" in r) return answer({ ok: true });
  // For good: this session's conversation isn't kept, or no longer.
  if (r.refused === "no-session")
    throw refuse(404, "no such session on this runner");
  throw refuse(409, "this session's conversation isn't kept");
}

/** PUT /api/runner/sessions/:id/apps {apps}: what it has listening on its machine, replaced whole. */
async function apps(
  call: ProtocolCall,
  who: Verified,
  session: string,
): Promise<Response> {
  const bytes = await bytesOf(call.request);
  const agentId = await agentOf(call, who, session);
  const r = await SessionAppsClient.put(
    { AccountDomain: call.env.AccountDomain, token: who.seal },
    { accountId: agentId },
    session,
    bytes,
  );
  if ("refused" in r) throw refuse(404, "no such session on this runner");
  return answer({ ok: true });
}

async function dispatch(
  call: ProtocolCall,
  parts: readonly string[],
): Promise<Response> {
  const m = call.request.method;
  if (parts[0] === "join") {
    const joined = await RunnerJoin.dispatch(call, parts.slice(1));
    if (joined === undefined) throw refuse(404, "Not Found");
    return joined;
  }
  if (parts.length === 1 && parts[0] === "claude" && m === "POST")
    return await claude(call);
  if (
    parts.length === 2 &&
    parts[0] === "claude" &&
    parts[1] === "used" &&
    m === "POST"
  )
    return await claudeUsed(call);
  if (parts.length === 1 && parts[0] === "secrets" && m === "POST")
    return await secrets(call);
  if (
    parts.length === 2 &&
    parts[0] === "secrets" &&
    parts[1] === "use" &&
    m === "POST"
  )
    return await secretUse(call);
  if (
    parts.length === 2 &&
    parts[0] === "secrets" &&
    parts[1] === "key" &&
    m === "POST"
  )
    return await secretsKey(call);
  if (
    parts.length === 2 &&
    parts[0] === "session-keys" &&
    parts[1] === "use" &&
    m === "POST"
  )
    return await sessionKeyUse(call);
  if (parts.length === 1 && parts[0] === "claude-login") {
    if (m === "POST") return await claudeLogin(call, "ask");
    if (m === "PUT") return await claudeLogin(call, "put");
  }
  if (
    parts.length === 2 &&
    parts[0] === "claude-login" &&
    parts[1] === "lease"
  ) {
    if (m === "POST") return await claudeLogin(call, "renew");
    if (m === "DELETE") return await claudeLogin(call, "release");
  }
  const isEnded = parts.length === 1 && parts[0] === "ended" && m === "POST";
  const isRan = parts.length === 1 && parts[0] === "ran" && m === "POST";
  const isUnsaved =
    parts.length === 1 && parts[0] === "unsaved" && m === "POST";
  const isLimited =
    parts.length === 1 && parts[0] === "limited" && m === "POST";
  if (
    (isEnded || isRan || isLimited || isUnsaved) &&
    containerOf(call, credentialOf(call)) === undefined
  )
    throw refuse(404, "Not Found");
  const isLeave = parts.length === 0 && m === "DELETE";
  const isNextVersion =
    parts.length === 1 && parts[0] === "next-version" && m === "POST";
  if (
    (isLeave || isNextVersion) &&
    containerOf(call, credentialOf(call)) !== undefined
  )
    throw refuse(404, "Not Found");
  const who = await verify(call);
  if (isEnded) return await ended(call, who);
  if (isRan) return await ran(call, who);
  if (isLimited) return await limited(call, who);
  if (isUnsaved) return await unsaved(call, who);
  if (isLeave) return await leave(call, who);
  if (isNextVersion) return await nextVersion(call, who);
  const [p0, p1, p2] = parts;
  if (parts.length === 0) {
    if (m === "GET") return await view(call, who);
    throw refuse(404, "Not Found");
  }
  if (parts.length === 1 && p0 === "codespace" && m === "GET")
    return await codespace(call, who);
  if (parts.length === 1 && p0 === "channel" && m === "GET")
    return await channel(call, who);
  if (parts.length === 2 && p0 === "door" && p1 !== undefined && m === "GET")
    return await door(call, who, p1);
  const [, , , p3, p4] = parts;
  if (
    parts.length === 5 &&
    p0 === "sessions" &&
    p1 !== undefined &&
    p2 === "transcript" &&
    p3 === "pictures" &&
    p4 !== undefined &&
    m === "PUT"
  )
    return await picture(call, who, p1, p4);
  if (
    parts.length === 5 &&
    p0 === "sessions" &&
    p1 !== undefined &&
    p2 === "transcript" &&
    p3 === "subagents" &&
    p4 !== undefined &&
    m === "PUT"
  )
    return await subagent(call, who, p1, p4);
  if (parts.length === 3 && p0 === "sessions" && p1 !== undefined) {
    if (p2 === "transcript" && m === "PUT")
      return await transcript(call, who, p1);
    if (p2 === "changes" && m === "PUT") return await changes(call, who, p1);
    if (p2 === "apps" && m === "PUT") return await apps(call, who, p1);
    if (p2 === "state" && m === "POST") return await state(call, who, p1);
    if (p2 === "token" && m === "POST") return await token(call, who, p1);
  }
  if (m !== "POST") throw refuse(404, "Not Found");
  if (parts.length === 2 && p0 === "jobs" && p1 === "take")
    return await take(call, who);
  if (parts.length === 3 && p0 === "jobs" && p1 !== undefined && p2 === "ack")
    return await ack(call, who, p1);
  if (parts.length === 1 && p0 === "report") return await report(call, who);
  if (parts.length === 1 && p0 === "credential")
    return await credential(call, who);
  if (parts.length === 2 && p0 === "keep" && p1 !== undefined)
    return await kept(call, who, p1);
  if (parts.length === 1 && p0 === "devcontainer")
    return await devcontainer(call);
  if (parts.length === 2 && p0 === "ci" && p1 === "take")
    return await ciTake(call, who);
  throw refuse(404, "Not Found");
}

/** `/api/runner/…`, its path's segments after `runner`. Errors are `{"error"}` with their status. */
async function runnerProtocol(
  call: ProtocolCall,
  parts: readonly string[],
): Promise<Response> {
  try {
    return await dispatch(call, parts);
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return answer({ error: error.message }, error.status);
    throw error;
  }
}

export type { ProtocolCall };
export { MAX_PIECE, TAKE_RETRIES, WAIT_MAX_S, runnerProtocol };
