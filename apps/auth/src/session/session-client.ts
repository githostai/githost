// The session aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import type { Older } from "@githost/lib/older";
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import type { ModelChoice } from "@githost/lib/agent-model";
import type * as Inbound from "@githost/lib/inbound";
import * as Client from "../client.ts";
import { query, segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import { objectName as accountObjectName } from "../account/account.ts";
import * as Credential from "../credential/credential.ts";
import * as Runner from "../runner/runner.ts";
import type * as Session from "./session.ts";

/**
 * `POST /session`: start the agent's session. A person's start with nowhere for the agent to run waits, and
 * answers that (`id` null); a renewal never does.
 */
async function startSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.StartBody & { readonly fresh: true },
): Promise<Session.Started>;
async function startSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.StartBody,
): Promise<Session.Started | Session.WaitingStart>;
async function startSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.StartBody,
): Promise<Session.Started | Session.WaitingStart> {
  const response = await Client.callAccount(access, ref, "POST", "/session", {
    json: body,
  });
  return response.json<Session.Started | Session.WaitingStart>();
}

/** `DELETE /session`: stop it; answers once its home Tenant has the new grant version. */
async function stopSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "DELETE", "/session", null);
}

/** `DELETE /session?remoteControl=off`: stop it, and its next start isn't under Remote Control either. */
async function takeLoginBack(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  const path = "/session?remoteControl=off";
  await Client.callAccount(access, ref, "DELETE", path, null);
}

/** `DELETE /session?unbegun=1`: call off a start that nothing has taken yet; 409 `begun` once something has. */
async function callOff(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  const path = "/session?unbegun=1";
  await Client.callAccount(access, ref, "DELETE", path, null);
}

/** `PUT /stop`: stop the agent, with a session or without; answers once its home Tenant has it. */
async function stopAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly why: string | null },
): Promise<Session.Stopped> {
  const response = await Client.callAccount(access, ref, "PUT", "/stop", {
    json: body,
  });
  return response.json<Session.Stopped>();
}

/** `DELETE /stop`: lift its stop, starting no session; answers once its home Tenant has it. */
async function liftStop(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "DELETE", "/stop", null);
}

/** `PUT /session/goal`: set or clear its goal. */
async function setSessionGoal(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.GoalBody,
): Promise<Session.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/session/goal",
    { json: body },
  );
  return response.json<Session.View>();
}

/** `PUT /session/role`: set or clear its guide. */
async function setSessionRole(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.RoleBody,
): Promise<Session.Started> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/session/role",
    { json: body },
  );
  return response.json<Session.Started>();
}

/** `POST /session/wake`: wake its asleep session now. */
async function wakeSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/wake", null);
}

/** `GET /session`: the agent's current session. */
async function getSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Session.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session",
    null,
  );
  return response.json<Session.View>();
}

/** `GET /session/reach`: the agent as a comment box sees it (a front, `reach`, on the viewer's seal). */
async function getReach(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Session.Reach> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/reach",
    null,
  );
  const reach = await response.json<Older<Session.Reach, "startsAgain">>();
  // Without it, the line says who can start the agent, as it did before.
  return { ...reach, startsAgain: reach.startsAgain ?? false };
}

/** `GET /session/list`: a page of the agent's sessions, newest first. */
async function listSessions(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: { readonly before: number | null; readonly limit: number | null },
): Promise<Session.List> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/list" + query(q),
    null,
  );
  return await response.json<Session.List>();
}

/** `GET /session/:id`: one of the agent's sessions, with its usage, what renewed it and who deleted its transcript. */
async function getSessionById(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<Session.ById> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/" + encodeURIComponent(id),
    null,
  );
  return response.json<Session.ById>();
}

/** `GET /session/token`: the live session's token, for its runner. */
async function getSessionToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: { readonly session: string },
): Promise<Session.Token> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/token" + query(q),
    null,
  );
  return response.json<Session.Token>();
}

/** `GET /session/ends`: since when the agent shouldn't be running, for its owner's runner. */
async function getEnds(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Session.Ends> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/ends",
    null,
  );
  return response.json<Session.Ends>();
}

