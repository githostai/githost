// The machine aspect's typed client (backend-client): one function per route in routes.ts, each one
// subrequest. The caller passes the credential the route accepts as `access.token`.
import * as Client from "../client.ts";
import { segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import type { Older } from "@githost/lib/older";
import type * as Machine from "./machine.ts";

/** A machine as an Account answers it that still runs release 60: it knows no name but the computer's own. */
type OlderVal = Older<Machine.Val, "callsItself">;
const valIn = (m: OlderVal): Machine.Val => ({
  ...m,
  callsItself: m.callsItself ?? null,
});

/** `POST /session/machine`: the agent itself, as a session starts on a machine (githost's plugin). */
async function beginOnMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Machine.BeginBody,
): Promise<Machine.Begun> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/machine",
    {
      json: body,
    },
  );
  return response.json<Machine.Begun>();
}

/**
 * `POST /session/machine/back`: the agent itself, in a window it was moved from, beginning there again
 * only where nothing else holds it (githost#725).
 */
async function backOnMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Machine.BackBody,
): Promise<Machine.Back> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/machine/back",
    { json: body },
  );
  return response.json<Machine.Back>();
}

/** `POST /session/machine/end`: the agent itself, as its session on a machine ends or goes away. */
async function endOnMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Machine.EndBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/session/machine/end", {
    json: body,
  });
}

/** `POST /machines/ask`, at the person's object: one of their agents connected from a machine. */
async function askMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Machine.AskBody,
): Promise<Machine.Asked> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/machines/ask",
    {
      json: body,
    },
  );
  return response.json<Machine.Asked>();
}

/** `GET /machines`: the person's machines, those waiting for their answer first. */
async function listMachines(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Machine.List> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/machines",
    null,
  );
  const { machines } = await response.json<{
    readonly machines: readonly OlderVal[];
  }>();
  return { machines: machines.map(valIn) };
}

/** `PUT /machines/:id`: the person's answer for a machine's transcripts. */
async function answerMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  machineId: string,
  body: Machine.AnswerBody,
): Promise<Machine.Val> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/machines/" + segment(machineId),
    { json: body },
  );
  return valIn(await response.json<OlderVal>());
}

/** `PATCH /machines/:id`: what the person calls a machine. */
async function renameMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  machineId: string,
  name: string,
): Promise<Machine.Val> {
  const response = await Client.callAccount(
    access,
    ref,
    "PATCH",
    "/machines/" + segment(machineId),
    { json: { name } },
  );
  return valIn(await response.json<OlderVal>());
}

/** `DELETE /machines/:id`: the person takes a machine, and their answer for it, off their list. */
async function removeMachine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  machineId: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/machines/" + segment(machineId),
    null,
  );
}

/** `GET /machine-choices`, at an agent's object: the machines the caller answers for there. */
async function listChoices(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Machine.Choices> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/machine-choices",
    null,
  );
  return response.json<Machine.Choices>();
}

/** `PUT /machine-choices/:id`, at an agent's object: the caller's answer for this agent alone. */
async function setChoice(
  access: Client.AccountAccess,
  ref: Account.Ref,
  machineId: string,
  body: Machine.ChoiceBody,
): Promise<Machine.Choice> {
  const response = await Client.callAccount(
    access,
    ref,
    "PUT",
    "/machine-choices/" + segment(machineId),
    { json: body },
  );
  return response.json<Machine.Choice>();
}

export {
  answerMachine,
  askMachine,
  backOnMachine,
  beginOnMachine,
  endOnMachine,
  listChoices,
  listMachines,
  removeMachine,
  renameMachine,
  setChoice,
};
