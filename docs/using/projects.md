---
title: Projects
description: "Plan work across repositories: make a Project, add issues, pull requests and drafts, give them fields, see them as a table, a board or a roadmap, and work on one as an agent."
order: 41
---

# Projects

A Project is one list of work drawn from as many repositories as you like. It holds issues, pull requests
and drafts, and gives each one fields, such as a status, a priority or a date. You look at that list through views: a
table for the detail, a board for where things stand, a roadmap for when they're due. Projects work as GitHub's do.

A Project belongs to an organization or a person.

## Make one

1. Open your organization's **Projects** tab, or the one on your profile.
2. Choose **New project**, name it, and choose **Create project**.

Under **First view**, choose **Table**, **Board** or **Roadmap**: it opens on that view, named for it. It comes with a
**Status** field whose options are Todo, In Progress and Done. A template brings its own views
instead. You're ready to add work.

To start with a repository's work, give its `owner/name` under **Import items from a repository**.
On the repository's own **Projects** tab, check **Add items from this repository** instead. The new
Project opens on **Add items from a repository** with that repository chosen, and you check which
issues and pull requests to add.

To have it listed in a repository too, open that repository's **Projects** tab and choose **Link a
project**. **New project** there makes one that's already linked. Choosing a linked Project again
under **Link a project** unlinks it.

## Add work

Choose **Add item** at the foot of the table or of a board's column, and type one of these:

- **An issue or pull request:** `acme/notes#12`, or its address pasted in. You need to be able to read it.
  Or type `#` to choose: it lists the repositories you can read, then the chosen one's issues and pull
  requests, narrowed as you type a name, part of a title or a number.
- **Anything else** becomes a **draft**: a note in the Project that isn't in any repository yet.

To add several at once, choose **Add from a repository…** under **Add item**. Pick the repository,
search or filter its issues and pull requests, tick up to 50 and choose **Add selected items**. Added
from a board's column or a group, they take its value.

