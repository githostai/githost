// Which agents an open issue was given to without being assigned it (githost/githost#1194): somebody started them on it,
// so it's their goal, and its page would say "No one assigned" while they work, or wait to begin. Each home says who, to
// whoever may know what its agents are on, as its Agents list does. One it can't tell of is left out, with nothing said.
import { failureLine } from "@githost/lib/failure-line";
import * as Standing from "@githost/repo/listing-standing";
import * as Tenant from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant.ts";
import type { Services } from "../services/request.ts";

/** An agent given the issue, and how it is, in a sentence or two after its name. */
export interface Given {
  readonly login: string;
  readonly words: string;
}

type Row = Tenant.Listing.Listed;

/** How an agent given the issue stands, as far as its row says it to this reader. */
export function givenWords(a: Row, now: number): string {
  if (a.unavailable) return "It's on this, and isn't available now.";
  const { is, teamWorks } = Standing.ofRow(a, now);
  if (is === "stopped") return "It's on this, and is stopped.";
  if (a.trying?.cause === "no-way-to-run")
    return "Started on this. It can't begin yet: it has no way to use Claude.";
  if (a.run.state === "none") return "Started on this. It hasn't begun yet.";
  if (is === "stuck") return "It's on this, and can't go on.";
  if (is === "says-done") return "It says this is done.";
  if (is === "goal-not-done" && teamWorks === true)
    return "It's on this, and stopped for now while agents it started work.";
  if (is === "goal-not-done" && teamWorks === false)
    return "It stopped, and hasn't called this done.";
  return "It's on this.";
}

/**
 * The agents given `issue` (`owner/name#12`), in the home of the repository's owner and in the reader's own, whose agents
 * may work on somebody else's (1 call each). None for a reader who isn't signed in, or where a home can't be read: the
 * page stands without them. The owner's home is asked even for a reader with no role in the repository: a member of an
 * organization that gives its members none is one, and the home answers them.
 */
export async function givenTo(
  s: Services,
  ownerId: number,
  issue: string,
): Promise<readonly Row[]> {
  if (s.viewerId === null) return [];
  const homes = [...new Set([ownerId, s.viewerId])];
  const found = await Promise.all(
    homes.map((tenantId) =>
      onTenant(s, "tenant agents given an issue", (on) =>
        Tenant.given(on, { tenantId }, issue),
      ).catch((error: unknown) => {
        console.error(failureLine("issue page: the agents given it", error));
        return null;
      }),
    ),
  );
  return found.flatMap((rows) => rows?.agents ?? []);
}

/** Those to say it of beside the issue's assignees: nobody of a closed one, and nobody who is assigned it. */
export const givenBeside = (
  rows: readonly Row[],
  issue: { readonly state: string; readonly assignees: readonly number[] },
  now: number,
): readonly Given[] =>
  issue.state !== "open"
    ? []
    : rows
        .filter((a) => !issue.assignees.includes(a.accountId))
        .map((a) => ({ login: a.login, words: givenWords(a, now) }));

/** The most agents the line under the title names. */
const NAMED = 2;

/** Who they are, for the one line a phone shows of an issue's facts: how each is stands beside its name, further down. */
export function givenLine(names: readonly string[]): string {
  const more = names.length - NAMED;
  const said =
    more > 0
      ? `${names.slice(0, NAMED).join(", ")} and ${String(more)} more`
      : names.join(" and ");
  return `Started on it: ${said}`;
}
