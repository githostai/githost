// The credential aspect's routes (routes.ts): verify, web sessions and personal tokens. The edge has
// checked each caller against its row; these check the rest against the Account's own rows.
import { failureLine } from "@githost/lib/failure-line";
import * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import * as Credential from "./credential.ts";
import type * as Account from "../account/account.ts";
import type * as Agents from "../agents/agents.ts";
import * as AgentsOps from "../agents/agents-ops.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as TokenRunnersOps from "./token-runners-ops.ts";
import * as CredentialOps from "./credential-ops.ts";
import * as EndingOps from "./ending-ops.ts";
import * as OpenedWithOps from "./opened-with-ops.ts";
import * as LineageOps from "../lineage/lineage-ops.ts";
import * as LineageSql from "../lineage/lineage-sql.ts";
import * as LeakedOps from "./leaked-ops.ts";
import * as SessionOps from "../session/session-ops.ts";
import * as EndingSql from "./ending-sql.ts";
import * as CredentialSql from "./credential-sql.ts";
import * as WebSessionsOps from "./web-sessions-ops.ts";

const badCredentials = (): HttpError =>
  new HttpError({
    status: 401,
    type: "bad_credentials",
    message: "Bad credentials",
  });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** Entries one page of a token's lists holds, at most, and when none is asked. */
const TOKEN_MADE_PAGE = 100;

/** How many a page of a token's list asks for: 422 for anything but 1 to TOKEN_MADE_PAGE. */
function pageLimit(params: URLSearchParams): number {
  const limit = Number(params.get("limit") ?? TOKEN_MADE_PAGE);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > TOKEN_MADE_PAGE)
    throw invalid("limit: 1 to " + TOKEN_MADE_PAGE);
  return limit;
}

/** The raw credential an exchange route was called with (the edge let nothing else through). */
function credentialOf(access: Account.ContextAccess): string {
  if (access.caller.kind !== "raw") throw badCredentials();
  return access.caller.credential;
}

/** POST /verify: the bearer to a principal seal for `aud`, charging the request's meter. */
async function postVerify(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const credential = credentialOf(access);
  const body = CredentialOps.parseVerifyBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await CredentialOps.verify(access.context, {
      ...body,
      credential,
      now: Date.now(),
    }),
  );
}

/**
 * POST /verify/front: auth's service scope verifying a credential for the front `via` (only auth's
 * own service claim reaches it). The credential rides in the body; the seal is minted as at /verify.
 */
async function postVerifyFront(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = CredentialOps.parseFrontVerifyBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await CredentialOps.verify(access.context, { ...body, now: Date.now() }),
  );
}

/** POST /sessions: sign in with a full personal token. */
async function postSessions(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const credential = credentialOf(access);
  return AccountOps.json(
    await CredentialOps.signIn(
      access.context,
      credential,
      WebSessionsOps.parseFrom(await AccountOps.readJson(request)),
      Date.now(),
    ),
    201,
  );
}

/** POST /sessions/oidc: a session for the person auth's sign-in resolved to this account. */
async function postSessionsOidc(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  const signedInAs = WebSessionsOps.parseSignedInAs(body);
  const asked = WebSessionsOps.parseMethodAsked(body, signedInAs);
  const { context } = access;
  const { entity } = context;
  if (entity.type !== "User")
    throw new HttpError({
      status: 404,
      type: "not-a-person",
      message: "Only a person signs in",
    });
  if (entity.revokedAt !== null || entity.retiredAt !== null)
    throw new HttpError({
      status: 403,
      type: "revoked",
      message: "The account is revoked",
    });
  return AccountOps.json(
    await CredentialOps.openSession(
      context,
      null,
      signedInAs,
      Date.now(),
      undefined,
      undefined,
      () => {
        if (asked !== null) LineageOps.requireNotPaused(context, asked);
      },
    ),
    201,
  );
}

/** POST /browser/code: a one-time code for the agent's own session to sign its browser in with. */
async function postBrowserCode(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = CredentialOps.parseBrowserCodeBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await CredentialOps.mintBrowserCode(access, body, Date.now()),
    201,
  );
}

/** POST /browser/sessions: auth's sign-in trades a browser code for the page cookie's session. */
async function postBrowserSessions(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = CredentialOps.parseBrowserSignInBody(
    await AccountOps.readJson(request),
  );
  return AccountOps.json(
    await CredentialOps.openBrowser(access.context, body, Date.now()),
    201,
  );
}

