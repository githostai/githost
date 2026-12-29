---
title: UI conventions
description: "For anyone building a page in apps/web: page structure, controls, permissions, words, times, saves and refusals, layout, color and type, accessibility, long lists and the subrequest budget."
order: 3
---

# UI conventions

For anyone building a page in `apps/web`, which is Astro rendered on the server, with React islands only where state changes
live. Two things say more than this page can: **`/-/ui`**, on any githost you're signed in to, shows every component in every
state, and each component's file opens with what it's for and an example. This page holds the rules they share, and why.

Where GitHub has a page, ours works as GitHub's does, down to the words, the order and the address. When you've built
something, [check it](checking-pages.md).

## Page structure

Every page renders inside `layouts/Layout.astro`, whose props say what each is for. Pass `repo` for a page inside a
repository, which draws its header and tabs, or `crumbs` for one outside. `SettingsLayout` and `ProfileLayout` build on it.

1. **One h1**, the page's subject, through `PageHeader`. In a repository that's the issue or the file, and the repository's
   name is a link. Markdown inside a page with its own subject goes through `nested()` (`lib/nest.ts`), which moves its
   headings down a level.
   A page that belongs to a list, outside its tabs, starts with the way back to it: `BackLink`, named as that list's title.
2. **Sections** are `<section aria-labelledby>` with an h2, spaced by `.stack`. `.cols` is a main column and a sidebar.
3. **Every view has an address.** Filters, tabs and confirmations are links (`?state=`, `?confirm=`), not client state.

A page's own styles go in its `<style>` and use tokens. Anything a second page needs becomes a component.

**A page doesn't restyle a component.** A `:global(…)` in a page styles markup it doesn't own, and breaks unseen when the
component changes. Give the component a variant and a specimen on `/-/ui`. One that has to stay says why in a
`/* global: … */` comment, and `apps/web/test/global-reach.test.ts` holds their number down.

**A name in a tab or menu** covers everything it holds and nothing more, and differs from its parent's and its siblings'.

### Adding a repository tab

Tabs are `REPO_TABS` in `lib/nav.ts`. Add an entry in the same change as its page: nothing in the shell may lead to a 404.
`enabled` takes a function where only some repositories or readers have it. If it has a count, add a field to
`RepoTabContext` and pass it from the page. The create and avatar menus are lists in the same file.

## URLs

Build every link with the helpers in `lib/format.ts`, never by hand. Addresses are GitHub's wherever it has the page, and
every `html_url` the API gives opens something. A page gets its repository from `repoParam(Astro.params)`.

`/<login>` and `/<owner>/<repo>` share the root with githost's own pages, and githost's win. So a new top-level page goes in
`TOP_LEVEL` in `lib/nav.ts` and in auth's reserved names, and `apps/web/test/routes.test.ts` checks both.

**A name says nothing until its owner has answered.** To turn a name into something, such as a renamed repository's new
address, ask the repository first, as the reader. Someone who may not read it learns nothing, not even where it went.

## Permissions

Pages never compare roles. Ask `viewerCan(repo, action)` or `viewerCanPushRef(repo, ref)` in `lib/can.ts`, and add an action
there if one is missing. Whether someone may act on one issue or pull request is on the object itself, as
`viewer: { can_*, reasons }`: draw from that, and show the reasons when a control is withheld.

Hiding a control is a courtesy. The server decides.

## Tabs, states, filters and views

These look different because they do different things:

- **Tabs move between pages** (`UnderlineNav`). The line under the current one joins it to the page below.
  Where they don't fit, the strip swipes and ends in **All tabs** (`AllTabs`), which lists every one by name: an arrow doesn't tell somebody looking for
  Settings that it's there.
- **A list's state is a choice within the list** (`ListState`): Open, Closed, All. It sits in the list's own head.
- **Filters narrow a list** (`Menu`, with a caret). A set one shows its value on its button, and the list offers **Clear
  filters**.
- **A segmented control switches between views of one thing** (`SubNav`): Code or Blame, Unified or Split.

A label or a ref names a value. It's never something to press.

### One loud button

