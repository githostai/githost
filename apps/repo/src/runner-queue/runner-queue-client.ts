// The RunnerQueue Domain's typed client (backend-client): one function per route in
// runner-queue-routes.ts, each one DO subrequest, but `GET /channel`, which api forwards as a
// WebSocket upgrade. Callers: api's runner registration routes as the owner (create, view, revoke,
// setCapacity); web's Runners pages as the owner (setCapacity, stopSessions); auth's actor queue after a runner's row is revoked (revoke); repo's ci dispatch, Account's sessions and the wake consumer (enqueue); api's
// runner routes, forwarding the runner's seal (take, ack, state, agent, report).

import { pathSegment as seg } from "../client-url.ts";
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
} from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import type * as RunnerQueue from "./runner-queue.ts";
import { objectName } from "./runner-queue.ts";

type Method = "GET" | "POST" | "PUT";

/** One call to the RunnerQueue at `ref`; a non-2xx answer is thrown as the HttpError it carries. */
async function callRunnerQueue(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  method: Method,
  path: string,
  body?: unknown,
): Promise<DomainResponse> {
  const stub = access.RunnerQueueDomain.getByName(objectName(ref));
  const response = await fetchDomain(
    stub,
    "https://runner-queue.local" + path,
    {
      method,
      headers: {
        ...formatAuthorization(access.token),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  if (!response.ok) throw await fromHttpErrorResponse(response);
  return response;
}

/** `POST /` (the owner). 409 `constructed` once it exists. */
async function createRunnerQueue(
  access: RunnerQueue.DomainAccess,
  def: RunnerQueue.Def,
): Promise<RunnerQueue.Val> {
  return (
    await callRunnerQueue(access, def, "POST", "/", def)
  ).json<RunnerQueue.Val>();
}

/** `GET /` (the owner or the runner). */
async function viewRunnerQueue(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<RunnerQueue.ViewAnswer> {
  return (
    await callRunnerQueue(access, ref, "GET", "/")
  ).json<RunnerQueue.ViewAnswer>();
}

/**
 * `GET /placement` (auth's start): whether a computer can take a start now, connected and with room.
 * Its owner's Account hears of its connection a few seconds late, and of a silent one minutes late.
 */
async function placementOf(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<RunnerQueue.Placement> {
  return (
    await callRunnerQueue(access, ref, "GET", "/placement")
  ).json<RunnerQueue.Placement>();
}

/** `POST /revoke` (the owner, or auth's `runner-removed` seal acting for the owner). Idempotent. */
async function revokeRunnerQueue(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<void> {
  await callRunnerQueue(access, ref, "POST", "/revoke");
}

/**
 * `PUT /codespace` (auth `codespace`, acting for its person): their codespace as they have it now, and
 * with `start`, up. Answers whether it stands by, as it then is. 403 `over-limit`; 409 `revoked` once deleted.
 */
async function putRunnerCodespace(
  access: RunnerQueue.DomainAccess,
  body: RunnerQueue.CodespaceBody,
): Promise<RunnerQueue.StandingBy> {
  return (
    await callRunnerQueue(access, body, "PUT", "/codespace", body)
  ).json<RunnerQueue.StandingBy>();
}

/** `PUT /codespace/keep` (auth, for the codespace's person): what it's to keep, its githostd's next job. */
async function keepRunnerCodespace(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  body: RunnerQueue.KeepBody,
): Promise<void> {
  await callRunnerQueue(access, ref, "PUT", "/codespace/keep", body);
}

/** `POST /limit/lifted` (repo `places`): the month's limit on cloud machines holds it back no more. */
async function tellLimitLifted(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<void> {
  await callRunnerQueue(access, ref, "POST", "/limit/lifted", {});
}

/** `PUT /capacity` (the owner). */
async function setRunnerQueueCapacity(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  body: RunnerQueue.CapacityBody,
): Promise<RunnerQueue.Val> {
  return (
    await callRunnerQueue(access, ref, "PUT", "/capacity", body)
  ).json<RunnerQueue.Val>();
}

/** `POST /sessions/stop` (the owner): every session it runs stopped, as removing its computer asks first. */
async function stopRunnerSessions(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<RunnerQueue.StopSessionsAnswer> {
  return (
    await callRunnerQueue(access, ref, "POST", "/sessions/stop")
  ).json<RunnerQueue.StopSessionsAnswer>();
}

/** `POST /jobs` (the owner, repo `dispatch`, auth `session` or `wake`). 409 with an EnqueueRefusal. */
async function enqueueRunnerJob(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  body: RunnerQueue.EnqueueBody,
): Promise<RunnerQueue.EnqueueAnswer> {
  return (
    await callRunnerQueue(access, ref, "POST", "/jobs", body)
  ).json<RunnerQueue.EnqueueAnswer>();
}

/** `POST /jobs/take` (the runner), saying the size of the container it runs in, when it knows. */
async function takeRunnerJob(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  size?: string,
  /** "keep": a codespace's githostd that takes only its keep now (no other job is handed). */
  only?: "keep",
): Promise<RunnerQueue.TakeAnswer> {
  return (
    await callRunnerQueue(
      access,
      ref,
      "POST",
      "/jobs/take",
      size === undefined && only === undefined
        ? undefined
        : {
            ...(size === undefined ? {} : { size }),
            ...(only === undefined ? {} : { only }),
          },
    )
  ).json<RunnerQueue.TakeAnswer>();
}

/** `POST /jobs/:jobId/ack` (the runner). 404 unless the job is this runner's. */
async function ackRunnerJob(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  jobId: string,
  result: RunnerQueue.JobResult,
): Promise<RunnerQueue.AckAnswer> {
  return (
    await callRunnerQueue(
      access,
      ref,
      "POST",
      "/jobs/" + seg(jobId) + "/ack",
      result,
    )
  ).json<RunnerQueue.AckAnswer>();
}

/** `PUT /sessions/:sessionId/state` (the runner). */
async function setRunnerSessionState(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  sessionId: string,
  body: RunnerQueue.StateBody,
): Promise<void> {
  await callRunnerQueue(
    access,
    ref,
    "PUT",
    "/sessions/" + seg(sessionId) + "/state",
    body,
  );
}

/** `GET /sessions/:sessionId/agent` (the runner). */
async function runnerSessionAgent(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  sessionId: string,
): Promise<RunnerQueue.SessionAgentAnswer> {
  return (
    await callRunnerQueue(
      access,
      ref,
      "GET",
      "/sessions/" + seg(sessionId) + "/agent",
    )
  ).json<RunnerQueue.SessionAgentAnswer>();
}

/** `POST /report` (the runner). 413 past the report caps. */
async function reportRunner(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  report: RunnerQueue.Report,
): Promise<RunnerQueue.ReportAnswer> {
  return (
    await callRunnerQueue(access, ref, "POST", "/report", report)
  ).json<RunnerQueue.ReportAnswer>();
}

/** `POST /ended` (the runner's seal, for the engine alone: api's /api/runner/ended). */
async function runnerEnded(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  body: RunnerQueue.EndedBody,
): Promise<void> {
  await callRunnerQueue(access, ref, "POST", "/ended", body);
}

/** `POST /ran` (the runner's seal, for the engine alone: api's /api/runner/ran). */
async function runnerRan(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  ran: RunnerQueue.Ran,
): Promise<void> {
  await callRunnerQueue(access, ref, "POST", "/ran", { ran });
}

/**
 * `GET /machine/:op` or `PUT /machine/file` (auth, for the runner's agent): a person's call into a container
 * runner's agent's machine (program#394), carried as it came. The answer is returned as it is, a refusal
 * included, so a shell's WebSocket (101) and a file's body pass through untouched. One call.
 */
async function machineCall(
  access: {
    readonly RunnerQueueDomain: {
      getByName(name: string): {
        fetch(input: string, init?: RequestInit): Promise<Response>;
      };
    };
    readonly token: string;
  },
  ref: RunnerQueue.Ref,
  op: string,
  request: Request,
  /**
   * The person auth let in, for a call into the door: the container refuses anyone else when it holds a
   * person's own secrets. Null for what the container answers itself (`state`, `down`).
   */
  by: number | null,
): Promise<Response> {
  const stub = access.RunnerQueueDomain.getByName(objectName(ref));
  const url = new URL(request.url);
  const headers = new Headers(formatAuthorization(access.token));
  if (by !== null) headers.set("x-githost-by", String(by));
  for (const name of [
    "upgrade",
    "content-type",
    "content-length",
    "content-digest",
    "if-none-match",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const put = request.method === "PUT";
  return await stub.fetch(
    "https://runner-queue.local/machine/" + seg(op) + url.search,
    {
      method: put ? "PUT" : request.method === "POST" ? "POST" : "GET",
      headers,
      ...(put ? { body: request.body } : {}),
    },
  );
}

export {
  machineCall as machine,
  putRunnerCodespace as putCodespace,
  keepRunnerCodespace as keepCodespace,
  runnerRan as ran,
  tellLimitLifted as limitLifted,
  ackRunnerJob as ack,
  createRunnerQueue as create,
  placementOf as placement,
  enqueueRunnerJob as enqueue,
  runnerEnded as ended,
  reportRunner as report,
  revokeRunnerQueue as revoke,
  runnerSessionAgent as agent,
  setRunnerQueueCapacity as setCapacity,
  setRunnerSessionState as state,
  stopRunnerSessions as stopSessions,
  takeRunnerJob as take,
  viewRunnerQueue as view,
};
