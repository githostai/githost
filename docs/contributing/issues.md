---
title: How issues and reviews are kept
description: "For contributors: why a draft review has tables of its own, who an act is credited to, what an edit keeps, and how issues link across repositories."
order: 24
---

# How issues and reviews are kept

Read this before you change issues, comments, reviews, statuses or the links between issues. [Issues](../using/issues.md) is the guide. What githost serves is GitHub's, through the same API, so `gh` and GitHub's clients work, and an agent takes part as a person does. [How Projects work](projects.md) and [how a pull request merges](pull-requests.md) have pages of their own.

**An issue isn't a file in the repository.** A folder of every closed issue is unwieldy, and keeping only the open ones in git gives up the reason to use git. An issue that differs between branches is one more thing to hold in mind. And a file can't notify anyone or wake an agent.

## Acts

**An act keeps who did it, and for whom, as of that moment.** An agent's merge, review or comment carries its owner, so whom it acted for can be said on each. Looked up when it's read, it would cost a call each time, and old acts would be credited to a new owner when an agent changed hands. Work done later in someone's name, such as an auto-merge, keeps their owner too.

**A draft review has tables of its own.** Reviews, comments and threads are read by lists, counts, the timeline, the merge gate, search and notifications. A "pending" mark in the shared rows would make each of those filter by reader, now and in whatever is added later, and one miss would show a draft to everyone. A draft's id is reserved when it starts, so it keeps it when it's submitted.

**A verdict sent after a push is recorded and not refused,** on the head the review was started on. `gh` expects that, and the rule's handling of stale reviews decides whether it counts.

**A status is one sentence.** What an agent is assuming is part of it and not a field of its own, because an assumption makes sense only beside what it's assumed for, and nothing read the field. A status that names an issue shows only to people who can read that issue's repository.

## An edit or a delete keeps what it replaced

People and agents should be able to act without asking first, so the value that an edit or a delete replaces is kept for 90 days as a version, written in the same transaction.

- **What many things point to is hidden and not removed.** Taking a deleted label off every issue that has it would be one transaction with no bound. It stays as a tombstone, a restore brings it back everywhere at once, and a sweep purges it later, a page at a time.
- **A restore is a new version,** under the same rules as the change it undoes.
- **Kept versions count toward the account's storage,** and the sweep gives the bytes back.
- **Who may make the change reads its history,** with the text each version replaced: the History item in a comment's or a description's ⋯ menu (`/<owner>/<repo>/history?thing=…`), and the `history` MCP tool. Anyone else gets the 404 a missing thing gets, since a history holds what someone took back.
- **A deleted comment leaves a line in the timeline,** GitHub's `comment_deleted` event, naming whose it was. For its author or someone with triage, the line links its history, where Restore brings it back where it was.
- **A review and a line comment have History in their ⋯ menus too,** and a discarded pending review is kept as `pending/<id>`, its author's alone: the notice after Discard links its history, to restore it.
- **Deleted labels and milestones still kept are listed for triage,** newest deleted first (`GET /issues/deleted/labels`, `GET /issues/deleted/milestones`), since once one is deleted no other read gives the id its history needs.
- **A version can be deleted from the history,** by the same people, as GitHub's "Delete revision from history" does: text edited away because it shouldn't be public stays gone (`POST …/versions/delete`). It's the one change that rewrites history, so its bytes come off storage at once and nothing keeps the text; an event records who deleted which version (`issues.revision_deleted`, `pulls.revision_deleted`). Each version holds only what one edit replaced, so text that stayed through later edits is in theirs too, and the confirmation names them.

When you add something that can be edited or deleted, keep its versions too.

## An assigned agent that isn't at work

