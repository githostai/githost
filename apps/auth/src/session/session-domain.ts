// The session aspect's routes (backend-routing): at an agent's own object its sessions, their goal,
// role and wake, its runner's token, and what the queue consumers tell it; at an owner's, an agent's
// compact state as told.
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as ProposalLead from "../proposal/proposal-lead.ts";
import * as Session from "./session.ts";
import * as SessionOps from "./session-ops.ts";
import * as StandsOps from "./stands-ops.ts";

/** GET /machine/:op, PUT /machine/:op: a person in the agent's machine, its answer as it comes. */
async function machine(
  access: Account.ContextAccess,
  op: string,
  request: Request,
): Promise<Response> {
  return await SessionOps.openMachine(access, op, request, Date.now());
}

/** GET /codespace/relay: `gh codespace ssh`'s tunnel into its codespace, on a `connect` tunnel token. */
async function codespaceRelay(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  return await SessionOps.openTunnel(access, request, Date.now());
}

/** POST /machine/wake: its machine up for a visit, the agent left asleep. */
async function postMachineWake(
  access: Account.ContextAccess,
): Promise<Response> {
  await SessionOps.wakeMachine(access);
  return new Response(null, { status: 202 });
}

/** GET /codespace: the agent's machine as GitHub's codespace shows it, for one who may open it. */
async function getCodespace(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(
    await SessionOps.codespaceOf(
      access,
      url.searchParams.get("internal") === "1",
    ),
  );
}

/** POST /codespace/tunnel {token, ports?}: a `ports` tunnel token's tunnel, for api's management routes. */
async function postCodespaceTunnel(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body: unknown = await request.json().catch(() => null);
  const token: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "token")
      : undefined;
  if (typeof token !== "string" || token.length > 1024)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "token: a tunnel token",
    });
  const ports =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "ports") === true
      : false;
  return AccountOps.json(await SessionOps.tunnelOf(access, token, ports));
}

/** POST /codespace/start: its machine woken, the agent left asleep; then its codespace. */
async function postCodespaceStart(
  access: Account.ContextAccess,
): Promise<Response> {
  return AccountOps.json(await SessionOps.startCodespace(access));
}

/** POST /codespace/stop: an asleep agent's machine asked down (409 while its agent works). */
async function postCodespaceStop(
  access: Account.ContextAccess,
): Promise<Response> {
  return AccountOps.json(await SessionOps.stopCodespace(access));
}

/** POST /session: start the agent's session (or renew it). */
async function postSession(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseStartBody(await AccountOps.readJson(request));
  const started = await SessionOps.startSession(access, body, Date.now());
  // Recorded and still being prepared from its queue: 202. The same start asked again: 200.
  // So is one that waits for somewhere to run (`id` null).
  return AccountOps.json(
    started,
    started.id !== null && started.again ? 200 : 202,
  );
}

/** DELETE /session: end the agent's session, and only that: the agent isn't suspended. With ?remoteControl=off, that too; with ?unbegun=1, only a start nothing has taken. */
async function deleteSession(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const asked = new URL(request.url).searchParams;
  await SessionOps.endSession(access, Date.now(), {
    remoteControlOff: asked.get("remoteControl") === "off",
    unbegun: asked.get("unbegun") === "1",
  });
  return new Response(null, { status: 204 });
}

/** PUT /stop: suspend the agent, with a session or without one, saying why or not. */
async function putStop(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { why } = SessionOps.parseStopBody(
    request.body === null ? null : await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await SessionOps.stopAgent(access, {
      now: Date.now(),
      why,
    }),
  );
}

/** DELETE /stop: lift its suspension, starting no session. */
async function deleteStop(access: Account.ContextAccess): Promise<Response> {
  await SessionOps.liftStop(access, Date.now());
  return new Response(null, { status: 204 });
}

/** PUT /session/goal. */
async function putGoal(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseGoalBody(await AccountOps.readJson(request));
  return AccountOps.json(await SessionOps.setGoal(access, body, Date.now()));
}

/** PUT /session/model. */
async function putModel(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseModelBody(await AccountOps.readJson(request));
  return AccountOps.json(await SessionOps.setModel(access, body, Date.now()));
}

/** GET /session/model. */
async function getModel(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await SessionOps.chosen(access));
}

/** GET /session/runs-on. */
function getRunsOn(access: Account.ContextAccess): Response {
  return AccountOps.json(SessionOps.runsOn(access));
}