/** `POST /session/limited`: its container stops at `endsAt` for the month's limit, from its owner's runner. */
async function machineLimited(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly endsAt: number },
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/limited", {
    json: body,
  });
}

/** `PUT /session/model`: choose the model and effort its next session starts on. */
async function setSessionModel(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.ModelBody,
): Promise<ModelChoice> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/session/model",
    { json: body },
  );
  return response.json<ModelChoice>();
}

/** `GET /session/model`: what's chosen for the agent's next session, null where nobody chose. */
async function getSessionModel(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<ModelChoice> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/model",
    null,
  );
  return response.json<ModelChoice>();
}

/** `GET /session/runs-on`: what the agent runs on, null where githost doesn't know, for one it made (auth `session`). */
async function getRunsOn(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<ModelChoice> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/runs-on",
    null,
  );
  return response.json<ModelChoice>();
}

/** `GET /session/ran`: the runner the agent's last session ran on, null for none (auth `session`). */
async function getLastRan(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<{ readonly ran: Runner.LastRan | null }> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/ran",
    null,
  );
  const { ran } = await response.json<{ readonly ran: unknown }>();
  return { ran: Runner.ranFrom(ran) ?? null };
}

/**
 * `GET /session/start-of`: what an agent's codespace secrets are chosen by as its container starts, or, with `on`, as
 * that session does in a person's codespace (auth `start-secrets`).
 */
async function getStartOf(
  access: Client.AccountAccess,
  ref: Account.Ref,
  on?: Session.StartOn,
): Promise<Session.StartOf> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/session/start-of" +
      (on === undefined
        ? ""
        : "?" +
          new URLSearchParams({
            session: on.session,
            runner: on.runner,
          }).toString()),
    null,
  );
  return response.json<Session.StartOf>();
}

/** `POST /session/moved`: a runner moved the session (auth `runner-queue/moved`). */
async function sessionMoved(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.MovedBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/moved", {
    json: body,
  });
}

/** `POST /session/disk`: what the agent's container's disk came to (auth `runner-queue/moved`). */
async function runnerDisk(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RunnerDiskMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/disk", {
    json: body,
  });
}

/**
 * `PUT /session/machine-ask`: a start of the agent's held on its person, or no longer (null), from its
 * codespace's or computer's queue (githost/program#474). 1 call.
 */
async function setMachineAsk(
  access: Client.AccountAccess,
  ref: Account.Ref,
  ask: Session.MachineAsk | null,
): Promise<void> {
  const body: Session.MachineAskBody = { ask };
  await Client.callAccount(access, ref, "PUT", "/session/machine-ask", {
    json: body,
  });
}

/** `POST /session/codespace`: the agent's machine changed state (auth `runner-queue/moved`). */
async function runnerMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RunnerMachineMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/codespace", {
    json: body,
  });
}

/** `POST /session/removed`: a remove job's answer (auth `runner-queue/moved`). */
async function runnerRemoved(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RunnerRemovedMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/removed", {
    json: body,
  });
}

/** `POST /session/back`: a computer that stopped the agent is back (auth `runner-queue/moved`). */
async function runnerBack(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RunnerBackMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/back", {
    json: body,
  });
}

/** `POST /session/stands`: the computer a start of its waited for is back: is it still wanted (auth `runner-queue/moved`)? */
async function runnerStands(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RunnerStandsMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/stands", {
    json: body,
  });
}

/** `POST /session/claude-saved`: a Claude secret was saved while it sleeps for want of one (auth `runner-queue/moved`). */
async function claudeSaved(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.ClaudeSavedMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/claude-saved", {
    json: body,
  });
}

/** `POST /session/limit-passed`: its Claude limit may have lifted early (auth `runner-queue/moved`). */
async function limitPassed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.LimitPassedMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/limit-passed", {
    json: body,
  });
}

/** `POST /session/key-given`: the agent was given a saved key (auth `runner-queue/moved`). */
async function keyGiven(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.KeyGivenMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/key-given", {
    json: body,
  });
}

/** `POST /session/key-declined`: the agent's ask for a key was answered with a no (auth `runner-queue/moved`). */
async function keyDeclined(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.KeyDeclinedMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/key-declined", {
    json: body,
  });
}

