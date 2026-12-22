// Letting a person's browser into an app running in a machine (an agent's, or a codespace of their own), at the
// app's own address on another domain (program#474; auth's port.ts says how the pieces meet). That address knows nobody, so it
// sends the browser to `/-/port`, which does: the viewer's Account mints a code for that one port and
// browser, and the browser goes back with it. The address is built here from what `at` names, never taken
// from the request, so this page can't be made to send anybody, or a code, anywhere else.
//
// Bounds, in subrequests: 3 for the page (the agent's machine; its name, when there's a page to show; the
// code), 2 for a codespace of the viewer's own (it, and the code), 1 for a wake.
import type { AccountAccess } from "@githost/auth/client";
import * as Codespace from "@githost/auth/codespace";
import * as CodespaceClient from "@githost/auth/codespace-client";
import * as PortClient from "@githost/auth/port-client";
import * as SessionClient from "@githost/auth/session-client";
import { namedByIds } from "@githost/directory/read";
import {
  type AppAddress,
  appOrigin,
  parseAppLabel,
  appsApart,
} from "@githost/lib/app-address";
import { HttpError } from "@githost/lib/http-error";
import type { MachineState } from "@githost/lib/machine-state";
import type { Services } from "./services/request";

/** What the app's address asked: which port, for which browser, and where in the app it was going. */
export interface PortAsked {
  readonly at: AppAddress;
  /** The SHA-256, hex, of what that browser's cookie there holds. */
  readonly state: string;
  readonly path: string;
}

/** What the address said in the query; undefined for anything it wouldn't have. */
export function askedOf(q: URLSearchParams): PortAsked | undefined {
  const at = parseAppLabel(q.get("at") ?? "");
  const state = q.get("state") ?? "";
  if (at === undefined || !/^[0-9a-f]{64}$/.test(state)) return undefined;
  return { at, state, path: q.get("to") ?? "/" };
}

/** Whose machine it is, as the page names it: an agent's by its login, or a codespace of the viewer's own. */
export type PortMachine =
  | { readonly agent: string }
  | { readonly codespace: string; readonly displayName: string };

/** Where the browser stands with that machine. */
export type PortStanding =
  /** It's up: on to the app, at this address. */
  | { readonly kind: "go"; readonly to: string }
  /** `failed`: its last start didn't work. */
  | {
      readonly kind: "asleep";
      readonly machine: PortMachine;
      readonly failed: boolean;
    }
  | { readonly kind: "waking"; readonly machine: PortMachine }
  /** Gone, never there, or somebody else's: one answer, so it doesn't say which. */
  | { readonly kind: "none" }
  /** A session a token opened: only one the person signed in to opens an app. */
  | { readonly kind: "sign-in" };

/**
 * `sent`: the app's address found the machine down, so the browser isn't sent straight back there, or the
 * two could go round.
 */
export async function standingOf(
  s: Services,
  session: string,
  asked: PortAsked,
  sent: boolean,
): Promise<PortStanding> {
  const { at } = asked;
  const env = await s.env();
  const apps = appsApart(env.APPS_DOMAIN, env.PUBLIC_ORIGIN);
  if (apps === "" || s.viewerId === null) return { kind: "none" };
  const accountId = s.viewerId;
  try {
    return await s.withSeal(async (on) => {
      const access = {
        AccountDomain: env.AccountDomain,
        token: on ?? undefined,
      };
      const { state, machine } = await machineOf(s, access, at, accountId);
      if (state !== "Available" || sent)
        return state === "Starting" || state === "Queued"
          ? { kind: "waking", machine: await machine() }
          : {
              kind: "asleep",
              machine: await machine(),
              failed: state === "Failed",
            };
      s.budget.spend("auth port code");
      const code = await PortClient.mintCode(
        access,
        { accountId },
        { ...at, session, state: asked.state, path: asked.path },
      );
      const to = new URL("/.githost/open", appOrigin(at, apps));
      to.searchParams.set("code", code);
      return { kind: "go", to: to.href };
    });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (error.type === "sign-in-required") return { kind: "sign-in" };
    if (error.status === 404 || error.status === 403) return { kind: "none" };
    throw error;
  }
}

/**
 * The machine's state, and how the page names it, asked for only when there's a page to show. An agent's is read
 * at the agent; a codespace of the viewer's own at the viewer, where anyone else's isn't: 404.
 */
async function machineOf(
  s: Services,
  access: AccountAccess,
  at: AppAddress,
  viewerId: number,
): Promise<{
  readonly state: MachineState;
  readonly machine: () => Promise<PortMachine>;
}> {
  if ("codespace" in at) {
    s.budget.spend("auth codespace");
    const own = await CodespaceClient.get(
      access,
      { accountId: viewerId },
      at.codespace,
    );
    // Its page lets nobody in once their access to its repository has ended, or while it's locked, and neither
    // does this.
    if (Codespace.shutBy(own) !== undefined)
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
    return {
      state: own.state,
      machine: () =>
        Promise.resolve({ codespace: own.name, displayName: own.displayName }),
    };
  }
  const { agentId } = at;
  s.budget.spend("auth codespace");
  const { machine } = await SessionClient.getCodespace(access, {
    accountId: agentId,
  });
  return {
    state: machine.state,
    machine: async () => {
      // An agent's id is never an account's: it's named among agents (directory's namedByIds).
      s.budget.spend("directory names by id");
      const agent =
        (await namedByIds(await s.directory(), [agentId])).agents.get(agentId)
          ?.login ?? "";
      return { agent };
    },
  };
}

/**
 * Wake the machine for one who may open it: an agent's, its agent left asleep (auth's `POST /machine/wake`), or a
 * codespace of their own (`POST /codespaces/start`).
 */
export async function wakeFor(s: Services, at: AppAddress): Promise<void> {
  const env = await s.env();
  const viewerId = s.viewerId;
  await s.withSeal(async (on) => {
    const access = { AccountDomain: env.AccountDomain, token: on ?? undefined };
    if ("codespace" in at) {
      if (viewerId === null) return;
      s.budget.spend("auth codespaces act");
      await CodespaceClient.act(access, { accountId: viewerId }, "start", [
        at.codespace,
      ]);
      return;
    }
    s.budget.spend("auth machine wake");
    await SessionClient.wakeMachine(access, { accountId: at.agentId });
  });
}
