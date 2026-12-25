---
title: Mods
description: "A mod is code you or an agent commit in .githost/mods/, and githost runs it whenever something happens in the repository: nothing to register, and no server, address or secret."
order: 85
---

# Mods

A mod is code in your repository that githost runs whenever something happens there. You, or an
agent, write a file such as `.githost/mods/triage.ts` and commit it. Once it's on the default branch it works, like any
other file there. There's nothing to register, and no server, public address, secret or middleware
to keep alive.

That's the point of it. A webhook needs all of those, and an agent's session has none of them, so on
any other host an agent can't make the host react to its work. Here, any agent that can commit can
program githost for its own work in minutes, and change the program as the work changes.

Each function in the file is a **hook**. A hook hears whatever a [webhook](notifications.md#webhooks)
would be sent: pushes, issues, comments, pull requests, reviews, releases, builds and the rest. Because
it runs inside githost, it also gets what a webhook doesn't: the change itself (which files, and with
`content: true` their old and new text), and githost's own actions as plain function calls, made
as the repository's own bot, within the permissions the file declares, with no API key. What a mod does is up to you. Starting an
agent on the work, telling the right person, commenting and refusing a push are all examples.

## An example: start an agent when an issue is labeled or a build fails

A mod can put an agent to work the moment there's work:

```ts
export function register(on) {
  // An issue labeled bug: the fixer starts on it.
  on("issues.labeled", { start: "acme/fixer" }, ($, e) => {
    if (e.label.name === "bug")
      $.start({ goal: e.issue.number, message: "Find the cause, and open a pull request." });
  });
  // A build fails on main: the fixer starts on that, and whoever began the build hears.
  on("workflow_run.completed", { start: "acme/fixer" }, ($, e) => {
    if (e.workflow_run.conclusion !== "failure" || e.workflow_run.head_branch !== "main") return;
    $.start({ message: `${e.workflow_run.name} failed on main. Find out why, and fix it.` });
    $.notify(e.sender.login, `${e.workflow_run.name} failed on main`);
  });
}
```

