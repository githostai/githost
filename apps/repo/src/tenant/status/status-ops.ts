// The status aspect's ops. An agent speaks for itself, at its home; githost adds who, when and, when
// the credential is a session's own, which session.
//
// Who reads: an agent's words may be about a private repository, and unlike an event a status isn't
// tied to one, so nothing later can check it against what the reader reads. So it's for those who
// answer for the agent: itself, its chain, and the Tenant's owners (as its activity is). Two
// narrowings activity doesn't need, since a front re-checks each event: a person in the chain of an
// organization's agent must still be a member, and a person's token narrowed to some repositories
// reads none.
//
// The account's newest status is also its GitHub user status (#118), for agents and people alike, and
// `newest` is the one judgment of who sees it: whoever answers for the account; where it has a scope (a
// person's always does), whoever that says; and else whoever the repositories given a copy show it to.
//
// A status that names an issue is also read in that repository and in each other one its words name,
// from the copies the front delivers there (said/). Removing one empties the words everywhere.
//
// Only a removal makes calls: one for each copy, 1 + MAX_COPIES at most. It can be asked again: the
// second time does what the first didn't.
import type { Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../../repo/mint.ts";
import * as SaidClient from "../../said/said-client.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Listing from "../listing/listing.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import * as RetiredSql from "../listing/retired-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as RetentionOps from "../retention/retention-ops.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import * as TenantClient from "../tenant-client.ts";
import { isInt, isObject, isStr, type Json } from "../tenant-parse.ts";
import * as ViewsOps from "../views/views-ops.ts";
import * as ViewsSql from "../views/views-sql.ts";
import * as Status from "./status.ts";
import * as StatusLinks from "./status-links.ts";
import * as StatusSql from "./status-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const notFound = (): HttpError =>
  new HttpError({
    status: 404,
    type: "not-found",
    message: "No such agent here",
  });

/**
 * A status as it's kept: as written, line breaks and all, since its Markdown is drawn and a list or a
 * code block is nothing without them. What goes is space at either end and at a line's end, and blank
 * lines past the first. Only inside a code block would a reader have seen those.
 */
const asKept = (text: string): string =>
  text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** A repository's name as `owner/name`. */
const REPO_NAME = /^[^/\s#:]+\/[^/\s#:]+$/;

function parseIssueBody(value: unknown): Status.Issue | null {
  if (value === null) return null;
  if (
    isObject(value) &&
    isStr(value.repo) &&
    REPO_NAME.test(value.repo) &&
    isInt(value.repoId)
  ) {
    const { repoId, repo, number, path } = value;
    if (isInt(number) && number >= 1 && path === undefined)
      return { repo, number, repoId };
    if (isStr(path) && /^\S.{0,499}$/.test(path) && number === undefined)
      return { repo, path, repoId };
  }
  throw invalid(
    'issue: {"repoId", "repo": "owner/name", "number"} or {"repoId", "repo", "path"}',
  );
}

/** The other repositories to have a copy: none without an issue. */
function parseCopies(value: unknown, issue: Status.Issue | null): number[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > Status.MAX_COPIES ||
    (issue === null && value.length > 0)
  )
    throw invalid(
      "copies: at most " +
        String(Status.MAX_COPIES) +
        " repositories' ids, and only beside an issue",
    );
  return value.map((id: unknown) => {
    if (!isInt(id)) throw invalid("copies: repositories' ids");
    return id;
  });
}

/** `POST /statuses`'s body: 422 saying what's too long, so the agent can say it shorter. */
function parseBody(body: Json): Status.Saying {
  if (!isStr(body.text) || asKept(body.text) === "")
    throw invalid("text: what you're on, in a sentence");
  const text = asKept(body.text);
  if (text.length > Status.MAX_TEXT)
    throw invalid(
      "text: at most " +
        String(Status.MAX_TEXT) +
        " characters; this is " +
        String(text.length),
    );
  const issue = parseIssueBody(body.issue);
  return { text, issue, copies: parseCopies(body.copies, issue) };
}

/** One line of what was written: runs of white space are one space. */
const line = (text: string): string => text.replace(/\s+/g, " ").trim();

/** One emoji, or one `:shortcode:`: nothing that could be words. */
const EMOJI = /^(?::[a-z0-9_+\-]+:|\p{RGI_Emoji}|\p{Extended_Pictographic})$/v;

/** `PUT /user-status`'s body: words, an emoji, or both. With neither it's `DELETE /user-status`. */
function parseUserBody(body: Json): Status.UserDef {
  const given = body.emoji ?? null;
  const expiresAt = body.expiresAt ?? null;
  const orgId = body.orgId ?? null;
  const limited = body.limited ?? false;
  const emoji = isStr(given) ? line(given) : null;
  if (
    given !== null &&
    (emoji === null || emoji.length > Status.MAX_EMOJI || !EMOJI.test(emoji))
  )
    throw invalid(
      "emoji: one emoji or one :shortcode:, at most " +
        String(Status.MAX_EMOJI) +
        " characters, or null",
    );
  if (expiresAt !== null && !isInt(expiresAt))
    throw invalid("expiresAt: when it stops, in ms, or null");
  if (orgId !== null && !(isInt(orgId) && orgId > 0))
    throw invalid("orgId: an organization's account id, or null");
  if (typeof limited !== "boolean") throw invalid("limited: true or false");
  const said =
    emoji !== null && isStr(body.text) && line(body.text) === ""
      ? { text: "", issue: null, copies: [] }
      : parseBody(body);
  return {
    text: said.text,
    issue: said.issue,
    copies: said.copies,
    emoji,
    expiresAt,
    limited,
    orgId,
  };
}

/** A status as the owner's listing row shows it: its words, the issue they name, when. */
function listedOf(s: Status.Val): Listing.Status {
  const issue = s.issue;
  return {
    id: s.id,
    text: s.text,
    issue:
      issue === null
        ? null
        : "number" in issue
          ? { repo: issue.repo, repoId: issue.repoId, number: issue.number }
          : { repo: issue.repo, repoId: issue.repoId, path: issue.path },
    at: s.at,
  };
}

/**
 * A removed status leaves the listing row, when it's the one shown there; a retired agent's place moves
 * to what it said before it.
 */
function unlist(
  sql: SqlStorage,
  agentId: number,
  statusId: number,
  at: number,
): void {
  if (ListingSql.select(sql, agentId)?.status?.id === statusId)
    ListingSql.setStatus(sql, agentId, null, at);
  RetiredSql.place(sql, agentId);
}

/** `POST /statuses`: the agent acting says what it's on, at its own home. */
function say(
  access: Tenant.ContextAccess,
  def: Status.Saying,
  now: number,
): Status.Val {
  const p = TenantAuth.principalOf(access);
  if (p.kind !== "agent")
    throw new HttpError({
      status: 403,
      type: "not-an-agent",
      message: "Only an agent says what it's on",
    });
  // An expired grant is 401 here, as everywhere the agent acts.
  TenantAuth.reposWithin(access, p);
  if (p.owner !== access.context.entity.tenantId) throw notFound();
  // Its emoji, expiry and scope are GitHub's user status's alone: this never sets them.
  const { user: _none, ...said } = keep(access.context.sql, p, def, now);
  return said;
}

/** Keep what the account acting says; an agent's is also where its owner's lists find it. */
function keep(
  sql: SqlStorage,
  p: Principal,
  def: Status.Saying & { readonly user?: Status.User },
  now: number,
): Status.UserVal {
  const agent = p.kind === "agent";
  const said = StatusSql.insert(sql, {
    ...def,
    at: now,
    agentId: p.id,
    creatorId: agent
      ? (DirectorySql.selectChain(sql, p.id)?.[0] ?? null)
      : null,
    session: p.session,
  });
  if (agent) {
    DirectorySql.setSaid(sql, p.id, said.id);
    ListingSql.setStatus(sql, p.id, listedOf(said), now);
  }
  return said;
}

/**
 * The account acting, at its own home: an agent at its owner's, on any of its tokens, as it says a
 * status; a person at theirs, on their own full credential. 404 elsewhere.
 */
function requireHome(access: Tenant.ContextAccess): Principal {
  const p = TenantAuth.principalOf(access);
  if (p.kind === "connector")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A user status is a person's or an agent's own",
    });
  // An expired grant is 401 here, as everywhere the agent acts.
  TenantAuth.reposWithin(access, p);
  const home = p.kind === "agent" ? p.owner : p.id;
  if (home !== access.context.entity.tenantId) throw notFound();
  if (p.kind !== "agent") TenantAuth.requireFullCredential(p);
  return p;
}