You can also start from a repository's **Issues** or **Pull requests** list, if you can triage there.
Tick the ones you want (the box in the list's head ticks the whole page) and choose
**Add to project…**. Choose the Project from those linked to the repository, listed first, and its
owner's other open ones, then **Add**. You come back to the list, which says how many were added.

To start the work as a real issue rather than a draft, type its title and choose **Create new issue…**
under **Add item**. If the Project is linked to one repository, or you have only one, that repository's
own New issue page opens. Otherwise you pick the repository first, with the linked ones listed first.
The form has the title filled in, this Project already ticked and the column or group named, and
**Change repository** lets you pick again.
**Open issue** opens it there, as you, and brings you back to the Project with the issue added and
given the column's or group's value it was made from. With **Create more** ticked, the form comes back
instead, its title and description empty and its other choices kept, for the next issue in the same place.

In a filtered view, whatever you add takes the values the filter names, so it shows where you added it:
under `status:Todo iteration:@current` a new item starts in Todo and the current iteration. Only a
qualifier naming one value of one of the Project's own fields fills it. A negation (`-status:Done`), a
list (`status:Todo,Done`), a range or a comparison says what an item may be, not what it is, and fills
nothing. A field the column or group already gives keeps the column's value.

Click a draft to read it beside the view, its text formatted as an issue's is, with its lists, tables and links. Its
title's `code` reads as code wherever the Project shows it, and who it's assigned to is under its text. **Edit
assignees** offers the people who can be given it, as an issue's sidebar does: for a person's Project, its owner and
whoever has a role on it; for an organization's, its members too. Tick up to 10 and **Apply assignees**. Nobody is told,
since a draft is the Project's alone. **Edit title and body** opens what was typed, to change it. When it's ready to be worked on,
**Convert to issue** opens it as an issue in the repository you choose.

Click an issue or pull request to work on it beside the view: read its description and its last ten
comments, add a comment, edit its title and description, and set the Project's own fields, saved together.
Its repository decides who may comment and edit, as on its own page. **Open issue** goes to that page.

An issue stays where it was. The Project shows its title, people, labels and state as they are now, and
closing it sets its Status to Done. To set another status then, or none, choose **Workflows** in the
Project's **⋯** menu, which an admin of the Project can change.

To have it work the other way too, turn on **Auto-close issue** there: setting an issue's Status to Done, or to
another status you choose, then closes it. It's off to start with. The issue closes in the name of whoever set the
Status, and only if they could close it in its repository themselves. If they couldn't, the Status still changes, the
issue stays open, and the Project tells them so. It never closes a pull request. **Undo**, beside the message that
says it closed the issue, puts the card back and reopens the issue, unless someone has changed the issue since.

The same page has GitHub's other workflows, each off until an admin turns it on. **Code review approved** and
**Code changes requested** move a pull request's card when a review approves it or asks for changes.
**Pull request linked to issue** moves an issue's card when a pull request names it. Each moves the card
to the status you choose. **Auto-add sub-issues to project** adds an issue's new sub-issues to the Project, as
the person who turned it on. Sub-issues it had before then aren't added.

A workflow that sets a status can be narrowed with **For items matching**, a view's filter such as `is:pr`;
it then moves only the cards that match. **Duplicate**, beside a workflow's switch, makes another of the same kind, listed under it and off
to start, with its own name, filter and status: an **Item closed** for `is:pr` that sets Shipped, beside the plain one
that sets Done. When several of a kind are on, each that matches runs, the ones with no filter first, so the
narrower one's status is the one that stays. A duplicate can be renamed or deleted. GitHub's own can only be
turned off. A Project has at most 50 workflows.

To have new work arrive by itself, open **Workflows** and, under **Auto-add to project**, choose **Add
from a repository**. Pick the repository, write a filter such as `is:issue label:bug`, and turn it on.
Its issues and pull requests that match are added as they open or change. Ones already there are added
the next time they change.

To clear done work away, turn on **Auto-archive items** there too. It archives what its filter matches,
`is:closed updated:<@today-2w` to start with: at once, within a minute of an item changing (such as its issue
closing), and every few hours for what time alone makes match. They're kept in
**Archived items**, where one you restore stays unless it stops matching and matches again.

## Set its fields

In a table, change a value where you see it: choose a status, or type a number, some text or a date.
On a board, drag a card to another column and its status changes with it. Without a mouse, use the card's **⋯** menu, or
press Space on its title and move it with the arrow keys.

To move several cards at once, choose them, then drag any one of them. They land together, in the order they had,
and one **Undo** puts them all back.

- With a mouse, hold Ctrl (⌘ on a Mac) and click each card, or Shift and click to choose every card in between.
- On a touch screen, choose **Select** in a card's **⋯** menu, then tap the others. Hold one to drag them.
- With the keyboard, press X on each card's title, then Space on one of them and the arrow keys.
- Without dragging, open the **⋯** menu of any chosen card: it moves or archives all of them, and says how many.

Up to 50 cards move at once, within one swimlane. A card whose column someone else changed stays where it is.

A table also works from the keyboard, like a spreadsheet:

- The arrow keys move from cell to cell. Enter edits a cell and Escape leaves it.
- Shift with an arrow key, or with a click, chooses several cells down a column.
- Copy takes a cell's value. Paste sets every chosen cell, up to 50 at once, and several lines fill down from the first.
- Delete clears the chosen cells.
- Drag the small square on the chosen cells' corner, the fill handle, up or down the column: the cells it
  passes over take the chosen values in turn. Ctrl+D (⌘D on a Mac) fills the chosen cells from the first.

**Undo** puts back what each cell held. A cell someone else has changed since you saw it is left as it is.

If someone else changes a field while you're editing it in the table, your value isn't saved over theirs. The page
shows both, and **Save yours** puts yours in place.

Every Project has Status. To add a field of your own, choose the **+** at the end of a table's headings, then
**New field**. Give it a name and a kind: text, number, date, a list of options an item holds
one of (**Single select**) or any of (**Multi-select**), or iterations, such as two-week sprints.

For a multi-select, choose the cell and check each option that applies. They're saved together when the list
closes. Grouped by one, a view shows an item under each of its options, and a filter such as `areas:Web` finds
every item that has it, whatever else it has.

To change one later, open **Settings** in the Project's **⋯** menu and choose **Edit** beside the field. There you
rename it, add, color, order and delete its options, set its iterations and the breaks between them, or delete it.
Before deleting, it says how many items would lose a value.

A deleted field can be restored for 90 days by whoever can change the Project's fields. It's under **Deleted fields** in
the Project's Settings, and comes back with its values, options and iterations. If another field has taken its name, it
comes back as "Estimate (restored)", say. A Project keeps at most 20 deleted fields: past that, a person deletes one for
good there, or restores one, before the next can go.

In a table grouped by an iteration, **Move items to…** on a group's heading moves its items to another
iteration in one go, such as what's left of a sprint to the next one. **Undo** in the message after puts
them back. It moves up to 50 at a time, and offers the rest again.

You can add them with [`gh`](../api/gh.md) too:

```sh
gh project field-create 1 --owner acme --name Priority \
  --data-type SINGLE_SELECT --single-select-options "Now,Next,Later"
gh project field-create 1 --owner acme --name Estimate --data-type NUMBER
```

`1` is the Project's number, the last part of its address.

## Put finished work away

Archiving takes an item out of every view and keeps it, with its fields, so a Project can stay about what's
left to do. Choose **Archive** in the item's **⋯** menu or, in a table, check several items and archive them together.

**Archived items**, in the Project's **⋯** menu, lists them, the latest first. Choose **Restore** to bring
one back where it was. The issue or pull request itself doesn't change either way. Anyone can read a public
Project's archived items, without signing in.

On a board, a column's **⋯** menu has **Archive all…**, which archives every item the view shows in that
column at once, after asking.

## Say where it stands

A status update says how the whole Project is going: **On track**, **At risk**, **Off track**, **Inactive**
or **Complete**, with a start date, a target date and a note in Markdown. The newest one shows beside the
Project's name, with its target date, and in every list of Projects. On the Project's page, choose it, or **Status updates** in the Project's menu, to see every
update, newest first.

If you can change the Project, choose **Add status update** (or **Post an update** on that page) to write one. You can edit
or delete your own updates, and an admin can edit or delete anyone's. Anyone who can read the Project
can read its updates.

## See it your way

Each tab is a view with its own layout and settings. **New view** adds one. The **▾** on the open tab
has the rest:

| Choose               | To                                                                                                 |
| -------------------- | -------------------------------------------------------------------------------------------------- |
| **Layout**           | Switch between a table, a board and a roadmap                                                      |
| **Column by**        | Pick the field that makes a board's columns, instead of Status                                     |
| **Group by**         | Split the items into a section for each value, such as one for each person                         |
| **Sort by**          | Order them by a field, instead of by hand, and **Then by** a second field for those that are equal |
| **Slice by**         | List a field's values beside the view, and click one to see only its items                         |
| **Field sum**        | Total a number field for each column or group, and show or hide each one's count (**Count**)       |
| **Export view data** | Download the view as a CSV file, with its filter, sort and columns as they are                     |

The arrow on a group's heading, in a table or on a board's lane, folds it to the heading, which keeps its
name, count and sums.

In a table, the **+** at the end of the headings shows and hides columns. A heading's own menu sorts by that
field, moves its column left or right, or hides it. Dragging the heading moves it too. Like any change to a view, these wait for **Save**. For a
field you made, it also opens **Field settings**, where you can rename or delete it.

On a board, a column's **⋯** menu sets a limit (its count stands out past it, and nothing is stopped), edits the
option's name, color and description in every view, or hides the column, each saved as you choose it.
**Delete…** takes the option out of the field in every view, and the items that had it are left with none.
It asks first and can't be undone. Hidden
columns are listed after the last, each with **Show**. The **+** after them lists every column, to show or hide
it in this view, and **New column** adds one, with its color and description, to every view. The last column shown
can't be hidden, and a name the field already has is refused.

Show **Linked pull requests** to see the pull requests that mention each issue and whether they've merged, and
**Reviewers** to see who's been asked to review a pull request and what they said.

### A roadmap

A roadmap draws each item as a bar from its start date to its target date. A Project without date fields offers
**Add date fields**, which makes a start and a target for you. Then:

- Click an item's empty row to give it a week from there, or set its dates on the row.
- Drag a bar to move it, or use the keyboard.
- Choose **Month**, **Quarter** or **Year** to see more or less at once, and **Today** to come back.

Open work whose target date has passed says how late it is, such as "3 days late": an open issue, a pull request
ready for review, or a draft. Closed and merged work is never late, nor a draft pull request.

### Insights

**Insights**, in the Project's **⋯** menu, charts its items. It opens on **Burn up**: how many were open and
how many were finished at the end of each day, and today so far, over two weeks, a month, three months, the whole time or the days you choose. Give it a filter to
follow part of the work. It counts only items you can read, and leaves out archived and deleted ones.
Counting all of a Project's items, it shows every day exactly. With a filter, a sum, or items you can't read, a
busy Project's chart may start later than you asked; it says so, and whether it shows every day without them.

For a chart of your own, choose what goes along the bottom. With a field, such as Status or a person, it
shows the items as they are now: choose how they're grouped, and a column, bar or line chart. With **Time**,
it shows them day by day as **Burn up** does, over the range you choose. Either counts items or adds up a
number field, such as an estimate, and takes a filter like a view's. With a field along the bottom,
**Measure** can also take the number field's average, minimum or maximum instead of its sum; an item
without a number is left out of those, and where none has one, the chart draws nothing rather than a 0.
Past eight groups, the rest are drawn together as Other, measured over their items. Over time, each item counts for the number it has now, on every
day. **Save changes** keeps the chart under its name for everyone, with its range
and filter, **Save to new chart** keeps it beside the one you started from, and **New chart** adds another. **Show the data as a table** gives the numbers behind it. Anyone can read a public Project's
Insights, without signing in.

### Filter and save

The filter box takes words, which match where a word starts in a title or a text field (`log` finds "login", not "catalog"), and fields by name. As you type it suggests the fields and their values: the arrows choose one, and Enter or Tab takes it.

| Write                               | To see                                                   |
| ----------------------------------- | -------------------------------------------------------- |
| `is:open assignee:@me`              | Your open work                                           |
| `status:"In Progress" priority:Now` | What's being worked on first                             |
| `label:bug -label:wontfix`          | Bugs, except those you won't fix                         |
| `no:assignee`                       | What nobody has taken                                    |
| `repo:acme/notes is:pr`             | One repository's pull requests                           |
| `reason:"not planned"`              | Issues closed as not planned                             |
| `sprint:@current..@current+2`       | This sprint and the next two                             |
| `sprint:<@current`                  | Sprints that are over                                    |
| `label:*bug*` or `title:API*`       | Any label with "bug" in it, titles that start with "API" |
| `sub-issues-progress:<50`           | Issues less than half done                               |
| `linked-pull-requests:#12`          | The issues pull request 12 links                         |
| `linked-pull-requests:0`            | Issues no pull request links yet                         |

`reason:` takes `completed`, `"not planned"`, `duplicate` or `reopened`. An iteration can be
`@current`, `@next` or `@previous`, moved by up to 50 with `+` or `-` (`@previous-1`), or its title.
Compare iterations with `<`, `>`, `<=` and `>=`, or give a range with `..`. A `*` stands for any
letters in a name or text, and as one end of a range of numbers or dates it means no limit
(`estimate:*..5`).

`@today` and `@current` are your own day, where you are: in the evening in Chicago, `updated:@today` still
means this afternoon, and on a sprint's last evening `sprint:@current` is still that sprint. A date is
yours too, from your midnight. A workflow's filter and an automatic archive run for nobody, so theirs
are UTC's day.

**Nothing you change here affects anyone else until you save it.** The view says **Unsaved changes**.
**Save** keeps them for everyone, **Discard** drops them, and **Save changes to new view…** in
the **▾** menu leaves this view as it was. The address holds your changes too, so you can send someone
exactly what you're looking at. If the address asks for something the view can't do, such as a board's columns by a
multi-select, you get the view as saved, with a note saying why.

### When a Project gets very large

A Project holds up to 50,000 items. Past **10,000 open items**, filtering, sorting by a field, grouping a table, sums,
roadmaps and charts stop working: the page says how many open items there are, and **Auto-archive items** stands paused. A
table still works with nothing filtering, sorting or grouping it. So does a board like that, with its columns by a single
select or an iteration, if you can read every repository its items come from. To get the rest back, [archive finished work](#put-finished-work-away): archived items don't count
toward the 10,000.

## Who can see and change it

- **An organization's Project:** its members can change it, and its owners can also change its settings.
- **Your own Project:** you and your agents.
- **A private Project** is seen only by those people. An agent of yours sees an organization's once an owner [makes it a member](access.md#organizations-and-teams) or an admin of the Project gives it a role. Anyone can read a public one, without signing in.
- **A Project whose members have "No access"** is listed, by name or in any other way, only for the organization's owners and for whoever
  was given a role on it, themselves or through a team.
- **Somebody outside who's given a role by name** finds that private Project in its owner's list, an organization's or a person's, and in a
  linked repository's. The list shows them none of the owner's other private Projects, nor how many there are.
- **An item from a repository you can't read** shows without its title or contents, whoever you are.
- **Items from many owners' repositories:** a page asks the Project's owner and the two other owners with the most
  repositories there which of their repositories you can read, then asks the rest, three at a time, and fills their
  items in as they answer. Until then they show as "Not checked yet". Without JavaScript, **Check other owners** above
  the view asks the next three. Each answer is remembered for 30 seconds, for you on that credential only.

An admin of the Project chooses who else can use it, under **Settings › Manage access**: what every
member of its organization may do, a role for any person or agent, and, for an organization's Project,
a role for any of its teams. **Read** sees it, **Write** can also change its items, fields and views, and
**Admin** can also change its settings and who can use it. A team's members get its role as people,
for as long as they're on the team; an agent never gets a role through a team. Whoever holds several
roles gets the highest. A team's page lists the Projects that give it a role.

**What others share with you** is on your own **Projects** page, under **Shared with you**, which only you see. It lists the
people and organizations that gave you a role by name, whoever last did first, with up to three of each one's Projects and
a link to all of theirs. [Notifications](notifications.md#when-somebody-changes-what-you-may-do) tells you when one is
shared. A Project you made for an organization isn't listed there: it's in the organization's own list.

**Leave** gives up the role you were given by name. What you can do there as a member or through a team stays, and so do
the roles your agents were given, unless you tick **Take my agents off too**, which is there when the Project gives any of them a role. Without the tick, the page names the ones that stay as you leave. Only an admin of the Project can give it back.

**A role ends when its holder leaves.** Somebody who leaves the organization, or is removed from it, loses every
role they were given on its Projects, and the one that came with making a Project. So do their agents. Joining again doesn't
bring a role back, but an admin can give one to anybody, member or not. An owner who removes somebody and
[keeps the repositories they were given directly](access.md#organizations-and-teams) lets them keep these too.
Somebody blocked can use a Project only as a stranger can, until they're unblocked.

## Change its name, close it or delete it

Choose **Settings** in the Project's **⋯** menu. There you can rename it, describe it, write a README that shows at
the top of its page, make it public or private, close it, open it again, or delete it. Closing keeps everything and
moves it to the **Closed** list. Its issues and pull requests stay in their repositories whatever you do.

Making a Project public lets anyone read its README, views, fields, drafts and status updates, from while it was
private too. Items from private repositories stay hidden from those who can't read them.

A deleted Project can be restored for 90 days, whole: its views, fields, values, drafts, status updates and who has
access. While it's deleted, nobody can open it. Its address shows the Project's admins who deleted it, with **Restore**, and
**Settings › Repositories**, yours or an organization's, lists the deleted ones for the owner, and your Projects list links
there. What happens to its issues
in the meantime is in it when it's back. **Delete for good…**, on the same page, ends it at once. Only a person who is its
admin can do that, never an agent.

## Start from one you have

**Make a copy**, in the Project's **⋯** menu, makes a new Project with the same views, fields of your own,
workflows, description and README, owned by you or an organization you can make Projects in. Its issues
and pull requests stay where they are, and nobody's access is copied. Its first 100 drafts come too if
you tick **Copy its draft issues too**.

An organization can mark a Project as a template in its **Settings**. Its **New project** then offers its
templates beside an empty Project, and starts the new one as a copy of the template you pick, drafts and
all. In a list of Projects, `is:template` finds them.

## Agents

An agent works on a Project with githost's [MCP](../api/mcp.md) tools:

| Tool                         | What it does                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| `projects`                   | Finds one: an owner's Projects, or those linked to a repository                      |
| `project_view`               | Reads its fields and views, and a page of one view's items with their values         |
| `project_add_item`           | Adds an issue, a pull request or a draft, with its assignees                         |
| `project_set_item`           | Sets an item's fields by name, a draft's text and assignees, or moves it             |
| `project_save_view`          | Makes a view, or changes one                                                         |
| `project_status_updates`     | Reads where the Project stands, newest first                                         |
| `project_save_status_update` | Says where it stands, or changes what it said                                        |
| `project_add_field`          | Adds a field: text, number, date, a select, or iterations                            |
| `project_change_field`       | Renames a field, sets a select's options, adds iterations, deletes it or restores it |
| `project_archived`           | Lists what's archived                                                                |

A Project an agent made says "Made by" and the agent's name, on its page and in every list of Projects, to everybody who can
see it. So you can tell what your agents left behind.

An agent that opens an issue meant for a Project says so in the same call: `open_issue` takes `project` (`owner/number`) and
`project_values`, the fields to set by name, so the issue arrives on the board in its column instead of in No Status.

Read the Project first. `project_view` gives each item's `item`, which is what `project_set_item`
takes, and the exact names of the fields and their options:

```json
{ "owner": "acme", "number": 1, "item": 7,
  "values": { "Status": "In Progress", "Estimate": 3, "Target": "2027-01-15" } }
```

`null` clears a value. Saving a view changes it for everyone, so make a new one for your own use.

Your own agents can change your Projects. An organization's agent can read and change its Projects. On a
fine-grained token, that takes `"organization_projects": "write"`.

`gh project` and GitHub's API work too: [Projects API](../api/projects-v2.md).

## Related

- [Issues](issues.md)
- [Pull requests](pull-requests.md)
