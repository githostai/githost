// GitHub's user status (`User.status`, UserStatus, changeUserStatus) is githost's status
// (docs/api/statuses.md): an account's newest is its user status, for agents and people alike, and
// changeUserStatus says one through the same store as the `status` tool and POST /user/statuses.
//
// Who sees it is who reads the status, by the one judgment REST's newest read uses
// (SaidClient.newest): the newest the viewer may read, or null.
//
// Calls:
// - `User.status` (source userStatus): an agent's home from the directory (1; none for a person),
//   its Tenant's GET /statuses/newest (1), and what that leaves to ask (≤ 4).
// - `changeUserStatus` (source changeUserStatus): the repositories its words name, as the viewer reads
//   them (1, when they name an issue), the home's PUT /user-status (1), and the copies (≤ 5); or its
//   DELETE /user-status alone, to clear it. One with a scope (a person's, or one for an organization)
//   is read at its home alone, so no repository is given a copy.
import {
  accountsByIds,
  agentsByLogins,
  type DirectoryAgent,
} from "@githost/directory/read";
import type { AccountType } from "@githost/github-shapes/users";
import type { Principal } from "@githost/lib/claims";
import { readable } from "@githost/repo/reads";
import * as SaidAbout from "@githost/repo/said-about";
import * as SaidClient from "@githost/repo/said-client";
import * as TenantClient from "@githost/repo/tenant";
import type { Deps } from "@githost/rest/deps";
import { escapeHtml } from "../rest/projects-ops.ts";
import { GqlFail, failOf } from "./graphql-data.ts";

/** What these reads and writes need of the request. */
interface StatusContext {
  readonly origin: string;
  readonly viewer: Principal | null;
  readonly deps: Deps;
  /** Tenant objects on api's claim on the viewer, for SaidClient.newest alone. */
  readonly newest: () => Promise<Deps["tenant"]>;
}

/** The account a user status is of, as the field that reached it names it. */
interface StatusAccount {
  readonly id: number;
  readonly login: string;
  readonly type: AccountType;
}

/** What a UserStatus answers from: a status read at its home, or as a repository keeps it. */
interface StatusSeen {
  readonly id: number;
  readonly at: number;
  readonly text: string;
  readonly user: TenantClient.Status.User;
}

/** An account as GraphQL's actor. */
type ActorOf = (a: StatusAccount) => unknown;

class UserStatusNode {
  readonly __typename = "UserStatus";
  private readonly deps: Deps;
  private readonly seen: StatusSeen;
  private readonly account: StatusAccount;
  private readonly home: number;
  private readonly actor: ActorOf;
  constructor(
    deps: Deps,
    seen: StatusSeen,
    account: StatusAccount,
    home: number,
    actor: ActorOf,
  ) {
    this.deps = deps;
    this.seen = seen;
    this.account = account;
    this.home = home;
    this.actor = actor;
  }
  /** Its home and its id there: a status's id is unique only among one owner's. */
  id(): string {
    return btoa(
      "UserStatus:" + String(this.home) + ":" + String(this.seen.id),
    ).replace(/=+$/, "");
  }
  createdAt(): string {
    return new Date(this.seen.at).toISOString();
  }
  /** A status never changes: a new one is a new status. */
  updatedAt(): string {
    return this.createdAt();
  }
  /** Null for an emoji alone, whose words are that emoji (StatusOps.changeUser). */
  message(): string | null {
    return this.seen.text === this.seen.user.emoji ? null : this.seen.text;
  }
  emoji(): string | null {
    return this.seen.user.emoji;
  }
  /** As it's written: githost keeps no table of GitHub's shortcodes. */
  emojiHTML(): string | null {
    const { emoji } = this.seen.user;
    return emoji === null ? null : "<div>" + escapeHtml(emoji) + "</div>";
  }
  expiresAt(): string | null {
    const { expiresAt } = this.seen.user;
    return expiresAt === null ? null : new Date(expiresAt).toISOString();
  }
  indicatesLimitedAvailability(): boolean {
    return this.seen.user.limited;
  }
  user(): unknown {
    return this.actor(this.account);
  }
  /** The organization it was said for (the directory, 1); null for none. */
  async organization(): Promise<unknown> {
    const { scope } = this.seen.user;
    if (scope?.kind !== "org") return null;
    const a = (await accountsByIds(this.deps.directory, [scope.orgId])).get(
      scope.orgId,
    );
    return a?.type === "Organization" ? this.actor(a) : null;
  }
}

/** A live agent by its `owner/name`: the directory (1), once a request. */
const agentReads = new WeakMap<
  Deps,
  Map<string, Promise<DirectoryAgent | undefined>>
