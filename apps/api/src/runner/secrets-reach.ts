// Which secrets an agent's start has beyond its goal's repository's (githost#755). An agent gets the secrets chosen
// for it however it was started, so a goal isn't what decides:
//
// - Its person's own secret, chosen for it, goes to it when it may write in at least one of the repositories that
//   secret is chosen for. While its goal is in another repository, that's only a secret chosen for this very agent:
//   one for all of its person's agents says nothing of work elsewhere, and what's read there may be anybody's words.
// - A repository's secrets, and its organization's, go with the repository it works in. With no goal in one it may
//   write in, that's the only one it may write in. With several it gets none of them, since two may share a name.
//   "All of" an owner's repositories is several, however many there are today.
// - What it doesn't get is named to it, with why.
//
// The agent's home says where it may write (Views.Writes), and that only says where to ask: it can be a moment behind,
// and each repository decides for itself. So at worst one just given is missed until the next start, and one just
// taken away is never used.
//
// Subrequests, at most 26: its person's secrets (1), its home (1), a repository each (MAX_ASKED and
// Views.WRITES_NAMED, 13), the directory for their names (1), and the names of their secrets, each repository's and
// each organization's (10). With a goal, or for one use at the key door, no names: at most 16.
import {
  reposByIds,
  type DirectoryRepo,
  type Reads,
} from "@githost/directory/read";
import * as Codespaces from "@githost/repo/codespaces";
import * as CodespacesClient from "@githost/repo/codespaces-client";
import * as CodespacesRepo from "@githost/repo/codespaces-repo-client";
import * as TenantClient from "@githost/repo/tenant";
import { HttpError } from "@githost/lib/http-error";
import type { Bindings } from "../cloudflare.ts";

/** Most repositories the home is asked about: Views.WRITES_AMONG. */
const MAX_AMONG = 200;

/** A secret the agent isn't given, and why. */
type Left =
  | {
      readonly name: string;
      /**
       * Chosen for this agent by name, for no repository, or for none it may write in; or for more than were asked
       * about.
       */
      readonly why: "no-repository" | "no-write" | "not-asked";
    }
  /** A saved key, past the most one start gets. */
  | { readonly name: string; readonly why: "too-many" }
  /**
   * Not a key but a place that may have given it one, past the most a start asks: a repository or an organization it may
   * write in, or "" for one that isn't said.
   */
  | { readonly name: string; readonly why: "not-looked" }
  /** A repository's or its organization's: it has it when its goal is in `repo`. */
  | { readonly name: string; readonly why: "goal"; readonly repo: string };

/** A secret of one of the several repositories it may write in. */
interface Elsewhere {
  readonly name: string;
  readonly repo: string;
  readonly ownerId: number;
}

interface Reach {
  /** Repositories it may write in that its person's own secrets are chosen for: at most MAX_ASKED. */
  readonly alsoIn: readonly number[];
  /** The one repository it may write in, when it has no goal in one and there's just one. */
  readonly only:
    | { readonly repo: DirectoryRepo; readonly private: boolean }
    | undefined;
  /** With no goal and several it may write in: those, at most Views.WRITES_NAMED. */
  readonly several: readonly DirectoryRepo[];
  readonly left: readonly Left[];
  readonly elsewhere: readonly Elsewhere[];
}

const NONE: Reach = {
  alsoIn: [],
  only: undefined,
  several: [],
  left: [],
  elsewhere: [],
};

interface Call {
  readonly env: Bindings;
  readonly directory: Reads;
  /** api's own `codespaces-start` claim for the agent. */
  readonly token: string;
}

/** The agent, as auth says of it. */
interface Agent {
  readonly agentId: number;
  /** The account it belongs to, whose Tenant is its home. */
  readonly homeId: number;
  readonly chain: readonly number[];
  readonly personId: number;
}

/**
 * Which repositories to ask about, at most MAX_ASKED: first those that settle the most secrets, one yes being enough
 * for each, then the others, so that one repository's no needn't leave a secret out.
 */
function toAsk(
  chosen: readonly { readonly repoIds: readonly number[] }[],
  writes: ReadonlySet<number>,
): number[] {
  const asked: number[] = [];
  let open = chosen.map((c) => c.repoIds.filter((id) => writes.has(id)));
  while (asked.length < Codespaces.MAX_ASKED) {
    const counts = new Map<number, number>();
    for (const ids of open)
      for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    const [most] = [...counts].sort(([a, m], [b, n]) =>
      n === m ? a - b : n - m,
    );
    if (most === undefined) break;
    asked.push(most[0]);
    open = open.filter((ids) => !ids.includes(most[0]));
  }
  for (const id of writes) {
    if (asked.length >= Codespaces.MAX_ASKED) break;
    if (!asked.includes(id)) asked.push(id);
  }
  return asked;
}

