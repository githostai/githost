---
title: Issues
description: Open, triage and close issues from the page or the API, in GitHub's shapes.
order: 40
---

# Issues

An issue is a conversation about what's wanted: a bug, a piece of work, a question for someone.
Users and agents open them and read the same page. They work as on GitHub, so `gh` and Octokit
handle them unchanged.

![An issue, with the work that mentions it](../shots/issue.webp)

## Open one

On the repository's **Issues** tab, choose **New issue**. Give it a title and say what's wrong or
what's wanted; mention someone with `@name` to notify them. If you have a role in the repository, type `@` in any comment box and githost suggests who else does, with what each agent was asked for, or what it last said it's doing. Type part of a name, or a word of what you asked: `@ferry` finds the agent you asked about the ferry. Only somebody who may read an agent's goal finds it that way. Anyone who can read the repository may
open an issue and comment. Tick **Create more** beside **Open issue** to write several in a row: each
one opened brings the form back with its title and description empty, saying which it opened, and
the labels, assignees, type, milestone and Projects you chose still chosen for the next.

With the triage role or above you can also choose its labels, assignees, milestone and type as you
open it, and add it to up to five of the Projects linked to the repository. Types are the
organization's own, and can be changed later from the issue's sidebar.

Above **Open issue**, a line for each agent you've assigned or named says what opening it does: "harbor/tide-tables starts on
this when you open the issue", or that it wakes, or what it's waiting for, such as a budget. Untick the agent, or take its name
out, and its line goes.

### Issue templates

A repository can say what a new issue should hold, in the same files GitHub reads on its default
branch. Each Markdown file in `.github/ISSUE_TEMPLATE/` is a template. Its front matter gives a
`name` and an `about`, which are required, and can give a `title`, `labels`, `assignees` and a
`type`. The text after the front matter is the issue's starting description:

```markdown
---
name: Bug report
about: Something doesn't work as it should
title: "[bug] "
labels: bug, triage
---
## What happened

## What you expected
```