/**
 * `PUT /user-status`: GitHub's changeUserStatus for the account acting, agent or person: a status like
 * any other, with an emoji, an expiry and "busy". An emoji alone is its words too, so every list
 * shows something. A person's is public unless they name an organization, as on GitHub. An agent's
 * has the readers its `status` tool's have, or names an organization, for its people and agents. One
 * with a scope is given to no repository, whatever its words name.
 */
function changeUser(
  access: Tenant.ContextAccess,
  def: Status.UserDef,
  now: number,
): Status.UserVal {
  const p = requireHome(access);
  const { text, issue, copies, emoji, expiresAt, limited, orgId } = def;
  const scope: Status.Scope | null =
    orgId !== null
      ? { kind: "org", orgId }
      : p.kind === "agent"
        ? null
        : { kind: "public" };
  return keep(
    access.context.sql,
    p,
    {
      text: text === "" ? (emoji ?? "") : text,
      issue,
      copies: scope === null ? copies : [],
      user: { emoji, expiresAt, limited, scope },
    },
    now,
  );
}

/** `DELETE /user-status`: the account acting isn't on anything. What it said stays in its history. */
function clearUser(access: Tenant.ContextAccess, now: number): void {
  const p = requireHome(access);
  const { sql } = access.context;
  StatusSql.clear(sql, p.id, now);
  if (p.kind === "agent") ListingSql.setStatus(sql, p.id, null, now);
}

