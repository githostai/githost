// Which agents can work in a repository, or belong to an account, for a box that asks for one
// (components/LoginBox.astro's `agents`, pages/-/read/agents.ts), and what each last said it's doing, so somebody
// can tell which is the right one in a team of a hundred (githost#900). Who can work in a repository is who may be
// assigned there. An agent's words and budget are read from its home as this viewer may read them: where they may
// not, its name stands alone. An account's own are for whoever may read its list; anybody else finds one by its
// whole login (tellable).
//
// Bounds, in subrequests: 3 (the agents, their owner's id, its Tenant's rows for them).
import { accountByLogin, agentsWithin } from "@githost/directory/read";
import * as Tenant from "@githost/repo/tenant";
import type { Listing } from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant";
import { assignableAgents } from "../repo/assignable";
import type { Services } from "../services/request";
import { statusWords } from "../status-html";
import { tellable } from "./suggest-people";
import type { AgentsFrom, Suggestion } from "./login-text";

/** The most suggested at once. */
const MOST = 10;
/** Of an owner's agents, how many are put in order by when their work last changed. */
const RANKED = 100;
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

type Row = Listing.Listed;

/** One offered: its name, what it last said it's doing, and why it couldn't start now. */
const offered = (login: string, row: Row | undefined): Suggestion => {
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
};

/** `ask` of `owner`'s Tenant; undefined where there's no such account, or it won't answer this viewer. */
async function atHome<T>(
  s: Services,
  owner: string,
  what: string,
  ask: (
    on: Parameters<typeof Tenant.listing>[0],
    home: { readonly tenantId: number },
  ) => Promise<T>,
): Promise<T | undefined> {
  s.budget.spend("directory account by login");
  const home = await accountByLogin(await s.directory(), owner);
  if (home === undefined) return undefined;
  return (
    (await onTenant(s, what, (on) => ask(on, { tenantId: home.id }))) ??
    undefined
  );
}

/** Nothing typed yet: those whose work changed last, since one of them is most likely who somebody came for. */
async function latest(
  s: Services,
  from: AgentsFrom,
  owner: string,
): Promise<Suggestion[]> {
  const rows =
    (
      await atHome(s, owner, "tenant agents by change", (on, home) =>
        Tenant.listing(on, home, {
          sort: "changed",
          incident: null,
          below: null,
          ready: false,
          creator: null,
          repo: null,
          withMe: false,
          after: null,
          limit: "of" in from ? MOST : RANKED,
        }),
      )
    )?.agents ?? [];
  if ("of" in from) return rows.map((r) => offered(`${owner}/${r.name}`, r));
  const { agents } = await assignableAgents(
    s,
    from.in,
    "",
    from.readers === true,
    rows.map((r) => r.accountId),
  );
  const byId = new Map(rows.map((r) => [r.accountId, r]));
  return agents.slice(0, MOST).map((a) => offered(a.login, byId.get(a.id)));
}

/** `owner`'s agents that `typed` finds, by any part of their name. */
async function agentsOf(s: Services, owner: string, typed: string) {
  const [first = "", name] = typed.split("/");
  if (name !== undefined && first !== owner.toLowerCase()) return [];
  s.budget.spend("directory agents within");
  return agentsWithin(await s.directory(), owner, name ?? first);
}

/** The agents of `from` that `typed` finds: by the start of a login or any part of a name, those that start so first. */
export async function agentsHere(
  s: Services,
  from: AgentsFrom,
  typed: string,
): Promise<Suggestion[]> {
  const owner = "of" in from ? from.of : (from.in.split("/")[0] ?? "");
  if (typed === "") return latest(s, from, owner);
  if ("of" in from) {
    const { agents, rows } = await tellable(
      s,
      typed,
      await agentsOf(s, owner, typed),
    );
    const byId = new Map(rows.map((r) => [r.accountId, r]));
    return agents.map((a) => offered(a.login, byId.get(a.id)));
  }
  const found = (
    await assignableAgents(s, from.in, typed, from.readers === true)
  ).agents.slice(0, MOST);
  const ids = found
    .filter((a) => a.login.toLowerCase().startsWith(`${owner.toLowerCase()}/`))
    .map((a) => a.id);
  const rows =
    ids.length === 0
      ? undefined
      : await atHome(s, owner, "tenant agent rows", (on, home) =>
          Tenant.listingRows(on, home, ids),
        );
  const byId = new Map((rows?.agents ?? []).map((r) => [r.accountId, r]));
  return found.map((a) => offered(a.login, byId.get(a.id)));
}
