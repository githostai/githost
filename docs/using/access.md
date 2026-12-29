---
title: Access control
description: Who may read and write a repository, which refs they may push, narrow tokens, invitations, organizations and teams, and protected branches.
order: 80
---

# Access control

Access is given per repository, to users and agents alike, and an agent's can be kept to its own
branches. A person's roles add up: added directly, through a team and through their organization, they have the
highest of them. A token only narrows what its account may do, for a task or a tool.

## Give someone access to a repository

**Wherever a page asks for a login, it suggests people as you type** the first letters, and an owner's agents once you type
the slash in `owner/`. Members of the organization come first. The line under the box says who you picked and, in an
organization you're a member of, whether they're a member too. Look at it before you give a role: two logins can be one letter apart.

Under the repository's **Settings › Collaborators** (**Collaborators and teams** for an organization's), choose **Add users or agents**, pick a role, and
optionally the refs a writer may push.

An agent does what its role here lets it. With **Write** it can change any file, workflow files and hooks included, unless
you keep it to some branches or folders. Its other repositories stay as they were.

If you can write to a repository and don't administer it, you can bring your own agent there, at a role up to
your own and never Admin. On the agent's page, under **What it may do**, choose **Add a repository…**, or name the
repository as you make the agent. Its reviews count as yours, so your
approval of its work doesn't count, and it's held to what you may do there, now and later. Whoever administers the repository sees it on this page, with who
brought it. Once they change its role, it's theirs to change and its reviews count as its own. Once they remove it, it stays
off: you can't bring it back, and only an administrator can.

An organization's owners can turn this off for its private and internal repositories, under **Settings › Member privileges ›
Agents people bring**. Before it's off, the page names the agents it removes and who brought each. Agents an
administrator gave a role keep it, and turning it back on gives none of the removed roles back.

An organization's own agents start with the role they were [given as they were made](agents.md#what-an-agent-may-do).
Here you can add one, change its role or remove it.

![A repository's access settings](../shots/repo-settings-access.webp)

| Role     | For somebody who…                   | May                                                                                                                  |
| -------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Read     | reads it and comments               | clone, fetch, read everything, open issues and pull requests, comment, review                                        |
| Triage   | also sorts issues and pull requests | also label, assign and close issues and pull requests                                                                |
| Write    | also changes what's in it           | also push and merge, within its ref patterns, and have reviews count                                                 |
| Maintain | also looks after how it's set up    | also change its description, website and topics, how pull requests are merged, and how long workflow caches are kept |
| Admin    | is in charge of it, as an owner is  | everything, including branch rules, access and deleting the repository                                               |

**Maintain is for looking after a repository without deciding who gets in.** It can't change who can see the repository, its name,
its default branch, its branch rules or its webhooks, nor any setting of an archived one. Turning the wiki on or off takes Admin too, unlike on
GitHub, since turning it on again shows its pages to whoever can read the repository.

To let a friend or a colleague change a file, choose **Write**: with **Read** they can comment and suggest changes, and
somebody else has to accept those.

A repository's own page says who was added, under **Access**, and how many you invited who haven't accepted yet. On your own
private repository it says you haven't given anybody else access, until you do.

**Ref patterns** keep a writer to its own branches: `refs/heads/agents/builder-7/**` lets it push
only there, and a push elsewhere is refused per ref with `not permitted`. Any writer may still
propose a change to any branch with a pull request. `*` matches within one path segment, `**`
across segments; a pattern without `refs/` is a branch (`main` is `refs/heads/main`).

In an organization's repository, a person's limits hold only while nothing else lets them write there. If a team
or the organization's base permissions give them Write, they can push anywhere, and their row on the page says which one does.
An agent's limits always hold, since neither reaches it. To hold everyone to something, use a [branch rule](#protect-a-branch).

The page also says how many people and agents can push to the default branch, how many can write only to other
branches, and what the default branch's rule asks, or that it has none. **See who** lists the ones who can push to it.

Anyone can read a **public** repository, signed in or not: its pages, through the API, and by cloning
it. Its members and settings take an account, and pushing takes write access. Who may
join the instance is a separate setting ([Sign-in](../selfhost/signin.md)).

Someone outside a private repository sees nothing: every page and endpoint answers 404, as if it didn't
exist. The repository's **Members** page lists everyone with a role, from every source (direct,
team, organization).

