// Secrets as the Settings pages read and write them: GitHub's Codespaces and Actions secrets, at a person's, an
// organization's and a repository's level (Settings › Secrets and variables), in the stores REST uses, by the
// same decisions and checks. githost's two additions (docs/contributing/secrets.md): a secret
// can be held back (the value never enters a machine; the egress puts it in toward the hosts named), and a
// person's own Codespaces secret says which of their agents use it.
//
// A value never passes through here in clear: the browser seals it to the level's public key
// (islands/SealedValue.tsx), and the page passes on what it sealed.
//
// Who may: at an account, auth, which signs the one claim the account's keys object takes; at a repository, its
// Repo, on the viewer's seal.
//
// Bounds, in subrequests: at an account auth's claim (1, shared by a request's reads; a write asks its own,
// naming the secret), then each function's own: listSecrets, getSecret, publicKey and deleteSecret 1;
// orgSecrets 2 (its Repo, and whether the viewer owns the organization);
// putSecret 3 (what's selected checked: the agents in the directory, the repositories as the viewer reads
// them; the store); chosenFor 4 (the repositories', the agents' ids, then each one's names); repoChoices and agentChoices 1, with no claim.
import * as AgentsClient from "@githost/auth/agents-client";
import * as CodespacesAuth from "@githost/auth/codespaces-client";
import { isAgentId, namedByIds, ownerRepos } from "@githost/directory/read";
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import { LOGIN_NAME, mayRunAgents } from "@githost/lib/secret-names";
import * as CiClient from "@githost/repo/ci-client";
import type * as Codespaces from "@githost/repo/codespaces";
import * as CodespacesClient from "@githost/repo/codespaces-client";
import * as CodespacesRepo from "@githost/repo/codespaces-repo-client";
import * as ReadsClient from "@githost/repo/reads";
import { checkSelections, heldBackPlace } from "@githost/rest/secrets";
import * as Tenant from "@githost/repo/tenant";
import { onTenant } from "../account/on-tenant";
import { environmentSettingsPath } from "../format";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";

/** GitHub's two kinds a page here sets. */
export type Kind = "codespaces" | "actions";

/** Whose secrets: a person's own (Codespaces only, as on GitHub), an organization's, or a repository's. */
export type Level =
  | { readonly kind: "user"; readonly id: number; readonly login: string }
  | {
      readonly kind: "organization";
      readonly id: number;
      readonly login: string;
    }
  | {
      readonly kind: "repository";
      readonly id: number;
      readonly name: string;
      /** The organization it belongs to, whose secrets may reach it too; undefined: a person's, or an environment's page. */
      readonly org?:
        | { readonly id: number; readonly login: string }
        | undefined;
      /** One of its environments, whose own (Actions) secrets these are; undefined: the repository's. */
      readonly environment?: string | undefined;
    };

/** A level's secrets of one kind. */
export interface Place {
  readonly level: Level;
  readonly kind: Kind;
  /** Whether the viewer may change them, for what the page offers: someone who may only read the names sees the list. */
  readonly mayChange: boolean;
}

/** GitHub's: every repository, the private ones, or those selected (an account's level). */
export type Visibility = "all" | "private" | "selected";

/**
 * Held back: the hosts the egress puts the value in toward, and in which headers and calls when they were
 * said (carried as they came: the page shows and changes hosts alone).
 */
export interface HeldBack {
  readonly hosts: readonly string[];
  readonly headers?: unknown;
  readonly calls?: unknown;
}

/** One secret as a page shows it: never its value. */
export interface Secret {
  readonly name: string;
  readonly updatedAt: number;
  /** An account's level; a repository's own is for itself alone. */
  readonly visibility: Visibility | undefined;
  /** null: GitHub's own, its value in the machine's environment. */
  readonly heldBack: HeldBack | null;
  /** Whether where it may go lets agents run on it, were it a Claude credential. */
  readonly mayRunAgents: boolean;
  /** A person's own: all their agents, or those selected. */
  readonly agents: "all" | "selected" | undefined;
}