/** DELETE /sessions/current: sign out with the session's own token. */
async function deleteSessionCurrent(
  access: Account.ContextAccess,
): Promise<Response> {
  await CredentialOps.endSession(access.context, credentialOf(access));
  return new Response(null, { status: 204 });
}

/** The person themselves, asking about their own browsers: 403 for anyone else, their agents included. */
function requireOwnBrowsers(access: Account.ContextAccess): void {
  if (!AccountOps.isSelf(access) || access.context.entity.type !== "User")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only the person sees the browsers they're signed in on",
    });
  AccountOps.requirePerson(access, "The browsers you're signed in on");
}

/** GET /web-sessions?by=&after=: the browsers signed in as this person. */
function getWebSessions(
  access: Account.ContextAccess,
  request: Request,
  params: URLSearchParams,
): Response {
  requireOwnBrowsers(access);
  return AccountOps.json(
    WebSessionsOps.list(
      access.context,
      request.headers.get(Credential.SESSION_HEADER),
      params.get("by"),
      params.get("after"),
      Date.now(),
    ),
  );
}

/** DELETE /web-sessions/:id: sign one browser out, and nothing else. */
function deleteWebSession(access: Account.ContextAccess, id: string): Response {
  requireOwnBrowsers(access);
  WebSessionsOps.end(access, id, Date.now());
  return new Response(null, { status: 204 });
}

/**
 * DELETE /credentials: a person's every token, session and connected app ends; the account stays.
 * The person themselves (signing out everywhere) or a site administrator (whose own Account says so,
 * 1). An agent's tokens end at /tokens, each one within its roles.
 */
async function deleteCredentials(
  access: Account.ContextAccess,
): Promise<Response> {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  if (!AccountOps.isSelf(access) && !(await AccountOps.letInAsAdmin(access)))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only the person or a site administrator ends their credentials",
    });
  if (access.context.entity.type !== "User")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "Only a person's credentials end together; an agent's end at its tokens",
    });
  const ended = CredentialOps.endCredentials(
    access.context,
    Date.now(),
    AuditActs.actorOf(access),
  );
  return AccountOps.json({ ended });
}

/**
 * GET /tokens: the live tokens and those lately ended (`revokedAt`, `expiresAt`), to the account itself, its person owner or an administrator, on a
 * full credential: a narrow one doesn't see the account's other tokens.
 */
async function getTokens(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await CredentialOps.tokensOf(access));
}

/**
 * POST /tokens: a personal token, for whoever makes this account's (AccountOps.requireTokenMaker); one auth
 * issues (a new agent's first token), under `S(auth, issue)`; or a stand-in's full-access one, for a site administrator.
 */
async function postTokens(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller } = access;
  const issued =
    caller.kind === "claims" && caller.opened.claims.kind === "service"
      ? caller.opened.claims
      : undefined;
  if (issued === undefined) {
    AccountOps.requireNotSession(access);
    AccountOps.requireFullCredential(access);
    if (access.context.entity.type === "User")
      AccountOps.requirePerson(
        access,
        "A personal token is made by its person.",
      );
    if (await AccountOps.givesStandIn(access)) {
      const at = Date.now();
      const asked = CredentialOps.parseTokenBody(
        "User",
        await AccountOps.readJson(request),
        at,
      );
      return AccountOps.json(
        await CredentialOps.createStandInToken(access, asked, at),
        201,
      );
    }
    await AccountOps.requireTokenMaker(access);
  }
  const now = Date.now();
  if (issued !== undefined) {
    // A new agent's first token, for its creator.
    const { madeWith, madeWithId, origin, ...first } =
      CredentialOps.parseIssueBody(await AccountOps.readJson(request), now);
    const madeBy = issued.acting.kind === "for" ? issued.acting.id : null;
    return AccountOps.json(
      await CredentialOps.createToken(
        access.context,
        first,
        now,
        {
          madeBy,
          madeWith,
          madeWithId,
          origin,
          // As its body says: whoever asked has worked it out from the token they're on.
          end: null,
          actor: AuditActs.actorOf(access),
        },
        false,
      ),
      201,
    );
  }
  const body = CredentialOps.parseTokenBody(
    access.context.entity.type,
    await AccountOps.readJson(request),
    now,
  );
  if (body.full) throw CredentialOps.fullIsMadeInASession();
  const end = await recordGiven(access);
  return AccountOps.json(
    await CredentialOps.createToken(
      access.context,
      body,
      now,
      CredentialOps.giverOf(access, end),
      false,
    ),
    201,
  );
}

