// The machine aspect's routes (backend-routing): an agent's session on a person's own machine, begun
// and ended by the agent itself from githost's plugin, and at the person's object their machines and
// answers for what leaves them.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as OnMachineOps from "../session/on-machine-ops.ts";
import * as MachineOps from "./machine-ops.ts";

/** POST /session/machine. */
async function postBegin(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = MachineOps.parseBeginBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await OnMachineOps.beginOnMachine(access, body, Date.now()),
  );
}

/** POST /session/machine/back. */
async function postBack(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = MachineOps.parseBackBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await OnMachineOps.backOnMachine(access, body, Date.now()),
  );
}

/** POST /session/machine/end. */
async function postEnd(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = MachineOps.parseEndBody(await AccountOps.readJson(request));
  OnMachineOps.endOnMachine(access, body, Date.now());
  return new Response(null, { status: 204 });
}

/** POST /machines/ask. */
async function postAsk(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = MachineOps.parseAskBody(await AccountOps.readJson(request));
  return AccountOps.json(MachineOps.askMachine(access, body, Date.now()));
}

/** GET /machines. */
function getMachines(access: Account.ContextAccess): Response {
  return AccountOps.json(MachineOps.listMachines(access));
}

/** PUT /machines/:id. */
async function putAnswer(
  access: Account.ContextAccess,
  machineId: string,
  request: Request,
): Promise<Response> {
  const body = MachineOps.parseAnswerBody(await AccountOps.readJson(request));
  return AccountOps.json(
    MachineOps.answerMachine(access, machineId, body, Date.now()),
  );
}

/** PATCH /machines/:id. */
async function patchMachine(
  access: Account.ContextAccess,
  machineId: string,
  request: Request,
): Promise<Response> {
  const name = MachineOps.parseNameBody(await AccountOps.readJson(request));
  return AccountOps.json(
    MachineOps.renameMachine(access, machineId, name, Date.now()),
  );
}

/** DELETE /machines/:id. */
function deleteMachine(
  access: Account.ContextAccess,
  machineId: string,
): Response {
  MachineOps.removeMachine(access, machineId, Date.now());
  return new Response(null, { status: 204 });
}

/** GET /machine-choices. */
async function getChoices(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await MachineOps.listChoices(access));
}

/** PUT /machine-choices/:id. */
async function putChoice(
  access: Account.ContextAccess,
  machineId: string,
  request: Request,
): Promise<Response> {
  const body = MachineOps.parseChoiceBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await MachineOps.setChoice(access, machineId, body, Date.now()),
  );
}

export {
  deleteMachine,
  getChoices,
  getMachines,
  patchMachine,
  postAsk,
  postBack,
  postBegin,
  postEnd,
  putAnswer,
  putChoice,
};