/** `POST /session/runner-key`: what became of one in its running machine (auth `runner-queue/moved`). */
async function runnerKey(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RunnerKeyMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/runner-key", {
    json: body,
  });
}

/** `POST /remove`: remove a folder from the agent's home; answered {job}. */
async function removeFolder(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: { readonly path: string },
): Promise<{ readonly job: string }> {
  const response = await Client.callAccount(access, ref, "POST", "/remove", {
    json: body,
  });
  return response.json<{ readonly job: string }>();
}

/** `POST /session/mod`: a repository's mod asked to start the agent (auth `mod-start`). */
async function startByMod(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.ModStartMessage,
): Promise<Session.ModStart> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/mod",
    {
      json: body,
    },
  );
  return response.json<Session.ModStart>();
}

/** `POST /session/assign`: an assignment's start of the agent (auth `assign-start`). */
async function startByAssign(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.AssignStartMessage,
): Promise<Session.ModStart> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/assign",
    { json: body },
  );
  return response.json<Session.ModStart>();
}

/** `POST /session/first`: a message's start of an agent that has never been at work (auth `message-start`). */
async function startByMessage(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.MessageStartMessage,
): Promise<Session.ModStart> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/first",
    { json: body },
  );
  return response.json<Session.ModStart>();
}

/** `POST /session/asked`: a start by hand that waited, tried again (auth `asked-start`). */
async function startAsked(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.AskedStartMessage,
): Promise<Session.ModStart> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/asked",
    { json: body },
  );
  return response.json<Session.ModStart>();
}

/** `POST /session/program` on S(auth, program): a program's lead started for the person who pressed Start. */
async function startByProgram(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.ProgramStart,
): Promise<Session.ProgramStarted> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/program",
    { json: body },
  );
  return response.json<Session.ProgramStarted>();
}

/** `POST /session/wake-check`: whether what waits for the agent wakes it (auth `inbox/wake`). */
async function wakeCheck(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.WakeCheckBody,
): Promise<Session.WakeCheck> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/wake-check",
    { json: body },
  );
  return response.json<Session.WakeCheck>();
}

/** `POST /session/covered`: whether lines from outside may start the agent's turns (auth `inbox/wake`). */
async function covered(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.CoveredBody,
): Promise<Session.Covered> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/covered",
    { json: body },
  );
  return response.json<Session.Covered>();
}

/** `POST /session/heard`: the agent took its inbox (auth `inbox/wake`). */
async function sessionHeard(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.HeardBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/heard", {
    json: body,
  });
}

/** `PUT /session/listed`: at the owner, an agent's compact state (auth `session`, for the agent). */
async function putSessionListed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.ListedBody,
): Promise<void> {
  await Client.callAccount(access, ref, "PUT", "/session/listed", {
    json: body,
  });
}

/** `POST /session/usage`: the agent reports its turns' usage. */
async function reportUsage(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Session.UsageBody,
): Promise<Session.UsageRecorded> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/usage",
    { json: body },
  );
  return response.json<Session.UsageRecorded>();
}

/**
 * `POST /usage/claude`: what one call to Claude used, counted at the engine's door, on the engine's
 * claim for the agent's container (`access.token`), or that its reports are over. `body` goes as it came; the agent's object reads it.
 */
async function claudeUsed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Readonly<Record<string, unknown>>,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/usage/claude", {
    json: body,
  });
}

/** `GET /usage/goals`: the agent's spend by goal, the top `limit` and the rest summed. */
async function getUsageGoals(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: { readonly limit: number | null },
): Promise<Session.Goals> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/usage/goals" + query(q),
    null,
  );
  return response.json<Session.Goals>();
}

/** `GET /usage/days`: what the agent used and spent by day. */
async function getUsageDays(
  access: Client.AccountAccess,
  ref: Account.Ref,
  q: { readonly days: number | null },
): Promise<Session.Days> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/usage/days" + query(q),
    null,
  );
  return response.json<Session.Days>();
}

/**
 * `GET /answers`: what the agent answered to messages people sent it, at most MAX_ANSWERS, for whoever may read
 * the sessions it answered in. Asked with the reader's own seal.
 */
