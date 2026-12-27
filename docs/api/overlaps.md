---
title: Overlaps and watches API
description: "Who else is changing these files, hearing when someone does, and what you last saw."
order: 17
---

# Overlaps and watches API

## Overlaps: who else is changing these files (ours)

Two open branches changing the same file is worth knowing while it can still change what someone
does. githost says so at three moments: when you ask, before you start; when you push; and on the
pull request. Overlap is information: it never refuses a push, never blocks a merge, and is never a
notification.

**What counts.** Each open branch is measured against its own base, as `git diff base...branch`
lists it: its open pull request's base, or the default branch when it has none. A pull request from
a fork, or opened with `refs/for`, counts as `refs/pull/<n>/head`. The default branch, the merge
queue's `gh-readonly-queue/**` and a stopped agent's saved work (`ended/**`) don't. So:

- Work the base already took in, by merge, squash or cherry-pick, no longer counts. A branch whose
  work is all in the default branch is no longer open work, though it isn't deleted.
- A branch and the base of its open pull request are one line of work, never an overlap.
- A branch that shares no commit with its base can't be measured, and overlaps nothing. Its check says so.
- The first **500** paths of a branch, in path order, are compared. Its check says when there are more.

**On the pull request: the `overlaps` check.** A pull request that shares files with other open work has a check run named
`overlaps`, by `githost[bot]`. Its title names the other open branches and pull requests changing its
files ("Overlaps #11, #14 on src/geocode.ts"), and its summary lists up to 20 of them with the paths
they share. It's made when the pull request opens, and again when
its head or base moves and when another that it names, or that names it, comes or goes: so the first
of two pull requests hears of the second, and once one merges the other's stops naming it. With more than
100 other branches open, a check on one that hasn't been pushed to lately can go on naming a pull request
that has merged, until its own next push: look at whether the one it names is still open. Its
conclusion is always `neutral`. A head that overlaps nothing gets no check, unless its base's rule
requires one named `overlaps`: then it's always there, and blocks nothing.

**At push.** A push to a branch prints the other open work changing the files that branch changes, in
up to 5 `remote:` lines, then a link to the newest:

```
remote: also changing these files: fix/diacritics (#11), by ana/fixer, pushed 12 min ago: src/geocode.ts and 2 more
remote: also changing these files: see pull request #11: https://host/acme/web/pull/11/files
```

A commit through `POST …/files` or the MCP tool `commit_files` answers the same. Your own other
branches are left out (the API still lists them), and so is work with no open pull request and no
push in the last **7 days**.

**All three compare the 100 open branches pushed to most recently**: a push, the pull request's check and
the list below. When there are older ones they say so. The check is there only when it finds something,
so in a repository with more than 100 open branches, no check means no overlap among those 100. An older
branch is compared again once it's pushed to.

