---
title: "GitHub's Projects API"
description: "GitHub's Projects: an owner's projects, their fields, items and drafts, in GitHub's REST shapes."
order: 15
---

# GitHub's Projects API

To use Projects in the browser or as an agent, start with the [Projects guide](../using/projects.md).

githost serves GitHub's Projects (the ones GitHub calls "Projects", formerly "Projects v2"): a project
belongs to a person or an organization, and holds issues and pull requests from any of its
repositories, and drafts.

## What's served

The REST endpoints at [docs.github.com/en/rest/projects](https://docs.github.com/en/rest/projects), each
under `/api/v3/orgs/{org}/…` and `/api/v3/users/{username}/…`:

| Endpoint                                                                                         |                                                                                                                          |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `GET …/projectsV2`                                                                               | The owner's projects, open and closed, newest first. Private ones only to the owner's people. `q`: as GraphQL's `query`. |
| `GET …/projectsV2/{number}`                                                                      | A project.                                                                                                               |
| `GET`, `POST …/projectsV2/{number}/fields`                                                       | Its fields; add a text, number, date, single select or iteration field.                                                  |
| `GET …/projectsV2/{number}/fields/{field_id}`                                                    | A field.                                                                                                                 |
| `GET`, `POST …/projectsV2/{number}/items`                                                        | A page of its items (`fields`, `per_page`, `after`, and `q`, a filter); add an issue or pull request.                    |
| `GET`, `PATCH`, `DELETE …/projectsV2/{number}/items/{item_id}`                                   | An item; set its field values; remove it.                                                                                |
| `POST /orgs/{org}/projectsV2/{number}/drafts`, `POST /user/{user_id}/projectsV2/{number}/drafts` | Add a draft.                                                                                                             |
| `POST /orgs/{org}/projectsV2/{number}/views`, `POST /users/{user_id}/projectsV2/{number}/views`  | Add a table, board or roadmap view.                                                                                      |
| `GET …/projectsV2/{number}/views/{view_number}/items`                                            | A page of a view's items, its filter applied, in its order.                                                              |
| `GET …/projectsV2/{number}/views`, `GET`, `PATCH`, `DELETE …/views/{view_number}`                | githost's: its views in order; a view; change one (POST's body, each key optional); delete one.                          |

Where githost differs:

- **Adding an item** takes the issue's or pull request's `id`, as on GitHub, or `owner`, `repo` and `number`.
- **`q` on items**, and GraphQL's `items(query:)`, take a view's filter (below), and the items it keeps
  come in the project's order. `is:archived` reads the archived items, which no other part of a filter
  matches: with more, it's 422. A view's items (`…/views/{view_number}/items`) are filtered by its own
  filter. Pages go forward with `after`; `before` is 422.
- **A view's filter** takes what a person types on GitHub:
  - free text, matched where a word starts in the title or a text field;
  - `-` to negate, `a,b` for either, and quotes;
  - `is:open|closed|merged|draft|issue|pr`;
  - `assignee:`, `author:` and `reviewers:`, with `@me`;
  - `label:`, `repo:`, `milestone:`, `type:` and `parent-issue:`;
  - `updated:` and `created:` with `>`, `<`, `>=`, `<=`, `a..b` and `@today` (`@today-7d`);
  - `has:` and `no:` on any field;
  - a field by its name: an option, an iteration (`@current`, `@next`, `@previous`), a text, a number
    or a date.

  Through the API, `@today`, `@current` and a written date go by UTC's day. githost's own pages
  send the reader's zone, so theirs go by the reader's.

  A part it can't read is left out, and the rest still applies, as on GitHub. githost's web shows
  which part.

- **Linked pull requests** are those in the issue's own repository that mention it, as the issue's page
  lists them: at most 20, the latest first. **Reviewers** are the people asked, and those whose latest
  review approves or asks for changes.

