// Whether the mods' starts of the agents it names would be refused now (githost#476): said to
// whoever put a mod in place as it lands, and to whoever reads the mod back, as things stand
// then. Nothing is refused for it: an agent can be funded or brought back a minute later, and auth
// asks it all again when a hook starts one (docs/contributing/mods.md, "Starting and waking agents").
//
// Each reader hears only of agents they could start by hand themselves; of any other, nothing, the
// same as of an agent there's no such one. A start whose agent the event names (StartPick) names no
// one in advance, so nothing is checked for it.
//
// Calls, however many hooks or agents: none when nothing names an agent or the credential it landed
// with starts none; else the directory 1 (the agents' and their owners' ids), and each owner's home
// once (POST /agents/startable), for at most MAX_HOMES owners. Agents of any more aren't checked, and
// say so.
import { failureLine } from "@githost/lib/failure-line";
import type * as Acts from "../acts/acts.ts";
import type { RegisteredHook, Mod } from "@githost/hooks/types";
import type * as Listing from "../tenant/listing/listing.ts";
import type * as Repo from "../repo/repo.ts";
import { decidingClaims } from "../repo/can.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import type { HookStart } from "./pushhooks.ts";

/** The most owners whose agents one check asks about (one call each). */
const MAX_HOMES = 3;

/** Who a check is for, or null for someone githost doesn't know. */
type Reader = Listing.StartableWho | null;

const kindOf = (login: string): "user" | "agent" =>
  login.includes("/") ? "agent" : "user";

/** Each state's clause, for `agent`; null where nothing is said. `you`: the reader put it in place. */
function clauseOf(
  state: Listing.StartableState | "unchecked",
  agent: string,
  lander: string,
  you: boolean,
): string | null {
  switch (state) {
    case "could":
    case "unchecked":
      return null;
    case "unseen":
      // Only to whoever put it in place: the same whether the agent exists or not.
      return you
        ? `there's no agent of that name that you can start, and a mod can only start agents that the person who put it in place can`
        : null;
    case "lander":
      return you
        ? `you can't start ${agent} by hand, and a mod starts only an agent that whoever put it in place could`
        : `${lander}, who put the mod in place, can't start ${agent} by hand, and a mod starts only an agent that whoever put it in place could`;
    case "retired":
      return `${agent} is retired`;
    case "stopped":
      return `${agent} is stopped, and a mod can't start it until someone starts it again`;
    case "unbudgeted":
      return `${agent} has no budget, and a mod starts only an agent with one`;
    case "spent":
      return `${agent}'s budget is spent, and a mod starts only an agent with some left`;
  }
}

/**
 * How each hook's start of a named agent stands now, for `reader`: what a hook that names one would
 * be answered if it ran. `landing`: the act that put those mods in place. Each owner's home is asked once for
 * each who landed some, MAX_HOMES calls at most however many mods there are.
 */
async function startsOf(
  context: Repo.Context,
  put: readonly {
    readonly mods: readonly {
      readonly hooks: readonly Pick<RegisteredHook, "name" | "start">[];
    }[];
    readonly landing: Acts.Def;
  }[],
  reader: Reader,
): Promise<HookStart[]> {
  const all = put.flatMap(({ mods, landing }) =>
    mods
      .flatMap((m) => m.hooks)
      .flatMap((h) =>
        typeof h.start === "string"
          ? [{ hook: h.name, agent: h.start, landing }]
          : [],
      ),
  );
  /** Those worth asking about: the rest are answered by the credential they landed with, or by who's gone. */
  const asking = all.flatMap(({ agent, landing }) => {
    const { accountId, login } = landing;
    const owner = agent.toLowerCase().slice(0, agent.indexOf("/"));
    return PushHooksLanding.cannotStart(landing) !== null ||
      accountId === null ||
      login === null
      ? []
      : [
          {
            agent: agent.toLowerCase(),
            owner,
            lander: { id: accountId, kind: kindOf(login) },
            // One question: this owner's home, about this lander.
            at: `${owner} ${String(accountId)}`,
          },
        ];
  });
  // The first MAX_HOMES questions as named, chosen before anything is resolved: an agent of any other
  // reads the same whether it exists or not, so the cap can't be used to probe for one.
  const first = [...new Set(asking.map((n) => n.at))].slice(0, MAX_HOMES);
  const asked = asking.filter((n) => first.includes(n.at));
  const ids =
    asked.length === 0
      ? new Map<string, number>()
      : await context.ports.directory.ids([
          ...new Set(asked.flatMap((n) => [n.owner, n.agent])),
        ]);
  const states = new Map<string, Listing.StartableState>();
  for (const at of first) {
    const theirs = asked.filter((n) => n.at === at);
    const [one] = theirs;
    const home = one === undefined ? undefined : ids.get(one.owner);
    const agents = [...new Set(theirs.flatMap((n) => ids.get(n.agent) ?? []))];
    if (one === undefined || home === undefined || agents.length === 0)
      continue;
    const got = await context.ports.tenant.startable(home, {
      lander: one.lander,
      reader,
      agents,
    });
    agents.forEach((id, i) => {
      const state = got.states[i];
      if (state !== undefined) states.set(`${at} ${String(id)}`, state);
    });
  }
  return all.map(({ hook, agent: named, landing }) => {
    const n = { hook, agent: named };
    const credential = PushHooksLanding.cannotStart(landing);
    if (credential !== null)
      return { ...n, checked: true, problem: credential };
    const { accountId, login: lander } = landing;
    if (accountId === null || lander === null)
      return { ...n, checked: false, problem: null };
    const you = reader !== null && reader.id === accountId;
    const agent = named.toLowerCase();
    const at = `${agent.slice(0, agent.indexOf("/"))} ${String(accountId)}`;
    const id = ids.get(agent);
    // Past the questions asked: the same whether there's such an agent or not. Else no such agent reads as
    // one the reader can't start, so its existence isn't told.
    const state: Listing.StartableState | "unchecked" = !first.includes(at)
      ? "unchecked"
      : id === undefined
        ? "unseen"
        : (states.get(`${at} ${String(id)}`) ?? "unchecked");
    const problem = clauseOf(state, named, lander, you);
    return {
      ...n,
      checked: state !== "unchecked" && (state !== "unseen" || you),
      problem,
    };
  });
}