/**
 * Record at the caller's Account (1) that the token they're on gives this agent one, before it's given,
 * so they find it once they revoke theirs (GET /tokens/:tokenId/agents, and the revoke's audit entry).
 * Nothing for an agent's own, which its account's line has, nor for a caller on no token. Answers when
 * their token ends, as it stands there now (giverOf's `asked`); null: never, or nothing was recorded.
 */
async function recordGiven(
  access: Account.ContextAccess,
): Promise<number | null> {
  const principal = AccountOps.principalOf(access);
  const tokenId = AgentsOps.tokenUsed(access);
  if (
    access.context.entity.type !== "Bot" ||
    principal === undefined ||
    tokenId === null ||
    AccountOps.isSelf(access)
  )
    return null;
  return await AgentsOps.recordTokenAgent(
    access,
    principal.id,
    tokenId,
    access.context.entity.accountId,
  );
}

/** POST /tokens/full: the person's full-access token, on their session's own text. */
async function postTokensFull(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const credential = credentialOf(access);
  const now = Date.now();
  const body = CredentialOps.parseFullTokenBody(
    await AccountOps.readJson(request),
    now,
  );
  return AccountOps.json(
    await CredentialOps.createFullToken(access.context, credential, body, now),
    201,
  );
}

/** DELETE /tokens/:tokenId: revoke a personal token. */
async function deleteToken(
  access: Account.ContextAccess,
  tokenId: string,
): Promise<Response> {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  await AccountOps.requireSelfOwnerOrAdmin(access);
  if (
    CredentialOps.revokeToken(
      access.context,
      tokenId,
      Date.now(),
      AuditActs.actorOf(access),
    )
  )
    await AgentsOps.deliverStanding(access, "The token is revoked");
  return new Response(null, { status: 204 });
}

/**
 * POST /credential/leaked `{hashes, where}`: the live credentials of this account they name end, and
 * its people hear where they were found (leaked-ops.ts). S(auth|repo, leaked) for this account only.
 */
async function postLeaked(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const { caller, context } = access;
  const forId =
    caller.kind === "claims" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === "leaked" &&
    caller.opened.claims.acting.kind === "for"
      ? caller.opened.claims.acting.id
      : undefined;
  if (forId !== context.entity.accountId)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Leaked credentials are ended at the account they belong to",
    });
  const body = LeakedOps.parseLeakedBody(await AccountOps.readJson(request));
  const { revoked, unknown, computers, grantChanged } = LeakedOps.revokeLeaked(
    context,
    body,
    Date.now(),
  );
  if (grantChanged)
    await AgentsOps.deliverStanding(access, "The leaked token is revoked");
  return AccountOps.json({ revoked, unknown, computers });
}

/**
 * POST /tokens/made-by `{memberId, at}`: that person left the organization that owns this agent, or,
 * at /tokens/owner-demoted, owns it no longer; its walk calls, under `S(auth, member-left)`. The tokens
 * they made here by `at` end. At the top of its chain, a former owner still runs it as any member does,
 * so nothing changes here; when they left, the organization stops it too, and its session with it
 * (SessionOps.stopCreatorLeft). A demotion's end a page at a time: {more: true} while there may be
 * others. Its version goes up and reaches its home Tenant (1) when either
 * changed anything.
 */
async function postTokensMadeBy(
  access: Account.ContextAccess,
  request: Request,
  lost: Agents.StandingLost,
): Promise<Response> {
  const body = AgentsOps.parseStandingLost(await AccountOps.readJson(request));
  const { memberId } = body;
  const heads = SessionOps.chainOf(access.context).at(-1) === memberId;
  if (lost === "demoted" && heads) return new Response(null, { status: 204 });
  const now = Date.now();
  const { bumped, more } = CredentialOps.revokeMadeBy(
    access.context,
    lost,
    body,
    now,
  );
  // Nobody's act, as the tokens' end: it follows from their leaving, which the organization's log has.
  const stopped =
    lost === "left" &&
    AuditActs.act(
      access.context,
      { actor: Audit.NOBODY, now, from: { act: null, why: "maker-left" } },
      () => SessionOps.stopCreatorLeft(access.context, memberId, now),
    );
  if (bumped || stopped)
    await AgentsOps.deliverStanding(
      access,
      stopped
        ? "The person it worked for left the organization"
        : "Tokens its maker made are revoked",
    );
  return more
    ? AccountOps.json({ more } satisfies Credential.MadeByMore)
    : new Response(null, { status: 204 });
}