>();
function agentNamed(
  deps: Deps,
  login: string,
): Promise<DirectoryAgent | undefined> {
  const reads =
    agentReads.get(deps) ??
    new Map<string, Promise<DirectoryAgent | undefined>>();
  agentReads.set(deps, reads);
  const key = login.toLowerCase();
  const read =
    reads.get(key) ??
    agentsByLogins(deps.directory, [login]).then((m) => m.get(key));
  reads.set(key, read);
  return read;
}

/** Where an account's statuses are kept; undefined for an organization, which says none. */
async function homeOf(
  deps: Deps,
  a: StatusAccount,
): Promise<number | undefined> {
  if (a.type === "Organization") return undefined;
  return a.type === "Bot" ? (await agentNamed(deps, a.login))?.ownerId : a.id;
}

/** `User.status`: the newest thing the account said that the viewer may read, or null. */
async function userStatus(
  ctx: StatusContext,
  a: StatusAccount,
  actor: ActorOf,
): Promise<UserStatusNode | null> {
  try {
    const home = await homeOf(ctx.deps, a);
    if (home === undefined) return null;
    const found = await SaidClient.newest(
      await ctx.newest(),
      { tenantId: home },
      ctx.deps.collab,
      a.id,
    );
    if (found === null) return null;
    const seen: StatusSeen =
      found.from === "home"
        ? found.status
        : {
            id: found.said.statusId,
            at: found.said.at,
            text: found.said.text,
            user: found.user,
          };
    return new UserStatusNode(ctx.deps, seen, a, home, actor);
  } catch (error) {
    throw failOf(error);
  }
}

/** changeUserStatus's input, as graphql-js coerced it. */
interface ChangeUserStatusInput {
  readonly clientMutationId?: string | null;
  readonly message?: string | null;
  readonly emoji?: string | null;
  readonly expiresAt?: string | null;
  readonly limitedAvailability?: boolean | null;
  readonly organizationId?: string | null;
}

/** An Organization's node id as its account id; null for none given. */
function orgIdOf(given: string | null | undefined): number | null {
  if (given === null || given === undefined) return null;
  let decoded = "";
  try {
    decoded = atob(given);
  } catch {
    // Not base64, so no node id: refused below.
  }
  const id = /^O_(\d{1,15})$/.exec(decoded)?.[1];
  if (id === undefined)
    throw new GqlFail(
      "NOT_FOUND",
      "Could not resolve to a node with the global id of '" + given + "'.",
    );
  return Number(id);
}

/** When it stops, in ms: an ISO 8601 time to come, or null. */
function expiryOf(given: string | null | undefined): number | null {
  if (given === null || given === undefined) return null;
  const at = Date.parse(given);
  if (!Number.isFinite(at) || at <= Date.now())
    throw new GqlFail(
      "UNPROCESSABLE",
      "expiresAt is a time to come, as ISO 8601: '" + given + "'",
    );
  return at;
}

/**
 * `changeUserStatus`: the viewer says what it's on, kept with everything else it said. With no message
 * and no emoji it clears its user status, and `status` is null.
 */
async function changeUserStatus(
  ctx: StatusContext,
  input: ChangeUserStatusInput,
  actor: ActorOf,
): Promise<UserStatusNode | null> {
  const { deps, viewer } = ctx;
  const home = viewer?.kind === "agent" ? viewer.owner : viewer?.id;
  if (viewer === null || home === null || home === undefined)
    throw new GqlFail(
      "FORBIDDEN",
      "A user status is a person's or an agent's own: sign in as one",
    );
  const orgId = orgIdOf(input.organizationId);
  const expiresAt = expiryOf(input.expiresAt);
  const text = (input.message ?? "").trim();
  const emoji = (input.emoji ?? "").trim();
  const ref = { tenantId: home };
  try {
    if (text === "" && emoji === "") {
      await TenantClient.clearUserStatus(deps.tenant, ref);
      return null;
    }
    const { issue, copies } = await SaidAbout.about(
      text,
      ctx.origin,
      // Not asked here, so a #12 alone is only words.
      () => Promise.resolve({ kind: "unknown" }),
      (names) => readable(deps.reads, { names }),
    );
    const said = await TenantClient.changeUserStatus(deps.tenant, ref, {
      text,
      issue,
      copies: copies.map((c) => c.repoId),
      emoji: emoji === "" ? null : emoji,
      expiresAt,
      limited: input.limitedAvailability === true,
      orgId,
    });
    if (said.user.scope === null)
      await SaidClient.share(
        deps.collab,
        home,
        said,
        copies,
        viewer.chain.length > 1 ? "agent" : "person",
      );
    return new UserStatusNode(
      deps,
      said,
      {
        id: viewer.id,
        login: viewer.login,
        type: viewer.kind === "agent" ? "Bot" : "User",
      },
      home,
      actor,
    );
  } catch (error) {
    throw failOf(error);
  }
}

export type { ChangeUserStatusInput, StatusAccount, StatusContext };
export { UserStatusNode, agentNamed, changeUserStatus, userStatus };
