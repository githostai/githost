// Tokens as Settings → Tokens reads and writes them, the viewer's own (a full-access one too) or,
// with `?for=owner/name`, an agent's they own: auth's credential client at that Account, on the viewer's
// seal (auth decides who may: the account itself, its person owner, an administrator). A token
// reaches repositories by id: the list names those the viewer reads now, and the form takes names the
// viewer reads. It also lists the agents a token made, and revokes the ones picked. The rows are
// lib/tokens.ts's Token.
//
// Bounds, in subrequests: tokensOf 3 (the list, then its repositories as the viewer reads them and, in one batch, the names of its organizations and of whoever made each)
// plus 1 for an agent's (its id by login); createToken 1, plus 1 for named repositories (repo's
// readable read, up to MAX_READABLE of them, as the viewer may see them), and 1 for an agent's;
// createFullToken 1; tokenAgents 2 (a page of ids, the directory's names);
// changeToken 1, plus 1 for named repositories, and 1 for an agent's; renewToken 1, plus 1 for an
// agent's; revokeToken 1, plus 1 for an agent's; revokeTokenAgents 1 for each picked, at most AGENTS_PICKED.

import * as AgentsClient from "@githost/auth/agents-client";
import * as CredentialClient from "@githost/auth/credential-client";
import type * as Credential from "@githost/auth/credential";
import {
  MAX_LOOKUP,
  accountsByIdsQuery,
  agentsByIdsQuery,
  batch,
  agentsByLogins,
  isAgentId,
  namedByIds,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { MAX_READABLE } from "@githost/repo/reads";
import * as ReadsClient from "@githost/repo/reads";
import type { Services } from "../services/request";
import type { Access, Token, TokenPermission } from "../tokens";

/** Whose tokens: an account's id, the viewer's or an agent's. */
export interface TokenOwner {
  readonly accountId: number;
}

/** A new token as the form gives it: repositories by `owner/name`, its life in days (null: never ends). */
export interface TokenForm {
  readonly name: string;
  readonly permissions: Partial<Record<TokenPermission, Access>>;
  readonly repositories: "all" | readonly string[];
  readonly days: number | null;
  /** The organization whose agents it manages; null: none. */
  readonly agentsOrg: number | null;
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

/**
 * Whose tokens the page shows: the viewer's, or the agent `agent` names (`owner/name`). 401 for a
 * stranger; 404 for an agent that isn't there (auth refuses one that isn't the viewer's).
 */
export async function tokenOwner(
  s: Services,
  agent: string | null,
): Promise<TokenOwner> {
  if (s.viewerId === null)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  if (agent === null) return { accountId: s.viewerId };
  s.budget.spend("directory agent by login");
  const found = (await agentsByLogins(await s.directory(), [agent])).get(
    agent.toLowerCase(),
  );
  if (found === undefined) throw notFound();
  return { accountId: found.id };
}

/**
 * The owner's tokens, live ones first, then ended ones newest first (auth keeps those 90 days).
 * `cut`: there were more than auth lists on one page, and ended ones were left out.
 */
export async function tokensOf(
  s: Services,
  owner: TokenOwner,
): Promise<{ tokens: Token[]; cut: boolean }> {
  const list = await s.withSeal(async (on) => {
    s.budget.spend("auth tokens");
    return CredentialClient.listTokens(await accountAccess(s, on), owner);
  });
  const all = [
    ...new Set(
      list.tokens.flatMap((t) =>
        t.repositories === "all" ? [] : t.repositories,
      ),
    ),
  ];
  const ids = all.slice(0, MAX_READABLE);
  const asked = new Set(ids);
  // The organizations whose agents they manage, and who made each for another, in one batch.
  const accountIds = [
    ...new Set([
      ...list.tokens.flatMap((t) =>
        t.agentsOrg === null ? [] : [t.agentsOrg],
      ),
      ...list.tokens.flatMap((t) =>
        t.madeBy === null || t.madeBy === owner.accountId ? [] : [t.madeBy],
      ),
    ]),
  ].slice(0, MAX_LOOKUP);
  const [read, logins] = await Promise.all([
    ids.length === 0
      ? undefined
      : s.withSeal(async (on) => {
          const { reads } = await s.rest(on);
          s.budget.spend("repo reads readable");
          return ReadsClient.readable(reads, { names: [], ids });
        }),
    (async () => {
      const logins = new Map<number, string>();
      if (accountIds.length === 0) return logins;
      s.budget.spend("directory accounts by id");
      const [people, agents] = await batch(await s.directory(), [
        accountsByIdsQuery(accountIds.filter((id) => !isAgentId(id))),
        agentsByIdsQuery(accountIds.filter(isAgentId)),
      ] as const);
      for (const a of people) logins.set(a.id, a.login);
      for (const a of agents) logins.set(a.id, `${a.owner}/${a.name}`);
      return logins;
    })(),
  ]);
  const repos = new Map(
    read?.found.map((f) => [
      f.repo.repoId,
      `${f.repo.ownerLogin}/${f.repo.name}`,
    ]),
  );
  // One whose owner didn't answer, or past what one read takes, is only counted: undefined. One the
  // viewer can't open, deleted or no longer theirs to read, is null: its name may be a later one.
  for (const id of read?.unread.ids ?? []) asked.delete(id);
  const named = (id: number): string | null | undefined =>
    asked.has(id) ? (repos.get(id) ?? null) : undefined;
  return {
    tokens: list.tokens.map((t) => row(t, named, logins)),
    cut: list.more,
  };
}

function row(
  t: Credential.View,
  named: (id: number) => string | null | undefined,
  logins: ReadonlyMap<number, string>,
): Token {
  const ids = t.repositories === "all" ? [] : t.repositories;
  return {
    id: t.tokenId,
    name: t.name,
    fullAccess: t.full,
    instanceExport: t.permissions["instance_export"] !== undefined,
    permissions: t.permissions,
    repositories:
      t.repositories === "all"
        ? "all"
        : ids.flatMap((id) => {
            const n = named(id);
            return n === null || n === undefined ? [] : [n];
          }),
    closed: ids.filter((id) => named(id) === null).length,
    unread: ids.filter((id) => named(id) === undefined).length,
    refs: t.refs === null ? null : [...t.refs],
    agentsOrg:
      t.agentsOrg === null
        ? null
        : (logins.get(t.agentsOrg) ?? "a deleted organization"),
    expiresAt: t.expiresAt,
    lastUsedAt: t.lastUsedAt,
    revokedAt: t.revokedAt,
    createdAt: t.createdAt,
    madeBy:
      t.madeBy === null || t.madeBy === t.accountId
        ? null
        : (logins.get(t.madeBy) ?? "an account that's gone"),
  };
}

/**
 * The form's repositories by id, or its error: one that isn't there, or more than one read can
 * name.
 */
export async function tokenRepositories(
  s: Services,
  asked: TokenForm["repositories"],
): Promise<{ ids: "all" | number[] } | { formError: string }> {
  let repositories: "all" | number[] = "all";
  if (asked !== "all") {
    // Each repository once, as first written: the message names it as it was typed.
    const byKey = new Map<string, string>();
    for (const n of asked)
      if (!byKey.has(n.toLowerCase())) byKey.set(n.toLowerCase(), n);
    const names = [...byKey.values()];
    if (names.length > MAX_READABLE)
      return {
        formError: `List at most ${String(MAX_READABLE)} repositories, or choose all of them.`,
      };
    const parts = names.map((n) => n.split("/"));
    const bad = parts.find((p) => p.length !== 2 || p[0] === "" || p[1] === "");
    if (bad !== undefined)
      return {
        formError: `${bad.join("/")} isn't a repository: write each as owner/name.`,
      };
    // Which of them the viewer reads, in one read: one they can't see reads exactly as one that
    // isn't there.
    const found = await s.withSeal(async (on) => {
      s.budget.spend("repo reads readable");
      const { reads } = await s.rest(on);
      return ReadsClient.readable(reads, {
        names: parts.map(([owner = "", name = ""]) => ({ owner, name })),
      });
    });
    const byAsked = new Map(
      found.found.map((f) => [f.asked.toLowerCase(), f.repo.repoId]),
    );
    const missing = names.filter((n) => !byAsked.has(n.toLowerCase()));
    if (missing.length > 0)
      return {
        formError: `No repository named ${missing.join(", ")}.`,
      };
    repositories = names.flatMap((n) => {
      const id = byAsked.get(n.toLowerCase());
      return id === undefined ? [] : [id];
    });
  }
  return { ids: repositories };
}

/** When a token of `days` ends (null: never), as auth takes it. */
const expiryOf = (days: number | null): Credential.Expiry =>
  days === null
    ? { kind: "never" }
    : { kind: "at", at: Date.now() + days * 86_400_000 };

/**
 * Makes a token: its name and secret, shown once, or the form's error (tokenRepositories). auth's
 * own refusals throw, for the page to show.
 */
export async function createToken(
  s: Services,
  owner: TokenOwner,
  form: TokenForm,
): Promise<{ name: string; secret: string } | { formError: string }> {
  const found = await tokenRepositories(s, form.repositories);
  if ("formError" in found) return found;
  const made = await s.withSeal(async (on) => {
    s.budget.spend("auth create token");
    return CredentialClient.createToken(await accountAccess(s, on), owner, {
      name: form.name,
      full: false,
      permissions: form.permissions,
      repositories: found.ids,
      refs: null,
      paths: null,
      agentsOrg: form.agentsOrg,
      expires: expiryOf(form.days),
    });
  });
  return { name: made.view.name, secret: made.token };
}

/**
 * Makes the viewer a backup job's token (program#375): `instance_export: read` alone, reaching no
 * repository, ending in `days`. auth makes one only for a site administrator, for themselves, signed
 * in (403 otherwise, its message for the page).
 */
export async function createBackupToken(
  s: Services,
  owner: TokenOwner,
  form: { readonly name: string; readonly days: number },
): Promise<{ name: string; secret: string }> {
  const made = await s.withSeal(async (on) => {
    s.budget.spend("auth create token");
    return CredentialClient.createToken(await accountAccess(s, on), owner, {
      name: form.name,
      full: false,
      permissions: { instance_export: "read" },
      repositories: [],
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: expiryOf(form.days),
    });
  });
  return { name: made.view.name, secret: made.token };
}

/**
 * Makes the viewer their own full-access token. It takes their session cookie's text, passed on
 * unread: auth makes one only for a session the person signed in to themselves, which a seal can't
 * show, and refuses any token and any session a token opened (403, its message for the page).
 */
export async function createFullToken(
  s: Services,
  session: string | null,
  form: { readonly name: string; readonly days: number },
): Promise<{ name: string; secret: string }> {
  if (s.viewerId === null || session === null)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  s.budget.spend("auth create full token");
  const made = await CredentialClient.createFullToken(
    await accountAccess(s, session),
    { accountId: s.viewerId },
    {
      name: form.name,
      expires: expiryOf(form.days),
    },
  );
  return { name: made.view.name, secret: made.token };
}

/** Revokes the owner's token `tokenId`. */
export async function revokeToken(
  s: Services,
  owner: TokenOwner,
  tokenId: string,
): Promise<void> {
  await s.withSeal(async (on) => {
    s.budget.spend("auth revoke token");
    return CredentialClient.revokeToken(
      await accountAccess(s, on),
      owner,
      tokenId,
    );
  });
}

/** A token changed in place: only what's given changes. An end only comes earlier here. */
export interface TokenChange {
  readonly name?: string | undefined;
  readonly permissions?: Partial<Record<TokenPermission, Access>> | undefined;
  readonly repositories?: TokenForm["repositories"] | undefined;
  readonly expiresAt?: number | undefined;
}

/**
 * Changes the owner's token `tokenId` in place (githost#548): its secret stays where it's kept, and
 * only what it may do, its name or an earlier end changes. The form's error for repositories it
 * can't name (tokenRepositories); auth's own refusals throw, for the page to show.
 */
export async function changeToken(
  s: Services,
  owner: TokenOwner,
  tokenId: string,
  change: TokenChange,
): Promise<{ name: string } | { formError: string }> {
  const found =
    change.repositories === undefined
      ? undefined
      : await tokenRepositories(s, change.repositories);
  if (found !== undefined && "formError" in found) return found;
  const view = await s.withSeal(async (on) => {
    s.budget.spend("auth change token");
    return CredentialClient.changeToken(
      await accountAccess(s, on),
      owner,
      tokenId,
      {
        ...(change.name === undefined ? {} : { name: change.name }),
        ...(change.permissions === undefined
          ? {}
          : { permissions: change.permissions }),
        ...(found === undefined ? {} : { repositories: found.ids }),
        ...(change.expiresAt === undefined
          ? {}
          : { expiresAt: change.expiresAt }),
      },
    );
  });
  return { name: view.name };
}

/**
 * Renews the owner's token `tokenId` to end in `days` (null: never): a new secret, shown once, in
 * its place, with its name, reach and history. The old secret stops working at once.
 */
export async function renewToken(
  s: Services,
  owner: TokenOwner,
  tokenId: string,
  days: number | null,
): Promise<{ name: string; secret: string }> {
  const rotated = await s.withSeal(async (on) => {
    s.budget.spend("auth rotate token");
    return CredentialClient.rotateToken(
      await accountAccess(s, on),
      owner,
      tokenId,
      { expires: expiryOf(days) },
    );
  });
  return { name: rotated.view.name, secret: rotated.token };
}

/** The most agents one form revokes, a call each: the page lists as many. */
export const AGENTS_PICKED = 10;

/** An agent a token made or issued a token for. */
export interface TokenAgent {
  readonly id: number;
  /** `owner/name`; null when the directory no longer names it. */
  readonly login: string | null;
  /** When the token first made it or issued it a token. */
  readonly at: number;
  /** Revoked or retired already. */
  readonly ended: boolean;
}

/**
 * A page of the agents the viewer's token made or issued a token for, by id after `after`. It
 * answers for a revoked token too: what to look at once one has leaked.
 */
export async function tokenAgents(
  s: Services,
  owner: TokenOwner,
  tokenId: string,
  page: { readonly after: number | null; readonly limit: number },
): Promise<{ agents: TokenAgent[]; next: number | null }> {
  const list = await s.withSeal(async (on) => {
    s.budget.spend("auth token agents");
    return CredentialClient.listTokenAgents(
      await accountAccess(s, on),
      owner,
      tokenId,
      page,
    );
  });
  if (list.agents.length === 0) return { agents: [], next: list.next };
  s.budget.spend("directory names by id");
  const named = await namedByIds(
    await s.directory(),
    list.agents.map((a) => a.agentId),
  );
  return {
    agents: list.agents.map(({ agentId, at }) => {
      const a = named.agents.get(agentId);
      return {
        id: agentId,
        login: a?.login ?? null,
        at,
        ended: a !== undefined && (a.revoked || a.retiredAt !== undefined),
      };
    }),
    next: list.next,
  };
}

/**
 * Revokes the agents picked, each with the agents it made: how many ended, and what auth said of
 * the first it refused. auth decides for each whether the viewer may.
 */
export async function revokeTokenAgents(
  s: Services,
  picked: readonly number[],
): Promise<{ revoked: number; refused: string | null }> {
  const ids = [...new Set(picked)].filter(isAgentId).slice(0, AGENTS_PICKED);
  const done = await Promise.allSettled(
    ids.map((accountId) =>
      s.withSeal(async (on) => {
        s.budget.spend("auth revoke agent");
        return AgentsClient.revokeAccount(await accountAccess(s, on), {
          accountId,
        });
      }),
    ),
  );
  let refused: string | null = null;
  for (const d of done) {
    if (d.status === "fulfilled") continue;
    const why: unknown = d.reason;
    if (!(why instanceof HttpError) || why.status >= 500) throw why;
    refused ??= why.message;
  }
  return {
    revoked: done.filter((d) => d.status === "fulfilled").length,
    refused,
  };
}
