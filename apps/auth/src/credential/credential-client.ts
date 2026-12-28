// The credential aspect's typed client (backend-client).
// One function per route in routes.ts, each one subrequest. The caller passes the credential the
// route accepts as `access.token`: a seal it minted, or a raw credential on the exchange routes.

import type * as Lineage from "../lineage/lineage.ts";
import type * as Agents from "../agents/agents.ts";
import * as Client from "../client.ts";
import { query, segment } from "../client.ts";
import type * as Account from "../account/account.ts";
import * as Credential from "./credential.ts";

/** `POST /verify`: a raw credential (`access.token`) to a principal seal for `aud`. Call `verifiable` first, to choose the object. */
async function verifyCredential(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.VerifyBody,
): Promise<Credential.Verified> {
  const response = await Client.callAccount(access, ref, "POST", "/verify", {
    json: body,
  });
  return response.json<Credential.Verified>();
}

/**
 * `POST /verify/front`: auth's service scope verifying `body.credential` for the front `body.via`,
 * with auth's own service claim (purpose `verify`) as `access.token`.
 */
async function verifyForFront(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.FrontVerifyBody,
): Promise<Credential.Verified> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/verify/front",
    { json: body },
  );
  return response.json<Credential.Verified>();
}

/** `POST /sessions`: sign in with a full personal token (`access.token`). */
async function openSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
  from: Credential.SignInFrom,
): Promise<Credential.SessionOpened> {
  const response = await Client.callAccount(access, ref, "POST", "/sessions", {
    json: { from },
  });
  return response.json<Credential.SessionOpened>();
}

/** `POST /sessions/oidc`: a web session for an account auth's sign-in resolved (auth `sign-in`). */
async function openOidcSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.OidcBody,
): Promise<Credential.SessionOpened> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/sessions/oidc",
    { json: body },
  );
  return response.json<Credential.SessionOpened>();
}

/** `POST /browser/sessions`: auth's sign-in trades an agent's browser code for its page session. */
async function openBrowser(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.BrowserSignInBody,
): Promise<Credential.BrowserOpened> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/browser/sessions",
    { json: body },
  );
  return response.json<Credential.BrowserOpened>();
}

/** `POST /browser/code`: the agent's own session asks for a code to sign its browser in with. */
async function browserCode(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.BrowserCodeBody,
): Promise<Credential.BrowserCode> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/browser/code",
    { json: body },
  );
  return response.json<Credential.BrowserCode>();
}

/** `DELETE /sessions/current`: sign out: the session's own token (`access.token`) ends it. */
async function endSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<void> {
  await Client.callAccount(access, ref, "DELETE", "/sessions/current", null);
}

/**
 * `GET /web-sessions`: the browsers signed in as this person; `session`, the text of the page's own
 * cookie, marks the one asking. `by`, a token's id, lists that token's browsers in place of the tokens.
 */
async function listWebSessions(
  access: Client.AccountAccess,
  ref: Account.Ref,
  session: string | null,
  by: string | null,
  after: string | null,
): Promise<Credential.WebSessionList> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/web-sessions" + Client.query({ by, after }),
    null,
    session === null
      ? {}
      : { [Credential.SESSION_HEADER]: await Credential.hash(session) },
  );
  return response.json<Credential.WebSessionList>();
}

/** `DELETE /web-sessions/:id`: sign that browser out, and nothing else; 404 once it's signed out. */
async function endWebSession(
  access: Client.AccountAccess,
  ref: Account.Ref,
  id: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/web-sessions/" + encodeURIComponent(id),
    null,
  );
}

/** `POST /credential/leaked`: end the account's live credentials these hashes name (leaked-ops.ts). */
async function postLeaked(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.LeakedBody,
): Promise<Credential.LeakedResult> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/credential/leaked",
    { json: body },
  );
  return response.json<Credential.LeakedResult>();
}

/** `GET /tokens`: the account's live tokens. */
async function listTokens(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Credential.TokenList> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/tokens",
    null,
  );
  return response.json<Credential.TokenList>();
}

/**
 * `GET /apps/:appId`: a person's named token as GitHub's app (githost#112), for api under
 * S(api, apps); a 404 (HttpError) for an id no token shows as a program's.
 */
async function getApp(
  access: Client.AccountAccess,
  ref: Account.Ref,
  appId: number,
): Promise<Credential.App> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/apps/" + String(appId),
    null,
  );
  return await response.json<Credential.App>();
}

