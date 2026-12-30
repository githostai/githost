// Every route the auth Worker serves: its Account Domain's and its service scope's. Each row says
// what the route accepts and how many subrequests it makes at most: a fixed number, never one that
// grows with anything (the charter). The config's `limits.subrequests` is taken from this
// table, and each route's bound test reads it, so the two can't drift apart.
//
// Claims: a principal seal minted by auth; service claims from a named
// issuer for a purpose; runner claims; a raw credential (the exchange routes only); or anonymous.

import type { IssuerName } from "@githost/lib/claims";
import { CODESPACE_STOP } from "@githost/lib/codespace-stop";
import {
  FRONTS,
  anonymous,
  principal,
  raw,
  runner,
  service,
  type Accepts,
  type Consumer,
  type Method,
  type ObjectRows,
  type Route,
} from "@githost/lib/route-table";
import { FOUND_RETRIES, REQUEST_RETRIES } from "@githost/directory/d1";
import { TELL_STUCK_COST } from "@githost/directory/stuck";

/** The Account Domain's routes. */
const ACCOUNT_ROUTES: readonly Route[] = [
  {
    aspect: "account",
    method: "POST",
    path: "/",
    accepts: [service(["auth"], "create")],
    subrequests: 3,
    summary:
      "Construct the account (auth's create, after the directory claim). External resources go first: the Tenant's POST / (people and organizations; an agent's home is its owner's Tenant), then its Inbox's POST /, both S(auth, \"construct\"). Then its first facts on the Account stream to its home Tenant (account/created, and an agent's account/standing at version 0, with what it's given there), S(auth, \"replication\").",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "account",
    method: "POST",
    path: "/pitr",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    // Served before the account's own state is read: the storage's bookmarks, and the oldest entry of the
    // audit log still on its way (its row in audit_out and in the log).
    rows: { read: 4, written: 0 },
    summary:
      "{at} | {bookmark}: point-in-time recovery (a site administrator, through api): the next session starts at that moment. 200 {bookmark, undo}; 422 when the storage refuses the moment (no history, past 30 days); 503 pitr-waiting for a time asked while the audit log's last entries are on their way to its home, for at most 5 minutes. Served before the account's own state is read.",
  },
  {
    aspect: "account",
    method: "POST",
    path: "/pitr/restart",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    // It only aborts the object, before its state is read. The pool can't watch an abort, so this is by
    // construction (lib pitr.ts postPitrRestart).
    rows: { read: 0, written: 0 },
    summary:
      "End this session after /pitr, so the next request opens the recovered one. The call always fails.",
  },
  {
    aspect: "account",
    method: "POST",
    path: "/pitr/ended",
    accepts: [service(["api"], "admin")],
    subrequests: 2,
    summary:
      "{at}: after /pitr/restart, on the recovered account: nothing more is added to the running totals it sends the budgets above it, so what it spends next isn't taken for what they have already; and its stream starts over, telling its home what it is now (2: the version held there, the delivery), with nothing it numbers next under a number it had given, and each of its codespaces told of again. 204; again for the same recovery, it changes nothing; 503 while its home can't be reached, which it retries.",
    // Measured with 30 codespaces, all a person keeps unless their cap is raised (stream.test.ts): each is
    // numbered on and told again.
    rows: { read: 250, written: 150 },
  },
  {
    aspect: "removal",
    method: "DELETE",
    path: "/",
    accepts: [principal],
    subrequests: 5,
    summary:
      "Remove a person nobody ever used, so its login can be claimed again: a site administrator, on a full credential (their own Account says so, 1); anyone else 404. Marked and queued in one transaction, then what it holds is read at its home Tenant (1) and the directory lets it go (1), its ways to sign in go (1) and the administrator's audit log hears (1). 200 {removed: true}; 202 {removed: false} when a step failed, which the `removal/step` queue finishes, with the invitations waiting for it; 422 `account_in_use`, the account as it was, when it was ever used, can't be shown not to have been, or holds anything.",
    rows: { read: 60, written: 40 },
  },
  {
    aspect: "removal",
    method: "POST",
    path: "/removed",
    accepts: [service(["auth"], "removed")],
    subrequests: 0,
    summary:
      "At a site administrator's own Account: {accountId, login, cause}, an account they removed, kept in their audit log. 204, and the same again changes nothing.",
    rows: { read: 15, written: 12 },
  },
  {
    aspect: "account",
    method: "GET",
    path: "/",
    accepts: [anonymous, principal, service(FRONTS, "profile")],
    subrequests: 1,
    summary:
      "The profile: everything to the account itself, its person owner or an administrator (another principal's Account is asked, 1); the public view to anyone else.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "account",
    method: "PATCH",
    path: "/",
    accepts: [principal, service(["mcp"], "profile")],
    subrequests: 4,
    summary:
      "Change the profile, its name and bio (an organization's description): the account itself, never a session's token, or an owner of the organization (its Tenant says, 1). An agent's is its bio alone: the agent itself, in a session too, an owner of its organization (1), or whoever may set its goal (SessionOps.requireMayRun, 3). A new name's `account/profile` fact goes to the Tenant (1).",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 30, written: 6 },
  },
  {
    aspect: "account",
    method: "PUT",
    path: "/zone",
    accepts: [principal],
    subrequests: 0,
    summary:
      "{zone}: the time zone a person's browser is in, an IANA name, as a page they opened found it (web's POST /-/zone). The person themself, on a full credential. What starts for them on githost's machines from then on keeps its time by it (githost#864). 204, and the same zone again writes nothing; 422 for no zone.",
    rows: { read: 10, written: 1 },
  },
  {
    aspect: "account",
    method: "GET",
    path: "/whoami",
    accepts: [principal, service(FRONTS, "profile")],
    subrequests: 6,
    summary:
      "The caller's own account, its current session and its budget: the account itself only. For an agent with no budget of its own, what it spent is read from each budget it spent from (GET /budget/used, at most 6).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "account",
    method: "PUT",
    path: "/site-admin",
    accepts: [principal, service(["auth"], "claim")],
    subrequests: 3,
    summary:
      "Make or unmake a person a site administrator: an administrator themselves, signed in or on their full-access token (403 sign-in-required for a fine-grained token; the caller's Account says it is one, 1), or auth's first-administrator claim (`claim`, for this account). The row first, then signin.admins (D1, 1), then the directory's display copy (D1, 1).",
    // The row, and its audit entry with a copy queued for their home: 14 R, 15 W.
    rows: { read: 20, written: 20 },
  },
  {
    aspect: "account",
    method: "GET",
    path: "/site-admin",
    accepts: [service(["auth"], "site-admin")],
    subrequests: 0,
    summary:
      "Whether this account is a site administrator: the row, read for another Account's administrator check (the seal never says). `acts` also asks that it's live, and with `?token=` that the token of its own still works: what a stand-in's token rests on (githost#747).",
    rows: { read: 12, written: 0 },
  },
  {
    aspect: "account",
    method: "POST",
    path: "/site-admin/tokens",
    accepts: [service(["auth"], "site-admin")],
    subrequests: 0,
    summary:
      "At a site administrator's own Account: {accountId, login, tokenId, expiresAt, cause}, a token they made for a stand-in, kept in their audit log (githost#747).",
    // The entry, and its copy queued for their home.
    rows: { read: 15, written: 12 },
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/verify",
    accepts: [raw],
    // An agent's owner, asked for a lease of its shared bucket and asked once more when that
    // lease is spent at once (RateLimitOps.chargeShared): once per 200 requests, two at most.
    // A stand-in's asks the administrator who made it (standInToken), and is a person's, so never those two.
    subrequests: 2,
    summary:
      "A raw token (the bearer) to a principal seal for `aud`, charging the request's meter.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/verify/front",
    accepts: [service(["auth"], "verify")],
    // An agent's owner, asked for a lease of its shared bucket and asked once more when that
    // lease is spent at once (RateLimitOps.chargeShared): once per 200 requests, two at most.
    subrequests: 2,
    summary:
      "auth's service scope verifying a raw token for a front: {credential, aud, rid, meter, via}, `via` the front's iss from its own claim. As /verify, and a connector token only via mcp.",
    // Written: the token's use, now and then, and once for each account that a credential of its own has been used
    // (CredentialUsed, githost#813).
    rows: { read: 20, written: 1 },
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/sessions",
    accepts: [raw],
    // A stand-in's token asks the administrator who made it (1).
    subrequests: 1,
    // The session, and its entry in the audit log with the copy for its home (removal.test.ts).
    rows: { read: 30, written: 22 },
    summary: "Sign in with a full personal token: a web session.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/sessions/oidc",
    accepts: [service(["auth"], "sign-in")],
    subrequests: 0,
    summary:
      "A web session for an account auth's sign-in resolved (GitHub, Google, OIDC). 403 `method-paused` where the way in was added from something that leaked, and the person has another that wasn't.",
    // As POST /sessions: 16 read and 16 written in all (removal.test.ts). A method added from something keeps what,
    // 2 written an id, and it and the person's others are looked for among what leaked: usually none, one or two ids,
    // at most the 100 a line keeps each.
    rows: { read: 1020, written: 220 },
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/browser/code",
    // The code and its audit entry: 20 R, 16 W at most, the agent's or the person's.
    rows: { read: 40, written: 25 },
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    summary:
      "{session, next?}: a one-time code (60 s) for the agent's own running session to sign its container's browser in with (docs/api/runners.md). Only the agent itself on that session's token (credential `session`). {code, expiresAt}; 403 anyone else, 409 a session that isn't running, 422 a `next` that isn't a path on this site. With no session: a person's own web sign-in link, made with their full personal token on their own bare seal and nothing else (403), bound to that token; `next` as for an agent: a path on this site, \"/\" when absent, else 422. Its making is in the audit log.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/browser/sessions",
    // The code taken, its session checked and the browser session kept: 29 R, 17 W at most.
    rows: { read: 40, written: 25 },
    accepts: [service(["auth"], "sign-in")],
    subrequests: 0,
    summary:
      "{code}: auth's sign-in trades a browser code for the browser session the page cookie holds (`ghw_`, at most 12 hours, only while its session runs): the code taken, its session checked and the browser session kept in one transaction. {token, expiresAt, next}; 401 for a code that's unknown, used, expired, or whose session has stopped.",
  },
  {
    aspect: "credential",
    method: "DELETE",
    path: "/sessions/current",
    accepts: [raw],
    subrequests: 0,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary: "Sign out: the session's own token ends it.",
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/web-sessions",
    accepts: [principal],
    subrequests: 0,
    // At most 100 they signed in to, by TokenSignedIn; then 10 tokens, each with at most 201 of its browsers
    // by TokenOpenedBy (an index entry and a row each), or 11 of one token's.
    rows: { read: 4600, written: 0 },
    summary:
      "The browsers signed in as this person (githost#762): `signedIn`, those they signed in to (the newest 100), and `opened`, the tokens with browsers open, 10 a page, each with how many (200 counted at most) and their last use; or with ?by=, a token's id, that token's browsers, 10 a page, newest first (?after= the last answer's `next`, either way). Each by its own id, with the user-agent and rough place of its sign-in, when it signed in and was last used, and the provider, link or token that let it in. `x-githost-session`, the asking browser's session by its hash, marks it `current`. The person alone, signed in, on a full-access token or in an app they connected; 403 anyone else, their agents and an administrator included.",
  },
  {
    aspect: "credential",
    method: "DELETE",
    path: "/web-sessions/:id",
    accepts: [principal],
    subrequests: 0,
    // The session's row and its audit entry, with the copy for its home.
    rows: { read: 30, written: 22 },
    summary:
      "Sign one of this person's browsers out: its web session goes, and nothing else ends. In their audit log. Who may is who GET /web-sessions answers; 404 `not-signed-in` for one that isn't theirs or has signed out.",
  },
  {
    aspect: "credential",
    method: "DELETE",
    path: "/credentials",
    // Each live personal token is revoked at about 9 rows read and 9 written (its row, its indexes and its
    // audit entry): at the tokens cap (5,000), 45,000 each way. Its open web sessions end by TokenSession, about
    // 3 rows read and 1 written each, as many as its sign-ins within a session's life (tests/system/rows.json).
    // Each connected app that ends (at most 100) has an audit entry too, about 13 rows each way.
    // Measured beside 200 live tokens, 200 ended and 40 sessions: 1,933 R, 1,847 W (credential-rows.test.ts).
    // Each codespace of theirs is locked, about 13 rows each way.
    rows: { read: 47700, written: 47700 },
    accepts: [principal],
    subrequests: 1,
    summary:
      "End a person's every credential, the account staying live: personal tokens, web sessions and connected apps; and stop their codespaces, each until they start it. The person themselves, or a site administrator (whose own Account says so, 1), on a full credential. Their agents keep working. An agent gets 422; its tokens end one by one.",
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/apps/:appId",
    accepts: [service(["api"], "apps")],
    subrequests: 0,
    // One token, by its app id's index (CredentialSql.selectByAppId).
    rows: { read: 10, written: 0 },
    summary:
      "A person's named token as GitHub's app, by the random app id its acts carry (githost#112): its name, to api for whoever holds its slug; a 404 for an id no token shows as a program's, the same as one no token has.",
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/tokens",
    accepts: [principal],
    subrequests: 2,
    summary:
      "The account's tokens: the live ones, newest first, then the ended ones kept, most recently ended first, at most the tokens cap in all. The account itself, its person owner, an owner of the organization that owns it (its Tenant says, 1) or an administrator (the caller's Account says it is one, 1).",
    // The live tokens by TokenEnd and a page of the ended by TokenEnded, about 2 rows each, at most the tokens cap (5,000)
    // in all: 841 R beside 200 live and 200 ended (credential-rows.test.ts).
    rows: { read: 10500, written: 0 },
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens",
    accepts: [principal, service(["auth"], "issue")],
    subrequests: 3,
    summary:
      "Make a fine-grained token, shown once. A person's: only themselves, signed in, on a full-access token or in an app they connected (403 for a fine-grained token, and for anyone else). An agent's: itself, its person owner, an owner of its organization (1), or auth's own issue (an agent's first token, the one full token made here). For an agent, the token it's given on is recorded at its person's Account (1). An organization holds none (422). A stand-in's full-access token, a site administrator themselves, signed in or on their full-access token (their Account, 1): it ends in 7 days at most, and is in both their audit logs (theirs at their Account, 1).",
    // The writes are the token and its indexes (17, two of them what made it: madeWithId's index finds what its revoke
    // ends), its audit entry and, for one that expires, the wake at its end: 27 W with all of them, over the system
    // suite. It also reads each live token once, to hold the account to its cap: 14 R.
    rows: { read: 40, written: 30 },
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/tokens/:tokenId/agents",
    // A page of at most 100 agents, a row each: 102 R at a full page.
    rows: { read: 130, written: 0 },
    accepts: [principal],
    subrequests: 0,
    summary:
      "The agents a personal token (or a session it opened) made or issued a token for, by id (?after=&limit=, ≤100 a page), live or revoked token: the account itself, on a full credential.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/full",
    accepts: [raw],
    // A stand-in's token asks the administrator who made it (1), and is refused.
    subrequests: 1,
    summary:
      "A person's full-access token, shown once, on the text of their own web session or full-access token: {name, expires}. 403 for a fine-grained token or anyone else's; it always ends (422 for never).",
    // Measured over the API suite: 14 R and 21 W, and in its fixture 28 R and 29 W. The writes are the token, its
    // indexes, its audit entry and, for one that expires, the wake at its end. It also reads each live token once, to
    // hold the account to its cap.
    rows: { read: 40, written: 35 },
  },
  {
    aspect: "device",
    method: "POST",
    path: "/device/look",
    accepts: [raw],
    subrequests: 2,
    summary:
      "web's /login/device: the pending grant a typed code names (signin D1, 1), with where and when it was asked for, on the person's own web session's text; charged to the person (CredentialLimiter, 1). 404 \"No such code\" for anything else.",
    // The grant is signin D1's; measured over auth's tests (rows-from-units).
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "device",
    method: "POST",
    path: "/device/approve",
    accepts: [raw],
    // One more on a stand-in's browser, for the administrator who made its token (standInToken).
    subrequests: 4,
    summary:
      "web's /login/device approves a code {code, repositories}: on the person's own web session, signed in or opened by their full-access token, gh's token is made here (DEVICE_PERMISSIONS, 90 days) and held sealed in the grant (signin D1: the read and the approval, 2) for the poll to take once; charged to the person (1). A grant gone meanwhile revokes the token and is 404.",
    // The token gh's grant holds, made here as POST /tokens makes one; measured over auth's tests
    // (rows-from-units).
    rows: { read: 30, written: 32 },
  },
  {
    aspect: "device",
    method: "POST",
    path: "/device/deny",
    accepts: [raw],
    subrequests: 3,
    summary:
      "web's /login/device denies a code {code}: the client's next poll is access_denied (signin D1, 2); charged to the person (1).",
    // The grant is signin D1's; measured over auth's tests (rows-from-units).
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/link-stands",
    // Each token of a line, at most the 100 it keeps, 2 R each, and when they last signed out everywhere.
    rows: { read: 225, written: 0 },
    accepts: [service(["auth"], "sign-in")],
    subrequests: 0,
    summary:
      "auth, at the administrator who made a sign-in link, as somebody opens or uses it: {madeAt, tokens}, when it was made and the line of the token it was made with (empty: signed in). {stands}: false once their account has ended, they're no longer an administrator, they've signed out everywhere since, or a token of the line was revoked.",
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/line",
    // The token, then a row for each token above it, and what else a leak follows: at most the 100 a line keeps, 2 R each.
    rows: { read: 620, written: 0 },
    accepts: [service(["auth"], "sign-in")],
    subrequests: 0,
    summary:
      "auth, for this account, as its person keeps a sign-in method that was paused: ?token=, one of its tokens or connections, ?webSession=, a browser of theirs, or both. {tokens}, that token, what made it, and so on up, and {from}, the browsers it was made in and what else only a leak follows, for the signin database to keep. 401 once either has ended.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/line/link",
    // As GET /line, and a row with its index entry for each of the line, kept with whom the link is for.
    rows: { read: 720, written: 200 },
    accepts: [service(["auth"], "sign-in")],
    subrequests: 0,
    summary:
      "auth, for this account, as its administrator makes a sign-in link for {accountId} on {tokenId, webSession}, either null: {tokens, from} as GET /line, for the signin database to keep. This account keeps whom it's for, so what leaks here reaches them (POST /leaked/link). 401 once either has ended.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/leaked/link",
    // A page of the tokens, browsers and apps that came from it, their codespaces locked, and a notice: 1201 R beside
    // many more (credential-rows.test.ts), and a fifth.
    rows: { read: 1450, written: 800 },
    accepts: [service(["auth"], "sign-in")],
    subrequests: 0,
    summary:
      "auth, from the account of an administrator who made this person a sign-in link with {id}, which leaked: what came in by the link ends as what a leak here led to does, the way in it added goes by that from now on, their own links' people hear, and they're told, once. 204, a repeat too.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/session/line",
    accepts: [raw],
    subrequests: 0,
    // As GET /line, and the session itself.
    rows: { read: 640, written: 0 },
    summary:
      "auth's sign-in, on a person's own web session, as they add a sign-in method in that browser: {tokens}, the token that opened it with what made that, empty where they signed in, and {from}, the session itself and what else only a leak follows. 401 once it's signed out.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/leaked/asked",
    accepts: [service(["auth"], "sign-in")],
    subrequests: 0,
    rows: { read: 2010, written: 0 },
    summary:
      "auth, for this account: {ids: [≤1,000]}, what a sign-in method or link was added from: {ids}, those that leaked here.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/:tokenId/agents",
    // One row: 2 R, 2 W.
    rows: { read: 10, written: 5 },
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary:
      "auth, for this account, records {agentId} under the token that is about to issue that agent a token, and answers {endsAt}: when that token ends, as it stands now (null: never), which what it gives ends by. A repeat changes nothing. 401 once the token has ended.",
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/tokens/replace",
    // As DELETE /credentials, with the new token: 1,978 R, 1,877 W beside 200 live tokens, 200 ended and 40
    // sessions; at the tokens cap, about 45,000 each way, and its open web sessions (tests/system/rows.json).
    rows: { read: 47200, written: 47200 },
    accepts: [principal],
    subrequests: 4,
    summary:
      "At an agent: one new full token, shown once, in place of its every personal token, the web sessions they opened and its connected apps; its children and roles stay, and so does a session its runner holds. Its person owner or an owner of its organization (its Tenant says, 1), on a full credential or a token with agents: write for that organization when every role the agent has is one it could give, and neither it nor an agent below it has been given a saved key (403 agent-has-keys; its home says, 1). 409 revoked or retired: it never restores. Recorded under the caller's token (their Account, 1); its new version goes to its home Tenant (1), and the token is answered even if that's queued.",
  },
  {
    aspect: "credential",
    method: "DELETE",
    path: "/tokens/:tokenId",
    // The token and the web sessions it opened, about 13 rows read and 1 written each, as many as it opened within a session's life (tests/system/rows.json): 101 R, 45 W beside 20 of them.
    // And the first page of the tokens it made, all the way down (MADE_WITH_PAGE, 20), each as the token itself; the rest from the queue (credential/made-with-end).
    // The walk to them reads every token that came from this one before the page's limit: not a fixed bound. The cap holds the live ones, and those that ran out are kept 90 days; a real line is a few (token-rows.test.ts has what each reads).
    // And the first page of the apps any of them connected (MADE_WITH_PAGE), each its row and audit entry: their own tokens are connector/prune's to delete.
    // And the codespaces those tokens made, locked in the same act: 456 R, 378 W at 30, all a person keeps unless their cap is raised (own-codespace-acts.test.ts), and about 13 each way for each past that.
    rows: { read: 1400, written: 900 },
    accepts: [principal],
    subrequests: 3,
    summary:
      "Revoke a token, and the tokens it made and the apps any of them connected, all the way down, in this account (a page here, the rest from the queue): the account itself, its person owner, an owner of its organization (1) or an administrator (1). The agents it made go on, and its audit entry names them. An agent's: its version goes up and reaches its home Tenant (1) before this answers.",
  },
  {
    aspect: "credential",
    method: "PATCH",
    path: "/tokens/:tokenId",
    // As DELETE /tokens/:tokenId: the token, its audit entry, and the web sessions it opened when what it may do moved.
    rows: { read: 130, written: 60 },
    accepts: [principal],
    subrequests: 3,
    summary:
      "Change a live personal token (githost#548): its name, an earlier end, and a person's token's permissions and repositories. Asked as making one is (the account itself, its person owner, an owner of its organization (1) on a full credential; a person's by them, signed in or on a full-access token), or by the token itself, which may narrow, rename itself or end sooner and never widen (403). A later end is rotate's (422). An agent's: its version goes up and reaches its home Tenant (1) before this answers.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/:tokenId/rotate",
    // As DELETE /tokens/:tokenId, with the new token: 321 R, 59 W beside 20 sessions it opened, as many as it opened within a session's life (tests/system/rows.json).
    // And its audit entry reads the agents it names, 100 at most (madeAgents): 432 R beside many (credential-rows.test.ts), 331 without them. Moving what the old one made to the new one reads 1, and each it made.
    rows: { read: 520, written: 90 },
    accepts: [principal],
    subrequests: 4,
    summary:
      "Rotate a token, with `{expires}` for a new end (Renew…, judged as making one is, and never asked by the token itself, 403) or none to keep its lifetime (the account itself, its person owner or an owner of its organization, 1; a person's fine-grained one, only by them, signed in or on a full-access token, and their full-access one never, 403): a new one in its place, shown once, and the old one and every session it opened end. An agent's: the token it's given on is recorded at its person's Account (1), its version goes up and is delivered to its home Tenant (1); the new token is answered even if that delivery is queued, and the agent waits (grant-pending) until it lands.",
  },
  {
    aspect: "ratelimit",
    method: "POST",
    path: "/rate/charge",
    whileStopped: true,
    accepts: [service(FRONTS, "rate")],
    // As /verify: an agent's owner, for its lease.
    subrequests: 2,
    summary:
      "Charge a request a front serves on a seal it holds, as verify charges the first: the rate state, refused or not. On the seal of this account, with the credential's SHA-256 (hex): 401 once that credential no longer stands (revoked, expired, its account ended), so a cached seal outlives none of them.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ratelimit",
    method: "POST",
    path: "/rate/late",
    whileStopped: true,
    accepts: [service(FRONTS, "rate")],
    subrequests: 0,
    summary:
      "Charge a request whose cost was known only at its end. `for` must be this account.",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ratelimit",
    method: "POST",
    path: "/rate/lease",
    accepts: [service(["auth"], "lease")],
    subrequests: 0,
    summary:
      "{resource, want}: at an agent's owner, from the agent's Account (auth's claim `for` the agent, one of this owner's): up to `want`, at most 200, of the bucket all the owner's agents share (`requests` an hour, its caps), never more than it has left. {granted, limit, used, reset}; 403 for anyone else.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ratelimit",
    method: "GET",
    path: "/rate",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The caps and buckets: an administrator (the caller's Account says it is one, 1).",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "ratelimit",
    method: "PUT",
    path: "/rate",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Set the caps: an administrator any (the caller's Account says it is one, 1); an agent's person owner, or an owner of its organization (the org's Tenant, 1), core and graphql, up to the defaults.",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "caps",
    method: "GET",
    path: "/caps",
    accepts: [principal, service(["auth"], "caps")],
    subrequests: 1,
    summary:
      "The caps on what this account makes (docs/using/limits.md): each in force, its default, and the change that set it, with the latest changes. The account itself, auth's own service (an organization's creation reads its creator's), or a site administrator (the caller's Account says it is one, 1).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "deletion",
    method: "GET",
    path: "/deletion",
    accepts: [principal, service(FRONTS, "profile")],
    subrequests: 1,
    summary:
      "At an organization: `{deletion}`, the mark an owner's delete left (when, who, restorable until), or null while it stands. A deleted one's mark is its members' to read (its Tenant says, 1), and 404 to anyone else, as for an organization that isn't there (githost/githost#362).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "deletion",
    method: "PUT",
    path: "/deletion",
    accepts: [principal],
    subrequests: 3,
    summary:
      "An owner of the organization, as themselves (signed in or on their full-access token), deletes it (its Tenant says who owns it, 1): restorable for 90 days, and from now its login, repositories and pages are found by nobody but its owners' Restore. One act with its audit entry; the directory's copy (1) and the Tenant's `account/deletion` (1) on the request, and again from the queue until each holds. A repeat answers the mark that stands. 403 sign-in-required for a fine-grained token, an agent or a connector; 403 for a member; 404 for anyone else.",
    // Six messages, and the audit entry (tests/system/org-removed.test.ts: 46 and 30).
    rows: { read: 60, written: 35 },
  },
  {
    aspect: "deletion",
    method: "PUT",
    path: "/agents-stopped",
    accepts: [principal],
    subrequests: 1,
    summary:
      "An owner of the organization, as themselves (its Tenant says, 1), stops each of its agents that has a session open, from its queue, as PUT /stop stops one: its runner pushes its work, and an owner starts it again. Offered before a delete, which loses work not pushed. 202. 403 as PUT /deletion; 404 while it's deleted; 409 `restoring` while a restore is giving its agents back.",
    rows: { read: 20, written: 10 },
  },
  {
    aspect: "deletion",
    method: "PUT",
    path: "/org-stopped",
    accepts: [service(["auth"], "org-deleted")],
    subrequests: 1,
    summary:
      "`{org}`, at an organization's agent, from the walk PUT /agents-stopped starts (S(auth, org-deleted) acting for the organization): with a session open, stopped as its owner stops it, its version reaching its home Tenant (1) and its runner told from its queue. Nothing without one. 204; 403 for another organization's agent.",
    rows: { read: 80, written: 56 },
  },
  {
    aspect: "deletion",
    method: "PUT",
    path: "/org-deleted",
    accepts: [service(["auth"], "org-deleted")],
    subrequests: 4,
    summary:
      "`{org, at}`, at an organization's agent, from its deletion's walk (S(auth, org-deleted) acting for the organization): stopped as its owner stops it, and revoked as POST /revoke revokes it, the same calls. `{revoked}`: whether the deletion revoked it (this call, or the cascade of an agent above it since `at`), which its restore gives back. 403 for another organization's agent.",
    // POST /revoke's, and the stop's mark.
    rows: { read: 46_100, written: 45_600 },
  },
  {
    aspect: "deletion",
    method: "PUT",
    path: "/org-removed",
    accepts: [service(["auth"], "org-removed")],
    subrequests: 3,
    summary:
      "`{at, machine}`, at an organization's agent, once nobody can restore the organization (S(auth, org-removed) acting for it): a step of its going for good. Its Tenant has to say that the deletion at `at` stands and is over (1), or it's 409 and nothing changes. Its Inbox is deleted (1); it's retired by nobody, its home told (1), its machine at githost forgotten and its conversations let go of, by its queue. `{answer}`: `going`, or `gone` once it owes nobody anything, when the object has emptied itself. 403 for another organization's agent.",
    // POST /revoke's, and a page of conversations (deletion-agent-ops.ts CONVERSATIONS).
    rows: { read: 48_000, written: 47_500 },
  },
  {
    aspect: "deletion",
    method: "DELETE",
    path: "/org-deleted",
    accepts: [service(["auth"], "org-deleted")],
    subrequests: 3,
    summary:
      "At an organization's agent, from its restore's walk: un-revoked as POST /restore does, with no new token, and its stop standing, so it waits until someone starts it. Its version reaches its home Tenant (1), and the listing (1) and its own Inbox (1) hear. One a site administrator revoked stays revoked; so, with `sure=0`, does one that doesn't know the deletion revoked it. 204.",
    // Measured as POST /restore's, without its token.
    rows: { read: 80, written: 56 },
  },
  {
    aspect: "deletion",
    method: "DELETE",
    path: "/deletion",
    accepts: [principal],
    subrequests: 5,
    summary:
      "An owner restores a deleted organization within its window, as it was: the mark cleared in one act, as PUT's, with its copies, once its maker has a place for it (the directory's count 1, their cap 1). 422 `too_many_organizations` where they don't, 404 for one that isn't deleted, or whose window has ended.",
    // The mark, its audit entry, its news and two steps queued, whatever it has: its agents are given back by the
    // steps. Measured on an Account just woken (tests/system/org-removed.test.ts), 44 and 22, with a fifth over.
    rows: { read: 53, written: 27 },
  },
  {
    aspect: "caps",
    method: "PUT",
    path: "/caps",
    accepts: [principal],
    subrequests: 2,
    summary:
      "{caps: {organizations?, agents?, tokens?, runners?, repositories?}, reason?}, each a whole number up to its ceiling or null for the default: a site administrator themselves, signed in or on their full-access token (the caller's Account says it is one, 1). Each change is kept with who made it. A repository cap goes to the Tenant as `account/caps`, acked (1), before this answers; 503 when it hasn't, with the change kept and its delivery queued. 422 for an agent.",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 40, written: 14 },
  },
  {
    aspect: "agents",
    method: "GET",
    path: "/agents/:name",
    accepts: [principal, service(FRONTS, "resolve")],
    subrequests: 0,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "`owner/name` to the agent's id, at the owner's object. A name that isn't one answers the same 404 as one the caller may not see.",
  },
  {
    aspect: "connector",
    method: "POST",
    path: "/connector/codes",
    // The code, and expired unused ones swept: 4 R, 3 W.
    rows: { read: 10, written: 6 },
    accepts: [service(["auth"], "consent")],
    subrequests: 0,
    summary:
      "A signed-in person approves a client, through auth's consent page: a one-use code bound to the client, its redirect and its PKCE challenge.",
  },
  {
    aspect: "connector",
    method: "POST",
    path: "/connector/token",
    // A code's exchange counts the standing connections, a row for each the person holds: at most the 100 that may
    // stand, and those ended since the last connector/prune step, which the end queued. 207 R, 12 W beside 200 ended
    // and not yet removed; it queues that step itself, and records the connection in the audit log: 28 W beside
    // none. A refresh: 9 R, 10 W.
    rows: { read: 270, written: 36 },
    accepts: [raw],
    subrequests: 0,
    summary:
      "A code or refresh token (the bearer) to an access token and a new refresh token.",
  },
  {
    aspect: "connector",
    method: "POST",
    path: "/connector/revoke",
    // As DELETE /connector/grants/:id: 814 R, 203 W beside 200 tokens of its connection (tests/system/rows.json).
    rows: { read: 1030, written: 260 },
    accepts: [raw],
    subrequests: 0,
    summary:
      "A client gives back an access or refresh token of its own (the bearer, RFC 7009): its connection ends with every token it issued. An unknown or ended token answers the same 204; another client's is refused (401 invalid_client).",
  },
  {
    aspect: "connector",
    method: "GET",
    path: "/connector/grants",
    // A row for each connection the person holds: at most the 100 that may stand, and those ended since the last
    // connector/prune step. 202 R beside 200 ended and not yet removed.
    rows: { read: 260, written: 0 },
    accepts: [service(["auth"], "connections")],
    subrequests: 0,
    summary: "The clients this person has authorized.",
  },
  {
    aspect: "connector",
    method: "DELETE",
    path: "/connector/grants/:id",
    // Ends every token the connection issued, about 4 rows read and 1 written each. A standing connection keeps its
    // rotated tokens, a pair for each refresh, so a reused one is caught (tests/system/rows.json): 820 R, 205 W
    // beside 200. connector/prune removes them after.
    rows: { read: 1030, written: 260 },
    accepts: [service(["auth"], "connections")],
    subrequests: 0,
    summary: "Revoke a grant and every token it issued.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/revoke",
    // As DELETE /credentials, with the account's end: 1,976 R, 1,868 W beside 200 live tokens, 200 ended and 40
    // sessions; at the tokens cap, about 45,000 each way, and its open web sessions (tests/system/rows.json). The
    // children are the saga's.
    rows: { read: 47200, written: 47200 },
    accepts: [
      principal,
      service(FRONTS, "agents"),
      service(["auth"], "cascade"),
      service(["auth"], "cascade-admin"),
    ],
    subrequests: 4,
    summary:
      "Revoke this account and the agents it made: an agent's person owner, an owner of its organization (its Tenant says so, 1) or a site administrator (whose own Account says so, 1), or auth's cascade for the agent's creator. An owner of its organization may use a token with agents: write for it when every role the agent has is one it could give. Its credentials end at once, and its session is stopped on its runner from the agent's queue (session/stop); an agent's version reaches its home Tenant (1) and the listing (the owner's, or the directory's for a person) hears it (1) before this answers. A person's then says which organizations it leaves with no owner who can act (the directory, 1), and refuses nothing for it. The `tree/step` saga tells the listing again if that failed, and revokes the children, 8 a run. 422 `organization` for an organization, changing nothing.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/restore",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 5,
    // Measured in auth's own tests (rows-from-units.ts): at most 56 read and 43 written past the floor.
    rows: { read: 80, written: 56 },
    summary:
      "Restore a revoked agent, that agent only: its person owner or an owner of its organization (1), with a new token shown once, or a site administrator (1), with none; as themselves, never the agents above it. Recorded under the caller's personal token when one was used (their Account, 1). Where its owner restores it, the owner's Account says it has a place for it first (1), and refuses it otherwise. Its version reaches its home Tenant (1) before this answers; the `tree/step` saga tells its owner's list.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/retire",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 4,
    summary:
      "Retire an agent (202): its person owner, its chain (its creator first), an owner of its organization (1) or an administrator (1). Its credentials end and its version reaches its home Tenant (1) first; its session is stopped on its runner from the agent's queue (session/stop), and may only save its work until then; the `tree/step` saga frees its name, moves its children up to its creator and hands its repositories to its owner.",
    // By what its session was: ended 91 R / 32 W, or 101 / 36 with work still to save; stopping 106 / 31; running
    // 119 / 37 (session.test.ts, 2026-12-24). The rest of auth's tests reach 129 / 48, and
    // each machine it left before is asked too, a few rows more.
    rows: { read: 150, written: 60 },
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/tree/rechain",
    accepts: [service(["auth"], "tree")],
    subrequests: 7,
    // Measured in auth's own tests (rows-from-units.ts): at most 40 read and 26 written past the floor. Under another
    // person, each token that ends besides, as POST /tokens/made-by ends them, bounded by the tokens cap (5,000).
    rows: { read: 60560, written: 45535 },
    summary:
      "At a child, auth acting for its creator: it moves up to {to, chain} when that creator retired, or takes its creator's new chain when the creator was adopted or moved (to: the creator itself); a repeat is a no-op (204). Its owner's list hears, and its own agents' chains follow, from its own `tree/step`. Another person at the top, while it works on somebody's computer: its owner is asked whether that computer takes them (1), and it stops there if not. Its personal tokens end then but those that person made.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/tree/below",
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    rows: { read: 10, written: 6 },
    summary:
      "At an agent somebody took over: the one auth acts for, below it, says its session stopped or its Remote Control went off as its chain came to be headed by another person ({to, login, stopped, remote, at}). Kept until `to`, who headed it before, is told of them all in one notice (204).",
  },
  {
    aspect: "tree",
    method: "PUT",
    path: "/creator",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 13,
    // Measured in auth's own tests (rows-from-units.ts): at most 54 read and 41 written past the floor. Under another
    // person, each token that ends besides, as POST /tokens/made-by ends them, bounded by the tokens cap (5,000).
    rows: { read: 60580, written: 45554 },
    summary:
      "Adopt an agent (main's POST /users/:login/adopt): a person, its person owner or an owner of its organization (whichMembers, 1), on a full credential, becomes its creator, heading its chain. An agent adopts none (githost#530). At work on somebody's computer, it stops there unless its owner says that computer takes them (1). Where another person headed its chain, its personal tokens end but those the adopter made, each named in the answer, and its home hears before this answers (1). Never a retired agent (409). The adopter's Account records the child first (1); the owner's list hears, and the directory through it (1, best effort), and its own Inbox whom it answers to now (1, best effort); the old creator drops it (1, best effort). Its home hears on its own queue, and the list again after a failure.",
  },
  {
    aspect: "agents",
    method: "PUT",
    path: "/agents/listed",
    accepts: [service(["auth"], "tree")],
    subrequests: 1,
    summary:
      "At the owner: the agent auth acts for marks its row in the owner's list (revoked or live, retired, its creator) as of its own clock; an older mark changes nothing (the agent's `tree/step` saga). The directory's row takes the mark first (1: revoked or live, a retirement, ordered by the mark's time); a retirement then frees the name.",
    // A move to another creator writes the most: the row and its creator and path index entries, both
    // creators' counts, and the agents/repath message for those below. Measured in the API suite: 12.
    rows: { read: 10, written: 14 },
  },
  {
    aspect: "tree",
    method: "GET",
    path: "/tree/named",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 2,
    summary:
      "The owner's agents with ?part= anywhere in their name (at most ?limit=), revoked ones too, the name itself first, then those that start so: {agents, total, within}. To whoever reads GET /agents (whichMembers, 1), with each one's listing row (1). It looks through 2,000 of the owner's at most, those that can work first, and `within` says so where that isn't all of them.",
    // The names it looks through (agents-ops.ts NAMED_WITHIN), and each one found, by its id.
    rows: {
      read: 30 + 2_000,
      written: 0,
      each: { read: 3, written: 0, most: 100 },
    },
  },
  {
    aspect: "tree",
    method: "GET",
    path: "/tree/room",
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary:
      "At the owner, before a revoked agent comes back (POST /restore): 204 where it has a place for one more that can work; 422 `too_many_agents` at this githost's limit, 403 `agents_limit` at its plan's. Nothing is held for it.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/tree/children",
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary:
      "A creator records a child (a saga's step), one moving here from another creator too. Once it's rechained (`arrived`) it follows a stop or an end here (204).",
    rows: { read: 10, written: 5 },
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/tree/making",
    accepts: [service(["auth"], "tree")],
    subrequests: 6,
    summary:
      "At an agent making another, before the child's Account exists: in one transaction, the maker is live and may start agents (githost#530), what the child may start agents on (null: the maker's own) lies within the maker's, the chain has room, and the child is recorded. Then a budget asked for the child is written out of the one the maker spends from (POST /budget/give there, 1, and 1 for each it's passed on to). Answers the child's chain, its models and effort, whose budget the maker spends from and where the token making it came from. 403 for a maker that may make none, 422 naming what's too wide, too deep or too much. Repeated for the same child, it gives nothing more; with another budget, 422.",
    // auth's own tests read 36 and write 4 at most. A budget given moves its maker's, and that looks at the maker's run
    // (BudgetToldOps.moved): where session/told hasn't said the run's last change yet, it's told here, which a loaded
    // machine's suite wrote 12 for.
    rows: { read: 55, written: 20 },
  },
  {
    aspect: "tree",
    method: "DELETE",
    path: "/tree/making/:id",
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 2 written past the floor.
    rows: { read: 10, written: 5 },
    summary:
      "At the maker: the child wasn't made, so its record goes and any budget it was given comes back, from the queue (budget/land). 404 when it isn't recorded.",
  },
  {
    aspect: "tree",
    method: "POST",
    path: "/tree/children/:id/reassign",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 3,
    // Measured in auth's own tests (rows-from-units.ts): at most 6 read and 4 written past the floor.
    rows: { read: 20, written: 7 },
    summary:
      "{to}: this account hands one of the agents it made to `to`, another of them, which then answers for it, its creator heading its chain (202 {agent, to}). The account itself (an agent's session may), its person owner or an owner of its organization (1), never on a fine-grained token. 404 not one of its agents; 422 `to` not one either, the same one, or a chain too deep; 409 a retired agent, a `to` revoked or retired (each one's profile, 2). Its roles stay. A budget of its own goes with it; without one, it spends from `to`'s from then on. The `tree/step` saga moves it; a repeat while it's moving answers the same.",
  },
  {
    aspect: "tree",
    method: "DELETE",
    path: "/tree/children/:id",
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary: "A creator drops a child (a saga's step).",
  },
  {
    aspect: "page",
    method: "GET",
    path: "/page",
    // Its tokens, when asked, as GET /tokens reads them, at most the tokens cap: 868 R beside 200 live and 200 ended. Its sessions and ledger are pages.
    rows: { read: 10600, written: 0 },
    accepts: [principal],
    subrequests: 17,
    summary:
      "What an agent's page reads here, in one answer (?sessions=&ledger=&tokens=1): its profile, its place in its tree, what it may start, its goal, its newest sessions, its budget with the newest of its ledger, its tokens when asked, what its open session has listening (GET /session/apps), and `may`: whether the caller may set its goal, start, wake or stop it, fund it, hand it some of its own budget, revoke, restore or retire it, each by the check its own route runs first (an agent that would start it: its own Account, 1). Each part is what its own route answers, judged as that route judges it, as {value} or {refused: 403|404} by itself. Who the caller is to the agent is asked once for all of them: the organization's Tenant (1), the Account of an agent above it (1) or whether they administer the site (1); whether who made it left the organization (1); what it used from budgets it doesn't hold itself, by session and in all (12 at most); and what was used besides model calls, of its owner's Tenant (1). 404 for an account that isn't an agent.",
  },
  {
    aspect: "agents",
    method: "GET",
    path: "/tree",
    // Who stopped it, when and why, for a stopped agent to say so.
    whileStopped: true,
    accepts: [
      principal,
      service(FRONTS, "tree"),
      // A mod's start: whether the agent that picked the one it starts is below it.
      service(["auth"], "mod-start"),
    ],
    subrequests: 4,
    summary:
      "The agent's place in its tree, by id: its creator, its chain, its owner, retirement, a cascade under way, and a stop (an organization's agent whose chain starts from someone who left: its Tenant, 1). Who stopped it, when and why to the near (itself, its chain, 1 for an organization's, its person owner, a site administrator, 1) and to an owner of its organization (its Tenant, 1); whoever sees it in its owner's list reads `{reason: unavailable}` whatever holds it (its row there, 1), and for anyone else `stopped` is left out.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "agents",
    method: "GET",
    path: "/starts",
    accepts: [
      principal,
      service(FRONTS, "agents"),
      service(["auth"], "starts"),
    ],
    subrequests: 3,
    summary:
      "Whether the agent may make and start agents, and on which models and effort (null: any): the agent itself or its person owner; an owner of its organization, on a full credential or their token with agents: write for it (its Tenant, 1); its chain (the same, 1); a site administrator (their Account, 1). Or auth, for what that agent does (`starts`). What it may do to a repository is its role there, which its home says.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "agents",
    method: "PUT",
    path: "/starts",
    accepts: [principal, service(["mcp"], "agents")],
    subrequests: 3,
    summary:
      "{mayStart?, models?, effort?}: whether the agent may make and start agents (githost#530), and on which models and most effort (githost#236), for itself alone; those it made keep theirs, and what's left out stays. Its person owner or an owner of its organization (its Tenant, 1) sets it as they like; an agent above it in its chain only within its own (its Account, 1). On a full credential, or a person's token that manages its organization's agents, for an agent whose roles are within it (its home, 1); never a person's session token or a connector's, never the agent itself. Answers it as it stands.",
    rows: { read: 14, written: 8 },
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/repositories",
    accepts: [principal],
    // Its Tenant (whoever manages it), the directory twice for an organization's, the owner's Tenant to check,
    // the token recorded, and the owner's Tenant to give.
    subrequests: 6,
    summary:
      "{role, repos: [id…] or \"all\"}: one owner's repositories given to an agent that's made, as a making gives them (githost#648): each checked on its owner's side on the caller's seal (422 `repositories-not-given` naming each that can't be, nothing changed; 422 `too-many-owners` past one owner), then given. \"all\" is its owner's every repository, later ones included. A person's agent gets a role where its person administers or writes; an organization's on its organization's alone. By its person owner or an owner of its organization (its Tenant, 1), never an agent. Safe to repeat. 200 {notGiven}.",
    rows: { read: 18, written: 10 },
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/acceptance/agents",
    accepts: [service(["auth"], "acceptance")],
    subrequests: 5,
    summary:
      "At the holder `acceptance-agents` only: an agent of the acceptance interface (its name rule), owned by the holder, which owns no repository, given nothing, with its first token: D1's takeIdBlock once per 1,024 agents, its POST /, its name in the directory's index, its token.",
    rows: { read: 20, written: 16 },
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/agents",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 13 + 2 * 2 /* agents.ts MAX_NAMED_OWNERS */,
    summary:
      "Create an owned agent: a person's own, an organization's by one of its owners (its Tenant says, 1), on a full credential or a token with agents: write for it (then what it's given fits inside the token), or one an agent of this owner makes (its own Account checks its models and effort, the chain and the budget, POST /tree/making, 1; its home gives it at most what its maker has, and all of it where nothing's named), who is its creator, under a name none of the org's teams has (its Tenant says, 1) and no retired agent had. Its POST /, its name in the directory's display index (D1), its first token, the token it's made on at its creator's Account when that isn't the owner (1: when it ends, 401 once it has), the child record there (1); D1's takeIdBlock once per 1,024 agents; the secrets it's given at its person's keys object, when any are named or a retry finishes it (1); and the repositories named in `given` {role, repos}, looked up in the directory (D1), checked first and given last at each owner's Tenant, at most 2 owners (2 each; githost#648): 422 `repositories-not-given` with `errors`, one a repository, making nothing. A half-made agent is finished only by the same request (422 otherwise). `firstToken: false` makes no token. `start: {runner}`, for one started next: 422 in the start's own words where it would have nowhere to go, making nothing (the owner's keys object, 1, when that could be githost's container).",
    // A person's own on their token, which is read twice, taking a new block of ids, which one in 1,024 does: 31 R,
    // 16 W with the request's own 10 R (org-agents.test.ts), and a few to spare. One that's to start reads what
    // POST /runners/pick does: its maker's chain up to the owner, and who's on the owner's computers.
    rows: { read: 55, written: 19 },
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/agents/placeholders",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 7,
    // Measured in auth's own tests (rows-from-units.ts): at most 4 read and 5 written past the floor.
    rows: { read: 20, written: 9 },
    summary:
      "At an organization, {name, createdAt}: a placeholder agent for an identity from before githost (an import's author), made already retired, with no role, credential, session or budget; every path that revives or empowers an agent refuses it. By an owner (its Tenant, 1) on a full credential or a token that manages its agents, or one of its agents that may start agents whose person is an owner (its Tenant, 1; its Account, 1). A reserved name is 422; a real agent's name, live or retired, 409 naming it; a placeholder there already 200. Then, at an organization, a name no team has (1), takeIdBlock (≤1), its POST / (1), and the directory's index and its retirement there (2): 201.",
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/agents/by-admin",
    accepts: [service(["api"], "admin")],
    subrequests: 8,
    summary:
      "{name, displayName, token}: at the owner, a person or an organization, an agent a site administrator makes for them (api asked auth first): no role, the owner its maker and its chain's root, and past the most agents the owner may have. Its first token when asked, shown once. The team names of an organization (1), an id block (≤1), its construction (1), the directory's index (1), its token (1). 422 for a name taken or invalid.",
    rows: { read: 20, written: 16 },
  },
  {
    aspect: "agents",
    method: "GET",
    path: "/agents",
    accepts: [principal, service(FRONTS, "agents")],
    subrequests: 2,
    summary:
      "A page of the owner's agents, by name or as a tree (?tree=1), to the owner and an organization's members (whichMembers, 1). Each one's run, spend, stop and readiness, and whether its chain starts from someone who left the org, are its home Tenant's listing row (GET /agents/listing/rows, 1 for the page). ?state=active or revoked has only those, with how many of each. ?creator= narrows it to one creator's, and a creator may read its own (an agent its children, a member what they made).",
    // Each agent on the page is its row, and for the tree, its maker's when that isn't on the page too.
    // The fixed part is who the caller is to the owner. Measured in the API suite: 93 rows read for a
    // page of 30. Of those that can work alone, the first page counts the revoked left out, 100 at most.
    rows: {
      read: 30 + 100,
      written: 0,
      each: { read: 2, written: 0, most: 100 },
    },
  },
  // Adding a computer with a code (src/join/; docs/contributing/runners.md#joining-a-computer).
  {
    aspect: "join",
    method: "POST",
    path: "/joins",
    accepts: [principal],
    // Whether they own the organization (1), and whose the code is, once more on a clash (D1, 2).
    subrequests: 3,
    rows: { read: 120, written: 12 },
    summary:
      "A code for adding one computer, {id, code, expiresAt}: shown this once and good for 15 minutes. Whoever may add a computer, signed in themselves or on their own full-access token or in an app they connected (403 for a fine-grained token, an agent's, or a browser a token opened). Only its hash is kept, and whose it is in signin D1. At most 5 wait at a time.",
  },
  {
    aspect: "join",
    method: "GET",
    path: "/joins/:id",
    accepts: [principal],
    subrequests: 1,
    rows: { read: 10, written: 0 },
    summary:
      "How a code stands, for whoever may say yes to it: its state, and the computer that answered, as it says it is, from where, with the three words it shows; to a token, never the words (null), which its yes must bring from the computer. 404 once it has run out.",
  },
  {
    aspect: "join",
    method: "POST",
    path: "/joins/:id/add",
    accepts: [principal],
    subrequests: 1,
    rows: { read: 120, written: 2 },
    summary:
      "{words, others, name?}: the page's yes, to the computer that showed those words and whose person has said yes there, and who else may start agents on it (at most 10 account ids; none: only whoever says yes). `name` is what to call it here, in place of what it calls itself: 422 for one another computer has. On a token, the yes records the token's id (`addedThrough`), and a wrong word ends the code. Again, it's as it was. 404 for anything else.",
  },
  {
    aspect: "join",
    method: "POST",
    path: "/joins/:id/refuse",
    accepts: [principal],
    subrequests: 2,
    rows: { read: 10, written: 2 },
    summary:
      "Not this computer: the code is done, and its row in signin D1 goes if no computer answered (1). 204.",
  },
  {
    aspect: "join",
    method: "POST",
    path: "/joins/answer",
    accepts: [service(["auth"], "join")],
    subrequests: 0,
    rows: { read: 10, written: 2 },
    summary:
      "A computer has the code (POST /service/join): the first to answer has it, in one write. Answers whose code it is and three words picked at random.",
  },
  {
    aspect: "join",
    method: "POST",
    path: "/joins/:id/said",
    accepts: [service(["api"], "join")],
    subrequests: 0,
    rows: { read: 10, written: 2 },
    summary:
      "{secret, yes}: what the person at the computer said. A no ends the code. 404 for another's secret. 204.",
  },
  {
    aspect: "join",
    method: "POST",
    path: "/joins/:id/collect",
    accepts: [service(["api"], "join")],
    // Whether whoever said yes still owns the organization (1) and is still somebody (1), the computer's queue (1),
    // and, for a yes said with a person's token on an organization's computer, whether it still stands (1).
    subrequests: 4,
    // With as many others named as a yes takes (MAX_OTHERS), each in the owner's audit log: 70 R, 115 W (join.test.ts).
    rows: { read: 120, written: 140 },
    summary:
      "{secret}: the computer's credential, made now and shown this once, when both sides have said yes; `waiting`, writing nothing, until then; `refused` once either said no. Collected again before it's used, another takes its place.",
  },
  {
    aspect: "join",
    method: "GET",
    path: "/stands",
    accepts: [service(["auth"], "join")],
    subrequests: 0,
    rows: { read: 5, written: 0 },
    summary:
      "Whether this person's account is in use, for an organization they added a computer to.",
  },
  {
    aspect: "runner",
    method: "GET",
    path: "/runners",
    // Its codespaces too, where a chat about to start a program could run it in one.
    accepts: [principal, service(["mcp"], "proposal")],
    subrequests: 1,
    summary:
      "The account's runners: the person itself, or an org member (whichMembers).",
    // The live computers by RunnerLive, a row each, and those removed within the month by RunnerRemoved,
    // 2 each, at most Runner.MAX_RUNNERS (the runners ceiling, 1,000) of each: 301 R beside 100 live
    // and 100 removed (runner-rows.test.ts), priced at the ceiling.
    rows: { read: 3760, written: 0 },
  },
  {
    aspect: "runner",
    method: "GET",
    path: "/runners/:id",
    accepts: [principal],
    subrequests: 1,
    summary: "One runner.",
    // One runner by its key: 2 R beside one or 100 (runner-rows.test.ts).
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "runner",
    method: "PATCH",
    path: "/runners/:id",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{name}: call a computer something else on githost (whoever may remove it; whichMembers, 1). What it calls itself is kept beside it (`callsItself`). In its owner's audit log; its RunnerQueue is told by the queued runner/renamed. The computer. 422 for a name another of the owner's computers has, one a start already means (githost, codespaces), or none.",
    rows: { read: 230, written: 25 },
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runners/:id/update",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Have a computer update its githost-runner: only the person who added it, never an agent or a fine-grained token (whichMembers, 1). Its RunnerQueue is asked (1), which tells the computer to and nothing more. In its owner's audit log. 409 as the queue answers it.",
    rows: { read: 230, written: 25 },
  },
  {
    aspect: "runner",
    method: "PUT",
    path: "/runners/:id/keep-updated",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{on}: whether a computer keeps its githost-runner up to date by itself. On: only the person who added it, as for POST /runners/:id/update. Off: them or an owner of the organization (whichMembers, 1). Never an agent or a fine-grained token. In its owner's audit log where it changes anything. 204.",
    rows: { read: 230, written: 25 },
  },
  {
    aspect: "runner",
    method: "DELETE",
    path: "/runners/:id",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Remove a runner; its credential stops working at once. Its RunnerQueue's revoke is queued with it (runner/removed), tried until the queue has it.",
    // The runner moved between its indexes and its queued revoke (runner/removed): 7 R, 4 W beside
    // one or 100 (runner-rows.test.ts).
    rows: { read: 20, written: 25 },
  },
  {
    aspect: "runner",
    method: "GET",
    path: "/runners/:id/allowed",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Who may start agents on a computer: whoever registered it (createdBy) and its list; and the agents with a live session on it, each with on whose right it's there (`on`). The runners' readers (whichMembers, 1).",
    // Its list by its key, about 2 R an account, at most MAX_ALLOWED (100), and those on it, 2 R each, at most
    // MAX_ON_IT (200).
    rows: { read: 700, written: 0 },
  },
  {
    aspect: "runner",
    method: "GET",
    path: "/runners/:id/takes/:accountId",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    summary:
      "At its owner: {takes, name}, whether they may start agents on this computer (whoever registered it, or on its list), asked for an agent of the owner's that they're taking over while it works there.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "runner",
    method: "PUT",
    path: "/runners/:id/allowed/:accountId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Let an account start agents on a computer: only whoever registered it, whatever their role (whichMembers, 1). In its owner's audit log, as taking one off is.",
    // The list is counted against MAX_ALLOWED (100), about 3 R an account, and the change goes in its owner's audit
    // log with the copy for its home: 316 R, 14 W adding the 100th (runner-rows.test.ts). The answer has those on it too.
    rows: { read: 830, written: 20 },
  },
  {
    aspect: "runner",
    method: "DELETE",
    path: "/runners/:id/allowed/:accountId",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Take an account off a computer's list: whoever registered it, or an org owner (whichMembers, 1, and again for an owner, 1). What it started there goes on.",
    // The list read for whom it takes off, about 2 R an account, at most MAX_ALLOWED (100), and its owner's audit
    // log as adding one: 214 R, 13 W beside 99 (runner-rows.test.ts). The answer has those on it too, read after.
    rows: { read: 700, written: 19 },
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runners/ended",
    accepts: [service(["auth"], "runners-end")],
    subrequests: 0,
    // The runner's row; revoked, its index entries and its queued close; or its join refused.
    rows: { read: 20, written: 19 },
    summary:
      "{runnerId, tokenId, endsAt}: from the person's object whose token added computer `runnerId` here (githost#549). The token ends at `endsAt`, now for a revoke: the computer keeps the earlier end, and one whose end has come is removed as DELETE /runners/:id removes it (`token`), its queue closing its socket; one not collected yet has its join refused. A computer another person, or another token, added is left. This reaches an organization's computer soon after the revoke, not at its next use, which only a person's own computer has (POST /runner/verify). 204.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runners/adder-gone",
    accepts: [service(["auth"], "runners-adder-gone")],
    subrequests: 0,
    summary:
      "At an organization: the person auth acts for may no longer add a computer here as of {at} (their account was revoked, from its runner/adder-gone), so those they added by then end on its queue (runner/added-by). 204.",
    rows: { read: 10, written: 2 },
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runner/verify",
    accepts: [raw],
    subrequests: 0,
    summary:
      "A runner credential (the bearer) to runner claims for its RunnerQueue.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runner/leave",
    accepts: [raw],
    subrequests: 0,
    summary:
      "A runner credential (the bearer) removes its own runner, found by the credential alone and checked as /runner/verify checks it, recorded as removed by itself. 204; the one 401 otherwise, and from then on.",
    // verify's reads; the runner's row with the two indexes its removal moves it between, and the
    // queued close of its RunnerQueue (runner/removed).
    rows: { read: 20, written: 19 },
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runner/next-version",
    accepts: [raw],
    subrequests: 1,
    summary:
      "{version, target} and nothing else (422): a computer, on its runner credential (the bearer) alone, asks which githost-runner it may update to by itself. {version, sum}, from the signed list (D1, 1), or 204 for none, and with nothing read where its page doesn't have it keep itself up to date. The first time each version is offered to it is in its owner's audit log. The one 401 as for /runner/verify.",
    rows: { read: 230, written: 25 },
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runner/container",
    accepts: [service(["engine"], "container")],
    subrequests: 0,
    summary:
      "The engine's claim for one agent's container, signed for this call, to runner claims for its RunnerQueue.",
    // Measured over auth's tests (rows-from-units).
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "codespaces",
    method: "POST",
    path: "/codespaces/claim",
    accepts: [principal],
    subrequests: 2,
    summary:
      "{write, name?}: may the caller read or change this account's Codespaces secrets, or an organization's Actions secrets or variables ({for}): the person itself or an org owner, on a full credential (whichMembers, 1); CLAUDE_CODE_OAUTH_TOKEN and REMOTE_CONTROL_CREDENTIALS_JSON only from a site administrator (their Account, 1), the second only at a person's account. {token, by}: auth's `codespaces` claim for this account, for its keys object.",
    // Rows: none of its own past the floor in auth's tests (codespaces.test.ts, claude.test.ts, claude-login.test.ts, GITHOST_ROW_METER); what it asks elsewhere is that route's. With room.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runner/start-secrets",
    accepts: [service(["engine"], "container")],
    subrequests: 1,
    summary:
      "What the container's start gets codespace secrets by, for api on the engine's claim for that container alone: the agent, its owner, and at the agent (GET /session/start-of, 1) the person it answers to, its goal's repository and Remote Control. 404 unless it's this account's own live agent with a container runner, live and not stopped.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "claude",
    method: "GET",
    path: "/claude",
    // A chat about to start a program says first where it could run.
    accepts: [principal, service(["mcp"], "proposal")],
    subrequests: 2,
    summary:
      "Whether this instance runs agents in its containers and, with ?agent=, whether that agent, or one made next (?agent=new), could run there now: the person itself, or an org member (whichMembers, 1), and the account's keys object (1), which says only whether a Claude credential is kept for it, and as which secret.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "claude",
    method: "POST",
    path: "/claude/spend",
    accepts: [service(["engine"], "container")],
    subrequests: 1,
    summary:
      "May the agent the engine's claim names call Claude now, or with ?start=1 may its container start: a revoked agent's only once it's retired too. Read at the agent (GET /session/ends, 1). With a message call in the body ({call, model, effort}), the agent asks the budget it spends from instead (POST /budget/ask, 1): `ended` once it was stopped or retired, `model` when what it names lies past its session's limit, `budget` when nothing is left, else `budgetId`, the budget that takes what the call costs (POST /usage/claude).",
    // Rows: none of its own past the floor in auth's tests (codespaces.test.ts, claude.test.ts, claude-login.test.ts, GITHOST_ROW_METER); what it asks elsewhere is that route's. With room.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "claude",
    method: "GET",
    path: "/claude-login",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Whether this person keeps a Remote Control login (their REMOTE_CONTROL_CREDENTIALS_JSON), and which agent holds its lease now, until when ({kept, holder: {agentId, until} | null}), as an agent's page shows it. Never anything of the login. The person themself, from their keys object (1); an organization keeps none, and its members hear that (whichMembers, 1); 403 for an agent.",
    // Rows: none of its own past the floor in auth's tests (codespaces.test.ts, claude.test.ts, claude-login.test.ts, GITHOST_ROW_METER); what it asks elsewhere is that route's. With room.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "claude",
    method: "POST",
    path: "/claude-login/standing",
    accepts: [service(["engine"], "container")],
    subrequests: 1,
    summary:
      "May the agent the engine's claim names hold its person's Remote Control login now (no body): its own account's, live, a container runner, not stopped or retired, and its Remote Control turned on by the person it answers to (GET /session/ends, 1). {may: true, agentId, personId} or {may: false, agent: {agentId, personId} | null}.",
    // Rows: none of its own past the floor in auth's tests (codespaces.test.ts, claude.test.ts, claude-login.test.ts, GITHOST_ROW_METER); what it asks elsewhere is that route's. With room.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runner/link",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 3,
    rows: { read: 12, written: 4 },
    summary:
      "A computer's socket to githost opened, or its last one closed (githost-session-moved's runner/link), at its owner: kept unless what's kept is newer, for the list of runners and the pick. One row. An organization's, gone with agents on it, or back after that, has whoever added it hear: their standing in its organization (1), the agents' logins (1) and one delivery (1). 204.",
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runner/said",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 0,
    rows: { read: 12, written: 4 },
    summary:
      "What a computer says of itself changed (githost-session-moved's runner/said), at its owner: whether Claude Code is signed in there, and what stands on it, kept unless what's kept is newer, for wherever a computer is picked. One row. 204.",
  },
  {
    aspect: "codespace",
    method: "GET",
    path: "/codespaces",
    accepts: [principal],
    subrequests: 0,
    // A page of at most 100 and one past it by an index, and three counts that stop at 101 each.
    rows: { read: 420, written: 0 },
    summary:
      "A page of this person's own codespaces, last used first (?repo=, ?waiting=1, ?after=, ?limit= to 100), each as GET /codespaces/:name, with how many there are, stand by with nobody signed in to Claude (`waiting`) and are up, counted to 100. 404 to anyone but the person.",
  },
  {
    aspect: "codespace",
    method: "GET",
    path: "/codespaces/use",
    accepts: [principal],
    subrequests: 2,
    summary:
      "?repo=: whether this person may make a codespace on a repository now, as POST /codespaces asks it: the repository as them (1), then its owner's GET /codespaces/use (1), whose no this is, or `no-access`; a yes adds `setupUnasked`, whether its setup runs without asking them: the repository is theirs or an organization's they're a member of, what it's a fork of too, and it isn't still an agent's own. 404 to anyone but the person.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "codespace",
    method: "GET",
    path: "/codespaces/:name",
    accepts: [principal],
    subrequests: 0,
    rows: { read: 50, written: 0 },
    summary:
      "One of this person's own codespaces: its settings, repository, state, sign-in and what git last said of its clone. ?internal=1 adds its tunnel tokens (tunnel-token.ts, signed, not stored), for gh's `connection`, while it's theirs to be in. 404 to anyone but the person, whatever their role elsewhere, as for one that doesn't exist.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/tunnel",
    accepts: [service(["api"], "tunnel")],
    subrequests: 1,
    rows: { read: 10, written: 0 },
    summary:
      "{name, token, ports?}: a Dev Tunnels management call on one of this person's own codespaces (api's /tunnels/{id}), the token its only credential: a `ports` tunnel token this Account minted for that codespace and this person (tunnel-token.ts, no calls), who may still be in it, on a token of theirs that still stands. {by, ports}, `ports` what listens in its machine where the call asks for it, read from its door through its queue (1), none while it isn't up; else null. 404 for anything wrong.",
  },
  {
    aspect: "codespace",
    method: "GET",
    path: "/codespaces/relay",
    accepts: [service(FRONTS, "tunnel")],
    subrequests: 1,
    // Measured, a WebSocket opened: 14 R, and 1 W for the queue's asking (relay/ask).
    rows: { read: 20, written: 1 },
    summary:
      "?name=: `gh codespace ssh` and `cp` into one of this person's own codespaces, the Dev Tunnels relay WebSocket gh dials, web's claim for no one, its only credential the `connect` tunnel token in `x-githost-tunnel` (tunnel-token.ts, no calls) minted for that codespace and this person, who may still be in it, on a token of theirs that still stands. Carried through its queue to its door's `tunnel` (1) and relayed here; it ends with that token, or once the codespace is deleted, its access ends or the account does. 404 for a token that isn't right.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces",
    accepts: [principal],
    subrequests: 5,
    // Twenty at once, each a runner, a record, its audit entry and its first start; the count reads as many
    // as the person may have (Caps' ceiling), twice.
    rows: { read: 2300, written: 900 },
    summary:
      "Make codespaces of this person's own: {displayName, count, repoId, ref, devcontainerPath, setup, size, idleMinutes, retentionMinutes, standingBy, key}, the ones made, in order. `setup` is true, false, or `if-yours`: only where GET /codespaces/use says `setupUnasked`. Asked first: whether a limit for the month refuses a start (the Tenant's GET /usage/machines, 1), the repository as them (1), whether they may use codespaces on it (its owner's GET /codespaces/use, 1), the branch (1), and the devcontainer.json at its commit, with the image it names (1). The same `key` again answers what it made. 404 to anyone but the person, and `no-repository` for one they can't read; 403 `over-limit`, `codespaces-off`, `codespaces-not-chosen`, `codespaces-original`; 422 `no-branch`, `too_many_codespaces`.",
  },
  {
    aspect: "codespace",
    method: "GET",
    path: "/codespaces/:name/machine/:op",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 1,
    // Measured, a WebSocket opened: 14 R, and 1 W for the queue's asking (relay/ask).
    rows: { read: 20, written: 1 },
    summary:
      "Its person in one of their own codespaces' machine, from its page: the door's op carried through its queue (1), which is told them by their own seal and name, and the answer returned as it is. A WebSocket (a shell, what follows or watches it) names what it's opened with, the browser's session in `x-githost-session` or the seal's own token, 403 `token-required` without one and `credential-ended` once it has ended; it's relayed here, and ends with that, or once the codespace is deleted, its access ends or their account does. `down` and `tunnel` aren't a page's. 404 to anyone but the person, whatever their role elsewhere, as for one that doesn't exist.",
  },
  {
    aspect: "codespace",
    method: "PUT",
    path: "/codespaces/:name/machine/:op",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 1,
    rows: { read: 10, written: 0 },
    summary:
      "What its person writes in one of their own codespaces (a file, a draft, a commit): as GET /codespaces/:name/machine/:op, its body passed through and the answer streamed back. 404 to anyone but the person.",
  },
  {
    aspect: "codespace",
    method: "PATCH",
    path: "/codespaces/:name",
    accepts: [principal],
    subrequests: 0,
    rows: { read: 25, written: 12 },
    summary:
      "Change one's display name, size, idle minutes or how long it's kept asleep, whichever are given; size and idle time from its next start. `crashesSeen`: put away the times it stopped by itself, up to that one's `at`. 409 `deletes-now` when it has been asleep longer than the new time, unless `evenIfDue`. 404 to anyone but the person.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/start",
    accepts: [principal],
    subrequests: 1,
    rows: { read: 200, written: 260 },
    summary:
      "{names, letGo?}, to 20, evenIfLocked and asBefore: start each, by its queue after (codespace/ask). Its agents' work that its person's Stop held stays held; `letGo`: it goes on too. A result each, in order: {name, done}, `not-found`, or `access-ended` for one whose person's access to its repository has ended, which doesn't come up, or `locked` for one stopped since the token that made it was revoked or its person signed out everywhere, unless `evenIfLocked`, with which its person starts it; `asBefore`: one that was locked is as it was until then, asleep if it was, with their agents let in if they were, and `asleep: true` for one that was up and that a limit for the month keeps from starting. 401 for a seal from before that sign-out, or of a token since ended. 403 `over-limit` for all of them once the account is past a limit for the month (the Tenant, 1), but not `asBefore`. 404 to anyone but the person.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/stop",
    accepts: [principal],
    subrequests: 0,
    rows: { read: 200, written: 260 },
    summary:
      "{names}, to 20: each that's up saves its disk and shuts, by its queue after. A result each, as for start. 404 to anyone but the person.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/standing",
    accepts: [principal],
    subrequests: 0,
    rows: { read: 200, written: 120 },
    summary:
      "{names, on, letGo?}, to 20: whether the person's agents may work in each, and with `letGo` that its agents' work that its person's Stop held goes on, by its queue after, which counts each press. A result each, as for start. 404 to anyone but the person.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/delete",
    accepts: [principal],
    subrequests: 0,
    rows: { read: 400, written: 700 },
    summary:
      "{names}, to 20: delete each with everything on its disk; its queue closes after (runner/removed). In the person's audit log. A result each, as for start. 404 to anyone but the person.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/told",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 1,
    rows: { read: 25, written: 16 },
    summary:
      "One of this person's codespaces changed (githost-session-moved's runner/codespace): its state, sign-in and whether it stands by, each kept unless what's kept is newer; or whether its disk can be saved, which tells its person once it's kept it up for an hour, and once it's over (1 delivery). 204, for one that's gone too.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/credential",
    accepts: [runner],
    subrequests: 2,
    rows: { read: 40, written: 14 },
    summary:
      "What `git` and `gh` use in a codespace's terminal, for that codespace's own runner alone: its person's, for every repository they can reach, an hour. Asked first, and kept, for one with a repository: that repository, as them (1), then its owner's rule (1). {token, expiresAt, login}, or {token: null, why}: `no-access`, or `not-allowed` with who decided. A failure when it can't be asked. 404 for any other runner.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/keep/:id",
    accepts: [runner],
    subrequests: 2,
    // Read from the code: the keep, its codespace, the person, and the notice; its expiry and savedAs.
    rows: { read: 220, written: 420 },
    summary:
      "A codespace's githostd's answer to its `keep` job, for that codespace's own runner alone (program#474, 1307): {clones: [{path, kept: {ref, sha}} | {path, nothing: true} | {path, failed}]}, each kept ref under `ended/`: this keep's, or an earlier save's for a clone unchanged since. Every clone kept or with nothing to keep: its credential is good no more, where it was kept is its `savedAs`, it may be deleted 7 days after its person's access ended, and they're told once. One failed: it's asked again later, its disk kept. Or, before it is deleted for its age (codespace-last-ops.ts), {downloads: [{name, bytes, files, commits, missing, path?, agent?, repository?}], failed?}, what was sent of what only it had: their repositories are found by name (1), and the owners of those that aren't (1), and its person is told once. 204; 404 for any other runner or keep; 422 for a body that isn't one.",
  },
  {
    aspect: "codespace",
    method: "GET",
    path: "/codespaces/downloads",
    accepts: [principal],
    subrequests: 0,
    rows: { read: 110, written: 0 },
    summary:
      "What this person's codespaces had that was never pushed, saved before each was deleted for its age (codespace-last-ops.ts), to 100, each for 30 days. 404 to anyone but the person, by a full credential.",
  },
  {
    aspect: "codespace",
    method: "GET",
    path: "/codespaces/downloads/:id",
    accepts: [principal],
    subrequests: 4,
    rows: { read: 10, written: 0 },
    summary:
      "One of them, a ZIP, as it comes (1). A repository's work takes that the person may read that repository now (1); where it's deleted (1), that it was theirs, or that they're still in its organization (1). 404 otherwise, and to anyone but the person, by a full credential.",
  },
  {
    aspect: "codespace",
    method: "DELETE",
    path: "/codespaces/downloads/:id",
    accepts: [principal],
    subrequests: 4,
    rows: { read: 10, written: 4 },
    summary:
      "One of them is deleted for good, by whoever may open it, asked the same way. 204.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/machine",
    accepts: [service(["engine"], "codespace-machine")],
    subrequests: 0,
    rows: { read: 10, written: 0 },
    summary:
      "{codespace}: the engine's claim for one of this person's own codespaces, signed for this call, to runner claims for its RunnerQueue. The one 401 unless it's theirs and they're live.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/start-secrets",
    accepts: [service(["engine"], "codespace-machine")],
    subrequests: 2,
    rows: { read: 40, written: 14 },
    summary:
      "{codespace}: whose Codespaces secrets the start of one of this person's own codespaces gets, and for which repository: {personId, repoId: number | null}. Whether they may still use codespaces there is asked first, and kept: the repository, as them (1), then its owner's rule (1). null once they may not. The one 401 unless it's theirs and they're live.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/agent-secrets",
    accepts: [service(["engine"], "codespace-machine")],
    subrequests: 3,
    rows: { read: 50, written: 14 },
    summary:
      "{codespace, agentId, session}: what the Codespaces secrets of one agent's session in one of this person's own codespaces are chosen by, as /runner/start-secrets answers for its own container, with who owns the codespace's repository. The person's access is asked first, as /codespaces/start-secrets does (2), then the agent whether that's its live session there (GET /session/start-of, 1). null once they may not be in it, or for any other agent or session. The one 401 unless it's theirs and they're live.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/org-secrets",
    accepts: [service(["engine"], "codespace-machine")],
    subrequests: 0,
    rows: { read: 12, written: 4 },
    summary:
      "{codespace, names}: the organization's Codespaces secrets this start gives one of this person's own codespaces, kept before they're given, for the organization's owners to see: {given}, false once the person's access to its repository has ended. The one 401 unless it's theirs and they're live.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/save",
    accepts: [service(["auth"], "retired-work")],
    subrequests: 0,
    // Read from the code: the person and the codespace; the agent's row, replaced, with its index.
    rows: { read: 10, written: 6 },
    summary:
      "{codespace, agent}: what saves a retired agent's work from one of this person's own codespaces, as it next starts (program#474): {token, expiresAt, ref}, half an hour, which creates that ref, or one beginning with it and `-`, where the person may push, and does nothing else. Asked only by the agent's own object, for its own session's runner. 404 for one that isn't theirs, or is locked, or whose repository they lost.",
  },
  {
    aspect: "codespace",
    method: "GET",
    path: "/codespaces/held/:id",
    accepts: [service(["auth"], "codespace-held")],
    subrequests: 0,
    rows: { read: 10, written: 0 },
    summary:
      "{name, displayName, held, why}: which of this person's codespaces an agent's start waits in, and why (sandbox, sign-in, not-standing-by, or null when nothing holds it), for that agent's page. Asked only by the agent's own object, for its own live session's runner (carryMachine). 404 for any id that isn't one of theirs.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/opened",
    accepts: [runner],
    subrequests: 3,
    rows: { read: 12, written: 4 },
    summary:
      "What the codespace whose runner asks was opened on: {name, git: {name, email}, on: {repoId, ref}, refused, devcontainer}. Whether its person may still use codespaces there (the repository as them, 1; its owner's GET /codespaces/use, 1), then the setup they said to run, at the commit they saw (the Repo's GET /starts/setup as them, 1). 404 for a runner that's no codespace of theirs.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/:id/look",
    accepts: [service(["auth"], "codespace-look")],
    subrequests: 2,
    rows: { read: 12, written: 4 },
    summary:
      "Whether this person may still use codespaces on one's repository, asked again and kept (`accessEndedAt`), since something it rests on changed (the githost-member-left consumer): the repository, as them (1), then its owner's rule, GET /codespaces/use (1). 204; 404 for one that's gone; a failure when it can't be asked, and nothing kept changes.",
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/codespaces/owner-stop",
    accepts: [service(["repo"], CODESPACE_STOP)],
    subrequests: 0,
    rows: { read: 40, written: 25 },
    summary:
      "An organization's owner stops the one codespace the claim names (its Tenant's POST /codespaces/list/:id/stop): it saves its disk and shuts, by its queue after, and is in the person's audit log. {state, stateAt}, as it then is. 404 unless it's this person's and on a repository of that organization.",
  },
  {
    aspect: "left",
    method: "GET",
    path: "/left",
    accepts: [principal],
    subrequests: 3,
    rows: { read: 130, written: 0 },
    summary:
      "What a retired agent's own machine at githost couldn't save (githost#780): {left, more}, at most 8, each with why, its size, when it goes, and whether the caller may have it; nothing to anyone but the agent's people and its owner. A repository they can't read is `hidden`, unnamed. The directory's account of its owner (1), whether its people are still in the organization (1), and which repositories the caller may read, asked of their own object (1).",
  },
  {
    aspect: "left",
    method: "GET",
    path: "/left/:id",
    accepts: [principal],
    subrequests: 4,
    rows: { read: 40, written: 0 },
    summary:
      "One of those as a ZIP, its bytes passed through: a repository's for who retired the agent or the person it answers to while they may read it, and where neither could, for its owner if the agent is that account's own; anything else for the person it answers to, or its organization's owners once they've left. 404 for anyone else; an agent and a fine-grained token, 403. Who may, as GET /left (3), and the agent's RunnerQueue (1).",
  },
  {
    aspect: "left",
    method: "DELETE",
    path: "/left/:id",
    accepts: [principal],
    subrequests: 5,
    rows: { read: 170, written: 5 },
    summary:
      "Delete one for good: whoever may download it, and nobody else. As GET /left/:id, then its RunnerQueue (2: the download, and the agent's saved folder once it was the last).",
  },
  {
    aspect: "left",
    method: "POST",
    path: "/left/reads",
    accepts: [service(["auth"], "left")],
    subrequests: 16,
    rows: { read: 10, written: 0 },
    summary:
      "At a person's object: what they have of each of {repositories} (names, at most 8), `reads`, `none` or `gone`: the directory (1) and the repository, asked as them (1), for each.",
  },
  {
    aspect: "left",
    method: "POST",
    path: "/left/notices",
    accepts: [service(["auth"], "left")],
    subrequests: 0,
    rows: { read: 20, written: 9 },
    summary:
      "At a retired agent's organization: work of its couldn't be saved, and only the organization's owners can open it. {agent, repository, at}. A notice, delivered to the account's people by its queue.",
  },
  {
    aspect: "place",
    method: "GET",
    path: "/places/:agentId",
    accepts: [principal],
    subrequests: 2,
    rows: { read: 60, written: 0 },
    summary:
      "Where an owned agent runs: {chosen, holds, next, codespaces}, the first three each {place, runner}, and `chosen` and `holds` null while nobody chose. `chosen` is its own; `holds` is its own within what the agents above it have; `next` is where its next start goes, or `no-computer` where it runs on a computer and its owner has none now. `codespaces` is how a start in its person's codespaces stands, to that person alone. The runners' readers (whichMembers, 1); where it last ran is its own record's (GET /session/ran, 1).",
  },
  {
    aspect: "place",
    method: "PUT",
    path: "/places/:agentId",
    accepts: [principal],
    subrequests: 2,
    rows: { read: 70, written: 1 },
    summary:
      "Choose where an owned agent runs: {place: computer | codespaces | githost | computer-or-githost, runner: a computer of the owner's, or null for any}, or null to take the choice back. Who may change a runner (whichMembers, 1). One row, read at each start. Answers as GET (1).",
  },
  {
    aspect: "waiting-start",
    method: "GET",
    path: "/waiting-starts",
    accepts: [principal],
    subrequests: 1,
    // Read whole to put the longest waiting first: two rows an agent at most, and only those that wait.
    rows: { read: 400, written: 0 },
    summary:
      "The owner's agents that somebody wrote to or assigned an issue while they had nowhere to run, and that start by themselves once there's a key, a computer or a codespace (githost#870): {total, starts: [{agentId, login, by, at, on}]}, at most 20, the longest waiting first; `on` is the issue, null for a message. To whoever may add a computer here (whichMembers, 1).",
  },
  {
    aspect: "waiting-start",
    method: "GET",
    path: "/waiting-starts/told",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    rows: { read: 4, written: 0 },
    summary:
      "Whether the owners of the organization have heard that agents of its wait for a way to use Claude: {told}, false for a person's, and for an agent the claim acts for that waits for nothing here.",
  },
  {
    aspect: "waiting-start",
    method: "DELETE",
    path: "/waiting-starts/:agentId",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    rows: { read: 8, written: 8 },
    summary:
      "The agent the claim acts for says what waited for somewhere to run is over without a start: `?key` alone, or all of it (it was stopped), as far as it was asked for by `?until`. An assignment that's over leaves its message to be tried. 204.",
  },
  {
    aspect: "session-apps",
    method: "GET",
    path: "/session/apps",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 1,
    // Read from the code: GET /codespace's rule, and one row.
    rows: { read: 14, written: 0 },
    summary:
      "What the agent's open session has listening on its machine, as its runner last said (program#474): {session, running, apps: [{port, program}], at}, or null where nothing was said. By GET /codespace's rule (chain membership 1): 404 or 403 to anyone else. Its machine isn't asked.",
  },
  {
    aspect: "session-apps",
    method: "PUT",
    path: "/session/:id/apps",
    accepts: [runner],
    subrequests: 0,
    // Read from the code: the open session, and one row, written only where the list differs.
    rows: { read: 8, written: 1 },
    summary:
      "{apps: [{port, program}]}, at most MAX_APPS, in place of what was there: from the open session's own runner alone, {refused: no-session} to any other. 422 for a program that's a path or a command line.",
  },
  {
    aspect: "port",
    method: "POST",
    path: "/ports/code",
    accepts: [principal],
    subrequests: 0,
    rows: { read: 120, written: 10 },
    summary:
      "{session, agentId, port, state, path}: a one-use code, for a minute, that lets the browser the person signed in with into one port of an agent's machine, at that port's own address (program#474, src/port/port.ts). `session` is that browser's session token, which the pass it becomes ends with; `state` the SHA-256 of what its cookie there holds. A person's own signed-in session only: never a token, a session a token opened, an agent or a connector.",
  },
  {
    aspect: "port",
    method: "POST",
    path: "/ports/pass",
    accepts: [service(["ports"], "port")],
    subrequests: 0,
    rows: { read: 230, written: 10 },
    summary:
      "{code, state, agentId, port}: the code used up, whether or not it's right, for {pass, path, expiresAt}: a pass to that port, for 12 hours at most and no longer than the session behind it. The one 404 for a code that's used, late, for another port, from another browser, or whose session ended.",
  },
  {
    aspect: "port",
    method: "POST",
    path: "/ports/check",
    accepts: [service(["auth"], "port")],
    subrequests: 0,
    rows: { read: 10, written: 0 },
    summary:
      "{pass, agentId, port}: 204 while the pass, and the session it came from, still stand; else 404.",
  },
  {
    aspect: "port",
    method: "POST",
    path: "/ports/grant",
    accepts: [service(["ports"], "port")],
    subrequests: 4,
    rows: { read: 20, written: 0 },
    summary:
      "{pass, port, codespace?}, at the machine's Account: {grant, runnerId, exp}, a minute's signed word that the pass's person may see that port (lib's port-grant.ts). At an agent's: the pass checked at their Account (1), then the machine rule asked now for them (their organization standing 1; whose login, only on a refusal, 1). At a person's own, for a codespace of theirs: the pass and the codespace read here, no call out. 404 for a pass that doesn't stand or a person who may not open it; 409 `not-running` while the machine isn't up.",
  },
  {
    aspect: "proposal",
    method: "GET",
    path: "/proposals",
    accepts: [principal, service(["mcp"], "proposal")],
    subrequests: 0,
    rows: { read: 60, written: 0 },
    summary:
      "The person's starts that were pressed and never finished, newest first, at most 5. The person themselves, or a chat they connected.",
  },
  {
    aspect: "proposal",
    method: "POST",
    path: "/proposals",
    accepts: [principal, service(["mcp"], "proposal")],
    subrequests: 0,
    rows: { read: 70, written: 8 },
    summary:
      "A program to start, for its person to look at and press: {words, understood, repository, lead, budget}, all but the words null or left out for the page to fill in. The person themselves, or a chat they connected, whose app is read from its seal. Kept 7 days; a chat is refused past 20 waiting (409 `too-many-proposals`).",
  },
  {
    aspect: "proposal",
    method: "GET",
    path: "/proposals/:id",
    accepts: [principal, service(["mcp"], "proposal")],
    subrequests: 0,
    rows: { read: 10, written: 0 },
    summary:
      "One, with its `state` (open, starting, started, expired) and what its start has made.",
  },
  {
    aspect: "proposal",
    method: "PUT",
    path: "/proposals/:id",
    accepts: [principal, service(["mcp"], "proposal")],
    subrequests: 0,
    rows: { read: 10, written: 4 },
    summary:
      "{ask, version}: change what's asked. 409 `proposal-changed` when it isn't at that version, 409 `proposal-pressed` once started.",
  },
  {
    aspect: "proposal",
    method: "DELETE",
    path: "/proposals/:id",
    accepts: [principal],
    subrequests: 0,
    rows: { read: 10, written: 4 },
    summary:
      "Given up: whoever may press it, themselves. What its start made stays theirs. 409 `proposal-pressed` while its steps are going, unless it waits for its pull request, and once it's started.",
  },
  {
    aspect: "proposal",
    method: "PUT",
    path: "/proposals/:id/plan",
    accepts: [principal, service(["mcp"], "proposal")],
    subrequests: 0,
    rows: { read: 80, written: 12 },
    summary:
      "{plan, version}: the press, and pressing again. The person themselves (signed in, their full-access token, a browser it opened, or an app they connected), never a fine-grained token or an agent. The first freezes the plan; a later one, once it `stopped`, changes only what isn't made yet. The proposal, `starting`: its steps go on from the person's own queue (proposal/step), whoever is still looking, until it's `started`, or `stopped` with why.",
  },
  {
    aspect: "proposal",
    method: "POST",
    path: "/proposals/lead",
    accepts: [service(["auth"], "program")],
    // Whether they own the organization (1), its team names (1), a block of ids (1), the agent (1), the
    // directory's index (1) and its maker's record of it (1).
    subrequests: 8,
    summary:
      "A program's start, for the person who pressed it, at its repository's owner: the lead {name, budget, repoId, place, since, cause}, made as they would by hand (themselves, or an owner of the organization), to write in that one repository, and where it runs chosen. One made `since` by the same person, asked for with the same role and budget, is answered again. {agentId}; its entries join `cause`, the press.",
    rows: { read: 45, written: 25 },
  },
  {
    aspect: "runner",
    method: "POST",
    path: "/runners/pick",
    accepts: [service(["auth"], "session")],
    subrequests: 12,
    summary:
      "Choose a runner for an owned agent's session, at the owner: the one named, resumed or renewed, else where the agent's next start goes (GET /places/:agentId `next`): its container, when the owner's keys object, 1, keeps a Claude credential for it (an organization's that's for some of its repositories only takes where the agent works, at most 10, and that object again, 1), or a computer, only for whoever registered it or its list (`not-allowed` with whose it is). What a person chose binds an agent that names a runner, and where nobody chose an agent can't name githost for one that goes to a computer (`not-there`). With `start`, the message or assignment that asked, a refusal for want of anywhere to run keeps it here (`startWaits`) until there is, and it's tried again (waiting-start).",
    // The agent's makers are walked up to its owner, a few rows each. A person naming their own codespace
    // asks it to come up and stand by: its state, its ask and the queue's message.
    rows: { read: 42, written: 8 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 16,
    summary:
      "Start the agent's session (its person owner, its chain, an owner of its organization, or an administrator: its organization's Tenant 1, their own Account 1; an agent must be one that may start agents, read at its own Account, 1, where a person's checks don't run; what the session is chosen to run on lies within that agent's `models` and `effort`, else 403 naming what's allowed, and what its start fills in from its role's file or its maker is held to them too, so a start that would run past them ends failed saying so). A suspended agent isn't started (409 suspended): its suspension is lifted first (DELETE /stop). The owner's /runners/pick (1), which keeps a computer to whoever registered it and its list; for an agent that runs on a computer or else on githost, whether the computer has room is asked of its queue (GET /placement, 1), and githost's container of the owner (1). A goal's repository says whether the agent can read it (422 goal-unread, and nothing is started) and how its transcript is kept (the directory 1, the Repo's GET /starts/transcripts 1; 503 when it doesn't answer), and whether the starter may have a role's guide is asked on their seal (the directory 1, the Repo's GET /starts/guide/check 1, which reads no role's file; 422 no-role). A person's start of an agent with no live session and nowhere to run waits at its owner instead, and is answered 202 with `id` null, since when and why (githost#870). Recorded as starting and answered 202, `pending` the guide and the runner: the agent's own queue reads the guide and queues RunnerQueue's job (session/prepare), and a start it can't finish within ten minutes, or that's refused for good, ends `failed: …`. The same start asked again by the same caller while its session is live answers it, 200; another is 409 busy. An agent with no budget of its own isn't started while the one it spends from is spent (POST /budget/below/ask there, 1, and 1 for each it's passed on to).",
    // An agent that starts it is kept as one that wrote to it: at most 21 read and 4 written of these (asker.test.ts).
    rows: { read: 52, written: 19 },
  },
  {
    aspect: "session",
    method: "DELETE",
    path: "/session",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 4,
    summary:
      "End the agent's session, and only that (404 no-session without one): whoever may suspend it. Its runner's stop job (1) pushes its work and ends it; its owner's list hears (1). The agent isn't suspended: its other tokens go on, and the agents it made stay its own. With ?remoteControl=off, by a person, its Remote Control goes off with it, session or none, so its next start isn't given the person's Claude login. With ?unbegun=1, only a start that nothing has taken yet: 409 begun otherwise.",
    rows: { read: 13, written: 10 },
  },
  {
    aspect: "stop",
    method: "PUT",
    path: "/stop",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 4,
    // Measured in auth's own tests (rows-from-units.ts): at most 71 read and 30 written past the floor.
    rows: { read: 100, written: 40 },
    summary:
      "Suspend the agent, with a session or without one, saying who, when and why (its person owner, its chain, an owner of its organization, or an administrator: its organization's Tenant 1, their own Account 1). Until it's lifted (DELETE /stop) every token of its own may save its work, and nothing else, and it isn't started. Its version and the suspension reach its home Tenant (1) first, so it bites on the agent's next request; then RunnerQueue's stop job (1) for a session it has. The agents it made stay its own.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/remove",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 3,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "Remove a folder from the agent's home, {path} relative to its folder: whoever may stop it (StopOps.standingOf, its organization's Tenant 1), never the agent itself. A job on its newest session's runner (1), its container booted for it if none is up; answered 202 {job}, and how it went is delivered later to whoever asked and to the agent (POST /session/removed).",
  },
  {
    aspect: "stop",
    method: "DELETE",
    path: "/stop",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 3,
    // Measured in auth's own tests (rows-from-units.ts): at most 34 read and 18 written past the floor.
    rows: { read: 60, written: 25 },
    summary:
      "Lift the agent's suspension, starting no session: whoever suspended it, or someone level with them or above (403 stopped), as StopOps.requireMayLift judges it (2). It reaches its home Tenant (1) before this answers.",
  },
  {
    aspect: "stop",
    method: "PUT",
    path: "/stop/tree",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 4,
    // One read for each agent it made itself, and for each it knew of from the last such stop.
    rows: {
      read: 120,
      written: 60,
      each: { read: 12, written: 5, most: 1000 },
    },
    summary:
      "Stop this agent and everyone under it (githost#428), {why}: whoever may suspend it alone (2). At a person's account, all of theirs, by that person. The agent itself is stopped and its home hears (1) before this answers 202 with how far it has got (GET); the rest are asked from its queue, eight a step (stop/step). Each is put under this stop beside any of its own. Pressed again, everyone is asked again; one by someone who outranks the caller stands as it is.",
  },
  {
    aspect: "stop",
    method: "DELETE",
    path: "/stop/tree",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 4,
    rows: { read: 120, written: 60, each: { read: 6, written: 3, most: 1000 } },
    summary:
      "Start again exactly those PUT stopped: whoever made it, or someone level with them or above (403 stopped, StopOps.requireMayLift, 2). 404 not-stopped when there's no such stop. Each one's own stop, or another above it, stays; those that were working carry on (stop/resume). The agent itself first, and its home hears (1); the rest from its queue. 202, as PUT.",
  },
  {
    aspect: "stop",
    method: "GET",
    path: "/stop/tree",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    rows: { read: 120, written: 0, each: { read: 2, written: 0, most: 1000 } },
    summary:
      "How far that stop, or starting them again, has got, from this object's own rows: counts, and a page of its agents (?which=open: those not reached, still stopping, working outside githost, with a stop of their own, spared, or that couldn't carry on; all: everyone), past ?after. To whoever may make one (2). 404 when there's none.",
  },
  {
    aspect: "stop",
    method: "POST",
    path: "/stop/tree",
    accepts: [service(["auth"], "stop-tree")],
    subrequests: 2,
    rows: { read: 160, written: 40 },
    summary:
      "At an agent, auth acting for the one above it that's stopped with everyone under it: it's stopped too, and names a page of the agents it made (Walk.ReachBody). 404 unless that one is above it still or has stopped it already. With another owner than the top's, it judges whoever asked itself (its organization's Tenant, 1), and is spared if they may not stop it. Its home hears before this answers (1); its session's runner from its queue (session/stop).",
  },
  {
    aspect: "stop",
    method: "POST",
    path: "/stop/tree/lift",
    accepts: [service(["auth"], "stop-tree")],
    subrequests: 2,
    rows: { read: 100, written: 30 },
    summary:
      "At an agent, the same being started again: that stop is taken off, wherever the agent has moved since, and its home hears (1). A stop of its own stays. With another owner than the top's, it judges whoever asked itself (1).",
  },
  {
    aspect: "stop",
    method: "POST",
    path: "/stop/told",
    accepts: [service(["auth"], "stop-tree")],
    subrequests: 0,
    rows: { read: 30, written: 6, each: { read: 2, written: 0, most: 1000 } },
    summary:
      "At the top, from an agent under it: how it stands now, kept for GET /stop/tree, or an agent it made since, which is asked too while the stop is going through. 204.",
  },
  {
    aspect: "stop",
    method: "GET",
    path: "/stop/standing",
    accepts: [service(["engine"], "key")],
    subrequests: 0,
    summary:
      "Whether this agent may use its saved keys now, as its own account has it: not revoked, retired or stopped (Stop.KeyStanding). Asked by api before every batch of keyed requests its container makes (POST /api/runner/keys/use), on the engine's claim for this agent alone, so a stop holds from its next request whatever its home has heard.",
    rows: { read: 3, written: 0 },
  },
  {
    aspect: "question",
    method: "GET",
    path: "/questions",
    accepts: [principal, service(FRONTS, "questions")],
    // Its chain's organization, whose computer it's on, whose the late ones were asked on, and the Inbox, whether the
    // plugin that asked is there.
    subrequests: 4,
    // The most open, late and ended of both kinds, and for each open one that nothing holds, whether somebody said no
    // before.
    rows: { read: 200, written: 0 },
    summary:
      "What the agent's Claude Code asks a person and nobody has answered (githost#841), whole, with the newest that ended, who answered each and how, and whether the plugin that asked is there to take an answer: for a person who may type where the agent runs, in full, and nobody else. A question of its own whose session fell asleep on it (`late`, githost#1004) stays, for whose computer it was asked on. Anyone else in its chain is 403, and the rest 404.",
  },
  {
    aspect: "question",
    method: "POST",
    path: "/questions",
    accepts: [principal, service(FRONTS, "questions")],
    // In a window, whether its person still shares what's said there: their membership, and their own object.
    subrequests: 2,
    // The question written, its session's mark, and its home told once. The open ones are read again for whether the
    // same command is allowed in another folder.
    rows: { read: 115, written: 40 },
    summary:
      "{live?, step, tool, input, digest, hidden?, reason?, folder?, helper?, noRule?, held?, rule?, uses?, points?}: the agent itself, from the session it's live in, as Claude Code asks whether it may go on. {moved: true} from anywhere else. The same step again is the same question, unless githost ended it (its session looked gone, or nobody answered): then it's asked anew, or a question of its own stands again under its id, with the answer it was given meanwhile. 409 with another digest. 422 where the digest isn't input's SHA-256. 409 where the conversation may not leave its computer, or with too many open. With `held` false Claude Code doesn't wait (githost#918): only on githost's own machine, for a step that can be allowed here whole; it stands until somebody answers, the same step in the same folder is the same question while it's open, and `allowed` says its yes waits already. With `points`, the same command allowed in another folder and not run yet is answered with `run`, the line that runs it there, and nobody is asked (githost#1004).",
  },
  {
    aspect: "question",
    method: "GET",
    path: "/questions/allowed",
    accepts: [principal, service(FRONTS, "questions")],
    subrequests: 0,
    rows: { read: 110, written: 0 },
    summary:
      "The yeses that wait for this agent, for its own live session on githost's own machine: {allowed: [{id, tool, input, folder}]}, each step whole. Empty for any other session, and while it's suspended. The message that says a yes holds only how the step begins, since more people read an agent's messages than could read its question (githost#1004).",
  },
  {
    aspect: "question",
    method: "POST",
    path: "/questions/use",
    accepts: [principal, service(FRONTS, "questions")],
    // Whether whoever gave the yes is still in its organization, and whether what they gave it on still stands.
    subrequests: 2,
    rows: { read: 110, written: 40 },
    summary:
      "{step, tool, input, folder?}: the agent itself, at work on githost's own machine, as Claude Code would ask about this step. {yes: {id}} where a person's yes to the very same step in the same folder waits, given in the last day by somebody who could still give it, on a sign-in or token that still stands: that step has it, once, and gets the same again. {yes: null} otherwise. How it went goes to POST /questions/:id/over (`allowed` or `not_run`).",
  },
  {
    aspect: "question",
    method: "POST",
    path: "/questions/:id/answer",
    accepts: [principal, service(FRONTS, "questions")],
    subrequests: 3,
    rows: { read: 130, written: 60 },
    summary:
      "{digest, answer: yes|no|reply, words?, replies?}: who may: as GET /questions. `words` go with a no; `replies` with a reply to a question of the agent's own, one for each question it asks: `{picked, words}`, the choices by place, the person's own words, or both. To one nothing holds, yes or no, and `back` to take back a yes nobody has used; the agent hears each as a message from whoever pressed it (question/said). 409 once it's over or answered, where the digest isn't the one asked, and for an answer it doesn't take (`can`), as a yes to one that holds a part back. 422 for a reply that doesn't fit what's asked. To a question whose session fell asleep on it (githost#1004), the reply, or a no with words, goes to the agent as a message, in place of what follows. The plugin that asked is told, and where it has gone the answer is withdrawn at once (`there` false). Otherwise it's withdrawn if it isn't taken in 30 seconds.",
  },
  {
    aspect: "question",
    method: "POST",
    path: "/questions/:id/take",
    accepts: [principal, service(FRONTS, "questions")],
    subrequests: 0,
    rows: { read: 90, written: 40 },
    summary:
      "{live?}: the session that asked takes the answer, with the digest it was given to; null when there's none, or it's older than 30 seconds. Taken again, it's the same. 404 for any other session.",
  },
  {
    aspect: "question",
    method: "POST",
    path: "/questions/:id/over",
    accepts: [principal, service(FRONTS, "questions")],
    subrequests: 0,
    rows: { read: 90, written: 40 },
    summary:
      "{live?, how: allowed|refused|allowed_there|refused_there|not_run|only_there}: the session that asked says how it ended. What was asked and said goes; who answered stays. A reply that was taken, and that Claude Code went on with (`allowed`), is kept at the agent's home as a message from whoever gave it (question/keep). 204.",
  },
  {
    aspect: "timer",
    method: "PUT",
    path: "/timers",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    // Every timer it has (50 at most) read, and each said or written; an ordinary turn's end writes none.
    rows: { read: 120, written: 210 },
    summary:
      "{process, live?, noRule?, timers: [{id, words?, was?, cron, every, repeats, dueAt}], gone?}: the agent itself, with the timers its Claude Code holds now, by its token's session or its window's generation: from anywhere but its live session, `moved` is true and nothing is kept. On a person's computer or in their codespace they're kept only with `noRule`, that no data rule covers the conversation (409 without). githost keeps them, and says one due while no Claude Code holds it as a message from the agent to itself (timer/look, goal/message). {moved, restore, refused, wakes}: what its Claude Code has lost and should be set again, the ids githost didn't keep, and whether githost can wake it.",
  },
  {
    aspect: "goal",
    method: "GET",
    path: "/goal",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    // Goal.ASKED_AMONG of its acts at most.
    rows: { read: 60, written: 0 },
    summary:
      "Its goal, the last call on one, and whether the caller may call it now, and why its live session rests (whoever may read its sessions, 2; a colleague gets the sentence alone, 1 more). `goal` is null when it has none: never set, cleared or called done. `asked`, to whoever may read its sessions, is what they last asked of it themselves, where that isn't its goal now, and how it ended, and `askedBefore` the few they asked before it.",
  },
  {
    aspect: "goal",
    method: "GET",
    path: "/goal/opens",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 4,
    rows: { read: 10, written: 0 },
    summary:
      "?repo=owner/name: whether the agent could be given an issue there, as {opens} (whoever may give it a goal, 2; the directory 1, the Repo's GET /starts/transcripts 1). False alike for one it can't read and one that isn't there. Goal.Opens.",
  },
  {
    aspect: "goal",
    method: "PUT",
    path: "/goal",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 5,
    // Measured in auth's own tests (rows-from-units.ts): at most 49 read and 26 written past the floor.
    rows: { read: 80, written: 35 },
    summary:
      "{goal: {sentence, body?, issue?} | null}: set its goal anew or clear it, with a session or without one (mayRun, 2). One on an issue in a repository the agent can't read is refused, 422 goal-unread (the directory 1, the Repo's GET /starts/transcripts 1; one that doesn't answer refuses nothing). Without an issue, one its sentence begins with is its issue, where the agent can read it (the same 2). A live session's goal follows: the agent hears it from its queue (session/line), and an asleep session gets RunnerQueue's wake (1).",
  },
  {
    aspect: "goal",
    method: "GET",
    path: "/goal/history",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    // At a goal by when it was set, its acts are read from the first to that one: a few for each goal it has had, and a thousand goals are rare.
    rows: { read: 5000, written: 0 },
    summary:
      "Who set, claimed and called its goals, newest first, ?before=&limit=, or ?set_at=&limit= for the page that has the goal set then first (whoever may read its sessions, 2).",
  },
  {
    aspect: "goal",
    method: "GET",
    path: "/goal/told",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    rows: { read: 10, written: 0 },
    summary:
      "Whether its home is still being told every goal it was given: {telling}. 422 for an account that isn't an agent.",
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/told",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    rows: { read: 10, written: 5 },
    summary:
      "Its home told every goal it was given again, from its queue (goal/tell-again, githost#1127): how an operator fills the copy that search looks through. 202 {telling: true}; 422 for an account that isn't an agent.",
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/claim",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    // Measured in auth's own tests (rows-from-units.ts): at most 11 read and 9 written past the floor.
    rows: { read: 30, written: 14 },
    summary:
      "{evidence?, version?}: the agent itself says its goal is done. Whoever set it hears so from the agent's queue (goal/message). 409 with no goal, or when it has changed since `version`.",
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/turn",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    summary:
      "{nudged?: {usedTool}, live?}: the agent itself, as a turn of its ended: its goal as it stands, or null with none. With `live`, the generation of the window that asks, `moved` is true when the agent's live session isn't that window's, and no goal is said. A nudge is counted on its live session. A goal it's idle on stays so, unless this turn, ten minutes long or more, took it up again.",
    // Written past 2 (a nudge, and once that it read its goal) only where an idle goal is taken up again: its state, and
    // its home told, or as it first reads a Not yet or a goal given to a session under way, which its home hears
    // (githost#1142, githost#1130). Read past 20 only where
    // steps it was allowed and hasn't run stand before one nobody has answered: an index entry and a row each, at
    // most Permission.MAX_OPEN of them.
    rows: { read: 20 + 2 * 20, written: 6 },
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/rest",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    summary:
      "{version, as: waiting | idle | stalled, on?, what?, personOnly?, wakeAt?, lookAt?, said?: {text, at}}: the agent itself, resting with its goal unmet, or waiting with no goal (`version` null), of which only what it waits on is kept. Kept on its live session; wakeAt is when a timer of its own is next due, for whoever reads it (PUT /timers wakes it); at lookAt it's asked to look at its goal again, if it still rests on that (goal/look). Idle or stalled, whoever set the goal hears so once (goal/message), with its last status (`said`) where that was said since the goal was set. Waiting on work of its own (a review, a check, the merge queue, a watch, an agent on a goal it set), an idle goal is worked on again. 204, also for a goal changed since.",
    rows: { read: 30, written: 12 },
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/asked",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    summary:
      "{what: [{on, account, repoId, thing}], asks, at}: the agent itself, as it asks somebody with its turn going on, or (`asks` false) takes that back: kept from `at` beside what it last said it waits on (GET /goal's rest), and its home told (account/run). 204, also with no session.",
    rows: { read: 30, written: 12 },
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/answered",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    summary:
      "{wrote: [{by, at, on: {repoId, number} | null}], asked: [{by, at, waits?}], goalAt?}: the agent itself, as a delivery hands it what others wrote, at most 20: whom it had asked and who wrote since, it waits for no more, and its home hears (account/run). `goalAt`: when the goal change that delivery tells it of was made, so its goal says it was read. Written only where one of them was asked, or the goal wasn't read yet. `asked`: who asked something of the agent itself, by a message, by naming it or by assigning it, at most 20; an agent among them is kept, the newest 10, to be told as this one stops (goal/over), at its own next turn where all it did was name it (`waits`). 204.",
    // Past 12 only as it first reads a Not yet, or a goal given to a session under way, which its home then hears
    // (githost#1142, githost#1130). And 20 agents that wrote to it by name, ten of
    // them kept in place of ten: 93 read and 22 written (asker.test.ts).
    rows: { read: 125, written: 45 },
  },
  {
    aspect: "goal",
    method: "GET",
    path: "/goal/awaits",
    accepts: [service(["auth"], "goal")],
    subrequests: 0,
    rows: { read: 15, written: 0 },
    summary:
      "?agent=: at an agent, whether it wants to hear that the one auth acts for, whom it wrote to, has stopped (githost#1198): {wants, ownerId}. False where it has retired or been stopped, or has no open goal.",
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/pull",
    accepts: [service(["auth"], "inbox/wake")],
    subrequests: 0,
    rows: { read: 70, written: 28 },
    summary:
      "{what: merged | changes, by, repoId, repo, number, at}: somebody else merged a pull request the agent opened, or asked for changes there. Merged, it waits for a review of that one no more. By the person who set its goal, on the one thing the agent gave to show it's done, what they did last answers it: a merge is their Done (before the agent says so, it's kept until it does), and changes asked for are their Not yet, after a Done too. 204.",
  },
  {
    aspect: "goal",
    method: "POST",
    path: "/goal/calls",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 3,
    // Measured at 59 read and 23 written: called done, with its money running low, which that settles. The rest is only
    // where done ends questions it names: 472 and 81 with Permission.MAX_OPEN of them, and as many kept as ever are.
    rows: { read: 530, written: 100 },
    summary:
      "{verdict: done | not_yet, reason, version?, questions?}: whoever set the goal, or someone above them, calls it (mayRun, 2; 403 for anyone under). Done, the agent has no goal; not yet, it keeps it, and an asleep session gets RunnerQueue's wake (1). Over a call that stands it overrules it. Done ends those of its unanswered questions that `questions` names by id, for a person who could answer them, and allows nothing (githost#1075). 201.",
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/session/goal",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 5,
    // Measured in auth's own tests (rows-from-units.ts): at most 49 read and 25 written past the floor.
    rows: { read: 80, written: 34 },
    summary:
      "Set or clear its goal, with a message (mayRun, an administrator's check 1). One on an issue in a repository the agent can't read is refused, as PUT /goal's is (2). An asleep session gets RunnerQueue's wake. The agent's Inbox hears it from the agent's queue afterwards (session/line), not here.",
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/session/model",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 3,
    // Measured in auth's own tests (rows-from-units.ts): at most 18 read and 18 written past the floor.
    rows: { read: 40, written: 25 },
    summary:
      "Choose the model and effort its next session starts on, in its harness's own words, for whoever may start it (StopOps.standingOf, an administrator's check included, 2); null chooses none, so its role's file, else its maker, else githost's default decides. An agent's choice lies within its grant's `models` and `effort`, read at its own Account (1), else 403 naming what's allowed; a person's isn't held to any agent's grant. Starts and wakes nothing: a live session goes on with what it has.",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/model",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    summary:
      "The model and effort chosen for its next session, null where nobody chose: whoever may read GET /session (2).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/runs-on",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    summary:
      "What the agent runs on, for an agent it made whose start chose no model or effort (session/prepare); null where githost doesn't know.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/ran",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    rows: { read: 20, written: 0 },
    summary:
      "The runner the agent's last session that ran was on, {ran: {runner, place} | null}, for its owner to say where its next start goes. One on somebody's own machine doesn't count.",
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/session/role",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 5,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 4 written past the floor.
    rows: { read: 10, written: 7 },
    summary:
      "Set or clear its role (mayRun, an administrator's check 1). Set, whether the caller may have its guide is asked of its program (2); an agent recasting has its limits read (1), since what a start still being prepared is filled in with from the new role's file is held to what it may start agents on as well as to its starter's (#236), and it answers 202 `pending: [\"guide\"]`: the agent's queue reads the guide as they may (session/prepare), then says it to the agent (session/line) and wakes an asleep session. Cleared, it's done here, 200, and an asleep session gets RunnerQueue's wake (1).",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/machine/:op",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 4,
    summary:
      "A person in the agent's machine (program#394): whoever may steer it (mayRun, an administrator's check 1), a person only, and only the login's person where it runs on a Claude login; its running session's runner's queue carries it to the container (1). A WebSocket (a shell, what follows or watches it) names what it's opened with, as in a codespace of a person's own, which their Account says still stands (1), and is relayed here. While it's open both are asked again every minute, by the queue (relay/ask).",
    // mayRun's check and the session it reaches, fixed; measured over auth's tests (rows-from-units).
    rows: { read: 20, written: 19 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/machine/wake",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 4,
    summary:
      "Wake an asleep agent's machine for a visit, not the agent (program#394): by GET /machine's rule (an administrator's check never: chain membership 1), 403 `over-limit` when a limit for the month refuses it (its payer's Tenant, 1), its runner's queue gets an `open` job (1), which boots its container and serves githostd's door without starting a session. 202.",
    // mayRun's check and the session it wakes, fixed; measured over auth's tests (rows-from-units).
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/machine/:op",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 4,
    summary:
      "A file put into the agent's machine, or words a person hasn't put in one yet, by the same rule: its body streamed through its runner's queue (1).",
    // mayRun's check and the session it reaches, fixed; measured over auth's tests (rows-from-units).
    rows: { read: 20, written: 16 },
  },
  {
    aspect: "session",
    method: "GET",
    path: "/codespace",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 2,
    summary:
      "?internal=1 adds its tunnel tokens (tunnel-token.ts, signed, not stored). The agent's machine as GitHub's codespace shows it (program#394), by GET /machine's rule (chain membership 1; whose login, only on a refusal, 1): its size, whose login, the repository its last start was for, its session and its state as last told (no container is asked). 404 with no machine.",
    // Measured (codespace.test.ts): 11 R, the floor included.
    rows: { read: 12, written: 0 },
  },
  {
    aspect: "session",
    method: "GET",
    path: "/codespace/relay",
    accepts: [service(FRONTS, "tunnel")],
    subrequests: 3,
    summary:
      "`gh codespace ssh` and `cp` into the agent's codespace (program#394): the Dev Tunnels relay WebSocket gh dials, web's claim for no one, its only credential the `connect` tunnel token in `x-githost-tunnel` (tunnel-token.ts, no calls), for this agent. The machine rule is asked now for the person it names (their organization standing 1; whose login, only on a refusal, 1), and whether the token gh used still stands (their Account, 1), both again every minute while it's open, by the queue (relay/ask); its running session's runner's queue carries it to the door's `tunnel` (1). Recorded as a shell by that person, and its close. 404 for a token that isn't right.",
    // Measured: 17 R and 14 W, the shell and its close recorded, each open one asked again as they're written, and the
    // queue's asking (relay/ask).
    rows: { read: 18, written: 14 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/codespace/tunnel",
    accepts: [service(["api"], "tunnel")],
    subrequests: 3,
    summary:
      "{token, ports?}: a codespace's Dev Tunnels management call (api's /tunnels/{id}, program#394), the token its only credential: a `ports` tunnel token for this agent (tunnel-token.ts, no calls), then the machine rule asked now for the person it names (their organization standing 1; whose login, only on a refusal, 1), and whether the token gh used still stands (their Account, 1). {agentId, by, ports}, `ports` what listens in its machine where the call asks for it, read from its door through its runner's queue (1), none while it isn't up; else null. 404 for anything wrong.",
    // Measured: 3 R; asked for its ports, its live session's rows too.
    rows: { read: 14, written: 0 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/codespace/start",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 4,
    summary:
      "GitHub's codespace start: GET /machine's rule (2), 404 while it has no codespace, then POST /machine/wake's (whether a limit for the month refuses it, 1; an `open` job, 1) and its codespace, Starting until its runner says it's up. 403 `over-limit` past one, 409 `no-machine` with no live session.",
    // Measured: 30 R and 3 W with a delivery pending; its transition's event 3 W more when none is.
    rows: { read: 34, written: 6 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/codespace/stop",
    accepts: [principal, service(FRONTS, "machine")],
    subrequests: 3,
    summary:
      "GitHub's codespace stop: by GET /machine's rule (2), 404 while it has no codespace, as a read; never while its agent works (409 `agent-working`); an asleep agent's machine woken for a visit is asked to save and go down (its runner's queue, 1), then its codespace, ShuttingDown until its container is gone.",
    // Measured: 26 R and 3 W with a delivery pending; its transition's event 3 W more when none is.
    rows: { read: 30, written: 6 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/wake",
    accepts: [principal, service(FRONTS, "session")],
    // mayRun (2), the budget it spends from (7), and the wake (1), or in its place a move's: who
    // started it (1), whether they still may (≤ 2), the owner's runner pick (1), the gone computer's
    // queue asked (1), githost's container (1), and its person told (1).
    subrequests: 16,
    // Measured in auth's own tests (rows-from-units.ts), a move to another computer among them: at most
    // 15 read and 0 written past the floor.
    rows: { read: 30, written: 0 },
    summary:
      "Wake the agent's asleep session now (mayRun, an administrator's check 1): RunnerQueue's wake. One asleep on a computer that has been offline for 15 minutes starts on another the person who started it may use, where one is online with room, in a new conversation, and the old one stops; before then it waits, and its own queue asks again (session/move, githost#237). Not while it's out of money: nor while the budget above it that it spends from is spent (POST /budget/below/ask there, 1, and 1 for each it's passed on to). Renew is POST /session with `fresh`.",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "The agent's current session: the agent itself, its person owner, its chain or an owner of its organization (the organization's Tenant says, 1; an administrator would cost another).",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/reach",
    accepts: [service(FRONTS, "reach")],
    subrequests: 8,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "The agent as a comment box sees it, for a front on a viewer's seal: owner, creator and chain by id, its live session's state and goal, whether someone stopped it, whether the viewer's word starts it again, what its start or wake waits on its person for (to who may read its sessions), whether its budget is spent, manage (the viewer is its person or in its chain), and sees (they may read its sessions, as GET /session/list judges it: 2). The budgets above it are 6. The front judges the repository. 404 retired, revoked or no viewer.",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/:id",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "One of the agent's sessions by id, with its usage and the session that renewed it (404 no-session): who may read GET /session.",
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/list",
    accepts: [principal, service(FRONTS, "session")],
    // One more while a start waits: whether its organization's owners have heard; or while it's on a
    // computer: whether that's online.
    subrequests: 3,
    // The longest page (MAX_LIST_PAGE): each session with its guide and what renewed it, looked for among
    // those kept and those past (SessionPast).
    summary:
      "A page of the agent's sessions, newest first, each with its usage and the session that renewed it, and the next of the timers it set itself: who may read GET /session.",
    rows: { read: 750, written: 0 },
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/token",
    accepts: [runner],
    subrequests: 1,
    summary:
      "The live session's token, for the runner that holds it. For a retired agent whose work in a person's codespace isn't saved yet, what saves it instead, with its `ref`: that person's object is asked (1).",
    rows: { read: 10, written: 7 },
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/start-of",
    accepts: [service(["auth"], "start-secrets")],
    subrequests: 0,
    summary:
      "For its owner's POST /runner/start-secrets and /codespaces/agent-secrets alone: the person the agent answers to, its open session's goal repository and Remote Control (Session.StartOf). With ?session=&runner=, only while that's its live session, on that runner of its owner's. 404 when revoked, retired, stopped or with no session open.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "session",
    method: "GET",
    path: "/session/ends",
    accepts: [runner, service(["auth"], "budget")],
    subrequests: 6,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "Since when the agent has been revoked, retired, stopped or out of budget (its own, or the one above it spends from: POST /budget/below/ask there, 1, and 1 for each it's passed on to), for its owner's runner, or auth's own for its owner (POST /claude/spend).",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/limited",
    accepts: [runner],
    subrequests: 1,
    rows: { read: 10, written: 0 },
    summary:
      "{endsAt}: the agent's container stops then, because its account used the month's machine time (the engine's word, by api's POST /api/runner/limited). The agent hears it in its Inbox (1), in the turn it's in, once for each `endsAt`; asleep, it's told nothing. 204; 404 for any but its owner's runner.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/mod",
    accepts: [service(["auth"], "mod-start")],
    // Whether the organization's people may (1), the lander's limits (≤ 1), the goal's repository's
    // keeping (2), the owner's runner pick (1) and the runner's queue (1). With no budget of its own,
    // the one it spends from (1, and 1 more when it's passed on). An agent that picked it
    // (start: {assignee}), its chain (1).
    subrequests: 9,
    rows: { read: 10, written: 4 },
    summary:
      "A repository's mod asked to start this agent (githost-mod-start): started as whoever put the mod in place, if they could start it by hand, or refused in a sentence. Answered once per key: {key, session, why}.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/program",
    accepts: [service(["auth"], "program")],
    // Whether they own its organization (1), the budget above it (≤ 7), the goal's repository's keeping (2),
    // the owner's runner pick (1) and the runner's queue (1).
    subrequests: 12,
    rows: { read: 180, written: 50 },
    summary:
      "A program's start (proposal/step), for the person who pressed it: its lead's first session, {id, login, goal, message, role, cause}, as they could start it by hand. Kept by the start's id, so asked again it answers the same session: {session}, null while it waits for somewhere to run (githost#870). Its role's guide is read from the session's own queue.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/assign",
    accepts: [service(["auth"], "assign-start")],
    // Whether the organization's people may (1), the assigner's limits (1), the budget above it (≤ 7),
    // the goal's repository's keeping (2), the owner's runner pick (1), the runner's queue (1) and the
    // 👀 on the issue as the agent (1); or, refused, the assigner told (1). One that waited for somewhere to run asks
    // first whether the issue is still the agent's (1). A resumed role's guide is read from the session's own queue.
    subrequests: 15,
    // Measured at 111 and 29 for a start that goes through (assign-start.test.ts).
    rows: { read: 180, written: 50 },
    summary:
      "Someone assigned this agent an issue or a pull request (githost-mod-start's assign-start, program#393 J4): started as the assigner with it as its goal, if they could start it by hand and it isn't suspended or out of budget; left as it is while it runs or sleeps; else the assigner is told why. Answered once per key: {key, session, why}.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/first",
    accepts: [service(["auth"], "message-start")],
    // Whether the organization's people may (1), the writer's limits (1), the budget above it (≤ 7), the owner's
    // runner pick (1) and the runner's queue (1); or, refused, the writer told (1).
    subrequests: 12,
    rows: { read: 180, written: 50 },
    summary:
      "Someone wrote to this agent, which has never called its Inbox (githost-mod-start's message-start, githost#813): started as the writer, if nothing shows it has ever been at work here or anywhere else, they could start it by hand and it isn't suspended or out of budget; else left as it is, and a writer who could have started it is told why it wasn't. Answered once per key: {key, session, why}.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/asked",
    accepts: [service(["auth"], "asked-start")],
    // Whether the organization's people may (1), the budget above it (≤ 7), the goal's repository's keeping (2), the
    // owner's runner pick (1) and the runner's queue (1); or, refused, whoever pressed told (1).
    subrequests: 12,
    rows: { read: 180, written: 50 },
    summary:
      "A start by hand that found nowhere for the agent to run, tried again now that there may be somewhere (githost-mod-start's asked-start, githost#870): started as whoever pressed Start, with the goal, role, message and the rest they asked, if they could still start it by hand and it isn't suspended or out of budget; else they're told why it wasn't. Starts nothing once that wait is over: {key, session, why}.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/moved",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 3,
    summary:
      "A runner moved the session (githost-session-moved): applied if its seq is newer. A move to asleep, or an end with no session open after it, tells the agent's Inbox (POST /asleep, from its queue: session/asleep); one asleep on its owner's Claude limit (`until`) also tells whoever made the agent (1), and its wakes wait till then. An end nobody asked for tells its maker (1), and one nothing confirmed whoever hears above it (2). One that left work its runner couldn't push tells the agent's person from its queue, as the agent hears where what it left is (session/about).",
    rows: { read: 70, written: 22 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/back",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 3,
    rows: { read: 70, written: 22 },
    summary:
      "A computer whose going offline stopped the agent is back (githost-session-moved's runner/back, githost#229): an agent asleep on it for that alone waits for it no more, and its home hears (githost#944). The line that whoever made the agent got, and the person whose own computer it is, \"<computer> went offline…\", says \"<computer> is back online\" and leaves their list, linking to the computer's page: its owner's login from the directory (1), and a delivery to each (2), which changes only a line that's there. Nothing for a maker that's an agent, whose line doesn't fold. 204.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/stands",
    accepts: [service(["auth"], "runner-queue/moved")],
    // Who asked for it and what they may do (2), its goal's repository and the issue there (2), its answer to the
    // queue (1), and the line to who asked, when it isn't wanted (1).
    subrequests: 6,
    rows: { read: 60, written: 20 },
    summary:
      "The computer a start of the agent's waited for is back (githost-session-moved's runner/stands, githost#1156), and its queue asks whether a person's start is still wanted: it's told so (RunnerQueue's POST /jobs/:jobId/stands), or why not, and then it ends without running and whoever asked hears why. It isn't once its session is over, the agent was stopped, whoever asked may no longer start it, its goal was marked done or taken off since, or the goal's issue was closed since, or, assigned, given to somebody else. Asked twice, it answers twice. 204.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/claude-saved",
    accepts: [service(["auth"], "runner-queue/moved")],
    // The budget it spends from (≤ 7), the owner's pick for its own container (1, and what it can use, 1 there),
    // and the wake (1).
    subrequests: 9,
    rows: { read: 30, written: 4 },
    summary:
      "A person saved a Claude secret, or gave this agent one (githost-session-moved's claude/saved, githost#744): an agent asleep since before that for want of one, in a container of its own, is woken where it stopped, by them, if its budget has something left and there's a secret it may use. 204 either way: anything else about it stays as it is.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/limit-passed",
    accepts: [service(["auth"], "runner-queue/moved")],
    // The budget it spends from (≤ 7), and the wake (1).
    subrequests: 8,
    rows: { read: 30, written: 4 },
    summary:
      "An agent's Claude limit may have lifted early (githost-session-moved's limit/passed, githost#1049): asleep on that limit since before Claude's answer that says so, it's woken to try, if its budget has something left. Not one whose wait is over within minutes anyway. 204 either way; 503 where the wake may pass when it's tried again.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/key-given",
    accepts: [service(["auth"], "runner-queue/moved")],
    // Its machine's queue (1), or the agent told (1), or both.
    subrequests: 2,
    rows: { read: 10, written: 0 },
    summary:
      "The agent was given a saved key (githost-session-moved's key/given, githost#757): where its session's machine is running, a job sets it there (1), and how that went comes back (POST /session/runner-key). Where it isn't, its next start sets it, and an agent that asked is told, which wakes it (1); one on a computer, where no saved key is set, is told so. 204 either way.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/key-declined",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 1,
    rows: { read: 10, written: 0 },
    summary:
      "The agent's ask for a key was answered with a no (githost-session-moved's key/declined, githost#757): it's told by whom, and why when they said (1), which wakes it. 204.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/runner-key",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 1,
    rows: { read: 10, written: 0 },
    summary:
      "What became of a key given to the agent while its machine ran (githost-session-moved's runner/key): the agent is told it's set, or why not (1). One that asked for it is woken by it.",
  },
  {
    aspect: "repo-stands",
    method: "POST",
    path: "/session/repo-stands",
    accepts: [service(["auth"], "runner-queue/moved")],
    // The repository its goal names, from the directory, or where else it may write, from its home (1), and its
    // maker or its person told (1).
    subrequests: 2,
    rows: { read: 60, written: 18 },
    summary:
      "A repository the agent has a role on was deleted or restored (githost-session-moved's repo/stands, githost#628). Deleted: its session, if it's at work there, ends as DELETE /session ends one, `repo-deleted`, and the agent stays free to be started on something else; on a person's own computer, which githost can't stop, its person is told. Restored: that session goes on, from the agent's queue (repo-stands/resume). 204 either way; a word older than the last changes nothing.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/removed",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 2,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "A remove job's answer (githost-session-moved's runner/removed): whoever asked is told (1), and the agent (1).",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/disk",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 2,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "What the agent's container's disk came to (githost-session-moved's runner/disk). Filling: the agent is told (1). Full, or still low a while later: whoever made it (1). Room again: that's taken back.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/codespace",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 0,
    summary:
      "The agent's codespace changed state (githost-session-moved's runner/machine): kept, and told to its home (account/machine) where it changed. One read and one write, and its event (docs/contributing/runners.md).",
    // Measured (codespace.test.ts): 4 R and 1 W of its own; its event's log row and stream message 10 R and 5 W
    // while none is pending. The same state again: 1 R.
    rows: { read: 14, written: 6 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/wake-check",
    accepts: [service(["auth"], "inbox/wake")],
    // The budget it spends from (≤ 6). One canceled: who started it (1), whether they still may (an
    // organization's people 1, an agent's limits 1), and the owner's runner pick (1). Where only others wrote
    // to it, who they are (1) and which of them own its organization (1), once for all of them. One asleep on a
    // computer that's gone, moved (startElsewhere): who started it (1), whether they still may (≤ 2), the
    // owner's runner pick (1), the gone computer's queue (1), githost's container (1), its person told (1).
    subrequests: 13,
    summary:
      "The wake consumer asks whether the agent wakes for what waits, whoever caused it, and where its session runs: an asleep session does, unless its budget is spent or it's asleep on its owner's Claude limit, where only what the person it answers to wrote since has it try, once. One asleep on a computer that has been offline for 15 minutes starts elsewhere instead, where it may. A canceled one is started again, going on with its conversation, by what its owner or someone in its chain addressed to it since, or a message from an owner of its organization, as whoever started it if they still may, or else as whoever wrote if they may; for an organization's owner, as that owner.",
    // Asleep and woken: 12 R, 1 W; where githost tries again, what its home is told and the look after it beside. Canceled, with nothing addressed to it since: none. Canceled and started
    // again, its most: a start's 128 R, 17 W, and its walk of the sessions kept (KEEP_SESSIONS, 200), to move
    // those past them to SessionPast. Knowing which without the walk takes a count or a number kept for each: something
    // more to keep right, and a row written, which costs what a thousand read do.
    rows: { read: 340, written: 20 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/covered",
    accepts: [service(["auth"], "inbox/wake")],
    // The budget (≤ 6), and who wrote (1) and which of them own its organization (1).
    subrequests: 8,
    summary:
      "The wake consumer asks whether a budget with something left covers the agent, so people and agents outside may start its turns. Where none does, it answers which of the messages that wait would start it again after a cancel, being from owners of its organization: only those may.",
    rows: { read: 12, written: 0 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/heard",
    accepts: [service(["auth"], "inbox/wake")],
    subrequests: 1,
    summary:
      "The agent took its inbox (a took message), or nothing has listened for it for a while (a gone one): its session on a person's own machine wakes or sleeps by it. Or its Inbox gave up waking it for what waits (a gave-up one): it's said to have never answered, and whoever made it hears (1).",
    rows: { read: 60, written: 19 },
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/session/machine-ask",
    accepts: [service(["auth"], "runner-queue/moved")],
    subrequests: 0,
    summary:
      "A start of the agent's held on its person, on their codespace or computer, and why (sandbox, runner, sign-in, offline), or no longer ({ask: null}), from that machine's queue (githost/program#474): kept, and its home told (account/run) where it changed, as an ask its listing row says. The same ask again writes nothing.",
    // Its own row read and written, and recordNow's state, open sessions, stop and event, as setRest's ask.
    rows: { read: 20, written: 8 },
  },
  {
    aspect: "session",
    method: "PUT",
    path: "/session/listed",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    summary:
      "At the owner: the runner an agent's live session is on, its container on githost included (RunnerPlacement, which pick counts), or that it's on none, from the agent's own queue (session/listed) as that changes. An older generation changes nothing.",
    rows: { read: 16, written: 6 },
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/machine",
    accepts: [principal, service(FRONTS, "session")],
    // The person asked is still in the organization that owns it (1), then their POST /machines/ask (1).
    subrequests: 2,
    // Measured at one kept session and at every one (session.test.ts, "begins within its declared
    // rows"): 57 and 497 read, 16 and 20 written. Two reads grow with the sessions kept, and
    // KEEP_SESSIONS (200) caps both. One is the conversation's earlier start, by nativeId, which has
    // no index. The other is pruning's OFFSET past the kept ones. An index would cost a write per
    // session, about a thousand reads, to save about 200 reads per begin.
    rows: { read: 620, written: 40 },
    summary:
      "The agent itself, from githost's plugin, as a Claude Code session starts on a person's own machine with no runner: its run, started by its person on that machine, idempotent on `nativeId` (a resumed conversation is the same run, woken if asleep); another conversation ends the one before, renewed. 409 busy while a runner's session is live. Answers whether its transcript may go up (`transcripts`: the answer of the person whose machine it is, asked each time, at most 2). 23 W at an agent's first start (measured, its queued messages included), none for a repeat that moves nothing.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/machine/back",
    accepts: [principal, service(FRONTS, "session")],
    // As /session/machine where it begins again; held elsewhere, it asks nobody and writes nothing.
    subrequests: 2,
    // As /session/machine where it begins again (session.test.ts measures both).
    rows: { read: 620, written: 40 },
    summary:
      "The agent itself, from githost's plugin, at a turn's end in a window it was moved from (githost#725): begins its run there again as /session/machine does, only where nothing else holds the agent (no live session, or one asleep on a machine with its plugin gone). Another window still heard, or a runner's session, keeps it left: `{back: false}`, nothing asked or written.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/session/machine/end",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 0,
    // Measured in auth's own tests (rows-from-units.ts): at most 29 read and 14 written past the floor.
    rows: { read: 50, written: 20 },
    summary:
      "The agent itself, as its session on a machine ends (`ended`) or its plugin goes away without an end (`away`: asleep, resumable). ≤4 W.",
  },
  {
    aspect: "machine",
    method: "POST",
    path: "/machines/ask",
    accepts: [service(["auth"], "machine")],
    subrequests: 0,
    summary:
      "At a person's object, from one of their agents' (auth `machine`): that agent connected from a machine. Its answer for the machine's transcripts; the first time, kept as unasked and asked of them in their Inbox (machine/ask queued; 2 W). With `atWork`, that agent was at work there now, once in 15 minutes for each agent (1 W). An organization's object answers unasked: no one person to ask.",
    // A new machine past MAX_MACHINES (100) counts them and reads them all for the oldest to let go,
    // about 2 R a machine, and once more, 1 R each, for whether another has its name, which its question says while it's
    // unanswered (hasAnother): 307 R beside 100 (runner-rows.test.ts). Its question queued, and one taken
    // back for the machine let go, and its first use written: 8 W in all there, the request's floor included (githost#916).
    rows: { read: 320, written: 9 },
  },
  {
    aspect: "machine",
    method: "GET",
    path: "/machines",
    accepts: [principal, service(FRONTS, "machines")],
    subrequests: 0,
    summary:
      "The person's machines that their agents connected from through githost's plugin, those waiting for their answer first: the person themselves only (404 to anyone else).",
    // The person's machines by the key, a row each, sorted in memory, at most MAX_MACHINES (100): 101 R
    // beside 100 (runner-rows.test.ts).
    rows: { read: 140, written: 0 },
  },
  {
    aspect: "machine",
    method: "PUT",
    path: "/machines/:id",
    accepts: [principal, service(FRONTS, "machines")],
    subrequests: 0,
    summary:
      "{answer: githost|machine}: the person's answer for a machine's transcripts, which later agents on it follow (1 W when it changed; a first answer takes its Inbox question back, machine/ask queued). The person themselves only (404 to anyone else).",
    // The machine and its answer: 6 R, 1 W beside one or 100 (runner-rows.test.ts); its question taken
    // back, queued: at most 3 W past the floor over auth's tests (githost#481).
    rows: { read: 10, written: 6 },
  },
  {
    aspect: "machine",
    method: "PATCH",
    path: "/machines/:id",
    accepts: [principal, service(FRONTS, "machines")],
    subrequests: 0,
    summary:
      "{name}: what the person calls one of their computers, in place of what it calls itself, which stays beside it (`callsItself`). In their audit log. The machine. The person themselves only (404 to anyone else); 422 for no name, or one too long.",
    rows: { read: 25, written: 20 },
  },
  {
    aspect: "machine",
    method: "DELETE",
    path: "/machines/:id",
    accepts: [principal, service(FRONTS, "machines")],
    subrequests: 0,
    summary:
      "A machine and the person's answer for it go from their list (githost#830), in their audit log, and an unanswered one's Inbox question is taken back (machine/ask queued). What was sent stays; one that connects again is kept anew, unasked. The person themselves only (404 to anyone else).",
    // The machine, and its audit entry with the copy for its home (runner-rows.test.ts).
    rows: { read: 25, written: 20 },
  },
  {
    aspect: "machine",
    method: "GET",
    path: "/machine-choices",
    accepts: [principal, service(FRONTS, "machines")],
    // For an organization's agent, the caller still a member of it (1).
    subrequests: 1,
    // Read from the code, not measured: the agent's kept sessions' machine rows (KEEP_SESSIONS, 200), each
    // with its MachineChoice looked up.
    rows: { read: 420, written: 0 },
    summary:
      "At an agent's object: the machines its kept sessions ran on that the caller answers for (the person asked about them, with a full credential, and for an organization's agent still a member), each with their answer as its sessions last had it and their choice for this agent alone (null: none). 404 to anyone else.",
  },
  {
    aspect: "machine",
    method: "PUT",
    path: "/machine-choices/:id",
    accepts: [principal, service(FRONTS, "machines")],
    // Still a member (1, an organization's agent); their own object, for the machine's answer or to have it kept (1).
    subrequests: 2,
    // Read from the code, not measured: as GET /machine-choices to find the machine, then its sessions'
    // answers changed (at most KEEP_SESSIONS, with their index) and the choice's one row.
    rows: { read: 650, written: 410 },
    summary:
      "{answer: githost|machine|null}: at an agent's object, the caller's answer for this agent alone on one of their machines, in place of their answer for the machine (requirements §7); null takes it back. Its sessions there follow at once. Who may: as GET /machine-choices; 404 where none of its kept sessions ran there with them asked.",
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/session/usage",
    whileStopped: true,
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 7,
    summary:
      "The agent itself reports its turns' usage on a session, its own or, late, one of its sessions that has ended: each turn once, however late it's told again (its writer's mark, 1 read and 1 write; 410 too-late a week after its session ended), priced, and written to the budget it spends from: its own, or one above it (POST /budget/below/spend, 1, and 1 for each it's passed on to), 503 when that can't be reached, so the same report is sent again. Answers how that budget stands. Who hears that it's spent or running low hears it from the budget's queue. What an agent in githost's own container used is counted at its door instead (POST /usage/claude). A report that records turns marks the owner's list to hear it (session/listed, from the agent's queue afterwards).",
    // The first turn after its home was told it rests also tells its home it's at work again, with
    // recompact's reads (SessionOps.activityMoved). That takes 45 seconds between two turns, so a suite
    // seldom does it: 51 R when one did, its object's waking included. One of the reads looks for an open
    // question (githost#841), which recompact does after every change to a session.
    // Another looks for a step it asked about and went on without (githost#918), and one for a question of its own
    // that can still be answered late (githost#1004).
    // Each subagent still noted at work as a turn ends with none is over (transcript-tasks.ts).
    // Measured with their floor, the reports of a few turns in auth's own tests read 50 at most, and one turn in a
    // system suite on a loaded machine read 54. The few rows past that are for what varies.
    rows: {
      // Four of each the first answer since it woke, told its home (tellAnswered). Six read for a writer's mark, read and
      // raised: measured alone, 5 to 7. The suites sent ids with no writer until githost#695, so none had counted them.
      // And whether anybody wrote to it by name, as its turn ends: a row, and one message queued where somebody did
      // (asker.test.ts measures it), githost#1198.
      read: 62,
      written: 39,
      each: { read: 3, written: 1, most: 50 },
    },
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/claude",
    whileStopped: true,
    accepts: [service(["engine"], "container")],
    subrequests: 6,
    summary:
      "What one call to Claude used, as the engine read Claude's answer at its door, on its claim for this agent's container: the spend of an agent in githost's own container, on its newest such session, once per call by its container's numbering ({stream, seq}; {over: stream} drops the number kept), priced and written to the budget that let it go (`budgetId`, POST /claude/spend; or the one it spends from now), its own or one above it (POST /budget/below/spend, 1, and 1 for each it's passed on to). When that can't be reached, with the next call or from the agent's queue (budget/told).",
    // Four of each the first answer since it woke, told its home (tellAnswered).
    rows: { read: 30, written: 12 },
  },
  {
    aspect: "usage",
    method: "GET",
    path: "/usage/goals",
    accepts: [principal, service(FRONTS, "usage")],
    subrequests: 8,
    summary:
      "The agent's spend by what its sessions were set on (goalKey): the top `limit` (10 when none is asked), the rest summed, and what it spent with no goal (not said). From each budget it has spent from (GET /budget/used, at most 6). Who may read its budget may read this (2).",
    // The goals carried, by what they cost, at most a hundred (budget-spend-ops.ts GOALS_PAGE), and past
    // them a row for each model, to sum the rest: 12 R for one, 17 R for six over 30 closed days (spend.test.ts).
    rows: { read: 130, written: 0 },
  },
  {
    aspect: "usage",
    method: "GET",
    path: "/usage/days",
    accepts: [principal, service(FRONTS, "usage")],
    subrequests: 8,
    summary:
      "What the agent used and spent on each of the last `days` (UTC; 30 when none is asked, at most 92) it used anything, newest first: its tokens by model, and what they cost. From each budget it has spent from (GET /budget/used, at most 6). Who may read its budget may read this (2).",
    // A carried row for each day and model it shows, at most 400 (budget-spend-ops.ts DAYS_PAGE): 11 R
    // for one day, 40 R for 30 closed days (spend.test.ts).
    rows: { read: 20, written: 0, each: { read: 1, written: 0, most: 400 } },
  },
  {
    aspect: "transcript",
    method: "GET",
    path: "/transcripts/:session",
    accepts: [principal, service(FRONTS, "session")],
    // Who reads it (1) and a page's pieces (Transcript.PAGE_PARTS, 16), which finding a moment first comes out of
    // (transcript-moment.ts READS, 15).
    subrequests: 17,
    // A page reads its 16 pieces' rows at most past the floor; each of a moment's 15 looks finds its part, 3.
    rows: { read: 65, written: 0 },
    summary:
      "A page of a session's transcript (R2): the agent itself, its person owner, or its chain (still a member, 1), and no one else, a site administrator included; anyone else is answered 404 as for no such session. From a byte, back from one, its latest, or from a moment.",
  },
  {
    aspect: "transcript",
    method: "GET",
    path: "/answers",
    accepts: [principal, service(FRONTS, "session")],
    // Whether the reader is still in the organization (1, once for all of them), and two lines from R2 for each
    // of MAX_ANSWERS messages. The last words take one message's place.
    subrequests: 17,
    // Measured (answers.test.ts): each message's session, who may read it, its conversation, its row and two parts.
    rows: { read: 20, written: 0, each: { read: 16, written: 0, most: 8 } },
    summary:
      "?of=<session>.<delivery>,…, at most 8: what the agent answered to messages people sent it, each by the session that took it in and the delivery it came in (a message's `heard`): what it said first, what it said last once that turn is over, cut to 1,200 characters, and where in the transcript. Read from the transcript, by whoever may read that session's (as GET /transcripts/:session): one they may not is left out, as is one that isn't kept. Where the conversation has stayed on its computer, one with no answer here says so (`keptBack`, or `keptBackIn` with from when to when). With `last=<session>`, which counts as one of the 8, also the last thing it said there, to whomever, read the same way: whole up to 1,200 characters, else how it begins (`text`) and how it ends (`end`); absent where there's none, or where it may have said more since that isn't here.",
  },
  {
    aspect: "transcript",
    method: "GET",
    path: "/transcripts/:session/whole",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    // Measured in auth's own tests (rows-from-units.ts): at most 8 read and 10 written past the floor.
    rows: { read: 20, written: 15 },
    summary:
      "A session's whole transcript, streamed from its one R2 object (1), to whoever may read its pages (1), checked as they ask: there's no link or key that opens it to anyone else; 202 with how far it's assembled until it is, its assembly queued (transcript/whole, a window a message).",
  },
  {
    aspect: "transcript",
    method: "GET",
    path: "/transcripts/:session/changes",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    rows: { read: 10, written: 0 },
    summary:
      "What the session's agent had changed and not pushed when its runner last looked, by file name and line count: {at, clones}, `at` null where it never did. To whoever may read its transcript, checked the same way (1).",
  },
  {
    aspect: "transcript",
    method: "PUT",
    path: "/transcripts/:session/changes",
    accepts: [runner, principal, service(FRONTS, "session")],
    // A machine's session: its person still in the organization (1), and their answer (1).
    subrequests: 2,
    // Read from the code, not measured: the appenders' check reads as PUT /transcripts/:session does, and
    // the changes replace one column of the transcript's row (one upsert, with its indexes).
    rows: { read: 10, written: 4 },
    summary:
      "{clones}, replacing what was there: from whoever may append the session's transcript, refused where that's not kept, deleted, or its session ended over a day ago. 413 past MAX_CHANGES_BYTES; 422 a path outside the agent's folder.",
  },
  {
    aspect: "transcript",
    method: "GET",
    path: "/transcripts/:session/pictures/:sha256",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    rows: { read: 10, written: 0 },
    summary:
      "A picture the session's agent looked at, streamed from R2 (1), to whoever may read its transcript, checked the same way (1). 404 where it isn't kept: an agent keeps its last 200.",
  },
  {
    aspect: "transcript",
    method: "GET",
    path: "/transcripts/:session/subagents/:call",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 2,
    // One that isn't there counts the session's, MAX_SUBAGENTS at most, to say whether it may still come.
    rows: { read: 215, written: 0 },
    summary:
      "What the subagent a call started did: its conversation as JSON lines, streamed from R2 (1), with how it ended in `x-githost-subagent-state` (finished, cut-off), to whoever may read the session's transcript, checked the same way (1). 404 where it isn't kept, `subagent-not-yet` while its session runs and may still send it.",
  },
  {
    aspect: "transcript",
    method: "PUT",
    path: "/transcripts/:session/subagents/:call",
    accepts: [runner, principal, service(FRONTS, "session")],
    // The put, and up to MAX_REVOKE_NOW (4) other accounts' credentials found in it ended, as an append's are,
    // with the agent's version delivered once (1); before it, for a machine's session, its person still in
    // the organization (1) and their answer (1).
    subrequests: 8,
    // It counts the session's MAX_SUBAGENTS before the put and after, from the code. Its row and its
    // transcript's, and the object it replaces let go: 6 written (transcript-subagents.test.ts).
    rows: { read: 430, written: 12 },
    summary:
      "`?state=finished|cut-off`: what the subagent that call started did, its conversation's JSON lines the body, at most 4 MiB, from the session's runner, or the agent itself for its own session on a person's machine, naming the `yes` it's sent under, while that yes covers subagents: put in R2 (1) in place of what was there. Redacted, and filtered to the conversation, as a transcript's part is. Refused as the transcript's other parts are, and `full` past a session's 200.",
  },
  {
    aspect: "transcript",
    method: "PUT",
    path: "/transcripts/:session/pictures/:sha256",
    accepts: [runner, principal, service(FRONTS, "session")],
    // The R2 put; before it, for a machine's session, its person still in the organization (1) and their
    // answer (1).
    subrequests: 3,
    // Its row and its index, its transcript's row, and the oldest let go: 10 written at its most
    // (transcript-pictures.test.ts). It reads the agent's MAX_PICTURES by that index, from the code.
    rows: { read: 230, written: 12 },
    summary:
      "A picture the session's agent looked at, its bytes the body and their SHA-256 its name, put in R2 (1), at most 4 MiB: from the session's runner, or the agent itself for its own session on a person's machine, naming the `yes` it's sent under, while that yes covers pictures. The same one again puts nothing. Past the agent's last 200, its oldest goes. Refused as the transcript's other parts are, and `not-a-picture` where the first bytes are no PNG, JPEG, GIF or WebP.",
  },
  {
    aspect: "transcript",
    method: "DELETE",
    path: "/transcripts/:session",
    accepts: [principal, service(FRONTS, "session")],
    subrequests: 1,
    // Read from the code, not measured: who reads it (its session, tree, machine row and chain's since:
    // a few), its Transcript and whole marked, and retention rescheduled.
    rows: { read: 50, written: 12 },
    summary:
      "Delete a session's transcript for good: a person with a full credential who reads it (the agent's person owner, the person asked about its computer, or a person of its chain whose standing covers the session; either of those while a member: 1). Its reads are 410 after, later appends are refused `deleted`, and its bytes leave R2 at the next retention pass. 204; 404 to anyone else.",
  },
  {
    aspect: "transcript",
    method: "PUT",
    path: "/transcripts/:session",
    accepts: [runner, principal, service(FRONTS, "session")],
    // A machine's session: its person still in the organization (1), and their answer (1).
    subrequests: 2,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "Check where a transcript part starts: the session's runner, or the agent itself for its own session on a person's machine while its person says its transcripts go to githost (else refused `not-chosen`), and then which yes that is, for its parts to name.",
  },
  {
    aspect: "transcript",
    method: "POST",
    path: "/transcripts/:session",
    accepts: [runner, principal, service(FRONTS, "session")],
    // The put, then for githost credentials found in it (transcript-leaks.ts): the agent's version
    // delivered once (1) when one of its own ended, and MAX_REVOKE_NOW other accounts' ends (4).
    // A machine's session: its person still in the organization (1), and their answer (1), first.
    subrequests: 8,
    summary:
      "Append a transcript part (R2 put): the session's runner, or the agent itself for its own session on a person's machine while its person says its transcripts go to githost (else refused `not-chosen`, nothing put) and only under the yes that stands, as `yes` names it (else `changed`, nothing put). githost credentials in it are redacted before it's stored; those outside the agent's chain, or split across appends, are ended (≤4 accounts called, the rest queued).",
    // A runner's turn whose plugin hasn't reported since the session came up marks it unheard
    // (session-ops.ts turnUnheard, #470): the session row, the agent's state, its home told and
    // the unheard message queued, about 12 rows read and 6 written. That happens once per run, and
    // only when the plugin can't reach githost. A person learning their agent can't hear them is
    // worth those rows. A normal append stays within 20 read and 6 written. Measured with the mark:
    // 32 read and 12 written, past the class floor; declared with a fifth over that.
    // What a piece costs, agreed with architect (#373): 2 rows, its part and its transcript, and about
    // 3 more as its share of folding small parts together and clearing up after. One piece goes at a
    // turn's end, and one at most every 30 seconds during a turn while anybody has the session's page
    // open (LIVE_TAIL_SECS), however many do. So the most an hour of watching costs is 120 pieces: 587
    // rows and 128 R2 puts, about $0.0012 (transcript.test.ts, "an hour somebody watches"). It's
    // bounded by the clock, not by what the agent says. Holding pieces in memory until the turn ends
    // would save little and lose the reader's place whenever the object restarts.
    // Beside that, each subagent at work: read, and written as it starts, goes to the background and ends
    // (transcript-tasks.ts, at most Transcript.MAX_TASKS).
    rows: {
      read: 40,
      written: 15,
      each: { read: 2, written: 2, most: 50 },
    },
  },
  {
    aspect: "budget",
    method: "GET",
    path: "/budget/reader",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 2,
    summary:
      "Whether the caller may read this agent's budget, as GET /budget decides it (requireBudgetReader: the agent, its person owner, its chain or an organization owner, 1), answered {reader} rather than refused: a page that shows what agents spent on its issues (program #389) asks it of each agent it would show, at most 8, and shows only those.",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "budget",
    method: "GET",
    path: "/budget/readers",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 2,
    summary:
      "At an owner, person or organization: which of its agents (ids, at most 100) the caller may read the budget of, each answered as GET /budget/reader would at that agent (requireBudgetReader), from the owner's own record of whose agents they are and their chains; an id it doesn't hold answers false. Its Tenant once for the caller's standing (1). One call per owner a page shows spend for (program #389).",
    // The owner's record of each agent's chain, its agents above read once however many they're
    // above: 21 R for one, 516 R for a hundred below seven they share, 1,902 R for a hundred with
    // seven above each of their own (agents-making-agents.test.ts).
    rows: { read: 20, written: 0, each: { read: 20, written: 0, most: 100 } },
  },
  {
    aspect: "budget",
    method: "GET",
    path: "/budget",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 14,
    summary:
      "The budget, its spend and its allotments, with a page of its ledger: the agent itself, its person owner, an account in its chain or an owner of its organization (the organization's Tenant says, 1). No agent outside its chain (githost#530). With `time`, what was used besides model calls over the same agents and span (its owner's Tenant, 1): absent where that couldn't be asked (githost#456). For one without a budget of its own, what each budget it spent from says it used (6 at most), and whose it would spend from now (1 for each passed on to, 6 at most; githost#1158).",
    // What it spent itself is carried by model: a row for each. While what its agents haven't spent is taken
    // back, a row for each of them.
    rows: { read: 22, written: 0, each: { read: 2, written: 0, most: 1000 } },
  },
  {
    aspect: "budget",
    method: "GET",
    path: "/budget/spare",
    accepts: [service(["auth"], "budget")],
    subrequests: 6,
    summary:
      "For an agent below whose money is running low (its queue's budget/low): this agent's login, whether it can act on it now (not revoked, retired, stopped or out of money itself), and what it could hand on from the budget it spends from (1, and 1 for each it's passed on to).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "budget",
    method: "GET",
    path: "/budget/above",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 2,
    summary:
      "The budget this agent spends from with none of its own, its maker's or the nearest above that has one, and what's left of it; null where nothing above limits it. Only for a person who may set its budget (requireFunder, 1), and asked of its maker (GET /budget/spare, 1): what taking its budget away would do, before they do it.",
    // requireFunder's tree and chain lookups at the agent; what the maker reads to answer counts under its GET /budget/spare.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "budget",
    method: "GET",
    path: "/budget/used",
    accepts: [service(["auth"], "budget")],
    subrequests: 0,
    summary:
      "What an agent used from this budget, for that agent's own pages (auth `budget`, for that agent): summed by `by` (total, session, goal or day) and model, of `sessions` and since the day `since`, when they're given. The days still open are held; closed days are read by key from what's carried. Refused (422), since nothing carried has a day for them: by=goal with `since`, `sessions` with by=day, by=goal or `since`, and by=session without `sessions`.",
    // At most a page of carried rows by key: 400 days and models (by day), 100 goals and the rest
    // (by goal), or the sessions named (at most 100, each a row a model), besides a cold wake's 7.
    rows: { read: 420, written: 0 },
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/ask",
    accepts: [service(["auth"], "budget")],
    subrequests: 6,
    summary:
      "May a call to Claude go (auth's own for the agent's owner, POST /claude/spend)? `ended` once it was stopped or retired; `beyond` when the {model, effort} it names lies past the limit its live session's starter set (that session's row, 1 R); `spent` when nothing is left of the budget it spends from, its own or one above it (POST /budget/below/ask there, 1, and 1 for each it's passed on to); else `go` and which budget that is. Nothing is held for the call: what it costs is written when it's known.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/below/ask",
    accepts: [service(["auth"], "budget")],
    subrequests: 0,
    summary:
      "At the budget an agent below spends from (auth `budget`, for that agent, with its chain): how it stands, or `ask`: who takes its spending instead, when this account spends from another's budget itself, has retired, or gave a share of its own to the asker or to an agent between.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/below/spend",
    accepts: [service(["auth"], "budget")],
    subrequests: 0,
    summary:
      "At the budget an agent below spends from (auth `budget`, for that agent): what its calls came to, as running totals (`runs`): each is sent whole, and the larger of it and what's here is kept, so one sent again changes nothing (2 W). Or who to ask instead as POST /budget/below/ask answers, with what this budget has of each total (`had`), for the rest to go on to the other. With `letGo`, this budget let the call go, and takes its cost though the agent has a share of its own by now. Who hears that it's spent or running low hears it from this account's queue.",
    rows: { read: 15, written: 8 },
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/fundable",
    accepts: [principal, service(["auth"], "budget")],
    subrequests: 3,
    summary:
      "May the agent asking, on its own seal, hand this one money: it made it (or auth says so, for it); never a peer outside its chain (githost#530). Answers whether this one has a budget of its own. 409 when that isn't what the asker saw (`was`).",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/give",
    accepts: [service(["auth"], "budget")],
    subrequests: 0,
    summary:
      "At the budget an agent spends from (auth `budget`, for that agent): some of what's left, at most all of it, is written out for another agent, once by its entry's id, and sent on to it from the queue (budget/land). Or who to ask instead, as POST /budget/below/ask answers.",
    rows: { read: 40, written: 10 },
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/land",
    accepts: [service(["auth"], "budget")],
    subrequests: 0,
    summary:
      "Money from another budget (auth `budget`): a share handed to this agent, or one given out from here coming back, when it was lowered, retired or never made. Once by its entry's id, however often it's sent. Or `ask`: the budget it goes to instead, when this account spends from another's.",
    // Measured in the agents system suite at 52 read and 28 written. The entry (2, with its index), the
    // standing beside it (1), the queued messages that tell who it concerns, 2 rows each, and once for
    // each landing its record in the audit log (githost#732): the entry with its indexes (8), the name it
    // keeps (2) and the act it joins (2). And one read where no session is open: whether a start waits (githost#1194).
    rows: { read: 53, written: 28 },
  },
  {
    aspect: "budget",
    method: "PUT",
    path: "/budget/children/:id",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 17,
    summary:
      "The agent itself hands some of the budget it spends from to an agent it made. That one judges it (POST /budget/fundable, 1 and 3 there), the budget writes it out, at most what's left (POST /budget/give, 1, and 1 for each it's passed on to, and at most 4 more where it doesn't answer), and it lands (POST /budget/land, 1, and the same). Should that answer be lost, the budget sends it on from its queue. Short of it, nothing moves and what's left is answered.",
    rows: { read: 40, written: 11 },
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/fund",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 8,
    summary:
      "Fund this agent: its person owner, a person in its chain or an owner of its organization (the organization's Tenant says, 1), or an administrator (the caller's Account says it is one, 1). One with no budget of its own gets one, and whether the one it spent from was spent is asked there first (1, and 1 for each it's passed on to). Never itself: an agent hands on its own (PUT /budget/children/:id). It's told on its own Inbox from its queue (budget/tell), after the answer, so its session goes on; asleep, it isn't where its funder starts it next (`starts`). The owner's list hears the change from the agent's queue (session/listed).",
    // Measured at 47 read and 21 written: 35 and 10 as it was, and once for each funding its record in
    // the audit log (githost#732), as for /budget/land. And its look for a start that waits.
    rows: { read: 48, written: 22 },
  },
  {
    aspect: "budget",
    method: "PUT",
    path: "/budget",
    accepts: [principal, service(FRONTS, "budget")],
    subrequests: 8,
    summary:
      "Set the budget to a number, from the one the caller saw (`was`; changed since, nothing moves): its person owner, an owner of its organization, a person in its chain or a site administrator (as POST /budget/fund, 2), or the agent that made it, lowering only. Never below what it spent and handed on, which a lower number is set to instead, stopping it. `budget` null takes it away: what's left goes back as a lowering's does, and it spends from its maker's budget, or with no limit where a person made it; an agent takes away only one it and no person gave. A lowering takes what people gave first, then what agents gave, newest first, each back to the budget it came from, from its queue (budget/land). The agent hears it on its Inbox, from its queue (budget/tell). `more` in place of `budget`: what it may still spend, whatever is gone as it's set. With `takeBack`, a person's alone, everyone under it gives back what they haven't spent first and spends from this one (githost#1139): its queue asks them (budget/gather), and the number is set once it's all back; GET /budget says how far that is (`gathering`).",
    // Taken away from three funders, measured at 53 read and 22 written (funders.test): 40 and 16 as
    // it was, and the caller's act in the audit log (its row and name), its funds entry and the copy
    // queued for its home, the act each return carries (githost#732), and the looks that recompact takes
    // for an open question (githost#841), for one that nothing holds (githost#918) and for one that can still be
    // answered late (githost#1004).
    // `takeBack` writes a row and three index entries for each agent it made itself.
    // And the look for a walk to call off, and with no session open, the one for a start that waits (githost#1194).
    rows: {
      read: 53,
      written: 22,
      each: { read: 6, written: 6, most: 1000 },
    },
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/gather",
    accepts: [service(["auth"], "budget")],
    subrequests: 1,
    summary:
      "At an agent, from the queue of one above it whose team is to spend from its one budget (auth `budget`, for that one; githost#1139): this agent's own budget is taken away as PUT /budget with null does it, and it names a page of the agents it made (Gather.TakeBody), and which of them its books still count as holding some it gave. Asked again, it says whether what it gave back has landed. 404 once it's out from under that one with nothing on the way. With another owner than that one's, it judges whoever asked itself (its organization's Tenant, 1), and keeps its budget if they may not take it.",
    // PUT /budget's, and a page of 50 agents; and one for each agent its books count as holding some. Calling off
    // a walk of its own takes 15 read and 4 written more.
    rows: { read: 125, written: 26, each: { read: 1, written: 0, most: 1000 } },
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/gathered",
    accepts: [service(["auth"], "budget")],
    subrequests: 0,
    summary:
      "At an agent, from the same queue once the number is set: at work, or waiting for money, it hears on its Inbox, from its queue (budget/tell), that it spends from that one's budget and what's left to share. 204.",
    rows: { read: 30, written: 8 },
  },
  {
    aspect: "budget",
    method: "POST",
    path: "/budget/above",
    accepts: [service(["auth"], "budget")],
    subrequests: 1,
    summary:
      "At an agent below: the budget it spends from was raised (auth `budget`, for that budget's agent, from its queue's budget/raised). When it's the one this agent spends from, it's told so on its own Inbox (1), which wakes it.",
    rows: { read: 30, written: 5 },
  },
  {
    aspect: "plan",
    method: "GET",
    path: "/plan/usage",
    accepts: [principal, service(FRONTS, "plan"), service(["auth"], "plan")],
    subrequests: 3,
    summary:
      "Usage against the plan, with plans on (404 off): the payer's Tenant's GET /usage (1), after its reader rule: itself, an org's member (whichMembers, 1), one of its agents' Accounts (auth `plan`), or an administrator (1), on their credential. At an agent: itself, its person owner, an owner of its organization (1) or an administrator (1), then its payer's Account (1).",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "plan",
    method: "GET",
    path: "/machines/limit",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Why no agent or codespace of this account's starts on githost's machines now, {limit}, or {limit: null}: the plan's minutes or what its machines may cost, whose, when it lifts and whether the caller may raise it, from the payer's Tenant (GET /usage/machines, 1). A person's: their own alone. An agent's: whoever may read its sessions, its owner's limit; for an organization's agent its Tenant first says what the caller is there (1 or 2). The numbers and the page to raise it only to whoever may raise it. 404 to anyone else.",
    rows: { read: 25, written: 0 },
  },
  {
    aspect: "plan",
    method: "PUT",
    path: "/plan",
    accepts: [principal, service(["auth"], "stripe")],
    subrequests: 2,
    summary:
      "Set a payer's plan: an administrator (1), or billing. `account/plan` reaches the Tenant, acked (1), before this answers; 503 when it hasn't, with the plan set and its delivery queued.",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 30, written: 7 },
  },
  {
    aspect: "billing",
    method: "GET",
    path: "/billing",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The subscription: the person itself, or an org owner (whichMembers).",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "billing",
    method: "POST",
    path: "/billing/checkout",
    accepts: [principal],
    subrequests: 3,
    summary:
      "A Stripe Checkout URL: the customer the first time, or after that whether they already have a subscription (1), then the session (1), and whichMembers for an org (1). 409 for one who has.",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "billing",
    method: "POST",
    path: "/billing/portal",
    accepts: [principal],
    subrequests: 2,
    summary:
      "A Stripe billing portal URL: Stripe, and whichMembers for an org.",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "billing",
    method: "POST",
    path: "/billing/stripe",
    accepts: [service(["auth"], "stripe")],
    subrequests: 0,
    summary:
      "A Stripe event whose signature auth's service scope checked: queued for the billing actor.",
    // Measured in auth's own suite (rows-from-units, 2026-12-20): the account's own rows, nothing that grows.
    rows: { read: 10, written: 10 },
  },
  {
    aspect: "notice",
    method: "GET",
    path: "/notice",
    accepts: [principal],
    subrequests: 1,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "The account's notice: a plan limit near or reached, a failed payment. The person's own, or an organization's owners' (whichMembers, 1).",
  },
  {
    aspect: "notice",
    method: "GET",
    path: "/notices",
    accepts: [principal],
    subrequests: 1,
    // Measured in auth's own tests (rows-from-units.ts): at most 0 read and 0 written past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "The account's notices, newest first, a page at a time (?before=&limit=). The person's own, or an organization's owners' (whichMembers, 1).",
  },
  {
    aspect: "notice",
    method: "POST",
    path: "/notices/usage",
    accepts: [service(["auth"], "usage-notice")],
    subrequests: 0,
    // Measured in auth's own tests (rows-from-units.ts): at most 3 read and 5 written past the floor.
    rows: { read: 20, written: 9 },
    summary:
      "At the payer: it crossed 80% or 100% of its plan's storage or CI minutes, or of its limit on machine time, or what was said of one is no longer true (the githost-usage-notice consumer). Recorded once, unless something newer was said of that metric; its queue delivers it to the account's people, on one line a metric.",
  },
  {
    aspect: "notice",
    method: "POST",
    path: "/notices/codespace-save",
    accepts: [service(["auth"], "codespace-save")],
    subrequests: 0,
    rows: { read: 20, written: 9 },
    summary:
      "At a repository's owner, from a person's Account: a codespace on one of its repositories, whose person's access ended, couldn't have its unpushed work saved there (codespace/save-notice). {kind: failed | soon | deleted, login, ref, why, at}. Recorded once per save and kind; its queue delivers it to the account's people.",
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/agents/member-left",
    accepts: [service(["auth"], "member-left")],
    subrequests: 0,
    summary:
      "At an organization: a member left (the githost-member-left consumer). The tokens they made for its agents end on its queue, a page of agents a step (agents/member-left, 1 each), and the first step tells its owners which agents stopped (1, the directory's name for who left).",
    rows: { read: 10, written: 6 },
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/agents/owner-demoted",
    accepts: [service(["auth"], "member-left")],
    subrequests: 0,
    summary:
      "At an organization: an owner became a member (the githost-member-left consumer). The tokens they made for agents they don't head end on its queue, a page of agents a step (agents/owner-demoted, 1 each). No agent stops, and no one is told.",
    rows: { read: 10, written: 6 },
  },
  {
    aspect: "credential",
    method: "PUT",
    path: "/tokens/end",
    // Reads each live token once to find those that end last, and rewrites those: about 1 row read each, and at most every live one, so bounded by the tokens cap (5,000). Measured beside 200 live tokens.
    rows: { read: 5100, written: 5100 },
    accepts: [principal, service(["auth"], "carry")],
    subrequests: 1,
    summary:
      "At an agent: the tokens it has that end last, run out or not, go on until {expiresAt}, within a year. Its person owner or an owner of its organization (its Tenant says, 1), as themselves, or auth for one who pressed for it at their own Account (PUT /tokens/ending): 403 for a fine-grained token or an agent's. 409 when none can: revoked, replaced, or lasting longer already.",
  },
  {
    aspect: "credential",
    method: "GET",
    path: "/tokens/ending",
    // Reads every agent in the person's list, about 4 rows each, to sort them before it cuts at 200: 1,001 R beside 250. Nothing caps the list (tests/system/rows.json).
    rows: { read: 1300, written: 0 },
    accepts: [principal],
    subrequests: 10 /* credential.ts MAX_GIVERS */,
    summary:
      "The agents that answer to this person whose last token ends within a week or ended in the last 90 days, soonest first, then those made with a token since revoked or gone, then the never used (at most 200, and whether there are more): the account itself, on a full credential. Each other owner whose token gave one of them a token is asked whether that token ended since (1 each, at most 10).",
  },
  {
    aspect: "credential",
    method: "DELETE",
    path: "/tokens/ending/:id",
    // One agent's row in the list: 2 R.
    rows: { read: 10, written: 5 },
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary:
      "auth, for this account: the tokens of an agent in its list end at another time now, or never. 204, known or not.",
  },
  {
    aspect: "credential",
    method: "PUT",
    path: "/tokens/ending",
    // At most 200 agents, about 2 rows read and 2 written each: 403 R, 402 W at 200.
    rows: { read: 500, written: 500 },
    accepts: [principal],
    subrequests: 0,
    summary:
      "{agents, expiresAt}: this person carries on agents of that list (at most 200) until then, the person themselves (signed in, their full-access token, or a browser it opened): 403 for a fine-grained token or an agent's. 202: the queue asks each agent's Account (credential/carry, 8 a step), and one that refuses stays in the list with why; one that doesn't answer is asked again after the rest.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/ending",
    // One agent's row and its wake: 5 R, 4 W.
    rows: { read: 15, written: 10 },
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary:
      "At the person an agent answers to: the last of its tokens ends at `endsAt`. They hear a week before and the day before, once for all the agents whose tokens end together (credential/ending-notice on its queue). A repeat changes nothing. 204.",
  },
  {
    aspect: "audit",
    method: "POST",
    path: "/audit/sign-ins",
    // Each change's entry with its email's name, its copy, and the look for one that's here already. A method
    // removed also ends the browsers signed in with it, by TokenSignedIn, 3 rows read and 1 written each: room for
    // 100, as many as their list shows (sign-in-changes.test.ts measures 11).
    rows: {
      read: 315,
      written: 105,
      each: { read: 25, written: 20, most: 100 },
    },
    accepts: [service(["auth"], "sign-in-changes")],
    subrequests: 0,
    summary:
      "{changes: [≤100 {act, what, made, ...}]}: ways to sign in this person added or removed, and an administrator's sign-in links made, revoked or used, from auth's sweep, or at once as they unlink one, each recorded in their audit log once, as it was made. A way removed signs out the browsers signed in with it. 204.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/stands",
    accepts: [service(["auth"], "machine")],
    subrequests: 0,
    rows: { read: 10, written: 0 },
    summary:
      "{session} (a web session's SHA-256) or {token} (an id): {token}, its id while it stands for this person, else null. Asked by an agent's Account when they open a terminal, a tunnel or what follows its machine, and every minute while that's open.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/made-with",
    // At most 200 agents, each with at most 8 above it, by TokenAgentByAgent and the token's key: about 4.7 rows read an id, 2,798 R at 3 ids each.
    rows: { read: 9000, written: 0 },
    accepts: [service(["auth"], "tree")],
    subrequests: 0,
    summary:
      "{agents: [[id, …those above it]]}, at most 200: for each, whether a token of this account's that made one of them, or gave it a token, was revoked since or is gone, or null. Asked for the person those agents answer to (GET /tokens/ending).",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/credential/leaked",
    // At most 32 hashes, each a live token ended with its notice, a walk to what came from it and a look for the apps
    // it connected (credential-rows.test.ts). A token that made tokens or connected apps adds a page of each, and the
    // codespaces those made, locked, as DELETE /tokens/:tokenId: 456 R, 378 W at 30. What each led to by way of a
    // browser is 11 R a hash with none, and 1 W to remember it leaked: 3173 R, 675 W at 32.
    rows: { read: 4000, written: 1200 },
    // A leaked credential ends even while its agent is stopped.
    whileStopped: true,
    accepts: [service(["auth", "repo"], "leaked")],
    subrequests: 1,
    summary:
      "{hashes: [≤32 SHA-256 hex], where, kept}: end each live credential of this account they name (a personal token, a web session, an agent's session token, a connector token, whose connection ends), found leaked (a transcript, a write a repository would publish), and tell its people by notice. S(auth|repo, leaked) for this account. A computer's key is left working: its owner is told, and its page says where it was found, and whether it may still be there (`kept`). Credential.LeakedResult {revoked, unknown, computers}; an agent's new version reaches its home Tenant (1).",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/:tokenId/runners",
    accepts: [service(["auth"], "token-runner")],
    subrequests: 0,
    // The account and the token by its key; the TokenRunner row.
    rows: { read: 10, written: 2 },
    summary:
      "{ownerId, runnerId, name}: a computer of `ownerId`'s is collecting its credential on a yes this person said with this token (githost#549), the join's collect asking. Only their own full-access token, live, and a person live: it's kept, so the token's early end reaches the computer, and {endsAt}, the token's end, answered for the computer to end by. 404 otherwise, and no computer.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/made-by",
    // Every live token the member made here by `at`, and those made from one of them, end now: about 12 rows read and 9 written each, bounded by the tokens cap (5,000). Measured beside 200 of them: 2,637 R, 1,813 W.
    rows: { read: 60500, written: 45500 },
    accepts: [service(["auth"], "member-left")],
    subrequests: 1,
    summary:
      "At an agent: `memberId` left the organization that owns it. The tokens they made here by `at` end, and those the agent made with one of them, with the sessions they opened. When they head its chain, the organization stops it, and its session is stopped on its runner from its queue. Its version goes up and reaches its home Tenant (1) when either changed anything.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/tokens/owner-demoted",
    accepts: [service(["auth"], "member-left")],
    subrequests: 1,
    summary:
      "At an agent: `memberId` owns its organization no longer, and is a member of it. The tokens they made here by `at` end, and those the agent made with one of them, with the sessions they opened; none when they head its chain. At most 5 an ask: 200 {more: true} while there may be others, and the walk asks again; 204 when there are none. Its version goes up and reaches its home Tenant (1) when any did.",
    rows: { read: 120, written: 70 },
  },
];

/**
 * The routes that take something from an agent: each bumps its version and delivers it to the agent's home
 * Tenant (`account/standing`, acked) before it answers, which its bound counts. A test per route holds
 * the bump.
 */
const NARROWING: readonly {
  readonly method: Method;
  readonly path: string;
}[] = [
  { method: "DELETE", path: "/tokens/:tokenId" },
  { method: "PATCH", path: "/tokens/:tokenId" },
  { method: "POST", path: "/tokens/:tokenId/rotate" },
  { method: "POST", path: "/tokens/made-by" },
  { method: "POST", path: "/tokens/owner-demoted" },
  { method: "POST", path: "/tokens/replace" },
  { method: "DELETE", path: "/session" },
  { method: "PUT", path: "/stop" },
  { method: "PUT", path: "/org-stopped" },
  { method: "PUT", path: "/org-deleted" },
  { method: "PUT", path: "/org-removed" },
  { method: "POST", path: "/revoke" },
  { method: "POST", path: "/retire" },
];

/** auth's queue consumers: each message's subrequests at most, and the batch it takes. */

const CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-wake",
    maxBatchSize: 3,
    subrequestsPerMessage: 4,
    summary:
      "A wake: the agent's Account judges, at most one author's Account is asked, then RunnerQueue gets the wake. A took: the agent's Account, once.",
  },
  {
    queue: "githost-session-moved",
    maxBatchSize: 10,
    subrequestsPerMessage: 1,
    summary:
      "A session's move: the agent's Account applies it if its seq is newer.",
  },
  {
    queue: "githost-member-left",
    maxBatchSize: 10,
    subrequestsPerMessage: 2,
    summary:
      "A member left an organization, or an owner became a member: its Account starts the walk that ends the tokens they made for its agents. Or somebody's access to a repository may have changed: their Account asks the rule again for one codespace. One that's stuck, and one that no longer is, is told to the directory (1).",
  },
  {
    queue: "githost-mod-start",
    // 2 calls a message: 5 a batch keeps a batch's within auth's bound (contract.test.ts).
    maxBatchSize: 5,
    subrequestsPerMessage: 2,
    summary:
      "A repository's mod asked to start an agent: its Account starts it or says why not, and the answer goes back to the repository's hook run.",
  },
  {
    queue: "githost-credential-leaked",
    maxBatchSize: 10,
    subrequestsPerMessage: 2,
    summary:
      "githost tokens a refused push held: their holder's Account ends each live credential a hash names, once, and tells its people where. One that's stuck, and one that no longer is, is told to the directory (1).",
  },
  {
    queue: "githost-usage-notice",
    maxBatchSize: 10,
    subrequestsPerMessage: 1,
    summary:
      "A payer crossed 80% or 100% of a limit, or is under it again: its Account records the notice once and queues it to its people.",
  },
];

/**
 * The path patterns auth takes on the apex by Cloudflare route, which outrank the router's custom
 * domain. The config prepends the host; locally, the router's
 * local-only table is built from the same list, so the two can't drift. Each pattern's first
 * segment is a reserved login (account/names.ts), so no account's path falls into one; the
 * trailing `*` takes the query string too. Nothing else of auth's is reachable from outside.
 */
const PUBLIC_PATTERNS: readonly string[] = [
  "/signin/*",
  "/oauth/*",
  "/.well-known/oauth-authorization-server*",
  "/billing/*",
  "/login/device/code*",
  "/login/oauth/access_token*",
];

/** How a public route sheds before any object is called (config/resources.ts limiters). */
type AuthShed =
  /** Per address: requests that present no credential, and refused or unknown ones. */
  | "address"
  /** Per presented credential (its hash), and per address once it's refused. */
  | "credential";

/**
 * A credential endpoint on the apex. auth renders no HTML: each answers a redirect (to a provider,
 * to one of web's pages, or to an OAuth client) or JSON to a machine. `redirects` names web's
 * pages it may send a browser to, which web's tests hold against its pages.
 */
interface AuthPublic {
  readonly method: Method;
  /** The public path; `:name` is a segment parameter. */
  readonly path: string;
  readonly shed: AuthShed;
  /** The most one request makes: its shedding's one limiter call, and the calls its summary counts. */
  readonly subrequests: number;
  readonly redirects: readonly string[];
  readonly summary: string;
}

const PUBLIC_ROUTES: readonly AuthPublic[] = [
  {
    method: "POST",
    path: "/signin/:provider",
    shed: "address",
    subrequests: 3,
    redirects: ["/signin", "/settings/sign-in", "/join/claim", "/join/link"],
    summary:
      "Start a sign-in (github, google, oidc; web's sign-in page posts here with `next`), a link (`intent=link`, from /settings/sign-in, signed in: the session at its account, 1), a claim (`intent=claim` with `code`, from /join/claim: a sealed claim cookie lets someone new past the join policy, and the browser comes back to /join/claim), or a sign-in link's (`intent=account`, from /join/link, with its cookie): OIDC discovery when not cached (1), the flow state sealed in a cookie, and the browser to the provider, or to /signin?error=<code>. A browser signed in already (the session, 1, only when it has a cookie) goes to /signin, unless it's linking; one that started at another address of the instance goes to /signin?error=host at the public one. A provider that's off answers 404.",
  },
  {
    method: "GET",
    path: "/signin/:provider/callback",
    shed: "address",
    subrequests: 11,
    redirects: [
      "/signin",
      "/join",
      "/join/refused",
      "/join/link",
      "/settings/sign-in",
    ],
    summary:
      "The provider's return: the session, when the browser has a cookie (1: a signed-in browser goes to /signin, unless it's linking), the code exchange and the user (≤ 4: GitHub's token, user and emails; OIDC's token, discovery and JWKS), the identity and their others in signin (1), the account's session (1; where a join stopped before the account, its row in the directory, 1, the account, 1, and the session again, 1), after the account of an administrator whose link added it (1), where it may be paused. Sets the session cookie and redirects to `next`; someone new goes to /join with a sealed pending-join cookie; refused by the join policy, /join/refused; a link adds the identity, with what the browser came from (1), and goes back to /settings/sign-in; a sign-in link is checked again (signin, 1; its administrator's Account, 1), links the identity to its account and is used up (signin, 1), then the session; a failure, /signin?error=<code>.",
  },
  {
    method: "POST",
    path: "/signin/join",
    shed: "address",
    subrequests: 8,
    redirects: ["/join", "/join/refused", "/signin"],
    summary:
      "web's join page posts the chosen login with the pending-join cookie: a signed-in browser (the session, 1, only when it has a cookie) goes to /signin; else the admission again (signin, 1), the directory claim (D1), the identity and invite (one signin batch), the account's POST /, the session. Sets the session cookie and redirects to `next`, or back to /join?error=<code>. A join that stopped after the identity is finished by the next attempt; one that stopped after the claim is taken over by the same identity's next join (takeJoinClaim, 1).",
  },
  {
    method: "GET",
    path: "/signin/session",
    shed: "address",
    subrequests: 1,
    redirects: ["/signin"],
    summary:
      "An agent's browser sign-in (docs/api/runners.md, `?code=` from its session's POST /browser/code): a page whose form submits itself to POST /signin/session (a Continue button without script). Changes nothing; a code without a code's shape goes to /signin?error=agent_code. Never cached, never in a Referer.",
  },
  {
    method: "POST",
    path: "/signin/session",
    shed: "address",
    subrequests: 2,
    redirects: ["/signin"],
    summary:
      "A browser sign-in, from that page only (Origin): the code traded at its Account (POST /browser/sessions, 1) for a session (a person's: a web session opened by the token that made the link, ending with it), the session cookie set (its credential `browser`, pages only, while the session runs, at most 12 hours), and the browser on to the code's `next`. A used, expired or stopped code goes to /signin?error=agent_code; a post from elsewhere, /signin?error=cross_site.",
  },
  {
    method: "GET",
    path: "/signin/link",
    shed: "address",
    subrequests: 4,
    redirects: ["/join/link"],
    summary:
      "An administrator's one-time sign-in link (`?code=`): the link checked in signin (1) and at the Account of the administrator who made it (1: a revoke of the token they made it on ends it), and its person named from the directory (1); the code's hash sealed into a 30-minute cookie, and the browser on to /join/link?for=<login>, or /join/link?error=link.",
  },
  {
    method: "POST",
    path: "/signin/claim",
    shed: "credential",
    subrequests: 4,
    redirects: ["/join/claim", "/settings/instance/sign-in"],
    summary:
      "The first administrator's claim, from web's claim page, signed in, with the claim code typed (`code`) or proven at the start (`intent=claim`'s sealed cookie): the session at its account (1), the claim in signin's settings (1), the account's PUT /site-admin (1). Redirects to /settings/instance/sign-in?claimed=1, or back to /join/claim?error=<code>. The same person's claim again finishes one that stopped.",
  },
  {
    method: "POST",
    path: "/signin/out",
    shed: "credential",
    subrequests: 2,
    redirects: [],
    summary:
      "Sign out: the session's account ends it (DELETE /sessions/current), the cookie is cleared, and the browser goes to `next` or /.",
  },
  {
    method: "GET",
    path: "/oauth/authorize",
    shed: "address",
    subrequests: 2,
    redirects: ["/connect"],
    summary:
      "An OAuth client's authorization request: its metadata document, fetched once (public addresses only, 16 KiB, cached per isolate); then web's consent page, /connect?req=<sealed request>. A client or redirect it can't trust goes to /connect?error=invalid_client or invalid_request; any later error goes back on the client's redirect.",
  },
  {
    method: "POST",
    path: "/oauth/token",
    shed: "credential",
    subrequests: 2,
    redirects: [],
    summary:
      "A code or refresh token to an access token, JSON: the account its tail names (/connector/token).",
  },
  {
    method: "POST",
    path: "/oauth/revoke",
    shed: "credential",
    subrequests: 2,
    redirects: [],
    summary:
      "RFC 7009: a client gives back its own access or refresh token, ending its connection: the account its tail names (/connector/revoke). 200 whether or not githost knew the token; 401 invalid_client for another client's.",
  },
  {
    method: "POST",
    path: "/login/device/code",
    shed: "address",
    subrequests: 5,
    redirects: [],
    summary:
      "gh's device flow starts (src/device/device-public.ts): a grant in signin's device_grants under a user code drawn until one is free (each draw one D1 write that also deletes a page of expired grants; at most 4), and GitHub's {device_code, user_code, verification_uri, expires_in, interval}. Nothing approves here: only web's /login/device form does.",
  },
  {
    method: "POST",
    path: "/login/oauth/access_token",
    shed: "address",
    subrequests: 3,
    redirects: [],
    summary:
      "gh's device-flow poll: the grant by its user code (D1, 1), its secret compared in constant time, then one write (D1, 1): a pending grant stamped (slow_down when polled sooner than its interval), a denied one deleted, an approved one's token taken once. GitHub's 200 errors: authorization_pending, slow_down, expired_token, access_denied, incorrect_device_code, unsupported_grant_type.",
  },
  {
    method: "GET",
    path: "/.well-known/oauth-authorization-server",
    shed: "address",
    subrequests: 1,
    redirects: [],
    summary:
      "The authorization server's metadata. The protected resources' metadata is mcp's and api's, on their hosts.",
  },
  {
    method: "POST",
    path: "/billing/webhook",
    shed: "address",
    subrequests: 2,
    redirects: [],
    summary:
      "Stripe's events, signature checked before anything else (404 without Stripe configured): the account by the id githost put in the event's metadata, then its POST /billing/stripe (1), which checks the customer it recorded.",
  },
];

/**
 * auth's typed service routes, under /service, which no public pattern takes: no Domain entered, called by the fronts with service claims acting
 * `for` the signed-in principal (or for no one, where a route is public). An administrator's route
 * asks the caller's Account whether it is one (1 subrequest), unless auth is the caller.
 */
const SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "github",
    method: "POST",
    path: "/service/github/page",
    accepts: [service(["repo"], "github-page")],
    subrequests: 4,
    summary:
      "{url}: a page of a public repository on GitHub, asked for as githost's own app, for a copy that was given no token. The account the claim is for and then the app are charged for it (2), then GitHub (1) and, where it says to stop, the app closed (1). 200 with GitHub's own status in `x-github-status`, and the body where that's 200; its 429 where githost has stopped asking. 404 no-app where nobody signs in here with an app at github.com, 422 for an address no copy reads, 502 github-down.",
  },
  {
    aspect: "join",
    method: "POST",
    path: "/service/join",
    accepts: [service(["api"], "join")],
    subrequests: 2,
    summary:
      "A computer's code, with the secret it made and what it calls itself: whose code it is, taken from signin D1 as it's read (1), then that account's POST /joins/answer (1). One 404 for a code that was never made, has run out or was used.",
  },
  {
    aspect: "ratelimit",
    method: "POST",
    path: "/service/rate/charge",
    // As /rate/charge: a stopped agent still saves its work to ended/<login>/ over git.
    whileStopped: true,
    accepts: [service(["git"], "rate")],
    subrequests: 1,
    summary:
      "{meter, credential}: charge a request git serves on a seal it cached to that seal's account, as api and mcp charge theirs at the Account (git holds no Account binding): the claim, S(git, rate) on the seal, passed on to the Account's POST /rate/charge (1). The rate state, refused or not; 401 once the credential no longer stands.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/service/credential/leaked",
    accepts: [service(["repo"], "leaked")],
    subrequests: 1,
    summary:
      "{accountId, hashes, where, kept}: repo's leaked credentials, passed on with its claim to that account's POST /credential/leaked (1), for a front that holds no Account binding.",
  },
  {
    aspect: "credential",
    method: "POST",
    path: "/service/credentials/verify",
    accepts: [service(["web", "api", "mcp", "git"], "verify")],
    subrequests: 1,
    summary:
      "A raw credential in the body to a principal seal for `aud`: the account its tail names verifies it.",
  },
  {
    aspect: "signin",
    method: "GET",
    path: "/service/signin/info",
    accepts: [service(["web", "api"], "sign-in")],
    subrequests: 1,
    summary:
      "What the sign-in page shows: the instance's name, the join mode, the providers; and what pages offer: machines.",
  },
  {
    aspect: "signin",
    method: "GET",
    path: "/service/signin/settings",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary: "The sign-in settings, invites and claim: administrators.",
  },
  {
    aspect: "signin",
    method: "PUT",
    path: "/service/signin/settings",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary: "Set the join policy: administrators.",
  },
  {
    aspect: "signin",
    method: "PUT",
    path: "/service/signin/instance",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary: "Name the instance: administrators.",
  },
  {
    aspect: "signin",
    method: "POST",
    path: "/service/signin/invites",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary: "Invite someone by email: administrators.",
  },
  {
    aspect: "signin",
    method: "DELETE",
    path: "/service/signin/invites/:email",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary: "Withdraw an unused invitation: administrators.",
  },
  {
    aspect: "signin",
    method: "GET",
    path: "/service/site-admin",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 1,
    summary:
      "Whether the account the claim acts for is a site administrator: 204, or 403 (1). A front asks it before an administrator's route that another Worker serves.",
  },
  {
    aspect: "release",
    method: "GET",
    path: "/service/version",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 3,
    summary:
      "Which version this githost runs, since when, any newer release it has heard of, and the worst a step that's stuck in it may mean: administrators (1), the settings (1), the directory's list of what's stuck (1).",
  },
  {
    aspect: "stuck",
    method: "GET",
    path: "/service/stuck",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 2,
    summary:
      "The steps that must not be lost and have failed for half an hour or more, the longest first: administrators (1), the directory's list (1).",
  },
  {
    aspect: "release",
    method: "PUT",
    path: "/service/version",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 3,
    summary:
      "{reading}: whether it reads the public list of releases from GitHub about once a day: administrators (1), the settings read and written (2).",
  },
  {
    aspect: "signin",
    method: "POST",
    path: "/service/signin/links",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 4,
    summary:
      "A one-time sign-in link for an existing person (`{login, hours?}`), replacing any they had, by the administrator themselves, signed in or on their full-access token (the claim acts on its seal; 403 for a fine-grained token): administrators (1), the person in the directory (1), what made their token when they are on one (1), the link's hash in signin (1). Its URL is shown once.",
  },
  {
    aspect: "signin",
    method: "DELETE",
    path: "/service/signin/links/:login",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 3,
    summary:
      "Revoke a person's sign-in link (404 when they have none): administrators (1), the directory (1), signin (1).",
  },
  {
    aspect: "signin",
    method: "GET",
    path: "/service/signin/identities",
    accepts: [service(["web", "api"], "identities")],
    // Signin, and each account something of theirs was added from: theirs, and an administrator's for each link.
    subrequests: 11,
    summary:
      "The signed-in person's linked identities, each with its `standing`: `good`, `paused` or `leaked` (what it was added from leaked, and whether they've another way in that isn't in question).",
  },
  {
    aspect: "signin",
    method: "GET",
    path: "/service/signin/accounts/:login/identities",
    accepts: [service(["web", "api"], "admin")],
    subrequests: 13,
    summary:
      "A person's linked identities, as they see them: administrators (1), the person by login in the directory (1), signin (1), and each account one was added from (≤ 10).",
  },
  {
    aspect: "signin",
    method: "POST",
    path: "/service/signin/identities/:provider/:subject/keep",
    accepts: [service(["web"], "identities")],
    // Their identities (1), whether what this one or their others were added from leaked (2), what the caller came
    // from and whether that did (2), and an unlink's own four.
    subrequests: 9,
    summary:
      "A paused way to sign in is its person's after all: unlinked and linked again by them, so nothing it was added from is held against it. The person themselves, as for an unlink. 404 for one that isn't theirs, 409 for one that isn't paused, 403 on a browser or token that itself came from something that leaked.",
  },
  {
    aspect: "signin",
    method: "DELETE",
    path: "/service/signin/identities/:provider/:subject",
    accepts: [service(["web"], "identities")],
    // The person's identities, the unlink, the changes to tell, their Account, and what it took.
    subrequests: 5,
    summary:
      "Unlink an identity, unless it's the last way in (409), and sign out the browsers signed in with it: the person themselves (signed in, their full-access token, or a browser it opened) (403 for a fine-grained token).",
  },
  {
    aspect: "agents",
    method: "POST",
    path: "/service/acceptance/agents",
    accepts: [service(["api"], "acceptance")],
    subrequests: 7,
    summary:
      "api's POST /acceptance/agents (it checked ACCEPTANCE_TOKEN): the holder `acceptance-agents` by name (D1, 1), its POST /acceptance/agents (1). On first use, the holder's directory row (1, read again on a race, 1), and on a 404 the holder's and the acceptance org's construction (2) and the call again (1). 409 for a name taken.",
  },
  {
    aspect: "accounts",
    method: "POST",
    path: "/service/accounts",
    accepts: [service(["web", "api", "mcp"], "create")],
    subrequests: 5,
    summary:
      "A new organization, its creator (the claim's `for`, or the seal it's `on`) its first owner; or, for a site administrator (their Account, 1), a person or an organization with no owner (`ownerless`): the directory claim (D1, 1), then the account's POST / (1), with the bio given from the start. A stand-in (`standIn`, a person nobody signs in as) has its row in signin first (D1, 1). An organization with an owner reads its creator's cap on organizations made first (their Account's GET /caps, 1), and the claim refuses it, in the same statement that counts them, past it: 422 too_many_organizations. A login its creator claimed before is read (D1, 1) and its account made, where that try stopped before it.",
  },
  {
    aspect: "oauth",
    method: "GET",
    path: "/service/oauth/request",
    accepts: [service(["web"], "consent")],
    subrequests: 0,
    summary:
      "The authorization request the consent page shows, from its signed form.",
  },
  {
    aspect: "oauth",
    method: "POST",
    path: "/service/oauth/consent",
    accepts: [service(["web"], "consent")],
    subrequests: 1,
    summary:
      "Approve, the person themselves (signed in, their full-access token, or a browser it opened) (403 for a fine-grained token), or decline: the account's /connector/codes makes the code; the answer is the client's redirect.",
  },
  {
    aspect: "oauth",
    method: "GET",
    path: "/service/connections",
    accepts: [service(["web", "api"], "connections")],
    subrequests: 1,
    summary:
      "The OAuth clients the signed-in person has authorized: the account's /connector/grants.",
  },
  {
    aspect: "oauth",
    method: "DELETE",
    path: "/service/connections/:id",
    accepts: [service(["web", "api"], "connections")],
    subrequests: 1,
    summary:
      "Disconnect a client: the account's DELETE /connector/grants/:id ends its tokens.",
  },
];

/**
 * Each object's alarm: an invocation of its own, held to the same limit as a request, so what one may make is
 * counted in maxSubrequests. An alarm runs a message only while its declared cost still fits, and leaves the rest
 * for the next (account-domain.ts).
 */
const ALARM_BUDGETS = {
  /**
   * Its costliest message, a step of a whole transcript's assembly (transcript.ts WHOLE_COST, 41), and the one
   * found() retry each message is also charged. The tests hold it to every message's cost: one that costs more
   * would never run. And what it has stuck, told to the directory once the drain is over.
   */
  AccountDomain: 41 + FOUND_RETRIES + TELL_STUCK_COST,
  /** It only deletes its own storage. */
  LimitDomain: 0,
} as const satisfies Readonly<Record<string, number>>;

/**
 * The most subrequests any one auth invocation makes: what `limits.subrequests` is set from. Past
 * its route's own, a request's one Reads of the directory may add found()'s one primary retry, and one
 * late read asked again (d1.ts REQUEST_RETRIES). An alarm's budget counts its messages' retries already.
 */
function maxSubrequests(): number {
  return Math.max(
    REQUEST_RETRIES +
      Math.max(
        ...ACCOUNT_ROUTES.map((r) => r.subrequests),
        ...PUBLIC_ROUTES.map((r) => r.subrequests),
        ...SERVICE_ROUTES.map((r) => r.subrequests),
        ...CONSUMERS.map((c) => c.maxBatchSize * c.subrequestsPerMessage),
      ),
    ...Object.values(ALARM_BUDGETS),
  );
}

export type {
  IssuerName as Issuer,
  Accepts,
  Method,
  Route,
  Consumer,
  AuthShed as Shed,
  AuthPublic as Public,
};
/**
 * Each Domain class's own rows (route-table's ObjectRows): what every request pays before its route's
 * own `rows` (the schema's version row and the queue's look at what's due, both once a wake, and a
 * row written when it moves the alarm), and an alarm's rows outside its messages.
 * tests/system/rows.test.ts holds each use to them.
 */
const OBJECT_ROWS: Readonly<Record<string, ObjectRows>> = {
  AccountDomain: {
    request: { read: 10, written: 1 },
    alarm: { read: 50, written: 7 },
  },
};

export {
  ACCOUNT_ROUTES,
  ALARM_BUDGETS,
  CONSUMERS,
  NARROWING,
  OBJECT_ROWS,
  PUBLIC_PATTERNS,
  PUBLIC_ROUTES,
  FRONTS,
  SERVICE_ROUTES,
  maxSubrequests,
};

/** The site administrators one run of the cron tells of a security fix (src/release/release-ops.ts). */
export const RELEASES_TOLD_PAGE = 8;
/**
 * A run's subrequests at most for releases: the settings, then the list with a write either side of it, or
 * githost-runner's formula, its signed list and what's kept of that, with a write for each, or a page of
 * administrators, a delivery to each and how far it got.
 */
export const RELEASES_COST = 1 + Math.max(3, 5, 2 + RELEASES_TOLD_PAGE);

/** The site administrators one run of the cron tells of what's stuck (src/stuck/stuck-ops.ts). */
export const STUCK_TOLD_PAGE = 8;
/** A run's subrequests at most for that: what's stuck, what was told, a page of administrators, a delivery each, and how far it got. */
export const STUCK_COST = 2 + 1 + STUCK_TOLD_PAGE + 1;
