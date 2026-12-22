// The saved keys an agent's start gets, beside its secrets (secrets-ops.ts), in its own container or as its session is
// launched in its person's codespace (githost#757). Never a value: the engine makes a stand-in for each, and githost is
// asked again at every use (key-ops.ts), so nothing here is leave to use one.
//
// A name once, the nearest key's: the repository it works in, the other repositories that gave it one, that
// repository's organization, its own organization, then its person's. That's settled here, once a start: a nearer key
// saved later waits for the next.
//
// Where an agent works is the start's own answer (resolveFor): its goal's repository, else the only one it may write in.
// An organization's key given to a repository comes with that alone. With several and no goal it gets none of those, and
// is told each one's name and where a goal would bring it.
//
// Subrequests, at most 17: its home for where it was given one (1), and the keys objects of SESSION_REPOS repositories
// and MAX_ACCOUNTS accounts (1 each).
import type { DirectoryRepo } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Keys from "@githost/repo/keys";
import * as KeysClient from "@githost/repo/keys-client";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import { SESSION_REPOS } from "../routes.ts";
import * as SecretsReach from "./secrets-reach.ts";

/** Most keys an agent is told of as it starts (Keys.MAX_HELD). */
const MAX_HELD = 32;
/** Most people and organizations asked: its person, its own organization, and those it may write in. */
const MAX_ACCOUNTS = 8;

/** Whose keys, and where it works. */
interface For {
  readonly agentId: number;
  readonly homeId: number;
  readonly personId: number;
  readonly repo: DirectoryRepo | undefined;
  /** With no one repository to work in, those it may write in (SecretsReach.Reach's `several`). */
  readonly several: readonly DirectoryRepo[];
}

/** One it's given, and whose keys object has it: `r12`, `a5`. */
interface StartKey extends Keys.Held {
  readonly scope: string;
}

interface StartKeys {
  readonly keys: readonly StartKey[];
  /** What it isn't given, by name. */
  readonly left: readonly SecretsReach.Left[];
}

/** api's own claim for the agent, for the keys objects: they answer the engine's the same. */
const keyClaim = (env: Bindings, agentId: number): Promise<string> =>
  serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "key",
      acting: { kind: "for", id: agentId },
      rid: crypto.randomUUID(),
    },
    Date.now(),
  );

/**
 * A keys object on the version before a deploy takes these questions from the engine alone, or for a repository's keys
 * alone: a 403 to api's own claim, or a 404, is that, and passes (SecretsReach.orAgain).
 */
const keysAgain = <T>(asked: Promise<T>): Promise<T> =>
  SecretsReach.orAgain(
    asked.catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 403)
        throw new HttpError({ status: 404, message: "not on its version yet" });
      throw error;
    }),
  );

async function of(env: Bindings, agent: For): Promise<StartKeys> {
  const { agentId, homeId, personId, repo, several } = agent;
  const where = await TenantClient.agentKeys(
    {
      TenantDomain: env.TenantDomain,
      token: await serviceClaim(
        env.SERVICE_KEYS,
        {
          callee: "repo",
          purpose: "reach",
          acting: { kind: "for", id: agentId },
          rid: crypto.randomUUID(),
        },
        Date.now(),
      ),
    },
    { tenantId: homeId },
    agentId,
  );
  const token = await keyClaim(env, agentId);
  const keys: KeysClient.Access = { KeysDomain: env.KeysDomain, token };

  // The one it works in first: two may have a key of one name.
  const repoIds = [...where.repoIds].sort(
    (a, b) => Number(b === repo?.id) - Number(a === repo?.id),
  );
  const organizationOf = (r: DirectoryRepo): number[] =>
    r.ownerType === "Organization" ? [r.ownerId] : [];
  const given = where.accountIds;
  const accountIds = [
    ...new Set([
      ...(repo === undefined ? [] : organizationOf(repo)),
      ...given.filter((id) => id === homeId && id !== personId),
      ...several.flatMap(organizationOf),
      ...given.filter((id) => id !== personId),
      ...given.filter((id) => id === personId),
    ]),
  ];
  if (
    where.more ||
    repoIds.length > SESSION_REPOS ||
    accountIds.length > MAX_ACCOUNTS
  )
    console.error(
      "start-keys: agent " +
        String(agentId) +
        " was given keys in more places than a start asks: " +
        String(repoIds.length) +
        " repositories, " +
        String(accountIds.length) +
        " accounts",
    );
  const answers = await Promise.all([
    ...repoIds.slice(0, SESSION_REPOS).map(async (repoId) => ({
      scope: "r" + String(repoId),
      held: await keysAgain(KeysClient.held(keys, { repoId })),
    })),
    ...accountIds.slice(0, MAX_ACCOUNTS).map(async (accountId) => ({
      scope: "a" + String(accountId),
      held: await keysAgain(
        KeysClient.held(
          keys,
          { accountId },
          {
            repoId: repo?.id ?? null,
            homeId,
            among: several
              .filter((r) => r.ownerId === accountId)
              .map((r) => r.id),
          },
        ),
      ),
    })),
  ]);

  const nearest = new Map<string, StartKey>();
  for (const { scope, held } of answers)
    for (const key of held.keys)
      if (!nearest.has(key.name)) nearest.set(key.name, { ...key, scope });
  const all = [...nearest.values()];
  const names = new Map(
    several.map((r) => [r.id, r.owner + "/" + r.name] as const),
  );
  return {
    keys: all.slice(0, MAX_HELD),
    left: [
      ...all
        .slice(MAX_HELD)
        .map(({ name }): SecretsReach.Left => ({ name, why: "too-many" })),
      ...answers.flatMap(({ held }) =>
        held.left.flatMap(({ name, repoId }): SecretsReach.Left[] => {
          const at = names.get(repoId);
          return at === undefined || nearest.has(name)
            ? []
            : [{ name, why: "goal", repo: at }];
        }),
      ),
    ],
  };
}

export type { StartKey };
export { keyClaim, keysAgain, of };