/**
 * Whether the caller is the Tenant's owner; 403 for a token narrowed to some repositories, a
 * person's or an agent's. The token is what's judged, not an agent's grant: one whose grant is
 * narrow still reads its own statuses and its agents'.
 */
function readsAll(access: Tenant.ContextAccess): boolean {
  const p = TenantAuth.principalOf(access);
  // An expired grant is 401 here, as everywhere the agent acts.
  TenantAuth.reposWithin(access, p);
  if (p.token !== null && p.token.repos !== "all")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A status can be about any repository: this takes a token for every repository",
    });
  return TenantAuth.isOwner(access, p);
}

/** A person who isn't in the organization any more reads nothing of its agents', whoever made them. */
function requireStillIn(access: Tenant.ContextAccess): void {
  const { sql, entity } = access.context;
  const p = TenantAuth.principalOf(access);
  if (
    p.kind !== "agent" &&
    entity.kind === "Organization" &&
    ReachSql.selectMember(sql, p.id) === undefined
  )
    throw notFound();
}

/** The agent itself, its chain, or the Tenant's owners: 404 for anyone else. */
function requireAgent(access: Tenant.ContextAccess, agentId: number): void {
  if (!readsAll(access)) requireStillIn(access);
  ViewsOps.requireAgentReader(access, agentId);
}

/**
 * The agents `creatorId` made: for the creator, whoever reads the creator when it's an agent here
 * (its chain is in theirs), or the Tenant's owners. 404 for anyone else.
 */
