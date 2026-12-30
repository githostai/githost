// The runner aspect's routes (backend-routing), at an owner's object: its runners, a runner's
// credential to its seal, and the pick for an agent's session.
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as Credential from "../credential/credential.ts";
import * as RunnerList from "../release/runner-list.ts";
import * as StartSecretsOps from "./start-secrets-ops.ts";
import * as RunnerOps from "./runner-ops.ts";

/** GET /runners: the account's runners. */
async function getRunners(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await RunnerOps.listRunners(access, Date.now()));
}

/** GET /runners/:id: one runner. */
async function getRunner(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  return AccountOps.json(await RunnerOps.getRunner(access, id));
}

/** PATCH /runners/:id `{name}`: call a computer something else on githost. */
async function patchRunner(
  access: Account.ContextAccess,
  id: string,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const name = RunnerOps.parseName(
    AccountOps.isRecord(body) ? body["name"] : undefined,
  );
  return AccountOps.json(
    await RunnerOps.renameRunner(access, id, name, Date.now()),
  );
}

/** POST /runners/:id/update: have a computer update its githost-runner. Nothing in the request says to what. */
async function postUpdate(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  await RunnerOps.updateRunner(access, id, Date.now());
  return new Response(null, { status: 204 });
}

/** PUT /runners/:id/keep-updated {on}: whether a computer keeps its githost-runner up to date by itself. */
async function putKeepUpdated(
  access: Account.ContextAccess,
  id: string,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const on = AccountOps.isRecord(body) ? body["on"] : undefined;
  if (typeof on !== "boolean")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "{on}: true or false",
    });
  await RunnerOps.keepUpdated(access, id, on, Date.now());
  return new Response(null, { status: 204 });
}

/** DELETE /runners/:id: remove a runner. */
async function deleteRunner(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  await RunnerOps.removeRunner(access, id, Date.now());
  return new Response(null, { status: 204 });
}

/** GET /runners/:id/allowed: who may start agents on a computer. */
async function getAllowed(
  access: Account.ContextAccess,
  id: string,
): Promise<Response> {
  return AccountOps.json(await RunnerOps.listAllowed(access, id));
}

/** GET /runners/:id/takes/:accountId: whether they may start agents on it. */
function getTakes(
  access: Account.ContextAccess,
  id: string,
  accountId: string,
): Response {
  return AccountOps.json(RunnerOps.takes(access, id, Number(accountId)));
}

/** PUT or DELETE /runners/:id/allowed/:accountId: add to a computer's list, or take off it. */
async function changeAllowed(
  access: Account.ContextAccess,
  id: string,
  accountId: string,
  change: "added" | "removed",
): Promise<Response> {
  const allowedId = Number(accountId);
  if (!/^[1-9]\d{0,15}$/.test(accountId) || !AccountOps.isId(allowedId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return AccountOps.json(
    await RunnerOps.changeAllowed(access, id, allowedId, change, Date.now()),
  );
}

/**
 * POST /runners/ended `{runnerId, tokenId, endsAt}`: the person auth acts for (`S(auth, runners-end)`)
 * says the token they added computer `runnerId` with ends at `endsAt` (RunnerOps.applyEnd). 204.
 */
async function postEnded(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller } = access;
  const by =
    caller.kind === "claims" &&
    caller.opened.iss === "auth" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === "runners-end" &&
    caller.opened.claims.acting.kind === "for"
      ? caller.opened.claims.acting.id
      : undefined;
  if (by === undefined)
    throw new HttpError({ status: 403, message: "Forbidden" });
  const body = await AccountOps.readJson(request);
  if (!AccountOps.isRecord(body))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "Expected an object",
    });
  const { runnerId, tokenId, endsAt } = body;
  if (
    typeof runnerId !== "string" ||
    typeof tokenId !== "string" ||
    typeof endsAt !== "number" ||
    !Number.isSafeInteger(endsAt)
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "{runnerId, tokenId, endsAt}: two ids and a time in ms",
    });
  RunnerOps.applyEnd(
    access.context,
    by,
    { runnerId, tokenId, endsAt },
    Date.now(),
  );
  return new Response(null, { status: 204 });
}