/**
 * Of `agents` (logins), those `reader` could start by hand themselves, lowercased: who may be told why
 * a run's start of one was refused (githost#680). Asked as a mod `reader` put in place would be, so
 * an agent they couldn't start reads as `unseen` or `lander`, the same whether it exists or not.
 * Calls: none for no reader or no agents; else the directory 1 and each owner's home once, for the
 * first MAX_HOMES owners. An agent of any other isn't in the answer.
 */
async function startableBy(
  context: Repo.Context,
  reader: Reader,
  agents: readonly string[],
): Promise<Set<string>> {
  const could = new Set<string>();
  const wanted = [...new Set(agents.map((a) => a.toLowerCase()))];
  if (reader === null || wanted.length === 0) return could;
  const ownerOf = (a: string): string => a.slice(0, a.indexOf("/"));
  const owners = [...new Set(wanted.map(ownerOf))].slice(0, MAX_HOMES);
  const asked = wanted.filter((a) => owners.includes(ownerOf(a)));
  const ids = await context.ports.directory.ids([...owners, ...asked]);
  const homes = new Map<number, { id: number; login: string }[]>();
  for (const login of asked) {
    const home = ids.get(ownerOf(login));
    const id = ids.get(login);
    if (home === undefined || id === undefined) continue;
    homes.set(home, [...(homes.get(home) ?? []), { id, login }]);
  }
  for (const [home, list] of homes) {
    const got = await context.ports.tenant.startable(home, {
      lander: reader,
      reader,
      agents: list.map((a) => a.id),
    });
    list.forEach((a, i) => {
      const state = got.states[i];
      if (state !== undefined && state !== "unseen" && state !== "lander")
        could.add(a.login);
    });
  }
  return could;
}

/** The lines a push or a commit that put mods in place says of its starts: one for each that would be refused. */
function linesOf(starts: readonly HookStart[]): string[] {
  const lines = starts.flatMap((s) =>
    s.problem === null
      ? []
      : [`mod ${s.hook} won't start ${s.agent} now: ${s.problem}`],
  );
  // To whoever put it in place, unchecked is only an agent past MAX_HOMES owners.
  return starts.some((s) => !s.checked && s.problem === null)
    ? [
        ...lines,
        `the mods name agents of more than ${String(MAX_HOMES)} owners, and githost checked only the first ${String(MAX_HOMES)}'s`,
      ]
    : lines;
}

/**
 * What a write that just put mods in place tells whoever made it: a line for each named start of theirs
 * that would be refused now. Called after the write's transaction, with the mods as they were read
 * before it (`before`). Never throws: what couldn't be asked is said so.
 */
async function landingLines(
  access: Repo.ContextAccess,
  before: readonly Mod[],
  reader: Reader,
): Promise<string[]> {
  const { sql } = access.context;
  const mods = PushHooksSql.selectMods(sql).filter(
    (m) =>
      m.hooks.some((h) => typeof h.start === "string") &&
      !before.some((b) => b.file === m.file && b.bundle === m.bundle),
  );
  // One write landed them all.
  const landing =
    mods[0] === undefined
      ? null
      : (PushHooksSql.selectLanding(sql, mods[0].file)?.act ?? null);
  if (landing === null || landing.accountId === null) return [];
  try {
    return linesOf(await startsOf(access.context, [{ mods, landing }], reader));
  } catch (error) {
    console.error(failureLine("pushhooks: starts not checked", error));
    return [
      "githost couldn't check whether the mods can start the agents they name; GET …/push-hooks says",
    ];
  }
}

/**
 * The reader of a request: who it's signed in as, on a credential that could start an agent by hand
 * (signed in, an agent's session, a full-access token, an app a person connected). Else null, for whom
 * nothing is said: a fine-grained token reaches what it was given, and an agent's state isn't the
 * repository's (requireFullCredential draws the same line).
 */
function readerOf(access: Pick<Repo.ContextAccess, "claims">): Reader {
  const c = decidingClaims(access.claims);
  if (c === undefined || (c.kind !== "user" && c.kind !== "agent")) return null;
  const full =
    c.token === null &&
    (c.credential.kind === "signed-in" ||
      c.credential.kind === "session" ||
      c.credential.kind === "browser" ||
      c.credential.kind === "token" ||
      c.credential.kind === "connector");
  return full && c.id > 0
    ? { id: c.id, kind: c.kind === "agent" ? "agent" : "user" }
    : null;
}

export { landingLines, linesOf, MAX_HOMES, readerOf, startableBy, startsOf };