async function getAnswers(
  access: Client.AccountAccess,
  ref: Account.Ref,
  asks: readonly Session.AnswerAsk[],
  /** The session whose last words are wanted too. */
  last?: string,
): Promise<Session.Answers> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/answers" +
      query({
        of: asks.map((a) => a.session + "." + a.delivery).join(","),
        ...(last === undefined ? {} : { last }),
      }),
    null,
  );
  return response.json<Session.Answers>();
}

/** `GET /transcripts/:session`: a page of a session's transcript, from a byte, up to one, or the latest. */
async function getTranscript(
  access: Client.AccountAccess,
  ref: Account.Ref,
  session: string,
  q:
    | { readonly from: number; readonly limit?: number | undefined }
    | { readonly before: number }
    | { readonly at: number }
    | { readonly latest: true },
): Promise<Session.TranscriptPage> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/transcripts/" +
      segment(session) +
      query(
        "latest" in q
          ? { latest: 1 }
          : "before" in q
            ? { before: q.before }
            : "at" in q
              ? { at: q.at }
              : q.limit === undefined
                ? { from: q.from }
                : { from: q.from, limit: q.limit },
      ),
    null,
  );
  return response.json<Session.TranscriptPage>();
}

/**
 * `DELETE /transcripts/:session`: the session's transcript deleted for good, by a person who
 * answers for it (204; 404 to anyone else).
 */
async function deleteTranscript(
  access: Client.AccountAccess,
  ref: Account.Ref,
  session: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/transcripts/" + segment(session),
    null,
  );
}

/** `PUT /transcripts/:session`: where a transcript part starts (its runner). */
async function checkTranscript(
  access: Client.AccountAccess,
  ref: Account.Ref,
  session: string,
  body: Session.TranscriptCheckBody,
): Promise<Session.TranscriptCheck> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/transcripts/" + segment(session),
    { json: body },
  );
  return response.json<Session.TranscriptCheck>();
}

/**
 * `GET /transcripts/:session/whole`: the session's whole transcript, its body a stream of the one R2
 * object (program#390), or how far it's assembled while it isn't yet.
 */
async function getWholeTranscript(
  access: Client.AccountStreamAccess,
  ref: Account.Ref,
  session: string,
): Promise<
  | {
      readonly ready: true;
      readonly response: WorkersResponse;
    }
  | Extract<Session.TranscriptWholeState, { readonly ready: false }>
> {
  const response = await Client.callAccountStream(
    access,
    ref,
    "/transcripts/" + segment(session) + "/whole",
  );
  if (response.status === 202)
    return await response.json<
      Extract<Session.TranscriptWholeState, { readonly ready: false }>
    >();
  return { ready: true, response };
}

/** `POST /transcripts/:session`: append a transcript part, its bytes the body (its runner). */
async function appendTranscript(
  access: Client.AccountStreamAccess,
  ref: Account.Ref,
  session: string,
  bytes: Uint8Array,
  q: { readonly start: number; readonly final: boolean },
): Promise<Session.TranscriptAppended> {
  const response = await Client.callAccountBytes(
    access,
    ref,
    "POST",
    "/transcripts/" + segment(session) + query(q),
    bytes,
  );
  return response.json<Session.TranscriptAppended>();
}

/** `PUT /transcripts/:session/changes`: what its agent has changed and not pushed, the body as its runner sent it. */
async function putChanges(
  access: Client.AccountStreamAccess,
  ref: Account.Ref,
  session: string,
  bytes: Uint8Array,
): Promise<Session.ChangesTaken> {
  const response = await Client.callAccountBytes(
    access,
    ref,
    "PUT",
    "/transcripts/" + segment(session) + "/changes",
    bytes,
  );
  return response.json<Session.ChangesTaken>();
}

/** `GET /transcripts/:session/changes`: the same, for whoever may read the transcript. */
async function getChanges(
  access: Client.AccountAccess,
  ref: Account.Ref,
  session: string,
): Promise<Session.Changes> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/transcripts/" + segment(session) + "/changes",
    null,
  );
  return response.json<Session.Changes>();
}