/**
 * GET /apps/:appId: the named token whose acts carry this app id (githost#112), to api for anyone
 * holding its slug. The id is random and shown only on those acts, so holding it is what lets one
 * ask: it is never a directory of a person's tokens. An id no token here shows as a program's (a
 * session's, gh's own hands, an agent's) gets the same 404, after the same one indexed read, as an
 * id no token has. A revoked token still answers: the acts it made still name it.
 */
function getApp(access: Account.ContextAccess, appIdParam: string): Response {
  const notFound = () =>
    new HttpError({ status: 404, type: "not-found", message: "Not Found" });
  const appId = Number(appIdParam);
  if (
    !Number.isSafeInteger(appId) ||
    appId <= 0 ||
    String(appId) !== appIdParam
  )
    throw notFound();
  const { context } = access;
  const token = CredentialSql.selectByAppId(context.sql, appId);
  if (
    token === undefined ||
    context.entity.type !== "User" ||
    token.ownHands ||
    token.name === ""
  )
    throw notFound();
  return AccountOps.json({ appId, name: token.name } satisfies Credential.App);
}

/**
 * GET /tokens/:tokenId/agents?after=&limit=: the agents this account's token made, issued a token
 * for or changed the grant of, by id, live token or not. To the account itself, on a full credential: a fine-grained token
 * doesn't see what another made.
 */
function getTokenAgents(
  access: Account.ContextAccess,
  tokenId: string,
  params: URLSearchParams,
): Response {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  AccountOps.requireSelf(access);
  const after = Number(params.get("after") ?? 0);
  if (!Number.isSafeInteger(after) || after < 0)
    throw invalid("after: an agent's id");
  const limit = pageLimit(params);
  const rows = CredentialSql.pageTokenAgents(
    access.context.sql,
    tokenId,
    after,
    limit + 1,
  );
  const agents = rows.slice(0, limit);
  return AccountOps.json({
    agents,
    next: rows.length > limit ? (agents.at(-1)?.agentId ?? null) : null,
  } satisfies Credential.TokenAgents);
}

/**
 * GET /line?token=&webSession=: auth, about to keep what this account's person does with a token, in a browser of
 * theirs, or both (`S(auth, sign-in)`): what those are and came from. 401 once either has ended.
 */
function getLine(access: Account.ContextAccess, on: URLSearchParams): Response {
  requireForThis(access);
  return AccountOps.json(
    CredentialOps.liveLine(
      access.context,
      on.get("token"),
      on.get("webSession"),
      Date.now(),
    ),
  );
}

/**
 * POST /line/link {tokenId, webSession, accountId}: auth, about to make a sign-in link for `accountId` with this
 * account's token, in a browser of theirs, or both: what those are and came from, as GET /line. Whom it's for is
 * kept with it, so a leak of any of that reaches them. A link that isn't made after all leaves one told for nothing.
 */
async function postLineLink(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  requireForThis(access);
  const body = CredentialOps.parseLinkFor(await AccountOps.readJson(request));
  return AccountOps.json(
    CredentialOps.lineForLink(access.context, body, Date.now()),
  );
}

/** POST /leaked/link {id}: auth, from an administrator's account: what a sign-in link for this one was made with leaked. */
async function postLeakedLink(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  requireForThis(access);
  const body = LeakedOps.parseLinkLeaked(await AccountOps.readJson(request));
  LeakedOps.linkLeaked(access.context, body, Date.now());
  return new Response(null, { status: 204 });
}

/**
 * POST /session/line: a person's browser, on its own cookie, about to add a way to sign in: the token that opened
 * it with that token's line, and all a leak would follow to it. 401 once it's signed out, so it adds none.
 */
async function postSessionLine(
  access: Account.ContextAccess,
): Promise<Response> {
  return AccountOps.json(
    await CredentialOps.sessionLine(
      access.context,
      credentialOf(access),
      Date.now(),
    ),
  );
}