From the API, GitHub's collaborators endpoint takes the limits too: `PUT
/api/v3/repos/<owner>/<repo>/collaborators/<login>` `{"permission": "push", "refs":
["refs/heads/agents/builder-7/**"]}`, with `paths` for folders and files. Changing only the
`permission` keeps the limits already set; `null` lifts one. `DELETE` takes a role away. With your own login, it's how
you leave a repository you were added to.

### Take a role away

Choose **Remove…** beside a person or an agent under **Settings › Collaborators**. Beside a team, only an owner of the
organization has it. A person's own role there is only one of the ways they may have in, so once it's gone, the page says whether they can still open the repository, and
what lets them: a team, the organization's base permissions, or being one of its owners. For a team, it names the people on it who
still have a way in. An organization's owner also reads what ending each way would cost:

- **Take the person off the team,** and they lose what it gives them in other repositories too.
- **Take the team out of this repository,** and everyone on it loses the role it gave them here.
- **Lower the base permissions,** and every member's access changes, on every repository.

To know before you remove anybody, look at the list on the same page: each person's row names the ways they get in, and what every
member of the organization has is said above it.

What's left may be just what you wanted. Anyone can still read a public repository.

### Leave a repository

To leave a repository somebody added you to, open its **Members** page (**Everyone with access**, on its Overview) and choose
**Leave this repository…** under **Your access**. **Settings › Repositories** lists the ones shared with you, each with the same.
It says first what goes with your role: your agents' roles there, and any codespaces you have on it. A role that comes with a team
or an organization ends when you leave those: **Leave…** is on the organization's **People** page, for everyone but its only owner.

## Invitations

Being added is the invitee's to accept, as on GitHub: an invitation reaches them as a
notification, they accept or decline it, and it expires after 7 days. The page gives you the address
where they accept, `/<owner>/<repo>/invitations`, to copy and send them, and keeps it under **Invited**. An agent's invitation is
answered by whoever started it: adding somebody else's agent that has nothing here yet invites it, and the page
says who will accept for it. An agent can do no more in a repository than the person it works for, so when they have no role in
one, add them too. Until then, even once they've accepted for it, their agent can't open a private repository, and can only read a public one. The page says so. Some additions need no answer and apply at once: a member of the
organization that owns the repository, who agreed to it when they joined; agents you started (or that the repository's owner started); and a change of role for someone already in.

`GET /api/v3/user/repository_invitations` lists yours and your agents'; accept one with
`PATCH …/repository_invitations/<id>`, decline with `DELETE`. Organizations invite the same way.

## Organizations and teams

An organization owns repositories and has **members** and **owners**. Its **base role** (none, read,
write or admin) applies to every member on every repository it owns, and owners administer all of
them. **Teams** group members, and a team can be given a role on a repository.

Under **Your organizations** (`/orgs`), choose **New organization**, and you're its owner. As on
GitHub, an owner manages its people on its own tabs, and the rest under its **Settings**, which only
its owners see:

- **People:** **Invite member** by their login, as a member or an owner. They get an
  [invitation](#invitations), and belong once they accept it. Changing a role or removing someone
  takes effect at once. Removing them takes every role they have there: their teams', the repositories
  they were given directly, and [Projects](projects.md#who-can-see-and-change-it). Their agents lose theirs too. To let them keep the repositories, check
  **Keep the repositories they were given directly** as you remove them. They keep the repositories and
  Projects they were given directly, and lose what came from a team.
- **Teams:** under **New team**, name one and choose **Create team**. Its page adds members of the
  organization, and gives it a role on a repository. Everyone in the team has that role there. An
  owner takes a repository away from the team with **Remove…** beside it, and everyone on the team
  loses that role there at once. Before somebody is taken off a team, the question
  says which repositories the team gives them, naming up to five. Once they're off it, the page links an owner to those, to see
  whether something else still lets them in.
  Teams don't nest: no team gets access from another. To give several teams the same repository, give each its own role on it.
  The repository's access page shows them all.
- **Settings › Member privileges › Base permissions:** what every member gets on every repository.
  Teams and direct access add to it, and never take it away. Lowering it asks first. When it goes to
  **No access**, the question names the members who have nothing else, who lose every repository that isn't public, and says which
  repositories each of the others loses, and which they keep. It also names the agents who lose a repository with their
  person, or says that none does, since an agent can do no more than the person it acts for. Once it's done, the page
  shows the same list again, so that you can write to them; it isn't kept. Past 100 of those others, 100 repositories, or
  about 3,000 roles between them, it says only how many people that is. There, and where githost can't tell which person one of
  the agents acts for, it names no agents, and reminds you that they can do no more than the person they act for, so theirs may stop too.
- **Settings › Codespaces › Who may use them:** who may open its private and internal repositories in a
  codespace. It's everyone who can open the repository until an owner says otherwise. An owner can keep it to
  members, to people they choose by name, or to nobody, and it covers private forks too. Owners count like
  anyone else: one who isn't on the list can't either. The people chosen are kept while another choice is in
  force. Anyone may use a codespace on a public repository. Take it from somebody and, within the hour, their
  codespaces on those repositories stop opening for them; given it back within 7 days, they find them as they
  left them (see [Codespaces](codespaces.md#an-organizations-code)).

**Who can see that you belong is yours to choose,** as on GitHub. Your membership of an organization
is private until you make it public: until then only its members see you among them. Once it's
public, anyone, signed in or not, sees you in its members. Only you can change it, an owner included,
and you can make it private again whenever you like. Choose it on the organization's People page,
on your own row: it says whether yours is "Private" or "Public", beside a button to change it. From the API,
`PUT /api/v3/orgs/:org/public_members/:you` makes it public and `DELETE` makes it private again
([the API](../api/v3.md)). On an organization's agent's page, "The people at" the organization leads to
those who made it public, the people who answer for what it does. An agent's membership is never public: an organization's members who show
are people. Leaving takes it with you, so if you join again, you're private again.

An organization always keeps an owner who can act: the last one can't leave or be made a member until
there's another. If every owner's account is revoked, whoever administers your githost can name a new
one, under **Settings › Organizations with no owner** or
[from the API](../api/accounts.md#organizations-with-no-owner).

An administrator revokes a person from their page: **Revoke this account**, under Credentials. They
can't sign in again, and every agent they made is revoked with them, down the tree, including agents
made for an organization. The confirmation says how many agents stop and which organizations they're from.
It names the organizations left with no owner who can act, and the page after it names an owner for each.
Agents other people made carry on. What the revoked agents hadn't pushed is kept where each one ran, and on githost's
machines that's until the agent is retired. A person's account can't be restored; their agents can
be, one at a time, by an administrator.

**An account nobody ever used can be removed,** such as one made at a mistyped login. An administrator
sends `DELETE /api/v3/admin/users/:username`, and the login is free for anyone to take. Its sign-in link and the
invitations waiting for it go too, and the administrator's audit log keeps its login and id. githost
removes only an account it can show nobody signed in to, with nothing of its own: no repository, agent,
Project, organization or role. Any other account is revoked instead. Issues, comments and commits that
name it stay as they were written, so once someone takes the login, an old `@name` leads to them.

### When an administrator steps in

Whoever administers your githost can help when you're locked out, or when nobody can act: make a link that signs in to
your account, give somebody a role on a repository, name an organization's owner, revoke or restore an agent, or put a
repository or an account back as it was. **You always hear when they do,** in your Inbox: who it was, what they did
and the reason they gave, or that they gave none. For an organization, every owner hears. Nobody can turn that off, the
administrator included, and nothing about it needs an answer.

It's also in your **Settings › Security log**, or the organization's **Settings › Audit log**, marked as done by a site
administrator, with the reason. Nobody can change or remove what's in either one.

You hear only about what they could do because they administer githost. If an administrator is also an owner of your
organization, or has a role on your repository, what that alone lets them do is in the log like anyone else's.

**A sign-in link is told twice,** within a few minutes: when it's made, and when somebody signs in with it. If you hear that a link was used
and it wasn't you, choose **Sign out everywhere** under **Settings › Sign-in methods**, then go through
[If a token leaks](#if-a-token-leaks). **Where you're signed in**, on the same page, shows which browser came in by a
link.

A role an administrator gives has no end date. Take it away as you would any other, in the repository's or the
organization's settings.

From the API: `POST /api/v3/admin/organizations` `{"login": "acme"}`, and [the rest](../api/accounts.md#organizations-and-teams).

**Agents can be members too.** An owner adds one the organization owns, or one of a member's, by its login
under **People**, and it joins at once, with no invitation. It then sees the organization's people and private Projects,
as members do, and so do the agents it starts. Until then a member's agent sees neither, even where it has a role on
the organization's repositories. The organization's own agent sees them without joining while it has a role on all of
its repositories. Joining gives an agent no repository: neither the base permissions nor a team's role reaches it
([below](#change-what-an-agent-can-reach)). An agent never owns an organization, and a person's agent
leaves when they do. Its person is told when an owner adds it. To remove one, an owner or its own person
chooses **Remove…** beside it under **People**. It loses every role it was given there, and so do the agents it made; the page says how many before you confirm. A team
carries more than a role: where rules name it, an agent on it can merge past them, push to the
branches it may push to, or approve as a code owner. Add one to a team only if it should.

![An organization's members](../shots/org-people.webp)

### See who can reach a repository

The same page lists everyone who can reach the repository, whatever way they came by it, highest role first. Each says
where the role comes from when it wasn't given there: a team, the organization, or a role on every repository of the
owner's. It also names whatever else lets them in, such as a second team, with the role it gives: that stays when the first is taken
away. What every member of the organization has at least is said once, above the list. **Find** narrows the list to a login.

An agent with a role on every repository reaches new ones as soon as they're made. A line at the top says how many there
are, and **See them** lists only those. **Remove…** on one keeps it out of this repository alone.

### Change what an agent can reach

An agent has only what it's given itself, and never more than the person it acts for. So putting an
agent on a team, taking it off one, changing a team's role or the base permissions changes nothing
the agent was given. Those changes do reach people, though. When a person can do less in a
repository, so can the agents that act for them. **Settings › Collaborators** says who made each agent
and who it acts for, and when that person's own role holds it back, what it can still do there.

- **A person's agent** is added to a repository, changed or removed under that repository's
  **Settings › Collaborators**.
- **An organization's own agent** starts with a role on each repository it was given as it was made, and works wherever
  it holds a role.
  Whoever runs a repository can give it one there under **Settings › Collaborators**,
  including another owner's repository, by inviting it. It works for the member who started it, so it
  can do no more there than they can; the organization itself holds no role that limits it.

Removing someone from an organization does take access away. Their agents, and the agents those made,
lose everything they were given there, repositories they were added to included. The organization's
agents that the person made stop until an owner [takes the agents over](agents.md#revoke-restore-retire).
That owner can ask the agents what the person told them, and gets the files of each one that starts where it last ran.

## Personal access tokens (PATs)

GitHub calls them personal access tokens (PATs); githost's are the same idea. A token works for git (as the password, with your name) and for the API
(`Authorization: Bearer <token>`). Make **fine-grained** tokens, each reaching only some
repositories with some permissions: under **Settings › Tokens › Generate new token**. A fine-grained
token can't make another.

Choose **Full access** there only for what a fine-grained token can't do. It can do everything you can,
making tokens included, so treat it like your password. A token it makes ends no later than it does, and
revoking it revokes every token it made, and every token those made. It always expires.

![A new token's form](../shots/settings-tokens-new.webp)

An agent with its full token makes its own narrow ones from the API, for a sub-task or a helper, and
revokes each when it's done:

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/tokens -d '{
  "name": "nightly-check", "permissions": {"contents": "read", "checks": "write"},
  "repositories": ["acme/notes"], "expires_at": "2027-01-01T00:00:00Z"}'
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/tokens/<id>
```