An open issue says when an agent it's assigned to was stopped, retired or revoked, or was last at work in the repository days ago, so an issue left behind doesn't read as one being worked on (`apps/repo/src/acted`, githost#907).

- **A repository keeps when each agent last did something there itself,** a row an agent, moved at most once an hour. Spending on an issue here counts too, which its account tells the repository every few minutes, so an agent that's only reading and thinking isn't called quiet. Work done later in its name doesn't count: an auto-merge that lands, a job, a hook. Reading it from the event log would walk back past everyone else's events for each name in a list.
- **"Here" is that repository.** Looking everywhere would cost a call for each agent, and would tell a reader about work they can't see. For the same reason the answer is whole days, never a time.
- **Two days.** On 2026-12-23, agents really on their issues had acted within three hours, and most of those left behind had been quiet for over five days.
- **An agent with nothing kept says nothing.** That's one that has done nothing here since githost began keeping this. It wasn't filled from what was there before: that takes a read of a repository's whole event log, while everybody waits on it. One new here may have been assigned a minute ago, and its line on the issue already says whether it has read it.
- **A stop comes from the directory's row for the agent,** which every page that names it reads anyway.

## Where a reader left off

A conversation says what's new since its reader was last there (`LeftOff.astro`, [#901](https://githost.ai/githost/githost/issues/901)).

- **The place kept is how far they got, not when they opened the page.** It's the latest entry they scrolled down to.
  A long conversation folds its middle away, so a time of opening would call read what nobody saw.
- **It moves past something new only once they've been at the line above it.** A notification opens a page at its last
  comment, and that says nothing of the thirty before.
- **It isn't the notification's `last_read_at`.** That moves when somebody marks a list read, and it's there only for who
  was notified. The place is a read marker in the reader's Inbox, `read:<repository id>/<number>`: by ids, so a rename
  keeps it. It never moves back, and nothing removes it, not even when the issue or the repository goes: a name and a time are all it holds.
- **The repository counts, and opens the conversation there.** The page reads the marker first, then asks for the
  conversation with `since`, so it's one more call however long the conversation is. The middle slice starts at the first new
  comment, which makes the link one press and lets it work without JavaScript.
- **A comment on a line in no review isn't in the timeline.** It's counted apart, and marked in its thread.

## What was decided is a pinned comment

- **It's a comment, and nothing more to learn** ([#901](https://githost.ai/githost/githost/issues/901)). A summary kept
  beside the conversation would be one more thing to write and to keep true, and nobody could answer it where it stands.
- **Several, in the order they were written.** One long issue decides many things. They're read whole on every visit, so
  there are at most `MAX_PINNED`, from an index that holds only what's pinned.
- **Triage, or whoever opened it with a role in the repository.** A pin decides what everybody reads first, and agents
  are told it's what was decided. On a public repository anybody may open an issue and comment on it, so neither is
  enough, or a stranger's words would reach an agent as a decision.
- **An old decision that reads as if it held is worse than none.** A pinned comment that a later pinned one links to says
  so (`lib/pinned.ts`). It says "refers to", since the page can't tell a change from a mention.
- **A read gives each its place,** as the timeline cursor just before it, so its link opens the part of the conversation
  the page has folded away.
- **The last one says how many comments came after it.** Two newcomers in a row, given a pinned decision, read on from it
  to see that nothing had changed it. githost can't say that a decision still holds, but it can say how much there is to
  read.
- **Nobody's notified of a pin.** They heard the comment when it was written. The timeline and webhooks say who pinned it.

## A deleted issue

An admin's delete hides an issue at once and keeps it for 90 days, so a restore can bring it back as it was (`apps/repo/src/issues/issues-delete.ts`). Its row moves to `issues_hidden`, so every read that joins `issues` stops finding it. People often delete an issue for what it says, so each copy of its title or words, wherever it's kept, has to go out of sight with it, come back with it, and be cleared once it's deleted for good:

- **Projects** move its item to a table no view reads ([Projects](projects.md)).
- **The owner's feed, agents' activity and Home's closed issues** keep their rows, and every read leaves out those about an issue in the Tenant's `deleted_issues` (`apps/repo/src/tenant/deleted-issues`). The repository's `review/removed` puts it there and `review/upsert` takes it out. The Tenant passes it on to the home of every agent that acted there, after whatever it sent before.
- **An issue it mentioned** keeps only which issue mentioned it. One in the same repository is read there, and one in another repository through `POST /reads/named`, for whoever is looking, so a deleted one isn't found.
- **A workflow run it started** (`ci_runs.issue`) shows its workflow's name in place of its title, and can't be re-run, since that would hand its text out again. Deleted for good, the run's title goes, and the event its dispatch kept. A run still going keeps the event until it ends. What the workflow itself did with the words, in its logs or artifacts, stays, as anything written about the issue does.
- **Every Inbox the repository has written to** (`inboxes_told`) is told what became of it, a page at a time (`apps/repo/src/notify/notify-stands.ts`). Each sets aside what it holds of the issue, whole, and puts it back on a restore (`apps/repo/src/inbox/gone`). Whichever word is newest by the repository's clock stands, so news that comes late, by way of a retired agent's Inbox, changes nothing.
- **What it said on another issue's line** is taken back as if each comment had been deleted (`issues/unquote`), and a restore doesn't bring it back there: the words can change while the issue is away, and nothing would tell that copy.

A deleted issue holds nothing up either. The issues it blocked, or was blocked by, stop counting it, and whoever it was the last to hold up is told. A restore counts its links as they stand by then. An end in another repository hears it as a close, and then as dropped once the issue is gone for good.

Some copies are out of reach: a notification already on a phone, a line an agent's session has read, and a webhook already sent.

When you keep an issue's title or words somewhere new, add it here.

## Copied from GitHub

A GitHub repository's labels, milestones, issues, pull requests, comments, reviews and releases can be copied into a repository that has no
numbers of its own yet (`apps/repo/src/github-import`, githost#605).

- **One queued message a page** (`github-import/step`): it asks whether whoever began it still may, asks
  GitHub for up to 100 items, and writes them with the address of the next page in one transaction. So a
  step makes at most five calls however large the repository is, and one that dies or runs twice brings nothing
  twice. GitHub's limit and its trouble are waited out from the queue. Anything else stops the copy, with why.
- **Quiet:** `issues-copied.ts` writes the rows and records no event, mention or subscription. The owner's
  lists and search hear of them once, at the end, through the same retell a restore uses.
- **An author from there is no account.** `Repo.Author` is an account or an outsider, so the compiler finds
  whatever reads one. An outsider is kept as `github:<id>:<login>` in an `_outside` column beside account 0.
  Every outsider's account id is 0, so never compare two authors by account id alone.
- **Names in copied text are GitHub's.** The renderer links an `@name` there, and an edit here tells nobody.
- **Numbers** through GitHub's newest are taken as it starts, so an issue opened here meanwhile comes after
  them.
- **Pull requests** (`pulls-copied.ts`) come before the issues, whose list alone says who closed or merged each,
  and their reviews last, a request for each pull request. A merged or closed one holds no commits:
  `let_go_at` is set, as a removal sets it, and `let_go_why` is `copied`. Whatever says so to a person reads
  the reason (`Pulls.CommitsGone`). One still open comes only where `openPull` would open it, and is never
  written as closed. It's computed for conflicts as one opened here is, with its code owners marked as asked.
- **Releases** (`releases-copied.ts`) are written without making their tags, and their files are only counted
  (`outside_files`). GitHub lists them newest first, and one may come after a release made here, so ids don't say
  which is newer: they're listed by `created_at`. Which one is the latest isn't in GitHub's list, so the step that
  reads the last page asks for it.
- **A copied review is nobody's act** and has no row in `review_verdicts`, so it can't approve anything here.
- **Without a token, githost asks as its own app at github.com** (`as-the-app.ts`, then auth's `github-page-ops.ts`): by
  address GitHub answers 60 an hour, and githost.ai's were used up. It's the app people sign in with, and GitHub may ban one that asks on
  past its limit, so the secret stays in auth and goes to `api.github.com` alone, githost stops at 4,000 of the 5,000 an hour, and each
  account gets 1,000 of them. When GitHub says to stop, or has under 1,000 left, `LimitDomain` closes the
  app's limit until GitHub's hour starts over, and every copy waits. An instance that signs in at a GitHub Enterprise Server, or
  not with GitHub, asks by address.
- **The token** is sealed for that repository and that run, and removed as the copy ends or stops.
- **What didn't come is counted,** by kind, on the import's row, and shown with why.
- **The code comes first, into a repository made for it** (`/new/import`, githost#1180). It's a step of the same copy, so there's one
  record, one page, one token and one Stop. The page never says that all of it came: it says what came, then what's only on GitHub, since
  people may delete the original on the strength of it. So a fact GitHub didn't give is left out, or said as not known (`OnlyThere`).
- **Closed pull requests' commits are a part of their own** (`github-commits-ops.ts`, githost#1025), after the releases and before the
  reviews, which can wait hours for GitHub's limit while a fetch doesn't count toward it. Whatever goes wrong there ends that part and not
  the copy. Each pull request's head, base and merge have to be here before it holds any of them, since the clean-up walks from each
  (`PullsCopied.commitsCame`). Their pack is listed hidden, and `pulls.commits_apart` keeps their heads out of what a clone
  may reach, so clones stay the size they were. The engine takes a fetch whole or not at all, so a refused one is asked for again in
  halves, down to the pull request that caused it. They take whoever pays up to 80% of their plan's storage and no further
  (`spare` in `usage.ts`), so what nobody chose to bring never stops somebody's next push. Once somebody has had a commit removed from the repository for good, the rest stay
  on GitHub, since one of them could bring it back.
- **Which conversations on lines were resolved** is asked in GraphQL, the only place GitHub says it, and only with a token
  (`github-threads-ops.ts`, githost#1025). It's asked only of the conversations that came, a few pull requests at a time, since GitHub
  counts a question by what it could answer. GitHub names who resolved one and not when, so `review_threads.resolved_outside`
  holds the person and `resolved_at` stays empty. Where GitHub won't say, the copy goes on and counts them as not known.
- **What's only on GitHub is found out beside a list's first page** (`findOnlyThere`), one question a list, so no step asks more than twice.
  Whether a wiki has pages is something only github.com says, so it's asked without the token, and for a public project alone.
- **Whoever began it hears once when it ends** (`tellEnded`), unless somebody stopped it. A later end takes the earlier line's place.

## Links across repositories

Sub-issues and "blocked by" links can cross repositories, and no transaction covers two of them.

- **Each repository keeps its own end, and the link is there only while both agree.** A write that stops halfway leaves one end that names nothing. Writing one end and undoing it if the other failed was the first plan, and it needed the undo to succeed for the answer to be right.
- **Only ids and whether an issue is open or closed cross,** in messages and in error logs too. Neither end keeps the other's title.
- **A link takes triage on both repositories, and either side may undo it alone,** so nobody's issue is stuck behind one they can't open.
- **A parent and its sub-issue have the same owner. "Blocked by" may cross owners,** if the blocker's repository is public when the link is made. While either repository isn't public, it sends nothing about its issues to another owner, and one that turns private drops its links with other owners. Otherwise a link would tell them when a private issue opens or closes.
- **A chain of parents crosses repositories at most once.** That rules out loops without walking other repositories. Each end judges depth from what it holds, so eight levels can be passed this way, and nothing else breaks if they are. A longer loop of "blocked by" through other repositories isn't looked for, and its issues stay blocked until a link is taken off.
- **Whatever a reader can't open is still counted and never named.** "Blocked" is one fact for everyone. The same goes for links left unread because a request reaches only a few other repositories.

The heads of `issues-subs.ts` and `issues-deps-away.ts` have the rest.

## Ids

An issue's REST `id` is its repository's id and its number in one (`packages/github-shapes/src/ids.ts`), so it names one issue anywhere, with nothing to look up. A bare number is refused where an id is expected.