/** `POST /tokens`: make a token; its text is shown once. */
async function createToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.TokenCreateBody,
): Promise<Credential.TokenCreated> {
  const response = await Client.callAccount(access, ref, "POST", "/tokens", {
    json: body,
  });
  return response.json<Credential.TokenCreated>();
}

/** `POST /tokens` from auth itself (`S(auth, issue)`): a new agent's first token, for its creator. */
async function issueToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.IssueBody,
): Promise<Credential.TokenCreated> {
  return await createToken(access, ref, body);
}

/**
 * `POST /tokens/full`: a person's full-access token, its text shown once. `access.token` is their web
 * session's own text, not a seal: auth checks it's a session they signed in to themselves.
 */
async function createFullToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.FullTokenBody,
): Promise<Credential.TokenCreated> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/full",
    { json: body },
  );
  return response.json<Credential.TokenCreated>();
}

/**
 * `POST /tokens/:tokenId/runners`: whether the person's token still stands to add computer `runnerId`
 * of the owner the seal acts for (`S(auth, token-runner)`), kept if so; its end. 404 otherwise.
 */
async function holdRunner(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
  body: Credential.TokenRunnerBody,
): Promise<Credential.TokenRunnerHeld> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/" + segment(tokenId) + "/runners",
    { json: body },
  );
  return response.json<Credential.TokenRunnerHeld>();
}

/**
 * `POST /tokens/made-by` for someone who left the organization, or `/tokens/owner-demoted` for a former
 * owner of it: end the tokens `memberId` made here by `at` (`S(auth, member-left)`). {more} while there may
 * be others, so it's to be asked again; undefined: there are none.
 */
async function revokeTokensMadeBy(
  access: Client.AccountAccess,
  ref: Account.Ref,
  lost: Agents.StandingLost,
  body: Agents.MemberLeftBody,
): Promise<Credential.MadeByMore | undefined> {
  const path = lost === "left" ? "/tokens/made-by" : "/tokens/owner-demoted";
  const response = await Client.callAccount(access, ref, "POST", path, {
    json: body,
  });
  return response.status === 204
    ? undefined
    : await response.json<Credential.MadeByMore>();
}

/** `POST /tokens/ending`: tell the person an agent answers to that its tokens end (auth `tree`). */
async function tellEnding(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.EndingBody,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/tokens/ending", {
    json: body,
  });
}

/** `DELETE /tokens/ending/:id`: the person forgets an agent whose tokens end at another time (auth `tree`). */
async function forgetEnding(
  access: Client.AccountAccess,
  ref: Account.Ref,
  agentId: number,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/tokens/ending/" + String(agentId),
    null,
  );
}

/** `PUT /tokens/ending`: carry on these agents of the person's list, the queue does each; signed in. */
async function carryListed(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.CarryBody,
): Promise<void> {
  await Client.callAccount(access, ref, "PUT", "/tokens/ending", {
    json: body,
  });
}

/**
 * `POST /tokens/stands`: the id of the person's session or token `by` names, while it stands; null once it has
 * ended, or if it's none of theirs (auth `machine`). Throws when it can't be asked.
 */
async function stands(
  access: Client.AccountAccess,
  person: Account.Ref,
  by: Credential.OpenedWith,
): Promise<Credential.Standing> {
  const response = await Client.callAccount(
    access,
    person,
    "POST",
    "/tokens/stands",
    { json: by },
  );
  return response.json<Credential.Standing>();
}

/** `POST /tokens/link-stands`: whether a sign-in link this administrator made still works (S(auth, sign-in)). */
async function linkStands(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.LinkMadeBody,
): Promise<Credential.LinkStands> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/link-stands",
    { json: body },
  );
  return response.json<Credential.LinkStands>();
}

/** `POST /tokens/made-with`: whether an owner's tokens that made these agents ended since (auth `tree`). */
async function madeWith(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.MadeWithBody,
): Promise<Credential.MadeWithAnswer> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/made-with",
    { json: body },
  );
  return response.json<Credential.MadeWithAnswer>();
}

/** `GET /tokens/ending`: the person's agents whose tokens end within a week, or have ended. */
async function listEnding(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Credential.EndingList> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/tokens/ending",
    null,
  );
  return response.json<Credential.EndingList>();
}

/** `PUT /tokens/end`: at an agent, its tokens go on until `expiresAt`; its owner, signed in. */
async function carryOn(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.EndBody,
): Promise<Credential.EndBody> {
  const response = await Client.callAccount(access, ref, "PUT", "/tokens/end", {
    json: body,
  });
  return response.json<Credential.EndBody>();
}

