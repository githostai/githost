// The read of every key and secret an account and its repositories save (all-saved.ts). Calls: 2,
// the names and then who saved each.
import { failureLine } from "@githost/lib/failure-line";
import * as Tenant from "@githost/repo/tenant";
import { savers } from "../saved-by";
import type { Services } from "../services/request";
import { allSavedOf, type AllSaved } from "./all-saved.ts";
import type { KeysPlace } from "./keys-place.ts";

/** `find`: part of a name. "unread" where it couldn't be read, which is never "nothing saved". */
export async function allSaved(
  s: Services,
  p: KeysPlace,
  find: string,
  after: string | null,
): Promise<AllSaved | "unread"> {
  const { TenantDomain } = await s.env();
  try {
    const answer = await s.withSeal((on) => {
      s.budget.spend("tenant names kept");
      return Tenant.accountKeys.names(
        { TenantDomain, token: on ?? undefined },
        { tenantId: p.id },
        { find, after },
      );
    });
    return allSavedOf(
      p,
      answer,
      await savers(
        s,
        answer.entries.map((e) => e.byId),
      ),
    );
  } catch (error) {
    console.error(failureLine("keys: every name saved", error));
    return "unread";
  }
}
