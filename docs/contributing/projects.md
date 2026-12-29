---
title: How Projects work
description: "For anyone changing Projects: where the code is, what keeps each request bounded, who may do what, and why workflows, the burn-up, saves and other owners' items work as they do."
order: 9
---

# How Projects work

A Project is githost's GitHub Projects: items from any repositories, typed fields, and saved views drawn as a
table, a board or a roadmap. What GitHub's does, ours does too, in GitHub's words, so people's habits and
`gh project` carry over. [Projects](../using/projects.md) is the guide to using one, and the
[Projects API](../api/projects-v2.md) says what's served. This page is for changing one.

## Where the code is

| What                                                                                               | Where                                                                                                           |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| A Project's data, one Durable Object each: fields, items, views, charts, workflows, status updates | `apps/repo/src/projects/`                                                                                       |
| What an issue tells its Projects, and what a Project asks of an issue                              | `apps/repo/src/project-items/`, in the repository's object                                                      |
| Reading and writing for the pages                                                                  | `apps/web/src/lib/projects/`                                                                                    |
| What's drawn                                                                                       | `apps/web/src/components/projects/`                                                                             |
| GraphQL, REST and the agents' tools                                                                | `graphql-projects.ts` and `rest/projects-ops.ts` in `apps/api/src`, `projects-tools.ts` in `apps/mcp/src/tools` |
| Adding to a Project from a repository's lists: the ticks, and which Project                        | `components/collab/PickBar.astro`, `lib/projects/add-to-project.ts` and `picked.ts` in `apps/web/src`           |

Every write is a plain form posting to the view, or to the item's own address from its panel, so all of it works
without JavaScript. Scripts add drag, folding and keyboard moves. The web, the API and the tools all go through the
same routes of the Project, so a rule belongs there and never in one of its callers.

## What keeps a request bounded

A view is one read of the Project, however many items it has: the object filters, sorts, groups and pages it
(`projects-grid.ts`). What grows is cut there:

- **Groups** end a page at `MAX_GROUPS`, or before the group that would take its rows past `MAX_GROUP_ROWS`.
- **A cell** shows its first rows (`PER_CELL`), and **Load more** reads up to `MAX_PER_CELL`.
- **Archive all** takes one page of a column at a press and says how many are left.
- **Export view data** is one call too, since the object holds every item. A cell that a spreadsheet would run as a
  formula starts with an apostrophe.
- **A paste in a table** is one write of one field on up to `MAX_PASTE` items. Setting Status tells each issue's
  repository once for all its issues, `MAX_PASTE_REPOS` repositories at a time. Items of the rest are left unset, and the
  page says to paste again.
- **How many items use a field**, said before it's deleted, stops counting at `FIELD_USE_COUNTED`. A kept count would
  be written on every value change, the busiest path there is, to save reads on a page that's rarely opened.

The limits are in `projects.ts`. Each route declares its rows and subrequests in `projects-routes.ts`, and the tests
hold them there.

## How a large Project stays quick

A read takes one of three ways, and which one decides whether it still works in a Project of `MAX_ITEMS`:

- **A table in the Project's own order,** with no filter, sort, group, slice or sums, reads one page down an index, at
  any size (`gridInOrder`).
- **A board in the Project's own order,** with its columns from one single-select or iteration field, reads a page of
  each column down a stored index, `open_values`, at any size (`boardInOrder`). It has a row for each unarchived item and
  each such field, and a count for each column. Database triggers keep it, so every way of writing an item does. A new field's is filled a page at a time, and until then its board reads the copy.
- **A view's items through the API with a filter and no sort** (`GET /views/:n/items`: MCP's `project_view`, REST's
  view items) reads one page down the same index and keeps the items that match. So a page may hold fewer than asked,
  even none, with a cursor to go on from, and it doesn't count what matches past itself (`counted: false`). It reads no
  more than an unfiltered page, at any size.