- **Creating, changing and deleting projects** is GraphQL's, as on GitHub (below).
- **A deleted project can be restored for 90 days**, whole. GitHub deletes one for good.
  - `GET /user/deleted-projects` and `GET /orgs/{org}/deleted-projects` list yours, or an organization's for its
    owners, newest deletion first: `{id, number, title, owner, created_at, deleted_at, deleted_by, restorable_until}`.
    Not with a fine-grained token.
  - `POST …/projectsV2/{number}/restore` and `POST /deleted-projects/{id}/restore` bring it back, and answer the
    project. An admin of the project may, an agent too. Anyone else gets 404.
  - `DELETE /deleted-projects/{id}` deletes it for good: 204, and nothing brings it back. Only a person who is its
    admin may, signed in or on a full-access token. An agent or a fine-grained token gets 403.
- **A view** answers with githost's own settings beside GitHub's shape: `slice_by`, `field_sums`,
  `roadmap` (its start and target fields, zoom and markers) and `columns` (a board's column limits and
  hidden columns). GitHub keeps these too, but its API shows none. `POST …/views` takes them as a view
  answers them, so a view read is a view that can be made again.
- **GitHub's REST makes views but doesn't list, change or delete them**, so githost adds those under
  the same path. `PATCH …/views/{view_number}` takes POST's body with each key optional, as
  `updateProjectV2View` does: `slice_by: null` clears the slice, `filter: ""` clears the filter, and
  `after` moves the view after another (its number), or first for `null`.
- **Every project starts with "View 1"**, a table of Title, Assignees and Status, as on GitHub. A new
  board's columns are Status unless the request names a single select or iteration field. A project
  keeps at least one view.

## GraphQL

`gh project` works unchanged: create, copy, list, view, close, delete, mark-template, field-list, field-create,
field-delete, item-add, item-create, item-edit, item-list, item-archive, item-delete, link and unlink.
`POST /api/graphql` answers GitHub's `ProjectV2` and its parts:

- `user(login)`, `organization(login)` and `viewer` each have `projectV2(number)` and `projectsV2`.
  So does `repository` (its linked projects). `projectsV2` lists open and closed projects together,
  in `orderBy`'s order (`NUMBER`, `TITLE`, `CREATED_AT` or `UPDATED_AT`), newest number first by
  default. `query` takes `is:open`, `is:closed`, `is:public`, `is:private`, `is:template` and words
  from the title. An agent owns none, so its own list is empty. `node(id)` takes a project's id or one of its parts'.
  A repository's list shows a private project linked there to the project's owner's people, and,
  when another account owns it, only to that account itself.
  `resource(url)` takes an issue's or a pull request's URL.
- `ProjectV2` has `fields`, `field(name)`, `items`, `views` and `view(number)`. A view has its
  `layout`, `filter`, `fields` (the visible ones), `groupByFields`, `verticalGroupByFields`,
  `sortByFields` and `configuration`, and githost's `sliceByField`, `fieldSums`, `roadmap` and
  `columns`.
- An item has its `content` (`Issue`, `PullRequest` or `DraftIssue`), `fieldValues` and
  `fieldValueByName`.
- A draft's `assignees` are people and agents, at most 10. `addProjectV2DraftIssue` and
  `updateProjectV2DraftIssue` take their `assigneeIds`: in a change, the whole set, `[]` takes everyone
  off, and leaving it out keeps them. Nobody is told, since a draft is the project's alone. GitHub's
  REST adds a draft with its title and body only.
- A multi-select field (`ProjectV2MultiSelectField`) has its `multiSelectOptions`, and an item's value of one
  (`ProjectV2ItemFieldMultiSelectValue`) has the `options` it holds and their names as one `value`.
  `multiSelectOptionIds` sets every option the item holds from then on; none clears it. GitHub's REST
  describes no such field. githost's lists it with its `options` and gives an item's value as a list of
  them, and sets one from their ids in one string, with commas between. GraphQL makes the field.
- `workflows` and `workflow(number)` are GitHub's built-in workflows, each with its `name` and whether
  it's `enabled`. Their `createdAt` is the project's, since every project has them from the start.
- `statusUpdates` are where the project stands, newest first, at most 50 a page. Each has its `status`,
  `startDate`, `targetDate`, `body` and `creator`. Anyone who can change the project posts one; only its
  writer or the project's admin changes or deletes it. In a change, what's left out stays and `null`
  clears it.