/** A secret as its level's list shows it. */
export interface ListedSecret extends Secret {
  /** Whether it's selected for no agent, one or several: those `agents` "selected" gives it to, named on its own page. */
  readonly selectedAgents: Codespaces.SecretListed["selectedAgents"];
  /** It's for the repositories chosen, and none is: nobody gets it. */
  readonly forNoRepo: boolean;
  /** When its value was last saved, apart from who gets it; undefined where that isn't known. */
  readonly valueAt: number | undefined;
  /** By whom; undefined where that isn't known, or isn't the viewer's to know. */
  readonly valueBy: SavedBy | undefined;
}

export interface SavedBy {
  /** undefined: gone since. */
  readonly login: string | undefined;
  readonly byViewer: boolean;
}

/** The most a level keeps (GitHub's 100), so one page lists them all. */
export const SECRETS_LISTED = 100;
/** The most repositories or agents a form offers to choose from. */
export const CHOICES_LISTED = 100;

const seg = encodeURIComponent;

/** The page's own address: GitHub's, where githost has the same page. */
export function pagePath(
  p: Place,
  rest: "" | "new" | { edit: string } = "",
): string {
  const l = p.level;
  const tail =
    rest === "" ? "" : rest === "new" ? "/new" : `/${seg(rest.edit)}`;
  if (l.kind === "user")
    return rest === ""
      ? "/settings/codespaces"
      : rest === "new"
        ? "/settings/codespaces/secrets/new"
        : `/settings/codespaces/secrets/${seg(rest.edit)}/edit`;
  if (l.kind === "organization")
    return `/orgs/${seg(l.login)}/settings/secrets/${p.kind}${tail}`;
  if (l.environment !== undefined)
    return `${environmentSettingsPath(l.name, l.environment)}/secrets${tail}`;
  const [owner = "", repo = ""] = l.name.split("/");
  return `/${seg(owner)}/${seg(repo)}/settings/secrets/${p.kind}${tail}`;
}

type Account = Exclude<Level, { kind: "repository" }>;

const scopeOf = (p: Place, l: Account): Codespaces.Scope =>
  p.kind === "actions"
    ? { kind: "account", accountId: l.id, actions: true }
    : { kind: "account", accountId: l.id };

/** A request's read claims, by account: its reads share one. */
const readClaims = new WeakMap<
  Services,
  Map<number, Promise<CodespacesClient.Access>>
>();

/** auth's decision on an account's secrets, and the claim its keys object takes (1). `name`: the secret a write names. */
async function decide(
  s: Services,
  l: Account,
  name?: string,
): Promise<CodespacesClient.Access & { readonly write: Codespaces.Write }> {
  const e = await s.env();
  const claimed = await s.withSeal((on) => {
    s.budget.spend("auth codespaces claim");
    return CodespacesAuth.claim(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      { accountId: l.id },
      name === undefined
        ? { for: "codespaces", write: false }
        : { for: "codespaces", write: true, name },
    );
  });
  return {
    KeysDomain: e.KeysDomain,
    token: claimed.token,
    write: { actor: claimed.actor, home: null },
  };
}

function mayRead(s: Services, l: Account): Promise<CodespacesClient.Access> {
  const mine =
    readClaims.get(s) ?? new Map<number, Promise<CodespacesClient.Access>>();
  readClaims.set(s, mine);
  const access = mine.get(l.id) ?? decide(s, l);
  mine.set(l.id, access);
  return access;
}

/** One call to an account's keys object. */
async function onKeys<T, A extends CodespacesClient.Access>(
  s: Services,
  what: string,
  access: Promise<A>,
  call: (access: A) => Promise<T>,
): Promise<T> {
  const a = await access;
  s.budget.spend(what);
  return call(a);
}

