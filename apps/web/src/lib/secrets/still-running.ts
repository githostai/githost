// Which of an organization's agents may still have a secret that's deleted (githost#902): those with a machine of
// githost's running, by the repository it was started for, which is how a start picks a repository's secrets
// (docs/contributing/secrets.md, "A start's secrets don't hang on its goal"). An agent on somebody's own computer is given
// none, and one in a person's codespace isn't among these: it's given its goal's repository's, whichever of the owner's
// repositories the codespace is on, so the page says that in words. A repository's secret that comes from the only
// repository an agent may write in goes to one started for none, so those are said apart. githost keeps no list of who was given what, so
// each is said as what's known of it, and never as "nobody has it".
//
// For whoever may delete the secret (the page asks no sooner) and reads the organization's agents, which its Tenant
// decides: anybody else is led to the pages instead. Calls: 3 at a repository, 2 at an organization, and 1 more once
// it's known when the secret was deleted: for those that were on and are off by now, which somebody may still have to ask
// whether they saved it in a file (githost#1072).
import { failureLine } from "@githost/lib/failure-line";
import * as Tenant from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant";
import type { Services } from "../services/request";
import type { Place } from "./secrets";

export type MachineRow = Pick<
  Tenant.Listing.Listed,
  "accountId" | "login" | "machine" | "createdAt" | "run"
>;

export interface Running {
  /** Agents, as owner/name: with a machine started for this repository. None at an organization's level. */
  readonly here: readonly string[];
  /** At a repository, those started for none that's named; at an organization, all of its agents with a machine running. */
  readonly others: readonly string[];
  /** Of all of those, the ones with no session left to end, and what's said of each: only its machine is still on. */
  readonly over: ReadonlyMap<string, string>;
  /**
   * Those that may have had it whose machine went off since it was deleted. They have it no more, but a file they saved
   * it in comes back as they start.
   */
  readonly off: readonly string[];
  /** There were more machines than one read answers. */
  readonly more: boolean;
}

/** An agent made after a secret was deleted never had it. Two objects' clocks say when, and they may differ a little. */
const CLOCKS_MS = 60_000;
/**
 * How long after its session an agent's machine may still be on. With nobody in it, the engine ends it within 20 minutes;
 * somebody in it keeps it on for up to its longest run, a day (container-life.ts). So one whose "off" never arrived
 * isn't named for good.
 */
const OUTLIVES_MS = 24 * 60 * 60_000;
/** One that failed says so until its agent's next start, on or not, and nobody can be in it. */
const FAILED_MS = 60 * 60_000;
/** The most machines one read answers. */
const MOST = 100;
/**
 * Whether its machine may be up: not one that's off, or waits for a place. One that failed may be, all the same (repo's
 * machine-ops.ts isOff). When its state began isn't used to leave out those started since a secret was deleted: that
 * moves without a start too (a stop called off, a new idle timeout), which would hide one that has it.
 */
const mayBeUp = ({ machine }: MachineRow): boolean =>
  machine !== null &&
  machine.state !== "Shutdown" &&
  machine.state !== "Queued";
/** The same of one whose session has ended. */
const outlives = (r: MachineRow, now: number): boolean =>
  r.machine?.state !== "Failed" || (r.run.since ?? 0) > now - FAILED_MS;

/**
 * What the page says of the machines of `org`'s agents: `here` those started for the repository, `all` every one, and
 * `ended` those whose session is over and whose machine may still be on, which neither of the others has.
 */
export function runningOf(
  org: string,
  repoId: number | undefined,
  {
    here,
    all,
    ended,
  }: Readonly<Record<"here" | "all" | "ended", readonly MachineRow[]>>,
  goneAt: number | undefined,
): Omit<Running, "more" | "off"> {
  const forHere = [
    ...here,
    ...ended.filter(
      (r) => repoId !== undefined && r.machine?.repoId === repoId,
    ),
  ];
  const started = new Set(forHere.map((r) => r.accountId));
  const logins = (rows: readonly MachineRow[]): string[] =>
    [...new Map(rows.map((r) => [r.accountId, r])).values()]
      .filter(
        (r) =>
          mayBeUp(r) &&
          (goneAt === undefined || (r.createdAt ?? 0) <= goneAt + CLOCKS_MS),
      )
      .map((r) => `${org}/${r.login}`);
  return {
    over: new Map(
      [...forHere, ...all, ...ended].flatMap(
        ({ login, run }): (readonly [string, string])[] =>
          run.state === "stopping"
            ? [[`${org}/${login}`, "session ending"]]
            : run.state === "none" || run.state === "ended"
              ? [[`${org}/${login}`, "session over"]]
              : [],
      ),
    ),
    here: logins(forHere),
    others: logins(
      repoId === undefined
        ? [...all, ...ended]
        : // One whose repository the reader isn't told is among these too.
          [...all, ...ended].filter(
            (r) =>
              !started.has(r.accountId) &&
              (r.machine?.repoId ?? undefined) === undefined,
          ),
    ),
  };
}

