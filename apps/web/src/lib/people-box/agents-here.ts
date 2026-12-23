// Which agents can work in a repository, for a box that asks for one (components/LoginBox.astro's `agentsIn`,
// pages/-/read/agents.ts), and what each last said it's doing, so somebody can tell which is the right one in a
// team of a hundred (githost#900). Who can work there is who may be assigned there. An agent's words and
// budget are read from its home as this viewer may read them: where they may not, its name stands alone.
//
// Bounds, in subrequests: 3 (who may be assigned, the owner's id, its Tenant's rows for at most MOST agents).
import { accountByLogin } from "@githost/directory/read";
import * as Tenant from "@githost/repo/tenant";
import type { Listing } from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant";
import { assignableAgents } from "../repo/assignable";
import type { Services } from "../services/request";
import { statusWords } from "../status-html";
import type { Suggestion } from "./login-text";

/** The most suggested at once. */
const MOST = 10;
/** As much of what one said as a row shows. */
const SAID_MOST = 140;

/** `said`, cut after a whole word where it's longer than a row shows. */
const shortened = (said: string): string =>
  said.length <= SAID_MOST
    ? said
    : `${said.slice(0, SAID_MOST).replace(/\s+\S*$/, "")}…`;

function heldOf(row: Listing.Listed): string | undefined {
  if (row.stop !== null) return "stopped";
  if (row.spend === null) return undefined;
  if (row.spend.budget === null) return "no budget";
  return row.spend.exhaustedAt === null ? undefined : "budget spent";
}

/** Agents who can work in `repo` (`owner/name`) whose login or own name starts with `typed`, by name. */
export async function agentsHere(
  s: Services,
  repo: string,
  typed: string,
): Promise<Suggestion[]> {
  const owner = repo.split("/")[0] ?? "";
  const found = (await assignableAgents(s, repo, typed)).agents.slice(0, MOST);
  const home = found.filter(
    (a) => a.login.split("/")[0]?.toLowerCase() === owner.toLowerCase(),
  );
  const rows = await rowsOf(s, owner, home);
  return found.map(({ login }) => {
    const row = rows.get(login.toLowerCase());
    const said = statusWords(row?.status?.text ?? "")
      .replace(/\s+/g, " ")
      .trim();
    return {
      login,
      agent: true,
      here: false,
      ...(said === "" ? {} : { doing: shortened(said) }),
      ...(row === undefined ? {} : { held: heldOf(row) }),
    };
  });
}

/** `agents`' rows at their owner's home, by login in lower case; none where this viewer may not read them. */
async function rowsOf(
  s: Services,
  owner: string,
  agents: readonly { readonly login: string; readonly id: number }[],
): Promise<Map<string, Listing.Listed>> {
  const ids = agents.map((a) => a.id);
  if (ids.length === 0) return new Map();
  s.budget.spend("directory account by login");
  const home = await accountByLogin(await s.directory(), owner);
  if (home === undefined) return new Map();
  const page = await onTenant(s, "tenant agent rows", (on) =>
    Tenant.listingRows(on, { tenantId: home.id }, ids),
  );
  const names = new Map(agents.map((a) => [a.id, a.login.toLowerCase()]));
  return new Map(
    (page?.agents ?? []).map((r) => [names.get(r.accountId) ?? "", r]),
  );
}
