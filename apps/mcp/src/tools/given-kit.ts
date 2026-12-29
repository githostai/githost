// The agents given an issue, and how each stands, beside the issue as `issue` answers it (githost#1178). A lead asked how
// its work goes may read the issues and never call `agents`: one did, and said that a helper three minutes into its work
// was still to run. So the issue says it too, in the words `agents` has.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import * as Standing from "@githost/repo/listing-standing";
import * as TenantClient from "@githost/repo/tenant";
import { standsView, type StandsView } from "./stands-kit.ts";
import type { ToolContext } from "./tool.ts";

const STATUS_PURPOSE = "status";

/** The most calls givenTo makes: one to each of two homes. */
const GIVEN_CALLS = 2;

interface GivenAgent {
  readonly agentId: number;
  readonly login: string;
  /** Undefined where the caller may know that it's on this, and not how it stands. */
  readonly stands: StandsView | undefined;
}

type Row = Awaited<ReturnType<typeof TenantClient.given>>["agents"][number];

/** How one stands to the caller, by its row, as `agents` says it to whoever reads what the agent says. */
function standsOf(
  row: Row,
  { id, kind }: ToolContext["principal"],
): StandsView | undefined {
  // Its words withheld, what it waits for reads as nothing, which nobody said. One on this issue has a goal, so none means
  // that the caller's token doesn't read it.
  if (row.spendWithheld || row.statusWithheld || row.held === null)
    return undefined;
  const { who, ...stands } = Standing.ofRow(row, Date.now());
  return standsView(
    { ...stands, forYou: who === id, madeByYou: row.creatorId === id },
    kind === "agent",
    row.held.state === "says_done",
  );
}

async function givenIn(
  ctx: ToolContext,
  tenantId: number,
  issue: string,
): Promise<readonly GivenAgent[]> {
  const { agents } = await ctx.call(
    "repo",
    (token) =>
      TenantClient.given(
        { TenantDomain: ctx.bindings.TenantDomain, token },
        { tenantId },
        issue,
      ),
    STATUS_PURPOSE,
  );
  return agents.map((row) => ({
    agentId: row.accountId,
    login: row.login,
    stands: standsOf(row, ctx.principal),
  }));
}

/** Those found, and whether a home couldn't be read, so that there may be more. */
interface Given {
  readonly agents: readonly GivenAgent[];
  readonly unread: boolean;
}

/**
 * The agents given `issue` (`owner/name#12`), in the home of the repository's owner and in the caller's own, whose agents
 * may work on somebody else's. None from a home the caller is outside of. One that can't be read doesn't hide the other's.
 */
async function givenTo(
  ctx: ToolContext,
  ownerId: number,
  issue: string,
): Promise<Given> {
  // An agent nobody owns any more has no home of its own to ask.
  const own =
    ctx.principal.kind === "agent" ? ctx.principal.owner : ctx.principal.id;
  const homes = [...new Set([ownerId, ...(own === null ? [] : [own])])];
  const found = await Promise.all(
    homes.map((tenantId) =>
      givenIn(ctx, tenantId, issue).catch((error: unknown) => {
        if (
          error instanceof HttpError &&
          (error.status === 403 || error.status === 404)
        )
          return [];
        console.error(failureLine("issue: the agents given it", error));
        return null;
      }),
    ),
  );
  return {
    agents: found.flatMap((agents) => agents ?? []),
    unread: found.includes(null),
  };
}

export { GIVEN_CALLS, givenTo };
export type { Given };