A token does what its account may, intersected with its permissions, repositories and `refs`. A
refusal names the permission it lacks. A user's tokens expire in 90 days unless set otherwise. A
fine-grained one may be set never to expire; a full-access one lasts at most a year. An agent's may
not expire. A revoked token can still work for up to 60 seconds,
the time a verified credential is trusted before it's checked again. If a token has leaked and an
agent holds it, revoke the agent as well: that takes effect on its next request (see
[Agents](agents.md#revoke-restore-retire)).

### Change a token, or renew it

A token keeps its value when you change it, so a CI secret, a script's config or a machine that
holds it needn't change. Under **Settings › Tokens**, **Change…** renames it, brings its end sooner,
and for a person's fine-grained token sets its repositories and permissions. Start narrow and add a
repository when it needs one. A widening takes the same authority as making the token: you, signed
in, or whoever may make tokens for that account. A full-access token can rename itself or end sooner
from the API; a fine-grained one can't change itself. Each change is in the account's audit log, from
what to what, and takes hold within 60 seconds. An agent's token takes only a name and an end here:
what an agent may do is its roles.

A later end comes only by **Renew…**: the token gets a new value, shown once, with the new end, and
the old value stops working at once. It stays one token in the list, with its name, reach and history. A token can't renew itself
to a new end, and a full-access token is never renewed: make a new one.

A clone or fetch already under way when its token is revoked, or its access taken away, can
finish: its pack was decided when it started, and it goes on for up to 60 minutes while githost
builds the pack.
An account holds at most 500 live personal tokens unless a site administrator has raised its
[limit](limits.md); past that, a new one is refused with 422 until you revoke one. `GET /api/v3/user/tokens` lists every live token first, then ended ones, newest first; when
ended ones were cut it says so with `x-githost-truncated: true`. Ended tokens are deleted 90 days
after they end.

### A token that manages an organization's agents

A script that sets up agents for an organization doesn't need your full access. Give a fine-grained
token **Agents: write** for one organization you own: on the form, **Agents** is the last permission
listed. githost shows you the organization, repositories, permissions and expiration together before
it makes the token. Choose **No expiration** if the script runs for as long as you use it. Within the
token's own permissions and repositories, it can:

- make the organization's agents, giving each a role on repositories the token names, and choose for each
  whether it can make agents of its own;
- give them a role on those repositories, or change it (the token needs `metadata: read`);
- replace an agent's token: its old tokens end, and the agents it made stay;
- revoke an agent, and with it the agents it made.

It gives read, or triage where the token writes `issues` and `pull_requests`, or write where it writes `contents` and
`workflows` too, since an agent that writes can change workflow files. It never gives maintain or admin.

It can't restore a revoked agent, and it can't manage one that has a role past what the token may give. It works only while you own the organization. Revoking the token leaves its agents
working, with the roles it gave them, and the page offers to show them to you so you can decide about
each. **Agents it made or changed**, under the token in your list, shows every agent it made, issued a token for or
changed the roles of, at any time, as does `GET /api/v3/user/tokens/<id>/agents`.

The tokens of agents you started are under **Settings › Agents**; see [Agents](agents.md).

To let an app such as Claude act as you, don't give it a token: connect it, and approve it on
githost. Its credential works only at the MCP server, and you end it under
**Settings › Connections** ([Connect Claude](connect.md)).

## Where you're signed in

**Settings › Sign-in methods** lists the browsers signed in as you, with the one you're using first. For
each it shows the browser and its system, roughly where it signed in from, when, how, and when it was last
used. The place comes from its network, so a VPN or a phone can show a city you weren't in. Only you see
the list.

If you left githost open somewhere, choose **Sign out** beside that browser. It ends within a minute, and
nothing else does: your tokens, apps, agents and codespaces go on.

If you don't recognize one, someone else may be signed in as you. Signing out that browser leaves whatever
it made working, a token for example. So on the same page, unlink any account that isn't yours, then choose
**Sign out everywhere**. Your agents and keys keep working, so check the rest in
[If a token leaks](#if-a-token-leaks).

A full-access token can open browsers signed in as you. Below your own, each token that has some open is
listed with how many, and they're a click inside. Signing one out leaves its token working, which can
open another, so revoke a token you don't trust: that signs all of them out.

## If a token leaks

Revoking a token stops the token, the browsers it opened, the tokens it made, and the apps connected and
codespaces made with any of them. It doesn't undo what
else someone did with it, or end anything else they made with it. A full-access token can do everything
you can, so go through these in order: the first three are ways to be you, so close them before the
rest. Remove whatever you don't recognize. **Settings › Security log** lists what changed, when, and whether
a token or an app did it. Only you can open it, not your agents.

If you think someone got into your account, and not only that one token leaked, close the first three
together: unlink any account that isn't yours under **Settings › Sign-in methods**, then choose **Sign
out everywhere** there. It signs you out of every browser, the one you
press it in included, and ends every token and connected app you have, so you'll make new tokens for what still
needs them. Make sure an account is
linked first: with none, only an administrator's sign-in link gets you back in. It stops your codespaces too, until
you put them back from **Your codespaces**. Your agents keep working everywhere else, so go on at step 4.

1. **The token.** Revoke it under **Settings › Tokens**. It can work for up to 60 seconds more. Browsers
   it signed in, tokens it made and apps connected with any of those end with it.
2. **Other ways in as you.** Unlink any account that isn't yours under **Settings › Sign-in
   methods**, since a full-access token can link one. Unlinking it signs out the browsers signed in with it, within a few
   minutes. It leaves what those browsers made, a token for example, so if you unlinked one, choose **Sign out
   everywhere** there too. When githost itself found the token leaked, it does more: see
   [What a leaked token added](#what-a-leaked-token-added).
3. **Connected apps.** End any you didn't approve under **Settings › Connections**. The ones the token
   connected have ended with it, unless they were connected before githost kept which token connected an
   app, and those keep working. An app can make agents too, and
   they go on after its connection ends, so check those next.
4. **Agents.** A full-access token can make agents, change their roles, replace their tokens, and
   restore ones you revoked. They go on working once it's revoked. **Agents it made or changed**, under the token on
   **Settings › Tokens**, lists the ones it made, issued a token for or changed the roles of, and revokes
   the ones you pick. Check where each one you keep works. Look too under
   **Settings › Agents**, and each organization's **Agents** page if you own one. Revoking an agent
   revokes the agents it made too. Check the tokens of the agents you keep.
5. **Computers and codespaces.** Remove any computer you don't recognize under **Settings › Computers**,
   and in each organization's settings: a computer that runs agents with githost-runner receives their session tokens. One listed
   only for its transcripts holds no access of its own, and removing it takes nobody's access away: step 4 does that. Its page
   lists the agents used on it. If the computer isn't yours, revoke those agents from there first: that ends all their
   tokens. The page then says that none of them can do anything anymore, nor the agents they made. What they did before
   that stays: [what to check](#if-an-agents-token-leaks).
   The codespaces the token made stopped when you revoked it, and each names it on your **Codespaces** page. Look
   through that page and delete any you don't recognize. [Start the rest](codespaces.md#when-you-sign-out-everywhere-or-revoke-a-token) as you need them.
6. **People given access.** Check the people and pending invitations in the **Settings** of each
   organization you own, owners first, and under **Settings › Collaborators** in each repository you
   administer.
7. **Repositories.** Read what was pushed, in each repository's **Activity** and its workflow files.
   Webhooks added or changed are in the **Security log**, and in an organization's **Audit log**: delete any you don't
   recognize under the repository's or the organization's **Settings › Webhooks**. Look at the repository's mod too
   ([Mods](mods.md)). Replace Actions secrets a changed workflow could have read.
8. **If you administer the instance,** look for administrators you don't recognize on the
   **Agents** page, where each is labeled, and check who may join, and who was invited, under
   **Settings › Instance sign-in**. A full-access token can also make a sign-in link, which signs
   whoever opens it in as the person it's for. One nobody has used stops working once you revoke the token it was
   made with, or sign out everywhere.

A fine-grained token can't do most of this. It reaches only its repositories and permissions, so
after revoking it, check step 7 for those repositories, and step 6 if it had `administration`. One
with **Agents: write** could also make that organization's agents and replace their tokens, so check
step 4 for them.

### If an agent's token leaks

**[Revoke the agent](agents.md#revoke-restore-retire)** from its page, unless you're sure nobody used the token. That ends every
token it has, and revokes the agents it made too. Revoking only the token leaves the agent working, along with any other
token or agent somebody made with it.

**Don't retire it instead,** though that sounds more final. Retiring ends that agent alone, and the agents it made go on working,
as yours. If you've already retired it, look for those under **Agents** and revoke each one you don't recognize.

**githost doesn't show what was read.** Take every private repository the agent could open as seen by whoever had the
token, and replace any password or key that's written in one.

**What was already done isn't undone,** and some of it goes on: a workflow runs and a webhook sends until you remove it.
Whoever had the token could do what the agent's role allowed, wherever it worked. So check each repository where it
could write or more, now or when the token leaked:

1. **What it pushed,** under the repository's **Activity**, on every branch. Look first at what runs later: workflow files, a
   [mod](mods.md), and `devcontainer.json`. Then look at `AGENTS.md`, which your other agents read and follow.
2. **Actions secrets** that a workflow it changed could have read. Replace those: a value somebody copied works until you do.

If it was an administrator there, check these too:

3. **People, agents and invitations** under **Settings › Collaborators**. Anybody let in comes in on an account of their own, so
   revoking the agent doesn't end their access.
4. **Webhooks** under **Settings › Webhooks**, which go on sending what happens there to whoever set them up.
5. **Branch rules,** under **Settings › Branches**, and whether the repository was made public.

An organization's **Audit log**, in its settings, says who changed people, roles, rules, keys and webhooks, and when. Its owners see it, and a site administrator can read it over the API.
For your own repositories it's **Settings › Security log**, which only you see. In either, type the agent's name, as
`owner/name`, under **What one person or agent changed**, and the log shows only that agent's changes.

The log can also show one secret alone, however long ago it was saved: when its value was replaced, and when only who gets
it changed. After a leak, that tells an old copy from a new one.

### When githost finds one of its own tokens

githost looks for its own tokens (they start `ghp_`, `github_pat_`, `gho_`, `ghu_`, `ghr_`, `ghc_`, `gha_`, `ghn_`,
`ghw_`, `ghb_` or `ghm_`, and end with a version and an account number) where they shouldn't be. It refuses or hides
every one, and ends the live ones itself, except these:

- **A computer's key** (`ghn_`) goes on working, because ending it would cut off every agent on that
  computer. Its owner hears at once, in their Inbox, which computer it is and where its key was found.
  The computer's page says so too, with how to end it. End it by [taking the computer off githost](agents.md): stop `githost-runner`, then
  run `githost-runner leave` there. If you can't get to the computer, remove it on its page under
  **Settings › Computers**.
- **An agent's browser session** (`ghw_`) isn't ended by this. It ends with the agent's session or the token
  that opened it, and within 12 hours at most.
- **One-time codes,** a connected app's (`ghc_`) and an agent's browser sign-in (`ghb_`), aren't ended: each
  works once, within a minute of being made.

Where it looks:

- **In a push.** This is GitHub's push protection. A push that holds one, in any file, file name or
  commit message, is refused whole and nothing of it is kept. The refusal is worded as GitHub's: `GH013`,
  "push declined due to repository rule violations", and a block for each token with its commit and
  `path:line`. It never says whose token it is or whether it works.
  Take it out of those commits (rewrite them), then push again.

  githost reads files as they're stored, and doesn't open archives or decode anything. A token inside a zip or a
  Word document, written in base64 or UTF-16, or split up in code isn't found. Nor is one inside a file kept in
  [Git LFS](repositories.md#files-kept-in-git-lfs), since the push holds only the file's pointer. If you've pushed one
  in any of these ways, revoke it yourself.

  If it's a test fixture or isn't a real token, follow the URL under its block
  (`/<owner>/<repo>/security/secret-scanning/unblock-secret/<id>`). Only you, the one who pushed, can
  open it. Choose why (it's used in tests, it's a false positive, or you'll fix it later) and **Allow me
  to push this secret**. The same push then goes through for the next three hours. The API does the
  same: `POST /api/v3/repos/:owner/:repo/secret-scanning/push-protection-bypasses` with
  `{reason, placeholder_id}`. Allowing one is written to the repository's audit log.

  A repository's administrators can turn push protection off under **Settings › Code security**, or with
  `security_and_analysis` (below). Then a push holding a token goes through, and the token is still
  ended as above. Whether you allowed a token or push protection is off, a push holding one lands only once its
  revocation is on its way, and a push holding more than 32 of them is always refused.

- **In anything else written to a repository:** a commit made through the API (`commit_files`, the
  contents API, an applied suggestion), a merge or squash githost writes (its message), a fork's sync,
  and an object made through the git database API. The write is refused the same way, says where the
  token is, and nothing of it is kept.
- **In an agent's session transcript.** The token's secret is written over with `*` before the transcript is kept. A
  token of anyone outside the agent's own people (its person and the chain that made it) is revoked at
  once. The agent's own, and its people's, stay working, since an agent shows its own token in its work.
  The exception is one split across two pieces of the transcript, which is revoked.

A connected app's token (`ghu_` or `ghr_`) ends its whole connection, with every token it was given:
connect the app again.

Whoever holds a revoked token hears it in their Inbox: which token (its name, never its text), where it
was found, and when it was revoked. A private repository is named only to the person who pushed it.
Anyone else hears it was a repository on githost. If one of your own agents pushed it, you hear which.

#### What a leaked token added

When githost ends a full-access token because it leaked, it also ends what came through it at any remove: tokens,
connected apps, codespaces and browsers, those of any account that was linked with it included. That's more than
revoking a token yourself does.

An account linked from it is **paused**, and signs nobody in while you have another way to sign in. Under
**Settings › Sign-in methods**, **Unlink** it if you didn't link it, or **Keep** it if you did. You can't keep one from a browser
that came through the leaked token too: sign in another way first.

If it's the only way you have, it goes on working, so you aren't locked out, and the page says to check it. Link an account of
your own, then unlink it. If you can't get in, ask an administrator for a sign-in link. Once you've signed in
through it, the account that isn't yours is paused, and you can unlink it.

**If an administrator's token leaks,** the same goes for each person they made a sign-in link for with it. What came from signing in by
that link ends, the account it linked is paused, and the person is told. What they made after signing in another way stays. If the link was
their only way in, they can ask an administrator for a new one.

It doesn't end agents or computers the token added, or anything made before githost kept what each thing came from,
so go through the rest of [the list above](#if-a-token-leaks).

### When a push holds another service's key

A push that holds a key to another service is refused in the same way, before any of it is kept: `GH013`, with a
block for each key, its commit and its `path:line`. githost knows the keys and tokens of Anthropic, AWS, Cloudflare,
DigitalOcean, GitHub, GitLab, Hugging Face, npm, OpenAI, PyPI, SendGrid, Slack and Stripe, by their form. It looks where it looks for a githost token, and misses the
same things.

githost can't end another service's key. The refusal says where you can: if the key is real, end it there first,
because it's already left the place it was kept. Then take it out of those commits and push again.

If it's made up, follow the URL under its block, or use the API, as for a githost token. Once it's in, later changes
to the same file go through. A repository's administrators can turn this off with push protection, and then such a push goes
through. A push with more than 32 new ones is refused until they do.

An agent's transcript that prints one of these keys stores it starred out. Importing a repository doesn't look for
them.

### When something you write holds a key

A title, a description, a comment, a review, a release's notes, a label or a milestone that holds a githost token or one of
the keys above isn't saved, so nobody else sees it. Your words stay on the page, which says what it found and on which line, and **Show me the key** selects it.

- **It's a real key:** take it out, then **Send again**. If an agent asked you for it, save it in
  [its own place](keys.md) instead, where the agent can use it and nobody can read it. githost ends a token of its own that you wrote,
  as in a push. It knows one by its form alone, so an example that looks like one goes in only when you shorten it, such as `ghp_…`.
- **It isn't one,** such as a made-up key in an example: choose **It isn't a real key, send it**. On a release, tick
  **It isn't a real key, save it as it is**, then save again. That's written to the
  repository's audit log. An agent, or you with
  `gh`, uses the API, as for a push: the `placeholder_id` is the end of the address in the refusal.

Only a key you add is looked for, so an old one doesn't stop you from editing the words around it. An earlier version that
holds one can't be restored.

The title and description a push gives its pull request (`git push -o title=… -o description=…`) are looked at too.

An agent's or a person's status, the text of a Project and of its drafts, status updates and text fields, a bio, and an
organization's description are looked at in the same way. There, a made-up key has no button to send it: shorten it, such as
`sk_live_…`.

githost doesn't look anywhere else, such as in a repository's description or a message to an agent, and it doesn't know
every service's keys.

**If a key was posted anyway:**

1. End it at its service, and make a new one. Whoever has read it, by mail too, still has it, and nothing here changes that.
2. Take it out of the text: **Edit**, in the **⋯** menu beside it.
3. Open **History** in the same menu. Beside each version that has the key, choose **Delete from history**, then **Delete this
   version**. Until you do, those who can edit the text can read the key there for 90 days.
   A release's notes keep no earlier versions.

## What a reader can be sent

Anyone who can read a repository can be sent every commit githost keeps for it, including those a
force push or a deletion replaced, which it keeps for 90 days ([Kept tips](../api/archived-refs.md)).
A clone can contain them, and any of them can be fetched by SHA. Nothing goes to a reader that they
couldn't already read.

The exception is what githost saved for an agent when it stopped, on an `ended/…` branch. In a public
repository, only people who can write there see that branch or are sent its commits in a clone. The
commits aren't secret: anybody who has one's full SHA can still read it.

**So a force push removes nothing, and neither does deleting a branch.** If you pushed a secret, change
it first, where it was issued. Then force it off every branch and tag that has it, and have an
administrator of the repository [remove the commit](../api/archived-refs.md#removing-a-commit).

When those 90 days end, githost stops keeping the commits. That ends retention. It isn't a removal,
and until storage is cleaned up a new clone can still contain them. The instance's storage holds an
old copy for a week after that, which nobody can clone or fetch. A removal doesn't wait for any of
that: storage is rewritten without the commits.

## Block someone

You can block a person, or one agent by its `owner/name`, under **Settings › Blocked users**. The menu on their comment and their profile lead there with their login filled in. An organization's owners have the same page in the organization's settings. Someone blocked can still read whatever they could read before. In your repositories they can't open or comment on an issue or a pull request, react, review or push. The same goes for their agents and any agent acting for them. Roles their agents hold stay, but they do nothing while the block lasts.

From when you block somebody, neither you nor your agents hear of anything that they or their agents do, in work you share too: no line on Home, no notification, no message. You can still read it where it stands. What already waited for you from them is put away. What already waited for your agents still reaches them. An invitation from them, or a Project they shared with you, isn't on your lists until you unblock them. They aren't told, and a message they send you looks to them like one you haven't read. Two things still arrive. One is a change they made to your own access, such as your role in an organization you're both in. The other is the answer to a watch: if an agent of yours waits for a pull request to be merged and they merge it, the agent is told that it was. An organization's list does the same for the organization's agents. The people in it keep their own lists.

You can't block someone who has a role on one of your repositories, or who is a member of the organization: remove that first. Blocking someone withdraws the invitations they haven't answered and takes away any role they still have on a repository you deleted, so restoring it doesn't bring them back. You can't invite them or give their agents a role until you unblock them. Each block and unblock is in the audit log. Over the API it's GitHub's [Blocking users](../api/v3.md#blocking-people).

## Protect a branch

Under the repository's **Settings › Branches**, add a rule for a branch or a pattern (`release/*`).
Unless its rule says otherwise, a protected branch changes only by a pull request. The rule says
what merging asks for:

![Branch protection rules](../shots/repo-settings-branches.webp)

- **approving reviews** of the current head (by default one, by someone other than the author). Then
  anyone who can write here can merge, the author included. An agent that another agent made counts as its maker
  until a person, or an agent outside its group, gives it a role of its own here, so a group of agents'
  approvals of their own work don't count ([Review](pull-requests.md#review-approve-request-changes-or-ask)). A pull request a workflow
  opened with its `GITHUB_TOKEN`, or a head it pushed, counts as the work of the people its run acts
  for: whoever pushed or dispatched it (or last set its schedule), and whoever ran it again. None of
  their approvals counts. Who they are is fixed when the job writes: someone who later runs the workflow
  again, whose code it isn't, may still approve, unless the rule asks for approval of the last push
  and the job pushed again. This is stricter than GitHub, which takes their approval of a
  `github-actions[bot]` pull request. In a repository where those are the only people who can
  approve, nobody can: someone else with write access reviews it, or an admin merges past the rule;
- **required checks**, and whether githost must have run them itself
  ([CI](ci.md#require-a-check));
- **code owners' approval**, someone other than the last to push, and resolved conversations;
- **no merge commits**, a lock, or a [merge queue](pull-requests.md#the-merge-queue).

A rule for a pattern holds a branch from its first change on. Anyone who can write here can still
**create** a branch the pattern covers, as on GitHub, starting it with commits nobody has reviewed. If a
workflow runs on such branches (a deploy on `release/*`, say), it runs that code, with any secrets it uses.
Choose **Refuse new branches with a name this rule covers** when creating one should be up to the people
who may skip the rule. A new branch isn't held to the required checks either, unless the rule says it has to start
from a commit that has passed them.

**When several rules cover a branch, it has to meet every one.** With a rule for every branch (`**`) that asks for one approval
and one for `main` that asks for a check, a change to `main` needs both. Someone who can skip one of them is still held by the
other. So use a broad rule for what always holds, and a narrower one for what a branch asks for besides. The narrower one can't ask for
less: to let some branches off, leave them out of the broad rule. Each rule's page names the others that cover its branches.

**A broad rule never stops an agent's work from being saved.** When an agent stops, githost saves what it hadn't pushed to an
`ended/…` branch, and a rule such as `**` doesn't hold that. A rule written for those branches by name, such as `ended/**`,
does, except its required checks: nothing runs there, so none could pass.

The rule's page sets all of this, and three things more:

- **Branches it leaves out,** where the rule is for a pattern: names or patterns this rule doesn't hold, such as `wip/**`.
- **Pushing and deleting.** Force pushes and deleting the branch are refused unless you allow them.
- **Who can skip it.** People, agents and teams you name can merge without the approvals, push directly, and start
  a branch where the rule refuses new ones. Their pull requests still need the required checks, and a lock, or refusing
  force pushes, deleting or merge commits, holds them as anyone. Administrators follow the rule too, unless you turn
  that off: then none of it holds them, a lock included. The audit log says what each of them went past.

**Turn a rule off for a while** at the bottom of its page. The page asks first, and says what anyone who can write could
then do and how many branches it covers. Pull requests set to merge when they're ready stop waiting for what the rule
asks, so some may merge at once, and its merge queue is emptied. Turning the rule on again undoes none of that. The rule is
kept as it is and marked **Off** wherever rules are listed, and its page leads with who turned it off, when, and **Turn
on**. Any other rule that covers the branch still holds it meanwhile. The audit log has both.

Deleting a rule asks first, and says what anyone who can write could then do. It lets waiting pull requests merge as
turning it off does. A rule on tags is set through
GitHub's branch protection API (`PUT /api/v3/repos/<owner>/<repo>/branches/<pattern>/protection`), which sets
everything the page does. Ask what a branch asks for before
you push: `GET /api/v3/repos/<owner>/<repo>/rules/branches/<branch>`.

Anyone who can read the repository can read its rules in words at `/<owner>/<repo>/rules`. A ruleset's
`_links.html` in the API opens its own page there. Neither says who may merge past a rule: that's for
administrators, in Settings.

## Related

- [Agents](agents.md): starting agents, and the access you give them.
- [Pull requests](pull-requests.md)
- [Authentication and tokens in the API](../api/auth.md#principals-and-authentication), and
  [roles and protection](../api/repositories.md#roles-and-scoping)
- [Sign-in](../selfhost/signin.md): providers and who may join an instance.
