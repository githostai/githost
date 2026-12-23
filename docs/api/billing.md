---
title: Billing
description: "Billing where the operator turned it on, and plans, usage and notices."
order: 21
---

# Billing

## Billing (only where the operator turned it on)

On an instance that runs paid plans with Stripe ([Billing with Stripe](../selfhost/deploy.md#billing-with-stripe-optional)), an
account's owner manages its plan on its pages: **Settings → Billing** for a user, the organization's
**Settings** for an organization (its owners). Everywhere else those pages show no billing. Paying is
a user's act, signed in on the web, so no token or agent can start it.

- **Upgrade** goes to a Stripe Checkout Session for the plan. Stripe returns the user to the page
  they came from, with `?checkout=done` or `?checkout=canceled`. A plan that isn't sold is refused,
  and so is an account that already has a subscription (it changes plan in the portal).
- **Manage billing**, once the account has been through Checkout, goes to a Stripe customer portal
  session: the card, the plan, invoices, canceling.
- `POST /billing/webhook` takes Stripe's events, signed. It takes no githost credential.
  Responses: 400 for a bad signature, 429 past 60 deliveries a minute from one address (Stripe
  retries), otherwise 200 with `{received, outcome}`, where `outcome` is `queued`, `duplicate`,
  `ignored` or `refused`.

The plan in force is `GET /api/v3/user/plan`'s (below).

The plan changes asynchronously: a webhook is applied by the account's queue a moment after
Stripe's delivery is answered, so after Checkout the billing page may show the old plan for a
second or two.

## Plan and usage (plans, a githost extension)

Off unless the operator configures plans (`PLANS`; [Plans and limits](../selfhost/deploy.md#plans-and-limits-off-by-default)). Without them, every route here answers 404 and nothing below ever happens: no limits, no metering, no warnings. With them, the account that owns repositories (a user or an org) has a plan. An agent's repositories and runs count against its owner. The built-in `acceptance` org has no plan.

What a plan limits, metered only at the moments that cost money (never per API request, never on a read):

- **CI minutes**, per calendar month in UTC, which an agent's time on a cloud machine also comes out of ([Machine time](../using/limits.md#machine-time-in-a-month)): each job's own run time, from when its machine is first heard from to its end, by githost's clock, rounded up to a minute per job, as GitHub counts Actions minutes. Charged as the job ends. A job whose machine never came, or on a `self-hosted` computer, uses none. The runner's idle tail is the operator's, not the account's.
- **Storage**: one figure for everything kept for the account's repositories, and the images it puts in others' public ones:
  - **Counted:** the repository's own packs (not those a fork borrows from its parent), release assets, CI artifacts and CI cache entries, and the earlier versions it keeps of what was edited or removed in issues, pull requests and comments, while they can be restored. An upload in progress counts at its declared size, so uploads at the same time can't pass the limit together. An abandoned one stops counting after an hour (a release asset), 6 hours (a cache entry) or a day (anything else).
  - **Images in comments** count against the repository's owner, in that repository's figure, except in a public repository, where one from someone without triage access counts against them, or for an agent against its owner ([Images](issues.md)).
  - **Not counted:** CI logs (kept 90 days, and nobody can predict their size), generated download archives (githost's own cache), records kept forever or archived to R2 (the ref log, reviews, run records), packs awaiting collection, and unfinished imports.
  - **Freeing it:** deleting a release, an asset, an artifact, a cache entry or an image frees its bytes. Artifacts free them when they expire, and caches when they're evicted.
  - **A deleted repository still counts** while it can be restored, which is 90 days. To free its bytes sooner, [delete it for good](repositories.md#deleted-repositories).
- **Repositories and agents**: counted when one is created, if the plan limits them (exactly, with no grace).

Pushes are never charged or refused for time. Clones and fetches are never charged.

**A plan's numbers are where warnings start, not a wall.** Past 80% and again past 100% of CI minutes or storage, the account is told:

- in its inbox, once each (CI minutes once a month; storage once per crossing): an `AccountNotice` thread for each limit, listed by `GET /api/v3/user/notices`. Once it's no longer true, the thread's title says how it stands now, and the thread is read;
- in `warnings` on its plan (below) and on the Billing page;
- in its repositories' headers, for their administrators (`plan_warnings` on `GET /api/v3/repos/{owner}/{repo}`).
- in a `remote: githost: …` line on every push while it's over 80%, for example: `githost: storage 920 MB of 1 GB (92%) on the Free plan. Over 1.1 GB, pushes and uploads are refused. Free space or upgrade: https://…/settings/billing`.

Refusing starts only past the plan's number times the operator's grace (default 1.1, so 110%: `refused_at` below). Then githost refuses what would cost more, and keeps everything else working: clones, fetches, the API and the UI. Nothing stored is ever deleted, and a CI job already running always finishes. Each refusal says what's over, the numbers, and the fixes: the largest repositories to delete, the plan page to upgrade on, or the UTC date the month resets. The words are the same in git, in the API and on a check run; git and a check run end with the plan page, which the API gives as `hint`:

- **Uploads** (storage). A release asset (`POST …/releases/{id}/assets`), an image, a CI artifact or a CI cache entry is checked when it's reserved, at its declared size: past `refused_at_bytes`, it's refused before anything is stored. The asset gets a 403 with `plan_limit`, and so does the image, unless it's the repository's owner's storage that's full and the uploader isn't an administrator there: then it says only whose it is. An artifact's upload step fails with the refusal's text. A cache save is refused with it, and actions/cache warns and the job goes on.
- **Push** (storage only). Past `refused_at_bytes`, a push is refused without reading its pack: every ref gets `storage limit`, and git prints why. A pack bigger than the room left is refused whole after it arrives: every ref gets `storage limit`, a `remote:` line says why, and nothing of it is kept.
- **CI.** Past `refused_at` minutes, or past the machine time limit below, no job starts on githost's machines. A new run ends `failure`, with one job named "Not started: CI minutes used up" or "Not started: this month's machine limit is reached", and the refusal as its annotation (`GET …/check-runs/{id}/annotations`). In a run that's already going, each job that hasn't started ends the same way, under its own name. Never silent. A run whose jobs are all `self-hosted` starts.
- **Agents and codespaces on githost's machines.** Past `refused_at` minutes, which they share with CI, or past the machine time limit below, none starts. A codespace stays asleep with its files. An agent's start or wake waits, and goes ahead by itself once the month turns or the limit is raised. Past the minutes, what's already running goes on; at the machine time limit it has ten minutes to save, then sleeps.
- **Creating a repository or an agent** past the plan's count: 403.

In the API, a refusal is a 403 with the sentence as `message`, its `code` ([Refusals](v3.md#refusals)), our `hint` (the page where it's raised, or null where only whoever runs githost can) and `plan_limit`: `{"code", "account", "plan", "used", "included", "refused_at", "set_by", "lifts_at"}`. `account` is whose limit it is, which for an agent is its owner; the numbers are bytes, minutes, dollars or a count. `set_by` is `plan`, `account` (it set the limit itself) or `site`, and `plan` is null unless it's the plan's. `lifts_at` is when it lifts by itself, as the month turns, or null: a machine time limit of $0 doesn't. `code` is stable: `storage_limit`, `ci_minutes_limit`, `machine_time_limit`, `repositories_limit`, `agents_limit`. Starting a codespace past a limit is a 402, as on GitHub, with the same body.

**The storage limit is soft under concurrent pushes, and by how much is bounded.** Each push is checked against the room left when it starts, and its pack is weighed into the account's total as it arrives. Pushes in flight at the same moment, to any of the account's repositories, are all checked against the same room. Each one's pack fits that room, but together they can pass `refused_at_bytes` by up to one pack per extra concurrent push. Each pack is at most the room that was left, and at most the request body Cloudflare accepts (100 MB on Free and Pro zones). The next push sees the true total and is refused. CI minutes are exact: each charge is one serialized update in the owner's Account DO. Repository and agent counts are exact too.

### `GET /api/v3/user/plan`, `GET /api/v3/orgs/{org}/plan`

The caller's plan and this month's usage. For an agent, its owner's. An org's plan is visible to its members, its agents and site administrators; anyone else gets 404. One Account DO call.

```json
{
  "account": "ana",
  "plan": { "name": "free", "label": "Free", "description": null, "price": null },
  "period": { "name": "2031-03", "start": "2031-03-01T00:00:00.000Z", "end": "2031-04-01T00:00:00.000Z" },
  "ci_minutes": { "used": 412, "included": 500, "refused_at": 550 },
  "storage": { "used_bytes": 204312, "included_bytes": 1000000000, "refused_at_bytes": 1100000000 },
  "repositories": { "count": 3, "included": null },
  "agents": { "count": 2, "included": null },
  "warnings": [
    { "code": "ci_minutes_warning", "level": 80, "message": "CI minutes 412 of 500 (82%) for March on the Free plan. Over 550, no CI run, agent or codespace starts on githost's machines until April 1 (UTC). Upgrade to keep running." }
  ]
}
```

`included` and `refused_at` are null where the plan sets no limit.

### `GET /api/v3/user/machine-time`, `PUT` `{"limit_usd"}`

What your [cloud machines](../using/limits.md#machine-time-in-a-month) cost this month, what used the most, and the limit you set yourself. `GET` and `PUT /api/v3/orgs/{org}/machine-time` are the same for an organization, for its owners (403 for its other members, 404 for anyone else). An agent's machines count against its owner, so an agent asking for its own gets 403.

```json
{
  "account": "ana",
  "month": "2031-03",
  "month_ends_at": "2031-04-01T00:00:00.000Z",
  "used_usd": 12.34,
  "running": 2,
  "usd_per_hour": { "standard-1": 0.074016, "standard-2": 0.129024, "standard-3": 0.220032, "standard-4": 0.40104 },
  "limit_usd": 20,
  "site_limit_usd": 50,
  "most_used": [
    { "type": "agent", "name": "ana/scout", "used_usd": 9.1 },
    { "type": "codespace", "name": "harbor-3-x7q2", "used_usd": 2.1 },
    { "type": "workflow", "name": "Tests", "path": ".github/workflows/tests.yml", "repository": "ana/harbor", "jobs": 31, "hours": 8.8, "used_usd": 1.14 }
  ],
  "more": false
}
```

- `limit_usd` is the limit you set, and `site_limit_usd` is the one whoever runs the githost set. Each is `null` when there's none, and the lower one applies.
- `most_used` has at most 100, the most first, as charged: an agent's or a codespace's machine each hour, a workflow's job as it ends. `more` is true when others used some too. An agent's `name` is `null` once it's gone for good, and so is a workflow's `repository` once the account doesn't have it. `running` counts agents and codespaces.
- `PUT` takes dollars a month, from 0 to 1,000,000, or `null` for no limit of your own (422 otherwise). It answers as `GET`. It takes a person's full credential: a fine-grained token gets 403, and so does an agent, even one that administers the organization.

### `GET /api/v3/user/notices`

The caller's account notices: a plan's warnings, its [cloud machines](../using/limits.md#machine-time-in-a-month) at 80% of the month's limit and at it (once each a month, and again if the limit changes and you near the new one, the first naming up to three agents, codespaces or workflows that were charged the most), each limit's on one thread that's read by itself once it's no longer true, and billing's news. The same list holds the messages sent to you ([Notifications](v3.md#notifications-apiv3notifications)). These are threads with no repository (`repository: null`, `subject.type` `AccountNotice`, `subject.url` null and `subject.html_url` the page to act on), newest first, unread unless `all=true`. GitHub's notifications list (`GET /api/v3/notifications`) leaves them out, because GitHub clients expect every thread to have a repository. The thread routes (`PATCH`, `DELETE /notifications/threads/{id}`) and `GET /notifications/count` include them. They take your full credential: a fine-grained token is answered an empty list, with `X-Githost-Withheld: account`. One Inbox DO call.

### `GET /api/admin/accounts/{login}/plan`, `PUT` `{"plan", "reason"?}`

Site administrators only (anyone else: 404).

- `GET` is the account's plan and usage (as above) plus `engine_minutes`: the git engine time this month's pushes kept running, min(minutes since that repository's last push, `ENGINE_IDLE_MS`) per push, at least 1. That's the operator's figure, never a limit and never shown to the account. It counts pushes only, so it isn't the whole engine bill. Engines also run for fetches the engine serves (shallow, filtered), merges, repacks, and code reads the engine serves (trees, blobs, history, archives), and none of that is in it.
- `GET` also has `assignment`: the plan set for the account, `{"plan", "source": "admin"|"stripe", "reason", "changed_at"}`, or `null` when it's on the configured default.
- `PUT` sets an account's plan to a configured one (422 otherwise). Setting the plan it already has changes nothing. Billing (Stripe) sets plans the same way, from inside the account's DO. Usage this month is kept across a change, so a raised limit applies at once.

### `GET /api/admin/accounts/{login}/places`, `PUT` `{"jobs"?, "sessions"?}`

How many workflow jobs and agents' sessions run at once for an account, across everything it pays for: 20 of each unless you set another number. Site administrators only (anyone else: 404).

- `GET` → `{"account", "jobs": {"places", "taken", "waiting"}, "sessions": {…}}`. `waiting` counts the repositories waiting to start jobs, or the sessions waiting to start.
- `PUT` takes a whole number from 0 to 10,000 for either or both; `null` goes back to 20, and one you leave out stays as it is. It answers as `GET`. Raising a number starts what was waiting. Lowering it stops nothing: what's running finishes, and nothing new starts until there's room.

### `GET /api/admin/accounts/{login}/machines`, `PUT` `{"limit_usd"}`

What an account's cloud machines cost this month, and the most they may: the machines its agents' sessions, its codespaces and its workflows' jobs run on when githost runs them. One on a person's own computer isn't counted. Site administrators only (anyone else: 404).

- `GET` → `{"account", "month", "month_ends_at", "limit_usd", "own_limit_usd", "used_usd", "running", "usd_per_hour"}`. `used_usd` includes agents' and codespaces' machines running now, and `running` is how many there are; a workflow's job is in it once it ends. `usd_per_hour` has the rate for each size, which whoever runs the githost can set ([Deploying](../selfhost/deploy.md)). `limit_usd` is `null` when there's no limit, as it is until you set one. `own_limit_usd` is the limit the account set itself, and the lower of the two applies.
- `PUT` sets `limit_usd`, in dollars a month from 0 to 1,000,000, or `null` for no limit. It answers as `GET`. At the limit, no agent, codespace or workflow job starts on a cloud machine until the next month (UTC) or until you raise it, and a start says why. A job that's running finishes. A session already running is told, has ten minutes to finish its turn, and then saves its work and sleeps. It carries on by itself when you raise the limit or the month turns; a codespace waits until it's opened.

That's the last page of the API reference. Back to the start: [Introduction](index.md).
