// Whether an agent has done anything since its page was drawn (pages/-/read/agent.ts): one row of its
// home's listing, which its runs, its stops, its goal, its budget and its words all move, with the
// reader's own conversation with it. The page reads itself again only when this says something moved.
import * as Tenant from "@githost/repo/tenant";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { nowOf, type AgentNow } from "./agent-stamp";
import { onTenant } from "./on-tenant";
import { agentNamed } from "./sessions";

/** How `login` stands now, for whoever it answers to (the row's spend isn't withheld); 404 for anyone else. 2 calls: the directory, its home. */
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
  return nowOf(row);
}
