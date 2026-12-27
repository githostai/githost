// Which agents can work in a repository, or belong to an account, for a box that asks for one
// (components/LoginBox.astro's `agents`, pages/-/read/agents.ts) or is written to (lib/mention-box.ts), and what each last said it's doing, so somebody
// can tell which is the right one in a team of a hundred (githost#900). Who can work in a repository is who may be
// assigned there. An agent's words and budget are read from its home as this viewer may read them: where they may
// not, its name stands alone. An account's own are for whoever may read its list; anybody else finds one by its
// whole login (tellable).
//
// Whom a comment is for is found by what they were asked for too (githost#1122): people remember the job, and seldom which
// agent has it. That's for the owner's Tenant to answer, which knows whose goals this viewer may read, and it's matched
// there, so a goal they may not read answers as one nobody has. Who can work here still decides who's offered.
//
// Bounds, in subrequests: 3 (the agents, their owner's id, its Tenant's rows for them), or with people 6, 3 more (its Tenant's
// agents asked for that, those of them who have a role here, and the titles of the issues their goals are).
import { accountByLogin, agentsWithin } from "@githost/directory/read";
import type { Assignable } from "@githost/directory/read";
import * as Tenant from "@githost/repo/tenant";
import type { Listing } from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant";
import { assignableAgents, listable, withRole } from "../repo/assignable";
import type { Services } from "../services/request";
import { gist } from "../feedrows";
import { statusWords } from "../status-html";
import { readStatusLinks } from "../status-links";
import { goalWords, onlyRef } from "../status-refs";
import { fromTyped } from "./asked-text";
import { tellable } from "./suggest-people";
import {
  FEWEST,
  hearersFirst,
  MOST,
  type AgentsFrom,
  type Suggestion,
} from "./login-text";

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
  // It's up and nothing takes its messages, so it wouldn't hear this until it's restarted or mends itself.
  if (row.run.state === "unheard") return "not getting messages";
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

/** The goal of `row`'s agent, where this viewer may read it and it still stands. */
const heldBy = (row: Row | undefined): string | undefined =>
  row?.held == null || row.held.state === "cleared" || row.held.sentence === ""
    ? undefined
    : row.held.sentence;

/** `shown` with what each agent among them was asked for, the part with what's `typed` in it, an issue by its title; one whose title can't be read says nothing. */
async function withAsked(
  s: Services,
  shown: readonly Suggestion[],
  rowOf: ReadonlyMap<string, Row>,
  typed = "",
): Promise<Suggestion[]> {
  const goals = shown.map((one) => heldBy(rowOf.get(one.login)));
  const links = await readStatusLinks(
    s,
    goals.flatMap((goal) => {
      const issue = onlyRef(goal ?? "");
      return issue === null ? [] : [{ text: "", issue }];
    }),
  );
  return shown.map((one, i) => {
    const words = goalWords(goals[i] ?? "", links);
    return words === "" || onlyRef(words) !== null
      ? one
      : {
          ...one,
          asked: {
            words: shortened(fromTyped(gist(words), typed)),
            yours: rowOf.get(one.login)?.held?.setBy === s.viewerId,
          },
        };
  });
}

/** A person's login alone: what they're doing isn't githost's to say. */
const person = (login: string): Suggestion => ({
  login,
  agent: false,
  here: false,
});

/** How many are offered. */
const mostOf = (from: AgentsFrom): number =>
  "in" in from && from.every === true ? RANKED : MOST;

/** Whether those offered say what they were asked for, and those who'd hear come first. */
const saysAsked = (
  from: Extract<AgentsFrom, { readonly in: string }>,
): boolean => from.people === true || from.asked === true;

/** Who `typed` finds in the repository: its agents, with `people` whoever else has a role there, and with `every` whoever its list holds. */
const inRepo = async (
  s: Services,
  from: Extract<AgentsFrom, { readonly in: string }>,
  typed: string,
  first?: readonly number[],
) =>
  from.every === true
    ? listable(s, from.in, typed, from.readers === true, first)
    : from.people === true
      ? withRole(s, from.in, typed, first)
      : (
          await assignableAgents(
            s,
            from.in,
            typed,
            from.readers === true,
            first,
          )
        ).agents;

/** `all`, those `near` names first and in its order, the rest as they were. */
function nearFirst<T>(
  all: readonly T[],
  near: readonly string[],
  loginOf: (one: T) => string,
): T[] {
  const place = new Map(near.map((l, i) => [l.toLowerCase(), i]));
  const at = (one: T): number =>
    place.get(loginOf(one).toLowerCase()) ?? near.length;
  return [...all].sort((a, b) => at(a) - at(b));
}

/** Whose Tenant is asked: looked up when something is first asked of it, and only then. */
type Home = () => ReturnType<typeof accountByLogin>;

function homeOf(s: Services, owner: string): Home {
  let home: ReturnType<Home> | undefined;
  const read = async (): ReturnType<Home> => {
    s.budget.spend("directory account by login");
    return accountByLogin(await s.directory(), owner);
  };
  return () => (home ??= read());
}

