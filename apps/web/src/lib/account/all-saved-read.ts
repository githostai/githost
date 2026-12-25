// The read of every key and secret an account and its repositories save (all-saved.ts). Calls: 1.
import { failureLine } from "@githost/lib/failure-line";
import * as Tenant from "@githost/repo/tenant";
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
    return allSavedOf(
      p,
      await s.withSeal((on) => {
        s.budget.spend("tenant names kept");
        return Tenant.accountKeys.names(
          { TenantDomain, token: on ?? undefined },
          { tenantId: p.id },
          { find, after },
        );
      }),
    );
  } catch (error) {
    console.error(failureLine("keys: every name saved", error));
    return "unread";
  }
}
