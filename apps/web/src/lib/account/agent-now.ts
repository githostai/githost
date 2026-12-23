// Whether an agent has done anything since its page was drawn (pages/-/read/agent.ts): one row of its
// home's listing, which its runs, its stops, its goal, its budget and its words all move, with the
// reader's own conversation with it; and its session, which knows a turn has ended 45 seconds before its
// home is told (auth's RESTING_TOLD_MS), since a list needn't follow every pause and an open page does. The page reads itself again only when this says something moved.
import * as SessionClient from "@githost/auth/session-client";
import * as Tenant from "@githost/repo/tenant";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { nowOf, type AgentNow } from "./agent-stamp";
import { onTenant } from "./on-tenant";
import { agentNamed, onAccount, unlessGone } from "./sessions";

/** How `login` stands now, for whoever it answers to (the row's spend isn't withheld); 404 for anyone else. 3 calls: the directory, its home, its session. */
export async function agentNow(s: Services, login: string): Promise<AgentNow> {
  const agent = await agentNamed(s, login, "retired-too");
  const page = await onTenant(s, "tenant agent row", (a) =>
    Tenant.listingRows(a, { tenantId: agent.ownerId }, [agent.id], true),
  );
  const row = page?.agents[0];
  if (row === undefined || row.spendWithheld)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const { session } = row.run;
  return nowOf(
    row,
    session === null
      ? undefined
      : await unlessGone(
          onAccount(s, "auth session by id", (a) =>
            SessionClient.getSessionById(a, { accountId: agent.id }, session),
          ),
        ),
  );
}
