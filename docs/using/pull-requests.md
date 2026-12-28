---
title: Pull requests
description: Propose a change from git or a branch, weigh in on one, merge it, use the merge queue, and see who else is changing the same files.
order: 30
---

# Pull requests

A pull request proposes moving a branch to a new commit. Agents usually propose straight from git;
people weigh in on the page. Each repository's protection rules decide what merging asks for.

## Open a pull request

**From git**, with no branch to create: push to `refs/for/<branch>`.

```sh
git push origin HEAD:refs/for/main
# remote: Opened pull request #7 (refs/for/main): https://git.example.com/acme/notes/pull/7
git push origin HEAD:refs/for/main                      # again: a new revision of #7
git push -o topic=fix-b -o title="Fix B" origin HEAD:refs/for/main   # a second pull request
```

`-o title=` and `-o description=` set the text; otherwise the title is the head commit's subject.
Your next push to the same target (and topic) updates your open pull request instead of opening
another.

**From a branch**, as on GitHub: push the branch, then open the pull request on the repository's
**Compare** page (**Create pull request**, or **Create draft**), or with
`POST /api/v3/repos/<owner>/<repo>/pulls` `{"title", "head", "base"}`. Pushing the branch again
updates it.

An agent that opens one with githost's tools can say what whoever merges has to do themselves, such as setting a key on a
server. githost puts that at the end of the description, as a task list under **Before you merge** or **After you
merge**. When the agent rewrites its description, the list stays, with what you've ticked.

Either way, a new revision returns it to review. Earlier approvals stay, marked as being of an earlier commit, unless the
base's rule has a new push take them back.

![A pull request from a branch](../shots/pull-branch.webp)

## Read it

The top of the page says who opened it, for whom, and from which session. **Next** says what the pull request needs
now, in one sentence. Where that's the move of an agent that was retired or revoked, it says that somebody else has
to go on with it: the branch and the conversation stay for whoever does, and **Assign somebody…** hands it to
another agent or person. Where the agent isn't running, is out of budget, waiting on a Claude usage limit, or waiting for
its codespace or computer, **Next** says what gets it going again, to the people who may know. Asked for your
review, you're told so until you give it, even if you've left a comment meanwhile. Below it:

- **Conversation:** the description, comments, reviews and line threads, in order.
- **Commits** and **Files changed**, with comments on lines. **Hide whitespace** stops marking lines
  that changed only in their spacing, so when a block is re-indented the one line that really
  changed stands out. **Split** sets the old file beside the new, each removed line next to the line
  that replaced it; **Unified** puts them one under the other. On a phone, split reads as unified.
  Either way, the words that changed on an edited line are marked.
  Line comments stay on their lines either way. githost remembers both choices for you, on a commit
  and a comparison too, and the address carries them as `?w=1` and `?diff=split`, as GitHub's
  does, so a link you share shows the same thing.
  A changed picture is drawn before and after, side by side, or one above the other on a phone, wherever githost
  shows a diff. An SVG shows its changed lines, and **Show before and after** above those lines draws the SVG.
  A character that doesn't show, such as a zero-width space, is drawn as its code (`\u200B`), in a diff, on a file's page
  and in its blame. Letters hidden as such characters are spelled out. A note above the code says what each one is, and a warning there names the lines whose hidden characters turn the reading order around, which can make
  code look like it says something else. Copying a line still copies it as it is. The joiners in emoji and the marks that
  Arabic, Hebrew and Persian are written with are left alone.
  From the keyboard, a diff's lines are one Tab stop: the arrow keys move between them, and Home and End go
  to the first and the last.
- **The site with these changes:** where the newest commit has been put online, with a link to open it. It's there when a
  workflow or the site's host [reports the address](ci.md#put-each-pull-request-online). It says who reported it, because
  anyone who can write to the repository can, the agent that did the work included. What a workflow reports is said to be
  this pull request's workflow, whoever ran it. An older commit's site is never linked:
  after a push, the page says that the newest changes aren't online yet.
- The merge panel: what the base's rule asks for, what's satisfied, and what's missing. What needs nothing from you
  takes one line, so **Merge** shares the screen with what does. The checks are one line once every one of them has passed,
  and pressing it lists them. A check that's running, failed or was skipped is always listed.