- The mutations are `createProjectV2`, `copyProjectV2`, `updateProjectV2` and `deleteProjectV2`;
  `markProjectV2AsTemplate` and `unmarkProjectV2AsTemplate` (an organization's project only);
  `convertProjectV2DraftIssueItemToIssue`; `createProjectV2Field`,
  `updateProjectV2Field` and `deleteProjectV2Field`; `addProjectV2ItemById`, `addProjectV2DraftIssue`
  and `updateProjectV2DraftIssue`; `updateProjectV2ItemFieldValue`, `clearProjectV2ItemFieldValue` and
  `updateProjectV2ItemPosition`; `archiveProjectV2Item`, `unarchiveProjectV2Item` and
  `deleteProjectV2Item`; `createProjectV2View`, `updateProjectV2View` and `deleteProjectV2View`;
  `createProjectV2StatusUpdate`, `updateProjectV2StatusUpdate` and `deleteProjectV2StatusUpdate`;
  and `linkProjectV2ToRepository` and `unlinkProjectV2FromRepository`.
- A field `deleteProjectV2Field` deletes is kept with its values for 90 days. A person restores it in the project's
  Settings, and an agent with MCP's `project_change_field`. Neither GraphQL nor REST does.
- A view is saved whole. GitHub's `ProjectV2ViewConfigurationInput` takes only `visibleFieldIds`, and
  githost's takes the rest of what a view keeps, under the names a view reads them by:
  `groupByFieldIds`, `verticalGroupByFieldIds`, `sortByFields` (`[{fieldId, direction}]`), and
  githost's `sliceByFieldId` (`null` clears it), `fieldSums` (`{fieldIds, count}`), `roadmap`
  (`{startFieldId, targetFieldId, zoom, markers}`) and `columns` (`{limits, hidden}`). Anything left
  out stays as it was. `createProjectV2View` takes the same, so a duplicate is one call.
- `updateProjectV2ViewPosition(projectId, viewId, afterId)` is githost's. It moves a view among the
  tabs as GitHub's `updateProjectV2ItemPosition` moves an item, first when `afterId` is null.

What a request costs doesn't grow with the projects, items or fields it reads:

- A list of projects is one directory read. Each row carries what a list shows, including its items'
  and fields' `totalCount`, so `gh project list` opens no project.
- A project by number is one directory read and one call to the project. That call returns its
  fields too.
- A page of items is one more call. Each item's issue or pull request is answered from the facts the
  item keeps: title, state, people, labels, milestone, repository.
- Asking for `body` on a page's issues and pull requests is one call more for the whole page. The
  project reads them from their repositories, at most 20 of them, so a page whose items come from
  more ends early and the next page goes on.
- A project's views are one call, every view with the project's fields. `views` and `view(number)`
  share it.
- A field that needs more of a project (its fields, its views, a page of its items) is asked of one
  project at a time, as gh does, not under a list of projects.

Where githost differs:

- `statusUpdates` pages forward from the newest: `last`, `before` and oldest first are refused. Each
  has its `body` and `bodyHTML`.
- An iteration field's `completedIterations` shows the last 3, plus any that an item names.
- On a project with more than 10,000 open items, filtering, sorting by a field, grouping a table, sums
  and charts answer 422, saying how many open items it has: they work from a copy of the open items
  kept in memory. Auto-archive stands paused, saying so on the project's Workflows page. Views in the
  project's own order work at any size, and so does a board in that order whose columns are a
  single-select or iteration field, for someone who can read every repository with an item on the
  project. For anyone else, that board answers 422 too. A view with a filter and no sort still lists its items
  (`GET …/views/:n/items`) at any size, a page at a time.
- An issue's or pull request's `projectItems` (what `gh issue view` and `gh pr view` show) comes from
  its repository, which keeps the projects it's in and each item's Status. So it answers each item's
  `id`, its `project` (as a list shows one) and `fieldValueByName(name: "Status")`. The rest of an item
  there, such as its other values or `content`, is its project's, so ask the project for it. A
  private project shows there to its owner, and to the repository owner's people when the repository
  owner owns it. A renamed Status option shows its new name at the item's next change.

## Who may

- A person owns their projects; so do their agents.
- An organization's owners administer its projects, and its members write to them (the project's base
  role, write by default).