const secretOf = (l: Level, v: Codespaces.SecretVal): Secret => ({
  name: v.name,
  updatedAt: v.updatedAt,
  visibility: l.kind === "repository" ? undefined : v.visibility,
  heldBack: v.place,
  mayRunAgents: mayRunAgents(v.place),
  agents: l.kind === "user" ? v.agents : undefined,
});

/** A repository's own Actions secret: a name and a date. */
const ciSecretOf = (v: { name: string; updatedAt: number }): Secret => ({
  name: v.name,
  updatedAt: v.updatedAt,
  visibility: undefined,
  heldBack: null,
  mayRunAgents: false,
  agents: undefined,
});

type Saved = Pick<Codespaces.SecretVal, "valueBy">;

/**
 * Who saved each one's value, by id (1 call): after a leak, "is this one the replacement?" is a question of who saved it,
 * and when (githost#1072). For whoever may change them.
 */
async function savers(
  s: Services,
  p: Place,
  secrets: readonly Saved[],
): Promise<(v: Saved) => SavedBy | undefined> {
  const ids = [...new Set(secrets.flatMap((v) => v.valueBy ?? []))];
  if (!p.mayChange || ids.length === 0) return () => undefined;
  try {
    s.budget.spend("directory names by id");
    const { agents, accounts } = await namedByIds(await s.directory(), ids);
    return ({ valueBy: id }) =>
      id === undefined
        ? undefined
        : {
            login: (isAgentId(id) ? agents.get(id) : accounts.get(id))?.login,
            byViewer: id === s.viewerId,
          };
  } catch (error) {
    // The list is what the page is for, and says when without who.
    console.error(failureLine("secrets page: who saved them", error));
    return () => undefined;
  }
}

/** The place's secrets, all of them. */
export async function listSecrets(
  s: Services,
  p: Place,
): Promise<ListedSecret[]> {
  const l = p.level;
  if (l.kind !== "repository") {
    const { secrets } = await onKeys(s, "keys secrets", mayRead(s, l), (a) =>
      CodespacesClient.list(a, scopeOf(p, l), SECRETS_LISTED, 0),
    );
    const by = await savers(s, p, secrets);
    return secrets.map((v) => ({
      ...secretOf(l, v),
      selectedAgents: v.selectedAgents,
      forNoRepo: v.forNoRepo,
      valueAt: v.valueAt,
      valueBy: by(v),
    }));
  }
  if (p.kind === "actions") {
    const { secrets } = await onRepo(s, "repo ci secrets", (a) =>
      CiClient.listSecrets(a, l.id, l.environment, SECRETS_LISTED, 0),
    );
    const by = await savers(s, p, secrets);
    return secrets.map((v) => ({
      ...ciSecretOf(v),
      selectedAgents: 0 as const,
      forNoRepo: false,
      // Its date moves with its value alone.
      valueAt: v.updatedAt,
      valueBy: by(v),
    }));
  }
  const { secrets } = await onRepo(s, "repo codespaces secrets", (a) =>
    CodespacesRepo.list(a, l.id, SECRETS_LISTED, 0),
  );
  const by = await savers(s, p, secrets);
  return secrets.map((v) => ({
    ...secretOf(l, v),
    selectedAgents: 0 as const,
    forNoRepo: false,
    valueAt: v.valueAt,
    valueBy: by(v),
  }));
}

/** An organization's secrets as one of its repositories' pages lists them. */
export interface OrgSecrets {
  readonly org: string;
  /** Those that reach the repository, names and dates; undefined: they couldn't be read, which is never "none". */
  readonly secrets:
    | readonly { readonly name: string; readonly updatedAt: number }[]
    | undefined;
  /** Whether the viewer is one of the organization's owners, who change them. */
  readonly mayChange: boolean;
}