/** GET /session/ran. */
function getRan(access: Account.ContextAccess): Response {
  return AccountOps.json(SessionOps.lastRan(access));
}

/** PUT /session/role. */
async function putRole(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseRoleBody(await AccountOps.readJson(request));
  const set = await SessionOps.setRole(access, body, Date.now());
  // Its guide still to be read from the queue: 202.
  return AccountOps.json(set, set.pending.length > 0 ? 202 : 200);
}

/** POST /session/wake. */
async function postWake(access: Account.ContextAccess): Promise<Response> {
  await SessionOps.wakeSession(access, Date.now());
  return new Response(null, { status: 204 });
}

/** GET /session. */
async function getSession(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await SessionOps.getSession(access));
}

/** GET /session/reach. */
async function getReach(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await SessionOps.reachOf(access));
}

/** GET /session/list?before=&limit=. */
async function getList(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(
    await SessionOps.listSessions(access, url.searchParams),
  );
}

/** GET /session/:id. */
async function getById(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  return AccountOps.json(await SessionOps.sessionById(access, id));
}

/** GET /session/token?session=. */
async function getToken(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  const session = url.searchParams.get("session");
  if (session === null || session === "" || session.length > 128)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "session: a session's id",
    });
  return AccountOps.json(
    await SessionOps.sessionToken(access, session, Date.now()),
  );
}

/** GET /session/ends. */
async function getEnds(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await SessionOps.endsOf(access));
}

/** POST /session/limited, {endsAt}. */
async function postLimited(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const endsAt: unknown = Reflect.get(Object(body), "endsAt");
  if (
    typeof endsAt !== "number" ||
    !Number.isSafeInteger(endsAt) ||
    endsAt <= 0
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "endsAt: when the container stops, in ms",
    });
  await SessionOps.machineLimited(access, endsAt, Date.now());
  return new Response(null, { status: 204 });
}

/** GET /session/start-of, or with ?session=&runner= of that session there. */
function getStartOf(access: Account.ContextAccess, request: Request): Response {
  const { searchParams } = new URL(request.url);
  const [session, runner] = [
    searchParams.get("session"),
    searchParams.get("runner"),
  ];
  return AccountOps.json(
    SessionOps.startOf(
      access,
      session === null || runner === null ? undefined : { session, runner },
    ),
  );
}

/** POST /session/moved: the githost-session-moved message, as its consumer passes it on. */
async function postMoved(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isSessionMovedMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A session/moved message",
    });
  await SessionOps.sessionMoved(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /session/disk: a runner/disk message, as the githost-session-moved consumer passes it on. */
async function postDisk(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isRunnerDiskMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/disk message",
    });
  await SessionOps.runnerDisk(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/**
 * PUT /session/machine-ask: a start of its held on its person, or no longer ({ask: null}), as its
 * codespace's or computer's queue says (githost/program#474). 204.
 */
async function putMachineAsk(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const raw: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "ask")
      : undefined;
  const ask = raw === null ? null : Session.machineAskOf(raw);
  if (raw === undefined || (raw !== null && ask === null))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "{ask: {account, on: codespace | computer, reason, runner: {name, displayName}, at} | null}",
    });
  SessionOps.setMachineAsk(access, ask);
  return new Response(null, { status: 204 });
}

/** POST /session/codespace: a runner/machine message, as the githost-session-moved consumer passes it on. */
async function postMachineState(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isRunnerMachineMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/machine message",
    });
  SessionOps.runnerMachine(access, body);
  return new Response(null, { status: 204 });
}

/** POST /remove: remove a folder from the agent's home, answered as {job}; how it went comes later. */
async function postRemove(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { path } = SessionOps.parseRemoveBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(await SessionOps.removeFolder(access, path), 202);
}

/** POST /session/removed: a runner/removed message, as the githost-session-moved consumer passes it on. */
async function postRemoved(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isRunnerRemovedMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/removed message",
    });
  await SessionOps.runnerRemoved(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /session/back: a runner/back message, as the githost-session-moved consumer passes it on. */
async function postBack(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isRunnerBackMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/back message",
    });
  await SessionOps.runnerBack(access, body);
  return new Response(null, { status: 204 });
}

