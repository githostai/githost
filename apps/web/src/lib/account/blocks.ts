// The people a person or an organization blocks (githost/githost#363), read and changed at its Tenant
// (repo's tenant/blocks) on the viewer's seal: the Tenant decides who may, and refuses a block of
// someone with a standing there. Settings › Blocked users, for a person and for an organization.
//
// Subrequests: the list is the Tenant's (1) and the names in one directory batch (1); a block or an
// unblock is the login's account (1) and the Tenant's write (1).

import {
  accountByLogin,
  agentsByLogins,
  isAgentId,
  namedByIds,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";

/** Someone blocked, named. */
export interface Blocked {
  readonly id: number;
  /** A person's login, or an agent's `owner/name`. */
  readonly login: string;
  readonly kind: "person" | "agent";
  readonly blockedAt: number;
}

/** The Tenant's call `f`, on the viewer's seal, counted as `what`. */
function onTenant<T>(
  s: Services,
  what: string,
  f: (access: Tenant.DomainAccess) => Promise<T>,
): Promise<T> {
  return s.withSeal(async (on) => {
    s.budget.spend(what);
    return f({
      TenantDomain: (await s.env()).TenantDomain,
      token: on ?? undefined,
    });
  });
}

/** Whom `tenantId` blocks, newest first, named: 2 subrequests (1 when there's nobody). */
export async function blockedOf(
  s: Services,
  tenantId: number,
): Promise<Blocked[]> {
  const rows = await onTenant(s, "tenant blocks", (t) =>
    Tenant.listBlocks(t, { tenantId }),
  );
  if (rows.length === 0) return [];
  s.budget.spend("directory names by id");
  const named = await namedByIds(
    await s.directory(),
    rows.map((r) => r.accountId),
  );
  return rows.flatMap((r): Blocked[] => {
    const agent = isAgentId(r.accountId)
      ? named.agents.get(r.accountId)
      : undefined;
    if (agent !== undefined)
      return [
        {
          id: r.accountId,
          login: agent.login,
          kind: "agent",
          blockedAt: r.blockedAt,
        },
      ];
    const person = named.accounts.get(r.accountId);
    return person === undefined
      ? []
      : [
          {
            id: r.accountId,
            login: person.login,
            kind: "person",
            blockedAt: r.blockedAt,
          },
        ];
  });
}

/** Whom a login names, to block: a person or an agent; an organization or nobody says why. */
async function blockable(
  s: Services,
  login: string,
): Promise<{ readonly id: number; readonly login: string } | string> {
  const dir = await s.directory();
  s.budget.spend("directory account by login");
  if (login.includes("/")) {
    const agent = (await agentsByLogins(dir, [login])).get(login.toLowerCase());
    return agent === undefined
      ? `There's no agent ${login}`
      : { id: agent.id, login: agent.login };
  }
  const found = await accountByLogin(dir, login);
  if (found === undefined) return `There's nobody called ${login}`;
  if (found.type === "Organization")
    return `${found.login} is an organization: block the people in it`;
  return { id: found.id, login: found.login };
}

/**
 * A Blocked users form posted to `here` for `tenantId`: block a login (`action=block`, `login`) or unblock
 * one (`action=unblock`, `id`, `login`). Where to go next: `here` saying what was done, or, refused, saying
 * why with what was typed kept in `login`.
 */
export async function blockPost(
  s: Services,
  tenantId: number,
  here: string,
  form: FormData,
): Promise<string> {
  const action = form.get("action");
  const login = form.get("login");
  const typed = typeof login === "string" ? login.trim() : "";
  const back = (q: Record<string, string>): string =>
    `${here}?${new URLSearchParams(q).toString()}`;
  try {
    if (action === "unblock") {
      const id = Number(form.get("id") ?? "");
      if (!Number.isSafeInteger(id) || id <= 0) return here;
      await onTenant(s, "tenant unblock", (t) =>
        Tenant.deleteBlock(t, { tenantId }, id),
      );
      return back({ done: `Unblocked ${typed}.` });
    }
    if (action !== "block") return here;
    if (typed === "") return back({ failed: "Say whom to block." });
    const who = await blockable(s, typed.replace(/^@/, ""));
    if (typeof who === "string")
      return back({ failed: `${who}.`, login: typed });
    await onTenant(s, "tenant block", (t) =>
      Tenant.putBlock(t, { tenantId }, who.id),
    );
    return back({
      done: `Blocked ${who.login}. They can still read what they could, and change nothing here.`,
    });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return back({ failed: `${e.message}.`, login: typed });
  }
}