function requireCreator(access: Tenant.ContextAccess, creatorId: number): void {
  if (readsAll(access)) return;
  requireStillIn(access);
  const p = TenantAuth.principalOf(access);
  // A person in their own right (the check above says they're still in), not an agent: an agent
  // must be one homed here, which requireAgentReader says.
  if (p.kind !== "agent" && p.id === creatorId) return;
  ViewsOps.requireAgentReader(access, creatorId);
}

/** Every agent's here: the Tenant's owners. */
function requireAll(access: Tenant.ContextAccess): void {
  if (!readsAll(access)) throw notFound();
}

/** `GET /statuses/:id`: one, for whoever reads its agent's; 404 alike for none and anyone else. */
function get(access: Tenant.ContextAccess, id: number): Status.Val {
  const status = StatusSql.select(access.context.sql, id);
  if (status === undefined) throw notFound();
  requireAgent(access, status.agentId);
  return status;
}

/** Whether `judge` lets the caller by: a refusal is false, and any other failure is thrown. */
function allows(judge: () => unknown): boolean {
  try {
    judge();
    return true;
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 401 || error.status === 403 || error.status === 404)
    )
      return false;
    throw error;
  }
}

/** Whoever answers for an account here: an agent's readers (requireAgent), or the person themselves. */
function requireAnswers(access: Tenant.ContextAccess, accountId: number): void {
  const { tenantId, kind } = access.context.entity;
  if (accountId !== tenantId || kind === "Organization")
    requireAgent(access, accountId);
  else if (!readsAll(access)) throw notFound();
}

/**
 * `GET /statuses/inside`, for another home's `newest`: whether the caller is one of this owner's
 * people or agents, on a token for every repository. It's who a status said for an organization is for.
 */
function inside(access: Tenant.ContextAccess): boolean {
  return allows(() => {
    if (!readsAll(access)) TenantAuth.requireInside(access);
  });
}

/** The same of another owner, which judges the caller's own seal: one call, none for a stranger. */
async function insideOf(
  access: Tenant.ContextAccess,
  orgId: number,
): Promise<boolean> {
  const opened = access.opened?.claims;
  if (opened?.kind !== "service" || opened.acting.kind !== "on") return false;
  const { env } = access.context;
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "newest-status", on: opened.acting.seal },
    rid: crypto.randomUUID(),
  });
  return TenantClient.insideForStatus(
    { TenantDomain: env.TenantDomain, token },
    { tenantId: orgId },
  ).catch(() => false);
}

/**
 * `GET /statuses/newest`, for a front: the account's newest status to a caller who answers for it,
 * judged here from the caller's own seal, never from the front's word. To anyone else, a stranger
 * included, the repositories its newest statuses named, each with the status that last named it, for
 * the front to ask as that caller: so no repository answers with an older one than the newest that
 * named it: its id, its emoji and when it ends, never its words. With them, the newest whose scope
 * shows it. Only an organization knows who's inside it, so where the newest such is for another
 * owner's, that one is asked first, on the caller's own seal: one call, so at most one organization,
 * and the words leave here only once it says yes. No answer from it counts as no.
 */
async function newest(
  access: Tenant.ContextAccess,
  accountId: number,
  now: number,
): Promise<Status.Newest> {
  const { context } = access;
  const { sql } = context;
  const { tenantId } = context.entity;
  const status = StatusSql.selectNow(sql, accountId, now);
  if (allows(() => requireAnswers(access, accountId)))
    return { reads: true, status };
  if (status === null) return { reads: false, named: [], open: null };
  const recent = StatusSql.selectRecent(
    sql,
    accountId,
    Status.NEWEST_LOOKED,
    now,
  );
  const here = inside(access);
  const first = recent.find(
    ({ user: { scope } }) =>
      scope !== null &&
      (scope.kind === "public" || scope.orgId !== tenantId || here),
  )?.user.scope;
  const asked =
    first?.kind === "org" && first.orgId !== tenantId ? first.orgId : null;
  const there = asked !== null && (await insideOf(access, asked));
  const shown = recent.find(
    ({ user: { scope } }) =>
      scope !== null &&
      (scope.kind === "public" ||
        (scope.orgId === tenantId ? here : scope.orgId === asked && there)),
  );
  // Read after the answer: it may have been removed meanwhile.
  const open =
    shown === undefined ? undefined : StatusSql.selectUser(sql, shown.id);
  const named = new Map<number, Status.NamedIn>();
  for (const { id, repos, user } of recent)
    for (const repoId of repos)
      if (named.size < Status.NEWEST_REPOS && !named.has(repoId))
        named.set(repoId, { repoId, statusId: id, user });
  return {
    reads: false,
    named: [...named.values()],
    open: open === undefined || open.removed !== null ? null : open,
  };
}