- **Everything else** (a filter on the web's grid, a sort by a field, groups, sums, charts, auto-archive, and GraphQL's `items(query:)` and
  REST's `q`, through `GET /items?query=`) works from a copy of the open items and their values, kept in the object's memory. It's read whole the first time it's needed after the object wakes, and
  each write keeps it current (`selectLiveItems`).
- **A filter is compiled against the fields in hand** (projects-filter.ts), and makes no call. An iteration field keeps
  only a window (the active one, the next 50 and the last 3 completed) plus the iterations its items name. So before a
  filter is compiled, `fieldsTitled` reads what it names beyond that: a title by a point read, and an offset that
  reaches past the window (`@current-5`) as the iterations from today back or ahead that far, one bounded read each way
  for at most two fields (212 rows). Offsets count among every iteration, not only those in hand.
- **A filter's day is the reader's.** githost's web sends the reader's zone with each call to a Project
  (`Projects.ZONE_HEADER`, from lib/zone.ts), and the Project keeps it as `ctx.zone`. A filter's `@today`, `@current` and
  written dates are that zone's day, and `updated:`/`created:` compare from its midnight. With no zone (the API, a
  workflow, an automatic archive) they're UTC's. The iterations kept are still worked out from UTC's day: a reader's day
  is at most one day either side of it, which the kept window covers. lib/projects/filter-fills.ts takes the same day
  for a new item's values.

The copy is why there's a limit of `MAX_COPIED_ITEMS` open items: at 50,000 it took 3.5 s to read and about 60 MB, in an
object that has 128. Past the limit, a view that needs it says how many items there are and that it can't be filtered,
sorted or grouped, and auto-archive says it's paused.