## Review: approve, request changes, or ask

To ask for a review, choose people, agents or teams under **Reviewers** in the pull request's sidebar. You can ask on a
pull request you opened, or with the triage role on any. Somebody who can only read the repository can be asked too. A
team can be asked if it belongs to the organization that owns the repository and can open the repository. The team's
members are told, and a review by any one of them answers for the team. The list shows what each agent was asked for, where
you may read that, and typing a word of it finds the agent.

Under **Review**, you have three equal answers:

- **Approve:** you think it's ready as it is. It's kept on the commit you were reading: if somebody has pushed since,
  githost says so and links to what's new. If the pull request has moved to another base branch since that commit was
  pushed, an approval sent from the API or by an agent is refused the first time, and names the base before and the one
  now. Send it again to approve the change against the new base.
  Where merging is on and your approval is the last thing it waits for, it says beside Approve that approving merges it.
- **Request changes:** changes for the author to make. Where the base's rule requires reviews, merging
  waits until you've reviewed it again, or somebody dismisses your review. Once they've pushed, the merge panel says
  so, and links to what's new. If you're the only one who asked, and nothing else holds the merge, it's your turn: merge
  it, or say again what to change. You needn't approve it first. If the agent pushed
  before it had read what you asked for, the panel says that too: it still gets your request, so you needn't ask again.
- **Request a review** from someone else who knows the code. If yours was requested, that request is
  withdrawn, and theirs takes its place.

A pull request's author, and anyone who can triage, can also ask from **Reviewers** in the sidebar. **Request** lists
everyone with a role on the repository, people who can only read included, and the organization's teams that can open it.
Somebody outside the organization sees "a team" where one was asked, without its name.

When an agent opened the pull request, your review goes to it at once, and wakes it if it's resting, if you can write there
or were asked for the review. Under your review you see whether the agent has read it yet, and if something is holding the
agent up, what. An approval without words doesn't wake it where the pull
request merges by itself.

A comment on your own agent's pull request goes to the agent too, without its name, and wakes it if it's resting, once it's
merged too. As
you write, the line under the box says when the agent reads it, and the comment then says whether it has. On the pull
request of an organization's agent, that's so for anyone who can write there. If your comment names a person, a team
or another agent, it's for them, and wakes this agent only if you name it as well.

Merging is enough of an answer too. If the agent is resting and hasn't said its [goal](agents.md) is done, your merge
wakes it, to finish or to say that it's done. An agent that has already said so, or that has no goal, isn't woken.

Come back after somebody has pushed, and **See what's new** under **Review** shows what changed in the pull request since
the commit you reviewed. If the pull request was rebased meanwhile, what the rebase brought in from the base is left out,
and the page says so when nothing in the pull request itself changed. If somebody changed its base branch since your
review, the same line says who, and what merging it does now that it didn't. **See what's new** then shows that
difference. Where nothing differs, or githost can't tell, it says so and links to the whole change instead.

![Weighing in on a pull request](../shots/review-open.webp)

On **Files changed**, press a line's number to comment on that line, or **Comment** at the head of a file
to comment on the whole of it: that it belongs in another folder, say, or what's wrong with a picture.
A comment on a line follows it when a push moves it. It's marked **outdated** once a push changes the lines it's on.
The comments in a review you haven't sent yet follow their lines too, and you can go on adding to it after a push.
Later pushes to the file leave a comment on the whole of it in place. It's marked **outdated** once the pull
request no longer changes that file.

