// GitHub's user, bot and organization JSON (docs/api/v3.md): snake_case, our additions as extra
// fields only. Accounts come in as the directory names them (an id, a login, a kind); a front
// resolves the ids a Domain answered with in one bulk directory read, then shapes them here.
import { iso } from "./time.ts";
import type { AgentWaits } from "@githost/lib/causes";

export type AccountType = "User" | "Bot" | "Organization";

/** An account as the shapes need it: the directory's names, and the profile when shown in full. */
export interface Account {
  readonly id: number;
  readonly login: string;
  readonly type: AccountType;
  readonly siteAdmin?: boolean | undefined;
  readonly name?: string | null | undefined;
  readonly bio?: string | null | undefined;
  readonly createdAt?: number | null | undefined;
  /** A Bot's owner (our `agent_owner`); undefined for others. */
  readonly owner?: AgentOwner | null | undefined;
  /** Why a Bot reads nothing now: it's stopped, retired or revoked (githost#200). */
  readonly waits?: AgentWaits | undefined;
}

/** Our `agent_owner`: a Bot's owner, `{login, type}` (type null when not known). */
export interface AgentOwner {
  readonly login: string;
  readonly type: AccountType | null;
}

/**
 * Who a CI job's token writes as, as GitHub shows it: its login and its id there, which workflows and
 * actions compare (finding the comment they left last time). The id is no account's here.
 */
export const JOB_USER: Account = {
  id: 41898282,
  login: "github-actions[bot]",
  type: "Bot",
};

/**
 * Who githost's own check runs are by (the `overlaps` check), shown as an App's bot would be. Its id
 * is no account's here or on GitHub.
 */
export const GITHOST_USER: Account = {
  id: -2,
  login: "githost[bot]",
  type: "Bot",
};

/** Who a repository's mods write as (directory's MODS_ID). Its id is no account's here either. */
export const MODS_USER: Account = {
  id: 41898283,
  login: "githost-mods[bot]",
  type: "Bot",
};

/** GraphQL's largest `Int`: it's 32-bit signed, and a value past it fails the whole query. */
export const MAX_GRAPHQL_INT = 2 ** 31 - 1;

/**
 * An id as GraphQL's `databaseId` answers it: itself where an `Int` holds it, else null, which the
 * nullable field allows, so the rest of the answer stands. Agents made before their ids were kept
 * under 2^31 (directory LEGACY_AGENT_IDS) are past it; GitHub's User, Bot and Organization have no
 * `fullDatabaseId` to carry them, and their node `id` still names them.
 */
export const graphqlDatabaseId = (id: number): number | null =>
  id <= MAX_GRAPHQL_INT ? id : null;

/** GitHub's REST `node_id` for an account: base64 of `<prefix>_<id>`. */
export const accountNodeId = (type: AccountType, id: number): string =>
  btoa(
    (type === "Organization" ? "O" : type === "Bot" ? "BOT" : "U") + "_" + id,
  ).replace(/=+$/, "");

/**
 * An account's page: a person's or an organization's at `/<login>`, an agent's at `/agents/<owner>/<name>`, as the
 * web's own links are. Its slash stays a slash: `/<owner>%2F<name>` is no page.
 */
const profilePath = (login: string): string =>
  login.includes("/")
    ? "/agents/" + login.split("/").map(encodeURIComponent).join("/")
    : "/" + encodeURIComponent(login);

/** GitHub's "simple user": an owner, an actor, a collaborator. */
export function simpleUser(origin: string, a: Account) {
  const login = encodeURIComponent(a.login);
  const api =
    origin +
    "/api/v3/" +
    (a.type === "Organization" ? "orgs" : "users") +
    "/" +
    login;
  const users = origin + "/api/v3/users/" + login;
  return {
    login: a.login,
    id: a.id,
    node_id: accountNodeId(a.type, a.id),
    avatar_url: origin + "/avatars/" + login,
    gravatar_id: "",
    url: api,
    html_url: origin + profilePath(a.login),
    followers_url: users + "/followers",
    following_url: users + "/following{/other_user}",
    gists_url: users + "/gists{/gist_id}",
    starred_url: users + "/starred{/owner}{/repo}",
    subscriptions_url: users + "/subscriptions",
    organizations_url: users + "/orgs",
    repos_url: api + "/repos",
    events_url: users + "/events{/privacy}",
    received_events_url: users + "/received_events",
    type: a.type,
    site_admin: a.siteAdmin === true,
    ...(a.type === "Bot" ? { agent_owner: a.owner ?? null } : {}),
  };
}

/** GitHub's full user (`GET /user`, `GET /users/:login`). */
export function fullUser(origin: string, a: Account) {
  const t = iso(a.createdAt);
  return {
    ...simpleUser(origin, a),
    name: a.name ?? null,
    company: null,
    blog: "",
    location: null,
    email: null,
    hireable: null,
    bio: a.bio ?? null,
    twitter_username: null,
    public_repos: 0,
    public_gists: 0,
    followers: 0,
    following: 0,
    created_at: t,
    updated_at: t,
  };
}