/** `GET /tokens/:tokenId/agents`: the agents a token made or issued a token for, a page by id. */
async function listTokenAgents(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
  q: { readonly after: number | null; readonly limit: number | null },
): Promise<Credential.TokenAgents> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/tokens/" + segment(tokenId) + "/agents" + query(q),
    null,
  );
  return response.json<Credential.TokenAgents>();
}

/** `GET /line` (S(auth, sign-in)): what's made on a token, in a browser or both came from; 401 once either has ended. */
async function readLine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  on: Lineage.Source,
): Promise<Credential.TokenLine> {
  const response = await Client.callAccount(
    access,
    ref,
    "GET",
    "/line" + query({ token: on.madeWithId, webSession: on.webSession }),
    null,
  );
  return response.json<Credential.TokenLine>();
}

/** `POST /line/link` (S(auth, sign-in)): the same for a sign-in link about to be made for `body.accountId`, which is kept. */
async function readLinkLine(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.LinkFor,
): Promise<Credential.TokenLine> {
  const response = await Client.callAccount(access, ref, "POST", "/line/link", {
    json: body,
  });
  return response.json<Credential.TokenLine>();
}

/** `POST /leaked/link` (S(auth, sign-in)): something a sign-in link for this account was made with leaked. */
async function tellLinkLeaked(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.LinkLeaked,
): Promise<void> {
  await Client.callAccount(access, ref, "POST", "/leaked/link", {
    json: body,
  });
}

/** `POST /session/line`: the same for the web session `access.token` is, on its own text; 401 once it's signed out. */
async function readSessionLine(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Credential.TokenLine> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/session/line",
    null,
  );
  return response.json<Credential.TokenLine>();
}

/** `POST /leaked/asked` (S(auth, sign-in)): which of `ids` leaked at this account. */
async function askLeaked(
  access: Client.AccountAccess,
  ref: Account.Ref,
  body: Credential.LeakedAsked,
): Promise<Credential.LeakedAsked> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/leaked/asked",
    { json: body },
  );
  return response.json<Credential.LeakedAsked>();
}

/** `POST /tokens/:tokenId/agents`: record an agent a token is issuing a token for (auth `tree`), and when that token ends. */
async function addTokenAgent(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
  body: Credential.TokenAgentBody,
): Promise<Credential.TokenAgentAdded> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/" + segment(tokenId) + "/agents",
    { json: body },
  );
  return response.json<Credential.TokenAgentAdded>();
}

/** `DELETE /tokens/:tokenId`: revoke a token. */
async function revokeToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
): Promise<void> {
  await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/tokens/" + segment(tokenId),
    null,
  );
}

/** `PATCH /tokens/:tokenId`: a token renamed, narrowed, or made to end sooner; widened only by whoever could make it. */
async function changeToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
  body: Credential.TokenChangeBody,
): Promise<Credential.View> {
  const response = await Client.callAccount(
    access,
    ref,
    "PATCH",
    "/tokens/" + segment(tokenId),
    { json: body },
  );
  return response.json<Credential.View>();
}

/** `POST /tokens/:tokenId/rotate`: a new token in the old one's place; the old one and its sessions end. */
async function rotateToken(
  access: Client.AccountAccess,
  ref: Account.Ref,
  tokenId: string,
  body: Credential.RotateBody | null = null,
): Promise<Credential.TokenRotated> {
  const response = await Client.callAccount(
    access,
    ref,
    "POST",
    "/tokens/" + segment(tokenId) + "/rotate",
    body === null ? null : { json: body },
  );
  return response.json<Credential.TokenRotated>();
}

/** `DELETE /credentials`: end a person's every token, session and connected app. */
async function endCredentials(
  access: Client.AccountAccess,
  ref: Account.Ref,
): Promise<Credential.Ended> {
  const response = await Client.callAccount(
    access,
    ref,
    "DELETE",
    "/credentials",
    null,
  );
  return response.json<Credential.Ended>();
}

export {
  holdRunner,
  postLeaked,
  verifyCredential,
  verifyForFront,
  openSession,
  openOidcSession,
  openBrowser,
  browserCode,
  endSession,
  listWebSessions,
  endWebSession,
  listTokens,
  getApp,
  listTokenAgents,
  linkStands,
  readLine,
  readLinkLine,
  readSessionLine,
  tellLinkLeaked,
  askLeaked,
  addTokenAgent,
  tellEnding,
  forgetEnding,
  carryListed,
  madeWith,
  stands,
  listEnding,
  carryOn,
  createToken,
  issueToken,
  createFullToken,
  revokeToken,
  changeToken,
  revokeTokensMadeBy,
  rotateToken,
  endCredentials,
};