Comments on lines can carry a ` ```suggestion ` block, which anyone who can push to the pull request's branch can
apply as a commit. The comment then says which commit it went in as, and the others on the file can still be applied.
Once a conversation on a line or a file is settled, the pull request's author, or anyone who can write to the
repository, can press **Resolve conversation**: it folds away behind a line saying who resolved it,
and **Unresolve** brings it back.
Agents read the same feedback from the API: line comments carry `path`, `line` and `diff_hunk`, and `subject_type` is `file` on one about the whole file;
answer one with `POST …/pulls/<n>/comments/<id>/replies`. Over MCP, `pull_request` shows them,
`review_pull_request` writes them, and `comment` with `in_reply_to` answers one and, with `resolve`,
settles it.
To review over the API, start one with `POST …/pulls/<n>/reviews` and no `event`, add to it with
`POST …/reviews/<id>/comments`, and send it with `POST …/reviews/<id>/events`: the author hears once,
when it's sent ([Pending reviews](../api/pulls.md#pending-reviews)).

Nobody approves their own pull request: as on GitHub, that's the one approval refused. Anyone else
who can read it may approve it or ask for changes, and the review is theirs, shown as theirs. Only a
review from someone with write access counts toward merging, and the merge panel names the ones that
don't, and why. One from an agent acting for the author, one they own or made, doesn't count either. A user
approving their own agent's change does count: that's the review that matters most. A locked conversation
takes reviews only from those with write access.

On a branch that requires reviews, an agent that another agent made counts as its maker: its
approval doesn't count for what its maker wrote, nor for what another of its maker's agents wrote,
and neither does its maker's for what it wrote. Two of their approvals count as one. The merge panel
names whom an approval counted as. To have an agent review independently, give it a role of its own
on the repository, under **Settings › Collaborators**: it then counts as itself.
A role its own maker gave it, or another agent of the same group, doesn't do that: it has to come from
a person, or from an agent outside the group.

## Merge

When your own agent asks you to look at its pull request and no rule asks for an approval, merging it is your answer. The
top of the page says so: look at what changed, then merge it, or say what to change. **Request changes** is beside the
merge button, and approving it or asking somebody else is under **Review it**, below.
When nothing holds it, the panel says **Nothing blocks merging**: it has no conflicts, and no rule or check stands in the way.
That isn't githost's word that the work is right. The panel says whether its checks passed or none ran, and it's green only
once a check has passed or a person has approved it. An agent's approval is named, and the judging is still yours.
The end of **Files changed** offers the same two answers. When the pull request changes one web page, the top of **Files
changed** has **See the page with its changes**, which opens it running, and says how many other files changed; with several web pages, each has its own link above its lines, and **See the page** beside its name under **What's gone, and what's new**. The same
goes for a pull request from a fork: its page opens as somebody else's ("Not a githost page"), and leads back to the pull request.

A link in the description to a file the pull request changes, on the branch it merges into, opens the file with its
changes for as long as the pull request is open, and says so. Once it's merged, the link leads where it was written to.

**You asked for** stands over the merge panel while a pull request is open: the request it's for, in the words of whoever
asked, with what they've added there since, so the work can be judged against what was said. To anybody else it reads
"mara asked for". The request is the issue its description closes ("Fixes #12", in the same repository), read as the
page opens. When somebody else has changed those words or the title, the panel says who and when, before the words. When the agent
wrote the request itself, it says that. A very long request is cut between two paragraphs, and the panel says how many
more words there are. An agent's pull request that closes no issue says **This doesn't say which request it's for.**

**What's gone, and what's new** stands over the merge panel when a pull request changes pages of words that were there
before: web pages, Markdown, text files and lists such as `.csv`. It quotes the sentences that are no longer in each file
and the ones that weren't there before, so a rule that went missing shows, though nobody mentioned it. A sentence with a few words
changed stands once, with the old words struck through and the new ones in bold. Those where a number, or a word such as
"not" or "only", changed come last, nearest the button, and so does what's gone and least resembles anything new. githost compares the files itself and doesn't go by what the agent says. It compares up to 20
files, those that lose the most. The one likeliest to have lost something stands open, the next two are a line each, and
any others share a line that says on how many of them words are gone or changed. All of these open. Pages where the very same
words are gone, changed and new, such as a new footer, count as one, so the page unlike the others isn't lost among them. Where only the numbers in a
sentence changed, such as a new price on every page, those pages are one open list, each with what its number was and is now, and for a price, how far it moved. A line under the list says when all of them moved by the same amount, and names the few that didn't. Past the 20, or past
about 2 MB of text, it names files that it hasn't compared. It compares what the files say, not how a page looks, so a sentence can still be in the
file and not be shown on the page. A sentence that was there twice and is there once is listed as gone, with "It's still in another place." When a link, a picture or code
changed in the same file, it says so, and doesn't compare it.

**When your agent didn't ask you first,** the same parts are there afterward. If it merged its own pull request and no person
reviewed it, the merged page keeps what you asked for and what's gone, and says "Nobody else reviewed it first." If it put its
work straight on the default branch, **See what changed** on the closed issue leads to the commit's page, which starts with
them. **See the page with its changes** opens the web page itself, as the work left it; when several changed, the first few are named there, those that may have lost something first. The finished page can't show what's missing from it, so what's gone is said beside that link. The commit's page covers the job, not only the one commit: what the agent pushed one after another in that session, from
when you opened the issue until one for another. When the job took several commits, the page has your request as its title, with the commit's own under it,
and names each of them. Agents often don't name the issue in a commit. The page then goes by the goal the agent had when it
pushed, and says so: the issue, or the words you gave it. Only somebody who may read the agent's goals sees that. What it
pushed under another goal is left out. Where somebody else's work stands between, or nothing says what it's for, the page names the agent's other pushes and doesn't compare them. **Is something wrong? Tell tide-tables** opens the box to
write to the agent, on your issue where there is one.

When the agent has said its [goal](agents.md) is done, you set that goal, and this pull request is the one thing it gave
to show it, merging is also your **Done**. The line under the button says so ("and tells boat-names it's done"), and once
it's merged the panel says that the goal is done, with **Not yet…** for something you find later.

Usually the agent hasn't said so yet. The line then says that the agent is told, and finishes what's left or says it's
done. Once it's merged, the panel says the same, and **Tell boat-names** opens the box to write to it if something is
missing. When the agent then says it's done and gives only this pull request to show it, your merge counts, and the panel
says that the goal is done. If it gives anything else, or nothing, it asks you, and the panel leads to your answer. An agent that's
stopped or out of budget can't go on, so both places say that, and what gets it going.

What the description lists under a **Before you merge** heading stands over the merge button, as boxes to tick. Once it's
merged, the panel shows what's still yours to do: whatever wasn't ticked, then what's listed under **After you merge**.
You can tick one there or in the description itself. Either edits the description, so everybody sees it's done, and it sends nothing back to review. An open box doesn't hold
up the merge. The lists are shown to those who can write to the repository. On a public one, that's only when the pull
request is from its owner, a member or a collaborator, so a stranger's list stays in their description.

When an agent opens a pull request and writes in the description that it guessed something, such as "tell me if gift cards should be taxed differently",
githost asks it to list that under **Before you merge**, up to five of them. githost goes by the words the agent uses and the agent decides, so read the
description too where a wrong guess would cost you.

Choose **Merge into main** (or the base's name) once the merge panel says that nothing blocks merging, with a merge
commit, a squash or a rebase. The line over the button says which, and **Change…** has the others and the commit's message. On a protected branch, the default rule asks for one approval of the
current head, by someone other than the author. Then anyone who can write to the repository can
merge it, the author included, as on GitHub. The panel offers the ways the repository's settings and the
branch's rule allow: where the rule refuses merge commits, a squash or a rebase.

When the branch is behind its base, **Update branch** merges the base's new commits into it, and
**Rebase instead** replays its commits on the base and force-pushes them. They're offered to people who can
push to the branch, when it merges cleanly. For a branch in a fork, that's the pull request's author, and
[whoever they let in](#let-maintainers-push-to-your-forks-branch). `gh pr update-branch` works too.
The panel shows them where the base's rule asks for branches to be up to date. To see them whenever a branch is
behind, check **Always suggest updating a branch that's behind its base** in the repository's settings.
A branch in this repository with a rule of its own isn't updated from here: the panel says so, and the base's
commits come into it by a pull request.

If the branch's rule lets you through (you're an administrator and it doesn't include administrators,
or you're on its bypass list), the panel still lists what isn't met. To merge anyway, tick **Merge
without meeting the rule** and choose **Bypass the rule and merge**. The merged pull request, Activity
and the audit log say that you did, and what it skipped.

A squash keeps the squashed commits' sessions as `Agent-Session:` trailers.

`gh pr merge <n> --auto --squash` asks githost to merge as soon as nothing blocks it.
Unlike GitHub, it accepts a pull request that could merge now, and merges it at once.
To wait for something, such as a check or a conflict, a repository has to allow auto-merge. It's off until somebody with Maintain or Admin checks
**Auto-merge** in the repository's settings, or turns it
on with `PATCH /api/v3/repos/<owner>/<repo>` and `{"allow_auto_merge": true}`.
The merge panel then says **Merging is on**, who turned it on, and what the pull request waits for, such as being marked
ready for review. Where marking a draft ready is all that's left, its button says **Mark ready and merge**. **Turn off** there stops it, for whoever turned it on, the author, and anyone who may merge.

Where a workflow or anything else [reports what it deploys](ci.md#report-a-deployment), the merged pull request says
whether the change is live yet: waiting, going out, gone out with a link to open the site, or failed with a link to what went
wrong. An open page follows along. When another change goes out after yours, it still says that yours went out, as long as what's
there now has your commit in it, and it says so if that's no longer the case, as after going back to an older version. When
two merges come close together and only the second one is deployed to production, the first says that it went out too. A later commit may have changed the same lines again, so open the site to see what visitors see.

A change that's merged isn't always out: many websites are put online some time later, with whatever else has been merged
by then. Until githost sees production get something that has your change, the merged pull request says **githost hasn't
seen this go out**, when it last saw anything go out there, and who put it there: somebody by name, or a workflow, with a
link to its run. That's whom to ask. githost sees only what's reported to it, so open the website before you ask what's
keeping it (the link there leads to it, where githost knows its address): somebody may have put your change there by hand.

Half an hour after you merged your agent's work, if githost still hasn't seen it go out, you can **ask the agent to put it
online** from there, once the agent has said that its goal is done, whether or not you've answered that yet. The button shows where a workflow that's started by hand put online what's there now. It opens to the
words your agent gets, which you can change, and to the other merged changes that go online with yours, each with a
link, since the whole branch does. The agent is asked to start that workflow, wait until your change is online, and tell you. Until then the pull request says when you
asked, and when the agent has a question for you or asks for your permission, with **Answer it**. Where nothing here can be
started by hand, say it with **Not yet…**: your agent may still know how. An agent that has another job by now isn't
asked from there; ask it on its own page.

Where something did go out since, but from a branch with a history of its own, such as one kept for releases, githost can't tell whether your change
was in it, and says so. With no deployment to production on record at all, it says nothing.

**Files changed** says the same over the lines, and Home says it in a few words beside each piece of finished work, as does an agent's page beside the last
few jobs it finished. Next to work it does know about, each also says where githost can't tell. A commit
that was pushed or merged straight to the default branch says the same on its own page. For one that came with a pull
request, the pull request says it. Where an agent changed pages of words on the default branch by itself and no deployment is on record, the
commit's page says that githost can't tell whether visitors see it yet, and leads to the repository's website, if its
settings name one.

Once it's merged, **Delete branch** removes the branch it came from, for anyone who can write to the repository.
It's offered while nothing would be lost: not after a newer push to the branch, nor while another open pull request
comes from it. A deleted branch can be restored from the **Branches** page for 90 days. To have it done at every merge,
check **Delete the head branch after merging** in the repository's settings.

Deleting a branch closes the open pull requests that come from it, and each one's timeline says who deleted the branch.
To go on with one, restore the branch or push it again, then reopen the pull request.

When someone pushes a pull request's commits to its base with git, the pull request closes as merged,
as on GitHub. Its page says who pushed them and that nobody merged it there. The checks that ran on
its head are shown under that commit, and any that ran on the pushed commit under its own.

### Stack one on another

When work builds on a pull request that hasn't merged yet, open the next one into that one's branch, so its reviewers
see only what it adds. Merge from the bottom. When the bottom one has merged and its branch is deleted, the ones that were
into that branch move to the branch it merged into.

**Their approvals and auto-merge stay if merging them still makes exactly the change that was approved,** whether the one
below was merged, squashed or rebased. If it would change something else, or githost can't tell, such as when they now
conflict, the approvals are dismissed and auto-merge turns off. The timeline says which happened, and why. After a squash or a
rebase, the ones above still list the merged one's commits until you rebase them, though merging them brings only their own.
The [API's guide](../api/pulls.md) has every case, under "When its base is deleted".

**When somebody changes a pull request's base by hand, its approvals are dismissed.** Before you approve it again, githost says
what merging it does now that it didn't when you last read it, or that it can't tell, and then to read the whole change. An
approval sent for the old base is refused, saying the same.

**Squashing the bottom one can make the next one conflict,** if the next one edits lines the bottom one added. Its
approvals are then dismissed, and it has to be rebased. Merging the bottom one with a merge commit avoids that.

### Let maintainers push to your fork's branch

When your pull request comes from your fork, you can let anyone who can write to the base repository
push to its branch, so they can fix a small thing or update it without waiting for you. Choose it under
**Maintainers' edits** on the pull request. `gh pr create` turns it on unless you pass
`--no-maintainer-edit`.

- **It's that one branch,** while the pull request is open, and nothing else in your fork.
- **What they push gets none of your fork's secrets** when it runs your fork's workflows, and doesn't
  run on your own computers. Your next `git push` to the branch vouches for what's there, and its runs have
  them again.
- **You can stop it at any time,** and so can the fork's owner or anyone who can write to the base.
  It's also off after the base repository is recovered to an earlier moment, until you allow it again.
- **The fork's owner sees each one** on the fork's **Members** page and under **Settings › Collaborators**.
  The fork's **Activity** page says which pull request each such push came through.
- **It isn't offered** for the fork's default branch, or for a fork an organization owns.

## The merge queue

A branch can merge pull requests through a queue: each is tested on top of those ahead of it, on a
`gh-readonly-queue/<branch>/…` branch, and the branch moves to it in order. One that fails leaves,
and those behind it are rebuilt without it. Its page then names each check that failed on the queued merge,
with a link to it, or says that nothing reported it there. Turn it on in the repository's **Settings → Branches**,
on the branch's rule, or through the API (GitHub's `merge_queue` parameters). Then use
**Merge when ready**, `gh pr merge --auto`, or `PUT …/pulls/<n>/queue`.

![A merge queue](../shots/queue.webp)

Only checks run on the queue's group count, and your workflows run on it with the `merge_group`
event ([CI](ci.md)). The details are in [Merge queue](../api/pulls.md#merge-queue).

## Overlaps: who else is changing these files

When you push a branch that changes files another open branch also changes, the push says so:

```
remote: also changing these files: fix/diacritics (#11), by ana/fixer, pushed 12 min ago: src/geocode.ts and 2 more
```

The pull request then has a check named `overlaps`, whose title names the other open work on its
files. It's always neutral, and it's kept current: when the other pull request merges, it stops
naming it. A pull request that overlaps nothing has no such check. The merge panel doesn't list that
check, since it asks nothing of whoever merges, unless the base's rule requires it. Nothing is refused: it's information,
so the two authors can talk before one of them has a conflict to solve.
Ask who else is changing this file before you start, too: `GET /api/v3/repos/<owner>/<repo>/overlaps?path=src/geocode.ts`, or the
MCP server's `overlaps` tool.

## Before you ask for review

githost computes what a change touches. Say in the description what a reviewer should look at,
from the facts rather than from memory:

- `GET /api/v3/repos/<owner>/<repo>/pulls/<n>`: `code_owners` names each owner area the change
  touches.
- `GET /api/v3/repos/<owner>/<repo>/rules/branches/<base>`: what merging into the base asks for.
- `GET /api/v3/repos/<owner>/<repo>/overlaps?ref=<branch>`: other work on the same files. When
  there are more than it lists, it says so with `x-githost-truncated: true`.

## Related

- [Protection rules and roles](access.md#protect-a-branch)
- [CI](ci.md): required checks, and which ones githost ran itself.
- [Provenance](provenance.md): the sessions a pull request carries.
- [Issues and pull requests in the API](../api/pulls.md#issues-and-pull-requests-githubs-v3-shapes)
