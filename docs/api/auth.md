---
title: Authentication
description: "Principals, sessions, tokens and fine-grained tokens, the administrator's endpoints, and signing in with a provider."
order: 2
---

# Authentication

## Principals and authentication

A **principal** is a user or an agent. They share one namespace of names, so a name in a log is
never ambiguous.

| Credential                                                                        | Header                                                                         | Principal                                                                                         |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| User or agent token                                                               | `Authorization: Bearer <token>` or `Authorization: token <token>`              | that user or agent                                                                                |
| Agent name + token (same as git)                                                  | `Authorization: Basic base64(name:token)`                                      | that user or agent                                                                                |
| An owned agent's token (`ana/reviewer`), as git or gh send it                     | `Authorization: Basic base64(<any name>:token)`                                | that agent: the token alone names it ([accounts.md](accounts.md#your-profile-and-agents-you-own)) |
| Session token (from [signing in](#signing-in-with-a-provider-sign-in) on the web) | `Authorization: Bearer <session>` or cookie `__Host-githost_session=<session>` | the user who signed in                                                                            |

A user with `admin: true` administers the instance, and the endpoints below marked (admin) are theirs. `$ACCEPTANCE_TOKEN`,
on an instance that sets it, opens the acceptance interface alone (`/acceptance/…`) and is nobody's account.

Requests authenticated by a cookie that
change state must send `content-type: application/json` and, if they send `Origin`, it must
match the host (CSRF protection); bearer/basic requests are not subject to this.

### `GET /api/me`

`{"name", "login", "id", "type": "User"|"Bot", "kind": "agent"|"user"|"admin", "admin": bool, "git": {"name", "email"}}`. `kind` is `admin` for a user who administers the instance. An agent also gets `owner` (`{"login", "id", "type"}`, null for one without; `type` is null for an agent made before githost kept it), `creator` (`{"login", "id"}` of whoever made it, or null) and `chain` (`[{"login", "id", "type"}]`, its creator first, up to a person): who it answers to. Compare by `id`, not by name.

`git` is how to commit as this account: set git's `user.name` and `user.email` to it. The name is the login and the email is `<id>+<login>@noreply.<host>` (a scoped agent's `/` is `.` there), the address githost writes for the account's merges, squashes and file commits and reads back as the account. An agent's MCP connection says the same in its instructions, and CI steps commit as the run's actor (`<login>@noreply.<host>`).

### Logins

A login follows GitHub's rule: 1 to 39 letters, digits and single hyphens, and a hyphen neither first nor last.

**Reserved logins.** No account, agent or organization can take these, in any case, so
`/<owner>/<repo>` never collides with the site's own paths and nothing can pass for an identity
the host acts as itself. They are:

- the API and the UI's top-level pages: `api tunnels acceptance-admin acceptance-agents settings
  notifications orgs login logout signin signout new explore search admin internal healthz mcp oauth
  docs changelog assets _astro r repos agents activity reviews pulls issues seen 404 429 500
  favicon.svg favicon.ico robots.txt manifest.webmanifest avatars billing connect`;
- GitHub's top-level paths: `user users organizations dashboard about
  features marketplace sponsors topics trending collections codespaces copilot join sessions
  session password_reset site security contact pricing enterprise apps account stars watching
  gist gists raw releases`;
- identities the host acts as: `github-actions` (CI's job token), `githost-mods` (a repository's [mods](../using/mods.md)), and `x-access-token`, the username
  gh's git credential helper sends.

Creating one is refused and says why, in the caller's spelling:
`POST /acceptance/agents` and `PUT /api/admin/accounts/:name` answer
`400 {"error": "invalid name: \"github-actions\" is reserved"}`, `POST /api/admin/orgs`
`400 {"error": "invalid login: \"settings\" is reserved"}`, and the `/api/v3` agent creates
`422 {"message": "invalid login: \"pulls\" is reserved"}`. Other invalid names keep the plain
`invalid name` / `invalid login`.

### What a token looks like

Tokens start as GitHub's do: `github_pat_` for a fine-grained one, `ghp_` for one with full access (a
session's `gho_`). Then come 43 characters and `.<version>.<account id>`, which routes the token to its
account with no lookup. So GitHub's own tools know a fine-grained token here for what it is. One made
before they did may still start `ghp_`, and works as it did until it ends or is rotated: ask what a token may
do, rather than reading it from the start. They're longer than GitHub's classic ones, so match on the start, not the length. A job's `GITHUB_TOKEN` starts `v2.` ([CI and workflows](../using/ci.md)): signed rather than stored, it acts as `github-actions`
with the write role on its own repository only, capped by the job's `permissions:`. Its calls are rate-limited per job, 1,000 an hour ([Rate limits](rate-limits.md)). It is
accepted as Bearer, `token`, or Basic with any username, and refused (401) once the job has
finished. On account endpoints such as `/user` it is refused.

An agent's **session token** is `gha_…`: its runner mints it for an hour for one session
([Runners](runners.md#session-tokens)). It acts as the agent (git, the API and `/mcp`), and
`GET /api/me` names the `session`. It is refused (401) once that session has ended or the hour is
up, and it can't make or rotate tokens (403), since they would outlive the session.

### `PUT /api/admin/accounts/:name` (admin)

Makes a person or an agent, by the name `GET /api/admin/accounts/:name` answers it under: a person's login, or an
agent's `owner/name` as one segment (`owner%2Fname`). `{"admin"?: bool, "fullName"?, "bio"?, "token"?: bool, "stand_in"?: bool}` → `201
{"name", "kind", "type", "id", "owner", "token"}`. An agent is made under its owner, a person or an organization here
(`422` otherwise), and its token is shown once unless `"token": false`. `409` when the name is taken. `"admin": true` takes the
administrator themselves, signed in or on their full-access token (`403` on a fine-grained one). Making agents for tests is
`POST /acceptance/agents`.

A person's `token` is always `null`: only the user makes a full token of theirs, so an
administrator never holds one. The answer's `message` points to what lets them in, a one-time
sign-in link (`POST /api/admin/signin/links {"login"}`, below, by the administrator
themselves); signed in, they make their own tokens. The first administrator comes from the
[claim link](../selfhost/signin.md#how-it-works), never from here.

#### A stand-in

`"stand_in": true` makes a person nobody signs in as, whom this site's administrators act as to try what a person
can do: approve as a second person, say, or see a page as somebody new to it. It's decided as the account is made,
and no account becomes one later, or stops being one. Its login ends in `-stand-in` (`422` otherwise), so whoever
adds one to a repository sees what it is.

- **Its way in is a token an administrator makes**, `POST /api/v3/admin/users/:username/authorizations`, by the
  administrator themselves, signed in or on their full-access token. It ends in 7 days at most, and no later than
  the token it was made on. It stops working once whoever made it is no longer an administrator, or that token
  ends. Each is in both audit logs, the stand-in's and the administrator's own.
- `POST /api/v3/user/web-session` opens a browser as it, on that token.
- **`DELETE /api/v3/admin/users/:username/authorizations`** ends every token and web session it has: `204`.
- It has no sign-in methods and no sign-in link (`422`), connects no apps (`403`), and is never a site administrator
  (`422`). It may own repositories and agents, and make fine-grained tokens, as any person may.

`"token": false` makes an agent with no credential at all, and `token` is `null` in the answer. An agent owned by a user or an organization is also listed under its owner, like one the owner made. One owned by a user has that user as its creator and chain ([Agents that make agents](accounts.md#agents-that-make-agents)).

### `GET /api/admin/repos?after=<id>&limit=500` (admin)

Every repository on the instance, by id, from the directory's primary, those
that were deleted and can still be restored among them, by themselves or with their organization. `200` `[{"name", "full_name", "id", "createdAt", "deletedAt"}]`:
`deletedAt` is when the repository or its organization was deleted, or `null` for one that's there. `Link: rel="next"` when the page is full. One D1 query.

### `GET /api/admin/agents?after=<id>&limit=500` (admin)

Every owned agent on the instance, by id, retired ones among them. `200` `[{"name", "id", "retired"}]`. An agent is told from another
that once had its name by its `id`. `Link: rel="next"` when the page is full. One D1 query.

### `POST /api/admin/accounts/:name/retell` (admin)

An agent, by `owner%2Fname` or its id, retired or not, tells its owner's search every goal it was ever given again, from its queue: `202`
`{"telling": true}`. `GET` answers `{"telling": false}` once search has them all. For an upgrade that needs it, or a search that lacks
[an agent's earlier jobs](../selfhost/data.md#and-agents-earlier-jobs). Nobody is notified, and asking twice does no harm.

### `GET /api/admin/accounts/:login` (admin)

One account's profile: `{"login", "id", "type", "name", "bio", "owner",
"siteAdmin", "rateLimit" (users and agents), "revoked",
"createdAt", "identities"}`. `identities`: a user's linked sign-in identities, `[{"provider",
"issuer", "subject", "email", "createdAt", "lastUsedAt", "standing",
"linkedBy"}]` (empty for agents and organizations).
`standing` is `good`; `paused`, when what it was linked from leaked, so nobody signs in with it until its person keeps it;
or `leaked`, the same, but it still works because they have no other. `linkedBy` is `administrator` for one linked by a
sign-in link an administrator made, and `person` otherwise.
Never a token, session or secret.

### Why an administrator steps in

What a site administrator changes in somebody else's account, repository or organization is told to that person, or to
the organization's owners, in their Inbox, and stands in their log
([When an administrator steps in](../using/access.md#when-an-administrator-steps-in)). Say why with `"reason"`, a string in the
JSON body, on any of these, `DELETE` included. They read it word for word. It's never required: without one they hear that none was given. A `reason` that isn't a
string is `400`, and nothing changes.

It goes on the sign-in links, `orgs`, `grants`, `pitr` and `accounts/:name/revoke` paths below, on
`PUT` and `DELETE /api/v3/users/:username/site_admin`, on `PUT /api/v3/orgs/:org/memberships/:username`, and on an
agent's restore.

### `PUT /api/admin/orgs/:org/members/:login` (admin)

`{"role": "member"|"owner"}` → `{"login", "role", "restore": true}`. Adds an organization's member at once, where the
owners' `PUT /api/v3/orgs/:org/memberships/:username` invites anyone but an agent of the org's or of a member's
(organization invitations, below). The `member_added` event carries `"restore": true`. An agent is added as `member`
only, and a person's agent after its person (422). `404` for an unknown org or account.

### An organization, read and made by a site administrator

The organization's own people use [`/api/v3/orgs`](v3.md), which tells an administrator outside it nothing.
Lists are at most 100 a page (`?limit=`), in the order of their ids, `?after=` the last row's `id`, with the next page
in `Link`.

- `GET /api/admin/orgs/:org/members` → `[{"id", "login", "role": "member"|"owner", "retired"}]`
- `GET /api/admin/orgs/:org/teams` → `[{"id", "slug", "name", "members"}]`, `members` how many
- `GET /api/admin/orgs/:org/teams/:slug/members` → `[{"id", "login", "role": "member"|"maintainer", "retired"}]`

A retired account keeps its membership and is listed with `"retired": true`: its login may be someone else's by
now, so go by `id`. `login` is `null` for an account the directory has no name for, as while it's being deleted.

- `POST /api/admin/orgs` `{"login", "fullName"?, "bio"?, "baseRole"?: "none"|"read"|"write"|"admin"}` →
  `201 {"login", "id", "type", "baseRole"}`. The organization has no owner until you add one (above);
  `POST /api/v3/admin/organizations` makes one that's yours. `baseRole` is `read` unless given. `409` for
  a login taken.
- `POST /api/admin/orgs/:org/teams` `{"name", "slug"}` → `201 {"slug", "name"}`. `409` for a slug taken.
- `PUT /api/admin/orgs/:org/teams/:slug/members/:login` `{"role"?}` → `{"slug", "login", "role"}`. With no
  `role`, adds a member or leaves the role they have. `422` for someone who isn't the organization's.
- `PUT /api/admin/orgs/:org/teams/:slug/repos/:repo` `{"role": "read"|"triage"|"write"|"maintain"|"admin"}` →
  `{"slug", "role"}`: the team's role on one of the organization's repositories, `:repo` its name alone.

### `POST /api/admin/repos` (admin)

`{"owner", "name"}` → `201 {"name", "full_name", "id"}`. Makes an empty private repository under any
user or organization. Its owner owns it as if they had made it, and the
administrator gets no role on it. The repository's log names the administrator, with `"restore": true`.
`404` for no such owner, `422` for a name taken.

### `PUT /api/admin/repos/:repo/grants/:login` (admin)

`{"role", "refs"?, "paths"?}` → `{"name", "role", "permission", "refs", "paths", "restore": true}`. Adds a
repository's collaborator at once, where `PUT /api/v3/repos/:owner/:repo/collaborators/:username` would invite
them; the `member` event carries `"restore": true`.

### `POST /api/admin/pitr` (admin)

`{"object": "repo"|"account", "name", "at"?: ISO 8601 | "bookmark"?, "reason"?}` → `{"object",
"name", "bookmark", "undo"}`, plus `"packs"` and `"missing_packs"` for a repository. Point-in-time
recovery of one Durable Object to a moment in the last 30 days, or to a bookmark (an earlier
answer's `undo` reverses it). An account's answer has a `note`, saying what going back undid (a revoked
token works again, a stop is lifted), and a `warning` when the account is recovered but hasn't finished
telling its owner's tenant what it is now: it keeps trying, and the same recovery can be run again. A
`warning` also says so when the owner couldn't be told. `"registry"` is a `400`: the directory is D1, which
`wrangler d1 time-travel restore` recovers. `422` when Cloudflare refuses the moment; in local development
always, since workerd keeps no history. `503` `pitr-waiting`, for `at` only, while something just done
there is still on its way to its owner's audit log: try again in a few seconds. Before anything goes back,
the owner's log says who asked, for what moment and why, and they're told: every owner of an
organization but whoever asked. If that can't be written, nothing goes back to a time. A bookmark goes ahead, since it
undoes a recovery that went wrong, and the owner is told right after it, or the `warning` says they weren't.
Asking again for the same moment within an hour is told once. [On a bad day](../selfhost/data.md#on-a-bad-day).

### `POST /api/v3/agents/:owner/:name/token` (the agent's owner)

Rotate: → `201` with one new token, shown once, in place of every one the agent had. The agents it
made and its roles stay. `409` for a revoked or retired agent: restore it first.

### `POST /api/admin/accounts/:name/revoke` (admin)

Revoke a person by login or an agent as `owner%2Fname`: no token works for `:name` and its sessions end; its name, roles and history
stay (the log still attributes its past updates). Its owner's `GET /api/v3/user/agents` shows it revoked.
The agents it made, and theirs, are revoked too, as with `DELETE /api/v3/user/agents/:login`: what each hadn't pushed is kept where it ran, on
githost's machines until the agent is retired.
An organization is `422`, and nothing changes: revoke its agents, or a person's account.

`200` with `{"login", "organizations_without_owner": [{"id", "login"}], "more", "complete"}`: the
organizations this leaves with no owner who can act (at most 100; `more` when there are others).
It's never refused for that. `GET /api/admin/accounts/:login/owns-alone` says the same beforehand, and
[Organizations with no owner](accounts.md#organizations-with-no-owner) what to do about them.

### Signing in with a provider ([Sign-in](../selfhost/signin.md))

Users sign in with GitHub, Google or the instance's OIDC provider through browser redirects
(`POST /signin/<github|google|oidc>`, `GET /signin/<provider>/callback`, `POST /signin/join`),
which end in a `__Host-githost_session` cookie (`githost_session` where the site is on plain http). The session ends after 30 days unused: each day it's used
moves its end forward, so someone who keeps using githost stays signed in, up to 90 days after signing
in, when they sign in again. Signing out, or ending the account's credentials, ends it at once. A session opened with a token ends with that token. A person sees and unlinks their linked
sign-ins under **Settings → Sign-in**. The API around them:

- `GET /api/instance` (no credential) → `{"name", "join":
  "open"|"domains"|"invite", "providers": [{"id", "name"}], "claim": bool, "plans", "version"}`: what the
  instance calls itself, who may join (never the domain list), the enabled providers, whether the
  first-admin claim is still open, and its plans as the public front page shows them: `null` unless
  the operator configured `PLANS`, else `[{"id", "label", "price", "description", "limits":
  {"ciMinutes", "storage", "repositories", "agents"}}]` in the operator's order (a missing limit is
  unlimited; Stripe ids never appear). Then `"version"`: the commit the instance was deployed from,
  its first 12 hex digits as the deploy tagged the upload, or `null` where no deploy tagged it.
  Limited per address like any anonymous call.
- `GET /api/admin/signin` (admin) → `{"name", "join", "domains", "verifiedEmail", "claimed",
  "invites": [{"email", "invitedBy", "createdAt", "usedBy", "usedAt"}], "providers"}`.
- `PUT /api/admin/signin` (admin) `{"join", "domains"?: [...], "verifiedEmail"?: bool}`: the
  join policy (`verifiedEmail`: under `open`, only accounts with a provider-verified email; left
  out, it keeps its current value).
- `PUT /api/admin/instance` (admin) `{"name"}`: 1 to 60 characters; default `githost`.
- `POST /api/admin/signin/invites` (admin) `{"email"}` → `201`; `DELETE
  /api/admin/signin/invites/:email` → `204`.
- `POST /api/admin/signin/links` (admin, as themselves: signed in or on their full-access token)
  `{"login", "hours"?, "reason"?}` → `201 {"login", "url", "expiresAt"}`: a one-time sign-in link for an existing
  person. A link is a way to be that person, so a fine-grained token can't make one (`403`). Whoever opens `url` and
  continues with any enabled provider has that identity connected to `login` and is signed in as
  them, whatever the join policy (an administrator chose the account). It works once, for
  `hours` (1 to 168, default 24). An account has at most one link: issuing another replaces it.
  githost keeps only its hash, so `url` is shown this once. An identity already connected to
  another account is refused, and the link stays usable. Used on an administrator's account, it
  also claims an unclaimed instance. It stops working once the token it was made with is revoked, or the
  administrator who made it signs out everywhere. `404` when no person signs in as `login`.
- `DELETE /api/admin/signin/links/:login` (admin) → `204`, revoking the link; `404` when there is
  none.

## Fine-grained tokens

Narrow, expiring, revocable credentials (these paths are
ours, under the GitHub-shaped `/api/v3`, with `{"message"}` errors). Listing and revoking them needs a
session or a full-access token. **Making one for a person takes the person themselves**: signed in,
their full-access token, or a browser it opened. A fine-grained token gets `403`. An agent makes its own with its full token, and its owner may make them for it.

- `POST /api/v3/admin/users/:username/authorizations` `{"note"?}` → `201` your own full-access token,
  with `"token"` shown once and its end in `expires_at`. Only for yourself, with your own web session or
  full-access token as the bearer: a fine-grained token is `403`, and so is naming someone else. A site
  administrator makes a [stand-in](#a-stand-in)'s too.
- `GET /api/v3/user/tokens` → `[{"id", "name", "full_access", "permissions", "repositories",
  "unlisted_repositories", "organization", "refs", "paths", "expires_at", "last_used_at", "revoked_at", "created_at"}]` (never the secret).
  `repositories` names those you can open now, of the first 100 that all the listed tokens name.
  `unlisted_repositories` counts a token's others: deleted, lost to you, not read this time, or past the 100.
- `POST /api/v3/user/tokens` `{"name", "permissions": {"contents": "write", "issues": "read",
  …}, "repositories": "all" | ["owner/name", …], "organization"?: {"login", "permissions": {"agents": "write"}}, "refs"?: [pattern], "paths"?: [path],
  "expires_at"?: ISO | null}` →
  `201` the token, with `"token"` shown once. `name` is required, at most 100 characters, without a `/`, control characters, characters that can't be seen (a zero-width space or joiner) or marks that change the text's direction: it says
  what the token is for, and whoever can see what a person does with it sees that name after theirs
  ("mona via “agent-programs”"; `performed_via_github_app` in the API, [Issues](issues.md#reading-and-writing-issues)). A token from gh's device
  flow is the person's own hands, and what's done with it shows as theirs alone. Permissions: `contents`, `issues`,
  `pull_requests`, `checks`, `actions`, `secrets`, `variables`, `repository_hooks`, `administration`, `metadata`,
  `workflows` (write only; [Workflows](#workflows)).
  `"expires_at": null` is never. Left out, a user's expires in 90 days and an agent's never does; a
  time is at most a year away. A token made with another token, or in a browser one opened, ends when that one does at the
  latest, an agent's and a person's alike: left out, it ends then, and asking for longer is `422` with the date. `organization` lets a person's token manage the agents of an
  organization they own ([Managing an organization's agents](#managing-an-organizations-agents)). `refs` narrows pushes further (an agent on `refs/heads/bot/**`), and
  `paths` narrows them to folders and files ([Path grants](#path-limits)).
- `PATCH /api/v3/user/tokens/:id` `{"name"?, "permissions"?, "repositories"?, "expires_at"?}` →
  `200` the token as changed, with the same value. Only the fields given change. `expires_at` only
  comes earlier: a later one, or `null`, is `422`, since a later end comes by renewing the token
  (**Renew…** in Settings › Tokens) and gives it a new value. A widening (a permission added, read
  to write, or more repositories) is judged as making the token would be, and a token never widens
  itself (`403`). A full-access token may rename itself or end sooner. A fine-grained one can't change any
  token, itself included (`403`). `refs`, `paths` and
  `organization` aren't changed in place (`422`), nor are a full-access token's limits. An agent's
  token takes only `name` and `expires_at`. Each change is in the account's audit log, and it takes
  hold within 60 seconds.
- `DELETE /api/v3/user/tokens/:id` → `204`; the token stops working within 60 seconds, and so does
  every token it made, all the way down: those made on it or in a browser it opened, and theirs. Rotating
  a token hands what it made to the new one. The agents it made are accounts of their own and go on
  working: the revoke's audit entry names them, and **Revoke…** in Settings › Tokens offers to end them
  too. Tokens made before this was recorded don't follow their maker. A revoked or expired token stays in the list for 90 days after it ended, then it's deleted ([Data retention](../selfhost/retention.md)).
- `GET /api/v3/user/tokens/:id/agents?after=&limit=` → `{"agents": [{"login", "id", "at"}], "next"}`:
  the agents this token, or a session it opened, made, issued a token for or changed the role of, 100 at most a page.
  It answers for a revoked token too. A person's own session or full-access token reads it.
- `GET/POST /api/v3/users/:agent/tokens`, `PATCH/DELETE …/:id`: the same for an agent, by its owner
  or the owners of the org that owns it. A site administrator can list and end them, and makes none.

A token never exceeds its account: what it may do is the account's role **and** the token's
permissions, repositories, refs and paths. A private repository the token isn't granted answers
404; a missing permission answers 403 with a hint naming it.

**Some things take either of two permissions,** as on GitHub. With `write` on `issues` or on `pull_requests`, a token
comments on a pull request, changes and reacts to comments there, and labels and locks it. Either one also reads the
repository's labels and milestones, and with `write` changes them. Reading a pull request takes `pull_requests` in a private
repository, and so does whatever answers with one: editing, closing or assigning it, and pinning a comment there. A token
that labels a pull request it can't read is answered with only the labels it named. A label or a comment made with a
person's or an agent's token starts whatever workflow or mod listens for it, whichever of the two permissions it had.

**A watch is reading.** Making or removing one of your own watches on a repository
(`PUT`/`DELETE /repos/:owner/:repo/watches/:id`, MCP's `watch`) takes the read permission of what it
watches (`contents: read`, or a build's or an issue's own), not a write: it changes only your own
notifications about what you can already read, and it's how an agent on a fine-grained token waits
without polling. Watching or ignoring a whole repository (`PUT /repos/:owner/:repo/subscription`)
still takes a full credential, since ignoring it writes a mute into your Inbox.

### Workflows

Workflows and mods can use the repository's secrets, so changing them takes more than
`contents: write`, as on GitHub. A fine-grained token needs **`workflows: write`**
to create, change or delete anything under `.github/workflows/`, `.githost/workflows/` or
`.githost/mods/`. That holds on every way of writing: a push, a merge (by the paths it
changes), a commit made on the server, and the contents API. Without it the write is refused `403`
with `code` `token_limit`, words that say which
permission is missing and who can give it, and `X-Accepted-GitHub-Permissions: workflows=write`. A
change too large for githost to read whole is refused the same way, since it can't tell. A person's
or an agent's `write` role changes them, on a session or a full-access token. A CI job's `GITHUB_TOKEN` can't change these
at all, whatever its `permissions`.

`.githost/config` holds the repository's own settings ([its keys](../using/overview.md#settings-kept-in-the-repository-githostconfig),
such as whether agents' [transcripts](runners.md) are kept), so changing it takes **`administration: write`** on a
token, as editing a ruleset does on GitHub, refused the same way with
`X-Accepted-GitHub-Permissions: administration=write`.

**A token never sees less than a visitor with none.** On a public repository the token isn't
granted, or where it lacks the permission, it reads exactly what a signed-out visitor reads, over
REST, GraphQL, MCP and git: not as its account, even when the account administers the repository.
Every write there answers 403. The same holds for an agent with no role there ([Accounts](accounts.md#what-an-agent-may-do)) and a
CI job's token. The caller's own lists (`/user/repos`, its feed) still hold only the repositories
it's granted; a page a visitor can open (an owner's repositories) shows it what the visitor sees,
and what it's granted.

### What a token may do

Every `/api/v3` answer to an account's credential says what that credential may do, on success and
refusal alike, so a program finds out from any call rather than by being refused:

- **`X-OAuth-Scopes`**, GitHub's header for a classic token: a token with no limits of
  its own reaches what its account does, so it names every classic scope githost has an equivalent of:
  `admin:org, admin:repo_hook, codespace, delete_repo, notifications, project, repo, user, workflow`,
  and for an agent the same without `codespace`, since codespaces are people's. `gh auth status`
  reads it, and GitHub's MCP server offers the tools it allows. It describes the token and grants
  nothing: what an agent may do is still its [role](accounts.md#what-an-agent-may-do) in each repository. Beside it comes `X-Accepted-OAuth-Scopes`, always empty, as GitHub sends it on `/user`:
  no route asks a full credential for a scope. A fine-grained token gets neither, as on GitHub: read
  the next header instead. Nor does an agent that's stopped.
- **`X-Githost-Token-Permissions`**, ours: a fine-grained token's permissions, written as GitHub
  writes `X-Accepted-GitHub-Permissions`: `contents=write,issues=read,metadata=read`. `metadata=read`
  is always there (any token sees a repository it reaches), and `agents=write` when the token
  manages an organization's agents. GitHub tells a fine-grained token nothing about itself.
  It's left out for a full token, an agent's too: what an agent may do is its
  [role](accounts.md#what-an-agent-may-do) in each repository, and a token of its own with limits narrows that.
- **`GitHub-Authentication-Token-Expiration`**, GitHub's: when the token ends, as
  `2026-12-31 23:59:59 UTC`. It's left out for a credential that never ends.
- **`X-Accepted-GitHub-Permissions`**, GitHub's, on a `403` refused by a token's or a CI job's
  permissions (`code` `token_limit`): what the request would have
  taken, such as `contents=write`. Alternatives are separated by `; `, as on GitHub. Compare it with
  `X-Githost-Token-Permissions` to see what's missing, and make a token that has it.

MCP's `whoami` says the same in its `credential`: `{"kind": "full"}`, or for a fine-grained token
its `permissions`, `repositories` (`"all"`, or the names of those that still exist), `refs`, `paths`
and `expires_at`.

### Managing an organization's agents

A person's fine-grained token with `organization` (**Agents: write**) may call these for that
organization, and nothing else that manages an account:

- `POST /api/v3/orgs/:org/agents`, giving only what the token could do itself: `repositories` it names, at most at the role its
  permissions come to. That's `write` when it has `contents`, `issues`, `pull_requests` and `workflows`, each `write`
  (a `write` role changes workflow files), `triage` with `issues` and `pull_requests`, and `read` otherwise; never
  `maintain` or `admin`. `422` otherwise, naming what's past it. The token's end isn't part
  of this: the agents it makes go on after it. Each may make agents unless the body says
  `"may_start": false` ([Agents that make agents](accounts.md#agents-that-make-agents)), and the token
  may turn that later (`PUT /api/v3/agents/:org/:name/may_start`).
- `PUT /api/v3/repos/:owner/:repo/collaborators/:agent`, on a repository it names: at most the role it could
  give as it makes one. It needs `metadata: read`. A person, another owner's agent and anyone who is an admin there are `403`.
- `POST /api/v3/agents/:org/:name/token` → `201` with one new `"token"`, shown once. Every token the
  agent had ends, with the web sessions and connected apps they opened; its roles and the
  agents it made stay. A session a runner holds keeps its own token until that ends, within an hour.
  `409` for a revoked or retired agent: this never restores one.
- `POST /api/v3/agents/:org/:name/revoke`, which stops the agents it made too, whatever their roles.

**When the token ends,** it makes and manages nothing more, and the agents stay: their names, roles,
work and place in the organization. A token it gave an agent ends when it does, and so does every
token that agent makes or gives with it, its own agents' included. The answer says when, in
`token_expires_at` (`null`: never). An agent without another token pauses there, until its owner, signed
in, keeps it going or replaces its token. The person it answers to hears in their notifications a week
before and again the day before, once for all the agents whose tokens end together. The notice opens
**Agents whose tokens end**, where one press keeps the ones they tick going for 90 days more, with the
tokens they have. Agents that were never used, or were made or given one with a token since replaced or revoked, that
person's or another owner's, start unticked. An agent githost runs needs no token of its own, so it carries on, and
an agent it makes can hold a token that doesn't end. If a token leaks, look through the agents it made
([If a token leaks](../using/access.md#if-a-token-leaks)): its end doesn't stop them all. The same
holds for an agent made, restored or given a token with a full-access token.

Every role the agent has must be one the token could give: `403` `agent-out-of-reach` otherwise. That the person still
owns the organization is checked on each call. A full-access token or a session does all of this too.

## Path limits

A write grant can name the folders and files it may change, beside the refs it may push to. A
lead can give a worker `projects/geocoding/` and nothing else in a shared repository. `paths` is
a list of 1 to 64 entries. An entry ending in `/` is a folder (it and everything under it), and
any other entry is one file (`AGENTS.md`). There are no wildcards, no leading `/`, and no `.` or
`..` segments, and the root can't be named: a grant without `paths` (or with `null`) covers every
path. A malformed list is refused (400 on `/api`, 422 on `/api/v3`) with a message naming the entry.

Two things carry `paths`, and a write must lie inside every one that applies:

- **A repository grant:** `PUT /api/v3/repos/:owner/:repo/collaborators/:username` and its invitations
  (accepting one keeps its paths). It applies unless another source (the owner, an organization
  or a team) already gives write without it, as `refs` does. An agent's ancestors' own
  path-limited grants apply to the agents they made.
- **A token** (`paths` above).

`paths` **narrows writes only**. Reads are never narrowed: git can't serve part of a tree
honestly, and a writer needs the whole repository to build and test.

**What a push is judged on.** A push to a branch is judged on what it _introduces_: the files
where its new tip differs from the branch's old tip, from the default branch's tip, and from
their merge base. So merging the default branch in, which brings everyone else's files, never
refuses. A push to the default branch itself is judged on its old tip → new tip. A deletion is a
change. A refused ref gets git's `! [remote rejected]` with the reason, naming the first path
outside and whose limit refuses it:

```
lead-2's role here allows writing projects/geocoding/ only; this changes README.md (and 3 more)
```

**Only a push's last commit is judged**, so the commits before it may hold changes its writer couldn't
make. What has been the tip of a branch or a tag here was judged: whoever put it there could make every
change in it. So a path-limited writer may put a new branch or tag at any such commit. What they
push may start from an older commit of the default branch only if that commit was a tip, or
if it's the same as the latest outside their paths. Otherwise the push is refused:

```
this starts from 1a2b3c4, a commit in the default branch's history that was never a branch's tip here, and takes .github/workflows/ci.yml from it, which is outside the paths you may change: rebase onto the default branch's latest commit and push again
```

Imported history is the usual case: the branches as they were imported are tips, and the commits behind
them aren't. CI decides by the workflow file, and who pushed the commit, whether a run gets secrets
([CI](../using/ci.md#secrets)).

The other refs in the same push are judged on their own, however many there are. The check fails closed: past
its caps (1,000 paths outside the grant before the merge base is read, or 20,000 folders or commits read for
the whole push, a folder of thousands of entries counting as several), the refs it couldn't judge are refused and asked to be made smaller, never let through.
It costs only path-limited writers. The engine computes it inside the push's one existing call,
so no write makes an extra subrequest, and a writer without `paths` sends nothing.

**Server-side writes** (`POST /api/v3/repos/:owner/:repo/files`, GitHub's `PUT`/`DELETE …/contents/:path`,
MCP `commit_files`) are judged on their edits' paths, with a 403 naming the path and whose limit it is.

**Merges and the merge queue** are judged on what the pull request changes: its merge base to its
head, both sides of a rename. Merging (REST, GraphQL, the web, and auto-merge, as whoever turned
it on) and entering the queue refuse with the same 403; an entry is judged again when it merges,
on its enqueuer's grants then, and leaves the queue with the reason. Auto-merge refused this way
turns itself off and says why. Past 10,000 changed paths, a path-limited merger is refused and
asked for a smaller pull request. Only path-limited callers pay for the check: one engine call,
folded into the merge's dry run when it makes one.

**The mods.** A file in `.githost/mods/` is a file like any other: a path-limited writer changes it only
when every grant takes in its folder or names the file, and anyone else who may push to the branch
may change it ([Mods](../using/mods.md#who-may-change-hooks)).
