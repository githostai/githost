// The RunnerQueue Domain's typed client (backend-client): one function per route in
// runner-queue-routes.ts, each one DO subrequest, but `GET /channel`, which api forwards as a
// WebSocket upgrade. Callers: api's runner registration routes as the owner (create, view, revoke);
// web's Runners pages as the owner (stopSessions, offerWorkflows, withdrawWorkflows); auth's actor queue after a runner's row is revoked (revoke); repo's ci dispatch and CI pump (enqueueWorkflow), Account's sessions and the wake consumer (enqueue); api's
// runner routes, forwarding the runner's seal (take, ack, state, agent, report).

import type { DeletedWhy } from "@githost/lib/codespace-deleted";
import type { Older } from "@githost/lib/older";
import { pathSegment as seg } from "../client-url.ts";
import {
  fetchDomain,
  formatAuthorization,
  type DomainResponse,
} from "@githost/lib/domain-fetch";
import { HttpError, fromHttpErrorResponse } from "@githost/lib/http-error";
import type * as RunnerQueue from "./runner-queue.ts";
import { objectName } from "./runner-queue.ts";

type Method = "GET" | "POST" | "PUT" | "DELETE";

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

/** A runner as a queue on the release before answers it: nothing of updates (githost#1177). */
type Before = Older<RunnerQueue.Val, "canUpdate" | "updateAskedAt" | "updates">;

const filled = (runner: Before): RunnerQueue.Val => ({
  ...runner,
  canUpdate: runner.canUpdate ?? false,
  updateAskedAt: runner.updateAskedAt ?? null,
  updates: runner.updates ?? [],
});

/** `POST /` (the owner). 409 `constructed` once it exists. */
async function createRunnerQueue(
  access: RunnerQueue.DomainAccess,
  def: RunnerQueue.Def,
): Promise<RunnerQueue.Val> {
  return filled(
    await (await callRunnerQueue(access, def, "POST", "/", def)).json<Before>(),
  );
}