/** `PUT /transcripts/:session/pictures/:sha256`: a picture its agent looked at, its bytes the body (its runner). */
async function putPicture(
  access: Client.AccountStreamAccess,
  ref: Account.Ref,
  session: string,
  sha256: string,
  bytes: Uint8Array,
  /** On a person's machine: which yes of its person's it's sent under (MachineAsked's). */
  yes?: string,
): Promise<Session.PictureTaken> {
  const response = await Client.callAccountBytes(
    access,
    ref,
    "PUT",
    "/transcripts/" +
      segment(session) +
      "/pictures/" +
      segment(sha256) +
      (yes === undefined ? "" : query({ yes })),
    bytes,
  );
  return response.json<Session.PictureTaken>();
}

/**
 * `GET /transcripts/:session/pictures/:sha256`: the picture's bytes as a stream, with its type and length
 * in the headers, for whoever may read the transcript.
 */
async function getPicture(
  access: Client.AccountStreamAccess,
  ref: Account.Ref,
  session: string,
  sha256: string,
): Promise<WorkersResponse> {
  return await Client.callAccountStream(
    access,
    ref,
    "/transcripts/" + segment(session) + "/pictures/" + segment(sha256),
  );
}

/**
 * `PUT /transcripts/:session/subagents/:call?state=`: what a subagent did, its conversation's lines the
 * body, in place of what was there (its runner, or its agent on a person's own machine).
 */
async function putSubagent(
  access: Client.AccountStreamAccess,
  ref: Account.Ref,
  session: string,
  call: string,
  state: Session.SubagentState,
  bytes: Uint8Array,
  /** On a person's machine: which yes of its person's it's sent under (MachineAsked's). */
  yes?: string,
): Promise<Session.SubagentTaken> {
  const response = await Client.callAccountBytes(
    access,
    ref,
    "PUT",
    "/transcripts/" +
      segment(session) +
      "/subagents/" +
      segment(call) +
      query({ state, ...(yes === undefined ? {} : { yes }) }),
    bytes,
  );
  return response.json<Session.SubagentTaken>();
}

/**
 * `GET /transcripts/:session/subagents/:call`: the same lines as a stream, with how it ended in
 * SUBAGENT_STATE, for whoever may read the transcript.
 */
async function getSubagent(
  access: Client.AccountStreamAccess,
  ref: Account.Ref,
  session: string,
  call: string,
): Promise<WorkersResponse> {
  return await Client.callAccountStream(
    access,
    ref,
    "/transcripts/" + segment(session) + "/subagents/" + segment(call),
  );
}

/**
 * `POST /transcripts/:session` with the part as text (the plugin's, whole JSON lines): the agent
 * itself, for its own session on a machine. `start` counts bytes, as the text's UTF-8 does.
 */
async function appendTranscriptText(
  access: Client.AccountAccess,
  ref: Account.Ref,
  session: string,
  text: string,
  /** `yes`: which yes of its person's it's sent under (MachineAsked's). */
  q: {
    readonly start: number;
    readonly final: boolean;
    readonly yes: string | undefined;
  },
): Promise<Session.TranscriptAppended> {
  const response = await Client.callAccountText(
    access,
    ref,
    "POST",
    "/transcripts/" +
      segment(session) +
      query({
        start: q.start,
        final: q.final,
        ...(q.yes === undefined ? {} : { yes: q.yes }),
      }),
    text,
  );
  return response.json<Session.TranscriptAppended>();
}

/** What a machine call reaches: the Account namespace, with a fetch that takes and gives a WebSocket. */
interface MachineAccess {
  readonly AccountDomain: {
    getByName(name: string): {
      fetch(input: string, init?: RequestInit): Promise<Response>;
    };
  };
  readonly token: string;
}

/**
 * `GET /machine/:op` or `PUT /machine/:op` (program#394): a person's call into the agent's machine, its
 * query carried, and the answer returned as it is, a refusal included: a shell's WebSocket (101) and a file's
 * body pass through untouched, and the caller reads a refusal's status. `session`: the browser's own session
 * token, for a page's call, sent as its hash: what it opens ends with that browser's sign-in. One subrequest.
 */
