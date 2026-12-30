// The runner aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import type * as Inbound from "@githost/lib/inbound";
import * as Client from "../client.ts";
import { segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import type * as Runner from "./runner.ts";
import type { Older } from "@githost/lib/older";

/** A runner as an account on the release before answers it: without the version it has (githost#1177). */
type Before = Older<Runner.View, "version">;

const filled = (runner: Before): Runner.View => ({
  ...runner,
  version: runner.version ?? null,
});

/** `GET /runners`: the account's runners. */
async function listRunners(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Runner.List> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/runners",
    null,
  );
  const list = await response.json<
    Omit<Runner.List, "runners" | "removed"> & {
      readonly runners: readonly Before[];
      readonly removed: readonly Before[];
    }
  >();
  return {
    ...list,
    runners: list.runners.map(filled),
    removed: list.removed.map(filled),
  };
}

/** `GET /runners/:id`: one runner. */
async function getRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<Runner.Detail> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/runners/" + segment(id),
    null,
  );
  const runner =
    await response.json<Older<Runner.Detail, "version" | "keepUpdated">>();
  return {
    ...runner,
    version: runner.version ?? null,
    keepUpdated: runner.keepUpdated ?? null,
  };
}

/**
 * `POST /runners/ended`: the token a person added computer `runnerId` with ends at `endsAt` (their own
 * object's runners-end, `S(auth, runners-end)` acting for them).
 */
async function ended(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Runner.EndBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/runners/ended", {
    json: body,
  });
}

/**
 * `POST /runners/adder-gone`, at an organization: the person auth acts for (`S(auth,
 * runners-adder-gone)`) may no longer add a computer there, so those they added end.
 */
async function adderGone(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Runner.AdderGoneBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/runners/adder-gone", {
    json: body,
  });
}

/** `PATCH /runners/:id`: give a computer a name of its owner's own. 422 for one that's taken, or no name. */
async function renameRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  name: string,
): Promise<Runner.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "PATCH",
    "/runners/" + segment(id),
    { json: { name } },
  );
  return filled(await response.json<Before>());
}

/** `POST /runners/:id/update`: whoever added a computer has it update its githost-runner. 409 where it can't now. */
async function updateRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "POST",
    "/runners/" + segment(id) + "/update",
    null,
  );
}

/** `PUT /runners/:id/keep-updated`: whether a computer keeps its githost-runner up to date by itself. */
async function keepUpdated(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  on: boolean,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "PUT",
    "/runners/" + segment(id) + "/keep-updated",
    { json: { on } },
  );
}

/** `DELETE /runners/:id`: remove a runner. */
async function removeRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/runners/" + segment(id),
    null,
  );
}

/** `GET /runners/:id/allowed`: who may start agents on a computer. */
async function listAllowed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<Runner.AllowedList> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/runners/" + segment(id) + "/allowed",
    null,
  );
  return response.json<Runner.AllowedList>();
}

/** `GET /runners/:id/takes/:accountId`: whether they may start agents on it (auth `session`, for an agent there). */
async function takes(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  accountId: number,
): Promise<Runner.Takes> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/runners/" + segment(id) + "/takes/" + String(accountId),
    null,
  );
  return response.json<Runner.Takes>();
}

/** `PUT` or `DELETE /runners/:id/allowed/:accountId`: add to a computer's list, or take off it. */
async function changeAllowed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
  allowedId: number,
  change: "added" | "removed",
): Promise<Runner.AllowedList> {
  const response = await Client.callAccount(
    access,
    ref,
    change === "added" ? "PUT" : "DELETE",
    "/runners/" + segment(id) + "/allowed/" + String(allowedId),
    null,
  );
  return response.json<Runner.AllowedList>();
}

/** `POST /runner/verify`: a runner credential (`access.token`) to runner claims. */
async function verifyRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Runner.Verified> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/runner/verify",
    null,
  );
  return response.json<Runner.Verified>();
}

/** `POST /runner/leave`: the runner's credential (`access.token`) removes its own runner. */
async function leaveRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/runner/leave", null);
}

/**
 * `POST /runner/next-version`: the githost-runner the computer whose credential this is (`access.token`) may update to
 * by itself; undefined where there's none. `asks` is as the computer sent it, for auth to refuse.
 */
async function nextVersion(
  access: Client.AccountAccess,
  ref: Account.Ref,
  asks: Readonly<Record<string, unknown>>,
): Promise<Runner.Offer | undefined> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/runner/next-version",
    { json: asks },
  );
  return response.status === 204
    ? undefined
    : await response.json<Runner.Offer>();
}

/** `POST /runner/link`: a computer's socket opened or closed (auth `runner-queue/moved`). */
async function linkRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RunnerLinkMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/runner/link", { json: body });
}

/** `POST /runner/said`: what a computer says of itself changed (auth `runner-queue/moved`). */
async function runnerSaid(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Inbound.RunnerSaidMessage,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/runner/said", { json: body });
}

/** `POST /runner/container`: the engine's claim for a container (`access.token`) to runner claims. */
async function verifyContainer(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Runner.Verified> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/runner/container",
    null,
  );
  return response.json<Runner.Verified>();
}

/** `POST /runner/start-secrets`: what the engine's container (`access.token`) start gets codespace secrets by. */
async function startSecrets(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Runner.StartSecrets> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/runner/start-secrets",
    null,
  );
  return response.json<Runner.StartSecrets>();
}

/** `POST /runners/pick`: choose a runner for an agent's session (auth `session`). */
async function pickRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Runner.PickBody,
): Promise<Runner.Picked> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/runners/pick",
    { json: body },
  );
  return response.json<Runner.Picked>();
}

export {
  ended,
  adderGone,
  changeAllowed,
  listAllowed,
  takes,
  listRunners,
  getRunner,
  removeRunner,
  renameRunner,
  updateRunner,
  keepUpdated,
  linkRunner,
  runnerSaid,
  verifyRunner,
  leaveRunner,
  nextVersion,
  verifyContainer,
  startSecrets,
  pickRunner,
};