/** POST /leaked/asked {ids}: auth, for this account's own page or a sign-in here: which of them leaked. */
async function postLeakedAsked(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  requireForThis(access);
  const { ids } = LeakedOps.parseAsked(await AccountOps.readJson(request));
  return AccountOps.json({
    ids: [...LineageSql.selectLeaked(access.context.sql, ids)],
  } satisfies Credential.LeakedAsked);
}

/**
 * POST /tokens/link-stands: auth, as somebody opens or uses a sign-in link this administrator made
 * (`S(auth, sign-in)`): whether it still works (CredentialOps.linkStands).
 */
async function postLinkStands(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  requireForThis(access);
  const body = CredentialOps.parseLinkMade(await AccountOps.readJson(request));
  return AccountOps.json({
    stands: CredentialOps.linkStands(access.context, body),
  } satisfies Credential.LinkStands);
}

/** auth's own claim acting for this account, which records what its token makes: 403 otherwise. */
function requireForThis({ caller, context }: Account.ContextAccess): void {
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for" ||
    caller.opened.claims.acting.id !== context.entity.accountId
  )
    throw new HttpError({ status: 403, message: "Forbidden" });
}

/**
 * POST /tokens/:tokenId/runners `{ownerId, runnerId, name}`: a join's collect asking, for computer
 * `runnerId` of `ownerId`, whether this person's token still stands to add it (`S(auth, token-runner)`,
 * acting for that owner). TokenRunnersOps.holdRunner: its end, or the one 404.
 */
async function postTokenRunner(
  access: Account.ContextAccess,
  tokenId: string,
  request: Request,
): Promise<Response> {
  const { caller } = access;
  const ownerId =
    caller.kind === "claims" &&
    caller.opened.iss === "auth" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === "token-runner" &&
    caller.opened.claims.acting.kind === "for"
      ? caller.opened.claims.acting.id
      : undefined;
  const body = await AccountOps.readJson(request);
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { runnerId, name } = body;
  if (typeof runnerId !== "string" || runnerId === "")
    throw invalid("runnerId: the computer's id");
  if (typeof name !== "string") throw invalid("name: the computer's name");
  if (ownerId === undefined || body["ownerId"] !== ownerId)
    throw new HttpError({ status: 403, message: "Forbidden" });
  return AccountOps.json(
    TokenRunnersOps.holdRunner(
      access.context,
      tokenId,
      { ownerId, runnerId, name },
      Date.now(),
    ),
  );
}

/**
 * POST /tokens/:tokenId/agents `{agentId}`: auth recording, for this account, an agent its token is
 * about to be issued a token for (`S(auth, tree)`), answering when the token ends, as it stands now: what
 * it gives ends by then. A repeat changes nothing; 401 once the token has ended.
 */
async function postTokenAgent(
  access: Account.ContextAccess,
  tokenId: string,
  request: Request,
): Promise<Response> {
  const { context } = access;
  requireForThis(access);
  const body = await AccountOps.readJson(request);
  const agentId: unknown = AccountOps.isRecord(body)
    ? body["agentId"]
    : undefined;
  if (
    typeof agentId !== "number" ||
    !Number.isSafeInteger(agentId) ||
    agentId <= 0
  )
    throw invalid("agentId: an account id");
  const now = Date.now();
  // Its seal outlasts its revoke by up to a minute: it gives nothing in that time.
  const endsAt = CredentialOps.endToGive(context, tokenId, now);
  CredentialSql.insertTokenAgent(context.sql, tokenId, agentId, now);
  return AccountOps.json({ endsAt } satisfies Credential.TokenAgentAdded);
}

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** GET /tokens/ending: the account itself, on a full credential. */
async function getTokensEnding(
  access: Account.ContextAccess,
): Promise<Response> {
  AccountOps.requireNotSession(access);
  AccountOps.requireFullCredential(access);
  AccountOps.requireSelf(access);
  return AccountOps.json(await EndingOps.list(access.context));
}

/** DELETE /tokens/ending/:id: an agent's tokens end at another time now (`S(auth, tree)`). 204, known or not. */
function deleteTokensEnding(
  access: Account.ContextAccess,
  id: string,
): Response {
  requireForThis(access);
  EndingSql.deleteEnding(access.context.sql, Number(id));
  return new Response(null, { status: 204 });
}

