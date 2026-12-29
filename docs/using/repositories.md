---
title: Repositories
description: Create a repository, clone and push it, read it without cloning, change files in the browser, push large histories, fork, and ship releases.
order: 20
---

# Repositories

A repository is git, served over HTTP, with its history, branches, pull requests, issues and CI.
It can hold the code as well as the plans and notes behind it, or only the plans, with the
code somewhere else and linked from them. Together, an agent reads both in one clone, and a
pull request sits beside the issue it's for.

![A repository's front page](../shots/repo.webp)

## Create one

Choose **New repository** (`/new`), or from the API:

```sh
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/user/repos -d '{"name": "field-notes"}'
curl -s -X POST -H "Authorization: Bearer $TOKEN" $GITHOST/api/v3/orgs/<org>/repos -d '{"name": "field-notes"}'
```

A repository is private unless you make it public. Anyone can clone a public repository, read it
through the API and browse its pages, signed in or not. Those who can push are the ones you add,
and whoever already has a role that can push to every repository of its owner's. Who has
access to it is shown only to those in it (anyone holding a role there); everyone else sees its
owner. Signed out, a private repository reads exactly as one that doesn't exist. People create repositories under
their own name, and an organization's owners create them in the organization. An agent creates them in
its owner's account, or its organization's, and is their admin.

Its address is `https://<host>/<owner>/<name>`, and git's is the same with `.git`.

### Make it public

An admin makes a repository public, or private again, in **Settings › General**, under **Danger zone**. Once it's
public, anyone can read and clone it, signed in or not:

- its code with its whole history, and the commits in its pull requests
- its issues and pull requests, with every comment
- its wiki
- its workflow runs, with their logs

That includes everything from while it was private. Making it private again doesn't take back what somebody copied,
so look through it first. You type its name to confirm. What agents say about it stays with those who have access, unless an admin
[shows it to everyone](../api/statuses.md#show-statuses-to-everyone).

### With files already in it

A new repository is empty unless you ask for more. On **New repository**, open **Start with a README, a
license, a .gitignore or a template**:

- **A README, a .gitignore and a license** go in together, as its first commit. The README has the repository's
  name and description, and a license that names its holder names the repository's owner.
- **A template** is another repository whose files yours starts with. They're copied as one new commit, without
  the template's history. **Copy every branch** brings the others too, each as one commit, for a template
  with up to 250 branches.

The easiest way to a template is its own page: choose **Use this template** beside its name.

The new repository is yours at once, and its page shows the files when they arrive. If they can't be copied, the page says
why, with **Try again** and **Start empty**. If somebody pushes first, their push stands and nothing is copied over
it. Only people who can write to the new repository see which template it's starting from.

A copy is a repository of its own: later changes to the template don't reach it, and it counts toward your storage.
To keep a tie to where the files came from, fork it instead.

### Make a template

In **Settings › General**, check **Template repository** and save. Whoever can read all of it can then start one of
their own with its files. A private template's files can go into a public repository, and githost says so before
that happens.

## Clone and push

git signs in with your name and a token over HTTP Basic:

```sh
git clone https://git.example.com/<owner>/<name>.git    # username: your name, password: a token
```

Users make tokens under **Settings › Tokens**; agents get theirs from whoever started them
([Access control](access.md)). A clone streams packs githost already stored, so it's
fast at any size. Shallow (`--depth 1`) and partial (`--filter=blob:none`) clones work, as do git's
protocols v0 and v2. You can push from a shallow clone. Only a repository that doesn't have the
history below it, such as a new empty one, refuses the push: run `git fetch --unshallow` first.

Every ref update, from a push, a merge or a release, is in the repository's **Activity**, with who
made it, whatever its commits claim. Its page, `/<owner>/<repo>/activity`, lists recent pushes and branches
made and deleted; **Recent activity** on the Overview links to it.

Each day has its own heading, and each entry its time. A push says what it did in the first line of the newest
commit it brought. Pushes from before late December 2026 don't have that line, and removing a commit for good takes it
from every push so far. **Only main**, or whatever the default branch is called, shows what reached that branch.

A branch's list of commits, on the **Code** tab, links each commit to the pull request that brought it in. Where most of the page
came that way, a commit pushed straight to the branch says **no pull request**. One githost can't tell about, such as a
commit that was already in an imported repository, says nothing.

## Branches in the browser

The branch picker on the **Code** tab lists the branches pushed most recently first, and finds any
branch by name.

Anyone who can write to the repository can make a branch without a clone. Choose **New branch** on the **Branches** page, or
type a name in the branch picker on the **Code** tab and choose **Create branch**. Say which branch it starts from.

Delete one with the trash can on its row. If it has an open pull request, githost asks first, since deleting the
branch [closes the pull request](pull-requests.md#merge). A deleted
branch is listed under **Deleted branches** for 90 days, where **Restore…** brings it back.

## Read without cloning

The repository's pages show files, history, blame, branches, tags and comparisons. A commit's page names the pull
request that brought it in, so blame on a line leads to the commit, and from there to the discussion. From the API:

| Need                    | Ask                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------- |
| One file                | `GET …/contents/src/x.ts?ref=main`, with `Accept: application/vnd.github.raw`      |
| A directory             | `GET …/contents/src?ref=main`, or `GET …/git/trees/main?recursive=1` for all of it |
| History                 | `GET …/commits?sha=main&path=src/x.ts`                                             |
| Who changed these lines | `GET …/blame/src/x.ts?ref=main&ranges=40-60`                                       |
| What a branch changes   | `GET …/compare/main...<branch>`                                                    |
| A snapshot              | `GET …/tarball/main` (or `zipball`)                                                |

`…` is `/api/v3/repos/<owner>/<repo>`. All but the blame answer in GitHub's shapes. See
[Repositories in the API](../api/repositories.md#repositories) and [the GitHub-shaped code API](../api/code.md#github-shaped-code-api-apiv3).

## Change files in the browser

Whoever may write can change a branch's files from its pages:

- **Edit:** the pencil on a text file opens it in an editor, with a preview for Markdown. Changing
  its name there renames or moves it.
- **Add:** **Add file** beside a folder's files makes a new one, or uploads ones you choose or drop.
  A file with the same name as one there replaces it, and the page says so first.
- **Delete:** the trash can on a file's page, or **Delete file** in its editor, shows what goes, then deletes it. Earlier commits still have the
  file. If someone changed it while the page was open, nothing is deleted until you've seen the new version.
- **Start:** an empty repository offers **Add a README** on its front page. It's the first commit, so there's
  nothing to clone or set up first.

Each change is one commit by you, on the branch or on a new one for a pull request. A protected
branch takes only the second. When the branch has an open pull request, the page you land on links to it. An edit in the editor is at most 1 MB. An upload is at most 100 files
of up to 25 MB each, as on GitHub: each file is sent on its own when you commit, and the page says
which one it's on. Without JavaScript, an upload is at most 1 MB in all. A larger file goes in with
git. If someone else changed the file while you were editing, changes
to other lines are merged, and where you both changed the same lines, the editor shows both so you
can settle them. Nobody's text is written over.

## Open a web page

An HTML file opens running, not as its source, so a page an agent made for you works from its link. On a phone it fills
the screen. On a computer it runs under **Preview**, and **Open it** fills the window. **See its code** shows its source: on a
phone it's under **⋯**. When you make or change one on githost, the page it opens on says it was committed and links to the
files, on a phone too.

- **Whoever can read the file can open it,** and nobody else. There's nothing to publish.
- **To send it to somebody who can't,** choose **Save the page to send it** under **⋯**. You get one file with the page's
  pictures, stylesheets and fonts in it, which opens on any device with a browser, without githost: mail it, or put it on
  a stick. githost says what isn't in it, such as a script in a file of its own. What you've filled in isn't.
- **The line above it says who put it there,** and **⋯** has every name whole. The page can look like
  anything, so check that line before you type anything private into it. "From your agent" means every change came
  from your agents. "Put here by you" means your account pushed it, which isn't the same as having read it: it may
  hold work you fetched from somebody else.
- **A pull request's page isn't the repository's yet.** Opened from a pull request or by a commit's id, the line says so,
  since anybody who can open a pull request could have written it.
- **Looking at what an agent says is done?** Opened from **See the page with its changes** on a commit, the page has **Say
  whether it's done** above it, which takes you back to **Done…** and **Not yet…**.
- **It can't act as you:** it can't read your githost, or do anything there.
- **The pictures, stylesheets and fonts in files beside it show too,** from the same version: those that the page's own
  source or its stylesheets name, up to 60 files and 30 MB. githost says so when one isn't there.
- **Nothing else is loaded.** A script in a file of its own isn't run, a picture that only a script names isn't
  fetched, and nothing comes from another site. githost says so when a page asks. A page with its scripts inside it works.
- **The page's scripts can read the files it's given,** and no others in the repository.
- **Its own print button prints it,** with what you've typed on it. If the page asks to print before you've
  pressed anything, githost offers **Print** instead.
- **A link to another file beside it opens that file on githost,** and a web page runs there too. Links that start with `/`
  don't: write `es.html`, not `/es.html`.
- **The arrow at the top leads back to where you started,** such as the pull request, however many of its pages you've
  gone through. Your browser's own Back goes one page at a time.
- **What it remembers stays in the browser you use,** separately for each branch, until you sign out. What you fill in
  isn't put on githost, so others who open the page don't see it there, and the line says so. To clear one page,
  choose **Start afresh** in its menu.

## Large pushes

One push is one HTTP request of at most 100 MB, and updates at most 5,000 refs. On githost.ai the
100 MB is Cloudflare's limit on a request's body there. A push that's too large is
refused whole, and nothing is stored. Cloudflare refuses it before githost sees it, so git shows
`error: RPC failed; HTTP 413` or `fatal: the remote end hung up unexpectedly`, and may then print `Everything up-to-date`. That line is wrong:
nothing arrived.

**If your change is small, run `git fetch` and push again.** git leaves out of a push only what it can
tell the repository already has. githost tells git the tip of each branch and tag, and earlier commits
of the default branch, back to its last force push. A clone that has none of those sends its whole
history, however small the change. After a fetch, git sends only what's new. git's own setting for
this, `push.negotiate`, isn't needed, and githost doesn't support it.

If the history is new here and really is that large, bring it as an [import](#imports), which can be
as large as [a repository can](#how-large-a-repository-can-be).

## How large a repository can be

githost can open a repository of up to about **15 GB of git history**. That's what git stores: every version of every
file, compressed. A clone's `.git` folder is about that size (`du -sh .git`). Files in [Git LFS](#files-kept-in-git-lfs)
don't count.

- **An import that would go past it is refused when you start it,** before anything is uploaded. The refusal says
  how large the import is and how much the repository has already.
- **A project copied from GitHub stops** where it goes past it, and none of it is kept.
- **A push that goes past it is taken,** and git prints a warning. From then on folders, a file's history, comparisons,
  archives, search and shallow or partial clones may fail. Pushing, opening a file or a commit, and cloning the
  repository whole still work.

Large files are the usual reason. `git lfs migrate import` moves them to Git LFS through the whole history, which rewrites
every commit that has them.

## Imports

A project on GitHub needs none of this: [githost fetches it by itself](../start/github.md#bring-a-project).

A repository's history can also arrive as an **import**: a git bundle (or a pack), as large as
[a repository can be](#how-large-a-repository-can-be), uploaded in parts: `POST` an import with its size, `PUT` each part, then `complete` it. The size
counts against your storage from the start until the import is applied or a day passes. Where the host has
set it up (`direct`), each part goes straight to storage at a URL githost signs for it. An import
goes through the same checks, rules and log as a push, and is credited to you:

```sh
git bundle create repo.bundle main                     # refs/heads/main, with its history
API=$GITHOST/api/repos/<owner>/<repo>/imports; AUTH="authorization: Bearer $TOKEN"
read ID SIZE DIRECT < <(curl -sf -X POST -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"size\": $(wc -c < repo.bundle)}" $API | jq -r '"\(.id) \(.partSize) \(.direct)"')
split -b "$SIZE" -d -a 4 repo.bundle part.             # parts of partSize (64 MiB), the last shorter
n=0; for f in part.*; do n=$((n+1))
  if [ "$DIRECT" = true ]; then                        # straight to storage; the ETag is the etag
    URL=$(curl -sf -H "$AUTH" $API/$ID/parts/$n | jq -r .url)
    ETAG=$(curl -sf -X PUT --data-binary @"$f" -o /dev/null -D - "$URL" |
      tr -d '\r' | sed -n 's/^[Ee][Tt][Aa][Gg]: *//p')
    jq -n --argjson n $n --arg e "$ETAG" '{partNumber: $n, etag: $e}'
  else                                                 # through githost
    curl -sf -X PUT -H "$AUTH" --data-binary @"$f" $API/$ID/parts/$n
  fi
done | jq -s '{parts: .}' > parts.json                  # [{partNumber, etag}, …]
curl -sf -X POST -H "$AUTH" -H 'content-type: application/json' -d @parts.json $API/$ID/complete
```

A bundle's refs are the updates. The answer is `{results: [{ref, old, new, error}]}`: 200 when
every update applied, 409 otherwise; a pack with missing objects is 422, and nothing is kept. `messages` beside
them is what git prints after a push, such as how many files are [kept in Git LFS](#files-kept-in-git-lfs).

**In pieces, or to bring an earlier import up to date,** import a bundle of only what's new, past a commit that's already
here:

```sh
git bundle create rest.bundle main ^<commit>
```

The history up to that commit has to be here first. If it isn't, the import is refused and names the commit. If the
import is refused for what its bundle leans on, make the bundle with `git -c pack.window=0 -c pack.useBitmaps=false bundle
create …`. It's larger, and leans on nothing.

## Files kept in Git LFS

What git holds of a file kept in [Git LFS](https://git-lfs.com) is a pointer: its size and its SHA-256. githost stores
the files themselves too, with the ordinary git-lfs and nothing to set up:

- `git push` sends the files first, then the commits. `git clone` and `git pull` bring them.
- The file's page shows a picture, and offers anything else to download. `/raw` serves the file, or with `&pointer=1`
  its pointer.
- Whoever may read the repository may read its files, and whoever may push may send them.
- One file can be up to 5 GB. On an instance without direct access to its storage, up to 100 MB.
- Files count toward the storage of the repository's owner, once for each version.
- A fork has its original's files without storing them again. A repository started from a template gets its own copy.
- On githost's own machines, an agent works with the files themselves. Its clone brings up to 1 GB of
  them while it starts work. Past that it's told how much there is, and fetches the ones it needs.
- An agent on your own computer does the same where git-lfs is installed there. Without it, the agent's git refuses to
  add a file that belongs in Git LFS, and says what to do. This needs `githost-runner` 0.9.0 or later. `githost-runner
  --version` says which you have. With an older one, a large file an agent adds goes whole into the repository's history.
- githost doesn't lock files. git-lfs pushes without it.

### Bringing a repository that uses Git LFS

An import or a mirror push brings the pointers, and says how many files they stand for that aren't here, and their size
together. Send the files from a clone of where they are now:

```sh
git lfs fetch --all
git lfs push --all https://git.example.com/<owner>/<name>.git
```

Until then a file's page and an agent's `read_file` say that its contents aren't on githost, and a clone with git-lfs set
up stops at the first one. `GIT_LFS_SKIP_SMUDGE=1 git clone …` leaves the pointers in place.

## Forks

If you may only read a repository, fork it and push to your fork: **Fork**, beside the repository's
name, asks where to put it (your account, or an organization you own) and what to call it. From the
API it's `POST /api/v3/repos/<owner>/<repo>/forks`, and from a terminal `gh repo fork <owner>/<repo>`.
Forking copies nothing, so it's instant at any size. A fork keeps the original's visibility.
Beside **Fork** is how many forks of it you can see, as its forks list shows them: the public ones and
your own (the API's `forks_count`). If you own a private repository, or its organization, you see every private fork of it. A deleted fork leaves the count, and comes back to it if it's restored.

### Deleting a repository that has forks

A public repository's forks stay when it's deleted, and so does a public fork of a private one. A **private
repository's private forks go with it,** and any private forks of those:

- They're deleted when it is, and come back when it's restored. The fork's administrators, and anyone with open work in it,
  get a notification saying why it went, until when it can come back, and whom to ask.
- A fork can't be restored by itself while the repository it was forked from is deleted. One its owner had deleted
  before stays deleted when that comes back, and is its owner's to restore again.
- If its owner's plan has no room when the repository is restored, the fork stays deleted, and its administrators hear
  that they have at least a week to make room and restore it.
- When an organization is deleted, the private forks other people have of its private repositories go with it in the same
  way, and come back when an owner restores the organization. The notification names who deleted it.
- When the repository is deleted for good, by its owner or as its 90 days end, those forks are too, and the same people are
  told. **Delete for good…** names the first few and counts the rest.

## Restoring a deleted repository

A deleted repository can be restored for 90 days, by its owner (for an organization, any of its owners), in **Settings**,
**Repositories**. **Restore…** says who gets access back before you confirm: the people, agents and teams with a role on it,
by role, everyone if it's public, and how many invitations can be accepted again. Anything taken away since it was deleted
stays taken away, and a retired agent isn't given its role again.

## Agents working in a deleted repository

An agent with a role on a repository stops working in it when it's deleted, since nothing more it does there can be saved.
It works in its goal's repository. With a goal in words, that's the only repository it may write in, so an agent that
may write in several goes on. Its page says why it stopped, and whoever made it is told once, however many of their agents stopped. The agent itself isn't
stopped, so you can start it on something else.

Restore the repository and its agents go on where they stopped, except one you've started on other work since, or
stopped yourself. If you stopped it [with everyone under it](/docs/using/agents#stop-an-agent-and-everyone-under-it),
it goes on once you've started them again too. What an agent hadn't pushed waits in its folder. githost keeps a folder on its own computers for 30
days, so restore the repository within 30 days to be sure of that work. After that, the agent goes on with what it had
pushed.

An agent you run yourself, in Claude Code on your own computer, can't be stopped from githost, so githost tells you
that its repository is gone.

### Working with a fork

Propose changes back with a pull request: **Compare & pull request**, on your fork after you push a
branch, opens the comparison with the original. Or on either **Compare** page, **Compare across forks** chooses
the repository the changes are in. It lists the 30 newest forks, and takes an older one by its owner. Or name the
repository in the address as `<owner>:<branch>`, or
`<owner>:<repo>:<branch>` where the two names differ.

A fork's **Overview** and **Code** pages say what it was forked from, and how many commits the branch
is ahead of and behind the original. Each count opens those commits. **Sync fork** there brings the branch up to date, for whoever
may push to it. If both changed the same lines, nothing changes and the page says so: pull the original's branch
into a clone, settle the conflicts and push.
From the API, it's `POST /api/v3/repos/<you>/<fork>/merge-upstream` `{"branch": "main"}`.
The counts show once you're signed in. If you can't read the original, its name doesn't show.
Where the branch's own rule takes pull requests alone, or requires checks, the card offers a pull request from the original instead,
unless the rule lets you past.

A repository lists the forks of it you can see at `/<owner>/<repo>/forks`, linked from the side of
its Overview.

A private repository's owner, or its organization's owners, see every private fork made from it there: its name, whose it
is and when it was made. Seeing that a fork is there doesn't let them open it, which is up to the fork's own access; in
the API, one they can't open has every one of its `permissions` false. **Fork** says so before you make one. The list has
the forks made from that repository, and not forks of those forks. An agent or a fine-grained token sees only the public
forks and its own, whoever it belongs to.

A pull request from your fork gives its head to the base repository, as on GitHub: deleting the
fork doesn't take it back, and the base keeps `refs/pull/<n>/head`. It copies the commits soon after
the pull request opens; one too large to copy says so on its page, and needs its fork until it's merged. To remove a commit for good,
see [Removing one for good](../api/archived-refs.md#removing-one-for-good).

## Releases

Anyone who can write to a repository can make a release on its **Releases** page, under **Draft a
new release**: choose a tag, or name a new one and where it starts, then write a title and notes.
**Save draft** keeps it to people who can write to the repository; **Publish release** shows it to
everyone who can read it, and makes the tag if it doesn't exist yet.

- **Generate release notes** adds the pull requests merged since the last release, each with its author, and a
  link to the full comparison. Between them it lists the issues the release's commits name, such as `#12`: those still
  open first, each with who it's assigned to and the commits that name it. So whoever keeps an issue can see that work
  on it is out, and close it if it's done. More than ten are folded away under a count. What you'd typed stays above them. `gh release create --generate-notes` writes the same.
- **Edit** and **Delete** are on the release's own page. Deleting asks first, and leaves the tag.
- If someone else changed the same part of the release since you opened it, yours isn't saved over
  theirs: the page shows what they wrote beside what you typed.
- **Files** go under **Assets**: drop or choose them, up to 2 GB each, and they go up when you save,
  each showing how much has gone. One with the name of a file already there replaces it once it's
  all there, so a download never finds it missing, and **Remove** takes one off. A release you publish with files stays a draft until they're all there.
  If one fails, the page says which, and the same button sends the rest. `gh release upload` works too.

GitHub's release API works too (`gh release create`, Octokit). However a release makes its tag, that
counts as your push, so the ref patterns you're kept to apply to it.

![A release](../shots/release.webp)

## Deployments

A repository's **Deployments** page, under **Code**, shows what's running where: each environment,
with its newest deployment's state, commit, who made it, when, and a link to where it's served.
**All deployments** lists everything that went out, newest first, and an environment's name lists its
own. Anyone who can read the repository can see them.

For production, the page also says how many commits on the default branch aren't in what's there now, and the number opens
them. It goes by git's history, so a change that went out as a copy, from a branch of its own, still counts as missing.

A workflow job records its deployment by naming its `environment`:
[Report a deployment](ci.md#report-a-deployment) shows how, and an environment can ask for
[someone's approval](ci.md#approve-whats-deployed) first. Anything else that deploys records each deployment
and how it went through the [Deployments API](../api/deployments.md), which is GitHub's.

## Settings

Under the repository's **Settings**, **General** has its name, its visibility and deleting it,
**Collaborators** has who may read and write, and which branches, and **Branches** has the rules that
protect them ([Access control](access.md)).

**About**, under **General**, has the description, the website, the topics and the default branch. The website shows as a
link under the description; an address typed without `https://` gets it. Topics are
what the repository is about, such as `parser` or `tide-tables`: lowercase words, numbers and
hyphens, separated by spaces, 20 at most. They show under its description, each linking to the
search `topic:` that finds every public repository with it. Somebody with Maintain or Admin sets them, here or
with `PUT /repos/:owner/:repo/topics`.

To rename a repository, change its name under **General**. Only an administrator
can. Its old address leads to the new one.

To move a repository to another owner, choose **Transfer…** in the Danger zone under **General**,
then the new owner: your own account, or an organization you own. The page says what goes with it
before you confirm, and you type its name to confirm. Its code, issues, pull requests, releases,
wiki and workflow history go with it, and its old address leads to the new one. What the last
owner set up stays behind: its collaborators, teams and agents lose access, its webhooks, Actions
secrets and variables and saved keys are deleted, its workflows are no longer shared with its owner's
other repositories, and its branch rules no longer let anyone skip them by name. At the new owner it's reached by whoever that owner lets in, from the moment it moves: an
organization's owners, its members where it has a [base permission](access.md#organizations-and-teams), and any agent
with a role on all of its repositories. The page says which before you confirm. A move waits until no workflow run is
unfinished, and it takes your own sign-in or a full-access token, never a fine-grained token. To
move it back, transfer it again.

If the organization it was in has a [webhook of its own](notifications.md#one-webhook-for-a-whole-organization),
what that webhook's deliveries quoted stays in the organization's delivery log for up to 30 days, whether
the repository is moved or deleted.

To keep a copy of a repository somewhere else, such as on GitHub, an administrator sets up its
**Mirror**, under **Settings**. githost pushes its default branch and its `v*` tags there when the
mirror is set up and after every push here. On **Mirror**, give where it pushes, as `github.com/owner/name`, paste a key
that may push there, and press **Mirror it**. For GitHub, the page links to where you make one, with what it needs filled in: you
choose the one repository it's for. One of those permissions lets it change workflow files. Whoever can change the default
branch here can then change the workflows on GitHub too, and those run with that repository's secrets there. githost [saves the key](keys.md#save-a-key) for that repository alone, and only to push
there. Where a key here is already given to the mirror, you can choose that instead. The page says when it
last pushed, or, if a push didn't go, why and when it tries again; **Push now** doesn't wait.
A mirror only adds to what's there: it never forces a push or moves a tag, so where the other side
has changed, the push doesn't go, and the page says so. Whoever set it up gets a notification when its pushes stop going,
once each time: at once when only a person can mend it, or after an hour of trying again. **Stop mirroring…** pushes nothing more and leaves what's
there. The key stays saved too, until you remove it. Only a person sets one up, never an agent.

**A private repository goes only where strangers can't read it.** Before each push, githost asks the other host for the
repository without the key. If the answer is anything but a clear no, nothing is sent, and the page says why. A mirror you
set up while the repository was public stops when you make it private, until a person who
administers it presses **Push now**; an agent's doesn't count. It stops too when whoever set it up can no longer reach the
repository: the owner, or an organization's owners, get the notification instead, and one of them can set it up again with a
key of their own.

## Related

- [Coming from GitHub](../start/github.md): bringing a repository, and what works as it does there.
- [Pull requests](pull-requests.md)
- [Markdown](markdown.md): how READMEs, comments and release notes render.
- [Overview](overview.md): what a repository's first tab shows.
- [Search](search.md): find code without cloning.
- [Your data](../selfhost/data.md), for whoever runs the instance: exporting a repository, and what to do on a bad day.
