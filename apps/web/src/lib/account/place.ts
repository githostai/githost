// Where an agent runs, read and kept at its owner's Account. The choices and their words: lib/where.ts.
//
// Bounds, in subrequests: placeOf 1; choosePlace 2 (the directory, then auth).

import * as PlaceClient from "@githost/auth/place-client";
import type * as Place from "@githost/auth/place";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { agentNamed } from "./sessions";

const onOwner = <T>(
  s: Services,
  what: string,
  f: (access: Parameters<typeof PlaceClient.get>[0]) => Promise<T>,
): Promise<T> =>
  s.withSeal(async (on) => {
    s.budget.spend(what);
    return f({
      AccountDomain: (await s.env()).AccountDomain,
      token: on ?? undefined,
    });
  });

/** What's chosen for an agent, and what holds for it; null where it isn't the viewer's to see. */
export async function placeOf(
  s: Services,
  ownerId: number,
  agentId: number,
): Promise<Place.View | null> {
  try {
    return await onOwner(s, "auth place", (a) =>
      PlaceClient.get(a, { accountId: ownerId }, agentId),
    );
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
}

/**
 * Keep a form's choice for the agent `login`; false where it isn't the viewer's to make (auth says), as
 * for someone above it who isn't its owner.
 */
export async function choosePlace(
  s: Services,
  login: string,
  choice: Place.Choice,
): Promise<boolean> {
  const agent = await agentNamed(s, login);
  try {
    await onOwner(s, "auth choose place", (a) =>
      PlaceClient.set(a, { accountId: agent.ownerId }, agent.id, choice),
    );
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.status === 403) return false;
    throw e;
  }
}
