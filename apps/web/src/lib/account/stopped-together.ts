// An agent stopped with everyone under it, or all of a person's own agents (githost#428): how many it
// would stop, how one stands, and the two acts. The agent it began at, or the person's account, keeps
// the list, so a look is one read of one object however many agents are in it.
//
// Bounds, in subrequests: wouldStop 2 (the directory's count, the owner's list for who's working);
// stoppedTogether 2 (auth, the names of those not reached yet); stopTogether and startTogether 1.
import * as StopWalkClient from "@githost/auth/stop-walk-client";
import { agentsBelow } from "@githost/directory/org-owners";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import { suspensionShape, type Suspension } from "@githost/rest/suspensions";
import type { Services } from "../services/request";

/** Where one begins: an agent, or the person whose agents they all are. */
export interface Top {
  readonly id: number;
  /** Whose agents they are: an agent's owner, or the person. */
  readonly ownerId: number;
}

/** What stopping everyone under a top would reach. */
export interface WouldStop {
  /** The agents under it, whoever owns them. */
  readonly under: number;
  /** How many of them are working now; null where that isn't known of all of them. */
  readonly working: number | null;
}

/** Rows the owner's list is asked for: the most it answers at once. */
const READ = 100;

const onTop = async <T>(
  s: Services,
  what: string,
  act: (access: Parameters<typeof StopWalkClient.getAll>[0]) => Promise<T>,
): Promise<T> =>
  s.withSeal(async (on) => {
    s.budget.spend(what);
    return act({
      AccountDomain: (await s.env()).AccountDomain,
      token: on ?? undefined,
    });
  });

/** How many agents are under an agent, or a person, whoever owns them (1). */
export async function countUnder(s: Services, id: number): Promise<number> {
  s.budget.spend("directory agents below");
  const owners = await agentsBelow(await s.directory(), id);
  return owners.reduce((n, o) => n + o.n, 0);
}

/** What stopping `top` with everyone under it would reach. */
export async function wouldStop(s: Services, top: Top): Promise<WouldStop> {
  const [under, page] = await Promise.all([
    countUnder(s, top.id),
    s
      .withSeal(async (on) => {
        s.budget.spend("tenant agents below");
        return Tenant.listing(
          {
            TenantDomain: (await s.env()).TenantDomain,
            token: on ?? undefined,
          },
          { tenantId: top.ownerId },
          {
            sort: "tree",
            incident: null,
            below: top.id === top.ownerId ? null : top.id,
            ready: false,
            withMe: false,
            creator: null,
            repo: null,
            after: null,
            limit: READ,
          },
        );
      })
      .catch((e: unknown) => {
        if (e instanceof HttpError) return null;
        throw e;
      }),
  ]);
  return {
    under,
    working:
      page === null || page.next !== null ? null : workingIn(page.agents),
  };
}

/** How many of these rows have a session at work: starting, or in a turn. */
export const workingIn = (
  rows: readonly {
    readonly run: { readonly state: string; readonly resting: number | null };
  }[],
): number =>
  rows.filter(
    ({ run }) =>
      run.state === "starting" ||
      (run.state === "running" && run.resting === null),
  ).length;

/**
 * How the last stop of everyone under `id` stands, or their starting again: null when there was none, or
 * the viewer may not stop it. `all`: every agent, not only those there's something to say about.
 */
export async function stoppedTogether(
  s: Services,
  id: number,
  q: { readonly all: boolean; readonly after: number },
): Promise<Suspension | null> {
  try {
    const view = await onTop(s, "auth stopped together", (a) =>
      StopWalkClient.getAll(
        a,
        { accountId: id },
        { which: q.all ? "all" : "open", after: q.after },
      ),
    );
    if (view.agents.some((m) => m.stands === null))
      s.budget.spend("directory names not reached");
    return await suspensionShape(await s.directory(), view);
  } catch (e) {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  }
}

/** Stop `id` with everyone under it: a person's own id, all of theirs. auth decides who may. */
export async function stopTogether(
  s: Services,
  id: number,
  why: string | null,
): Promise<void> {
  await onTop(s, "auth stop together", (a) =>
    StopWalkClient.stopAll(a, { accountId: id }, { why }),
  );
}

/** Start again exactly those it stopped. */
export async function startTogether(s: Services, id: number): Promise<void> {
  await onTop(s, "auth start together", (a) =>
    StopWalkClient.startAll(a, { accountId: id }),
  );
}

/** How many "Start them again" starts: those it stopped, without the ones a stop of their own keeps. */
export const startsAgain = (c: Suspension["counts"]): number =>
  Math.max(0, c.suspended + c.suspending - c.own);
