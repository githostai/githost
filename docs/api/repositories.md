---
title: Repositories API
description: "Creating and administering repositories, branch protection, roles, and reading refs, the ref log, history and content."
order: 9
---

# Repositories API

## Repositories

These are GitHub's routes, in GitHub's shapes ([Creating repositories](v3.md#creating-repositories),
[Repositories](v3.md#repositories)):

| Route                                                     | Who, and what githost adds                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v3/user/repos`, `GET /api/v3/orgs/:org/repos`   | The repositories you read. Every one on the instance is `GET /api/admin/repos`                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /api/v3/user/repos`, `POST /api/v3/orgs/:org/repos` | Yourself; an organization's owners. `{name, private?, visibility?, description?}`                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET /api/v3/repos/:owner/:repo`                          | Readers; anyone for a public one, with or without credentials                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PATCH /api/v3/repos/:owner/:repo`                        | Repository administrators: name, visibility, default branch and the merge settings                                                                                                                                                                                                                                                                                                                                                                                                        |
| `GET`, `PUT /api/v3/repos/:owner/:repo/topics`            | Readers; repository administrators to set them. `{names}`, the whole list each time (`[]` clears them), each lowercased: letters, numbers and hyphens, from a letter or number, 50 at most, and 20 topics at most, else 422. They're in the repository's `topics`, and `topic:` in search finds every public repository with one                                                                                                                                                          |
| `DELETE /api/v3/repos/:owner/:repo`                       | Repository administrators. The repository answers 404 at once, and can be [restored for 90 days](#deleted-repositories). Until then it counts toward the plan's storage                                                                                                                                                                                                                                                                                                                   |
| `POST /api/v3/repos/:owner/:repo/transfer`                | Repository administrators, to their own account or an organization they own, signed in or with a full-access token (a fine-grained token gets 403). `{new_owner}`: 202 with the repository at its new owner, and its old address redirects. 409 while a workflow run is unfinished or when the new owner has a repository by its name. `new_name` other than its name is refused: rename it before or after. What stays behind is as in [Repositories](../using/repositories.md#settings) |

Acceptance repositories stay private.

**The default branch** is `main` until the first push. If the first branches to arrive don't include it,
the default becomes `master` if that's among them, otherwise the first one named. Later pushes never
change it. Setting it is an administrator's, so it stays `main` when:

- the pusher isn't a repository administrator, or is held to some branches or folders;
- a ref of that push was refused;
- a protection rule covers `main`. Rules name branches, and they don't follow the default;
- what arrived is only an agent's saved work, under `ended/`.

### Deleted repositories

A deleted repository is kept for 90 days. Until then it can be restored, its name stays held, and its
storage [counts](billing.md#plan-and-usage-plans-a-githost-extension). Then it's deleted for good. These routes are githost's own:

| Route                                                                               | Who, and what it does                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v3/user/deleted-repos`, `GET /api/v3/orgs/:org/deleted-repos`             | You; an organization's owners. Newest deletion first: `{id, name, full_name, created_at, deleted_at, restorable_until}`. Not a fine-grained token                                                                                                                                                                                                                      |
| `POST /api/v3/deleted-repos/:id/restore`, `POST /api/v3/repos/:owner/:repo/restore` | Its owner, an owner of its organization (for an agent's repository, the agent's owner), or whoever deleted it, an agent too, while they could still delete it. Anyone else gets 404, another administrator included. `{id, name, full_name}`. 409 for the few seconds a delete takes to settle, 403 with `plan_limit` when the plan has no room for another repository |
| `DELETE /api/v3/deleted-repos/:id`                                                  | Its owner, or an owner of its organization (for an agent's repository, the agent's owner), themselves: signed in or on their full-access token. 403 for an agent and a fine-grained token. 202, and nothing brings it back                                                                                                                                             |

A private repository's [private forks](../using/repositories.md#deleting-a-repository-that-has-forks) are deleted with it, come back with it, and go for good with it. Restoring such a fork while the repository it was forked from is deleted answers 409, type `parent-deleted`.

Settings › Repositories, yours or an organization's, restores them and deletes them for good: Delete for good… asks for the name typed, and only its owner, or an owner of its organization, may.

They go by `id`, from the list, because a deleted repository answers to no name. Restoring one takes the
name it was deleted under too, for whoever deleted a repository that isn't theirs, which no list shows them. After it's deleted for
good, nobody can read or restore it, its storage stops counting and its name is free within moments. Backups keep it for up to 30 more days.

### A team's role (the organization's owners)

`PUT /api/v3/orgs/:org/teams/:team_slug/repos/:owner/:repo` `{"permission"}` gives a team of the owning organization
a role, and `DELETE` takes it away. `404` if the organization has no such team.

`permission` is the caller's role in the five-role model (`read`, `triage`, `write`,
`maintain`, `admin`); `role` is the same in three coarser names (read and triage
are `reader`, write and maintain `writer`). `permissions` is the same as GitHub's object,
`{pull, triage, push, maintain, admin}`, each true at and below the caller's role.

### Who has access

A role, with limits on the branches (`refs`) and folders (`paths`) its pushes may change, is given
and taken with `PUT` and `DELETE /api/v3/repos/:owner/:repo/collaborators/:username`
([GitHub's API](v3.md)).

### Protected branches

Each protected pattern has a branch protection rule (below), written with
`PUT /api/v3/repos/:owner/:repo/branches/:branch/protection`, where `:branch` may be a pattern.

### Export: `/api/repos/:owner/:repo/export` (repository admins)

A whole repository, out in bounded pieces. `pnpm data export` drives these, and [Your data](../selfhost/data.md#whats-in-an-export) describes the format.

- `POST …/export` → `201` manifest: `{format, id, repo, deleted, exported_at, migrations, r2_layout, tables: [{name, columns, rows}], packs: [{key, r2, bytes, objects}], prefixes, not_exported}`. The repository's tables are snapshotted in one transaction, and the snapshot is kept for 30 minutes after its last read (of the manifest or a page), so a client that dies mid-export frees the repository by itself. `deleted` is `null`, except in a site administrator's export of a repository that was deleted and can still be undeleted: `{at, by, left_ms}`, when and by whom, and how long it had left. To anyone else that repository answers `404`.
- `GET …/export/:id/tables/:table?after=<n>` → `{columns, rows, next}`, at most 4 MiB of rows. Pass `next` as `after` until it's `null`.
- `GET …/export/:id/objects?prefix=<i>&cursor=` → `{objects: [{path, size}], cursor}`, the R2 objects under `prefixes[i]`, 1,000 at a time.
- `GET …/export/:id/object?path=<path>` → the bytes of a pack (`packs/{key}/…`) or an object.
- `GET …/export/:id/collaborators?after=<n>` → `{collaborators: [{login, role, refs, paths}], unnamed, next}`, and `GET …/export/:id/teams?after=<n>` → `{teams: [{slug, role}], next}`: who has access, at most 100 at a time, as it stands now rather than at the snapshot. Retired accounts are left out. `unnamed` holds the ids of accounts with no name here.
- `GET …/export/:id/shut-out?after=<n>` → `{agents: [login], unnamed, next}`: the agents shut out of the repository, paged the same way.
- `GET …/export/:id/invitations?after=<n>` → `{invitations: [{login, role, refs, paths, by, createdAt, expiresAt}], unnamed, next}`: the invitations to the repository that nobody has answered and that haven't lapsed, with who each is from, paged the same way. One is in `unnamed`, by whom it's to, when either side has no account here anymore.
- `GET …/export/:id/makers` → `{agents: [login], unnamed}`: the owner's agents that made the repository, which have a role on it for having made it.
- `DELETE …/export/:id` → `204`.
- Every JSON answer of an export carries `Content-Digest: sha-256=:<base64>:` ([RFC 9530](https://www.rfc-editor.org/rfc/rfc9530)), the SHA-256 of its body as sent, with `Cache-Control: no-transform` so nothing on the way recodes it. Check it before you parse: `pnpm data export` does, and asks for a page once more when it doesn't match. An object's bytes carry none; a pack checks itself.

### Issues, pull requests and releases copied from GitHub: `/api/repos/:owner/:repo/github-import`

What **Copy a project from GitHub** does with a repository just made, and **Copy from GitHub** in one that's here
([Coming from GitHub](../start/github.md#bring-a-project)).
Into an empty repository it brings the code first, then the rest.

- `POST …/github-import` `{repository, token?}` (administrators, and an agent in a repository it made; not with a token that has limits, nor a role held to some branches or folders) → `202`, the copy as `GET` answers it.
  `repository` is `owner/name` on github.com. A private repository needs a `token`. Without one,
  githost asks GitHub as its own app, whose requests every such copy shares. Posting again has a copy that stopped go on. `409` says why it can't begin (`type`: `has-issues`,
  `running`, `done`, `other-repository`), `422` what GitHub refused, and `503` that githost has asked GitHub for as much as it
  may for now (`github-limit`, and `message` says how long to wait), that it can't ask it (`github-down`), or that it needs
  a `token` (`github-alone`): a githost with no GitHub app of its own shares what GitHub answers with everybody at its
  internet address, so waiting may not help.
- `GET …/github-import` (whoever may read the issues and pull requests) → `{repository, state, by, startedAt, endedAt, list, waitUntil, stopped, came, missed, pulls, releases, reviewed, elsewhere, code?, onlyThere?}`,
  or `null` when nothing was copied. `state` is `running`, `stopped` or `done`; `came` and `missed` count
  things by kind; `waitUntil` is when it asks GitHub again. `pulls` is false for a copy made before pull
  requests came, and `releases` for one made before releases did, which posting again has go on for them; `reviewed` counts the pull requests whose reviews
  were read; `elsewhere` is up to 100 `{number, title}` of those still open on GitHub that didn't come. Times are milliseconds since 1970.
  `code` is there where the code came too: its `state` is `coming`, `here` or `missing`, `step` and `objects` say how far it is, and `here` what
  came. `onlyThere` is what GitHub has that no copy brings: `wiki` (`"unsure"` where githost couldn't see whether it has pages),
  `discussions` and `protectedBranches`, each left out where GitHub didn't say.
- `DELETE …/github-import` (administrators, and an agent that began it) → `200`, the copy stopped. What came stays.

In the API, someone whose words were copied is a `user` of type `Mannequin`, as GitHub's own importer has
them: `login` is `github.com/octocat`, which no account here can have, `html_url` their page there, and `id` is
theirs on GitHub, below zero. A copied pull request that came from a fork has no `head.repo`, and one whose
commits aren't here lists none in GraphQL, where its `files` are `null`.

### Imports: `/api/repos/:owner/:repo/imports` (writers)

A repository's history can arrive as an import: a git bundle (v2 or v3) or a pack,
uploaded in parts, then checked and applied like a push. The ref
updates go through the same rules, compare-and-swap and ref log as a push, credited to the caller.
[Imports](../using/repositories.md#imports) shows it end to end with `curl`.

- `POST …/imports` `{size}` → `201 {id, size, partSize, parts, direct}`. `size` is the upload's
  bytes, and counts against the owner's storage from now until the import is applied or goes: past
  the storage limit, `403`. An import that would make the repository
  [too large to open](../using/repositories.md#how-large-a-repository-can-be) is `422`, with the sizes. `partSize` is 64 MiB, and the upload is `parts` parts: each exactly
  `partSize`, the last what's left. `direct` is true when parts can go straight to storage.
- `GET …/imports/:id/parts/:n`, when `direct` → `{partNumber, method, bytes, url, expires}`: `PUT`
  the part's `bytes` bytes to `url`, with no credentials, before `expires` (an hour). The URL is
  signed for that length, and storage refuses any other. The response's `ETag` header is the part's
  `etag`. Without `direct`, `404`.
- `PUT …/imports/:id/parts/:n` with the bytes → `{partNumber, etag}`, through githost. This
  always works. `n` is 1 to `parts`, and a part of another length is `400`.
- `POST …/imports/:id/complete` `{parts: [{partNumber, etag}], updates?: [{ref, old?, new}]}` →
  `{results: [{ref, old, new, error}], messages}`: `200` when every update applied, `409` when any was
  refused (each refusal says why: a branch your limits don't cover, a protected branch, a stale
  `old`, a branch pointing at something other than a commit). Without `updates`, a bundle's own
  refs are the updates, and `old` defaults to the ref's current value. Imports update refs directly:
  for review, push to `refs/for/*` instead. `messages` is what git prints after a push of the same, a
  sentence each: how many files are kept in Git LFS, say. A pack the engine rejects (missing objects, say) is
  `422 import rejected: …`, and nothing is kept. A bundle may build on commits the repository has
  (`git bundle create rest.bundle main ^<commit>`): one it doesn't have is a `422` that names it. An import that holds a githost token is refused
  as a push is, and a live token is revoked: `messages` says where each one is, and where you can
  allow it. Then `complete` the same import again.

Each request makes a fixed number of subrequests, whatever the size; completing makes about 7.
An upload never completed is aborted a day after its start, and its size stops counting then. An
applied import's object is deleted ([Deploying](../selfhost/deploy.md)).

### Keys: `/api/repos/:owner/:repo/keys/:name`

A key is a credential for a service outside githost: a Cloudflare token or a package registry's, say.
You save it with the address it may go to, and you let agents use it. An agent never holds the key
itself. Its container holds a stand-in, and githost puts the real key in each request bound for that
address. These routes do by name what the repository's Keys page does, so a program can do it too.

A key for agents in several repositories is saved once, for a person or an organization: [Keys API](keys.md).

- `GET …/keys/:name`: the key. It never shows the value.
- `PUT …/keys/:name`: saves the key, or changes the one with that name. The body is
  `{value, where: {hosts, headers, calls}, about?}`. Each of `headers` is `{header, how}`, a header's name and how it carries the key: `bearer`, `basic` or `bare`. `calls` is required: name the calls it may go with, or
  send `null` for any call. Since any call is the widest choice, it has to be said, not left out. Instead of `value`, you can send `encrypted_value` and
  `key_id`, sealed to `GET /api/v3/repos/:owner/:repo/actions/secrets/public-key` the way `gh secret set`
  seals a secret. The answer is 201 for a new key and 200 for a change. A value that doesn't open with that key
  is a 422 and isn't kept. To send a key to a new host or header, include the value again.
- `DELETE …/keys/:name`: removes the key, and with it every agent's use.
- `PUT …/keys/:name/agents/:login`, `{until?, mayPassOn?}`: lets an agent use the key, until a time (in ms) or until
  you take it away. It may [pass it on](keys.md#passing-a-key-on-apikeysnameagentsagent) to agents below it, unless you
  send `mayPassOn: false`.
- `DELETE …/keys/:name/agents/:login`: takes that use away. The agent's next request with the key fails.
- `PUT …/keys/:name/workflows`, `{until?}`: lets the repository's workflows use the key. A job of any run
  githost trusts with the repository's secrets gets a stand-in for it: a run on a commit pushed here by someone
  who may write, on any branch, but never a pull request from a fork, nor a run that waited for approval. A
  key nobody gave to workflows reaches no job, whatever its workflow names; one given only to an agent stays
  that agent's. A saved key can be given to workflows in the same write with `workflows: true`. Answering an
  agent's ask never gives it. The key shows it as `workflows: {givenBy, givenAt, until, lastUsedAt}`, or null.
- `DELETE …/keys/:name/workflows`: takes it away from workflows. A running job's next request with it fails,
  and no job starts with it.
- `GET …/keys/:name/uses?after=`: who used the key and when, latest first, 100 rows a page. Each row covers
  one hour for one agent or CI job (`by`, with a job's `run: {id, number}`), one host and one call: the place's name for the call, or only the
  method. The path is never kept, since a path can carry a credential of its own. It counts what was `sent`
  and what was `refused`, with the last refusal's reason. Refused tries are in it too, including those by an
  agent nobody gave the key to. Rows are kept 90 days, and they go when the
  key is removed. The key itself, and each agent on it, also say when they were last used (`lastUsedAt`).

An agent that needs a key it hasn't been given asks for it, with the [MCP server](mcp.md)'s `ask_for_key` or here:

- `POST …/keys/asks`, `{name, where, why}`: any agent with a role in the repository can ask. An agent has one
  open ask per name, and asking again replaces it. An agent may have 3 asks waiting in a repository, and a
  repository at most 20. The ask reaches the people who may give it, in their Notifications (`subject.type`
  `KeyAsk`, `reason` `key_ask`), linking to its page here: the 2 nearest people the agent
  answers to, and whoever saved a key of that name, if a person did. Each is told only if they hold `secrets: write`
  here now. The answer is the ask with `reached`, the logins of those told: `[]` when nobody who answers
  for the agent may give it here, so ask in words where you work. Asked again while it's open, nobody is told
  again.
- `GET …/keys/asks`: the asks waiting, for anyone with `secrets: write`.
- `PUT …/keys/asks/:id`, `{value?, where?, until?, mayPassOn?}`: gives the agent what it asked for. With `value` (or
  `encrypted_value` and `key_id`), the key is saved at `where` and the agent is given it in the same write.
  `where` is required with a value. The ask's own place is only the agent's suggestion, and the person giving
  their key says where it goes. If a key with that name is already saved, leave `value` out, and it's given as it
  is. Either way the ask is over. If the value looks like a key for a service githost knows, going by how it
  begins, and none of `where`'s hosts are that service's, the answer is 422 `looks-elsewhere`, saying whose it
  looks like and where it would go. Send it again with `sure: true` if that's what you mean.
- `DELETE …/keys/asks/:id`, `{because?}`: declines the ask. `because` is one line the agent hears, at most 200
  characters.
- `GET …/keys/asks/:id`: one ask, `{ask, over, key}`. `over` is null while it waits, then `{at, by, given, because}`:
  the last 50 that ended are kept. `key` is the key of that name now, if there is one, and its `users` say whether the
  agent has it. `there` on each is what its machine said when it was given the key at work: `{at, notSet}`, with
  `notSet` null when the key is set.

Giving the agent a key of that name any other way answers its ask too. Declined, the agent hears who said no, and why
if they said. Given, it hears once the key is in its machine, or why it isn't there yet. Either wakes it if it's asleep.
The ask stands in Notifications for each person told until it's over, however often they look at it.

When an agent is retired or deleted, what it asked for is over too, wherever it asked: `over` is `{by, given: false}`,
with the agent's own id as `by`, and nobody has anything left to answer. An agent that's restored asks again.

When the repository changes hands, its asks end along with every use.

Every route needs `secrets: write` on the repository. Saving, changing and giving a key also need a person:
signed in to githost, or on a token of their own, whether that token names
`secrets: write` or has full access. Each is that person, and they answer for where they put it. An
agent's token carries authority someone delegated, so it can't do these three things. Nobody who delegates
work to an agent has chosen to let it hand their keys to others or send them somewhere new; an agent may
save a value it holds and give it below itself, as above. Taking a use away needs only `secrets: write`,
since it only makes things safer. Anyone else saving or giving answers 403 `sign-in-needed`.

### Kept tips (`…/archived-refs`)

Every tip a force push or a deletion replaces is kept for 90 days, hidden from git and the ref
lists. Anyone who can push the branch can put it back, and an administrator of the repository can
remove it for good sooner (`DELETE …/archived-refs?archive=`): [Kept tips](archived-refs.md).

### Branch protection (GitHub's shapes; under `/api/v3/repos/:owner/:name`)

- `GET|PUT|DELETE …/branches/{branch}/protection` (admins, or a token with `administration: write`, as on GitHub; maintain can't). `{branch}` may be
  a branch or a pattern (`release/*`, URL-encoded or not). GET returns the rule written for
  that exact pattern, else the most specific one that covers the branch, else `404 Branch not protected`.
  It's one rule, and others may hold the branch too: `GET …/rules/branches/{branch}` has them all. So after a DELETE a
  broader pattern's rule still holds what it covers.
  A rule that's off isn't answered here, and a PUT turns it on.
  PUT takes GitHub's body: `required_pull_request_reviews` (`required_approving_review_count`
  0–6, `dismiss_stale_reviews`, `require_last_push_approval`, `require_code_owner_reviews`,
  `bypass_pull_request_allowances.users|teams`),
  `required_status_checks` (`strict`, `contexts` and/or `checks: [{context, app_id}]`),
  `enforce_admins`, `required_linear_history`, `allow_force_pushes`, `allow_deletions`,
  `lock_branch`, `block_creations`, `required_conversation_resolution`. An absent field means null or false,
  but an absent `block_creations` leaves the pattern's as it is, so a tool that doesn't know it can't open
  what an owner closed. Send `false` to turn it off.
  `restrictions` must be null, `dismissal_restrictions` and the bypass list's `apps` empty, and
  `allow_fork_syncing` false or absent, or it's 422: limit who may push with a role's or a token's refs instead.
  So is what would hold nothing: a pattern no branch's name could match (`v[0-9]`: `*` and `**` are the only wildcards),
  and `required_linear_history` where the repository allows only merge commits. `bypass_pull_request_allowances.teams` names teams of the organization that
  owns the repository, by slug: each is kept by the organization's id for it, so a team deleted
  and made again under its name isn't on the list, and an unknown slug (or teams on a repository
  no organization owns) is 422. Membership is read when the rule is checked. A merge or a push
  asks the organization fresh, so whoever leaves the team stops bypassing at once. A team's maintainers
  decide who is on it, so naming a team here trusts them too. The response lists them as
  `{id, slug, name, html_url}`. PUT adds the pattern to `protected`; DELETE removes it (`204`). The response
  is GitHub's protection object plus `pattern`, `migrated`, `updated_by` and `updated_at`.
  Each change emits `branch_protection_rule.created|edited|deleted`.
- `GET …/rules/branches/{branch}` (anyone who can read): the rules that apply to a branch, as
  GitHub's rule objects (`pull_request`, `required_status_checks`, `non_fast_forward`,
  `creation` for `block_creations`, `deletion`, `required_linear_history`, `update` for a locked branch, and `required_conversation_resolution` where no pull request is asked for), each with its
  `pattern` and `ruleset_id`; `[]` if unprotected, or if its rules are off. Every rule that covers the branch counts, so a type
  may be there twice, once from each. Who may skip them isn't in it.
  Ask this before pushing.
- `GET /api/v3/repos/{owner}/{repo}/rulesets` and `…/rulesets/{id}` (anyone who can read):
  each protected pattern's rule as GitHub's repository ruleset, `active`, or `disabled` while it's off, targeting
  `refs/heads/<pattern>`, with the rule objects above (the list leaves out `conditions` and
  `rules`, as GitHub's does). Its id is stable for the pattern. `bypass_actors` (for those who
  may change the rule) lists the admin role where the rule doesn't hold administrators. The people and teams a rule names
  skip only some of it, where an actor on GitHub skips a whole ruleset, so they're in the `pull_request`
  rule's parameters, for the same readers.
- `POST …/rulesets`, `PUT …/rulesets/{id}` and `DELETE …/rulesets/{id}` (admins, as on GitHub)
  write the same rule the branch rule page and classic protection do: one mechanism, two views.
  Rules: `merge_queue`, `pull_request`, `required_status_checks`, `non_fast_forward`, `creation`, `deletion`,
  `update`, `required_linear_history` and `required_conversation_resolution`, on one `ref_name` include (`~DEFAULT_BRANCH`, `~ALL`, a
  name or a pattern), less up to 50 names and patterns in `exclude`. A ruleset on a pattern that's already protected adds its rules to that
  pattern's rule, so a workflow that requires a queue on the default branch keeps its checks. PUT
  changes what it names, `rules` replaced whole, and a new include moves the rule. `enforcement: "disabled"`
  turns the rule off and keeps the rest of it, `active` turns it on again, and leaving it out leaves it as it was.
  While it's off, any other rule that covers a branch still holds it. What the rule
  can't hold is `422`, never dropped: more than one include, an `exclude` that leaves nothing of it, `evaluate`,
  a `push` target, a rule's parameter githost doesn't have (named in the answer), one of
  `allowed_merge_methods` without the others, or a bypass actor other than the admin role
  (`RepositoryRole` 5) with `bypass_mode: "always"`.
  A ruleset reads back as it was written, `name` included (1 to 255 characters). A rule made elsewhere, or added to one
  that's there already, goes by its pattern until a PUT names it. `do_not_enforce_on_create: false` holds a new
  branch to the required checks too, as it does on GitHub. Without it, a new branch isn't held, and the rule says `true`.
  `required_conversation_resolution` is ours, for a rule that asks for resolved conversations and takes direct
  pushes; with a `pull_request` rule it's that one's `required_review_thread_resolution`. Each write is in the repository's audit log.
- **A required check's source** is GitHub's `app_id` on `checks` (`integration_id` in the
  `required_status_checks` rule of `GET …/rules/branches/{branch}`). `15368`, GitHub Actions'
  id, means githost's runner: only the check run githost's runner made for a workflow job of
  that name counts. Its `app.id` is 15368, it carries the job's run, and only the runner can
  change it. A check run or commit status posted through the API is _reported_: it is shown,
  with who posted it, and doesn't count. That includes a check run a workflow step posts with
  its `GITHUB_TOKEN`. `null` (or absent, or -1, or a name in the `contexts` list) means
  any source, the default for API callers. Any other id is 422. To require one agent's
  report, name a context only that agent posts. When only a report exists for a context whose
  rule wants 15368, the merge is blocked by `required_check_source`, whose hint names the
  context and its reporter. The merge queue applies the same rule to a group's checks. Use
  15368 for a check your workflow runs (`gate.yml`'s `gate`), so that nobody can post it.
- **Every rule that covers a branch holds it**, as GitHub's rulesets do. A change has to meet each: the most approvals any of
  them asks for, every required check, and a lock or a refused force push from any one. Each rule says for itself who goes
  past it, so being on one's bypass list, or an administrator it doesn't hold, is no way past another. A refusal names the
  rules it comes from when more than one covers the branch. A branch has at most 50 required checks, all its rules' together.
  An agent's own push that makes a save under `ended/`, or adds to it, is held only by a rule whose pattern starts with
  `ended/`, and never by required checks.
  A branch lands through a merge queue if any of its rules has one, with the settings of the most specific of those: no
  wildcards first, then more literal characters. A rule that refuses merge commits, and one whose queue lands by them, can't
  cover the same branch: the second is `422`.
- **Merges** (`PUT …/pulls/:n/merge`) follow the
  rule: approvals of the current head (or of any revision, when `dismiss_stale_reviews` is off;
  the last pusher's own approval doesn't count with `require_last_push_approval`), no
  outstanding change requests, every review conversation resolved when
  `required_conversation_resolution` (any revision, outdated threads too), required checks passing at the head, the head containing the
  base's tip when `strict`, and no
  `lock_branch`. `bypass_pull_request_allowances` users, and members of its teams, skip the
  review requirements (and may push directly);
  repository admins skip the whole of a rule, a lock included, when its `enforce_admins` is
  off (never a draft or conflicts). A method the repository leaves out, or a merge commit under
  `required_linear_history`, is `405`; turning on auto-merge with one is refused too. A refused merge is `405` with `merge_blockers`. `GET …/pulls/:n` shows the same as
  `merge_blockers: [{rule, reason, hint, scope: "pull"|"you"}]` (scope `you`: only the caller is
  blocked) and `mergeable_state`: `draft`, `dirty` (conflicts), `blocked`,
  `behind` (strict, head lacks the base tip), `unstable` (non-required checks failing),
  `clean` or `unknown`.
- **New branches** a rule covers: anyone who may push can create one, as on GitHub, and the rule holds
  from its first change on. `block_creations` refuses it, except to the bypass list (or an admin with
  `enforce_admins` off). Without it, the branch can start with commits nobody reviewed, and a workflow
  that runs on it (`on: push` with `branches: [release/*]`) runs their code, with the secrets
  [its run gets](../using/ci.md#secrets-and-forks). A new branch isn't held to the rule's required
  checks either, unless the rule says so (a ruleset's `do_not_enforce_on_create: false`): then it starts only
  from a commit that has passed them.
- **Pushes** to a branch under a rule: refused if it requires pull requests, unless the pusher is
  in its bypass list (or an admin with `enforce_admins` off); deletions need
  `allow_deletions`; `lock_branch` refuses everything; force pushes need `allow_force_pushes`;
  `required_linear_history` refuses merge commits. Those four hold the bypass list as anyone, and nobody but an
  admin with `enforce_admins` off gets past them. Bypass never widens a token's or an
  agent's ref scope. A bypass push is logged as one. A rule without `required_pull_request_reviews` allows direct
  pushes.

**Ref patterns** match full ref names. `*` matches within one path component, `**` across
components: `refs/heads/agents/alice/**`, `refs/heads/main`, `refs/tags/v*`. A short pattern
without `refs/` is taken as a branch: `main` = `refs/heads/main`.

### Roles and scoping

Every repository endpoint and git itself ask one function, `can(subject, repo, action, ref?)`,
with one table of what each action needs: roles are
`read < triage < write < maintain < admin`, and `reader` is `read` and `writer` is `write`. What each allows:

- **Outsider** (no role): every repo endpoint answers 404; git answers 403/404.
- **Reader**: reads everything in the repo; can open and comment on issues and pull requests, and review; cannot push,
  and their approval doesn't count toward a merge.
- **Writer**: also pushes. A writer with `refs` may only create, update or delete refs
  matching one of its patterns; refs outside are refused per ref (`[remote rejected] … (not
  permitted)`). Any writer may open pull requests (`refs/for/*`) against any branch.
- **Protected refs** (matching a `protected` pattern) are refused to every direct push,
  including admins'; they change only by merging a pull request, unless their branch protection
  rule says otherwise (bypass list, no pull request required; see "Branch protection").
  A rule's required checks hold a direct push as they hold a merge: the pushed commit has
  passed each (as the merge gate reads it), or the push is refused (`protected: required status
  check "test" is expected`, or `is failing`). Someone the rule lets past (its bypass list, a listed
  team, or an admin where admins aren't enforced) goes through, and the push says what it skipped,
  as GitHub's does ("Bypassed rule violations for refs/heads/main:"), with
  `required_status_checks` among the ref log's and audit log's `skipped`. They hold every other write to the
  branch alike: a commit made through the API or the website (a new commit, so nothing has passed on it),
  updating the branch, syncing a fork, and putting a kept tip back.
- **Approvals and merges**: a writer whose patterns permit the pull request's base, or an
  admin (or admin user), other than the pull request's author.

## Refs, log, history and content

### `GET /api/v3/repos/:owner/:repo/activity?ref=&actor=&activity_type=&time_period=&direction=&per_page=`

Every ref update, newest first, as GitHub's repository activities: `[{"id", "before", "after",
"ref", "timestamp", "activity_type", "actor", "reason"}]`. `activity_type` is `push`, `force_push`,
`branch_creation`, `branch_deletion`, `pr_merge` or `merge_queue_merge`. `actor` is the account that
made the update (for a merge, whoever merged; for the merge queue, whoever queued it or turned on
auto-merge; for a CI job's token, `github-actions[bot]`), whatever the commits claim. `reason`,
githost's own, says why the ref moved as the ref log records it: `push`, `merge`, `queue`, `review`,
`release`, `fork`, `github` (brought with a project copied from GitHub), `suggestion`, `restore`, or `bypass` for an update its branch protection would
have refused but for the actor's bypass.

`ref` keeps one ref's, `actor` (a login, or an agent's `owner/name`) what one account did,
`activity_type` one of the types above, and `time_period` the last `day`, `week`, `month`, `quarter`
or `year`. They're for newest first only. With any of the last three, a page looks through 1,000
updates, so it can be short, or empty, with more to follow. Follow `Link` for the rest.

### History and files

These are GitHub's routes, under `/api/v3/repos/:owner/:repo`, in GitHub's shapes
([the GitHub-shaped code API](code.md#github-shaped-code-api-apiv3)):

| Route                                      | What githost adds, and where it stops                                                                                                                 |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET …/commits?sha=&path=`                 | Newest first, each with `pushed_by` and `provenance`. A page past 500 commits is 422: follow `Link`                                                   |
| `GET …/commits/:ref`                       | One commit with its files: the first 300, with `total_files` and `files_truncated` when there are more                                                |
| `GET …/compare/:base...:head`              | At most 250 commits a page and 300 files; `counts_capped` past 100,000 commits. `head` may be a fork's branch: `owner:branch`, or `owner:repo:branch` |
| `GET …/branches`, `GET …/tags`             | By name, at most 100 a page                                                                                                                           |
| `GET …/contents/:path?ref=`                | A file up to 1 MiB as Base64, or its bytes up to 100 MB with `Accept: application/vnd.github.raw`; a directory's first 1,000 entries                  |
| `GET …/git/trees/:sha?recursive=1`         | A whole tree, up to 100,000 entries                                                                                                                   |
| `GET …/readme`, `GET …/readme/:dir`        | Rendered with `Accept: application/vnd.github.html`                                                                                                   |
| `GET …/tarball/:ref`, `GET …/zipball/:ref` | Up to 100,000 files and 1 GiB; past that, 413                                                                                                         |

Blame is [`GET …/blame/{path}`](code.md).