/** PUT /tokens/ending `{agents, expiresAt}`: the person themselves (actsAsPerson) carries on agents of their list. 202. */
async function putTokensEnding(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  AccountOps.requirePerson(
    access,
    "Carrying on agents' tokens is done by their person themselves.",
  );
  AccountOps.requireSelf(access);
  const body = await AccountOps.readJson(request);
  const agents: unknown = AccountOps.isRecord(body) ? body.agents : undefined;
  if (
    !AccountOps.isRecord(body) ||
    !isTime(body.expiresAt) ||
    !Array.isArray(agents) ||
    agents.length === 0 ||
    agents.length > Credential.MAX_ENDING ||
    !agents.every(isTime)
  )
    throw invalid(
      "Expected {agents, expiresAt}, at most " +
        String(Credential.MAX_ENDING) +
        " agents",
    );
  EndingOps.carryListed(
    access.context,
    { agents, expiresAt: body.expiresAt },
    Date.now(),
  );
  return new Response(null, { status: 202 });
}

/** PUT /tokens/end `{expiresAt}`: an agent's owner, as themselves (actsAsPerson), carries it on. */
async function putTokensEnd(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = await AccountOps.readJson(request);
  if (!AccountOps.isRecord(body) || !isTime(body.expiresAt))
    throw invalid("Expected {expiresAt}");
  return AccountOps.json(
    await EndingOps.carryOn(access, { expiresAt: body.expiresAt }),
  );
}

/**
 * POST /tokens/ending `{agentId, login, chain, givers, endsAt, madeAt, usedAt, warning}`: an agent that answers to this account
 * saying the last of its tokens ends (`S(auth, tree)`). A repeat changes nothing.
 */
async function postTokensEnding(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  requireForThis(access);
  const body = await AccountOps.readJson(request);
  if (
    !AccountOps.isRecord(body) ||
    typeof body.agentId !== "number" ||
    !Number.isSafeInteger(body.agentId) ||
    body.agentId <= 0 ||
    typeof body.login !== "string" ||
    !Array.isArray(body.chain) ||
    !body.chain.every(isTime) ||
    !Array.isArray(body.givers) ||
    !body.givers.every(isTime) ||
    !isTime(body.endsAt) ||
    !isTime(body.madeAt) ||
    (body.usedAt !== null && !isTime(body.usedAt)) ||
    (body.warning !== "week" && body.warning !== "day")
  )
    throw invalid(
      "Expected {agentId, login, chain, givers, endsAt, madeAt, usedAt, warning}",
    );
  const { agentId, login, chain, givers, endsAt, madeAt, usedAt, warning } =
    body;
  EndingOps.hear(
    access.context,
    { agentId, login, chain, givers, endsAt, madeAt, usedAt, warning },
    Date.now(),
  );
  return new Response(null, { status: 204 });
}

/** POST /tokens/stands: whether what opened a way into an agent's machine still stands, asked by its Account. */
async function postTokensStands(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  requireForThis(access);
  const by = OpenedWithOps.parse(await AccountOps.readJson(request));
  return AccountOps.json({
    token: OpenedWithOps.idOf(access.context, by, Date.now()) ?? null,
  } satisfies Credential.Standing);
}

/**
 * POST /tokens/made-with `{agents: [[id, …above]]}`: another owner's list asking, of agents this account's
 * tokens gave one to, whether such a token was revoked since (`S(auth, tree)`). In the same order.
 */
async function postTokensMadeWith(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  requireForThis(access);
  const body = await AccountOps.readJson(request);
  const agents: unknown = AccountOps.isRecord(body) ? body.agents : undefined;
  const isIds = (value: unknown): value is number[] =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= Credential.MAX_MADE_WITH_IDS &&
    value.every(isTime);
  if (
    !Array.isArray(agents) ||
    agents.length > Credential.MAX_ENDING ||
    !agents.every(isIds)
  )
    throw invalid(
      "Expected {agents}: at most " +
        String(Credential.MAX_ENDING) +
        " lists of ids",
    );
  const { sql, entity } = access.context;
  return AccountOps.json({
    madeWith: EndingSql.selectMadeWith(sql, entity.accountId, agents),
  } satisfies Credential.MadeWithAnswer);
}