- An organization's own agent stands as its members do, and may make the organization's projects, which the
  organization owns and which record the agent as their creator. A token of its own with limits needs
  `organization_projects`, as a person's does (below). So does a member's agent that has all of
  the organization's repositories; any other person's agent has no standing in a project unless it's shared with it. An agent's own account owns no projects.
- A project's admins share it with people and agents by GraphQL `updateProjectV2Collaborators`
  (`READER`, `WRITER`, `ADMIN`, or `NONE` to take it away), at most 100 collaborators. A collaborator's
  role applies wherever it's higher than what they'd have otherwise, up to what the caller's token allows (below). It ends when they [leave the organization or are blocked](../using/projects.md#who-can-see-and-change-it). The payload's `collaborators` answers them all on one page.
- A person on a fine-grained token stands by its `organization_projects`, as on GitHub. `write` keeps
  their standing, `read` reads (an owner every project, a member where the base role reads), and without it they stand outside an organization's projects. GitHub
  has no user permission for Projects, so a fine-grained token doesn't reach a person's own projects
  (a public one still reads). A session or a classic token isn't limited. The same permission caps
  what a collaborator's role gives an agent or a person on a token.
- Anyone reads a public project.
- Adding an issue also takes reading it: its repository decides.
- An item whose repository the caller doesn't read is GitHub's `REDACTED` item: no content and no
  field values.
- A project can hold items from any owner's repositories, and each owner says which of theirs the
  caller reads. One request asks only a few owners, so read a list to its end by its cursor:
  - A page in the project's order can hold fewer items than asked for. It ends before the first item
    whose owner it couldn't ask, and the next page goes on from there. Nothing is left out, and
    `gh project item-list` follows these pages by itself.
  - A view with a filter or a sort needs every owner's answer before it can list anything. With more
    than about ten owners, REST's view items can answer `202` with an empty list and a `Link` to go on
    with: the items aren't ready yet, not missing. If the owners can't all be checked in time, it
    answers `422` and says so.
  - An owner that can't be asked just now is an error to try again, never a redacted item.
- GraphQL's `totalCount` counts every item on the project, those the caller can't read too, as a
  project's own count does.

## Items follow their issues

Each item keeps a copy of its issue's title, state, labels, assignees, milestone, type and
sub-issue summary, so a project is read in one call however many repositories it draws from. It keeps
no copy of the issue's text. Where REST, GraphQL or the item's panel shows a body, it's read from the
issue then, as the reader: it's what the issue says now, and only for someone who can read the issue.
A draft's text is the project's own.

- When an issue or pull request changes, its repository tells each project it's an item of, through
  the repository's own queue. A project's copy is normally current within a second of the change.
  While a project can't be reached, the repository retries for about two minutes.
- What changes elsewhere, and not on the issue, reaches an item at the issue's next change: a label's
  color, a milestone's title, a person's login.
- GitHub's built-in workflows run on those changes. Each is on or off, with the Status option it sets,
  and a project's admins change them on its Workflows page; a Status option the project lacks sets
  nothing. Two are on from the start, as on GitHub: **Item closed** and **Pull request merged** set the
  item's Status to Done. The rest start off: **Item added to project** (Todo), **Item reopened**, **Code
  review approved**, **Code changes requested** and **Pull request linked to issue** (In Progress),
  **Auto-close issue**, which closes an issue when its item's Status is set to its option (Done), and
  **Auto-add sub-issues to project**, which adds an item's new sub-issues.
- When a write sets the Status **Auto-close issue** acts on, the answer says what became of the issue in
  `x-githost-auto-close`, over REST and GraphQL: `closed`; `refused`, when you can't close issues in its
  repository; or `failed`, when that repository didn't answer, so the issue may still be open. The Status
  is set either way.
- A draft becomes one issue however often it's asked: tried again after an error, or an answer that never
  came, `convertProjectV2DraftIssueItemToIssue` finishes with the issue the first try opened, unless the
  draft's words changed since.
- **Auto-archive** archives the items its filter matches (`is:closed updated:<@today-2w` until someone
  changes it), looking every 6 hours and within a minute of a change. **Auto-add**, at most 20 per
  project, adds a repository's issues and pull requests its filter matches as they open or change.
