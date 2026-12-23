// What a repository and a Project each check before going for good with their organization (githost/githost#862).
// Its Account tells them (auth's deletion-end.ts), and neither takes its word: the organization's own Tenant
// has to say that the same deletion still stands and that its time to be restored is over.
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import * as TenantClient from "./tenant-client.ts";
import type * as Tenant from "./tenant.ts";

/** POST /org-removed: the organization, and when it was deleted, which names that deletion. */
interface OrgRemoved {
  readonly org: number;
  readonly at: number;
}

function readOrgRemoved(body: unknown): OrgRemoved {
  const org: unknown = Reflect.get(Object(body), "org");
  const at: unknown = Reflect.get(Object(body), "at");
  if (typeof org !== "number" || typeof at !== "number")
    throw new HttpError({
      status: 400,
      type: "validation",
      message: "org-removed takes {org, at}",
    });
  return { org, at };
}

/** The deletion the organization's Tenant says it's under; null for none, or no Tenant to say so. One subrequest. */
async function markOf(
  env: Env,
  org: number,
): Promise<Tenant.Removal["deletion"]> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "org-removed", anonymous: true },
    rid: crypto.randomUUID(),
  });
  try {
    return (
      await TenantClient.removal(
        { TenantDomain: env.TenantDomain, token },
        { tenantId: org },
      )
    ).deletion;
  } catch (error) {
    // Passed on, a 404 of the Tenant's would say that what was told to go is gone.
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
}

/** 409, and a line in the log, unless `mark` is the deletion told of, with its time over. */
function requireOver(
  what: string,
  told: OrgRemoved,
  mark: Tenant.Removal["deletion"],
  now: number,
): void {
  if (mark !== null && mark.at === told.at && now >= mark.until) return;
  console.error(
    `org-removed: ${what} stays: its Tenant doesn't say that organization ${String(told.org)}, deleted at ${String(told.at)}, is over`,
  );
  throw new HttpError({
    status: 409,
    type: "conflict",
    message: "the organization's time to be restored isn't over",
  });
}

export type { OrgRemoved as Told };
export { readOrgRemoved as read, markOf, requireOver };
