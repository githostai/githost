// Which of an organization's agents may still have a secret that's deleted (githost#902): those with a machine of
// githost's running, by the repository it was started for, which is how a start picks a repository's secrets
// (docs/contributing/secrets.md, "A start's secrets don't hang on its goal"). An agent on somebody's own computer is given
// none, and one in a person's codespace isn't among these: it's given its goal's repository's, whichever of the owner's
// repositories the codespace is on, so the page says that in words. A repository's secret that comes from the only
// repository an agent may write in goes to one started for none, so those are said apart. githost keeps no list of who was given what, so
// each is said as what's known of it, and never as "nobody has it".
//
// For whoever may delete the secret (the page asks no sooner) and reads the organization's agents, which its Tenant
// decides: anybody else is led to the pages instead. Calls: 2 at a repository, 1 at an organization.
import { failureLine } from "@githost/lib/failure-line";
import * as Tenant from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant";
import type { Services } from "../services/request";
import type { Place } from "./secrets";

export type MachineRow = Pick<
  Tenant.Listing.Listed,
  "accountId" | "login" | "machine" | "createdAt"
>;

export interface Running {
  /** Agents, as owner/name: with a machine started for this repository. None at an organization's level. */
  readonly here: readonly string[];
  /** At a repository, those started for none that's named; at an organization, all of its agents with a machine running. */
  readonly others: readonly string[];
  /** There were more machines than one read answers. */
  readonly more: boolean;
}

/** An agent made after a secret was deleted never had it. Two objects' clocks say when, and they may differ a little. */
const CLOCKS_MS = 60_000;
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

/** What the page says of the machines of `org`'s agents: `here` those started for the repository, `all` every one. */
export function runningOf(
  org: string,
  here: readonly MachineRow[],
  all: readonly MachineRow[],
  at: "repository" | "organization",
  goneAt: number | undefined,
): Omit<Running, "more"> {
  const started = new Set(here.map((r) => r.accountId));
  const logins = (rows: readonly MachineRow[]): string[] =>
    rows
      .filter(
        (r) =>
          mayBeUp(r) &&
          (goneAt === undefined || (r.createdAt ?? 0) <= goneAt + CLOCKS_MS),
      )
      .map((r) => `${org}/${r.login}`);
  return {
    here: logins(here),
    others: logins(
      at === "organization"
        ? all
        : // One whose repository the reader isn't told is among these too.
          all.filter(
            (r) =>
              !started.has(r.accountId) &&
              (r.machine?.repoId ?? undefined) === undefined,
          ),
    ),
  };
}

/** Undefined where it isn't the reader's to know, there's no organization, or it couldn't be read: the page leads on instead. */
export async function stillRunning(
  s: Services,
  { level, kind, mayChange }: Place,
  /** When the newest of those deleted was; undefined: just now, or not yet. */
  goneAt?: number,
): Promise<Running | undefined> {
  if (kind !== "codespaces" || !mayChange) return undefined;
  const org =
    level.kind === "organization"
      ? level
      : level.kind === "repository"
        ? level.org
        : undefined;
  if (org === undefined) return undefined;
  const machines = (repo: number | null) =>
    onTenant(s, "tenant agents with a machine", (on) =>
      Tenant.listing(
        on,
        { tenantId: org.id },
        {
          sort: "machine",
          incident: null,
          below: null,
          ready: false,
          creator: null,
          repo,
          withMe: false,
          after: null,
          limit: MOST,
        },
      ),
    );
  try {
    const [here, all] = await Promise.all([
      level.kind === "repository"
        ? machines(level.id)
        : { agents: [], next: null },
      machines(null),
    ]);
    if (here === null || all === null) return undefined;
    return {
      ...runningOf(
        org.login,
        here.agents,
        all.agents,
        level.kind === "repository" ? "repository" : "organization",
        goneAt,
      ),
      more: here.next !== null || all.next !== null,
    };
  } catch (error) {
    console.error(failureLine("secrets: which agents still run", error));
    return undefined;
  }
}
