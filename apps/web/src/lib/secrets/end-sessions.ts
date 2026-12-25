// Ends the sessions of several agents that may still have a deleted secret, in one press (githost#902): a reader who had
// just deleted one ended five, page by page, in three minutes. Each is ended as its own page's End session does, and auth
// decides who may, for each. The agent isn't stopped: the next message wakes it, without the secret.
//
// Bounds, in subrequests: the agents by login (1), then 1 for each, at most END_MOST.
import * as SessionClient from "@githost/auth/session-client";
import { agentsByLogins } from "@githost/directory/read";
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import { onAccount } from "../account/profile";
import type { Services } from "../services/request";

/** How many one press ends: each is a call of its own to that agent's object, so the number is fixed. */
export const END_MOST = 10;

export interface Ended {
  /** How many are ending now, or had no session any more. */
  readonly ended: number;
  /** Those that weren't, as owner/name: each one's own page says why. */
  readonly not: readonly string[];
}

export async function endSessions(
  s: Services,
  logins: readonly string[],
): Promise<Ended> {
  const asked = [...new Set(logins)].slice(0, END_MOST);
  if (asked.length === 0) return { ended: 0, not: [] };
  s.budget.spend("directory agents by login");
  const named = await agentsByLogins(await s.directory(), asked);
  const not = await Promise.all(
    asked.map(async (login) => {
      const agent = named.get(login.toLowerCase());
      if (agent === undefined) return [login];
      try {
        await onAccount(s, "auth stop session", (a) =>
          SessionClient.stopSession(a, { accountId: agent.id }),
        );
        return [];
      } catch (e) {
        if (e instanceof HttpError && e.type === "no-session") return [];
        // The others are ending all the same, so one that failed, however it did, is said beside them.
        console.error(failureLine("secrets: end an agent's session", e));
        return [login];
      }
    }),
  );
  return { ended: asked.length - not.flat().length, not: not.flat() };
}