/**
 * POST /runners/adder-gone `{at}`, at an organization: the person auth acts for (`S(auth,
 * runners-adder-gone)`) may no longer add a computer here, as of `at`, so those they added end, on this
 * object's queue (RunnerOps.adderGone). 204.
 */
async function postAdderGone(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller } = access;
  const memberId =
    caller.kind === "claims" &&
    caller.opened.iss === "auth" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === "runners-adder-gone" &&
    caller.opened.claims.acting.kind === "for"
      ? caller.opened.claims.acting.id
      : undefined;
  if (memberId === undefined)
    throw new HttpError({ status: 403, message: "Forbidden" });
  const body = await AccountOps.readJson(request);
  const at = AccountOps.isRecord(body) ? body["at"] : undefined;
  if (typeof at !== "number" || !Number.isSafeInteger(at))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "{at}: a time in ms",
    });
  RunnerOps.adderGone(access.context, memberId, { at });
  return new Response(null, { status: 204 });
}

/** POST /runner/verify: the bearer, a runner's credential, to its seal. */
async function postVerify(access: Account.ContextAccess): Promise<Response> {
  if (access.caller.kind !== "raw")
    throw new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });
  return AccountOps.json(
    await RunnerOps.verifyRunner(access, access.caller.credential, Date.now()),
  );
}

/** POST /runner/leave: the bearer, a runner's credential, removes its own runner. */
async function postLeave(access: Account.ContextAccess): Promise<Response> {
  if (access.caller.kind !== "raw")
    throw new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });
  await RunnerOps.leaveRunner(access, access.caller.credential, Date.now());
  return new Response(null, { status: 204 });
}

/**
 * POST /runner/next-version {version, target}: the bearer, a runner's credential, asks which githost-runner its computer
 * may update to by itself. 204: none. Anything else in the body is refused, a computer's id above all: the credential
 * says which computer it is.
 */
async function postNextVersion(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  if (access.caller.kind !== "raw")
    throw new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });
  const body = await AccountOps.readJson(request);
  const { version, target, ...rest } = AccountOps.isRecord(body) ? body : {};
  if (
    typeof version !== "string" ||
    version.length > 64 ||
    !RunnerList.isTarget(target) ||
    Object.keys(rest).length > 0
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "{version, target}: the githost-runner it runs and its archive's target, and nothing else",
    });
  const offer = await RunnerOps.nextVersion(
    access,
    access.caller.credential,
    { version, target },
    Date.now(),
  );
  return offer === undefined
    ? new Response(null, { status: 204 })
    : AccountOps.json(offer);
}

/** POST /runner/link: a runner/link message, as the githost-session-moved consumer passes it on. */
async function postLink(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (
    !Inbound.isRunnerLinkMessage(body) ||
    body.ownerId !== access.context.entity.accountId
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/link message for this account",
    });
  await RunnerOps.linkRunner(access, body);
  return new Response(null, { status: 204 });
}

/** POST /runner/said: a runner/said message, as the githost-session-moved consumer passes it on. */
async function postSaid(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (
    !Inbound.isRunnerSaidMessage(body) ||
    body.ownerId !== access.context.entity.accountId
  )
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "A runner/said message for this account",
    });
  RunnerOps.runnerSaid(access, body);
  return new Response(null, { status: 204 });
}

/** POST /runner/container: the engine's claim for an agent's container, to its runner's seal. */
async function postContainer(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await RunnerOps.verifyContainer(access, Date.now()));
}

/** POST /runner/start-secrets: what the engine's container's start gets codespace secrets by. */
async function postStartSecrets(
  access: Account.ContextAccess,
): Promise<Response> {
  return AccountOps.json(await StartSecretsOps.startSecrets(access));
}

/** POST /runners/pick: the runner an owned agent's session goes to. */
async function postPick(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = RunnerOps.parsePickBody(await AccountOps.readJson(request));
  return AccountOps.json(await RunnerOps.pickRunner(access, body, Date.now()));
}

export {
  postEnded,
  postAdderGone,
  changeAllowed,
  getAllowed,
  getTakes,
  deleteRunner,
  patchRunner,
  getRunner,
  getRunners,
  postContainer,
  postLeave,
  postLink,
  postSaid,
  postStartSecrets,
  postPick,
  postVerify,
  postUpdate,
  putKeepUpdated,
  postNextVersion,
};