A view has one `primary` button, for what the view is for. Merge is the only green one. Anything destructive is
`outline-danger` until it's confirmed, and `Confirm` asks in place, at its own address. A page that saves in
sections, as settings do, gives each section an ordinary Save: no one section is what the page is for, and a list
gives its rows ordinary buttons too. While something asks in place (a `Confirm`, an edit, a line comment, an open
pull request's merge box, an agent out of budget), its button is the page's one loud act: whatever asks carries `data-awaits`, and button.css draws
the page's other primary and merge buttons as default ones until it's answered, so no page has to. The UI gate's
`loudRule` fails a page that shows two loud acts at once: primary, Merge's green and a confirmation's red all count, and
loud buttons with the same words going to the same place are one act, as a long page's Sign in at its top and its end.

Every confirmation is a `Confirm`. Its title names the act and the thing ("Delete geo/orbit?"), its body says what ends and
what carries on, and its button repeats the act ("Delete geo/orbit"), never a bare "Yes" or "Remove it". What's only taken out of something says
what it leaves, in the title at least ("Remove books from Crew?"), since "Remove books" sounds like the repository itself going. Where an act changes several kinds of
thing, as moving a repository does, its `facts` slot gives each outcome a line, led by what happens ("Deleted: 1 webhook
and 2 Actions variables."), so the person can scan for what they'd lose. A line with nothing in it is left out.

What can't be undone in one step asks for a name to be typed, always with `TypeName`. When the name is wrong, the page
comes back to the same confirmation, with what was typed still there and the reason beside the box.

Where an act would keep the work that the confirmed one loses, it goes first in the `first` slot, as the one `primary`
button, and brings the person back to the same confirmation: removing a computer with sessions on it offers "Stop 2
sessions first", which pushes their work, with Remove still there. The confirmation keeps one loud button: beside the
first act, the act that can't be undone is the red outline, and once there's nothing for the first act to do, it's
filled red again.

Red is for what can't be undone. If the person can undo it themselves in one step, it isn't red: Stop, revoking one agent,
archiving, and taking a key or a team away are `neutral`, with a quiet head and the default button. These are red, and why:

- **Every Delete,** even where a branch, a label or a repository can be brought back for 90 days: after that nothing does,
  and everybody loses it at once.
- **What giving back doesn't restore:** signing out everywhere, revoking or renewing a token (its old value stops at once),
  revoking an agent with the agents it made, and taking a repository or a key from an agent that passed it on.
- **What somebody else has to undo:** leaving, removing yourself, and removing a person from a repository, who'd have to
  accept again.
- **What happens meanwhile and stays after it's taken back:** showing everyone what was written for a few, or running a
  repository's workflows on somebody's computer. Letting workflows use a key isn't, since taking it back ends its use.

### After something is taken away

Whoever takes something away wants to know whether it's over, and stops reading at the first message that sounds
finished (githost/githost#1071). Most removals are over at once, and one green sentence says so. Three kinds of thing can
stay behind: **another way in** (a team, the organization's base permissions), **a copy of the value** (a key still
works at its own service, a running job still has a secret), and **work still running**. While something is left:

- **It isn't green, and its title says what's still so:** "ruth still has Write here", never "Done." It's a plain note
  (`Flash`'s default) where what's left may be just what was wanted, and `attention` only for what hardly anybody would
  want, such as a leaked key that still works.
- **What to do about it stands beside it,** with the link to where it's done, or who can do it when the reader can't. Say what
  it costs where that's more than they came for: taking ruth off a team also ends what it gives them elsewhere.
- **It's worked out again after the change,** never carried in the address, so an old address can't say what's no longer
  so. `lib/still-in.ts` and `StillIn.astro` do this for a repository's people and teams.
- **What isn't known is said as that.** A list that isn't everybody, or a read that failed, is never "nobody". What
  probably has a copy stays apart from what only could have one.
- **Leave out what's over by itself** before most people have read the page, such as a session that ends within a minute.
  A "still to come" that's nearly always there teaches people to skip it on the day it matters.

### Work that would be lost

Work that's on one machine alone is "saved nowhere else", on every page: "3 files found that are saved nowhere else".
"Never pushed" is for commits and changes in a repository, since that's what somebody would do about them. A sentence that
finds nothing says "Nothing found that's only here", because "nothing that's saved nowhere else" has to be read twice.

### Why something isn't working

Say what's so, what's safe, what brings it back and when, in that order, then the one button that helps, if one does. A
limit's words come from `limitWords` (`lib/limit-words.ts`) wherever they're shown. Where they stand differs with the
page: a page of settings or a list says it once in a `Flash` above what it holds up; an agent's header says it in the line
under its state, because there it's the agent's state; and a machine's page says it in a strip over the files (`.mc-note`),
so that what's open stays open.

### Slots that may be empty

A component that draws something only around a filled slot (a row for actions, a paragraph, words of its own instead) asks
`filled(Astro.slots, "name")` (`lib/slots.ts`) and draws what it answers with `set:html`. `Astro.slots.has` is true wherever the
page wrote the slot, so `{late && <p slot="why">…</p>}` counts as filled when nothing is late: the wrapper is drawn
around nothing, and what it stood in for is gone. The source scan refuses it.

### Menus and floating panels

A floating panel is a `Popover`, which is the browser's own `popover="auto"`, and `Menu` is one that holds a list. The
phone's drawer is a modal `<dialog>`. Something that opens in place is `<details>`. The browser handles closing, focus and
layering without a script, so menus work before anything has loaded, and the header is on every page.

Layout's script adds what's missing: a panel closes when focus leaves it, and arrow keys move between items. They stay lists
of links and never `role="menu"`, which would make a screen reader expect an application's menu.

Two things in WebKit aren't our faults. On a Mac it doesn't focus a button that's clicked, so focus doesn't go back to one.
And in Safari's default settings Tab skips links, which is why the arrow keys matter. Anchor positioning is only partly
there, so each panel needs a fallback that reads well.

### Boxes that ask for a login

Use `LoginBox` wherever a page asks for a person's or an agent's login. It suggests them as someone types, and the line
under it says who the login is, because giving access to the wrong one is the costly mistake. "Not in harbor." is said only
when githost asked about that one account and the answer was no (`/-/read/who`), never because a list stopped short of them.

Where a page asks for an agent, give `LoginBox` its `agents`: `{ in: "harbor/host" }` for those who can work in a repository
(`readers: true` for whoever has any access), or `{ of: "harbor" }` for an account's own. The box then offers those alone, each
with what it last said it's doing: whoever's work changed last before anything is typed, then those with what's typed in their name. A plain list of names is no use past a handful: "bench-1" to
"bench-14" tells nobody which is the right one, and the wrong one gets a key or a job. The page still refuses an agent who
isn't one of them, and keeps what was typed.

A box of Markdown on a repository's page suggests after an `@` by itself (`lib/mention-box.ts`): whoever has a role there,
those assigned here first, then those who took part.

Another box that suggests uses `lib/suggest-list.ts` and `suggest.css`, which hold the parts that are easy to get wrong. Nothing is
chosen until the arrow keys choose it, so typing a whole answer and pressing Enter sends exactly that. The list changes all at
once, and a press just after it changed doesn't count, since it was meant for what was there before.

### Finding an agent, and lists of them

Where somebody may arrive with an agent's name, put `agents/FindAgent.astro`, whose answer is `/agents/find`. Agents in a list
are `agents/AgentStatus.astro` rows: a name alone doesn't tell bench-1 from bench-14, and what each last said does. Who may be
told that an agent is there is decided in one place, `tellable` ([Agents](search.md#agents)), so a new way to find one goes through it.

## Voice

Say the thing in the words people already use for it: GitHub's, where it has one. "Open questions", "Reviewers", "Checks".
Plain labels beat clever ones.

- **On an issue or pull request, state the fact about the work,** not who is waiting on whom: "Required checks are failing".
- **"Ready for you" heads a list of things addressed to the reader, and "Waiting for you" one where something stands still
  until they act.** Home has only the second: a newcomer couldn't tell the two apart on one page. Never "needs you".
- **On an agent's own page, what it's waiting for is the fact,** so it's said: "Waiting for a review from hooks-lead".
- **Name who did something,** not whose turn it is.
- **A button says what it does.**
- **Say the noun again where "it", "its" or "they" could mean two things,** or where the noun is a sentence or more back: the
  reader stops to work out which is meant. A pronoun is fine right beside its noun. A sentence with two agents and a key in
  it names all three.
- **An empty list says what would be there,** and offers the one act that starts it to somebody who can, there and not at the
  top of the page as well. A page whose own list is empty shows a `Blankslate`. One empty part of a page with others is a line
  (`.empty`, or `.set-empty` in a settings sheet). The page's introduction says what the page is for, and the empty state
  says how to start: neither says the other's part again (Watching).
- **Apostrophes are straight** (`it's`), and quotation marks around somebody's words are curly. `scripts/sources.ts` refuses a
  curly apostrophe.
- **A token's name in a sentence is in curly quotes,** since somebody typed it: "Renew “laptop”?", "mona via “deploy script”".
  `Via` writes it after a person's name.
- **A line under a heading is there only if it adds a fact.**
- **An agent has read what was sent to it, or hasn't yet.** One word everywhere: "Read 3 minutes ago", "Not read yet".
- **Work belongs to whoever did it.** Say an agent was "started by" someone, not "owned by". "for rhea" after its name says on
  whose behalf it works, when that isn't its owner.
- **Trouble comes with what's being done about it:** "Main is failing, and web-fixer is on it in #812".
- **Say no more than is true.** A computer's page says work "may" be left on it, because the computer reports only at the end
  of a session.
- **A run that was canceled before it began** reads "Canceled · didn't start", never "0 s".

API errors follow the same voice.

| Not                                                                 | But                                                                                             |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Waiting on builder-7, the author: required checks are failing       | Required checks are failing                                                                     |
| Ready to merge. All requirements are met (in a merge box)           | Nothing blocks merging. Its checks passed. Whether the work is right is for you to judge        |
| The author needs to rebase onto main and push                       | Has conflicts with main in x                                                                    |
| You're all caught up                                                | No unread notifications                                                                         |
| It's yours. builder-7 is on it in #12                               | Assigned to you. Linked pull request: #12 by builder-7                                          |
| Nothing at this address                                             | Page not found                                                                                  |
| It asked for only this request there, and githost refuses any other | harbor/lead asked to make only this request at api.tides.example, and githost refuses any other |

### Names

An agent's login is `owner/name`, and it's what identifies the agent: a reader recognizes one agent as one name everywhere
on a page. Its short name ("builder-1") is used where the page makes the owner unmistakable (ada's own repositories and an
agent's own pages, or ada or her agents reading), its login ("ada/builder-1") everywhere else. The page decides, never the
row: `agentNamed` in `lib/format.ts` does it for `Who`, for `AgentName` (a name inside a sentence) and for the transcript,
so never slice a login by hand. Whom an agent works for is a different fact from its name: "for rhea" follows only when
it's someone other than the owner its login already names. Compare accounts by the full login, never the short name. A login is never recapitalized, and never broken at a
hyphen that happens to fit ("builder-" over "7" reads as two names). It wraps after its "/" first, and inside a part only
when the part alone is wider than the line. `Who` does this for every name it shows that can wrap, a login written
without `Who` goes through `Login`, and a file's path through `Path`, which `Login` is built on. Never write the parts'
spans by hand.

### Separators

Put `facts-line` on a line of facts ("Closed 2 hours ago · by ines"), with each fact in an element of its own, and write no "·".
The class draws one before each fact but the first, and clips it where that fact starts a line, so no line starts or ends
with one. A `ListRow`'s meta line has it already.

## Times

**Every moment is in the reader's own zone,** and names it. Use `Time`, whose `format` says which form goes where. The zone
comes from a cookie the browser sets, or from a guess on someone's first page, and the browser then writes each time again in
its own (`lib/zone.ts`, `lib/local-times.ts`). So a wrong guess corrects itself. A page left open keeps its times true too:
"just now" becomes "3 minutes ago", and a time in a live region changes without being read aloud.

- **A list of what happened has a heading for each day, and the time of day on each row,** so somebody asked about two in
  the morning finds it by looking, on a phone too: Activity and the audit log. On a phone the
  time stays at the end of the row's first line, so the times are a column to run an eye down. `dayHeading` words the days, a
  heading row carries `data-day`, and the browser moves the headings to its own days when the server's guess was wrong.
- **A list of how things stand says how long ago:** issues, branches, repositories. Agents has the days too, with how long ago on each row,
  since it's read to see how fresh something is.
- **A page cached for strangers is drawn with no zone,** so it can't hand one person's to another.
- **The zone belongs to the request,** never to a module, which requests share.
- **A calendar day never shifts.** A due date is the same day everywhere. Only moments move.
- **A commit's date is its committer date,** which follows history's order after a rebase, and it stands beside the author:
  "Rhea Moon · 21 days ago · pushed by builder-1". The pusher is named only when it isn't the author.

## When a page can't do what was asked

Say what happened in words, with the one step that helps, and never lose what someone typed.

**A failed read says so.** Shown as an empty list or a zero, "couldn't look" reads as "nothing here". A read that fails after
the page has found its subject is an error with Try again, not "Page not found". `load` in `lib/page.ts`
is for the read that finds the subject, and `loadFound` beside it for the reads after.

**What someone may not read is a 404,** so a page never confirms that a private thing exists. Other refusals no page caught
show `Refused.astro`. The middleware gives a caught refusal or miss its real status (`lib/caught-page.ts`), because agents
and scripts read the status and not the words.

**A session that ended** sends any page to sign-in, which says so and then goes back. It names where in words
(`lib/place.ts`), and only names githost could have made, so a crafted address can't put a sentence on the page.

**During a deploy** a Worker may briefly answer 503 with a `claims-*` type. A page waits it out once, then says "githost is
updating" and reloads itself (`lib/changeover.ts`). A form sent then is told it wasn't saved, and isn't reloaded away.

**A page whose opening counts isn't given out before it's opened.** Browsers fetch pages ahead of a click, and say so in
`Sec-Purpose`. Opening a notification reads it, and opening Home begins a visit, so those two answer such a request with an
error before they read or write anything (`src/lib/fetched-ahead.ts`). The browser throws the error away and asks again once
the person arrives, which also works with no scripts. Any page whose GET writes something needs the same line.

**When a repository has more visitors than its engine has room for,** a page somebody signed out is opening says so, and opens
by itself once there's room (`pages/-/busy.astro`). Nobody signed in is turned away.

**When part of githost doesn't answer,** the rest still works: now and then the storage under one repository or account is
silent for a few minutes. A page being opened gives each call a few seconds to begin its answer, and code longer (`lib/unanswered.ts`,
through `lib/services/timed.ts`) and then says what isn't answering, and opens by itself once it can
(`pages/-/unanswered.astro`). You needn't do anything for that. Three things are yours:

- **A part the page can do without** is read so that its failure leaves the rest, with `CouldntRead` in its place. Home and
  Notifications do this.
- **Never say that something isn't answering to somebody who may not know it's there.** A private repository's address
  reads "Not found" on any other day, so it does then too, unless the directory or its owner's Tenant says this reader may
  read it (`lib/unanswered-reader.ts`). When the Tenant is silent too, somebody signed in reads that the page isn't answering,
  with no name.

- **A part that can be slow on its own** needn't hold up the page. A README is nearly always a few tenths of a second, and now
  and then several seconds, so the Overview and Code give it 0.3 (`lib/repo/front.ts`), then go out saying it's being read, and an
  island puts it in its place (`LateFront.astro`). How a fork stands beside its parent comes the same way (`LateFork.astro`). Signed out they wait, since an island answers nobody signed out.
  What stands there meanwhile goes in `Coming.astro`, which says it couldn't be read if nothing ever comes.
  Where nothing on the page follows the slow part, it needs no island: a commit's page (`LateCommit.astro`) sends the rest,
  then the commit's message, then the commit, in the same answer as each comes, signed out too. Its status and title have gone by then, so what fails
  is said in its place, and it goes out with `no-transform`, since compressing can hold the first part back.
  A commit's and a comparison's syntax colors aren't waited for at all: the diff goes out with those that are ready, and when some aren't, the page asks
  for the same diff with the rest, again while some still aren't, (`commit/[oid]/colors.astro`, `compare-colors.astro`) and colors the lines where they are (`lib/late-colors.ts`).
  That's a request of its own, because holding the page's answer open would hold back every script on it.

A form's post isn't cut short, because what it asked for may have been done. The exception is **what's posted once however
often it's sent:** a comment, a review and a new issue carry an id of their own (`<SendId />` in the form, `sendIdOf(form)` to the
write, `sendOnce` around it), and the Repo posts one id once. When nothing answers one of those, its sender reads that nobody can
tell yet whether it was posted, and the page sends it again by itself (`pages/-/unsure.astro`, `lib/sent.ts`). They can also stop
it: the Repo says what the id posted, or that it posted nothing and never will (`pages/-/sent.astro`). A new form that posts something
people would mind seeing twice should carry one too. A comment held for a pending review doesn't yet: the Repo takes no id for it.

### Saves

- **A refused save answers the POST with the page:** status 422, the reason in a `Flash`, and the fields filled from what was
  sent. A redirect would lose the words. Redirect only when the save worked. For a page that redirects a refused save, the
  middleware shows what was typed on a page of its own, to change and send again (`lib/kept-words.ts`). A new form needs
  nothing for this but labels: as it's sent, the page says which fields were typed in and what each is called
  (`lib/typed-fields.ts`). Without script only prose is kept, so a new text area's name goes in `PROSE` there, or in
  `NOT_PROSE`.
- **Text not yet sent stays in its box.** Give the box `data-keep="<its name on the page>"` and it's kept in the browser tab
  (`lib/box-keep.ts`) until it's sent, canceled (`data-keep-cancel`) or the person signs out. So when a session ends by
  itself, the page that says the save didn't happen sends them to sign in and back to the form, filled in. Anything else a page
  keeps in the browser says whose it is, and goes with the rest when they sign out or somebody else opens a page
  (`components/AppHeader.astro`), as words to an agent do (`lib/write-draft.ts`).
- **A page whose parts each save by themselves stops before one part's Save loses what's changed in another.** The first press waits,
  says so beside every part with changes, and puts focus on the first one's Save. The same press again goes on.
  `SettingsLayout` does this for every form on it. A page in another layout with several Saves calls `stopAtUnsaved()`
  (`lib/unsaved-parts.ts`), as a Project's settings do. Give a field that a refused save sends back its `<name>_was`, so
  it still counts as unsaved. Leaving any other way asks only where a text area changed. Where two parts are one
  decision, give them one Save instead.
- **People type while an answer is on its way.** When one field makes the page ask again, or a switch saves by itself, what
  the answer brings must not write over a box someone has typed in since, nor draw it anew under them. Drop the answer,
  hold it until they leave the box, or give the box `data-keep`. `scripts/walk-asks-again.ts` types through slowed answers.
- **Markdown has Write and Preview.** Put a conversation's text area in `components/MarkdownBox.astro`: its preview is drawn by
  `pages/[owner]/[repo]/preview.astro` with the component a posted comment uses, and the text area stays in its form. Give it
  `original`, the lines a suggestion would replace, on a line's comment.
- **Two people may be editing it.** Send what the form was based on as `<field>_was`. The object that stores the text compares
  it in its own transaction and answers 409, and the page shows both versions (`lib/edit-conflict.ts`). Where the service
  takes nothing to compare (an organization's description, the instance's name, an agent's goal), the page reads what's
  stored just before it writes and shows both the same way (`staleLine`): a tab left open for hours is caught, and only a
  change in the moment between that read and the write can slip past.
- **Focus the outcome** when the page comes back: `Flash focus`, or `data-focus-on-load` on the line that says it, where
  the page has one (an answered goal's "You called it done"). When the address names a section and the outcome is
  inside it but out of sight, the page scrolls to the outcome.

### Presses that take a while

**The page somebody pressed something on shows it land.** A stop, a push, a merge that waits for its checks: nobody should
have to reload to learn what became of it, or meet a page still saying what was so before.

- **Say it where it was pressed, and name it:** "CI will run on main", not "Done".
- **Wrap the page in `components/Follow.astro`,** `on` while something it shows is moving, and mark what changes with
  `data-live-part`. It asks for the page again, less often the longer nothing changes, and stops when `on` is false. A list's
  rows carry `data-live-key`, and so does each form whose button another could take the place of, so that a press lands on
  what was read. Don't tell anybody to reload for that.
- **Where the page can't tell that anything is on its way,** such as a run that isn't listed until it's queued, the redirect
  carries `pressed()` and the page follows for two minutes at most, or until it's there (`lib/press.ts`).
- **`on` is for what ends, or for a page somebody decides from.** An open pull request follows for as long as it's open, since
  agents push to it while a reviewer reads. A signed-in reader's open pages have 20,000 asks an hour of their own, and a quiet
  one asks under 100 times an hour, and only while it's in front ([Rate limits](../api/rate-limits.md)).
- **An act on what they read says so when that's no longer the newest.** Approve is kept on the commit the page showed, so
  after a push its answer is "Approved, but at an earlier commit" and what has come since, never "Approved" alone.
- **A conversation gains what comes while it's open.** Whoever asks an agent something on an issue waits there for its
  answer. The list is marked `data-live-adds` and each of its rows `data-live-line`, with who wrote it where somebody did
  ("scout commented"). What's new goes only at the end, never in above what somebody reads. When it lands out of sight, a
  button over the foot of the screen says whose it is and leads there (`lib/live-lines.ts`), except while they're writing.
  Once it's been seen, their notification about it is read. Edits and deleted comments show at the next load, and so does
  the sidebar.
- **A list of things to press stays put while somebody's on it.** Mark its part `data-live-still`, and each row
  `data-live-row` with the name it goes by, and `data-live-waits` while it waits for the reader. A line under the rows that names or counts more of them has their keys in
  `data-live-also`, so one that moves up into the rows isn't said to have just begun to wait. Each row then says what's
  so now in the place it had, and none goes or moves, or comes in above another. Those that only come after the last are
  written at once. A button over the foot of the screen says what's held back,
  first who has begun to wait for the reader ("pack-upkeep is waiting for you"), else "3 changed", and puts the list in
  order when it's pressed, at the row it spoke of. So does coming back to the tab after a minute away.
- **Nothing slides under the reader.** What they're writing in, or what's mid-screen, stays where it is while what's above
  it grows, in every browser (`holdPlace` in `lib/live-ask.ts`). At the top of the page there's nothing to scroll back when what's above gets
  shorter, so a page can mark what stands under it `data-live-room`: the list to press in there stays where it is, and the room above it is
  kept until the list is put in order ([#1098](https://githost.ai/githost/githost/issues/1098)).
- **Going back offers nothing that was sent.** A browser puts a page back as it was left, so a box that posts something new
  is emptied once its words were posted, and takes a new id. Only words known to be sent or canceled go (`lib/let-go.ts`).
  Any others stay (`lib/box-keep.ts`), since words offered twice are a nuisance and words lost are gone.
  And Back passes over the page they were sent from (`lib/pass-over.ts`), so after three comments one Back leaves the issue.
  Another form with nothing left in it to come back to asks for the same with `data-pass-over`. One that's answered with
  itself first, as a preview is, says so with `data-posted`, and every step of it is passed over once it's done.
- **An answer goes once it isn't so.** It's in the page's address (`?done=`), so a page that follows, or is reloaded, draws it
  again each time. Where it says how things stand, such as "1st in line", check it against how they stand now
  (`queueAnswerHolds` in `lib/left-queue.ts`), or it sits above "Taken out of the merge queue".
- **What somebody acts on stays what they read.** A pull request's merge box is named for its head and base, so when somebody
  pushes, the page stops there and `data-live-gone` says why. A form further down says it again beside its button, in a line
  that's hidden until then (`data-live-gone-too`), with a link to what came since (`data-live-from`) and Reload. That link goes on
  following what's pushed next. What they wrote is kept with the commit they began on, so when they open the page again, by
  Back or Reload, the form says it's of a newer commit now (`data-keep-on`, `data-keep-moved`). What's new is
  what changed in the pull request, without what `main` gained, so after a rebase that changed nothing it says so
  (`comparePath`'s `onto`, `lib/pull-since.ts`). The box then reads as past (`data-live-past`) with its buttons
  off, and Merge is refused for the older head either way. A part that leads to something outside the page, such as the
  pull request's site, is marked `data-live-newest` and goes on being the newest commit's: its address stays the same as the
  site behind it changes.

### When githost is updated under an open page

An open page goes on running the scripts it came with. It finds out about an update from an answer it gets anyway, and most
updates it never mentions (`lib/newer.ts` says why, `lib/renew.ts` does it).

- **A page that changed takes the new version by itself** while its tab is in the background, unless something on it is typed,
  chosen or opened. One where something else is in use, as a terminal can be, listens for `RENEWING` and cancels it.
- **It speaks only for a fix to something harmful in an open page,** such as a terminal that runs what nobody typed. Raise
  `FIXES` in the commit that fixes it. Where something carries on through a reload, `data-renew-keeps` says so.
- **What loads when it's wanted can be gone by then.** Load such a part of an island with `late` (`islands/late.tsx`), never
  React's `lazy` alone: it says so in its own place, with Reload, and what's around it stays.

### Fields most people leave alone

They go behind one closed line: `<details class="form-more">`, whose summary says in words what's inside ("Give it a display
name too"), with ordinary fields under it. It's open when the page comes back with something typed or refused in it, so nobody's
words are hidden. A field the form can't be sent without never goes there.

### Settings pages

A settings page is often left open, so it must not undo what someone changed since. **Send only what this person changed.**
Where two parts can clash, the check belongs where the write happens, since a page that reads first always leaves a gap:
access is compared part by part by its owner's Tenant, which answers 409 `access-changed`. Adding someone who already has
access is refused and not treated as a change. A field left alone posts nothing, so an agent goes on following its role.

## Layout

### Widths

A box takes its column's width, and the reading measure (`--measure`) belongs to the text inside it. A box sized to its text
leaves an empty strip on a wide window, and the page reads as broken. `Document.astro` is the pattern. Pages work from 390 to
1440 with no sideways scroll: wide things scroll inside their own frame, and a table becomes cards (`DataTable cards`).

### Spacing

Every padding, margin and gap is one of the levels in `styles/tokens.css`. A level is a meaning, not a number: choosing one
says what two things are to each other.

- `--space-line`: the lines of one label, such as a title over its meta line.
- `--space-pair`: an icon and its own word.
- `--space-inline`: things in a line.
- `--space-parts`: the parts of one thing, such as a row's lead, words and side, or a form's fields.
- `--gap-rows`: items in a stack, and a page's head or row of tabs over its content. A head over a section's heading
  takes `--gap-section`, as the sections after it do.
- `--gap-columns`: columns, a page's or a row's.
- `--gap-section`: sections, and the blocks of a page.
- `--pad-row` and `--pad-sheet`: inside a row, and inside a sheet's head, body and foot. They share one inset,
  `--pad-inline`.
- `--tap`: a link on its own in a row, padded to its 24px target and given the room back by a negative margin
  (`components/target.css`).

Components have no outer margin: the stack around them spaces them. A control's own padding keeps its value with its reason
beside it, in a `/* spacing: … */` comment, as do a nudge that sets an icon on its line and the marks of a drawing.
`apps/web/test/spacing.test.ts` fails on anything that's neither, and `node tests/ui/spacing.ts` lists it.

### Sheet

What you read and act on sits on sheets (`.sheet`, `Box`), and the page is the ground they lie on. A sheet's words start at
`--sheet-inset`, whatever leads the row: a mark or an icon starts there too, and none hangs in a gutter.

### Heads over sheets

A page's title starts at the page's edge, and speaks for everything under it. A sheet's title stands above it, inset so that
its words line up with the sheet's (`styles/components/section-head.css`). A band inside a sheet's top holds tabs, filters or a
file's name, never a bare title.

### Curvature

A radius marks an object. What you touch takes `--radius-control`, and what holds things takes `--radius-container`. The ground
and the parts of a whole stay square: bars, rules, tab underlines, rows inside a box. Pills are for labels, states and counts. A
nested corner is its container's less the inset.

Don't emphasize one side of a box. It pinches at the corners and is a mark the reader has to decode. Say why in words, or put
color in its head.

### Baselines

A line of text reads as one line when everything in it sits on the text's baseline. So anything with text of its own aligns
by that text: a label, a ref, a count, the letter in a mark. Use `align-items: baseline`, never `middle` or `center`. An icon
has no text, so it centers on the capitals' height.

In Safari, an inline box whose overflow is hidden puts its baseline at its bottom edge and lifts off the line. So a box that
carries a baseline never clips: the ellipsis goes on an item inside it. `tests/ui/inline-baseline.ts` finds the pattern.

### Table rows

A table cell stays a table cell. Put a flex row inside it: a `th` made `display: flex` leaves the table, and the row's height and
background stop at it.

## Tokens

Every color, size and depth comes from `styles/tokens.css`, whose comments say what each is for. Colors are `light-dark()`
pairs, so dark is never a second stylesheet that drifts. Stylesheets load in the order `global.css` imports them, and a new
component's styles go in a file of their own in `styles/components/`.

### Status

A color means one thing everywhere, and the less color there is, the more it says. `components/states.ts` gives every state its
color, icon and word, and `StateLabel` draws them.

| Role          | Means                                                                         |
| ------------- | ----------------------------------------------------------------------------- |
| accent        | a link in what someone wrote, the current tab, focus                          |
| primary       | the one action a view is for                                                  |
| open, success | open; approved, passing                                                       |
| danger        | failing, rejected, destructive                                                |
| done          | merged, completed                                                             |
| attention     | pending, unknown. It's waiting, not broken, so it must never look like danger |
| neutral       | draft, skipped, canceled, dismissed                                           |

- **A link in prose** is in the accent color and underlined. A title or a name in a list is in ink and takes the accent on
  hover.
- **Nothing is only on hover.** A finger can't hover, so a control a hover reveals keeps the reveal inside
  `@media (hover: hover)` and is shown without one under `(hover: none)`. The UI gate's `touchRule` checks it at 390.
- **A field's letters are 16px on a touch screen.** An iPhone zooms the page into a smaller one when it's pressed, and leaves it
  zoomed. `styles/components.css` sets them all, over a component's own size, and the gate's `zoomRule` checks it.
- **What's selected is quiet:** a neutral fill with ink text.
- **Roles, kinds and provenance aren't states.** They're neutral `Label`s.
- **Who someone is isn't a status either.** People's marks are round, agents' square and organizations' a softer square. A
  mark's ground is a wash of ink over whatever is behind it, so it never reads as a state.

### Type

Weight by role matters more than size: 600 for page and section heads, 500 for names, row titles, the current tab and
controls, 400 for everything read. Bold everywhere is what makes a page heavy. Only the weights in `Layout.astro` ship, and
`font-synthesis: none` keeps the browser from faking others.

## Rendered Markdown

[The engine renders and cleans Markdown](markdown.md), and `.markdown` in `styles/content.css` styles what it emits. Code and tables scroll in
their own frame. A frame that scrolls fades on the side where more is hidden. On a phone, a docs table with prose in it is a
card a row, each cell after the first under its column's heading, or under none in a name-and-description pair (`docs.css`). A `mermaid` block arrives as code, and `Mermaid.astro` loads the library only on a page that has one. With no
JavaScript, or a diagram that doesn't parse, the code stays.

## Accessibility

[The checks](checking-pages.md#accessibility) catch most of WCAG 2.2 AA. These are the rules behind them, and what they can't
see:

- **Contrast:** 4.5:1 for text, 3:1 for controls, focus and the current tab, in both themes. The tokens hold it, so use them.
- **Nothing rests on color alone.** A state is a word and an icon, and a link in running text is underlined. What
  changed within an edited line of a diff has a stronger shade and an edge around it (`Hl.astro`), never a line under it, which
  hides an underscore and reads as a link.
- **Code shows what's in it.** A character that doesn't show is drawn as its code wherever code is (`lib/unseen-in-code.ts`,
  which says what ordinary writing keeps): through `Hl.astro` for a plain line, and `markedHtml` for one already in HTML. The
  character stays in the text and its code is CSS, so a copied line is the line as it is. The mark is an `<i>`, because
  `lib/late-colors.ts` takes a line with a `<span>` for one already colored.
- **Forms work without JavaScript.** Every act is a `<form method="post">`. Scripts only add to it.
- **Never remove the focus outline.**
- **Every control is at least 24 by 24,** or has room around it. A link that stands alone in a row (a title, a name in
  a line of facts, a link in a table) gets its height from `components/target.css`: give one the class `tap` where the
  file doesn't already reach it. The padding widens where it can be clicked, not how the row looks. Links inside a
  sentence are left as they are.
- **A link and the control that folds it stay two controls,** side by side, never one inside the other.
- **A long run of like links is one Tab stop,** with the arrow keys moving inside it, as a diff's line numbers do
  (`collab/FileDiff.astro`), and something in view says so while it has the focus. Otherwise what follows it is a hundred
  presses away. They stay links in a table, never a `grid`: a screen reader's own keys still read the lines.
- **After a post, focus lands where the reader is looking:** on the outcome (`Flash` with `focus`), or on what was made
  when the address names it and the outcome is out of view. Layout's script does it.
- **A control's name starts with the words it shows,** so someone speaking it can say what they see.
- **One `<main>`,** and each `<nav>` and search has its own `aria-label`. An icon on its own needs a name, given once: `title` alone names it and shows on hover, while the same words in `aria-label` too are read twice.

## Long lists

A page reads one API page of a list, so a longer one says so and offers the rest. `lib/paging.ts` and `/-/ui` have the pieces.

- **The page's subject** (members, runs, repositories): `Pagination` around it, and a count in its head.
  `Pagination` wraps the list it pages and spaces the pager under it itself, so the room above a pager is the same on
  every page. Where the list is several sections, as in Notifications, it stands alone in the page's stack.
- **A list inside a page** (a timeline, a pull request's commits): the first page and the newest stay, and a `MoreRow` stands
  for the middle. It's a link, so it works without JavaScript. Never keep only the oldest, which hides what just happened.
- **A list whose few rows matter** (checks): the server puts those first.
- **A picker** (people, labels, milestones): one design everywhere. It lists its first hundred; past eight a field narrows
  them as you type, and past a hundred, or while a search is in force, the same field searches the server and says how much
  is shown ("100 of 130 labels. Type to find the rest."). On a page, `MenuFilter` does it with a link-like GET. In a form
  being filled in (New issue), `SideChoice`'s `search` does it with the form's own Find, so the draft is kept, and what's
  ticked stays listed even when the search leaves it out. There's no second way, such as a field to type names into.
  Where the list has agents (assignees, reviewers), each says under its name what it was asked for, once the list is opened,
  and the same field finds one by a word of that (`collab/ChoicesFind`, `lib/people-box/choices.ts`).
- **A count** is the API's total, or a lower bound that says so ("100+"), never the length of one page. Where there's nothing,
  leave the number out.

`scripts/seed-lists.ts` makes lists longer than a page, to look at each.

## Budget

A page makes a small, fixed number of subrequests, however much data there is. Every call through a binding counts, the cache's
included.

- **The shell costs 2:** who's signed in, and the unread dot. It must not add calls. The repository's header takes `detail`
  from the page, so pass it. `repoPage` reads it, and for someone signed in also starts one call beside the page's own:
  whether they ignore the repository, for the header's Watch.
- **No count may grow with data.** Never loop over repositories, items or pages. What each item needs comes in the list's own
  answer, or isn't shown. If a page needs another fact, try to get it from a read it already makes.
- **A read that scans until it finds enough isn't bounded,** even if it usually stops early.

`BUDGET` in `lib/budget.ts` is the most any page may spend, and a page that passes it fails. Each page's own ceiling is in
`tests/web/budget.ts`, which says what it's spent on. `pnpm test:web` fails if a page has no ceiling, passes it, is never asked
for, or costs more once there's more to show. A new page adds its own, measured.
