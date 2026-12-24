// A person's own computers that their agents connected from through githost's plugin, and their
// answer for whether those agents' transcripts come to githost (auth's machine aspect, on the
// viewer's own Account with their seal: nobody else is answered).
//
// Bounds, in subrequests: readMachine 1 (the Account's list); listMachines 1; answerMachine 1; renameMachine 1; removeMachine 1;
// chooseForAgent 2 (the directory, then the agent's Account).
import * as MachineClient from "@githost/auth/machine-client";
import { HttpError } from "@githost/lib/http-error";
import type * as Machine from "@githost/auth/machine";
import type { Services } from "../services/request";
import { viewerRef } from "./read";
import { agentNamed, onAccount } from "./sessions";

/** One of the viewer's computers by its id, or null when they have none by it. */
export async function readMachine(
  s: Services,
  id: string,
): Promise<Machine.Val | null> {
  const list = await s.withSeal(async (on) => {
    s.budget.spend("auth machines");
    return MachineClient.listMachines(
      { AccountDomain: (await s.env()).AccountDomain, token: on ?? undefined },
      viewerRef(s),
    );
  });
  return list.machines.find((m) => m.machineId === id) ?? null;
}

/** Every computer of the viewer's, in auth's order; none for a stranger. */
export async function listMachines(
  s: Services,
): Promise<readonly Machine.Val[]> {
  if (s.viewerId === null) return [];
  const list = await s.withSeal(async (on) => {
    s.budget.spend("auth machines");
    return MachineClient.listMachines(
      { AccountDomain: (await s.env()).AccountDomain, token: on ?? undefined },
      viewerRef(s),
    );
  });
  return list.machines;
}

/**
 * The viewer's answer for a computer's transcripts, and with a yes whether earlier conversations, and the
 * pictures looked at and what subagents do from then on, go too; null when it isn't one of theirs (auth's 404).
 */
export async function answerMachine(
  s: Services,
  id: string,
  answer: "githost" | "machine",
  earlier: boolean,
  pictures: boolean,
  subagents: boolean,
): Promise<Machine.Val | null> {
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("auth machine answer");
      return MachineClient.answerMachine(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        viewerRef(s),
        id,
        { answer, earlier, pictures, subagents },
      );
    });
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

/** One of the viewer's computers by the name they gave it, or why not; null when it isn't one of theirs. */
export async function renameMachine(
  s: Services,
  id: string,
  name: string,
): Promise<Machine.Val | { readonly wrong: string } | null> {
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("auth machine rename");
      return MachineClient.renameMachine(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        viewerRef(s),
        id,
        name,
      );
    });
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    if (e instanceof HttpError && e.status === 422) return { wrong: e.message };
    throw e;
  }
}

/** One of the viewer's computers off their list, their answer with it; false when it isn't one of theirs. */
export async function removeMachine(s: Services, id: string): Promise<boolean> {
  try {
    await s.withSeal(async (on) => {
      s.budget.spend("auth machine remove");
      await MachineClient.removeMachine(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        viewerRef(s),
        id,
      );
    });
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return false;
    throw e;
  }
}

/**
 * The viewer's choice for agent `login` alone on one of their computers, in place of their answer for
 * the computer; null follows the computer's again. Null where auth says no (404): its sessions never ran
 * there, or it isn't the viewer's computer.
 */
export async function chooseForAgent(
  s: Services,
  login: string,
  machineId: string,
  answer: "githost" | "machine" | null,
  earlier: boolean,
  pictures: boolean,
  subagents: boolean,
): Promise<Machine.Choice | null> {
  const agent = await agentNamed(s, login);
  try {
    return await onAccount(s, "auth machine choice", (a) =>
      MachineClient.setChoice(a, { accountId: agent.id }, machineId, {
        answer,
        earlier,
        pictures,
        subagents,
      }),
    );
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}