/** POST /session/stands: a runner/stands message, as the githost-session-moved consumer passes it on. */
async function postStands(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isRunnerStandsMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/stands message",
    });
  await StandsOps.answer(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /session/claude-saved: a claude/saved message, as the githost-session-moved consumer passes it on. */
async function postClaudeSaved(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isClaudeSavedMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A claude/saved message",
    });
  await SessionOps.claudeSaved(access, body);
  return new Response(null, { status: 204 });
}

/** POST /session/limit-passed: a limit/passed message, as the githost-session-moved consumer passes it on. */
async function postLimitPassed(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isLimitPassedMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A limit/passed message",
    });
  await SessionOps.limitPassed(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /session/key-given: a key/given message, as the githost-session-moved consumer passes it on. */
async function postKeyGiven(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isKeyGivenMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A key/given message",
    });
  await SessionOps.keyGiven(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /session/key-declined: a key/declined message, as the githost-session-moved consumer passes it on. */
async function postKeyDeclined(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isKeyDeclinedMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A key/declined message",
    });
  await SessionOps.keyDeclined(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /session/runner-key: a runner/key message, as the githost-session-moved consumer passes it on. */
async function postRunnerKey(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isRunnerKeyMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/key message",
    });
  await SessionOps.runnerKey(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /session/mod: a mod's start, answered as {key, session, why}. */
async function postMod(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isModStartMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A mod-start message",
    });
  return Response.json(await SessionOps.startByMod(access, body, Date.now()));
}

/** POST /session/program: a program's lead started for the person who pressed Start. */
async function postProgram(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const person = ProposalLead.presserOf(access);
  const start = SessionOps.parseProgramStart(
    await AccountOps.readJson(request),
    (cause) => ProposalLead.pressOf(cause, person),
  );
  return Response.json(
    await SessionOps.startByProgram(
      // What it changes joins the press's act (AuditActs.byCaller).
      { ...access, press: start.cause },
      person,
      start,
      Date.now(),
    ),
  );
}

/** POST /session/assign: an assignment's start, answered as {key, session, why}. */
async function postAssign(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isAssignStartMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "An assign-start message",
    });
  return Response.json(
    await SessionOps.startByAssign(access, body, Date.now()),
  );
}

/** POST /session/first: a message's start of an agent that has never been at work, answered as {key, session, why}. */
async function postFirst(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isMessageStartMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A message-start message",
    });
  return Response.json(
    await SessionOps.startByMessage(access, body, Date.now()),
  );
}

/** POST /session/asked: a start by hand that waited, tried again, answered as {key, session, why}. */
async function postAsked(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!Inbound.isAskedStartMessage(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "An asked-start message",
    });
  return Response.json(await SessionOps.startAsked(access, body, Date.now()));
}

/** POST /session/wake-check. */
async function postWakeCheck(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseWakeCheckBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(await SessionOps.wakeCheck(access, body, Date.now()));
}

/** POST /session/covered. */
async function postCovered(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseCoveredBody(await AccountOps.readJson(request));
  return AccountOps.json(await SessionOps.covered(access, body));
}

/** POST /session/heard. */
async function postHeard(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseHeardBody(await AccountOps.readJson(request));
  if (body.gaveUp === true) SessionOps.neverTook(access, body.at, Date.now());
  else SessionOps.sessionHeard(access, body);
  return new Response(null, { status: 204 });
}

/** PUT /session/listed, at the owner. */
async function putListed(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = SessionOps.parseListedBody(await AccountOps.readJson(request));
  SessionOps.putListed(access, body, Date.now());
  return new Response(null, { status: 204 });
}

export {
  codespaceRelay,
  getById,
  deleteSession,
  deleteStop,
  machine,
  postMachineWake,
  getCodespace,
  postCodespaceTunnel,
  postCodespaceStart,
  postCodespaceStop,
  getList,
  getReach,
  getSession,
  getEnds,
  postLimited,
  getModel,
  getRunsOn,
  getRan,
  getStartOf,
  putModel,
  getToken,
  postCovered,
  postHeard,
  postAssign,
  postAsked,
  postFirst,
  postProgram,
  postMod,
  postDisk,
  postMachineState,
  postRemove,
  postRemoved,
  postBack,
  postStands,
  postClaudeSaved,
  postLimitPassed,
  postKeyDeclined,
  postKeyGiven,
  postRunnerKey,
  postMoved,
  postSession,
  postWake,
  postWakeCheck,
  putGoal,
  putListed,
  putMachineAsk,
  putRole,
  putStop,
};
