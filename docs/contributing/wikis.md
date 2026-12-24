---
title: How wikis work
description: "For anyone changing wikis: a wiki is a git repository that asks its own repository who may read it, finds pages by name, merges saves and keeps its own search index."
order: 10
---

# How wikis work

A repository's wiki is a git repository of its own, named `<name>.wiki`, and its pages are Markdown files. Clone, push,
history and blame work on it because they work on any repository. What a wiki adds is finding a page by its name, saving
one page as one commit, a search of its own, and staying tied to the repository it belongs to. [Wikis](../using/wikis.md)
is the guide to using one.

The code is in `apps/repo/src/wiki/`, `apps/web/src/lib/wiki*.ts` and `apps/web/src/components/wiki/`. A wiki is made
when someone saves its first page (`make` in `wiki-ops.ts`).

## A wiki asks its repository before it answers

The repository decides who may read or change its wiki: its owner, its visibility, its roles, whether it's archived and
whether its wiki is on. The wiki keeps a copy of those facts and doesn't trust it. Before it answers anything, it asks
its repository what they are now (`follow` in `wiki-ops.ts`) and applies what changed. If the repository can't be asked,
the wiki answers 503.

Telling the wiki about each change instead would leave it wrong whenever a message failed. Asking costs one call, and
whatever was missed is right at the next request. So:

- A change to who can read a repository needs nothing for its wiki.
- A wiki can't be renamed, made public or deleted by itself. Change the repository.
- Roles are asked about the repository's id, never the wiki's (`grantedId` in `repo/can.ts`).
- Two requests can ask at once. Each answer carries a version, so an older one that arrives late isn't applied over a
  newer one (`syncRepoWiki` in `repo/repo-sql.ts`).

Deleting a repository takes its wiki with it, and restoring brings both back. Purging tells the wiki to purge itself
before the directory forgets which wiki it was.

## An agent has it beside its code

Where githost starts an agent on a repository, on a person's own computer too, the repository's wiki is cloned into
`<name>.wiki` beside the code (githost/program#477).

- **The start is told, and doesn't wait.** auth asks the wiki whether it has pages and how large it is as it prepares the
  runner's job (`wikiBeside` in `session-ops.ts`), alongside its read of the repository's `devcontainer.json`. The wiki
  answers from its own rows (`starts-wiki.ts`), since a cold engine takes seconds. One that fails or takes over three
  seconds is left out, and the agent starts without it.
- **githostd clones it once the session runs** (`wiki_beside` in `runner.rs`), as it does the code, and says so in the
  agent's first words: what it is, when the copy was taken, and that `git pull` refreshes it. Past 50 MB it says how to
  clone it instead. With no pages there's no folder and nothing is said.
- **It isn't refreshed at a wake.** It ages as the code beside it does.
- **It isn't one of the job's `repos`.** Those are the code: with one of them, its `devcontainer.json` is the machine's.
- **A page the agent never pushed is saved as its code is,** on `ended/<agent>/<time>` in the wiki's own repository. It's
  never put on the default branch, which would publish it for an agent that hadn't. The agent's page says the
  wiki has changes nobody published, and the session's page links the branch and the commit.
- **Publishing a branch is a merge by whoever presses Publish** (`POST /wiki/publish`, `wiki-publish.ts`), since a wiki
  takes no pull requests. It's judged as their push to the default branch, and lands as one merge commit, so the agent's
  commits keep their author. It names the tip they were shown, and a branch that has moved since is refused. Lines both
  sides changed are never guessed at: nothing is written, and the answer names the files. Discard deletes the branch,
  which only an administrator may do to saved work, and the archive keeps it for 90 days as it does any deleted branch.
- **Home and Recent edits tell whoever can write the wiki what's unpublished** (`unpublishedOf`, web's `saved.ts`). A saved
  branch counts while it has commits the default branch doesn't, so one that was published, or that its agent pushed later,
  drops out by itself and nothing has to record it. That's one read of the wiki's branches named `ended/`, which asks the
  engine nothing when there are none.

## Finding a page by its name

`wiki-links.ts` is the one statement of these rules, and the web, saves and the agents' tools all read it:

- **A page is its file's name, whatever folder it's in:** `product/Status.md` is at `…/wiki/Status`, and a folder in a
  link is ignored. An exact name wins, then any case. The file can end in any of GitHub's Markdown endings
  (`PAGE_FILE`), and a new page's is `.md`.
- **Two files with one name:** the one nearer the top of the wiki is the page, then a `.md`, then the first by path.
- **An image's path** is read from the page's own folder, then from the top of the wiki, where GitHub reads it
  (`imageFile` in `lib/wiki.ts`).
- **An old name leads to the page.** Renaming one on the web adds a line to `_Renamed.md` in the same commit. History
  could say the same, but reading it has to stop somewhere. `_Renamed.md` is a file like the rest, so a rename made
  with git leads from the old name when the push adds its line.

## What its pages are like

They read like these docs, because they're the same kind of thing. Addresses and control names are GitHub's (`_history`,
`_compare`, `_pages`), so links and habits carry over.

- **The sidebar is `_Sidebar.md`, read as navigation:** a heading is a group, a link a page, a nested list a section that
  opens. It's never ordered by what's newest: a list that reorders itself whenever an agent writes is one nobody can learn.