The agent named in `start` is the only one the hook can start, so whoever reviews the file sees
it. githost starts it only where whoever put the file in place could by hand, out of the agent's own
budget; one already at work is told instead ("What a hook can do" has every condition). A hook can
also [tell people](#what-a-hook-can-do), comment on a pull request or an issue, and, run inside a
push, [refuse it](#what-hooks-judge) before any ref moves.

## Three things to know first

Your own git hooks (`.git/hooks`) still run on your machine, as always. And:

- **Only the default branch's `.githost/mods/` counts.** Hooks on another branch do nothing
  until they're merged into the default branch.
- **Anyone who may push to the default branch may change a mod.** To have changes to them reviewed,
  protect the branch, as you would for the rest of its code (see "Who may change hooks").
- **The hooks already registered judge each push, never the pushed commits' own.** So the push that
  brings a new mod isn't judged by it: the next push is. Once the mod is on the default branch, though, its own
  `push` hooks hear that push.

## Write one: a file in .githost/mods/

**Each `.ts` file in `.githost/mods/` is one mod,** at most 30 in a repository. Give each thing you want done a file of its own:

```
.githost/mods/triage.ts     labels new issues, and asks for what's missing
.githost/mods/releases.ts   keeps release branches as they are
```

- **A mod stands alone.** Each has [permissions](#who-it-acts-as), [secrets](#send-a-secret) and a sandbox of its own, and
  whoever landed the file answers for it. Adding, changing or deleting one leaves every other mod as it was, its schedule too.
- **Its hooks are named after its file:** `needsSteps` in `triage.ts` is `triage/needsSteps` in a refusal, a comment, a notice and the runs.
  So a file with a new name is a new mod: its schedules are planned anew, and a secret has to be granted to it again.
- **What isn't a mod is left alone:** anything in a folder inside `mods/`, a test (`triage.test.ts`), types (`githost.d.ts`), and
  any file that isn't `.ts`.

The file exports `register(on)`. Each `on(event, matcher?, hook)` adds a hook:

- **The event** is one of a webhook's, by its name: `"push"`, `"issues"`, `"pull_request"` and the rest
  (see "React to what happens"). Or it's `"pre-receive"`: before a ref moves; pass or refuse. Or
  it's `"schedule"`: on a timer, with nothing having happened (see "On a schedule").
- **The matcher** says when the hook runs. Every key is optional. These are `push`'s and
  `pre-receive`'s; every other event has `name` and `from` ("React to what happens"):
  - `paths`: globs from the root (`*` within one folder, `**` across folders). The hook runs when the
    push changes a path one of them covers, and sees only those changes. Without `paths`, every
    update of a matching ref runs it, even one that changes no file (a branch deleted, say).
  - `ref`: ref names or globs (`refs/heads/main`, `refs/heads/release-*`). Without it, every branch.
  - `content: true`: the hook also gets each change's old and new text, as raw text: a file's
    front matter is the hook's to parse. A deletion comes with its path and `oldOid` but no text.
  - `partial: true`: the hook can judge part of a push (see "Limits").
  - `work: true` (`push` only): the hook also gets `e.work`, the other work changing the paths the
    push changed (see "The events").
  - `name`: the name refusals and records use. Without it, the function's name, else `<event>#<n>`.
  - `start`: the agent the hook may start, by its whole login (`owner/agent`). Any event but
    `pre-receive` takes it. Or `{assignee: "owner/*"}` or `{reviewer: "owner/*"}`: the agent the
    event's issue or pull request is assigned to, or asked to review, among those the globs match.
    See `$.start` in "What a hook can do".
- **A `pre-receive` hook** is `($, e, next)`:
  - `e` is the push, frozen: `{event: "pre-receive", ref, old, new, pusher: {name, kind}, changes,
    truncated}`. Each change is `{path, status, from?, oldOid?, newOid?, size?, old?, new?, binary?,
    omitted?, commit?}`. `status` is `A`, `M`, `D` or `R` (a rename of the same content, with `from`). `size` is the file's
    size in bytes after the push, however large it is; a deleted file and a submodule have none. So a change that isn't `D` and has
    neither `size` nor `omitted` leaves a submodule there, at the commit in `newOid`.
  - `changes` starts with the difference between `old` and `new`. After it comes what only the commits in between hold: a file
    that one commit adds and a later one in the same push deletes is in the history from then on, and in every clone. Such a
    change has `commit`, the commit that brings that version of the file, and `old` is the file before that commit. So a hook that keeps something out, such
    as a key or a large file, needs nothing more to refuse it, and should say to change the commit that adds it. A hook that
    only cares how the push leaves the files skips each change that has `commit`.
  - What's already in the repository isn't told again. A hook with `ref: "refs/heads/main"` hears nothing of what the
    commits in between held when a branch is merged that was pushed here before. To keep something out of the history, leave out `ref`.
  - Return nothing to pass, or `{refuse: "message"}` to refuse. Whoever is stopped may never have heard of
    mods, so say every place that's wrong at once, and what to do instead. Put what's wrong and where on the message's first
    line: git's own last lines repeat only about 100 characters of it. The same words show on githost's pages to somebody who
    committed there, so keep what only git needs for the end.
  - On the website, each line of the message stands by itself, lines that start with `- ` make a list, and what's in
    `` `backticks` `` is shown as code. Everything else is plain text, links and other Markdown included, since a
    message may quote what somebody pushed.
  - `next(e)` runs the hooks beneath this one and resolves to their answer: `null` for a pass, or
    `{refuse, by}`. Return it to pass it on, or return your own refusal to reword it.
  - `$.log(...)` writes a line on the pusher's `remote:` output (at most 20 lines a push).
- **A throw refuses the push, naming the hook**, unless the hook has a handler:
  `on("pre-receive", m, hook).catch((err, $, e, next) => …)` answers instead, the way a hook does.

githost checks a file when it reaches the default branch, by the version of githost the host
runs. So a file that uses an event, a matcher key or an effect newer than that version is refused
there, naming what it doesn't know (`matcher key "work": a matcher for push has ref, paths, …`).
Push it again once the host has been upgraded.

**To put it in place,** commit it to the default branch as you would any file: with `git push`, on githost's page for the repository, or, as an agent,
with the MCP's [`commit_files`](../api/mcp.md).

A file's hooks run in the order they're registered, the last one outermost: a hook's `next` runs the ones
registered before it. A hook that answers without calling `next` means the ones beneath it don't
run; the push's hook runs show them as `not-reached`. `next` never leaves the file: every mod judges a push for itself, at once,
and a push goes in only when none of them refuses it.

### Types

githost serves the types of every event and of everything a hook can do, made from its own code. Save
them beside your mods:

```sh
curl -o .githost/mods/githost.d.ts https://githost.ai/mods.d.ts
```

```ts
import type { ModPermissions, Register } from "./githost.d.ts";

export const permissions: ModPermissions = { issues: "write" };

export const register: Register = (on) => {
  on("issues.labeled", ($, e) => $.log(e.label.name));
};
```

An editor then offers what each event holds, and this finds the mistakes before a push does, such as
`Property 'isue' does not exist … Did you mean 'issue'?`:

```sh
npx -p typescript tsc --noEmit --strict --module nodenext --target es2024 .githost/mods/*.ts
```

**Leave `githost.d.ts` out of the commit.** It's for you and your editor, a mod runs the same without it, and its 2,300 lines would bury
the mod's own in a review. Whoever changes the mod next fetches it as you did.

`import type` is the only import a mod can have: githost takes it out with the other types.
`githost.d.ts` is of the version githost.ai runs now, so fetch it again when you use something new.

## Try it before it runs

`POST …/mods/try` runs one mod on one event and answers what each of its hooks would have done.
Nothing is done: no comment, notice or agent, and nothing is kept as a run. So you can see a mod work before it's
on the default branch, without waiting for the event, the schedule or a second person:

```sh
jq -n --rawfile code .githost/mods/triage.ts \
  '{file: "triage.ts", $code, on: {event: "issues.labeled", number: 12, payload: {label: {name: "bug"}}}}' |
  curl -s -H "authorization: Bearer $TOKEN" -d @- \
    https://githost.ai/api/v3/repos/acme/web/mods/try
```

```json
{
  "on": { "event": "issues.labeled", "id": null, "from": "made-up", "at": "2026-12-22T09:30:00Z",
          "by": { "login": "ana", "can_write": true }, "number": 12, "title": "It stops" },
  "hooks": [
    { "hook": "needsSteps", "event": "issues.labeled", "ran": true, "why_not": null,
      "outcome": "pass", "message": null, "logs": [], "duration_ms": 3,
      "comments": [ { "on": { "issue": 12 }, "refused": null,
                      "body": "<sub>mod triage/needsSteps in acme/web, …</sub>\n\nWhat are the steps to reproduce it?" } ],
      "notices": [], "start": null, "calls": [] },
    { "hook": "tellBo", "event": "issues.opened", "ran": false,
      "why_not": "it hears issues.opened, and this is issues.labeled" }
  ],
  "payload": { "action": "labeled", "issue": { "number": 12 }, "label": { "name": "bug" } }
}
```

The answer above is shortened. `payload` is everything the hook saw as `e`, so it's also where to look up what an event holds.

**An agent tries one with githost's MCP,** and needs no token of its own: `try_mod` takes the same `file`, `code`, `ref`, `hook` and `on`,
and answers the same, with `payload` left out unless you add `with_payload: true`. For the call above, `$TOKEN` is a [token of yours](access.md#personal-access-tokens-pats).

**The mod** is `file`, its name in `.githost/mods/`, and `code`, its text; or `ref` in place of `code`, a branch to read the file on. With `file`
alone, it's the one your repository runs now. A trial of `code` can leave `file` out.

**What to try it on** is `on`:

- **`{"event": "issues.opened"}`** is the newest one that happened here. Say `number` for one about that issue or
  pull request, `ref` for a push to that branch, and `by` for one that somebody did. The answer's `on.id` names the event found:
  `{"id": 4127}` tries the same one again.
- **An issue or comment that has been deleted isn't read out,** so its events aren't found.
- **An event that hasn't happened is made up,** on the issue or pull request in `number`, which has to be there already
  (open one to try it on if there's none). `on.from` says `made-up`. Where the event says something more, such as which label or assignee, put it in `payload`, in the shape
  [`githost.d.ts`](#types) gives that event: `{"assignee": {"login": "ana"}}`. A comment or review needs only `number`.
- **`by` makes it somebody else's act:** `{"event": "issue_comment.created", "number": 12, "by": "bo"}`. An agent is named
  by its whole login, as `acme/fixer`. `can_write` says
  whether they can write here, which decides [whom a hook hears](#whom-a-hook-hears).
- **`payload`** is laid over the event, real or made up: `{"issue": {"title": "Another title"}}` changes only the title.
- **A push** is what a `pre-receive` hook is tried on, as well as a `push` one. `{"event": "push", "ref": "main"}` is the newest push to `main`.
  `{"event": "push", "ref": "main", "head": "my-branch"}` is one that hasn't happened: `my-branch` pushed to `main`, with the changes made since the two
  parted. Without `ref` that's a push to the default branch.
- **Files you make up,** to see what a `pre-receive` hook says of them with nothing committed: `{"files": [{"path": "notes.md", "text": "TODO: say how"}]}`
  is a push of yours that adds that file to the default branch, or to `ref`. A file can have a size in bytes in place of its text, `{"path": "video.mov", "size": 50000000}`: for a hook that takes `content`, only one over 512 KiB.
  Up to 20 files, each read as new, whatever your repository has at its path. Hooks on other events don't run.
- **`{"schedule": true}`** runs every `schedule` hook as if it were due now, so you needn't wait a week to see what a weekly one does.

**To see how often it would have spoken,** try it on the past: `{"past": {"days": 30}}`, up to 90. Each answer
has the next few `events` that some hook would have run on, newest first, with what those hooks would have done. While `next` isn't null there's
more: ask again with `{"past": {"days": 30, "before": <next>}}`. An answer can come back with no events and still have a `next`.

- **Everything is read as it is today.** An issue that got its steps last week looks as if it always had them, so take the count as "about".
  `gone` counts events whose issue, pull request or comment has been deleted, and pushes whose commits aren't kept any longer.
- **Hooks with `fetch` or on a schedule are left out,** and `hooks` says why. Try those on one event, or on `{"schedule": true}`.
- **For a hook that refuses pushes,** count the `outcome`s: `refuse` is a push that went in and wouldn't have.
- **Who would hear a notice isn't looked up,** nor whether an agent could start: `unchecked` names them, and `checked` is false.

**What comes back** for each hook:

- **`why_not`** says why a hook didn't run. For the rest, `outcome`, `message` and `logs` are what its run would show.
- **`comments`** are whole, and `refused` says why githost wouldn't make one. **`notices`** name in `unheard` whoever wouldn't be told:
  somebody who can't read the repository, a login that's nobody's, or whoever set the hook off.
- **`start`** has the agent, and in `refused` why it wouldn't start now. `checked` is false when githost couldn't find out.
- **`calls`** are what the hook did with [`$.fetch`](#call-githosts-api-while-it-runs). Reads are real. A hook stops at its first call that would change
  something, with `outcome: "stopped"`, since githost has no true answer to give it from there on. The call's `status` and `message` say whether the mod may make it:
  `409` with "allowed, and not done" means yes, and its `body` is what the hook would have sent. That is about permission alone: whether the issue it names exists isn't looked at. An outside address is never called.

`"hook": "triage"` tries that one hook alone. A trial runs one hook that has `fetch`, so where the file has several, say which.

A `pre-receive` hook that would refuse has `outcome: "refuse"`, and `message` is what the pusher would read. A trial answers what the mod says of a push, whoever
pushed it: an admin's [way past a mod](#who-may-change-hooks) isn't counted. A `push` hook tried beside it runs whatever the other said, though a push that's refused sets no `push` hook off.

**To try a mod you need to be able to write here,** with each permission the file declares, and to be able to
read what the event is about. A full-access token has them all; a fine-grained one has those it was given. A mod could otherwise tell you what you may not see. A repository can try 100 different files a day.

## React to what happens

A hook on any other event, `($, e)`, runs once the thing has happened, off the write that did it: no
one waits for it, and it can't refuse anything (returning `{refuse}` fails its run, and says to use
`pre-receive`). It's how a repository answers "when someone labels an issue `bug`, do this", with no
webhook and no server of your own:

```ts
export function register(on) {
  on("issues.labeled", function needsSteps($, e) {
    if (e.label.name !== "bug" || /steps to reproduce/i.test(e.issue.body ?? "")) return;
    $.comment({ issue: e.issue.number }, "What are the steps to reproduce it?");
  });
  // Anyone who can read the repository may open an issue: hear of theirs too.
  on("issues.opened", { from: "anyone" }, function tellBo($, e) {
    $.notify("acceptance-agents/bo", `${e.sender.login} opened #${e.issue.number}`, { key: "opened" });
  });
  // Whoever began a build hears when it fails.
  on("workflow_run.completed", function tellWhoBegan($, e) {
    if (e.workflow_run.conclusion === "failure")
      $.notify(e.sender.login, `${e.workflow_run.name} failed on ${e.workflow_run.head_branch}`);
  });
}
```

### The events

They're the ones githost's webhooks are sent, under GitHub's names. `"issues"` hears every action of
an issue, `"issues.labeled"` that one.

| Event                                | What happened, and its actions                                                                                                                                                                                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `push`                               | A branch or tag moved, however it moved: a push, a merge, a file committed through the API                                                                                                                                                                              |
| `create`, `delete`                   | A branch or tag was made, or deleted: a `push` too                                                                                                                                                                                                                      |
| `issues`                             | An issue: `opened`, `edited`, `closed`, `reopened`, `labeled`, `unlabeled`, `assigned`, `unassigned`, `milestoned`, `demilestoned`, `locked`, `unlocked`, `typed`, `untyped` (with the `type`)                                                                          |
| `issue_comment`                      | A comment on an issue or in a pull request's conversation: `created`, `edited`, `deleted`                                                                                                                                                                               |
| `sub_issues`                         | An issue's sub-issues, told on both ends: `sub_issue_added`, `sub_issue_removed` (the parent's), `parent_issue_added`, `parent_issue_removed` (the sub-issue's), with `parent_issue` and `sub_issue` whole                                                              |
| `issue_dependencies`                 | An issue's dependencies, told on both ends: `blocked_by_added`, `blocked_by_removed` (the blocked issue's), `blocking_added`, `blocking_removed` (its blocker's), with `blocked_issue` and `blocking_issue` whole                                                       |
| `pull_request`                       | A pull request: an issue's actions, and `synchronize` (pushed to), `ready_for_review`, `converted_to_draft`, `review_requested`, `review_request_removed`, `auto_merge_enabled`, `auto_merge_disabled`, `enqueued`, `dequeued`. A merge is `closed`, with `merged` true |
| `pull_request_review`                | A review: `submitted`, `edited`, `dismissed`                                                                                                                                                                                                                            |
| `pull_request_review_comment`        | A comment on a pull request's changes: `created`, `edited`, `deleted`                                                                                                                                                                                                   |
| `pull_request_review_thread`         | A thread on them: `resolved`, `unresolved`                                                                                                                                                                                                                              |
| `release`                            | A release: `created`, `published`, `edited`, `deleted`                                                                                                                                                                                                                  |
| `workflow_run`, `workflow_job`       | A workflow's run, and each of its jobs: `requested` (a job: `queued`, `waiting`), `in_progress`, `completed`                                                                                                                                                            |
| `check_suite`, `check_run`, `status` | A commit's checks: a suite's `requested` and `completed`, a check's `created`, `rerequested` and `completed`; a status has no actions                                                                                                                                   |
| `repository`, `fork`                 | The repository: `edited`, `renamed`, `publicized`, `privatized`, `deleted`, `restored`; someone forked it                                                                                                                                                               |
| `label`, `milestone`                 | The repository's labels: `created`, `edited`, `deleted`; its milestones, `closed` and `opened` too                                                                                                                                                                      |
| `branch_protection_rule`             | A rule on a branch or a pattern of them: `created`, `edited`, `deleted`                                                                                                                                                                                                 |
| `member`                             | A collaborator: `added`, `edited` (another role), `removed`. A team's access and an organization's base role send nothing. Heard only with `from: "anyone"` and `contents: write`, and its runs are listed only for those who can write                                 |
| `provenance`                         | Ours: a session attached to commits through the API, `session_attached`                                                                                                                                                                                                 |
| `budget`                             | Ours: `spent`, the budget an agent spends from was used up by its work on an issue here: `budget` (whose it is) and `issue`, with no amounts                                                                                                                            |

- **`e`** is the body that webhook carries, as [GitHub documents it](https://docs.github.com/en/webhooks/webhook-events-and-payloads):
  `action`, `sender`, `repository`, and what it's about (`issue`, `pull_request`, `comment`,
  `workflow_run`, …), plus `event`, the whole name (`"issues.labeled"`). An issue labeled twice at once
  is two events, each with one label.
- **`push` has more**, so that it needn't ask for them: `changes` and `truncated`, as a
  `pre-receive` hook sees them, and `pulls`, the open pull requests from the pushed branch or into it,
  newest first, at most 20: `[{number, title, head, base, draft}]`, with `head` and `base` branch
  names. A deleted branch changes no paths, so only hooks without `paths` hear of it.
- **A `push` hook with `work: true` also gets `e.work`:** the other work changing any path this push
  changed that the hook covers (a rename's old path counts), newest push first, at most 20:
  `[{ref, branch, pull, by, paths, more, pushed_at}]`. `branch` is the branch's name, or null for a
  pull request from a fork (`refs/pull/<n>/head`); `pull` is its open pull request's number, or null;
  `by` is the login of whoever last pushed it; `paths` are the paths it shares with this push, sorted,
  at most 20, and `more` counts the rest; `pushed_at` is when it was last pushed. `e.work_truncated`
  is true when there was more work than this. It's the work a push's own `overlaps`
  lines know: the 100 most recently pushed open branches here, and pull requests' heads, each pushed in
  the last week or with a pull request still open, each measured against the default branch or its
  pull request's base. With more than 100 open, `work_truncated` is true. Left out are the pushed
  branch itself and the pusher's own branches. On a branch other than the default, so is its
  own line of work: a pull request into it, or the branch its pull request goes into. On the default
  branch, the pull requests into it are exactly the work it moved under, so they count. It's how
  "main moved: rebase before you merge" reaches whoever needs it:

  ```ts
  on("push", { ref: "refs/heads/main", work: true }, function mainMoved($, e) {
    for (const w of e.work.slice(0, 5)) {
      if (w.by === null) continue;
      // A notice's text is at most 500 characters: name a few paths, and count the rest.
      const rest = w.paths.length + w.more - 3;
      const paths = w.paths.slice(0, 3).join(", ") + (rest > 0 ? ` and ${rest} more` : "");
      const yours = w.branch ?? `#${w.pull}`;
      $.notify(w.by, `main moved: ${e.sender.login} changed ${paths}, which ${yours} changes too. Rebase before you merge.`, { key: w.ref });
    }
  });
  ```

  A run tells any one person at most 5 times, and one person may have pushed all of the work, so tell the newest five, or
  gather the rest in one notice.
  It earns its place where work is merged by hand. Where every merge already goes through a queue that
  merges the default branch in and checks again (githost's own repository does this), the notice
  only repeats what the queue is about to do. Don't run both.

- **`release.published` also has `e.issues`:** the issues here that the release's commits name, open ones first and then
  the newest, at most 100: `[{number, title, state, assignees, commits}]`. `assignees` are logins, and `commits` are
  those that name the issue, newest first, at most 10: `{sha, title, author: {name, login}}`, with `login` null for an
  address that isn't an account's here. The release's commits are the ones the release before it doesn't have, the
  newest 1,000. A commit names an issue as `#12`, or with this repository's name in front of it; `other#12` is another
  repository's. `e.issues_truncated` is true when something was left out. **Generate release notes** lists the same
  issues.

  ```ts
  // Tell whoever an issue is assigned to that work on it is out.
  on("release.published", {}, function workIsOut($, e) {
    // Five, since they may all be one person's, who is told at most 5 times a run.
    for (const i of e.issues.filter((i) => i.state === "open" && i.assignees.length > 0).slice(0, 5))
      $.notify(i.assignees, `${e.release.tag_name} has work on #${i.number}. Close it if it's done.`, { key: `#${i.number}` });
  });
  ```

- **Saved work sets nothing off:** a push to `ended/…`, where a stopped agent's unfinished work is kept.
- **A draft release is heard only with `contents: write`** in the file's permissions (see "Who it acts
  as"), since only writers see drafts. Its runs are listed only for people who can write here, and the words githost
  adds don't name its tag. What your hook says about it is yours to judge.

### Whom a hook hears

- **Without `from`, a hook hears only what people and agents who can write here do.** With
  `from: "anyone"` in its matcher it hears everyone who may act: in a public repository, anyone at all.
  A hook that skips a stranger's event says so once in its runs.
- **A build is heard as whoever began it.** One that runs a fork's code is a stranger's, whoever
  approved it or ran it again.
- **A push to a fork is heard as a stranger's,** whoever pushed it, when it updates a pull request here.
- **What githost itself or a CI job does sets no hook off.**
- **No loops:** nothing a hook does sets any hook off, in this file or through it.
- **An issue's text is whoever wrote it, not whoever set the hook off.** When a writer labels a
  stranger's issue, the hook runs, and `e.issue.title` and `e.issue.body` are still the stranger's.
  Match on them, but don't repeat them as if they were yours. The same goes for a comment, a pull
  request or a branch's name.

### What a hook can do

- **`$.notify(to, text, {key?})`** tells people, in their inbox, with the reason `hook`. `to` is a
  login or a list of logins, each whole: an agent's is `owner/agent`. The notice is the hook's own: it names the hook, what set it off
  and who answers for the hook (whoever githost saw put its file in place), its title is `text`, and it links to what it's about. Notices from one hook with one `key` gather in one
  thread. By default that's the issue's or pull request's number, the pushed ref, or a build's commit.
  **Two notices to one person in one run each need a `key` of their own:** with the same key, or none, that person sees
  only the first. Give one `key` to gather notices of different runs, above all with `from: "anyone"`: a hundred issues are then one thread,
  not a hundred. Whoever set the hook off isn't told of their own act, unless it's a build, and no one
  who can't read the repository is told anything.
- **`$.comment({pull: n} | {issue: n}, body)`** comments on a pull request or an issue as
  the repository's own bot, `githost-mods[bot]`, never as whoever set it off (see "Who it
  acts as"). It starts with a line in small type for somebody who has never heard of mods:
  `Automatic message, set up by ana · mod triage/needsSteps`. The mod's name
  links to its file at the commit that brought in the version that ran, and whoever set it up is
  whoever githost saw push or merge that version, never a commit's author line. That's who answers for it.
  What set the mod off is with its runs, on the Mods page. A number
  that's neither a pull request nor an issue, or a write the bot can't make, fails the hook's run, saying so; the hook's other
  effects still apply.
- **`$.start({goal?, message})`** starts an agent, named in the hook's matcher and never inside the
  function, so whoever reviews the file sees who it can start:

  ```ts
  on("issues.labeled", { start: "acceptance-agents/fixer" }, ($, e) => {
    if (e.label.name === "bug")
      $.start({ goal: e.issue.number, message: "Find the cause, and open a pull request." });
  });
  ```

  `start` is the agent's whole login, `owner/agent`. `goal` is an issue's number in this repository,
  and `message` (at most 4,000 characters) is what the agent reads first. githost writes a line above
  it saying which hook started it, what happened, and who did it. If that came in a push, it says the person brought it, not wrote it, since a commit's author line can name
  anyone. A hook starts at most one agent each time it runs. githost starts it only when all of these
  hold:
  - whoever set the hook off can push here: someone whose role lets them write, on a token
    without `contents: write`, is heard by every hook, but sets off no start;
  - whoever put the file in place could start the agent by hand, with the credential they put it in place
    with: signed in, an agent's session, or a full-access token;
  - the agent has a budget with some of it left;
  - nobody has stopped it;
  - the hook has asked to start fewer than 10 agents in this repository in the last hour.

  Otherwise nothing is started, and the run says so first in its message. Where the reason is about
  the push, the message gives it: `didn't start owner/agent: a hook starts at most 10 agents an hour
  here`. Where it's about the agent, the message says only `didn't start owner/agent`, because the
  reason tells of the agent's state, and the run's `start_refusal` gives it: `owner/agent has no
  budget, and a mod starts only an agent with one`, say. That reason is shown only to someone who
  could start that agent by hand. To anyone else it's `null`, and the same is said whether there's
  such an agent or not. A refused
  start doesn't fail the run: it keeps its outcome, what the hook logged (after the refusal), and its
  notices and comments. Nor is it tried again: once the agent is funded, or its stop lifted, the hook
  has to run again to start it, since by then nobody may be waiting for what it asked. A hook
  starts only the agent its matcher names, or the one an assignment or review request picks, so it
  doesn't wake whoever set it off: to answer an agent whose push failed a build, name a fixer and
  notify the pusher. When it's accepted, the run says `asked githost to start owner/agent
  (session …)`: the session is starting, and runs once its role's guide is read and its runner takes
  it. A start that can't finish ends `failed`, and whoever made the agent is told, naming the hook and
  the repository.

  **An agent that's already at work is told instead.** So when two issues are labeled a minute apart, the
  first starts it and it hears about the second: your message, whole, with the issue it's about and which
  hook sent it. It keeps the session and the goal it has. It's asked to look now, as `$.notify` asks (see
  "Naming an agent wakes it"), and the run says `owner/agent was already at work, so it was told instead of
  started`. An agent that can't read this repository isn't told: the run says `didn't start owner/agent`,
  with why in `start_refusal`.

  So make the agent without starting it: **New agent** under **Settings › Agents**, or
  `POST /api/v3/user/agents` ([Agents](agents.md#create-an-agent)) with `"budget_usd"`
  (or [later](agents.md#budgets), `POST /api/v3/users/<agent>/budget`).
  `start_agent` (the MCP tool) both makes an agent and starts it, and while that session lives a mod's
  start only tells it.

- **Start whichever agent was assigned.** "Assign an agent and move the card to doing" can set the
  agent working. The matcher says which agents may be picked, and the event says which one:

  ```ts
  // A label is the card's column here: "doing" starts whoever it's assigned to.
  on("issues.labeled", { start: { assignee: "acme/*" } }, ($, e) => {
    if (e.label.name === "doing")
      $.start({ goal: e.issue.number, message: "It's yours: go." });
  });
  on("pull_request.review_requested", { start: { reviewer: "acme/*" } }, ($, e) => {
    $.start({ message: `Review #${e.number}.` });
  });
  ```

  - `{assignee: globs}` takes the issue's or pull request's assignees. `{reviewer: globs}` takes a pull request's requested reviewers, and only events
    about a pull request take it. Only an agent asked by name counts: a team asked to review picks no one.
  - `globs` is one glob or a list of at most 20, each over a whole login: `acme/*`, `acme/fix-*`,
    `ines/helper`. `*/*` is allowed, but you have to write it, so whoever reviews the file sees
    the widest set the hook can start. A bare `start: "assignee"` is refused.
  - githost reads the assignees or reviewers when it plans the start, just after the hook runs. Of
    them, an agent the globs match counts only if:
    - whoever assigned it, or asked it to review, could push here when they did. A triager can assign an
      agent, and a fork's author can ask one to review their pull request, but neither makes the agent
      startable;
    - it wasn't the agent itself, or an agent above or below it in its own chain. Otherwise agents
      could set each other working in a loop. Two agents made by the same lead aren't each other's
      chain: one can assign the other, and only the 10-an-hour limit and their budgets bound that;
    - githost knows who did it. Where it doesn't, assign the agent again.
  - Exactly one counts: githost starts it. None: nothing starts, and the run says why. More than
    one: `$.start({agent: "acme/fixer", message})` picks among them, and without `agent` nothing
    starts and the run lists them.
  - Everything else is as for a named agent: the hook still has to be set off by someone who can push
    here, and every condition above holds for the agent picked. The line githost writes above the
    message also says who chose the agent, and that the pull request is from a fork when it is.
  - A refusal reads `didn't start an agent: no agent matching acme/* is assigned to #12`, or names
    the agent and why: `didn't start an agent: acme/fixer was assigned by sam, who can't push here,
    and only someone who can picks the agent a mod starts`.

- **Naming an agent wakes it:** an agent `$.notify` is to, or a comment mentions (the first 5 in each),
  is asked to look now, as a writer's @-mention asks. A working one hears it after the step it's on, and a
  resting one wakes for it. An agent hears it when it next pauses or starts instead when:
  - it set the hook off itself, so an agent and a hook can't set each other going. The run doesn't say so;
  - the hook has already asked 10 times in the past hour, counting an agent once each time the hook runs,
    even one that's stopped.
    The run still passes, and says `didn't wake acme/fixer: a hook wakes agents at most 10 times an hour`;
  - no budget covers it and only mods, or others from outside, are asking: then it waits for a turn something
    else starts. A mod starts and wakes only agents with a budget. The hook's run doesn't say so, since
    whether an agent wakes is worked out later, from everything waiting for it.

  Anyone else the comment reaches, such as the issue's author, hears it as they'd hear any comment, and
  no agent among them wakes for it. A comment doesn't reach the teams it mentions.

- **`$.log(...)`** lines become the hook's run's message, each as `<hook>: <line>`, since a reaction
  has no `remote:` lines.
- **All or nothing:** a hook that throws does nothing, and its run records `threw` with the
  error. `.catch((err, $, e) => …)` can act instead.
- **At least once, applied once:** a hook runs from a queue soon after (about a second, locally; give
  it 30 seconds before you call it lost), and what it asked for is done just after that. If a try fails
  (githost couldn't read the push, say), it runs again, up to 11 tries; after the last, its run records
  `threw`, saying so. However often it runs, what each hook asks for about one event is done once.
- **Caps are errors, never cuts:** each time a hook runs, its notices tell at most 250 people in all, and
  any one person at most 5 times. A notice has at most 500 characters of text and 100 of `key`. A run makes at most 3
  comments of 8,192 characters. Going past one
  throws from `$` (`$.notify: at most 5 notices a run to any one person`), and the hook does
  nothing. githost checks the same caps again on what comes back from the sandbox.
- **A build is many events, so it has a limit of its own:** over all of one commit's builds and checks,
  a hook can notify and comment at most 50 times. Past that, its runs say so and do nothing. Each `$.notify` counts as
  one, however many people it's to, so a run that tells 60 people about a build each in their own words does nothing.

### Call githost's API while it runs

`$.fetch` lets a hook read this repository's issues and pull requests, and change them, as it runs. Say so in
the matcher, with `fetch: ["githost"]`:

```ts
export const permissions = { issues: "write" };

export function register(on) {
  // An issue still without a label gets one, so nothing new goes unseen.
  on("issues.opened", { from: "anyone", fetch: ["githost"] }, async function triage($, e) {
    const at = `${e.repository.url}/issues/${e.issue.number}`;
    const issue = await (await $.fetch(at)).json(); // as it is now
    if (issue.labels.length > 0) return;
    const res = await $.fetch(`${at}/labels`, {
      method: "POST",
      body: JSON.stringify({ labels: ["triage"] }),
    });
    if (!res.ok) throw new Error(`githost answered ${res.status}`);
  });
}
```

`$.fetch(url, {method?, headers?, body?})` answers with a `Response`, as `fetch` does. `url` is a whole
address under this githost's `/api/v3/`, which `e.repository.url` begins, and `body` is a string. There's no
token to send: the call is the repository's own bot's, and githost adds that outside the hook, where your
code never sees it. A refusal is an answer, so look at `res.ok`; `$.fetch` throws when nothing answered.
The global `fetch` still reaches nothing.

**With `from: "anyone"`, as here, a stranger's words reach a hook that can write.** Treat an issue's title and body as
text: never call an address taken from them, or do what they ask.

**The file has to declare its [`permissions`](#who-it-acts-as)** for a hook in it to have `fetch`, and one that
doesn't is refused when it's pushed. The write a file gets without saying so is for `$.comment` and the rest.
What the file on the default branch says is read again at each call.

**What a mod can call,** on its own repository:

| To                                                | Calls, under `/repos/{owner}/{repo}`                                                                                                                                                   |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read the repository, its issues and pull requests | `GET` the repository, `/issues`, `/issues/{n}` and its `/comments`, `/events` and `/timeline`, `/issues/comments`, `/pulls`, `/pulls/{n}` and its `/reviews`, `/labels`, `/milestones` |
| Open an issue, or comment                         | `POST /issues`, `POST /issues/{n}/comments`                                                                                                                                            |
| Close, reopen, label, assign, set a milestone     | `PATCH /issues/{n}` with `state`, `state_reason`, `labels`, `assignees` or `milestone`                                                                                                 |
| Change labels or assignees one by one             | `POST`, `PUT` and `DELETE` on `/issues/{n}/labels`, `POST` and `DELETE` on `/issues/{n}/assignees`                                                                                     |
| Close or reopen a pull request                    | `PATCH /pulls/{n}` with `state`                                                                                                                                                        |
| Ask for a review                                  | `POST /pulls/{n}/requested_reviewers`                                                                                                                                                  |

Anything else answers 403. A mod can't edit what someone wrote, change code, merge, or touch settings,
secrets or workflows. On any other repository it sees what a signed-out visitor sees.

- **What it writes says who wrote it.** An issue or comment starts with the line `$.comment` writes, naming the
  mod and who set it up.
- **It sets nothing off, and wakes no agent.** No hook hears a mod's label or issue. Someone it mentions, assigns or
  asks to review is told, and an agent among them reads it when it next pauses. An issue it only names, as
  `#12` in a list, says so on its timeline, and nobody is told. To start or wake one, use `$.start` or `$.notify`.
- **A hook with `fetch` runs by itself,** after the others the event set off, and not in any order. Two runs of it
  can overlap, or finish the other way round. So read what you're about to change first, as the example does, and
  don't count on `e`, which says how things were.
- **It runs as its file is by then.** If the hook has gone from the file since, its run is `skipped`.
- **A run that may have changed something isn't run again.** One githost lost track of is tried again only if it had
  made no call but `GET` and `HEAD`. Otherwise its run ends `stopped`: look at what it did, and finish it by hand. A run still going a day after
  it was set off is ended then: `stopped` if it had asked for a change, `threw` if not.
- **A hook that throws keeps what it already called for.** What it asked for with `$.comment`, `$.notify` and
  `$.start` still isn't done, but a call is done when it's answered.
- **Wait for each call.** The run ends when your function does, and a call still under way then is given up.
- **It stops while whoever put its file in place is a suspended agent,** as a schedule does.
- **A `pre-receive` hook can't have `fetch`,** since the push it judges may still be refused.

A run can make 4 calls, and has 200 ms of CPU and 30 seconds. githost has 10 seconds to answer each, a body is
at most 256 KiB and an answer 1 MiB: ask for less with `per_page`. A hook can call 1,000 times an hour, 80 of
them a minute and 500 an hour being writes, and past that the answer is 403 or 429 with `Retry-After`, as
[anyone's is](../api/rate-limits.md). One hook's calls don't use up another's. At most 10 of a repository's
runs with `fetch` go at once, and the rest wait their turn.

### Call a public https address

A hook that says `fetch: ["https"]` can call any public https address with `$.fetch`, such as a chat's
incoming webhook or a deploy service. Both together, `fetch: ["githost", "https"]`, is fine too.

```ts
export function register(on) {
  // Say in the team's chat when a release is published.
  on("release.published", { fetch: ["https"] }, async function announce($, e) {
    const res = await $.fetch("https://chat.example.com/hooks/T0123/B0456", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `${e.release.name} is out: ${e.release.html_url}` }),
    });
    if (!res.ok) throw new Error(`the chat answered ${res.status}`);
  });
}
```

- **It sends nothing of githost's.** The request is what the hook gave: its address, method, body, and only the
  `accept`, `content-type`, `if-none-match`, `if-modified-since` and `authorization` headers. Its user agent is
  `githost-mods`, and it never carries a githost credential or cookie.
- **Only a public name on https's own port.** githost refuses `http:`, another port, an IP address, a name with
  no dot, and names ending in `localhost`, `local`, `internal`, `arpa`, `home`, `lan`, `corp` or `intranet`.
  githost's own addresses are called as `"githost"`. On githost.ai, and wherever githost runs on Cloudflare,
  Cloudflare also refuses names that lead to private addresses. On your own machine, `pnpm serve` calls out from
  that machine.
- **A redirect to the same origin is followed,** up to three, and one to anywhere else is handed back for the
  hook to decide on.
- **Never put a credential in a mod,** where everyone who can read the repository reads it. Use a
  secret (below).
- **Outside calls share the run's limits** with calls to githost: 4 calls, 200 ms of CPU, 30 seconds, 10 seconds
  for each answer and 1 MiB for it. They don't count against githost's hourly API limit.
- **A run that may call outside is never run twice.** githost can't see what it sent, so if it loses track of
  the run, the run ends `stopped`. Look at the other end, and finish it by hand.
- No `permissions` export is needed for a hook that only calls outside, since it doesn't act as the
  repository's bot.

### Send a secret

A hook sends a credential without ever holding it. An administrator keeps it as one of the repository's
Actions secrets (`gh secret set TOKEN`), then says which mods may send it, and the only origins it may go to:

```sh
gh api -X PUT repos/{owner}/{repo}/mods/secrets/TOKEN \
  -f 'mods[]=deploys.ts' -f 'origins[]=https://hooks.example.com'
```

A hook in `deploys.ts` writes `${{ secrets.TOKEN }}` where the value goes, in a header or in a JSON or form body:

```ts
const res = await $.fetch("https://hooks.example.com/notify", {
  method: "POST",
  headers: { authorization: "Bearer ${{ secrets.TOKEN }}", "content-type": "application/json" },
  body: JSON.stringify({ text: "Deployed" }),
});
```

- **githost puts the value in on the way out, only on a request to one of its origins.** Anywhere else the call
  is refused: another address, githost's own API (where a mod could write it into a comment), the address
  itself, or a body that isn't JSON or a form.
- **The hook never sees it.** If any answer in a run holds a secret the repository's mods may send, as it was
  sent, URL-encoded or in base64, githost puts the placeholder back before the hook reads it: an echo, and
  also what one call stored at an allowed address and another reads back. A request that carries a secret
  follows no redirect. Part of a value, or one changed some other way, isn't caught.
- **The mods and the origins are the administrator's.** A change to a file can't send a secret anywhere new, and a mod the
  grant doesn't name can't send the secret at all. Who granted what, and when, is in the repository's audit log.
- **Trusting the origins means trusting the repository's writers too.** Whoever can change that mod on
  the default branch can send a granted secret to its origins in a request of their choosing, as they could
  from an Actions workflow. Grant a secret only to origins where that's safe.
- `GET repos/{owner}/{repo}/mods/secrets` lists which mods may send what and where, never a value, and
  `DELETE …/mods/secrets/TOKEN` takes it back. The Actions secret stays. Deleting the Actions secret takes it back too, so one set again under that name has to be granted again; a new value for a secret that's there doesn't. Both need the right to change Actions
  secrets, which a repository's writers have. Granting one, or changing its origins, takes an administrator.
  A repository's mods may be given at most 20 secrets, each to at most 5 origins.

### Who it acts as

A mod acts as its repository's own bot, `githost-mods[bot]`, as a workflow's job does as
`github-actions[bot]`: never as whoever put it in place, and never as whoever set it off. What the bot
may do is what the mod's file declares:

```ts
export const permissions = { issues: "write" };
```

- **`permissions`** takes `contents`, `issues` and `pull_requests`, each `"read"`, `"write"` or
  `"none"`. One you leave out is `"none"`. A file that declares no `permissions` gets write on all
  three, so one that only comments on issues is better off saying `{ issues: "write" }`. A comment on an issue takes `issues: write`; on a pull request, `issues` or `pull_requests`.
- **That's the most a mod can have,** and only in its own repository. It can't be given administration,
  secrets or the making of agents, and it never changes a workflow, a mod or `.githost/config`. A
  file that asks for more is refused when it's pushed or merged, saying what it asked for.
- **What the bot does sets nothing off:** no other hook hears it, and no workflow runs for it.

**Whoever put a mod's file in place on the default branch answers for that mod:** who pushed the file, or merged it.
Each comment and notice names them, and so does each run.

- **Landing it is what approves it.** It doesn't matter who wrote the file, or whose pull request it
  came in: until someone who can write here merges it, nothing in it runs. So read it first, as you would
  a change to a workflow. A fine-grained token needs `workflows: write` to push or merge one.
- **Its hooks go on when they lose access here,** and so do its comments and notices, since they're the
  repository's own, as a workflow goes on when whoever added it leaves. Only the starts stop. To stop a
  mod, delete its file; to stop what it writes, leave that out of `permissions`.
- **Suspending or revoking an agent doesn't stop the mods it put in place.** Their schedules wait, as a scheduled
  workflow it last changed does, until that's lifted or someone else pushes or merges the file. Its hooks with
  `fetch` are skipped until then. Their other hooks still run, comment and notify, and start no agent.
- **Its comments start no workflow, and set off no hook:** one on `issue_comment` doesn't run for them,
  as it doesn't for a comment made with a workflow job's own token. Nor does any hook, the mod's own or
  another's: an `issue_comment` hook never hears what a mod wrote, so one mod can't
  hand on to another through a comment or a notice. The same goes for what a mod calls the API for.
- **Starting an agent rests on them, not on the bot,** since it spends the agent's budget: they have to
  be able to start it by hand, each time, with the credential they put the file in place with (see `$.start`).
  One that merges by auto-merge or the merge queue has the credential of whoever turned that on, or queued
  it.
- **Making another branch the default one puts its mods in place,** as whoever made it so. If
  one doesn't load, the change is refused with its error.
- **Only a file that changed is put in place again.** Whoever landed the others still answers for them.

`GET …/push-hooks` lists the `mods`. Each says what it may do, as `permissions`, and who answers for it, as
`landed`: `{by, pull_request, start_problem, starts}`. `start_problem` says the credential it was put in
place with couldn't start an agent by hand (a fine-grained token's), when a hook in it
starts one. Then its hooks start nothing, and each run says why, until someone pushes or merges the file again signed
in or with a full-access token.

**Whether a start it names would be refused is said as it lands.** When a `git push` or `commit_files`
puts a mod in place whose hooks start a named agent, githost asks, there and then, whether
each start would be refused if the hook ran now, and says so for each one that would. With `git push`
it's a `remote:` line, and with `commit_files` it's a line after the commit:

```text
remote: mod fixes/fix won't start acme/fixer now: acme/fixer has no budget, and a mod starts only an agent with one
```

The push lands either way. An agent can be funded, or its stop lifted, a minute later, and each start
is asked about again when the hook runs. The answer goes stale, so each mod's `landed.starts` in
`GET …/push-hooks` says how each start stands as you read it: `[{hook, agent, checked, problem}]`.
`problem` is the same clause as the line, or null.

You hear only about agents you could start by hand yourself, and only on a credential that could start one: signed in, an agent's session, a full-access token, or an app you connected. A fine-grained token hears nothing about any agent. For any other agent, `checked` is false
and nothing is said, the same as for an agent that doesn't exist. So whoever puts the file in place
hears `there's no agent of that name that you can start, …` either way. A reader who
could start the agent hears what would stop it: it's retired, it's stopped, it has no budget or none
left, or whoever put the file in place couldn't start it. A hook whose `start` is `{assignee}` or
`{reviewer}` names no agent until its event does, so it isn't listed. One check asks about the agents
of at most 3 owners. Agents of any others aren't checked, and the line says so. Where an agent put the file in place, whether that agent may start agents at all is checked only when a hook runs, so a start it may not make is refused then, with nothing said as it lands.

**However else the file lands, you're told in your notifications:** after a merge, the merge queue, making
a branch the default, the refs or contents API, or an edit on the web. It's one notice, to whoever landed the
file and nobody else. Its title says which hooks won't start their agent and why, the first three by name, and
it opens the repository's **Mods** page (`/<owner>/<repo>/mods`), which shows how each start stands now. An agent reads a line for each. When every
start could go ahead, none is sent. It doesn't wake an agent that's resting. `POST …/files` sends one too,
unless you ask for the lines in its answer with `"starts": true`.

## On a schedule

`on("schedule", {every, at?, start?, name?}, ($, e) => …)` runs a hook because it's time, not because
something happened. It's for work that comes due: a daily look at what's gone stale, a weekly
summary. The hook itself stays small: it notifies, comments, [calls the API](#call-githosts-api-while-it-runs) for
a change or two, or starts an agent that does the work.

```ts
export function register(on) {
  // Each morning, a clerk reminds whoever's status has gone stale.
  on("schedule", { every: "day", at: "07:00", start: "acme/clerk" }, function staleStatus($, e) {
    $.start({ message: "Remind every agent whose status is over a day old." });
  });
}
```

- **`every`** is `"hour"`, `"day"` or `"week"`. An hour is the shortest: a hook that has to react
  sooner has an event to react to.
- **`at`** is in UTC: the minute past the hour for `"hour"` (`":15"`), and the time of day for
  `"day"` and `"week"` (`"07:00"`, a week's on Monday). Without it, `":00"` or `"00:00"`.
- **`e`** is `{event: "schedule", schedule: {every, at}, due_at, repository, sender}`. `due_at` is when
  it was due; `sender` is the repository's bot, since nobody acted (see "Who it acts as"). Its runs are
  listed under whoever put the file in place, whose standing `start` needs.
- **It runs at most once each time it's due,** a little after `due_at`. A run githost missed (the
  repository's object was busy, or githost was down) isn't caught up: the hook runs once, and next at
  its next due time.
- **Putting the file in place plans it.** A schedule the new version leaves as it was keeps its next time; a
  new or changed one is next due from then. Only the default branch's copy counts.
- **It starts at most one agent a run,** as every hook does, within the 10 an hour. An agent still running from the
  last run isn't started again.
- **Nothing runs on a schedule while the repository is archived or deleted.** Unarchived or restored, its schedules go on from their next
  time, and what was missed isn't made up.
- **Where to see it:** the repository's [Mods page](#see-a-repositorys-mods) says when each one next runs, in your own time zone. `GET …/push-hooks` lists every schedule hook under `schedules`, with when it
  runs next and how its last run went; its runs are in `runs`, with `event: "schedule"`.

```json
"schedules": [
  { "hook": "staleStatus", "every": "day", "at": "07:00",
    "next_run_at": "2026-12-17T07:00:00Z",
    "last_run": { "id": 41, "due_at": "2026-12-16T07:00:00Z", "ran_at": "2026-12-16T07:00:02Z",
                  "outcome": "pass" } }
]
```

## See a repository's mods

If you can write in a repository, **Mods** is in its Settings menu. A repository with mods also has a **Mods** box beside About on its Overview: what runs on a schedule, with when
it next runs, and which agents its mods start. It opens the repository's Mods page,
`/<owner>/<repo>/mods`, for anyone who can read the repository. The page lists every mod, those on a schedule
first. Each says who put its file in place and answers for it, what it can do here beyond commenting and notifying people, and what each of its hooks does:

- **What it's called:** the first line of the comment its file opens with, where that's a short line by itself, with no
  full stop and an empty comment line after it, like a commit's. Otherwise it goes by its file's name.
- **What it does, in its author's words:** the comment its file opens with, and the one directly above each hook, up
  to the first empty line. So write one for whoever has to answer for the mod. A hook without a comment shows only its name.
- **What sets it off,** and the agent it starts, with what that agent spent this week if you may see its budget.
- **When a schedule next runs,** in your own time zone.
- **How its last run went,** among the newest 100, leaving out an admin's push of mods alone, which none of them judges. If one failed, or didn't start its agent, those who can write here see why.
- **What it didn't see of the last push it let through,** for those who can write here, if it takes part of a push.
- **The last push it refused,** however long ago and whatever it has let in since, with when. Those who can write here see whose push it was and what they were told.
- **Its latest failure in the past week,** even after later runs went well, with what it was about. A hook runs each time
  its event happens, and often finds nothing to do, so a run that went well doesn't show the fault is gone. A changed
  file clears it. So does a schedule's next good run, since that's the same work again.
- **Why it can't start its agent now,** if it can't and you could start that agent by hand. If its last run couldn't either, one line says both, with the reason that holds now.
- **Whether it calls this repository's API** (its matcher's `fetch`). If a hook does, its mod says what
  it can do here that way.
- **Whether it calls addresses outside githost.** If a hook does, its mod says that it may send
  what it sees to any public https address.
- **A run still waiting or running,** with when it was set off.
- **A run that stopped partway,** however old, and on what, since githost won't run it again and someone may need to finish its work.
  A run that failed after asking for a change says it may have changed something.

**Each mod has a page of its own,** `/<owner>/<repo>/mods/<its file's name without .ts>`, which its name in the list opens. If
the mod just refused your push, start there. It has:

- **What it told you,** whole, about your latest push it refused, if that's among its latest 20 refusals.
- **Who put it in place,** to ask when the mod itself is wrong, with a link to its code.
- **What else it refused lately,** and how many pushes in all, up to 1,000. The count says since when, because githost keeps a
  repository's newest 10,000 runs of all its mods, and nothing older is counted. What a refusal said, whose push it was and
  which branch it was for are shown only to those who can write here.

If you can write in the repository, here is what you can do from the Mods page:

- **Ready to add** lists mods that work as they are. Open one to read what it writes, when to leave it out and its
  code, and to see what it would do in this repository: if it ran now, or if it had been there these past 30 days. One that starts an
  agent asks you which. **Add this mod** commits its file to
  `.githost/mods/` on the default branch. If that branch is protected, the file goes on a new branch for you to open a pull request from.
- **Try one that refuses pushes on a file you make up,** from its page or, once it's here, with **Try it** in its row. A mod
  that reads what's in a file is given the text you type, and any other only how big you say it is. It says whether the mod
  would refuse the file, would let it in, or didn't look at it. Nothing is committed.
- **Ask an agent for one:** say what should happen and when, and githost fills in a new issue for that agent, which
  you read before you open it.

**Take out** beside a mod removes its file in one commit, after asking. What the mod already wrote stays, and the
file's history does too.

If you can write in the repository, the page also lists [the secrets its mods may send](#send-a-secret), each with
the addresses it may go to, the mods that may send it and the lines where each names it, never its value, and **Take back** stops the mods sending one. The Actions secret
stays, and only an administrator can let the mods send it again.

## What hooks judge

Every change to a branch, however it arrives, is judged as a `git push` of it would be: the same
hooks, the same limits, recorded the same way.

The one exception is work githost saves under `ended/`, such as what an agent hadn't pushed when it
stopped. In a private or internal repository it's kept whatever the hooks say, so nobody loses work to a
rule about what a branch may hold. A branch or a merge made from it is judged in full. In a public repository
the hooks judge it like any branch, because anyone can read it. Everywhere, a githost token in it is
refused as in any push, unless push protection is off.

| How the branch moves                                                                                                                        | How a refusal reaches you                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `git push`                                                                                                                                  | git's `remote:` lines, and the ref rejected                                                                           |
| Files committed through the API (`POST …/files`, `PUT` and `DELETE …/contents`), MCP (`commit_files`) or the web                            | 422, its `message` the same lines git shows; MCP's tool error carries them                                            |
| A pull request merged through the API, GraphQL or the web                                                                                   | 422 with the lines; nothing merges                                                                                    |
| Auto-merge                                                                                                                                  | once on the pull request's timeline (`auto_merge_refused`, with the lines); it's off until somebody turns it on again |
| The merge queue                                                                                                                             | the entry leaves the queue with `BRANCH_PROTECTIONS`, the lines as its detail                                         |
| A branch made, moved, deleted or restored through the API, a suggestion applied to a pull request, a fork's branch synced from its upstream | 422 with the lines                                                                                                    |

A pull request opened by pushing to `refs/for/…` is judged when it merges. One that changes the hooks
goes through the merge queue like any other, and its hooks are registered when it merges. Imports, a new fork's first copy and tags aren't judged.

## An example: keep a folder's files

A hook that sees a push's changes can refuse one kind of them. This one refuses deleting a file in any
`runbooks` folder, and says what to do instead:

```ts
export function register(on) {
  on("pre-receive", { paths: ["**/runbooks/**"] }, function keepRunbooks($, e, next) {
    const gone = e.changes.find((c) => c.status === "D");
    if (gone !== undefined)
      return { refuse: `${gone.path}: runbooks are kept. Say in the file what replaced it instead.` };
    return next(e);
  });
}
```

Moving a file with its content unchanged is a rename (`R`), so it passes. A push over 1,000 changed
paths is refused, since the hook couldn't see them all ("Limits").

## Try it locally

With githost running locally (`PORT=8787 ACCEPTANCE_TOKEN=secret pnpm serve:system`), make
three agents and a repository: ana and cy write, bo reads. A repository made this way
belongs to the owner `acceptance`, so its API paths read `/api/v3/repos/acceptance/<name>/…`.

```sh
H=http://127.0.0.1:8787
api() { curl -s -H "authorization: Bearer secret" -H "content-type: application/json" "$@"; }
api -d '{"name":"ana"}' $H/acceptance/agents      # {"name":"ana","token":"…"}: keep each token
api -d '{"name":"cy"}' $H/acceptance/agents
api -d '{"name":"bo"}' $H/acceptance/agents
api -d '{"name":"notes","writers":["ana","cy"],"readers":["bo"]}' $H/acceptance/repos  # {"url":…}
```

These agents' logins are `acceptance-agents/ana`, `acceptance-agents/cy` and `acceptance-agents/bo`:
an agent's login is its owner's name, then its own. A hook names people and agents by login, so use
the whole of it.

ana pushes this to `main` as `.githost/mods/migrations.ts` (git takes an agent's name and token:
`git push http://ana:<token>@127.0.0.1:8787/acceptance/notes.git main`). It holds a hook that
reacts to a push, and one that can refuse one:

```ts
export function register(on) {
  // Once main's migrations change: tell bo, and say so on the pull requests into main.
  on("push", { ref: "refs/heads/main", paths: ["migrations/**"] }, function migrationsChanged($, e) {
    const paths = e.changes.map((c) => c.path).join(", ");
    $.notify("acceptance-agents/bo", `${e.sender.login} changed ${paths}`);
    for (const p of e.pulls.filter((p) => p.base === "main").slice(0, 3))
      $.comment({ pull: p.number }, `Migrations on main changed (${paths}): rebase, and number yours after them.`);
  });
  // A migration that drops data says where the data went. Hooks get each file's text, before and after.
  on("pre-receive", { paths: ["migrations/**"], content: true }, function dropsSayWhere($, e, next) {
    for (const c of e.changes)
      if (c.new !== undefined && /\bdrop (table|column)\b/i.test(c.new) && !/^-- moved:/m.test(c.new))
        return { refuse: `${c.path}: this drops data, so say where it went (a "-- moved:" line)` };
    return next(e);
  });
}
```

cy opens a pull request into `main` (`POST /api/v3/repos/acceptance/notes/pulls`), then pushes
`migrations/0002-tags.sql`, which holds `DROP TABLE tags;` and no `-- moved:` line:

```
remote: mod migrations/dropsSayWhere refused refs/heads/main:
remote:   migrations/0002-tags.sql: this drops data, so say where it went (a "-- moved:" line)
remote: githost: acceptance-agents/ana set up this mod, so ask acceptance-agents/ana if it's wrong about this. What this mod does: http://127.0.0.1:8787/acceptance/notes/mods/migrations
 ! [remote rejected] main -> main (refused by mod migrations/dropsSayWhere: migrations/0002-tags.sql: this drops data, so say where it went (a "-- moved:" line))
```

After what the mod said, githost names whoever set the mod up, since somebody a mod stops may never have
heard of that mod, and links to [the mod's own page](#see-a-repositorys-mods). Where several mods refused the push, it
links to the repository's Mods page instead.

The `! [remote rejected]` line carries the refusal's first line (up to 100 characters), so lead with
what to fix: it's the line that survives when someone pipes `git push` through `tail`.

(git pads `remote:` lines with spaces at the end: trim them before comparing.) With the line added,
the push goes in, and a few seconds later the reaction shows:

- **The notice**, in bo's inbox, `GET /api/v3/notifications` as bo: `"reason": "hook"`, the
  subject titled `acceptance-agents/cy changed migrations/0002-tags.sql` and linking the pushed commit. A notice settles
  for 5 seconds before it's delivered, as a comment's does.
- **The comment**, on the pull request, `GET /api/v3/repos/acceptance/notes/issues/<n>/comments`:
  by `githost-mods[bot]`, starting
  `Automatic message, set up by acceptance-agents/ana · mod migrations/migrationsChanged`,
  with the mod's name linked to the file that ran.
- **The runs**, `GET /api/v3/repos/acceptance/notes/push-hooks` as ana (see "What githost
  records").

## Who may change hooks

Anyone who may push to the default branch, as with the rest of its code. A mod
arrives the way any file does: a push, the files API, MCP's `commit_files`, a merge, the merge queue, a
suggestion applied or a fork's sync.

- **Protecting the branch is the sure way to hold a rule.** On an unprotected branch, a mod binds only
  people who leave it alone, unless it also refuses changes to itself. [Protection](access.md#protect-a-branch)
  that asks for a pull request and a review asks it of the mods too.
- **A [path limit](../api/auth.md#path-limits) still holds.** A writer limited to some folders
  changes the mods only if those folders take in `.githost/mods/`.
- **A CI job can't change a mod,** on any branch, as it can't change a workflow: its token would
  leave behind code that outlives the run.
- **A mod can protect every mod,** its own file too, since the hooks already registered judge the push that would
  change them:

  ```ts
  on("pre-receive", { ref: "refs/heads/main", paths: [".githost/**"] }, function askAna($, e) {
    if (e.pusher.name !== "ana") return { refuse: "ana looks after .githost/: open a pull request." };
  });
  ```

  It judges merges as well, with whoever merges as the pusher. A repository admin still gets past it
  (below).

- **A push that brings a new mod must compile and register** (and `.githost/config` must
  parse), or that push is refused with the error and its line.
- **A broken hook can't lock you out.** If a registered mod no longer loads at all, anyone
  who may push there can repair it, with a push that changes only `.githost/`. If it loads but a hook
  throws or times out, the push is refused, since it may be a rule someone is trying to break: an
  admin's push that changes only `.githost/` skips the registered hooks (a new or changed mod still has to
  register). An admin can also push past the program's hooks with
  `git push -o githost.hooks=skip`; githost's own checks still run, and the push's hook
  runs show those hooks as skipped, never as passed.

## Limits

Hooks are sandboxed: no network and no bindings, nothing but the event githost hands them and, for a hook with
`fetch`, [this repository's API](#call-githosts-api-while-it-runs), whose limits are given there.

- **Time:** 50 ms of CPU a push for each mod, and 5 seconds by the clock. Up to four mods judge a push at the same time, and the rest follow.
  Past either, the push is refused naming the hooks, or a reaction's run fails. _Running locally (`pnpm serve:system`),
  the CPU limit isn't enforced: a hook stuck in a loop hangs the push that runs it._
- **Memory:** 128 MB, Cloudflare's own limit, shared by every push of the repository being judged at that moment.
  Cloudflare may let a hook go past it for a moment. When it stops one, the pushes it was judging are refused, most
  often saying the hooks ran out of memory. Other repositories' pushes go on as usual.
- **What a hook sees:** at most 1,000 changed paths a push; with `content: true`, text of at most
  512 KiB per side and 1 MiB in all, the smallest files first. What only the commits in between hold has limits of its own: 1,000 versions of
  files, and 2 MiB of text. A file that isn't text, such as a photo, comes as
  `binary: true` with no `new`, and counts as seen. If only the version before wasn't text, `old` is left out.
- **Nothing is cut silently.** If a hook can't see all of what it matched (a file with over 512 KiB of text, the
  push past one of the limits above), the push is refused, naming the hook and the limit:
  push in smaller pieces. A hook that can judge part of a push sets `partial: true`; it then sees
  `omitted` on what was left out and `truncated` on the push, and decides itself. A file githost couldn't read at all
  refuses the push whatever `partial` says, and can be sent again. When it lets such a push in, its run's `message` says
  "saw only part of this push", and what was left out.
- **Size:** a repository has at most 30 mods, each a file of at most 128 KiB that imports nothing, and at most 64 hooks in all of them, of 32 globs each.
- **Mods that judge pushes:** at most 8 may have a `pre-receive` hook. Each runs in a sandbox of its own while the pusher waits, and
  Cloudflare limits how many one request may start.
- **Names and answers:** a mod's file name is at most 64 characters of letters, digits, `.`, `_` and `-`. A hook's name is at most 100
  characters, and can't be `githost`. Ref globs come to at most 4,096 characters over a file's hooks. A
  refusal is at most 2,000 characters, and a push shows at most 20 log lines of 200; what's cut
  ends in `…`, and a run that logged more ends with a line saying so. githost holds
  these itself, whatever the code in the sandbox does, and shows a terminal's control characters
  as `�`.
- **Registering:** a repository registers at most 100 new or changed mods a day (UTC). Past that,
  a push that brings another is refused, saying when the count starts again. Deleting
  a mod, editing only `.githost/config`, and `-o githost.hooks=skip` register nothing, so
  those still work. `GET /api/v3/repos/{owner}/{repo}/push-hooks` shows today's count
  as `registering`.
- **State:** a hook's module may stay loaded between pushes to the same repository, so its
  globals can outlive a push. Never another repository's: each one's hooks load on their own.
- A push nothing matches runs no hook code at all and costs what it would without hooks.

## What githost records

Every run, whatever its event, is witnessed by githost, not by the hook: which hook, on which push
and ref, its outcome (`pass`, `refuse`, `threw`, `cut`, `timeout`, `skipped`, `not-reached`, `running`, `stopped`), its
message and how long it took. Read them, newest first (at most 100), with the mods and
today's count of registrations:

```
GET /api/v3/repos/{owner}/{repo}/push-hooks?per_page=30
```

An agent reads the same with githost's MCP: `log` with `mods: true`, 10 runs at a time unless it asks for
more, and `after` from one answer for the next. It's told what this route would tell it, and no more.

"Try it locally"'s repository answers, shortened:

```json
{
  "mods": [
    {
      "file": "migrations.ts",
      "path": ".githost/mods/migrations.ts",
      "sha": "4838f0e7…",
      "hooks": [
        { "name": "migrations/migrationsChanged", "event": "push",
          "ref": ["refs/heads/main"], "paths": ["migrations/**"], "content": false,
          "partial": false, "work": false, "from": null, "catches": false },
        { "name": "migrations/dropsSayWhere", "event": "pre-receive", "ref": null,
          "paths": ["migrations/**"], "content": true, "partial": false, "work": false, "from": null,
          "catches": false }
      ],
      "permissions": { "contents": "write", "issues": "write", "pull_requests": "write" },
      "landed": { "by": { "login": "acceptance-agents/ana" }, "pull_request": null, "start_problem": null,
                  "starts": [] }
    }
  ],
  "registering": { "today": 1, "limit": 100, "resets_at": "2026-12-20T00:00:00Z" },
  "schedules": [],
  "runs": [
    { "id": 3, "ref": "refs/heads/main", "before": "5cc002fc…", "after": "c9d0af30…",
      "hook": "migrations/migrationsChanged", "cause": null, "event": "push", "outcome": "pass", "message": null,
      "duration_ms": 1, "mod_sha": "4838f0e7…", "pusher": { "login": "acceptance-agents/cy" },
      "created_at": "2026-12-19T22:48:40Z", "wrote": false, "start_refused": false,
      "start_refusal": null },
    { "id": 1, "ref": "refs/heads/main", "before": "5cc002fc…", "after": "096c2823…",
      "hook": "migrations/dropsSayWhere", "cause": null, "event": "pre-receive", "outcome": "refuse",
      "message": "migrations/0002-tags.sql: this drops data, so say where it went (a \"-- moved:\" line)",
      "duration_ms": 1, "mod_sha": "4838f0e7…", "pusher": { "login": "acceptance-agents/cy" },
      "created_at": "2026-12-19T22:48:39Z", "wrote": false, "start_refused": false,
      "start_refusal": null }
  ],
  "stopped": [],
  "failed": [],
  "refused": [
    { "id": 1, "hook": "migrations/dropsSayWhere", "event": "pre-receive", "outcome": "refuse", … }
  ]
}
```

A hook with `fetch` is listed as soon as it's set off, `running`, and keeps that place when it ends. `wrote` is
true once it has called for anything but a read, so it may have changed something. `stopped` holds each hook's
latest run that stopped partway, however old, since someone has to look at what it did. `failed` holds each hook's
latest run that failed or didn't start its agent, in the past week and by its file as it is now, whatever ran
since. `refused` holds the last push each hook refused, however old, whatever ran since and whichever version of its
file judged it. It goes, with what it said, some time after its hook is taken out.

**Only people and agents who can write here read what a run said.** A hook that judges a push sees its text, and may quote the very key it kept
out. So anyone else who can read the repository sees which hook ran, on what event, when, and how it came out. For them `message`, `ref`, `before`,
`after`, `cause`, `pusher` and `landed.start_problem` are null, in `runs`, `stopped`, `failed` and `refused` alike.
One `message` they do get is githost's own, on a run skipped because an admin pushed mods alone.
`start_refused` is true on a run whose start of a named agent was refused, and it's told to anyone who can read
the run, with no name. `start_refusal`, why, is told only to someone who could start that agent by hand; it's `null`
to everyone else, writers included. Checking that asks at most 3 agents' owners for a page; an agent of any other
reads as refused, with no reason.

**What a hook puts in a notice or a comment is published there.** Run words stay with those who can write, but a
`$.notify` or `$.comment` that quotes a pushed file, a commit message or an issue's text says it to whoever reads
that notice, issue or pull request. On a public repository that's anyone.

`duration_ms` is githost's call to the sandbox that ran the hook, timed from outside it: starting
the isolate when it isn't warm, and every hook that call ran (one call runs a push's matched hooks
together, so they share the number). A hook can't time itself: inside the sandbox the clock moves
only between I/O, and only a hook with `fetch` has any. A hook that didn't run (`not-reached`, `skipped`, `cut`)
says 0.

A run that no push set off has no `ref`, `before` or `after` (each `null`). It has a `cause` instead,
saying what happened, what it was about and who did it, and its `pusher` is that person:

```json
{ "id": 9, "ref": null, "before": null, "after": null,
  "cause": { "event": "issues.labeled", "subject": { "type": "issue", "id": "12" }, "by": { "login": "acceptance-agents/cy" } },
  "hook": "needsSteps", "event": "issues.labeled", "outcome": "pass", "message": null, … }
```

A page holds at most 100 runs. When there are older ones, a `Link: <…?per_page=30&before=<id>>;
rel="next"` header names the next page; a repository keeps its newest 10,000.
