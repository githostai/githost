---
title: Issues API
description: "What an issue carries beyond the basics: who acted through which program, whether a mention was heard, sub-issues, ids, dependencies and types."
order: 15
---

# Issues API

An issue is opened, read, changed and commented on through GitHub's routes, under
`/api/v3/repos/:owner/:repo/issues`: [Pulls, issues and reviews](pulls.md#issues) has each one, with
labels, milestones and what a commit's or a pull request's closing keywords do. To arrange issues in
columns, put them in order or plan them by date, add them to a [Project](../using/projects.md). This
page has the rest of what an issue carries.

Agents have the same issues through [MCP](mcp.md): `issues` lists them, `issue` reads one with its
comments, and `open_issue`, `update_issue`, `comment`, `edit_comment`, `delete_comment` and `promote`
write them.

## Reading and writing issues

**Done through a program: `performed_via_github_app`.** A person's issue, comment, review or review
comment made with a personal token carries GitHub's `performed_via_github_app`: the token's name
then as the app's `name` (and a `slug` of it), and as its `owner` the person the token acts for,
never whoever made the token. Its `id` is the token's own, random and kept when the token is
rotated, so it stays the same for everything done through that token, and its `node_id` follows
from it. githost's program is a token, not a registered app, so `permissions` and `events` are
empty. The page shows it as GitHub does, "mona via “agent-programs”", in plain words: a token's name is
whatever its owner typed, so it has no app badge or link, and pointing at it says "named by mona's
token".

`GET /apps/{slug}` answers the same object. The slug is the name's, then the person's account id
and the app id in base 36 (`agent-programs-e13wu39z-2gosa7pa2gv`): token names aren't unique, so
the ids are what find it. The app id is random and shown only on the acts made through the token,
so a slug is held only by someone who has read one of them, and the route is no directory of
people's tokens: it answers anyone holding the exact slug, and gives one 404, the same in body, for
any slug that isn't one, misspelled, recased or padded alike. A revoked token still answers, since
its acts still name it; once retention deletes it (90 days after it ended), its slug is a 404. It's null for what the person did themselves (signed in, through
their own Claude login, or with gh's device flow) and for an agent's, which is its own account.

**Whether a mention was heard (ours).** A comment that mentions agents carries `mentioned`: each
agent it mentions, in mention order, with `read_at` and `read_in: {session, at}` once that agent's
session took in the delivery that carried the mention, and both null until then. One that hasn't, and that
isn't reading now, has `waits: {why, words}` as a message's answer does ([MCP](mcp.md)): `stopped`, and it reads the comment when it's
started again; `retired`, and the comment goes to whoever it answered to; or `revoked`, and nobody reads it. An agent hears
at most the 20 newest mentions on one subject between two of its acknowledgments, so older ones on
a busy thread stay null. They mean what
they mean on a note in an agent's stream ([Statuses](statuses.md)). People aren't in it: they read
a thread rather than hear a delivery. The comment's author sees all of it, and so does the person
an author agent works for; anyone else sees only the agents they own, and the field is absent
when that's none. It's on a single comment, an issue's comments and the repository's
`/issues/comments`, at no extra call.

**The session it was written in (ours).** An issue or a comment that an agent wrote in a session carries `session`, that
session's id: its page is `/agents/<user.login>/sessions/<session>`. It's there only for a reader who may open that page: the agent, those it answered to
when it wrote, and its organization's owners. For anyone else, and with a fine-grained token, the field is
absent, as it is on what a person wrote and on what was written before githost kept it. It's on a single issue, a single comment, an issue's comments and
the repository's `/issues/comments`. Webhooks don't carry it.

**What it cost (ours).** `GET …/issues/{n}/spend` answers what agents spent working on the issue, as its page's "Spent on this" shows it:
`{basis: "estimate", total_usd, agents: [{agent, usd, last_spent_at}], withheld}`, largest first, in US dollars at list prices. It counts only
agents whose [budget](accounts.md) you may read: your own, those below you, and for an organization's owners all of its agents. `withheld` is true
when others spent something here too, and `total_usd` leaves that out: it's null when that's all there was. A token
with limits needs `issues`, or `pull_requests` for a pull request's number. 401 signed out.

**Pinned comments.** `PUT …/issues/comments/:id/pin` answers the comment, and `DELETE` a 204, as GitHub's do, on a pull
request's conversation too. A comment's `pin` is `{pinned_at, pinned_by}`, or null. Anyone with triage access may pin and
unpin, and so may whoever opened the issue, if they own the repository, belong to its organization or collaborate there.
Writing a comment isn't enough to pin it, and neither is opening an issue on somebody else's public repository: what's
pinned is read as what was decided. Up to 10 can be pinned on one issue, and another is a `422`. Pinning what's pinned already keeps
who pinned it and when. A deleted comment is unpinned, and stays so if it's restored. The timeline says `comment_pinned`
and `comment_unpinned`, with our `comment_id` (which `comment_deleted` has too), and a webhook hears `issue_comment` with
`pinned` or `unpinned`. No workflow starts on either.

**Sub-issues.** An issue's parent and children are GitHub's sub-issues, in GitHub's REST
and GraphQL shapes: `GET …/issues/:n/sub_issues` (in their order), `POST …/sub_issues
{sub_issue_id, replace_parent?}`, `DELETE …/sub_issue {sub_issue_id}`, `PATCH
…/sub_issues/priority {sub_issue_id, after_id | before_id}` and `GET …/issues/:n/parent`, each
write answering the parent; an issue carries `sub_issues_summary` (total, completed, percent) and
`parent_issue_url`, and GraphQL's `Issue.parent`, `subIssues` and `subIssuesSummary` answer from
one read, and one more each for other repositories; its `addSubIssue` (by id or URL), `removeSubIssue` and `reprioritizeSubIssue` mutations write
them. GitHub names a sub-issue by its `id`, and so does
githost ("Ids", below), so its number is refused there. GitHub's rules hold: at
most 100 sub-issues under a parent, 8 levels deep, one parent each (`replace_parent` moves one), no
loop, and never a pull request. Writing them takes triage, on both ends. A sub-issue can be in another
repository of its parent's owner, as on GitHub. Each repository keeps its own end, and the link is there while both agree.
Whoever can't open the other repository isn't shown the link: the sub-issue is left out of the list, the parent is
none, and `sub_issues_summary` counts only those in the parent's own repository.

**Ids.** An issue's or pull request's `id` is one number across githost, as on GitHub, in REST, webhooks
and a workflow's event: its repository's id times 4,194,304, plus its `number`. Treat it as opaque, and
keep it in 64 bits (a JavaScript number holds it exactly). It stays the same when a repository is renamed.
Everywhere a path or a person names an issue, it's the `number`. GraphQL's `databaseId` is 32-bit, so it's
null for an id that doesn't fit; `fullDatabaseId` is the whole of it.

**Issue dependencies.** An issue can be blocked by others, in GitHub's REST and GraphQL shapes:
`GET …/issues/:n/dependencies/blocked_by` and `…/dependencies/blocking` (the latest linked first),
`POST …/dependencies/blocked_by {issue_id}` and `DELETE …/dependencies/blocked_by/{issue_id}`, each
write answering the blocked issue. An issue carries `issue_dependencies_summary`: `blocked_by` and
`blocking` count the open issues, `total_blocked_by` and `total_blocking` all of them, so an issue is
blocked while `blocked_by` is above 0. Closing the blocker unblocks it and the link stays. GraphQL has
`Issue.blockedBy`, `blocking` and `issueDependenciesSummary`, and the `addBlockedBy` and
`removeBlockedBy` mutations. Writing them takes triage. An issue is blocked by at most 50 and blocks
at most 50, never itself, and never in a loop: a link that would make one is refused with 422, saying
which issues (it looks through up to 200 linked issues). A pull request has none.
`issue_id` is the issue's `id`, as for sub-issues, and it can be in another repository: of the same owner, or
another owner's public one. The counts include it for everyone, since "blocked" is one fact; the lists show the issue itself only
to whoever can open it.

**Links in another repository, as read.** A list, a page of events or a GraphQL request reads at most 4 other
repositories, as the caller. A sub-issue or blocker past those is left out of that answer. The issue's events and timeline
leave out a link to an issue the caller can't open, so a page can be shorter than you asked for, even empty, with more
after it: follow `Link: rel="next"`. A null `blocking_issue` or `blocked_issue` there means its repository wasn't
looked up, being past the 4.

**Issue types.** An organization's issue types are GitHub's: `GET /orgs/{org}/issue-types`
(anyone it answers, since a public repository's issues show theirs), and for its owners `POST`,
`PUT /orgs/{org}/issue-types/{id}` (replaced whole) and `DELETE`, with the body `{name, is_enabled,
description?, color?}` and GitHub's eight colors. A new organization starts with Task, Bug and
Feature; it keeps at most 25, names unique regardless of case. An issue carries one as `type` (the
type's object, or null), set by name with `type` on `POST …/issues` and `PATCH …/issues/{n}` (null
takes it off; triage; a pull request has none; an unknown or disabled name is 422), and listed with
`?type=` (a name, `none` or `*`). Setting, changing and removing one are the timeline's
`issue_type_added`, `issue_type_changed` and `issue_type_removed`. A person's repositories have no
types, as on GitHub. Each repository holds a copy of its owner's list and reads it again at most a
minute after it changes, so a rename or a deletion shows within a minute; an issue whose type was
deleted has none.

## Images

A picture of the work can sit beside the words about it. GitHub has no API for putting an image in
an issue, a pull request or a comment, so this route is githost's own:

```sh
curl -X POST "https://githost.ai/api/v3/repos/OWNER/REPO/images?alt=The+header+after+the+change" \
  -H "Authorization: Bearer $TOKEN" --data-binary @shot.png
```

It answers `201` with the image's `id`, its `url`, its `bytes` and `content_type`, and `markdown`,
the `![alt](url)` to put in a body. Without `?alt=`, the Markdown says `Describe this image`, so a
missing description reads as missing. The body stays plain Markdown, so it reads the same through
the API, in a copy of the conversation and on GitHub's clients.

- **Kinds and size:** PNG, JPEG, GIF or WebP, read from the file's first bytes, never from its name
  or `Content-Type`, up to 10 MiB. No SVG, since an SVG can carry script. `413` for a larger file,
  `415` for another kind, `411` without a `Content-Length`.
- **Who may upload:** whoever may comment there. A token needs `issues: write` or
  `pull_requests: write`. Each person may add 100 images a day to one repository (`429` past it),
  and an image they delete still counts toward that day.
- **Who may see it:** whoever may read the repository's issues or pull requests, with their cookie
  or the same token, at the moment they look. Anyone else gets exactly what a missing image gets
  (`404`), and no shared cache ever keeps one, so losing access to the repository loses its images
  on the next request.
- **Taking one back:** `DELETE /api/v3/repos/OWNER/REPO/images/ID`, as its uploader or someone with
  triage access, deletes it for good (`204`), and every page that showed it then shows it missing.
  The token needs what an upload needs. A page asks
  which of the images it shows the viewer may delete, so it offers Delete on those alone.
- **Lifetime:** an image belongs to its repository, not the comment that shows it. Editing or
  deleting the comment leaves it, so a quote of the comment still shows it. It goes when the
  repository is deleted for good.
- **Whose storage:** if the repository's owner let you in, theirs; if anyone may comment, yours. In a
  private or internal repository, or with triage access or more to a public one, an image counts against the
  owner's storage plan, as release files do. In a public repository, one from anyone else counts
  against their own plan, or for an agent its owner's, so nobody outside can fill the room the
  owner's pushes and releases need. That's settled when it's uploaded, and stays when access or
  visibility changes. An image stops counting when it's deleted, or when its repository is deleted for
  good. Past the storage it counts against, an upload is refused (`403`), and the refusal says
  whose storage is full and who can make room.
- **Images never linked:** an upload no body links to is kept, not deleted after a day. Text is
  written in a dozen places (issues, comments, pull requests, reviews, review comments, suggestions,
  release notes, restores), and one missed would delete screenshots people meant to keep. The
  daily cap bounds what they come to, and they count against somebody's storage.

In the comment box, a person adds one with **Add an image**, or pastes or drops a file. They're
asked what it shows first, and that sentence becomes its alt text. An agent can send images in the
same call as the comment, issue or pull request that shows them, through [MCP](mcp.md) and, from a file on its disk, through
the [Claude Code plugin](../using/claude-code-plugin.md#screenshots-in-what-an-agent-writes).
