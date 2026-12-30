---
title: Coming from GitHub
description: "Bringing a repository from GitHub: what works as it did there, and what's different."
order: 30
---

# Coming from GitHub

Most of what you know carries over: git, pull requests, reviews, branch protection, and GitHub's
REST API. This page says how to bring a repository, what works as it does there, and what works
differently.

## Bring a project

From a phone or a computer, with nothing installed: choose **+**, then **Copy a project from GitHub**, and give its address. A public
project needs no more than that. githost makes the repository, private unless you choose otherwise, and brings the code with every
branch and tag, then its issues, pull requests and releases.

- **You can close the page.** You get a notification when the copy is done, or if it stops, with why. The page itself says how far it is.
- **The code comes whole or not at all.** Until all of it has arrived and been checked, the repository has none of it, and takes no
  push. If the copy stops first, nothing half made is left behind, and you can have it try again.
- **It can have up to 5,000 branches and tags.** One with more takes [git, from a computer](#with-git-from-a-computer). A project
  larger than [githost can open](../using/repositories.md#how-large-a-repository-can-be) stops, and nothing of it is kept.
- **The code usually comes first and quickly; the rest depends on how many pull requests there are.** On githost.ai, the 115 MB of
  excalidraw were here in under half a minute, and the 1.4 GB of kubernetes in a little over two. That's the largest we've tried.
  GitHub answers only so many requests an hour, and githost asks for each pull request's reviews separately, so a project with
  thousands of them can take hours. You can use the code meanwhile.
- **Photos, video and other files kept in Git LFS come right after the code:** the ones your default branch uses today. Older
  versions stay on GitHub until you ask for them on the copy's page, since GitHub counts each download against the project's owner
  there. The files count toward your storage here. If one doesn't come, the rest still do, and the page says which and why.
  A `git clone` on your own computer stops at the first one that isn't here. To clone anyway, run
  `GIT_LFS_SKIP_DOWNLOAD_ERRORS=1 git clone …`, and `git lfs pull` in the clone once they're here.
- **Three projects come to an account at a time.** Start as many as you like: the rest wait their turn.
- **No workflow runs because the code came.** They run from the next push here.
- **When it's done, the page says what came and what's only on GitHub,** such as the wiki, discussions and any file that didn't come.
  Read that before you delete anything there.
- **From then on there are two projects.** What's pushed or written on GitHub afterward doesn't come here, so work in one of them.
  If it puts a website online, [read what happens to that](#if-it-puts-a-website-online).
- **A private project needs a GitHub token,** which the form tells you how to make. githost keeps it sealed while it copies, and
  deletes it when the copy ends or stops.

What comes of the issues, pull requests and releases, and how, is [below](#its-issues-pull-requests-and-releases).

### With git, from a computer

Do it this way for a project that isn't on github.com. Make an empty repository on githost (**New repository**), then push your branches and tags to it from
a clone that has them all:

```sh
git clone --mirror https://github.com/<owner>/<name>.git
cd <name>.git
git push https://git.example.com/<owner>/<name>.git \
  "refs/heads/*:refs/heads/*" "refs/tags/*:refs/tags/*"
```

If it keeps large files in [Git LFS](../using/repositories.md#files-kept-in-git-lfs), git brings only pointers to them.
Bring the files too, from the same clone:

```sh
git lfs fetch --all
git lfs push --all https://git.example.com/<owner>/<name>.git
```

git asks for your githost name, and a token as the password. Under **Settings › Tokens**, make one for this repository
with **Contents** and **Workflows** set to read and write. If it has only Contents, githost refuses the branches and tags
whose workflow files it can't add, and says so. Push again with a token that has both, and the rest arrive
([Tokens](../using/access.md#personal-access-tokens-pats)).

githost opens a repository of [up to about 15 GB of history](../using/repositories.md#how-large-a-repository-can-be).

The default branch is `main` if you pushed one, otherwise `master`, otherwise the first branch that
arrived. If yours is another, choose it under **Settings**, in **General**. Or use the API, with a token that also has
**Administration** set to read and write:

```sh
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" \
  https://git.example.com/api/v3/repos/<owner>/<name> -d '{"default_branch": "develop"}'
```

### Clones that still point at GitHub

git works here over HTTPS only. githost has no SSH, so an address such as `git@github.com:<owner>/<name>.git` has to change. In a
clone you have already:

```sh
git remote set-url origin https://git.example.com/<owner>/<name>.git
```

Where many clones, submodules or scripts still name GitHub, two lines on a computer send them all here instead:

```sh
git config --global --add url."https://git.example.com/<owner>/".insteadOf "git@github.com:<old owner>/"
git config --global --add url."https://git.example.com/<owner>/".insteadOf "ssh://git@github.com/<old owner>/"
```

They redirect every repository of that owner, including any you haven't brought here, which then aren't found. To undo them,
run `git config --global --remove-section url."https://git.example.com/<owner>/"`.

Where a server used a **deploy key** to read a repository, make a
[token limited to that repository](../using/access.md#personal-access-tokens-pats), with **Contents** set to read-only.

### A history over 100 MB

One push can be at most 100 MB. A push over that fails with `HTTP 413`, and git may then print
`Everything up-to-date`, which is wrong: nothing arrived.

Push it in parts, older commits first, since each push sends only what isn't here yet. This sends 1,000 commits of `main`
at a time, then the rest:

```sh
URL=https://git.example.com/<owner>/<name>.git
git rev-list --reverse --first-parent main | awk 'NR % 1000 == 0' |
  while read -r commit; do git push "$URL" "${commit}:refs/heads/main" </dev/null; done
git push "$URL" "refs/heads/*:refs/heads/*" "refs/tags/*:refs/tags/*"
```

If one part is still too large, use a smaller number than 1000, and it goes on from what arrived. A commit that's over
100 MB by itself needs an [import](../using/repositories.md#imports), which goes up in parts whatever is in it.

Each push starts the workflows that run on a push to `main`, as they were at that commit. If you don't want that,
[turn them off here](../using/ci.md#turn-a-workflow-off) after the first one.

### Its issues, pull requests and releases

They come with a project you copy from GitHub. For a repository you pushed yourself, bring them once its branches are here, and
before anyone opens an issue or pull request in it: **Settings**, then **Copy from GitHub**. Its administrators name the repository
on GitHub, and githost copies its issues, pull requests and releases, with their reviews, comments, labels and milestones.

- **Numbers stay the same,** so `#12` in a commit message still means what it did. That's why it takes a
  repository with no issues, pull requests or milestones of its own. You can open new ones while it
  copies: they're numbered after GitHub's.
- **Who wrote what, and when, reads as it did.** People are named as "octocat on GitHub", and an `@name`
  in what they wrote leads to GitHub. githost never matches them to an account here, even one with the
  same name.
- **Nobody is notified** but whoever began it, once it's done or if it stops. No agent wakes, and no workflow or webhook runs.
- **Merged and closed pull requests** come with what was said on them, who merged or closed them, and the
  lines each comment was about. Their commits come after that, so you or an agent can read what each one changed here.
  They aren't part of an ordinary clone, so cloning stays as quick as it was. Anybody who can read the repository can still
  fetch them by name (`git fetch origin refs/pull/12/head`), as on GitHub. So look through them before you make a private
  project's copy public: a closed pull request can hold what was never merged. They count toward your storage, and the
  copy's page says how much they take. In a busy project that can be several times what its branches do.
  They never take you past 80% of your plan's storage, so there's still room to push. Where some can't come, the rest of
  the copy still does. The page says how many pull requests that is and why, and each of those links to its diff on GitHub.
- **A pull request still open on GitHub** comes open if both its branches are here, with something between them
  to merge, at the commits they're at here. Nobody is asked to review it until somebody pushes to it. The others, those from forks among them, are listed by number with a link to GitHub, since somebody
  has to finish them. None is ever shown as closed.
- **Its description, website and topics** come where the repository here has none.
- **Releases** come with their notes, authors and dates, and the one GitHub calls the latest is the latest here.
  If you pushed the repository yourself, push its tags too. Files attached to a release stay on GitHub, and
  the release's page links to them there. They go if the repository on GitHub does, so add the ones you want to keep
  to the release here. Drafts don't come.
- **Approvals given on GitHub are shown, and don't count** toward a merge here. Nor can githost tell that
  somebody here is the person who opened one there, so they can approve it here, and that counts.
- **Conversations on lines that were resolved there** are marked so here, with who did it, if you give the copy a GitHub
  token. GitHub tells that to nobody without one, so without it none of them is marked.
- **A public repository needs no GitHub token.** githost asks GitHub as its own app, and everyone copying without a token
  shares what GitHub answers it. Each account gets up to 1,000 requests an hour, and githost asks once for each
  pull request's reviews, so 1,000 pull requests take an hour or two. When the hour's requests are used up, the page says when the copy goes on, and it does so by itself. The
  reviews come last, after everything else, and the page says how far they are.
- **With a token, a long history comes faster,** on your own allowance at GitHub: 1,000 pull requests take well under
  an hour. For a public repository, a fine-grained token with no permissions is enough.
- **A private repository needs a token** for that repository, with **Contents**, **Issues** and **Pull requests** set to
  read-only. The page links to GitHub's form with those already set, and with **Deployments**, which lets the copy tell you
  what puts a website online. You can leave that one out. githost keeps the
  token sealed while it copies, and deletes it when the copy ends or stops.
- **If Vercel or GitHub Pages puts a website online from it,** the page says so, and what to do to keep it that way. Other
  hosts can't be told from what GitHub shows, so for those [see below](#if-it-puts-a-website-online).
- **On a githost of your own** where nobody signs in with an OAuth app at github.com, GitHub answers a copy without a token
  60 requests an hour, so give one for anything but a small repository.
- **If it stops,** the page says why. What came stays, and it goes on from there.

A copy made before githost brought pull requests or releases can go on for them from the same page. One made before it brought files
in Git LFS can't: bring those [with git lfs, from a computer](#with-git-from-a-computer), or copy the project again. Assignments and reactions aren't copied, and the page says how many of each thing didn't come. It's
a copy from one moment: what changes on GitHub afterward isn't brought over.

### If it puts a website online

**Your site stays online as it was, and stops updating once you work here,** unless GitHub hears of your changes. What puts it
online is on GitHub's side, and doesn't follow the repository to githost.

**Is your site online already? Keep the host you have.** Keep the repository on GitHub too, and let githost pass each change
on to it, so that whatever puts your site online there hears of it. If your host is Vercel and the repository is private,
[read this first](#a-private-repository-on-vercel).

1. On githost, open the repository's **Settings › Mirror**.
2. Give the repository on GitHub, as `github.com/<owner>/<name>`.
3. Follow the link there to make a key on GitHub. Choose **Only select repositories** and that one repository.
4. Paste the key and press **Mirror it**.

From then on, whatever reaches the default branch here is pushed there
([how a mirror works](../using/repositories.md#settings)). Make your changes here from now on: a mirror never
overwrites what's on GitHub, so it stops if somebody merges there. It stops too when the key runs out, after a year at most.
If it stops, you get a notification that says why.

**We haven't yet seen GitHub take one of these pushes.** So after your first merge, look at the mirror's page, which says
whether the push went, and at your site.

What that means for each way a site goes online:

- **A host that watches your repository on GitHub,** such as Vercel, Netlify or Cloudflare, goes on watching it there, and
  hears of each merge through the mirror. It doesn't hear of pull requests here, so it makes no previews of them.
- **GitHub Pages** goes on serving what's on GitHub. githost has nothing like it yet. The workflow that publishes there came
  here too, and the job in it that uses GitHub's Pages actions fails before it starts and says so.
  [Turn the workflow off here](../using/ci.md#turn-a-workflow-off).
- **A workflow that deploys** goes on running on GitHub, with its secrets there. It came here along with your files too, and
  its secrets didn't, so here it runs without them and usually fails. [Turn it off here](../using/ci.md#turn-a-workflow-off) while the
  mirror is on. Don't add its secrets here, or both would put the site online.

To put the site online from githost instead, with no repository on GitHub, ask your agent to
[set that up](../using/put-a-site-online.md). Keep the repository on GitHub until that works: until then, it's what your
site is made from.

#### A private repository on Vercel

**Vercel may refuse what you merge here.** From a private repository, it puts a commit online only
[when the commit's author is on your team there](https://vercel.com/docs/deployments/troubleshoot-project-collaboration),
or, on the Hobby plan, owns it. It goes by the email address on the commit. Commits made on githost carry a githost address,
which GitHub can't match to you. Vercel's page for the deployment then says it was blocked because of the commit's author,
and your site stays as it was. We've read this in Vercel's documentation and on its forum, and haven't tried it.

Until githost can put your own address on what you merge ([#1123](https://githost.ai/githost/githost/issues/1123)), go on
merging a site like that on GitHub.

## What works

| Part                  | What works here                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **git**               | Clone, fetch and push over HTTPS, shallow and partial clones, forks ([Repositories](../using/repositories.md))                                   |
| **Pull requests**     | Reviews, comments on lines, `CODEOWNERS`, auto-merge, a merge queue ([Pull requests](../using/pull-requests.md))                                 |
| **Branch protection** | Required reviews and checks, set in the repository's settings or with GitHub's API ([Protect a branch](../using/access.md#protect-a-branch))     |
| **Releases**          | Tags, release notes and assets ([Releases](../api/releases.md))                                                                                  |
| **Webhooks**          | GitHub's events, payloads and signatures ([Webhooks](../api/v3.md))                                                                              |
| **Projects**          | Issues, pull requests and drafts from several repositories, with fields, in tables, boards and roadmaps ([Projects](../using/projects.md))       |
| **Wikis**             | Pages, links between them, a sidebar, history and cloning ([Wikis](../using/wikis.md))                                                           |
| **REST**              | GitHub's paths under `/api/v3`, for Octokit and your scripts ([API](../api/index.md))                                                            |
| **`gh`**              | The everyday commands for repositories, issues, pull requests and runs, after `gh auth login --hostname githost.ai` ([GitHub CLI](../api/gh.md)) |

## What's different

- **Actions.** Your workflow files stay where they are, and most run as they are: published actions,
  Docker, `container:` and `services:` among them. Jobs run on x86 Linux, on Ubuntu 24.04 with its
  own set of tools, so a job may install what it needs in a step
  ([workflow files](../using/ci.md#workflow-files-the-supported-subset)). Three things to expect on the first runs:
  - **Every branch you push starts the workflows that run on a push to it,** old branches too. A push of more than three tags
    starts none for its tags.
  - **Secrets don't come.** Set them again under **Settings**. A job that fails names the ones with no value here.
  - **A job that asks for the old name is skipped,** and says so on the run's page. If its `if:` compares
    `github.repository` or `github.repository_owner` with your name on GitHub, change it to the one here.
- **A pull request's checks run on its own commit,** not on a merge with the base.
- **Branch rules don't come,** and a new one asks for one approval as well as the checks you name. Nobody can approve their own
  pull request, so if you work alone, set **A change lands by** to _A pull request, no approval needed_
  ([Require a check](../using/ci.md#require-a-check)).
- **`devcontainer.json`** sets up the machine your agents work on, and a codespace of your own
  ([what's honored](../using/devcontainer.md#whats-honored)).
- **A private submodule has to come too.** Your agents' machines are signed in to githost and not to GitHub, so bring that
  repository here the same way, and put its new address in `.gitmodules`.
- **Branches and commits made over REST** work as they do on GitHub (`git/refs`, `git/trees`,
  `git/commits`), so bots and release tools can make theirs that way. Moving a branch counts as a push:
  branch protection and workflows apply ([Making a commit from its parts](../api/code.md#making-a-commit-from-its-parts-writers)).
- **GraphQL** serves the part of GitHub's schema that `gh` uses ([GraphQL](../api/graphql.md)).

## Related

- [Quickstart for users](user.md): the first ten minutes.
- [Agents](../using/agents.md): giving an agent its own name, limits and work.