/** A rotation's grant change that its home didn't take: queued already; logged, not answered. */
function logUndelivered(error: unknown): void {
  console.error(failureLine("token rotated; its change is queued", error));
}

/** Whether the credential asking is the token `tokenId` of this account itself. */
function isItself(access: Account.ContextAccess, tokenId: string): boolean {
  const credential = AccountOps.principalOf(access)?.credential;
  return (
    AccountOps.isSelf(access) &&
    credential?.kind === "token" &&
    credential.id === tokenId
  );
}

/**
 * PATCH /tokens/:tokenId (githost#548): a live personal token's name, limits or an earlier end. Asked
 * as making one is (the account itself, its person owner, an owner of its organization or an
 * administrator, on a full credential; a person's by them), or by the token itself, which may only
 * narrow, rename itself or end sooner (403 for more). An agent's: its version goes up and
 * reaches its home Tenant before this answers.
 */
async function patchToken(
  access: Account.ContextAccess,
  tokenId: string,
  request: Request,
): Promise<Response> {
  AccountOps.requireNotSession(access);
  const itself = isItself(access, tokenId);
  if (!itself) {
    AccountOps.requireFullCredential(access);
    if (access.context.entity.type === "User")
      AccountOps.requirePerson(
        access,
        "A personal token is made by its person.",
      );
    await AccountOps.requireTokenMaker(access);
  }
  const now = Date.now();
  const body = CredentialOps.parseTokenChange(
    access.context.entity.type,
    await AccountOps.readJson(request),
    now,
  );
  const { view, bumped } = CredentialOps.changeToken(
    access.context,
    tokenId,
    body,
    now,
    AuditActs.actorOf(access),
    itself,
  );
  if (bumped) await AgentsOps.deliverStanding(access, "The token is changed");
  return AccountOps.json(view);
}

/**
 * POST /tokens/:tokenId/rotate: a new token in a live one's place; a person's, only by them (actsAsPerson). With
 * `{expires}`, it ends then (Renew…), judged as making one is, and never asked by the token itself:
 * a copy that could renew itself would have no end.
 */
async function postTokenRotate(
  access: Account.ContextAccess,
  tokenId: string,
  request: Request,
): Promise<Response> {
  AccountOps.requireNotSession(access);
  if (access.context.entity.type === "User")
    AccountOps.requirePerson(access, "A personal token is made by its person.");
  else AccountOps.requireFullCredential(access);
  await AccountOps.requireTokenMaker(access);
  // One renewed by the stand-in would outlast what its administrator gave it.
  if (access.context.entity.standIn) throw CredentialOps.onlyAnAdministrator();
  const now = Date.now();
  const { expires } = CredentialOps.parseRotateBody(
    request.headers.get("content-length") === "0" || request.body === null
      ? null
      : await AccountOps.readJson(request),
    now,
  );
  if (expires !== null && isItself(access, tokenId))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A token can't renew itself to a new end: renew it signed in, or with another full-access token",
    });
  const end = await recordGiven(access);
  const { rotated, bumped } = await CredentialOps.rotateToken(
    access.context,
    tokenId,
    now,
    CredentialOps.giverOf(access, end),
    AccountOps.isSelf(access),
    expires,
  );
  // The new token is shown either way: a 503 here would lose it, and the old one is already over.
  if (bumped)
    await AgentsOps.deliverStanding(access, "The token is rotated").catch(
      logUndelivered,
    );
  return AccountOps.json(rotated, 201);
}

export {
  postTokenRunner,
  deleteCredentials,
  deleteSessionCurrent,
  getWebSessions,
  deleteWebSession,
  deleteToken,
  deleteTokensEnding,
  getApp,
  getTokenAgents,
  getLine,
  postLineLink,
  postLeakedLink,
  postLeakedAsked,
  postLinkStands,
  postSessionLine,
  getTokens,
  getTokensEnding,
  postBrowserCode,
  postBrowserSessions,
  postLeaked,
  postSessions,
  postSessionsOidc,
  postTokenAgent,
  postTokenRotate,
  patchToken,
  postTokens,
  postTokensEnding,
  postTokensMadeWith,
  postTokensStands,
  postTokensFull,
  postTokensMadeBy,
  postVerify,
  postVerifyFront,
  putTokensEnd,
  putTokensEnding,
};