/** Those of the repository's organization's that reach it, as its Repo answers them (2 calls); undefined where it has none. */
export async function orgSecrets(
  s: Services,
  p: Place,
): Promise<OrgSecrets | undefined> {
  const l = p.level;
  if (l.kind !== "repository" || l.org === undefined) return undefined;
  const { id, login } = l.org;
  const viewer = s.viewerId;
  // Either one's failure leaves the repository's own list, which the page is for first.
  const orUndefined = async <T>(
    what: string,
    read: Promise<T>,
  ): Promise<T | undefined> => {
    try {
      return await read;
    } catch (error) {
      console.error(failureLine(`secrets page: ${what} wasn't read`, error));
      return undefined;
    }
  };
  const [reaching, which] = await Promise.all([
    orUndefined(
      "the organization's secrets",
      onRepo(s, "repo organization secrets", (a) =>
        p.kind === "actions"
          ? CiClient.listOrgSecrets(a, l.id, SECRETS_LISTED, 0)
          : CodespacesRepo.listOrg(a, l.id, SECRETS_LISTED, 0),
      ),
    ),
    viewer === null
      ? null
      : // Null for someone outside the organization, who is no owner.
        orUndefined(
          "who owns the organization",
          onTenant(s, "tenant members which", (t) =>
            Tenant.membersWhich(t, { tenantId: id }, { ids: [viewer] }),
          ),
        ),
  ]);
  return {
    org: login,
    secrets: reaching?.secrets,
    mayChange: viewer !== null && (which?.owners.includes(viewer) ?? false),
  };
}

/** A person's Codespaces secrets as making an agent offers them (2 calls). */
export interface SecretChoices {
  /** Those for the agents selected: the new one may be given each. */
  readonly offered: readonly string[];
  /** Those every agent of theirs uses, this one too. */
  readonly everyAgents: readonly string[];
}

/** What the person may give an agent they're making. The Remote Control login isn't one: it goes by that setting. */
export async function secretChoices(
  s: Services,
  level: Extract<Level, { kind: "user" }>,
): Promise<SecretChoices> {
  const all = (
    await listSecrets(s, { level, kind: "codespaces", mayChange: true })
  ).filter((v) => v.name !== LOGIN_NAME);
  return {
    offered: all.filter((v) => v.agents === "selected").map((v) => v.name),
    everyAgents: all.filter((v) => v.agents === "all").map((v) => v.name),
  };
}

/** One secret, or undefined when there's none of that name. */
export async function getSecret(
  s: Services,
  p: Place,
  name: string,
): Promise<Secret | undefined> {
  const l = p.level;
  try {
    if (l.kind !== "repository")
      return secretOf(
        l,
        await onKeys(s, "keys secret", mayRead(s, l), (a) =>
          CodespacesClient.get(a, scopeOf(p, l), name),
        ),
      );
    if (p.kind === "actions")
      return ciSecretOf(
        await onRepo(s, "repo ci secret", (a) =>
          CiClient.getSecret(a, l.id, l.environment, name),
        ),
      );
    return secretOf(
      l,
      await onRepo(s, "repo codespaces secret", (a) =>
        CodespacesRepo.get(a, l.id, name),
      ),
    );
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
}

/** The level's public key, which the browser seals a value to. */
export async function publicKey(
  s: Services,
  p: Place,
): Promise<Codespaces.PublicKey> {
  const l = p.level;
  if (l.kind !== "repository")
    return onKeys(s, "keys public key", mayRead(s, l), (a) =>
      CodespacesClient.publicKey(a, scopeOf(p, l)),
    );
  return p.kind === "actions"
    ? onRepo(s, "repo ci secrets key", (a) => CiClient.secretsKey(a, l.id))
    : onRepo(s, "repo codespaces key", (a) =>
        CodespacesRepo.publicKey(a, l.id),
      );
}

/** What a save sends, past the name: each field absent is kept as it is. */
export interface SecretPut {
  /** GitHub's sealed value; absent: the value it has stays. */
  readonly sealed?: { readonly encryptedValue: string; readonly keyId: string };
  readonly visibility?: Visibility;
  readonly selectedRepositoryIds?: readonly number[];
  /** null: clear it (the value goes in the environment again). */
  readonly heldBack?: HeldBack | null;
  readonly agents?: "all" | "selected";
  readonly selectedAgentIds?: readonly number[];
}

/** Of these repositories (at most ReadsClient.MAX_READABLE), those the viewer reads. 1 call. */
export const readableIds = (
  s: Services,
  ids: readonly number[],
): Promise<ReadsClient.ReadableAnswer> =>
  s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, { names: [], ids });
  });