/** `GET /statuses`: newest first. */
function list(access: Tenant.ContextAccess, q: Status.ListQuery): Status.List {
  if (q.of.kind === "agent") requireAgent(access, q.of.accountId);
  else if (q.of.kind === "creator") requireCreator(access, q.of.accountId);
  else requireAll(access);
  const rows = StatusSql.list(access.context.sql, q.of, q.before, q.limit + 1);
  const page = rows.slice(0, q.limit);
  const { tenantId } = access.context.entity;
  return {
    // Every agent's here: not what the person whose Tenant this is says of themselves.
    statuses:
      q.of.kind === "all" ? page.filter((s) => s.agentId !== tenantId) : page,
    next: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
  };
}

/** Where a page of agents ended, as `next` writes it: `<status>.<agent>`. */
function placeOf(after: string): DirectorySql.AgentPlace {
  const m = /^(\d{1,15})\.(\d{1,15})$/.exec(after);
  if (m === null)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "after is a page's next",
    });
  return { said: Number(m[1]), id: Number(m[2]) };
}

/**
 * `GET /statuses/latest`: a page of agents, each with the newest thing it said, or null; whoever
 * spoke last first.
 */
function latest(
  access: Tenant.ContextAccess,
  q: Status.LatestQuery,
  now: number,
): Status.LatestPage {
  if (q.creatorId === null) requireAll(access);
  else requireCreator(access, q.creatorId);
  const { sql, entity } = access.context;
  const places = DirectorySql.selectAgentIds(
    sql,
    entity.tenantId,
    q.creatorId,
    q.after === null ? null : placeOf(q.after),
    q.limit + 1,
  );
  const shown = places.slice(0, q.limit);
  const page = shown.map((p) => p.id);
  const last = shown.at(-1);
  const said = StatusSql.selectLatest(sql, page);
  const acted =
    q.repoId === null
      ? new Map<number, number>()
      : ViewsSql.selectActedIn(sql, page, q.repoId, now - RetentionOps.KEEP_MS);
  return {
    agents: page.map((agentId) => ({
      agentId,
      status: said.get(agentId) ?? null,
      actedAt: acted.get(agentId) ?? null,
    })),
    next:
      places.length > q.limit && last !== undefined
        ? String(last.said) + "." + String(last.id)
        : null,
  };
}

/**
 * Empty the copies of one in every repository given it but `except` (a call each, at most
 * 1 + MAX_COPIES). Each is asked whatever the others answer, then a failure is thrown. A repository
 * that's gone holds nothing.
 */
async function emptyCopies(
  context: Tenant.Context,
  status: Status.Val,
  by: number,
  except?: number,
): Promise<void> {
  const repos = StatusSql.selectCopies(context.sql, status.id).filter(
    (id) => id !== except,
  );
  if (repos.length === 0) return;
  const token = await mintRepoSeal(context.env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "status", anonymous: true },
    rid: crypto.randomUUID(),
  });
  const done = await Promise.allSettled(
    repos.map((repoId) =>
      SaidClient.removeFromHome(
        { RepoDomain: context.env.RepoDomain, token },
        repoId,
        { homeId: context.entity.tenantId, statusId: status.id },
        { by, agentId: status.agentId },
      ),
    ),
  );
  for (const r of done)
    if (
      r.status === "rejected" &&
      !(r.reason instanceof HttpError && r.reason.status === 404)
    )
      throw r.reason;
}

