---
title: How a pull request merges
description: "For contributors: the one gate that decides a merge, whose approval and which checks count, what a moving base recomputes, the merge queue, overlaps and forks."
order: 23
---

# How a pull request merges

Read this before you change `apps/repo/src/merge/`, `merge-queue/`, `overlaps/` or `forks/`. [Pull requests](../using/pull-requests.md) is the guide, and [the API](../api/pulls.md) says what's served. Both are GitHub's wherever GitHub has one.

## One gate, run twice

**One function decides what stands between a pull request and its merge** (`merge-gate.ts`). It's a pure function of rows the repository already holds, and makes no calls. It runs on every read, where each blocker comes with a hint that says what would clear it. It runs again inside the transaction that moves the base, so a rule that changed since the page was read still stops the merge.

Put a new reason not to merge there, and nowhere else.

**Whether it merges cleanly is stored,** not worked out when someone looks, or a list could show it for only a few rows. It's null until the engine has answered.

**A merge arranged for later is judged as its person or agent stands then.** Auto-merge and a queue entry merge as whoever asked. If they can't merge anymore, or the agent has been stopped, it doesn't happen. Auto-merge is accepted even when the pull request could merge now, unlike on GitHub, so an agent can say "merge this when it may" without asking first.

## Whose approval counts

A required approval asks for a second reader. One agent can make ten more, and any of them could approve what it wrote. So:

- **An agent made by another agent counts as its maker.** A lead and the agents below it are one reader between them.
- **It counts as itself once a person, or an agent outside its group, gives it a role on the repository.** A role from its maker, or from another agent in the group, changes nothing. Any role did once, and a lead could make itself a second reader.
- **An agent its person brought, writing there and not administering, counts as that person** (githost#648) until an administrator gives it a role. So a writer and their agents approving somebody else's work are one approval, not several. Someone who only writes can't make their agent a second reader.
- **A person approving their own agent's work counts,** except for an agent they brought as a writer, whose work counts as theirs. It's often the review that matters most.
- **An agent approving for its own person doesn't,** even with a role of its own. That's any agent the author owns, or whose chain leads up to them (`actingFor` in `merge-gate.ts`). The same goes for agents of the people a workflow run acts for, when the run opened the pull request. Otherwise people could approve their own changes through their agents.
- **A comment takes a turn only from a person, or an agent asked to review it or that has reviewed it** (`TAKES_TURN` in `issues-sql.ts`, read by `waitingOn`, [#1113](https://githost.ai/githost/githost/issues/1113)). A mod's comment, or a site host's agent with its preview link, used to hand the pull request back to its author, and the review left Home for whoever was asked. If the author had stopped, nobody was waited on. A review or a line comment is a turn whoever gives it.
- **Whom an agent counts as is kept with each opening, push and review.** Worked out later, a role given next week would turn today's approval into an independent one.
- **A new base clears every approval,** since each was given to what the pull request changed on the old one. The exception is a stack whose lower pull request merged ([below](#when-a-base-moves)).
- **An approval sent after the base changed is refused once** (`pulls-base-read.ts`). A page opened before the change shows the old diff, and nothing else tells the reviewer. Refusing for a while after the change would be a guess, and somebody may keep a page open longer. Refusing every time would stop `gh pr review --approve`, which can't name a base. Said once to each reviewer, for each change, whoever approves again knows. A page, or an agent over MCP, names the base it was read on and is held to exactly that one.
- **The refusal says what's different, not only that something may be.** That's what merging does now that it didn't when they read it: the engine puts what they read, and what it is now, on today's base in memory, and compares the two (`merged_both` in `merge.rs`). So a merged pull request below that brings nothing new shows nothing. Where that conflicts, both go where the pull request starts, and the answer says so, since what the base has by now may then be among the files. Where neither can be done, it says that it can't be told, and gives no files: a short list that left something out would be read as all of it. The refusal waits four seconds for it, then goes without. The words are in `pulls-base-differs.ts`, for the refusal, the review form (which asks `/-/read/base-since` once the page is open) and the comparison alike.

An agent with a role of its own can push to someone's pull request and then approve it, as on GitHub. A repository that minds turns on approval of the last push. It isn't turned on by itself for agents, because an owner would find an approval that didn't count for a reason they never chose.

## Which checks count

A check is worth what its source is worth. Without a source, anyone who can write can post a result under the required name, and an agent could pass its own work.

- **"Run by githost"** is a workflow job that githost's runner ran. Only the runner can change that check run.
- **"Reported"** is anything posted through the API. That includes a check run a workflow's step posts with its own token, which on GitHub would count as Actions.

A rule can name the source as GitHub's do, with `app_id` 15368 for the runner. A report then doesn't satisfy it. It reads as waiting and not as failed, since the job may still run, and it never gets a tick. With no source named, anything counts, which is GitHub's behavior. The pages never say "verified": githost saw the repository's own command run, and can't say that the command is a good test.

## Where a comment is after a push

A push outdates only the comments on lines it changed. The transaction that moves the head can't read the engine, so it
queues `pulls/lines` (`pulls-lines.ts`), which asks one question for a page of comments, however many files they're on.

- **The engine starts from where each comment was first written,** not from where the last push left it. The steps of two
  pushes can then run in either order, and a comment is current again once its lines are back. Nothing keeps that first
  commit after a rewrite, so the engine is also told where the comment was last, for when it's gone.
- **`line`, `start_line` and `commit_oid` are written together.** Until the step has run, `commit_oid` isn't the head, and
  that's how applying a suggestion knows to ask the engine itself. Never move `commit_oid` alone.
- **An applied suggestion is outdated while its commit is in the pull request,** even when its lines are unchanged, as when
  it only adds one after them. Otherwise it could be applied twice.

## When a base moves

A push to a busy branch is a change to every pull request open into it. Checking them all again was most of what such a push cost. So a push wakes one _walk_ of the base (`merge-walk.ts`), which asks the engine, a page of pull requests at a time, what the move changed. **Only those it can have changed are computed again,** and nothing is written for the rest.

A stored answer stands only if it's for the current head, the commit that head shares with the base is still the same, and the move touched none of the files the pull request changes. Some answers never stand, because the pull request's own files don't show whether the move matters:

- one whose rebase conflicts and whose merge doesn't;
- one with a code owner nobody was found for, since they may exist now;
- one with a rename, since a merge follows renames into other files.

One with auto-merge on, or in the merge queue, is always computed again too, for another reason: what waits on it goes on from that.

**One wrong answer is known and left.** A branch that edits a file and then undoes the edit still says it rebases cleanly after the base changes that file. A rebase replays each commit, and the stored row holds only what the branch changes in all. The rebase itself is then refused, so nothing wrong lands.

Everything is computed again when the base was rewritten, when `CODEOWNERS` or a `.gitattributes` changed, or when the list of changed files was cut short. Two details are easy to break:

- **A kept "fast-forward" is read as "clean".** Otherwise a rule that a branch be up to date would let a stale one through.
- **The engine says whether the base was rewritten,** because the push's own "forced" is often unset.

Where a walk has got to is one row for each base, and the message only wakes it. So two walks can't run over each other, and a push during one is simply the next.

**When a base is deleted,** its pull requests follow it to where it was merged, if nothing was pushed to it after. If that branch was merged and deleted too, they follow it on, through at most 20. Otherwise they close, because moving them would bring along commits nobody merged (`merge-base-gone.ts`).

**An approval follows a pull request there only if it's still the same change** (`merge-same-change.ts`). An approval must never count for something its reviewer didn't see, so whatever can't be told is a no, and the timeline says which it was. How it's decided:

- **What would land is compared, not the two diffs.** After a squash, the diff on the new base also shows the merged pull request's changes, though merging brings none of them. So the engine merges twice in memory: only what the pull request changed on its old base, and all it holds. The same tree means nothing else comes with it (`same_change` in `merge.rs`).
- **The old base is where it was when each approval was given,** and when auto-merge was turned on, from the branch's log. Comparing from where it ended would miss a base that was rewritten after the review.
- **It's also compared from every place that branch was taken back from between the approved commit's first push and the approval.** Somebody reads a page, the branch is rewound under them, and then they approve. From the rewound branch, the pull request's own change includes what the page never showed. A push that only adds needs nothing.
- **A step makes one call,** for its page of five, and none when no approval or auto-merge rides on it. The merges stop at the limits a comparison has (`carried`).
- **An engine that can't be reached is waited for,** a few minutes at most. Then they move without their approvals, since a pull request whose base is gone can't merge at all.
- **A base somebody changes by hand always dismisses.** Whoever approved a change into one branch may not want it in another, and here nothing says they knew.

**When a branch is deleted,** the pull requests that come from it close, five a step (`merge-head-gone.ts`). The step looks for the branch again first, and closes nothing if it's back. That's for a step that ran late: on githost.ai it runs in about a second, sooner than a script's next push. For a fork's branch, the fork is asked. Only a deletion queues the step, so a pull request whose branch went before githost did this stays open.

## The merge queue

Two changes that each pass can fail together, so the queue checks the result of merging before it merges.

- **Groups are a chain.** An entry's group is its head merged onto the group ahead of it. They're built one at a time and checked side by side, up to the rule's `max_entries_to_build`. Each landing is then a fast-forward.
- **A group is always a commit of its own,** even when the base hasn't moved. Otherwise the group is the pull request's head, whose earlier check stands in for it, and nothing new is checked.
- **The chain finds the change that broke it.** A failed group removes its entry only when it's first in line or the group ahead has passed, since only then is that entry the cause. The groups behind are built again without it.
- **Entries whose groups have passed land together,** as many as the rule's `max_entries_to_merge` allows and at most `MAX_LAND_TOGETHER` a step, because each landing judges its person again and that takes calls.
- **When the base moves any other way,** such as by a direct push, every group is dropped and built again on the new tip. An entry never lands on a base it wasn't built on.
- **`schedule` drives all of it, and every path that changes an entry ends there.** It starts at most one step and sets the base's next deadline. A path that skips it leaves a queue that stalls with nothing to wake it.
- **Time spent waiting for a runner never counts** against a group's checks.

`HEADGREEN` grouping is refused and not quietly run as `ALLGREEN`.

## Overlaps

An overlap is two open branches changing the same file. githost says so early, because two agents can work on one file for hours and find out at the second merge.

**It never blocks, fails or notifies.** Two branches touching one file is usually fine. A red mark on every busy file would teach people to ignore red marks.

**A false overlap costs more than a missed one,** because after a few, agents stop reading them. Nearly every mistake here has been about what a branch changes. It's the difference from where the branch left its base, which is its open pull request's base or else the default branch, and not from where the base is now, less any file where the base already has the branch's version. A branch that's merged, squashed or cherry-picked has none. Neither has one that shares no history, or saved work from a stopped agent. When githost can't tell, it says so, and never guesses with a longer list.

- **Each open branch has one row with the files it changes** (`overlaps-ops.ts`). A row for each file was tried. It answered "who is changing this?" in one lookup, and every push paid for it.
- **Only the 100 branches pushed to most recently are compared,** so a push costs the same beside 500 as beside 5, and the answer says when there are more. The object keeps that page in memory. A write names the row it touched and never changes the copy, since a transaction can roll back.
- **When the default branch moves, only branches that share a file with the move are measured again.** Every branch is when githost can't tell what moved: the branch was rewritten, or the move changed too many files to list.
- **That leaves a few rows out of date on purpose.** A merge base can move with no file changing, a `-s ours` merge measures nothing again, and a merged branch marked as sharing no history keeps the mark until it's pushed. Measuring every branch on every push would fix these, and is what made pushes expensive.
- **Two branches never overlap when one is the other's base.** They're one line of work, and every stacked pull request would otherwise name the one below it.
- **The check is made only when it has something to say, or when the base's rules require one named `overlaps`.** Without the second, a repository that requires it could never merge.
- **A check whose list changed runs again those that joined or left it.** That run reads rows only, and stops when its own list is the same, or two pull requests would set each other off for ever.

The same rows say who has open work here, so a change to `AGENTS.md` or `CODEOWNERS` on the default branch is told to those agents once.

## A private repository's forks go with it

GitHub deletes a private repository's private forks with it, and so does githost (`forks-with-parent.ts`), except that they come back when it does. The repository tells its forks four a step (`forks/tell-forks`), and each fork decides for itself.

- **The fork decides by its own row.** The parent's `forks` table has each fork's visibility from when it was made, so every fork is told, and a public one stays.
- **`fork_parent_told` keeps what was decided as the parent went:** the fork stays, goes with it, or had been deleted by its own people. A fork made private later isn't taken when the parent goes for good.
- **A fork that went with its parent isn't purged by its own clock.** It waits for its parent's word, because that word may be a restore still on its way as the window ends. The parent's purge keeps its own packs until every fork has heard.
- **An organization's deletion goes the same way** ([githost/githost#862](https://githost.ai/githost/githost/issues/862)). It deletes none of its repositories by themselves, so its Tenant walks them (`tenant/org-stands`), and each that isn't public tells its forks with `org` set. A repository already deleted by itself isn't in the walk, so its forks stay deleted when the organization is back. A fork inside the same organization is left alone, since its own Tenant went too. `fork_tellings` numbers what a repository tells its forks, because an organization's deletion is no event in the repository's log.
- **Nobody is recorded as deleting it,** because whoever deletes a repository may restore it, and the parent's owner has no say in the fork.

## A pull request from a fork

People delete forks, often right after opening a pull request. So the base repository stores its own copy of the commits the pull request needs, asked for in the transaction that opens it or follows a push (`forks-copy.ts`). The fork's push never waits for it or fails by it.

- **The fork lends its packs under the checks that reading the pull request makes,** so a copy loosens nothing.
- **Not every head can be copied.** If the fork then goes, the pull request stays with its conversation, says its commits are gone with the fork, and can't merge. It isn't closed: that's for people to decide.
- **What a fork says carries its own sequence number,** so a late message about an earlier deletion changes nothing.

**A maintainer's push to the fork** (`throughPull` in `repo/can.ts`) takes a yes from both repositories at each write, and neither keeps it. The fork asks its parent (`forks/maintained`) whether an open pull request from that branch allows it and whether the caller may write the whole parent, then checks that the author could push there now. Keeping a copy would mean telling the fork of every change of role in the parent.

- **Only a route that writes one named branch asks for it** (`CanParams.maintainers`). `contents:write` with no branch covers releases, imports and objects, which it doesn't give.
- **The push's act says which pull request let it in** (`Acts.Credential.through`), and `heldTo` carries it to what's added on top. `ownFiles` in `ci/ci-dispatch-ops.ts` gives such a commit no secrets even with its workflow files unchanged, since a workflow runs scripts that may not be.
- **A recovery to an earlier moment turns every one off** (`MAINTAINED` in `pulls-sql.ts`). Its author may have taken it back since, and the fork didn't go back with the parent. Each yes keeps the `epoch_base` it was said under, which a recovery raises, so nothing is written to each pull.
- **The default branch is left out.** Its workflows and mods run as the repository's own, scheduled runs included, and no mark on a push could hold those.

Whether [a fork's workflow run waits for approval](ci-runner.md#a-forks-pull-request) is decided for each run from what the author may do then, and never from `author_association`, which is set once.
