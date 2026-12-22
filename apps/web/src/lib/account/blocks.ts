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
import { orgPeoplePath, repoSettingsPath } from "../format";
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

/** What came of a Blocked users form: where to go next, or why it was refused, with what was typed. */
export type BlockOutcome =
  | { readonly to: string }
  | {
      readonly refused: string;
      /** Where what stands in the way is taken away. */
      readonly fix: { readonly href: string; readonly label: string } | null;
      readonly typed: string;
    };

/** Whose list it is: its account, its page, and its login (an organization's, or the viewer's own). */
export interface BlockList {
  readonly tenantId: number;
  readonly here: string;
  readonly login: string;
  readonly org: boolean;
}

/** Why `login` couldn't be blocked, by name, and where what stands in the way is taken away. */
function standing(
  list: BlockList,
  login: string,
  e: HttpError,
): Pick<Extract<BlockOutcome, { refused: string }>, "refused" | "fix"> {
  const at = e.errors?.[0];
  if (e.type !== "has-standing" || at === undefined)
    return { refused: `${e.message}.`, fix: null };
  if (at.resource === "Member")
    return {
      refused: `${login} is a member of ${list.login}. Remove them first, then block them.`,
      fix: { href: orgPeoplePath(list.login), label: `${list.login}'s people` },
    };
  if (at.field === "")
    return {
      refused: `${login} may reach every repository ${list.org ? `${list.login} has` : "you have"}. Take that away first, then block them.`,
      fix: null,
    };
  const repo = `${list.login}/${at.field}`;
  return {
    refused: `${login} has a role on ${repo}. Remove it first, then block them.`,
    fix: {
      href: repoSettingsPath(repo, "access"),
      label: `Who can reach ${at.field}`,
    },
  };
}

/**
 * A Blocked users form posted to `list`: block a login (`action=block`, `login`) or unblock one
 * (`action=unblock`, `id`, `login`).
 */
export async function blockPost(
  s: Services,
  list: BlockList,
  form: FormData,
): Promise<BlockOutcome> {
  const { tenantId, here } = list;
  const action = form.get("action");
  const login = form.get("login");
  const typed = typeof login === "string" ? login.trim() : "";
  const done = (text: string): BlockOutcome => ({
    to: `${here}?${new URLSearchParams({ done: text }).toString()}`,
  });
  // As the directory spells it, once it's found.
  let named = typed;
  try {
    if (action === "unblock") {
      const id = Number(form.get("id") ?? "");
      if (!Number.isSafeInteger(id) || id <= 0) return { to: here };
      await onTenant(s, "tenant unblock", (t) =>
        Tenant.deleteBlock(t, { tenantId }, id),
      );
      return done(`Unblocked ${typed}.`);
    }
    if (action !== "block") return { to: here };
    if (typed === "")
      return { refused: "Say whom to block.", fix: null, typed };
    const who = await blockable(s, typed.replace(/^@/, ""));
    if (typeof who === "string")
      return { refused: `${who}.`, fix: null, typed };
    named = who.login;
    await onTenant(s, "tenant block", (t) =>
      Tenant.putBlock(t, { tenantId }, who.id),
    );
    return done(
      `Blocked ${who.login}. They can still read what they could, and change nothing here.`,
    );
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return { ...standing(list, named, e), typed };
  }
}