/**
 * `DELETE /statuses/:id`: the agent itself, on any of its tokens (as it says one), or the Tenant's
 * owners. The copies go first, so a failure leaves it listed here and asking again finishes.
 */
async function remove(
  access: Tenant.ContextAccess,
  id: number,
  now: number,
): Promise<void> {
  const { context } = access;
  const p = TenantAuth.principalOf(access);
  const status = StatusSql.select(context.sql, id);
  if (status === undefined) throw notFound();
  if (p.id !== status.agentId) {
    requireAgent(access, status.agentId);
    if (!readsAll(access))
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "Only the agent that said it or its owner removes a status",
      });
  }
  if (status.removed !== null) return;
  await emptyCopies(context, status, p.id);
  StatusSql.remove(context.sql, id, { by: p.id, at: now });
  unlist(context.sql, status.agentId, id, now);
}

/**
 * The same from a repository that has a copy, which has judged who asks: 404 for a status it wasn't
 * given, so a repository removes only what was said about it. The other copies go too: what's removed
 * is a secret or a person's details, wherever it's read. The one that asks empties its own after this.
 */
async function removeFrom(
  context: Tenant.Context,
  id: number,
  from: Status.RemovedFrom,
): Promise<void> {
  const status = StatusSql.select(context.sql, id);
  if (
    status === undefined ||
    !StatusSql.selectCopies(context.sql, id).includes(from.repoId)
  )
    throw notFound();
  if (status.removed !== null) return;
  await emptyCopies(context, status, from.by, from.repoId);
  StatusSql.remove(context.sql, id, from);
  unlist(context.sql, status.agentId, id, from.at);
}

/** `POST /statuses/links`'s body, a repository's own. */
function parseLinking(body: Json): StatusLinks.Linking {
  const { repoId, repo, ids, numbers } = body;
  if (
    !isInt(repoId) ||
    !isStr(repo) ||
    !Array.isArray(ids) ||
    ids.length > Status.MAX_PAGE ||
    !ids.every(isInt) ||
    !isObject(numbers)
  )
    throw invalid("{repoId, repo, ids, numbers}");
  return {
    repoId,
    repo,
    ids,
    numbers: Object.fromEntries(
      Object.entries(numbers).flatMap(([path, n]) =>
        isInt(n) ? [[path, n]] : [],
      ),
    ),
  };
}

/**
 * A repository's issue files became issues: the statuses it has a copy of name them by number, here
 * and where the agent's newest is listed. Each as it stands after, for its copy; one it has no copy
 * of is left out.
 */
function link(
  context: Tenant.Context,
  { repoId, repo, ids, numbers }: StatusLinks.Linking,
  now: number,
): StatusLinks.Linked[] {
  const { sql } = context;
  const numberOf = (path: string): number | undefined =>
    Object.hasOwn(numbers, path) ? numbers[path] : undefined;
  return context.storage.transactionSync(() =>
    ids.flatMap((id) => {
      const status = StatusSql.select(sql, id);
      if (
        status === undefined ||
        !StatusSql.selectCopies(sql, id).includes(repoId)
      )
        return [];
      const def = StatusLinks.link(status, { repoId, repo, numberOf });
      StatusSql.link(sql, id, def);
      const { agentId } = status;
      if (ListingSql.select(sql, agentId)?.status?.id === id)
        ListingSql.setStatus(
          sql,
          agentId,
          listedOf({ ...status, ...def }),
          now,
        );
      return [{ id, ...def }];
    }),
  );
}

export {
  changeUser,
  clearUser,
  get,
  inside,
  link,
  parseLinking,
  latest,
  list,
  newest,
  parseBody,
  parseUserBody,
  remove,
  removeFrom,
  requireAgent,
  requireAll,
  requireCreator,
  say,
};