**Why sorts, groups and sums have no stored index.** One was built for sorted tables and not landed
([#715](https://githost.ai/githost/githost/issues/715)). Once the copy is in memory, drawing a page from it takes under
1 ms at about 600 open items and about 10 ms at 10,000. An index would write several rows each time an item moves, and a
row written costs as much as 1,000 read. It would also store titles a second time, in an order that can hint at an item
the reader can't see. Look again when a real Project reaches 5,000 open items, half of `MAX_COPIED_ITEMS`, so nobody
meets the refusal first, or when its first view after a wake feels slow. Measure the copy at that Project's own shape first.

A reader who can't read every repository in the Project gets the copy even for a plain board. Items they can't read show
under "No Status" for them, and the stored columns and counts would say where those items really are. So past the limit, they
get no board.

## What a view does that GitHub's docs don't settle

- **An empty "No Status" group isn't drawn,** unless there'd be no group at all. An option with no items stays, as a
  place to add or drop one.
- **An item with several options of a multi-select is under each of them** when the view is grouped by it, so a group's
  counts can add up to more than its items. A drop between those groups sets nothing, since it can't say whether to add
  the option or swap it.
- **A card's Move menu lists every value of its field,** because a group on a later page isn't there to drop on.
- **Dropping a card in another person's lane assigns it to them,** in place of the person whose lane it left. Moving it between columns leaves its assignees alone.
- **A column's menu leaves the other columns as they are.** Its limit, hiding and details write only that column or
  option. Adding or deleting one writes the field's options, read just before, and is refused if they changed in between.
- **On a phone, a board opens on the first column that holds a card.**

## Who may do what

An organization's Project has a base role for its members, and a collaborator can be given more. Being able to write to
the organization's repositories doesn't count. An agent's role is capped by its `organization_projects` permission,
as GitHub caps a token, and naming the agent as a collaborator doesn't lift the cap (`roleOf` in `projects-ops.ts`).

Every call asks the owner's Tenant for the caller's standing. Remembering it would save a call and let someone who's
been removed act a little longer.

**What a list shows.** The Project decides who opens it, and the directory's lists can't ask each one. So a Project tells
the directory what that rests on, with the rest of its row: whether its base role lets members read (`members_read`), its
teams, and whom it names and since when (`project_people`). `VISIBLE` in `packages/directory/src/project-reads.ts` is the
one rule every list goes by, on the owner's Tenant's word of the caller (`GET /projects/standing`: who they are there, their
teams, and when roles by name ended for them). A role by name counts for somebody outside too, and is kept apart from being
inside (`named` and `insideOf` in `ProjectsSeen`), so it opens nothing else of the owner's. A new way to list Projects takes a `ProjectsSeen` and that rule. A page
that shows one Project's title reads that Project (`readable` in `project-page.ts`). `members_read` is null for a Project
that has told nothing since the column came, and it's then left out for a member: showing too little is put right by asking
it to tell again (`POST /api/admin/projects/:project_id/retell`), and showing too much can't be.

**Shared with you** (`apps/web/src/lib/projects/shared.ts`) is the one list across owners. Each owner's Tenant has to say
whether its roles still count, so it lists owners, five to a page, and asks those five at once with a time limit. Anybody
can give anybody a role, so neither what it shows nor what it reads may grow with how much one owner gives:
`sharedProjects` seeks from one owner to the next in an index (`project_people_shared`) and takes each one's newest three.
`made` marks a role somebody has from making the Project, which nobody shared with them. Leaving
(`DELETE /collaborators/me`) is a route of its own because `PUT /collaborators` is an admin's, and answers with
everybody who has a role. `?agents=1` gives up the roles of the person's own agents there too: the Project asks the
directory whose they are, and never takes the caller's word.

**Items from other owners.** Only an owner's own Tenant can say who reads its repositories. A page asks the Project's
owner and the two others with the most repositories in it (`MAX_OWNERS_ASKED`). The rest show as "Not checked yet", and
the page asks for them in rounds (`ProjectOwners.astro`):

- A round asks the next few owners and takes no ids, so nothing a browser sends picks whom to ask.
- The whole view is then drawn again. A hidden item loses its field values as well as its title, so that a filter can't
  find what its reader can't read, and filling in the title alone would leave it in the wrong column.
- The answer says itself when some owners weren't asked (`unasked`), since a filter, a slice or a search of the archive
  leaves their items out of every row. It's judged before the filter, so it never says whether a hidden item would match.
- Another owner's answer is kept for `OWNER_ANSWER_MS`, for that reader's credential only. The Project's own owner is
  asked every time.
- Without JavaScript, or when the rounds run out, **Check other owners** does it.

GraphQL, REST and the agents' tools read `whole` (`ItemsQuery.whole`), because a caller there sees an answer and not a page
that fills in. So an answer is never quietly partial:

- A list in the Project's order asks owners in the order their items come, and ends before the first item whose owner
  wasn't asked. The cursor goes on from there.
- A filter, a sort or a search of the archive needs every owner's answer before it can list anything. Each call asks
  `MAX_OWNERS_ASKED` more and remembers them for `OWNER_ANSWER_MS`, and a request makes up to `CHECKING_CALLS`. While some are
  left there are no rows, only a cursor: REST answers `202`, and the tools say to call again. Ending the page at the
  unchecked item instead would say that a hidden item matched.
- The cursor counts its calls (`checkCursor`), so a check whose answers keep being lost ends in words, a `422`, rather
  than handing out cursors for good. It doesn't say how many owners there are, as redacted items don't.
- An owner that doesn't answer is an error to try again, never `REDACTED`, which says the reader may not see the item.

## No copy of an issue's text

A Project keeps what it sorts, filters and draws a card by: title, state, labels and the like. It never keeps the body
of an issue or pull request. A copy would go on saying what has since been edited out, and it would be shown to whoever
reads the Project instead of whoever reads the repository. When text is needed, each repository is asked as the caller
(`GET /items/texts`), and a page ends before it would need more than `MAX_TEXT_REPOS` of them. Text the caller can't
read is null in REST and an error on the field in GraphQL, never an empty string. A draft's text lives nowhere but its
Project, and so do its assignees: the fronts name them (GraphQL by global id, MCP and the panel by login, one directory
read each for people and agents), and the Project keeps each once, at most `MAX_DRAFT_ASSIGNEES`, telling nobody. The
panel offers whom a writer may pick (`GET /assignable`, `draftOffered` in `item-pane.ts`): a person's Project's owner and
its collaborators, and for an organization's Project its members' first page by login as a member reads them, all named
by the directory's `assignable`, which leaves out whoever is gone and filters by login (`who_q`). Members past that
first page are found by the filter only when they're on it, so an organization with more than 50 members would need
the Tenant to rank them, as `/reach/assignable` does for a repository.

What it does keep follows the issue. The Repo queues each change to the Projects holding it (`project-items/facts`).
An add has the Repo record the membership before the Project writes the item, so a change told in between waits for
the add to finish (`whileAdding` in `projects-ops.ts`): a 404 there would have the Repo forget the membership.
Renaming, recoloring, closing, deleting or restoring a label or milestone changes every issue that carries it, so the
edit queues one message (`project-items/carried`), which goes through those issues a page at a time and queues each
as a change of its own. A page ends at `CARRIED_PAGE` issues or `CARRIED_ITEMS` of their items, partway through an
issue's Projects if need be. So the edit and each page cost the same however many issues carry it and however many
Projects they're in, and no view reads anything more.

A deleted issue's item leaves its Projects. The Repo tells each one (`PUT /items/deleted`), which moves the item's row,
values and state changes into `deleted_items`: no view, count or chart reads that table, so none needs a condition to
leave the item out. The membership stays, so a restore tells the Projects the issue again, and the item goes back under
its id and in its place, with the values whose field and option are still there. Once the issue is deleted for good, the
kept copy and the membership go too. Each telling says when the Repo read the issue, so one that was read before the
delete and arrives after it brings nothing back.

A repository recovered to an earlier moment has forgotten who joined since, so it asks each Project what it holds
(`project-items/settle`, `PUT /items/held`), a page at a time. An issue it has is a member again and is told, under the
recovery's higher epoch, so its older facts replace the newer ones. One it doesn't have was made after the moment: the
item is set aside as a deleted issue's is, and comes back if the recovery is undone.

A deleted Project keeps everything in its own object for 90 days, marked with when it was deleted and by whom
(`deleted_at`, `deleted_by`). `route()` lets it answer only the routes whose entry says `whileDeleted`, and every other
one answers as for a Project that never was, so a new route is closed to it without anybody remembering to. The open
ones are its admins' (read what was deleted, restore it, delete it for good; 404 for anybody else, whom a 403 would tell
that it was there), its organization's removal, and what the repositories tell it: a 404 to those would end each issue's
membership, and a restored Project would be without what it missed. Its state is read again once the owner's Tenant has
answered, since a delete or a restore can land in that wait.

In the directory its row moves from `projects` to `deleted_projects`, and its links and teams stay, since whatever lists
them joins `projects`. The directory is always told what the Project is now, never the change that was made (`tellAll`),
so a delete it missed and a restore after it come out right. When the time is over, or a person deletes it for good, it's
marked `ending`, which nothing sets back. The alarm then sends what's left of its audit log, has the directory let it go,
and only then empties the object, trying again until each has worked (`end` in `projects-domain.ts`).

A deleted field leaves `fields` for `deleted_fields`, with its options as JSON, and its values and iterations stay where
they are under its id, which no other field is ever given. So a delete and a restore cost the same however many items have
a value. No read gives a deleted field's values: `valueReader` and `stillChosen`, which every read and every restored
issue go through, know the deleted fields. Its `open_values`, which are a copy, go a page an alarm as before. A field
restored meanwhile lets that finish and is then filled again, and its values are checked against its options and
iterations, since one may have been removed just before the field was. When its 90 days are over, or a person deletes it
for good, its values go too, those kept for issues that are deleted among them. An item's values are read with its deleted
fields' among them, so a Project keeps at most `MAX_DELETED_FIELDS`, and the rows its routes declare count them.

A repository's owner and name change without any of its issues changing, so a Project doesn't rely on its copy. Every
read asks the directory whose each repository is, and `seen` puts the owner and name from that same row on the item,
before a view filters or groups, so no view reads anything more. The stored copy follows too, for what reads it with
nobody asking, such as a workflow's filter: a rename or a transfer queues one `project-items/carried` message, which
tells every item's Project again a page at a time, and each telling carries the owner's account for the Project to name.

A person's login changes the same way, but their issues are spread over any number of repositories, so nothing has a
bounded list of them to tell. The copy keeps the login each person had when the issue last changed, and reads put it
right instead. The same directory batch that says whose each repository is also names the people on the items being
shown (authors, assignees, reviewers and creators, up to `MAX_PEOPLE_NAMED`), and `seen` gives each one their login as
it is now. It also resolves the logins a filter names (`ProjectsFilter.loginsNamed`, up to `MAX_FILTER_LOGINS`) to
accounts, an old login included. So `assignee:`, `author:` and `reviewers:` match by account, whichever login was
typed. Auto-archive, which runs with nobody reading, asks the directory for its filter's accounts itself, only when
the filter names people. A workflow that runs as an issue changes matches the copy just told, which already has the
person's current login.

A team's role on an organization's Project lives in the Project (`team_collaborators`, ≤ `MAX_TEAM_COLLABORATORS`),
where its admin is checked. Membership is the Tenant's: the standing call the Project makes on every request already
carries the Project's team ids, and the Tenant answers which of them the caller is in (`ReachSql.teamsAmong`, joined
with `teams`, so a deleted team counts for nothing), for a person inside the organization only, never an agent. So a
team role costs no subrequest, and stays exact however many teams someone is in. The Project copies its teams to the
directory (`project_teams`, keyed by owner, since team ids are an organization's own) for the team's page, which reads
a page of them in one call.

Add item's presets (the `v` it posts) are its column's, lane's and slice's values and then what the view's
filter names (lib/projects/filter-fills.ts): the filter is read by the Project's own parser
(`@githost/repo/projects-filter` `parse`), so a qualifier means the same to the fill as to the view, and the page
only decides which terms name one value. It costs no read: the view already has its fields and filter.

The item panel (lib/projects/item-pane.ts) reads an issue's or pull request's last `PANE_COMMENTS` comments from its
repository beside the text, as the caller, names their authors in one call, and renders the text and every comment in
one `bodies` call. A comment the caller can't read leaves the panel without comments, not without the rest. Its fields
form is the one an issue's sidebar opens (`ItemFields`, lib/projects/item-fields.ts), posting `op=fields` to the item:
only the fields whose value changed from the one drawn are written, so a field someone else set meanwhile stays theirs.
A comment (`op=comment`) and an edit of the title and text (`op=edit`) post to the item too, and go to the issue's
repository as the viewer, through the same writes its own page makes (lib/repo/collab-writes.ts). An edit sends only
what was changed, with what the panel showed (lib/edit-conflict.ts), so the repository refuses (409) a text someone
changed since. The panel's title is the Project's copy, which reaches it by a message from the repository and can lag
a moment behind an edit; a title edited in that moment is refused, never written over. A refused comment or edit
draws the panel again with what was typed in its form.

## Workflows

Workflows hold a Status option by its id, so renaming the option leaves them working. Auto-archive runs from the
object's alarm.

**Auto-close issue** closes an issue when a person sets its Status to the option chosen.

- **It costs no extra call.** Setting a Status already tells the issue's repository, so the same call asks for the
  close. The table, the panel, a drag, the API and the tools all set values through `patchItem`, and a paste or several cards dragged together through `setValues`, so all of them close.
  `setValues` places the cards too (`after`), in the order given; its Undo is the same write with the last one first.
- **The repository decides.** The issue closes as the person who set the Status, only if they could press Close there
  themselves. Otherwise the Status still changes and the page says the issue stayed open.
- **Only a person's write closes an issue,** never another workflow's, so two workflows can't chase each other.
- **Undo reopens it,** unless the issue's own state has changed since. A rename or a comment doesn't stop it.

**Code review approved**, **Code changes requested** and **Pull request linked to issue** need no call of
their own. The Repo already tells each Project of a review or a cross-reference (project-items CHANGES_FACTS), and
`contentChanged` compares the item's reviewers and linked pull requests before and after. A reviewer whose word is new
runs the review workflows, and when both verdicts are new, changes asked for win. A pull request number not there
before runs the link workflow.

**Auto-add sub-issues to project** is the Repo's: when an issue gets a parent (`issues.parent_issue_added`), it offers
the sub-issue, through its own queue, to each Project that holds the parent and doesn't hold it (`markSubOffered`).
That's one `project-items/offer` call each, as auto-add makes. The Project adds it only while the workflow is on, as
whoever last changed the workflow (`workflows.by_*`, migration 0027). The Repo finds the Projects that hold the
parent among its own items, so it offers a sub-issue whose parent is in the same repository.

An issue's news can arrive late. `contentChanged` ignores any that's older than what the item has.

## When a card last moved

Each item says when it last moved (`movedAt`), so Home can say how long it has stood still. A card moves when its Status
really changes, to none included, whether a person, a paste or a workflow sets it, and when its issue or pull request
closes or reopens. Nothing else is a move: not a change of place in the order, another field, or an option of Status
being deleted. The Status an item is added with is where it starts. It's null until the first move since githost began
keeping it, and for an item in a repository the reader can't read.

## The burn-up

Insights opens on GitHub's burn-up: items by their issue's state over time, never by Status. Archived and deleted items
are left out of every day, and a filter applies to what items are now.

Each change of state is a row that also keeps the state it left. So a read starts from what each item is now and undoes
the changes back to the start of the range, without reading any item's whole history. It reads at most `MAX_STATE_ROWS`
changes; past that, the chart starts at the oldest one it read and says so.

A chart of every item, counted rather than summed, read by someone who can read them all, is exact on every day without
that limit (#483). Each change is also logged in `state_log`, a running total of what each state gained and lost, so a day
is what each state holds now less what the changes since did: the last row at or before it, one seek. Archiving or deleting
an item takes it out of every day, which would rewrite every later total, so its logged changes go into `removed_tree`
instead, sums of their logged changes by time at eleven levels (level L by time / 16^L), which the chart subtracts. A day
reads the log's row and at most 166 of the tree's, whatever the history. Taking an item out or putting it back writes a
row a level for each of its changes, summed first across everything one request or one auto-archive pass takes, so the
levels they share are written once. Writes cost far more than reads, so the tree is wide rather than deep. Changes from before the log began
(migration 0026) aren't in it: those days are walked from where the log begins, with the same limit and note. A filter,
a sum, or an item the reader can't read takes the walk, since the totals count every item.

A point is the end of its day in the reader's zone, which the page sends as `zone`, so a day has one count in every range
(#637); the last point is the range's end, now when that's today. Days are stepped by date (`zone-days.ts`), since 24 hours
isn't a day where the clocks change.

A custom range is two days in the reader's zone (`customSpan` in `project-insights.ts`). It and Max read every change,
since they start no earlier than the first item's oldest one. Past `MAX_COPIED_ITEMS` open items nothing is charted, and the page says why.

## Saves that are refused or lost

- **A refused save** draws the page again with what was typed. A draft's form carries a digest of the text it was drawn
  with, because the item's own time also moves when its Status changes. Its assignees are a form of their own, the
  whole set ticked, as an issue's sidebar sends them.
- **A save whose answer was lost** may have gone through. **Try again** is offered for every write but adding an item,
  which would add it twice. A move names the item's time (`expect`), a value what its field held (`was`), and archiving or restoring twice does no
  more than once. If a second try is refused, the page says the item "had changed already", since the change may have
  been the first try.
- **A cell, and an item's own fields,** are checked against what their field held when the page was drawn, not the
  item's time, so two cells of a row set one after the other both save. If somebody changed that field since, nothing is
  saved: the page shows theirs beside what was typed, and **Save yours** (or Save, in the panel) puts it in place of theirs.
- **An answer waits for someone typing.** A write in place draws the view anew, so while a cell is half typed or a
  list half ticked, only its outcome is shown. The view follows once they leave it (`typing` in `ProjectDrag.astro`).
- **A paste** posts what the page drew in each cell (`was`) in place of the item's time, so an unrelated change to an item
  doesn't stop it. A cell that no longer holds that is left and counted in the answer. Undo is the same write the other way.
- **A field's save** changes one thing on the field as it is now, read just before, and is refused if the field changed
  in between. So it can't write over options someone else has just added.

## Where the API goes further than GitHub's

- **A view can be read and made again.** GitHub's API takes only a view's visible fields. Ours also takes its grouping
  and sort, by the names GitHub reads them by, and its slice, sums, roadmap and columns. A change sends only what it
  changes: an unset key sent as null would clear the rest of the view.
- **The agents' tools take names, not ids.** The Project itself resolves a field, option or iteration by the name people
  see, so setting a value is one call.
- **A Project's node id** is `PVT_` and its id (not the number in its address) in base64, so `PVT_NA` is real and not a placeholder.

## Checking a change

`apps/repo/test/projects-domain.test.ts` has the rules and their costs, `apps/web/test/project-*.test.ts` the forms, and
`apps/api/test/projects-*.test.ts` the API. To count the rows of each action on a running githost, run
`tests/system/rows-actions.ts` with `ACTIONS=projects`.

Then use it. `node tests/ui/projects-walk.ts "table board"` starts a githost with made-up people and works through the
sections you name, by mouse, keyboard and touch, at desktop and phone widths. It prints its pictures into its log, and
`tests/ui/walk-pictures.ts` takes them out. Look at them: most of what has been wrong with these pages, no test caught.