/** Save one, new or not. */
export async function putSecret(
  s: Services,
  p: Place,
  name: string,
  put: SecretPut,
): Promise<void> {
  const l = p.level;
  const held = put.heldBack;
  const place =
    held === undefined || held === null ? held : heldBackPlace(name, held);
  if (l.kind === "repository") {
    const sealed = put.sealed;
    const value =
      sealed === undefined
        ? {}
        : { encrypted_value: sealed.encryptedValue, key_id: sealed.keyId };
    if (p.kind === "actions")
      await onRepo(s, "repo ci secret put", (a) =>
        CiClient.putSecret(a, l.id, l.environment, name, value),
      );
    else
      await onRepo(s, "repo codespaces secret put", (a) =>
        CodespacesRepo.put(a, l.id, name, {
          ...value,
          ...(place === undefined ? {} : { where: place }),
        }),
      );
    return;
  }
  const access = decide(s, l, name);
  const repos = put.selectedRepositoryIds;
  const agents = put.selectedAgentIds;
  if ((repos?.length ?? 0) + (agents?.length ?? 0) > 0) {
    s.budget.spend("directory selections");
    await checkSelections(
      await s.directory(),
      (ids) => readableIds(s, ids),
      {
        type: l.kind === "user" ? "User" : "Organization",
        accountId: l.id,
      },
      repos ?? [],
      agents ?? [],
    );
  }
  await onKeys(s, "keys secret put", access, (a) =>
    CodespacesClient.put(
      a,
      scopeOf(p, l),
      name,
      {
        ...(put.sealed === undefined
          ? {}
          : {
              value: {
                encrypted: put.sealed.encryptedValue,
                keyId: put.sealed.keyId,
              },
            }),
        ...(put.visibility === undefined ? {} : { visibility: put.visibility }),
        ...(repos === undefined ? {} : { selected: repos }),
        ...(place === undefined ? {} : { place }),
        ...(put.agents === undefined ? {} : { agents: put.agents }),
        ...(agents === undefined ? {} : { selectedAgents: agents }),
      },
      a.write,
    ),
  );
}

/** Delete one. */
export async function deleteSecret(
  s: Services,
  p: Place,
  name: string,
): Promise<void> {
  const l = p.level;
  if (l.kind !== "repository")
    await onKeys(s, "keys secret delete", decide(s, l, name), (a) =>
      CodespacesClient.remove(a, scopeOf(p, l), name, a.write),
    );
  else if (p.kind === "actions")
    await onRepo(s, "repo ci secret delete", (a) =>
      CiClient.deleteSecret(a, l.id, l.environment, name),
    );
  else
    await onRepo(s, "repo codespaces secret delete", (a) =>
      CodespacesRepo.remove(a, l.id, name),
    );
}

/** A repository or an agent a form offers, by id. */
export interface Choice {
  readonly id: number;
  readonly name: string;
}

/** What an account's secret is selected for: how many, and of the first CHOICES_LISTED those the viewer may be shown, by name. */
export interface Chosen {
  readonly repos: { readonly total: number; readonly items: readonly Choice[] };
  readonly agents: {
    readonly total: number;
    readonly items: readonly Choice[];
  };
  /** An agent gave it to one it made, which keeps it in a list saved without its maker. */
  readonly passedOn: boolean;
}