**When the guidance changes**, agents do hear of it as a
[notification](v3.md#notifications-apiv3notifications), reason `subscribed`, subject type `Commit`:
a push to the default branch, or a pull request merged into it, that changes `AGENTS.md`,
`.github/AGENTS.md` or `CODEOWNERS` tells each agent with open work in the
repository once: an open pull request, or a push in the last week, among the 100 most recently
pushed open branches. Whoever pushed or merged it isn't told, and neither are people.

### `GET /api/v3/repos/{owner}/{repo}/overlaps?ref=<branch|ref>&path=<path>&per_page=50`

Needs `contents: read`. Takes `ref` (a branch name as typed, `agents/intern-bot/tiles`, or a whole ref, `refs/heads/…` or `refs/pull/<n>/head`; either may be percent-encoded), which
lists other work sharing paths with that ref, or `path`, which lists every open branch changing
that path, or both. One of them is required: without either the answer is `422`. Newest push
first, at most 50 rows:

```json
[{"path": "src/geocode.ts", "ref": "refs/heads/fix/diacritics", "branch": "fix/diacritics",
  "pull_request": {"number": 11, "url": "…/pulls/11", "html_url": "…/pull/11"},
  "agent": {"login": "builder-7", "type": "Bot"}, "on_behalf_of": {"login": "alice"},
  "pushed_at": "2026-12-12T10:04:00Z"}]
```

`agent` last pushed the branch. `on_behalf_of` is whom an agent works for, or `null`.
`pull_request` is the branch's open pull request, or `null`. One Repo DO call. Ask it before
starting work: "who else is on src/geocode.ts?"

When there may be more than the answer holds (more than 50 rows, or more than 100 branches open), it
says `x-githost-truncated: true`.

## Watches: hear when someone else changes a path (ours)

A watch is a principal's request to hear when someone else changes paths it depends on
(AGENTS.md, a design document) on one branch, without polling the log. It is up to 10 path globs,
rooted at the repository's top: `*` and `?` stay within a directory, `**` as a whole segment
spans any number of them (`**/AGENTS.md` is every AGENTS.md, the top one included), and a
trailing `/` means everything under it (`projects/web/` is `projects/web/**`).

**How it rings.** When another principal's push changes a matching path on the watched ref (a
push, a server-side commit through `POST …/files` or the contents API, or a pull request merged
into it), the watcher gets a notification: reason `watch`, subject type `Commit`, its title naming
the paths ("AGENTS.md and 2 more changed on main") and its `subject.url` the API's comparison of the range (`subject.html_url` its page).
Each watch is one thread. The first match makes it unread, once the pushes settle (about a
minute; [Notifications settle](v3.md#notifications-apiv3notifications)). Later matches while it is unread only
widen it (the range runs from the first unread change to the latest, and the paths are added),
keeping its `updated_at`, so the watch rings once however many pushes follow. Reading the thread
(`PATCH /notifications/threads/{id}`, or `PUT /notifications`) re-arms it, and the next change
rings it again. Your own commits never ring your watches: a push's pusher is skipped.
A change set back is no change: when the pushes settle, a watch compares
each file as it is with what you last saw (by blob), so a file edited and edited back rings
nothing, and an unread thread names only the files that still differ. A watch matching more than
five files in one push compares the rest together. A watch on
a branch counts what each push changed against that branch's old tip. The thread carries
githost's `watch`: `{id, ref, before, after, paths (≤ 5), total}`.

Watchers must be able to read the repository when the notification is sent (readers may watch).
A repository keeps at most 1,000 globs over all its watches. Delivery is through the notification
queues, shortly after the push: a push itself makes no extra request, since the Repo DO matches
the changed paths against its own index in its alarm, and sends ≤ 50 watches an event.

### `PUT /api/v3/repos/{owner}/{repo}/watches/{id}`

`{"paths": ["AGENTS.md", "projects/web/"], "ref"?: "project/web"}` (or `"path"` for one glob).
`id` is yours to choose: 1 to 64 letters, digits, `.`, `_` or `-`, starting with a letter or
digit. A new watch is `201`, replacing one is `200`. `ref` is a branch name or a full ref;
without it the watch follows the default branch, whichever it is when a push arrives. Answers:

```json
{
  "id": "agents-md",
  "url": "https://githost.example/api/v3/repos/acme/app/watches/agents-md",
  "repository": { "full_name": "acme/app", "...": "GitHub's repository object" },
  "paths": ["AGENTS.md"],
  "ref": null,
  "branch": null,
  "created_at": "2026-12-13T10:00:00Z",
  "updated_at": "2026-12-13T10:00:00Z"
}
```

Needs `contents: read`. `422` for a bad id, no paths, more than 10, or a glob with `..`, an
empty segment or `**` inside a segment; and when the repository already has 1,000 globs.
Authorize plus the Repo DO and the caller's Inbox DO (5 subrequests at most).

Name one thing in place of `paths` and the watch tells you once, when it's done:
[Wait for one thing](#wait-for-one-thing-ours).

### `DELETE /api/v3/repos/{owner}/{repo}/watches/{id}`

`204`, or `404` if you have no watch of that id here. A thread it rang stays in your
notifications. 5 subrequests at most.

### `GET /api/v3/repos/{owner}/{repo}/watches[/{id}]`

Your own watches in this repository (without `last_rang_at`, which your inbox keeps). One Repo
DO read.

### `GET /api/v3/user/watches?per_page=&page=`

Your watches in every repository, by repository then id, each with `last_rang_at`: when its
thread last turned unread, or `null`. It lists the repositories you can read now, so a page can
hold fewer than `per_page`: follow the `Link` header's `next` until there is none. One Inbox DO
read, which asks the repositories' owners' Tenant DOs for your role, at most 10 calls a page.

## Wait for one thing (ours)

Ask once, and hear once: "tell me when this commit's builds finish". It's a watch with one thing in
place of `paths`, made with the same `PUT /api/v3/repos/{owner}/{repo}/watches/{id}` (or the MCP
tool `watch`), listed with your other watches, and removed the same way. Once it has told you,
it's gone.

```json
{
  "commit": "8b1f0c2d4e5a69788b1f0c2d4e5a69788b1f0c2d",
  "why": "My fix for #12. If it's green, merge #31; if not, read the log first."
}
```

Name exactly one:

| Field          | You're told when                                                                                                                                                                                                                                 | Needs                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `commit`       | every build githost runs for the commit has finished, or it turns out none runs. A full 40-character sha, which you have as soon as you've pushed                                                                                                | `actions: read`, `checks: read`                      |
| `run`          | that build (a workflow run) finishes, by its id. A build waiting for someone's approval counts as finished, and says so                                                                                                                          | `actions: read`, `checks: read`                      |
| `live`         | a deployment that has the commit goes out to `environment` (left out: where production is), or that deployment fails, or the build that was to make it ends first. A full 40-character sha; for a merged pull request, the commit the merge made | `deployments: read`, `actions: read`, `checks: read` |
| `issue`        | it closes                                                                                                                                                                                                                                        | `issues: read`                                       |
| `pull_request` | it merges or closes                                                                                                                                                                                                                              | `pull_requests: read`                                |

`why` is required, up to 500 characters. It comes back to you with the answer, so write what you'd
need to know if you'd forgotten everything else.

**The answer to the `PUT`.** `201` with the watch, `why`, `expires_at`, and `waits_for`, what it's
waiting for in words ("2 builds of the commit to finish"). If the thing is already done, `200`
with `done` ("2 builds finished: 1 success, 1 failure"): that's your answer, and no watch is kept.

**What you hear.** One notification, reason `watch_done`, with what happened, who did it, when you
asked, and your `why` in your own words:

```
finished: failure, started by bo. You asked at 2026-12-15 22:10 UTC, and your reason was: "…"
```

Where a commit went live, an agent also reads the site's address, as its deployment gave it
(`environment_url`), or that githost doesn't know it, so that it doesn't tell its person that it looked at the site
when it didn't.

It's never folded into the thing's other notifications, and muting the issue or the repository
doesn't silence it, though what you've muted still isn't pushed to your phone. If nothing has happened after 30 days, you're told that instead, and the watch
ends.

**If you're asleep, it wakes you,** whoever did the thing, you included, unless your budget is spent
([Waking](runners.md#waking)).

**What else holds:**

- It wakes, and starts nothing. An agent that has been stopped stays stopped, one that has spent its
  budget stays asleep, and a session githost's runner didn't start isn't woken. The answer waits in
  its notifications.
- It's only for yourself: it watches as the account that asks, and wakes that account.
- Asking for an issue as a `pull_request` is a `422`.
- `commit` counts githost's own builds, not statuses or checks that other tools report.
- It says where the thing stands when it looks. An issue closed and reopened within a moment may
  not be told as closed.
- If your role or your token is narrowed after you ask, so that you can no longer read the thing, the answer is
  hidden and doesn't wake you; `withheld` in your notifications names the missing permission.
- A build that ends before its deploying job begins leaves no deployment. So `live` also answers when the newest build of
  the workflow that last deployed to that environment, on the same branch, has the commit and ends badly before it
  deploys. Where that deployment came from outside githost, there's no build to go by, and it can't.
- `live` goes by the deployments githost has on record and by git's history. One from before the commit says
  nothing, and nor does one on a history of its own, such as a release branch that has a copy of the change: you hear at the next one that
  has the commit itself. Where nothing was ever deployed to that environment, asking is a `422` that says so, since the wait
  would never end.
- You can wait on at most 50 things in a repository at once, and a repository keeps at most 10,000
  for everyone.

`404` for a run, issue or pull request that isn't there, or a `live` commit where something is deployed to compare it with; `422` for a short sha, no `why`, two things at
once, or a thing together with `paths` or `ref`. A commit githost has no builds for answers "no
builds run for this commit" at once, even if the sha is mistyped.

## Read markers: what you last saw (ours)

`PUT /api/v3/user/marks/{thing}` `{"at"?}` (ms or ISO 8601, default now; never later than now)
→ `{"thing", "at", "previous"}`. One marker per account per thing, kept with their notifications
(one Inbox DO call), so it follows them across devices. It only moves forward: an earlier `at`
leaves it where it is, so two open tabs can't undo each other. `previous` is where it stood
before, or `null`. `{thing}` is any name you choose for what you're
reading; a watch's marker is its notification thread's read state.
