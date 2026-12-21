// Letting a person's browser into an app running in an agent's machine, at the app's own address on
// another domain (program#474; auth's port.ts says how the pieces meet). That address knows nobody, so it
// sends the browser to `/-/port`, which does: the viewer's Account mints a code for that one port and
// browser, and the browser goes back with it. The address is built here from what `at` names, never taken
// from the request, so this page can't be made to send anybody, or a code, anywhere else.
//
// Bounds, in subrequests: 3 for the page (the agent's machine; its name, when there's a page to show; the
// code), 1 for a wake.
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

/** Where the browser stands with that machine. */
export type PortStanding =
  /** It's up: on to the app, at this address. */
  | { readonly kind: "go"; readonly to: string }
  /** `failed`: its last start didn't work. */
  | {
      readonly kind: "asleep";
      readonly agent: string;
      readonly failed: boolean;
    }
  | { readonly kind: "waking"; readonly agent: string }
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
  const { agentId } = asked.at;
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
      s.budget.spend("auth codespace");
      const { machine } = await SessionClient.getCodespace(access, {
        accountId: agentId,
      });
      if (machine.state !== "Available" || sent) {
        // An agent's id is never an account's: it's named among agents (directory's namedByIds).
        s.budget.spend("directory names by id");
        const agent =
          (await namedByIds(await s.directory(), [agentId])).agents.get(agentId)
            ?.login ?? "";
        return machine.state === "Starting" || machine.state === "Queued"
          ? { kind: "waking", agent }
          : { kind: "asleep", agent, failed: machine.state === "Failed" };
      }
      s.budget.spend("auth port code");
      const code = await PortClient.mintCode(
        access,
        { accountId },
        { ...asked.at, session, state: asked.state, path: asked.path },
      );
      const to = new URL("/.githost/open", appOrigin(asked.at, apps));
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

/** Wake the machine, its agent left asleep, for one who may open it: auth's `POST /machine/wake`. */
export async function wakeFor(s: Services, at: AppAddress): Promise<void> {
  const env = await s.env();
  await s.withSeal(async (on) => {
    s.budget.spend("auth machine wake");
    await SessionClient.wakeMachine(
      { AccountDomain: env.AccountDomain, token: on ?? undefined },
      { accountId: at.agentId },
    );
  });
}