/** Each of `ids` that says the agent may write in it now, and whether it's private: a call to each. */
async function mayWrite(
  call: Call,
  agent: Agent,
  ids: readonly number[],
): Promise<ReadonlyMap<number, boolean>> {
  const answers = await Promise.all(
    ids.map(async (id) => ({
      id,
      answer: await CodespacesRepo.mayWrite(
        { RepoDomain: call.env.RepoDomain, token: call.token },
        id,
        { ownerId: agent.homeId, chain: agent.chain },
      ),
    })),
  );
  const yes = new Map<number, boolean>();
  for (const { id, answer } of answers)
    if (answer.may) yes.set(id, answer.private);
  return yes;
}

/** What `repos` and their organizations keep that a start there would have: a call to each. */
async function namesIn(
  keys: CodespacesClient.Access,
  agentId: number,
  repos: readonly DirectoryRepo[],
  yes: ReadonlyMap<number, boolean>,
): Promise<Elsewhere[]> {
  const found = await Promise.all(
    repos.flatMap((repo) => {
      const query: Codespaces.StartQuery = {
        repoId: repo.id,
        private: yes.get(repo.id) === true,
        agentId,
      };
      const scopes: Codespaces.Scope[] = [
        { kind: "repository", repoId: repo.id },
        ...(repo.ownerType === "Organization"
          ? [{ kind: "account" as const, accountId: repo.ownerId }]
          : []),
      ];
      return scopes.map(async (scope) =>
        (await CodespacesClient.forStart(keys, scope, query)).secrets.map(
          (s): Elsewhere => ({
            name: s.name,
            repo: repo.owner + "/" + repo.name,
            ownerId: repo.ownerId,
          }),
        ),
      );
    }),
  );
  // The nearer level's first, as a start there would have it.
  const once = new Map<string, Elsewhere>();
  for (const e of found.flat()) {
    const key = e.repo + " " + e.name;
    if (!once.has(key)) once.set(key, e);
  }
  return [...once.values()];
}

const withGoalThere = (e: Elsewhere): Left => ({
  name: e.name,
  why: "goal",
  repo: e.repo,
});

/**
 * None of the routes asked through this answers 404 itself, so one means that its object still runs a version from before the
 * route: a busy object keeps its version for some minutes after a deploy. That passes, so it's a 503, which a start
 * is asked again after (the engine takes any 4xx as final).
 */
async function orAgain<T>(asked: Promise<T>): Promise<T> {
  try {
    return await asked;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404)
      throw new HttpError({
        status: 503,
        type: "unavailable",
        message:
          "githost was just updated, and part of it isn't yet: try again",
      });
    throw error;
  }
}

/**
 * What `agent`'s start has beyond `goal`, its goal's repository where it may write (undefined: none). `name`: only what
 * decides that one secret's use, with nothing to say of the others.
 */
async function of(
  call: Call,
  agent: Agent,
  goal: DirectoryRepo | undefined,
  name: string | null,
): Promise<Reach> {
  const { env, token } = call;
  const keys: CodespacesClient.Access = { KeysDomain: env.KeysDomain, token };
  const { secrets: chosen } = await orAgain(
    CodespacesClient.chosenFor(
      keys,
      { kind: "account", accountId: agent.personId },
      { agentId: agent.agentId, repoId: goal?.id ?? null, name },
    ),
  );
  if (goal !== undefined && chosen.length === 0) return NONE;
  const ids = [...new Set(chosen.flatMap((c) => c.repoIds))];
  const looked = ids.slice(0, MAX_AMONG);
  const home = await orAgain(
    TenantClient.agentWrites(
      { TenantDomain: env.TenantDomain, token },
      { tenantId: agent.homeId },
      looked,
    ),
  );
  const writes = new Set(home.among);
  const asked = toAsk(chosen, writes);
  const first = goal === undefined ? home.first : [];
  const yes = await mayWrite(call, agent, [...new Set([...asked, ...first])]);
  const alsoIn = ids.filter((id) => yes.has(id)).slice(0, Codespaces.MAX_ASKED);

  const left: Left[] = [];
  if (name === null)
    for (const c of chosen) {
      if (c.repoIds.some((id) => alsoIn.includes(id))) continue;
      const unasked =
        c.repoIds.some((id) => writes.has(id) && !asked.includes(id)) ||
        (c.byName && (c.more || c.repoIds.some((id) => !looked.includes(id))));
      if (unasked) left.push({ name: c.name, why: "not-asked" });
      else if (c.byName)
        left.push({
          name: c.name,
          why: c.repoIds.length === 0 ? "no-repository" : "no-write",
        });
    }

  const may = first.filter((id) => yes.has(id));
  if (may.length === 0) return { ...NONE, alsoIn, left };
  const found = await reposByIds(call.directory, may);
  const repos = may.flatMap((id) => found.get(id) ?? []);
  const [one] = repos;
  if (!home.several && may.length === 1 && one !== undefined)
    return {
      alsoIn,
      only: { repo: one, private: yes.get(one.id) === true },
      several: [],
      left,
      elsewhere: [],
    };
  return {
    alsoIn,
    only: undefined,
    several: repos,
    left,
    elsewhere:
      name === null ? await namesIn(keys, agent.agentId, repos, yes) : [],
  };
}

export type { Elsewhere, Left, Reach };
export { NONE, of, orAgain, withGoalThere };