- **Changes are shown in words, not lines,** because rewrapping a paragraph changes every line and no words. A paragraph
  that's mostly rewritten shows the old one struck and the new one whole.
- **Recent edits are grouped by page.** When many agents write, an hour listed edit by edit is noise.
- **Undoing an edit makes a new one.** Nothing here rewrites history.
- **A deleted page can be brought back.** One at the top of the wiki is found from its file's history, however it was
  deleted. One in a folder is found by githost's own "Delete" commit, so if git deleted it under other words, it isn't.

## Two people saving one page

A save names the version it started from. If the page has moved since, the two are merged with that version as the base.
Changes to different lines are both kept. Where they overlap, nothing is saved, and the answer carries the page as it is
now, the merged draft and the passages that overlap, so nobody's words are lost.

A save tries twice and no more, so its work stays fixed. With many people saving one page at once, some are handed a
draft with no overlap and only have to save again. The second try needs a new grant to read packs: the edit that got in
first added one that the old grant doesn't cover.

## Search

Each wiki indexes its own pages (`wiki-index-ops.ts`): a row a page, and full text over them that matches a word in any
of its forms. It's derived from git, so an export leaves it out.

- **It's brought up to date in steps.** A change to the default branch asks for one a few seconds on, so a burst asks
  once. A step compares the branch's files with the rows, forgets pages that changed or went, then reads a bounded
  number of those missing. There's no list to keep, and a step that fails leaves the next one the same work.
- **Old words go first,** before anything new is read, so a failure never leaves stale text to be found.
- **A search takes a step itself when the index is behind.** So a page saved a moment ago is found. A wiki with more left to read says so, and never that nothing matched.
- **Its tables are an aspect of their own,** `wiki-index`. The `wiki` aspect only adds columns to `repo`.
- **Count the rows it writes with `total_changes()`.** A cursor's `rowsWritten` leaves out the full-text index's tables.
- **Rank and mark in one scan.** Looking up each match's marked text by id afterwards gave every row the first match's
  text in `workerd`, and the right answer in Node's SQLite.

The limits and what each route costs are in `wiki-index-ops.ts` and `wiki-routes.ts`.

## Searching every wiki

`GET /reads/wikis` (`searchWikis` in `apps/repo/src/reads/reads-service.ts`) can't ask each wiki, since its calls would
grow with them. Each repository's stream gives its pages' text to its owner's Tenant (`tenant/wiki-text/`), and the Tenant
copies public wikis' pages into the fact store (D1, `packages/directory/src/wiki-pages.ts`). A search asks the store for the
public pages, and the reader's own Tenants for the rest.

- **The store says what matches, never who may read it.** It can be behind a repository just made private. So each page it
  finds is shown only if the owner's Tenant says now, as it would to a stranger, that the repository is public and its
  wiki is on. Nothing about one that fails goes into the answer or a log.
- **A Tenant gives only pages that aren't public,** by the reader's role, grant and token as they are at that moment. So the two
  halves never overlap, and losing access takes effect at once.
- **Every request ranks and checks the same 100 pages,** whichever page is asked for. A cursor, a count or a shorter check
  for page 1 would each say something about pages the reader can't see.
- **Private pages never count toward how rare a word is.** They're scored with the public pages' numbers, so the two halves come
  in one order and nobody's results are shaped by a page they can't read.
- **Leaving the store** (`writeWiki` in `tenant/facts/facts-ops.ts`) happens in steps when a repository stops being public, or its wiki is
  turned off or deleted. The check above hides its pages until then.
- **A search stops somewhere, and what it stops at is the reader's own.** Each store looks at its newest 5,000 matching
  pages (`WIKI_WALK`), and so does a Tenant for whoever reads every repository in it. For anyone else, a Tenant takes the
  100 repositories they read that were pushed to last, and weighs the newest 250 of those repositories' matching pages
  among themselves (`wiki-text-ops.ts`). Each page's repository is a word in the index, so finding them costs no more for what
  the other wikis hold. When a Tenant's search stops early the answer says `incomplete`, and only the reader's own pages can cause it.
- **`GET /feed/wikis` is a route of its own,** so it's held to its own rows, apart from the other lists' `/feed/pull`.
  `reads-wikis.test.ts` measures them for both kinds of reader.
- **A page's first 64,000 characters are searched** (`WIKI_PAGE_TEXT`), where a wiki's own search reads the whole page, or only its title
  past 256 KiB. Pages travel five at a time, so a step stays under D1's 2 MB a value in any script. Private
  pages are weighed from their text in the Tenant: about 0.4 seconds of its time for 100 of that length, measured on a laptop.
- **`has_wiki` starts at 0,** so a repository whose Tenant hasn't been told has no pages to show.
- **Words match as typed here,** as in a search for repositories, and in any form in one wiki's own search.

`apps/repo/test/reads-wikis.test.ts` tries what nobody may learn while the rows are still stored.

## Checking a change

- **Use a real repository and a real wiki talking to each other,** as `apps/repo/test/wiki-follows.test.ts` does. Tests
  that faked one side each both passed, and the two didn't work together.
- **For access, try every way in** as an owner, a collaborator and a stranger: the page, the raw file, REST, search, the
  agents' tools, and git clone and push. Then change the repository and try again.
- **Look at the pages on a wiki with real Markdown in it.** Search once showed raw Markdown and passed every test, because
  the made-up pages had almost none.
