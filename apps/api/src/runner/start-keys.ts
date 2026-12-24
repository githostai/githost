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
// A key passed over for a nearer one says so on its page, so its owner isn't left wondering why the agent never uses it:
// its account hears which, when that changed since the last start.
//
// Subrequests, at most 19: its home for where it was given one (1), the keys objects of SESSION_REPOS repositories
// and MAX_ACCOUNTS accounts (1 each), and MAX_TOLD of those accounts told (1 each).
import { failureLine } from "@githost/lib/failure-line";
import type { DirectoryRepo } from "@githost/directory/read";
import * as KeyPlace from "@githost/lib/key-place";
import type * as Keys from "@githost/repo/keys";
import * as KeysClient from "@githost/repo/keys-client";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import { SESSION_REPOS } from "../routes.ts";
import type * as SecretsReach from "./secrets-reach.ts";

/** Most keys an agent is told of as it starts (Keys.MAX_HELD). */
const MAX_HELD = 32;
/**
 * Most people and organizations asked. Its person and its own organization always are, and the one it works in: an
 * account's key goes to its own agents alone. Those past it are only where a goal would bring a key.
 */
const MAX_ACCOUNTS = 8;

/** Most accounts told at one start which keys were passed over; any others hear at the next. */
const MAX_TOLD = 2;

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

/** Tell the accounts whose keys were passed over, or no longer are. A start doesn't wait on their answering well. */
async function tellNearer(
  access: KeysClient.Access,
  answers: readonly {
    readonly scope: string;
    readonly held: Keys.HeldAnswer;
  }[],
  nearest: ReadonlyMap<string, StartKey>,
): Promise<void> {
  const changed = answers.flatMap(({ scope, held }) => {
    if (!scope.startsWith("a")) return [];
    const keys = held.keys.flatMap(({ key, name, nearer }) => {
      const id = KeyPlace.parseKeyId(key);
      const chosen = nearest.get(name)?.key ?? key;
      const now = chosen === key ? null : chosen;
      // Undefined: its repository's, which has nobody to tell.
      return id === undefined || nearer === undefined || nearer === now
        ? []
        : [{ number: id.number, nearer: now }];
    });
    return keys.length === 0
      ? []
      : [{ accountId: Number(scope.slice(1)), keys }];
  });
  await Promise.all(
    changed.slice(0, MAX_TOLD).map(async ({ accountId, keys }) => {
      try {
        await KeysClient.nearer(access, { accountId }, { keys });
      } catch (error) {
        console.error(failureLine("start keys: a" + String(accountId), error));
      }
    }),
  );
}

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
      ...given.filter((id) => id !== personId),
      ...given.filter((id) => id === personId),
      // Last, so the first left out: they say where a goal would bring a key, and give none now.
      ...several.flatMap(organizationOf),
    ]),
  ];
  const names = new Map(
    several.map((r) => [r.id, r.owner + "/" + r.name] as const),
  );
  // By name only where it may write now: the list keeps every repository that ever gave it a key.
  const unasked = new Set([
    ...repoIds.slice(SESSION_REPOS).map((id) => names.get(id) ?? ""),
    ...accountIds
      .slice(MAX_ACCOUNTS)
      .map((id) => several.find((r) => r.ownerId === id)?.owner ?? ""),
    ...(where.more ? [""] : []),
  ]);
  const answers = await Promise.all([
    ...repoIds.slice(0, SESSION_REPOS).map(async (repoId) => ({
      scope: "r" + String(repoId),
      held: await KeysClient.held(keys, { repoId }),
    })),
    ...accountIds.slice(0, MAX_ACCOUNTS).map(async (accountId) => ({
      scope: "a" + String(accountId),
      held: await KeysClient.held(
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
    })),
  ]);

  const nearest = new Map<string, StartKey>();
  for (const { scope, held } of answers)
    for (const key of held.keys)
      if (!nearest.has(key.name)) nearest.set(key.name, { ...key, scope });
  await tellNearer(keys, answers, nearest);
  const all = [...nearest.values()];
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
      ...[...unasked].map((name): SecretsReach.Left => ({
        name,
        why: "not-looked",
      })),
    ],
  };
}

export type { StartKey };
export { keyClaim, of };
