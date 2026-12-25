// The read of where else a key's name is saved (also-saved.ts). Calls: 1.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import { formatKeyId } from "@githost/lib/key-place";
import * as Tenant from "@githost/repo/tenant";
import type { FoundRepo } from "../repo/page";
import type { Services } from "../services/request";
import { alsoSavedOf, type AlsoSaved } from "./also-saved.ts";
import type { KeysPlace } from "./keys-place.ts";

/** The account that keeps what `found`'s repository tells. */
export const keysHome = ({ detail, view }: FoundRepo): KeysPlace => ({
  kind: detail.ownerIsOrg === true ? "organization" : "user",
  id: view.repo.ownerId,
  login: detail.name.split("/")[0] ?? "",
});

/**
 * Where else `name` is saved, leaving out the key `except`: the one being removed, or just removed. Undefined for a
 * reader who isn't an owner in person; "unread" where it couldn't be read, since the key can be removed all the same.
 */
export async function alsoSaved(
  s: Services,
  p: KeysPlace,
  name: string,
  except: { readonly scope: string; readonly number: number } | undefined,
): Promise<AlsoSaved | "unread" | undefined> {
  const { TenantDomain } = await s.env();
  try {
    return alsoSavedOf(
      p,
      await s.withSeal((on) => {
        s.budget.spend("tenant names kept");
        return Tenant.accountKeys.places(
          { TenantDomain, token: on ?? undefined },
          { tenantId: p.id },
          name,
          except === undefined ? null : formatKeyId(except),
        );
      }),
    );
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 403 || error.status === 404)
    )
      return undefined;
    console.error(failureLine("keys: where else a name is saved", error));
    return "unread";
  }
}