export const NONE_CHOSEN: Chosen = {
  repos: { total: 0, items: [] },
  agents: { total: 0, items: [] },
  passedOn: false,
};

/** The repositories and the agents a secret is selected for, each only when asked. */
export async function chosenFor(
  s: Services,
  p: Place,
  name: string,
  ask: { readonly repos: boolean; readonly agents: boolean },
): Promise<Chosen> {
  const l = p.level;
  if (l.kind === "repository" || (!ask.repos && !ask.agents))
    return NONE_CHOSEN;
  const access = mayRead(s, l);
  const scope = scopeOf(p, l);
  const [repos, agents] = await Promise.all([
    ask.repos
      ? onKeys(s, "keys selected repositories", access, (a) =>
          CodespacesClient.selected(a, scope, name, CHOICES_LISTED, 0),
        )
      : { totalCount: 0, repoIds: [] },
    ask.agents
      ? onKeys(s, "keys selected agents", access, (a) =>
          CodespacesClient.selectedAgents(a, scope, name, CHOICES_LISTED, 0),
        )
      : { totalCount: 0, agentIds: [], passedOn: false },
  ]);
  if (repos.repoIds.length + agents.agentIds.length === 0)
    return {
      repos: { total: repos.totalCount, items: [] },
      agents: { total: agents.totalCount, items: [] },
      passedOn: agents.passedOn,
    };
  const agentNames = async () => {
    if (agents.agentIds.length === 0) return undefined;
    s.budget.spend("directory names by id");
    return (await namedByIds(await s.directory(), agents.agentIds)).agents;
  };
  // A repository is named only where the viewer reads it now: they may have lost it since they chose it.
  const [named, read] = await Promise.all([
    agentNames(),
    repos.repoIds.length === 0 ? undefined : readableIds(s, repos.repoIds),
  ]);
  const byId = new Map(read?.found.map((f) => [f.repo.repoId, f.repo]));
  return {
    repos: {
      total: repos.totalCount,
      items: repos.repoIds.flatMap((id) => {
        const r = byId.get(id);
        return r === undefined
          ? []
          : [{ id, name: `${r.ownerLogin}/${r.name}` }];
      }),
    },
    agents: {
      total: agents.totalCount,
      items: agents.agentIds.flatMap((id) => {
        const a = named?.get(id);
        return a === undefined ? [] : [{ id, name: a.login }];
      }),
    },
    passedOn: agents.passedOn,
  };
}

/** The repositories a secret at this level may be selected for, by name: a person's, the ones they reach; an organization's, its own. */
export async function repoChoices(s: Services, l: Level): Promise<Choice[]> {
  if (l.kind === "organization") {
    s.budget.spend("directory repos of owner");
    const page = await ownerRepos(
      await s.directory(),
      l.id,
      "",
      CHOICES_LISTED,
    );
    return page.items.map((r) => ({ id: r.id, name: `${r.owner}/${r.name}` }));
  }
  const page = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads repos");
    return ReadsClient.repos(reads, {
      sort: "name",
      cursor: null,
      limit: CHOICES_LISTED,
    });
  });
  return page.repos.map((r) => ({
    id: r.repoId,
    name: `${r.ownerLogin}/${r.name}`,
  }));
}

/** A person's own agents by name, to choose which use a secret. A retired one uses nothing, so it isn't offered. */
export async function agentChoices(s: Services, l: Level): Promise<Choice[]> {
  const e = await s.env();
  const page = await s.withSeal((on) => {
    s.budget.spend("auth agents");
    return AgentsClient.listAgents(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      { accountId: l.id },
      { after: null, limit: CHOICES_LISTED, creator: null },
    );
  });
  return page.agents
    .filter((a) => !a.key.revoked)
    .map((a) => ({ id: a.key.accountId, name: a.key.login }));
}