/** `GET /` (the owner or the runner). */
async function viewRunnerQueue(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<RunnerQueue.ViewAnswer> {
  const view = await (
    await callRunnerQueue(access, ref, "GET", "/")
  ).json<
    Omit<RunnerQueue.ViewAnswer, "runner"> & { readonly runner: Before }
  >();
  return { ...view, runner: filled(view.runner) };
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

/** `POST /revoke` (the owner, or auth's `runner-removed` seal acting for the owner, with why a codespace was deleted). Idempotent. */
async function revokeRunnerQueue(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  body?: { readonly deleted: DeletedWhy },
): Promise<void> {
  await callRunnerQueue(access, ref, "POST", "/revoke", body);
}

/** `PUT /name` (S(auth, runner-renamed), for the owner on the row): what its owner calls it now. Idempotent. */
async function renameRunnerQueue(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  name: string,
): Promise<void> {
  await callRunnerQueue(access, ref, "PUT", "/name", { name });
}

/** `POST /update` (S(auth, runner-update), for the owner on the row): ask the computer to update itself. 409 where it can't now. */
async function askUpdate(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<void> {
  await callRunnerQueue(access, ref, "POST", "/update");
}

/** `POST /org-removed` (S(auth, org-removed)): its organization goes for good, so it does, once its Tenant says so. */
async function goWithOrg(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  told: { readonly org: number; readonly at: number },
): Promise<RunnerQueue.OrgRemovedAnswer> {
  return (
    await callRunnerQueue(access, ref, "POST", "/org-removed", told)
  ).json<RunnerQueue.OrgRemovedAnswer>();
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

/** `POST /sessions/stop` (the owner): every session it runs stopped, as removing its computer asks first. */
async function stopRunnerSessions(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<RunnerQueue.StopSessionsAnswer> {
  return (
    await callRunnerQueue(access, ref, "POST", "/sessions/stop")
  ).json<RunnerQueue.StopSessionsAnswer>();
}

/**
 * `POST /sessions/stop-agents` (the owner): those agents' sessions on it stopped, and no other (githost#1037). A path of
 * its own, so that a queue still on the last release answers 404 and never stops them all.
 */
async function stopRunnerAgents(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  body: RunnerQueue.StopAgentsBody,
): Promise<RunnerQueue.StopSessionsAnswer> {
  return (
    await callRunnerQueue(access, ref, "POST", "/sessions/stop-agents", body)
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

/**
 * `POST /jobs` for a workflow job (repo's `dispatch` seal; githost#463): taken, and pushed to the computer
 * at once; or refused, with nothing queued: no socket is open (`offline`); the repository isn't on its
 * list, it's removed or a container, or it has no queue (`not-offered`); or githostd said it can't
 * run jobs, or never said (`refused`, its words). The same job asked again while it's held is taken
 * again, and pushed nothing. Throws only for a 5xx, a failed call, or a body it doesn't take (400).
 */
async function enqueueWorkflow(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  job: {
    /** The repository's id: the wire's `repo_id`, in digits. */
    readonly repoId: number;
    readonly jobId: number;
    readonly repo: string;
  },
): Promise<RunnerQueue.WorkflowEnqueued> {
  const body: RunnerQueue.WorkflowEnqueueBody = {
    spec: {
      kind: "workflow",
      workflow: {
        repo_id: String(job.repoId),
        job_id: job.jobId,
        repo: job.repo,
      },
    },
  };
  try {
    await callRunnerQueue(access, ref, "POST", "/jobs", body);
    return { kind: "taken" };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (error.status === 409 && error.type === "runner-offline")
      return { kind: "offline" };
    if (error.status === 403 && error.type === "workflows-refused")
      return { kind: "refused", why: error.message };
    if (
      (error.status === 403 && error.type === "workflows-not-offered") ||
      error.status === 404
    )
      return { kind: "not-offered" };
    throw error;
  }
}

/** `GET /workflows` (the owner): what the computer does with workflow jobs, and for which repositories. */
async function workflowsOf(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
): Promise<RunnerQueue.WorkflowsAnswer> {
  return (
    await callRunnerQueue(access, ref, "GET", "/workflows")
  ).json<RunnerQueue.WorkflowsAnswer>();
}

/**
 * `PUT /workflows/repos/:repoId` (the owner, a person on a full credential): the computer offered for a
 * repository's workflow jobs, or its offer changed. After the repository's own list (ci-computers).
 * 403 for anyone else; 409 `workflows-full` past MAX_WORKFLOW_REPOS.
 */
async function offerWorkflows(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  offer: {
    readonly repoId: number;
    readonly fullName: string;
  },
): Promise<RunnerQueue.WorkflowRepo> {
  const body: RunnerQueue.WorkflowOfferBody = {
    fullName: offer.fullName,
  };
  return (
    await callRunnerQueue(
      access,
      ref,
      "PUT",
      "/workflows/repos/" + seg(String(offer.repoId)),
      body,
    )
  ).json<RunnerQueue.WorkflowRepo>();
}

/** `DELETE /workflows/repos/:repoId` (the owner, as offering): taken off, before the repository's list. Idempotent. */
async function withdrawWorkflows(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  repoId: number,
): Promise<void> {
  await callRunnerQueue(
    access,
    ref,
    "DELETE",
    "/workflows/repos/" + seg(String(repoId)),
  );
}

/** `POST /jobs/take` (the runner), saying the size of the container it runs in, when it knows. */
async function takeRunnerJob(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  size?: string,
): Promise<RunnerQueue.TakeAnswer> {
  return (
    await callRunnerQueue(
      access,
      ref,
      "POST",
      "/jobs/take",
      size === undefined ? undefined : { size },
    )
  ).json<RunnerQueue.TakeAnswer>();
}

/** `POST /jobs/:jobId/stands` (auth's `session` seal, for the job's agent): is a start that waited still wanted? */
async function tellStands(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  jobId: string,
  body: RunnerQueue.StandsBody,
): Promise<void> {
  await callRunnerQueue(
    access,
    ref,
    "POST",
    "/jobs/" + seg(jobId) + "/stands",
    body,
  );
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

/**
 * `GET /sessions/:sessionId/state` (repo's service: an Inbox asking whether a session it holds asleep
 * runs again, githost#229). Undefined where the queue has no such session.
 */
async function runnerSessionState(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  sessionId: string,
): Promise<string | undefined> {
  try {
    return (
      await (
        await callRunnerQueue(
          access,
          ref,
          "GET",
          "/sessions/" + seg(sessionId) + "/state",
        )
      ).json<{ readonly state: string }>()
    ).state;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return undefined;
    throw error;
  }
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

/** `POST /unsaved` (the runner's seal, for the engine alone: api's /api/runner/unsaved). */
async function runnerUnsaved(
  access: RunnerQueue.DomainAccess,
  ref: RunnerQueue.Ref,
  body: RunnerQueue.UnsavedBody,
): Promise<void> {
  await callRunnerQueue(access, ref, "POST", "/unsaved", body);
}

/** `GET /left/:name` or `DELETE`, or `DELETE /left` for all of it (auth, for the retired agent or the codespace's person). One call. */
async function leftCall(
  access: {
    readonly RunnerQueueDomain: {
      getByName(name: string): {
        fetch(input: string, init?: RequestInit): Promise<Response>;
      };
    };
    readonly token: string;
  },
  ref: RunnerQueue.Ref,
  method: "GET" | "DELETE",
  name: string | null,
): Promise<Response> {
  return await access.RunnerQueueDomain.getByName(objectName(ref)).fetch(
    "https://runner-queue.local/left" + (name === null ? "" : "/" + seg(name)),
    { method, headers: formatAuthorization(access.token) },
  );
}

/**
 * `GET /machine/:op` or `PUT /machine/:op` (auth, for the runner's agent): a person's call into a container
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
   * person's own secrets. Null for what the container answers itself (`state`, `down`). In a codespace of
   * theirs, with the time zone their terminals there keep time by; null: not known.
   */
  by: { readonly person: number; readonly zone: string | null } | null,
): Promise<Response> {
  const stub = access.RunnerQueueDomain.getByName(objectName(ref));
  const url = new URL(request.url);
  const headers = new Headers(formatAuthorization(access.token));
  if (by !== null) headers.set("x-githost-by", String(by.person));
  if (by !== null && by.zone !== null) headers.set("x-githost-zone", by.zone);
  for (const name of [
    "upgrade",
    "sec-websocket-protocol",
    "if-match",
    "content-type",
    "content-length",
    "content-digest",
    "if-none-match",
    "if-match",
    "x-githost-find",
    "x-githost-shut",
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
  enqueueWorkflow,
  goWithOrg,
  offerWorkflows,
  withdrawWorkflows,
  workflowsOf,
  leftCall as left,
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
  runnerUnsaved as unsaved,
  reportRunner as report,
  renameRunnerQueue as rename,
  askUpdate,
  revokeRunnerQueue as revoke,
  runnerSessionAgent as agent,
  runnerSessionState as sessionState,
  setRunnerSessionState as state,
  stopRunnerAgents as stopAgents,
  stopRunnerSessions as stopSessions,
  takeRunnerJob as take,
  tellStands,
  viewRunnerQueue as view,
};