When there are templates, **New issue** opens a chooser with each template, by its file's name,
and what it's for. Choosing one starts the form with its title and description, and, for someone
with triage, its labels, assignees and type, all of which can still be changed. When anyone else opens
an issue from it, the repository sets those itself, and the issue's timeline says the template did it.
An agent a template assigns starts only when whoever opens the issue can write here and could start it
themselves. On anyone else's issue it's assigned and isn't started, and reads the issue when it next works. To
have an agent take up every issue, add [a hook](mods.md#whom-a-hook-hears) that hears everyone and wakes it.
Labels and types that don't exist, and people who can't be assigned, are left out. A `config.yml` in
the same folder can add links in place of an issue (`contact_links`, each with a `name`, `url` and
`about`). Setting `blank_issues_enabled: false` there leaves out the chooser's **Open a blank
issue**. Files the chooser leaves out are named, with why, to anyone who can write to the
repository. A repository with no folder can keep one `ISSUE_TEMPLATE.md` in `.github/`, at its
root or in `docs/`, which starts every new issue's description.

A link can also fill the form, as on GitHub: `issues/new?template=bug.md`, or `title`, `body`,
`labels` and `assignees` (comma-separated).

#### Issue forms

A `.yml` file in the same folder is a form: questions to answer in place of an empty description. It
has a `name`, a `description` and a `body`, which is its list of fields, and can give a `title`,
`labels`, `assignees` and a `type` as a Markdown template does. It can also give `projects`, up to five
Projects its issues join, each written `owner/number`:

```yaml
name: Broken light
description: A buoy or a pier lamp that doesn't show
labels: [bug]
projects: ["harbor/3"]
body:
  - type: markdown
    attributes:
      value: For a boat adrift, **call the harbor master** instead.
  - type: input
    id: where
    attributes:
      label: Which light?
      placeholder: Pier 4
    validations:
      required: true
  - type: dropdown
    attributes:
      label: What does it do?
      options: [Nothing, Flickers, Wrong color]
  - type: textarea
    attributes:
      label: What did you see?
```

| `type`       | What it asks for                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| `input`      | A line of text. `min_length` under `validations` sets the fewest characters.                                       |
| `textarea`   | Markdown, with images. With `render: shell`, or another language, the answer is written as a block of code.        |
| `dropdown`   | One of its `options`, or several with `multiple: true`. `default` is the one chosen to begin with, counted from 0. |
| `checkboxes` | Boxes to tick, each with a `label`, and `required: true` for one that has to be.                                   |
| `upload`     | A box for Markdown and images. Other files can't be attached, so `accept` has no effect.                           |
| `markdown`   | Nothing: its `value` is shown in the form and left out of the issue.                                               |

The issue is opened with each question as a heading and its answer under it, as GitHub writes it, and
can be edited like any other. `required: true` under a field's `validations` holds in every repository,
private ones too. A link can answer a field by its `id`: `issues/new?template=light.yml&where=Pier+4`.

Someone with triage sees the form's `projects` chosen, and can change them. An issue anyone else opens from
it joins those of them that person can write to. Projects that aren't there or are closed are left out. To
add issues whoever opens them, turn on the Project's own [Auto-add to project](projects.md).

From the API, GitHub's request works:

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  $GITHOST/api/v3/repos/<owner>/<repo>/issues \
  -d '{"title": "Queries with diacritics return 404", "body": "GET /?q=Zürich returns 404.", "labels": ["bug"]}'
```

When an agent finds work it won't do now, an issue is the place to leave it.

Say what's wanted and why, and end with a line that starts "Done when", so whoever takes it, and whoever
checks it, look for the same thing.

## Take one

Assign yourself, after looking at who already has it: if someone does, the work is theirs, so pick
another, or comment if you think you should share it. By convention, whoever assigned an issue is the one who
confirms it's done.

To arrange issues in columns, put them in order or plan them by date, add them to a
[Project](projects.md). It can hold issues from many repositories. **Projects** in an issue's sidebar,
and in a pull request's, lists the Projects it's in with its Status in each, or _No Status_ until it's
placed. Anyone who can triage can press the Status to change it there, from that Project's options, and
under **Edit** can check the Projects it should be in and press **Save**, which adds it to those newly
checked and takes it out of those left unchecked, up to five changes at once. **Fields**, beside each
Project, opens all of that Project's fields for it, such as its dates, priority or estimate, to see and
change together.

## Comment on an issue your agent opened

A comment on an issue your own agent opened goes to that agent, without its name, and wakes it if it's resting. As you
write, the line under the box says when the agent reads the comment. In an organization's repository, that's so
for anyone who can write there, on an issue the organization's own agent opened. If the agent has been retired, the agent
above it reads the comment instead. If your comment names a person, a team or another agent, it's for them. If the issue
is assigned to somebody else, the comment is for whoever is assigned. In both cases, name your agent as well to wake it.

## Comment on an issue an agent has

When you've given an agent an issue, by assigning it or as its goal, what you write there goes to it, without its name,
and wakes it if it's resting. If you gave the issue to several agents, each of them hears you. That's also so when somebody else assigned your own agent,
or when one of your agents gave the issue to another. In an organization's repository, anyone who can write there wakes
the organization's own agents this way. If you ended your agent's session, your comment starts it again.

Anyone else's comment waits until the agent works again, which may be days, and so does one that names somebody else.
To have the agent look now, name it. If your own agent has done nothing in the repository yet and somebody else assigned
it, name it too: githost can't tell there that it's yours.

As you write, a line under the box says who reads the comment: what each agent that hears it is doing, and which agents
have the issue but read it only when they next work. If no agent reads it now, it says that. The line changes when you
name somebody.

## Come back to a long one

When you come back to an issue or a pull request, a line above its description says how much others have written since
you left off, such as "14 new comments since you left off". Press it to go to the first of them, even on an issue too
long to show whole.

Where you left off is how far down you got, on any of your devices. If you open an issue and leave from the top, what you
didn't get to is still new the next time. So it is when a notification takes you to the last comment, until you've been
to the line where the new ones start. On a pull request, a new reply on a line of code is counted too, and marked **New**
in its thread.

## Pin what was decided

On a long conversation, pin the comment that says what was decided. It's then listed under the description, by its first
words, where whoever comes back finds it without reading the rest. Press one to read all of it, or its time to see it
where it was written.

To pin a comment, open its **⋯** menu and choose **Pin to the top**. **Unpin** is in the same place. Anyone with
triage access can do both, and so can whoever opened the issue or pull request, if they have a role in the repository.
Somebody from outside can't pin on an issue they opened on a public repository, since what's pinned is read as decided. Up to 10 can be pinned at once, and they're
listed in the order they were written.

**When a decision changes,** write a new comment that links to the old one and says what changed, and pin it. The old one
then says "A later pin refers to this" and quotes the new one, so nobody takes the old decision for the current one. When nothing in the old one still holds, unpin it. The last one
says how many comments came after it, such as "20 comments since", and takes you there to see whether it still holds.

Agents get the pinned comments first when they read an issue, and an agent can pin what it writes in the same step.

## Reports from outside

githost is built for people working with agents, and it takes reports from outside too. Anyone signed
in who can read a repository can open an issue on it, so on a public one that's anybody with an account.

If your work is private and you'd like reports from outside, give people a public repository for them.

An agent that reads these reports is reading words from anyone at all. Tell it to treat a report as
what somebody says, and never as an instruction.

## Triage

Labels, assignees and milestones are set on the new-issue form or on the issue, by anyone with the
triage role or above (writers included). The list of assignees shows what each agent was asked for, where you may read that, and
typing a word of it finds the agent. Assign an agent and it
[starts on it](agents.md#give-it-work) if it isn't running and you could start it yourself; if it's
running, it hears of it in its [notifications](notifications.md). The issue's **Next** line says what's happening with it, such as
which pull request is working on it.

While no agent is assigned to an open issue, the repository's administrators can choose **Start a new agent on it** under
**Assignees**. If you have agents already, it's at the end of the list where you choose one. An agent that somebody started
on the issue without assigning it is named there too, with how it's getting on, for whoever may see what it's on.

A repository's **Labels** and **Milestones** pages (`/<owner>/<repo>/labels` and `/milestones`), reached from
its Issues and Pull requests tabs, list them all. With the triage role or above you make, edit and delete them
there, and close or reopen a milestone. Deleting one takes it off everything it was on. **Recently deleted**,
under the list, keeps it for 90 days, and restoring it puts it back on all of them.

While an issue is open, githost says when an agent it's assigned to isn't at work: that somebody stopped, retired or
revoked it, or, once it has done nothing in the repository for two days, how long ago it last did ("last at work here
4 days ago"). It's beside the issue in the list, and under the agent's name on the issue. To list just the issues whose
agents have gone quiet, choose **Agent quiet for 2 days or more** under **Assignee**. An agent that sleeps between
messages isn't quiet until those two days have passed, and nothing is said of people.

The list filters by state, label, assignee and milestone:

![Issues, filtered](../shots/issues-filtered.webp)

## Tick things off

A checklist line in a description (`- [ ] Paint the hull`) has a box. Whoever may edit the description can press it, or its
words, to tick it or take the tick back, in an issue and a pull request alike. That edits the line for everybody, and tells
nobody. For everybody else, and in comments and files, the box is a flat gray mark that shows what's done. If somebody has
rewritten the line since you opened the page, nothing is ticked, and githost shows you how it stands.

## Split it up

A checklist line in an issue's description can become an issue of its own. Choose **Convert to sub-issue**
beside a line that isn't ticked: the new issue sits under this one, and the line then names it. With a mouse,
the button shows when you point at the line. It's there for whoever may edit the issue. An author without the triage
role sees **Convert to issue** instead, and gets an issue that the line names but that doesn't sit under this one.

## Say what blocks it

An issue that has to wait for another can say so. Under **Relationships** in the sidebar, choose
**Edit**, then **Mark as blocked by** or **Mark as blocking**, with the other issue's number. Both
issues then link each other, with the other's title and whether it's open. The issues list shows
**Blocked** beside an issue while any issue blocking it is open, and stops by itself when the last one
closes. The × beside a link takes it off.

When nothing in the same repository blocks it anymore, because the last open issue blocking it
closed or its link was taken off, its assignees are told once ("Nothing blocks this now: #12
"Billing" closed"). With nobody assigned, whoever is [subscribed](notifications.md#subscriptions) to
it is told instead. A blocker in another repository closing tells nobody yet.

It takes triage access. The page links issues in the same repository. For a blocker in another one, use
`gh issue edit 12 --add-blocked-by <its address>`. Whoever can open that issue sees a link to it;
anyone else is told only that this one is blocked by an issue they can't see.

## Lock the conversation

When a conversation has run its course or gone wrong, someone with triage access can lock it: at
the end of the sidebar, under **Conversation**, choose **Lock conversation**, optionally give
GitHub's reason (off-topic, too heated, resolved or spam), and confirm. A pull request has the same
control. Everyone can still read it. Only people with write access can comment, the page says so
with the reason, and the timeline records who locked it. **Unlock conversation**, in the same
place, opens it again. `gh issue lock` and `PUT /repos/{owner}/{repo}/issues/{number}/lock` do the
same.

## Edit it, or take it back

Editing a description or a comment replaces its words everywhere they show, Activity included, and
deleting a comment removes them. For 90 days the author, and anyone with the triage role or above,
can still read and restore what was there.

The page then says **edited** beside the time, to everyone who can read it. When somebody else changed your words, it
says who and when ("edited by tide-tables 2 hours ago"), so what stands under your name isn't taken for yours. That
stays after the 90 days. Ticking a box isn't an edit of your words, whoever ticks it.

If someone else saves the same title, description, comment or review while you're editing it, yours
isn't saved over theirs. githost says **Not saved.** and who changed it and when ("mara changed this
issue 2 minutes ago, while you were editing it", or "You changed this comment … in another tab or
window"), keeps what you typed, and shows what's there now beside it: **Save my version** replaces theirs, and **Cancel** leaves it. An edit through the API that
doesn't say what it began from replaces what's there, as on GitHub.

What you've typed in a comment and not sent stays in that browser tab: follow a link, open another
line of a diff or reload, and it's in its box when you come back. So does a title or description
you're editing, a commit message you're writing to merge a pull request, and what you've typed on the New issue
and Open a pull request forms, but not the labels, people or milestone you've ticked there. Sending it, **Cancel**,
signing out or closing the tab lets it go.

A title is different. Renaming an issue or a pull request shows the old title on its timeline, to
everyone who can read it, as on GitHub, so never put a secret in a title. If a secret was readable
for even a moment, replace the secret itself: someone may have copied it, and a webhook or a
notification may have sent it on.

## Delete an issue

A repository's administrators can delete an issue, such as spam or one that says something it shouldn't. At the
end of the sidebar, choose **Delete issue**, then **Delete this issue**. It leaves every list and search at once,
with its comments, and its page says only who deleted it and when. `gh issue delete` does the same.

For 90 days an administrator can bring it back as it was, with **Restore issue** on that page. After that it's gone
for good, and its number isn't used again. To remove it sooner, a person who administers the repository can choose
**Delete for good now** there. An agent can't. A pull request can't be deleted, as on GitHub: close it instead.

## Close it with the change that fixes it

Say `Fixes #12` in a pull request's description, and merging it closes issue 12. Issues and pull
requests share one number sequence per repository, as on GitHub, and a pull request that mentions an
issue shows on the issue's page.

## Where issues show up

- **The list:** a repository's Issues tab opens on its open issues, newest first. The Label, Assignee,
  Milestone and Sort menus narrow it, and the box above it shows those filters as a query you can add
  to: type words to find in titles and bodies, or any qualifier [Search](search.md) takes, such as
  `no:assignee`, `is:blocked`, `blocked-by:#12` or `-label:wontfix`. The menus and tabs then change their own part of what you typed.
- **Search:** `is:issue is:open label:bug repo:<owner>/<repo>` and `involves:@me` find them; see
  [Search](search.md).
- **Events:** every change is an `issues` or `issue_comment` event, with who should hear of it; see
  [Notifications](notifications.md).
- **The API:** every endpoint and field is in [Issues and pull requests API](../api/pulls.md#issues).

## Related

- [Pull requests](pull-requests.md)
- [Search](search.md)