async function machine(
  access: MachineAccess,
  ref: Account.Ref,
  op: string,
  request: Request,
  session: string | null,
): Promise<Response> {
  const url = new URL(request.url);
  const headers = new Headers({ authorization: "Bearer " + access.token });
  for (const name of [
    "upgrade",
    "content-type",
    "content-length",
    "content-digest",
    "if-none-match",
    "if-match",
    "x-githost-find",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (session !== null)
    headers.set(Credential.SESSION_HEADER, await Credential.hash(session));
  const put = request.method === "PUT";
  return await access.AccountDomain.getByName(accountObjectName(ref)).fetch(
    "https://account.local/machine/" + segment(op) + url.search,
    {
      method: put ? "PUT" : "GET",
      headers,
      ...(put ? { body: request.body } : {}),
    },
  );
}

/**
 * `GET /codespace/relay` (program#394): `gh codespace ssh`'s tunnel into the agent's codespace, a WebSocket
 * passed through as it comes. `access.token` is web's claim for no one; `tunnel`, the `connect` tunnel token
 * gh presented, the only credential. One subrequest.
 */
async function codespaceRelay(
  access: MachineAccess,
  ref: Account.Ref,
  tunnel: string,
): Promise<Response> {
  return await access.AccountDomain.getByName(accountObjectName(ref)).fetch(
    "https://account.local/codespace/relay",
    {
      method: "GET",
      headers: {
        authorization: "Bearer " + access.token,
        upgrade: "websocket",
        "x-githost-tunnel": tunnel,
      },
    },
  );
}

/** `POST /machine/wake`: the agent's machine up for a visit, the agent left asleep. One subrequest. */
async function wakeMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/machine/wake", null);
}

/** `GET /codespace`: the agent's machine as GitHub's codespace shows it (program#394). One subrequest. */
async function getCodespace(
  access: Client.AccountAccess,
  ref: Account.Ref,
  internal = false,
): Promise<Session.Codespace> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/codespace" + (internal ? "?internal=1" : ""),
    null,
  );
  return response.json<Session.Codespace>();
}

/**
 * `POST /codespace/tunnel`: whose tunnel a `ports` tunnel token opens, now, and with `ports`, what listens
 * in its machine. One subrequest.
 */
async function codespaceTunnel(
  access: Client.AccountAccess,
  ref: Account.Ref,
  token: string,
  ports = false,
): Promise<Session.OpenedTunnel> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/codespace/tunnel",
    { json: { token, ports } },
  );
  return response.json<Session.OpenedTunnel>();
}

/** `POST /codespace/start` or `/stop`: GitHub's start or stop, and the codespace after. One subrequest. */
async function codespaceAct(
  access: Client.AccountAccess,
  ref: Account.Ref,
  act: "start" | "stop",
): Promise<Session.Codespace> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/codespace/" + act,
    null,
  );
  return response.json<Session.Codespace>();
}

export {
  setMachineAsk,
  getChanges,
  putChanges,
  appendTranscriptText,
  getCodespace,
  codespaceTunnel,
  codespaceAct,
  codespaceRelay,
  machine,
  wakeMachine,
  getWholeTranscript,
  getPicture,
  putPicture,
  getSubagent,
  putSubagent,
  getSessionById,
  startSession,
  startByProgram,
  liftStop,
  stopAgent,
  stopSession,
  takeLoginBack,
  callOff,
  setSessionGoal,
  setSessionRole,
  wakeSession,
  getSession,
  getReach,
  listSessions,
  getSessionToken,
  getEnds,
  machineLimited,
  getRunsOn,
  getLastRan,
  getSessionModel,
  getStartOf,
  setSessionModel,
  removeFolder,
  runnerDisk,
  runnerMachine,
  runnerRemoved,
  claudeSaved,
  limitPassed,
  keyDeclined,
  keyGiven,
  runnerKey,
  runnerBack,
  runnerStands,
  sessionMoved,
  startAsked,
  startByAssign,
  startByMessage,
  startByMod,
  wakeCheck,
  covered,
  sessionHeard,
  putSessionListed,
  reportUsage,
  claudeUsed,
  getUsageGoals,
  getUsageDays,
  getAnswers,
  getTranscript,
  checkTranscript,
  deleteTranscript,
  appendTranscript,
};