/**
 * Of `rows`, those that may have had what was deleted from `gone.first` on and whose machine went off since: at a
 * repository, started for it or for none that's named. Each once, without those still named (`on`).
 */
export function offOf(
  org: string,
  repoId: number | undefined,
  rows: readonly MachineRow[],
  gone: Gone,
  on: readonly string[],
): readonly string[] {
  const named = new Set(on);
  return [
    ...new Set(
      rows
        .filter(
          (r) =>
            r.machine?.state === "Shutdown" &&
            r.machine.since >= gone.first - CLOCKS_MS &&
            (r.createdAt ?? 0) <= gone.last + CLOCKS_MS &&
            (repoId === undefined || (r.machine.repoId ?? repoId) === repoId),
        )
        .map((r) => `${org}/${r.login}`),
    ),
  ].filter((login) => !named.has(login));
}

/** When the first and the last of the secrets the page speaks of were deleted. */
export interface Gone {
  readonly first: number;
  readonly last: number;
}

/** Undefined where it isn't the reader's to know, there's no organization, or it couldn't be read: the page leads on instead. */
export async function stillRunning(
  s: Services,
  { level, kind, mayChange }: Place,
  /** Undefined: just now, or not yet. */
  gone?: Gone,
): Promise<Running | undefined> {
  if (kind !== "codespaces" || !mayChange) return undefined;
  const org =
    level.kind === "organization"
      ? level
      : level.kind === "repository"
        ? level.org
        : undefined;
  if (org === undefined) return undefined;
  const machines = (
    repo: number | null,
    since: { readonly ended?: number; readonly off?: number } = {},
  ) =>
    onTenant(s, "tenant agents with a machine", (on) =>
      Tenant.listing(
        on,
        { tenantId: org.id },
        {
          sort:
            since.off !== undefined
              ? "machine-off"
              : since.ended !== undefined
                ? "machine-ended"
                : "machine",
          incident: null,
          below: null,
          ready: false,
          creator: null,
          repo,
          endedSince: since.ended,
          offSince: since.off,
          withMe: false,
          after: null,
          limit: MOST,
        },
      ),
    );
  const now = Date.now();
  try {
    const [here, all, ended, off] = await Promise.all([
      level.kind === "repository"
        ? machines(level.id)
        : { agents: [], next: null },
      machines(null),
      machines(null, { ended: now - OUTLIVES_MS }),
      // By itself: a home on the release before refuses this order, and those still on are named all the same.
      gone === undefined
        ? undefined
        : machines(null, {
            off: Math.max(gone.first - CLOCKS_MS, now - OUTLIVES_MS),
          }).catch((error: unknown) => {
            console.error(failureLine("secrets: which agents went off", error));
            return undefined;
          }),
    ]);
    if (here === null || all === null || ended === null) return undefined;
    const repoId = level.kind === "repository" ? level.id : undefined;
    const on = runningOf(
      org.login,
      repoId,
      {
        here: here.agents,
        all: all.agents,
        ended: ended.agents.filter((r) => outlives(r, now)),
      },
      gone?.last,
    );
    return {
      ...on,
      // One that's asleep has its row among those with a machine, off or not.
      off:
        gone === undefined
          ? []
          : offOf(
              org.login,
              repoId,
              [...here.agents, ...all.agents, ...(off?.agents ?? [])],
              gone,
              [...on.here, ...on.others],
            ),
      more: here.next !== null || all.next !== null || ended.next !== null,
    };
  } catch (error) {
    console.error(failureLine("secrets: which agents still run", error));
    return undefined;
  }
}