/** `ask` of the owner's Tenant; undefined where there's no such account, or it won't answer this viewer. */
async function atHome<T>(
  s: Services,
  owner: Home,
  what: string,
  ask: (
    on: Parameters<typeof Tenant.listing>[0],
    home: { readonly tenantId: number },
  ) => Promise<T>,
): Promise<T | undefined> {
  const home = await owner();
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
  near: readonly string[],
  except: string | undefined,
): Promise<Suggestion[]> {
  const rows =
    (
      await atHome(s, homeOf(s, owner), "tenant agents by change", (on, home) =>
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
  const found = await inRepo(
    s,
    from,
    "",
    nearFirst(rows, near, (r) => `${owner}/${r.name}`).map((r) => r.accountId),
  );
  const byId = new Map(rows.map((r) => [r.accountId, r]));
  const all = nearFirst(found, near, (a) => a.login)
    .filter((a) => a.login !== except)
    .map((a) =>
      a.type === "Bot" ? offered(a.login, byId.get(a.id)) : person(a.login),
    );
  if (!saysAsked(from)) return all.slice(0, MOST);
  return withAsked(
    s,
    hearersFirst(all, near).slice(0, MOST),
    byLogin(found, byId),
  );
}

/** Each of `found`'s rows, by its login as the directory spells it: a page's address may spell the owner otherwise. */
const byLogin = (
  found: readonly Assignable[],
  byId: ReadonlyMap<number, Row>,
): ReadonlyMap<string, Row> =>
  new Map(
    found.flatMap((a) => {
      const row = byId.get(a.id);
      return row === undefined ? [] : [[a.login, row] as const];
    }),
  );

/** Of the owner's agents, those with a role in the repository whose goal, of those this viewer may read, has a word that begins with `typed`; by login. */
async function askedHere(
  s: Services,
  from: Extract<AgentsFrom, { readonly in: string }>,
  owner: Home,
  typed: string,
): Promise<ReadonlyMap<string, Row>> {
  // A name with its owner is a name, and one letter begins a word of nearly every goal.
  if (typed.includes("/") || typed.length < FEWEST) return new Map();
  // Every one there may be: who has a role here is decided after this, and could leave none of ten.
  const found = await atHome(s, owner, "tenant agents asked for", (on, home) =>
    Tenant.askedFor(on, home, { q: typed, limit: RANKED }),
  );
  // `some`: no goal has every word of `tide-tables`, and one with only "tables" isn't whose name is being spelled.
  const rows = found?.some === true ? [] : (found?.agents ?? []);
  if (rows.length === 0) return new Map();
  const here = await inRepo(
    s,
    from,
    "",
    rows.map((r) => r.accountId),
  );
  // In the lookup's order, whoever was asked last first.
  const loginOf = new Map(here.map((a) => [a.id, a.login]));
  return new Map(
    rows.flatMap((r) => {
      const login = loginOf.get(r.accountId);
      return login === undefined ? [] : [[login, r] as const];
    }),
  );
}

/** `owner`'s agents that `typed` finds, by any part of their name. */
async function agentsOf(s: Services, owner: string, typed: string) {
  const [first = "", name] = typed.split("/");
  if (name !== undefined && first !== owner.toLowerCase()) return [];
  s.budget.spend("directory agents within");
  return agentsWithin(await s.directory(), owner, name ?? first);
}

/**
 * The agents of `from` that `typed` finds: by the start of a login or any part of a name, those that start so first.
 * In a repository, any `near` names come before the rest, such as who took part where a comment is being written: it only
 * puts those who are found in order, so a name that this viewer can't be told of isn't. With `people` or `asked`, an agent that would
 * hear comes before one that's stopped or out of budget, and after those found by name come those found by what they were
 * asked for. `except` is left out, so fewer than MOST is everybody.
 */
export async function agentsHere(
  s: Services,
  from: AgentsFrom,
  typed: string,
  near: readonly string[] = [],
  except?: string,
): Promise<Suggestion[]> {
  const owner = "of" in from ? from.of : (from.in.split("/")[0] ?? "");
  // A whole list is told of everybody on it, so it's read by who they are, whenever their work last changed.
  if (typed === "" && mostOf(from) === MOST)
    return latest(s, from, owner, near, except);
  if ("of" in from) {
    const { agents, rows } = await tellable(
      s,
      typed,
      await agentsOf(s, owner, typed),
    );
    const byId = new Map(rows.map((r) => [r.accountId, r]));
    return agents.map((a) => offered(a.login, byId.get(a.id)));
  }
  const home = homeOf(s, owner);
  const [named, asked] = await Promise.all([
    inRepo(s, from, typed),
    saysAsked(from) ? askedHere(s, from, home, typed) : new Map<string, Row>(),
  ]);
  const all = nearFirst(named, near, (a) => a.login).filter(
    (a) => a.login !== except,
  );
  // Which agents would hear decides who's offered, so more rows are read than are shown.
  const found = all.slice(0, saysAsked(from) ? RANKED : MOST);
  const ids = found
    .filter((a) => a.login.toLowerCase().startsWith(`${owner.toLowerCase()}/`))
    .map((a) => a.id);
  const rows =
    ids.length === 0
      ? undefined
      : await atHome(s, home, "tenant agent rows", (on, home) =>
          Tenant.listingRows(on, home, ids),
        );
  const byId = new Map((rows?.agents ?? []).map((r) => [r.accountId, r]));
  const suggested = found.map((a) =>
    a.type === "Bot" ? offered(a.login, byId.get(a.id)) : person(a.login),
  );
  if (!saysAsked(from)) return suggested.slice(0, mostOf(from));
  const already = new Set([...all.map((a) => a.login), except]);
  return withAsked(
    s,
    hearersFirst(
      [
        ...suggested,
        ...[...asked].flatMap(([login, row]) =>
          already.has(login) ? [] : [offered(login, row)],
        ),
      ],
      near,
    ).slice(0, mostOf(from)),
    new Map([...asked, ...byLogin(found, byId)]),
    typed,
  );
}
