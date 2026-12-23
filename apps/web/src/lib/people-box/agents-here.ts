// Which agents can work in a repository, or belong to an account, for a box that asks for one
// (components/LoginBox.astro's `agents`, pages/-/read/agents.ts), and what each last said it's doing, so somebody
// can tell which is the right one in a team of a hundred (githost#900). Who can work in a repository is who may be
// assigned there. An agent's words and budget are read from its home as this viewer may read them: where they may
// not, its name stands alone.
//
// Bounds, in subrequests: 3 (the agents, their owner's id, its Tenant's rows for at most MOST of them).
import { accountByLogin, suggested } from "@githost/directory/read";
import * as Tenant from "@githost/repo/tenant";
import type { Listing } from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant";
import { assignableAgents } from "../repo/assignable";
import type { Services } from "../services/request";
import { statusWords } from "../status-html";
import type { AgentsFrom, Suggestion } from "./login-text";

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

/** `owner`'s agents whose login or own name starts with `typed`, by name. */
async function agentsOf(s: Services, owner: string, typed: string) {
  const [first = "", name] = typed.split("/");
  if (name !== undefined && first !== owner.toLowerCase()) return [];
  s.budget.spend("directory suggested");
  const from = `${owner.toLowerCase()}/${name ?? first}`;
  return (await suggested(await s.directory(), from, [])).others;
}

/** The agents of `from` whose login or own name starts with `typed`, by name. */
export async function agentsHere(
  s: Services,
  from: AgentsFrom,
  typed: string,
): Promise<Suggestion[]> {
  const owner = "of" in from ? from.of : (from.in.split("/")[0] ?? "");
  const found = (
    "of" in from
      ? await agentsOf(s, owner, typed)
      : (await assignableAgents(s, from.in, typed, from.readers === true))
          .agents
  ).slice(0, MOST);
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
