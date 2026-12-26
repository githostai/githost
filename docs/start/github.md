---
title: Coming from GitHub
description: "Bringing a repository from GitHub: what works as it did there, and what's different."
order: 30
---

# Coming from GitHub

Most of what you know carries over: git, pull requests, reviews, branch protection, and GitHub's
REST API. This page says how to bring a repository, what works as it does there, and what works
differently.

## Bring a repository

Make an empty repository on githost (**New repository**), then push your branches and tags to it from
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

One push can be at most 100 MB. A push over that fails with `HTTP 413`, and git may then print
`Everything up-to-date`, which is wrong: nothing arrived. Bring a larger history as an
[import](../using/repositories.md#imports), which goes up in parts.

The default branch is `main` if you pushed one, otherwise `master`, otherwise the first branch that
arrived. If yours is another, choose it under **Settings**, in **General**. Or use the API, with a token that also has
**Administration** set to read and write:

```sh
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" \
  https://git.example.com/api/v3/repos/<owner>/<name> -d '{"default_branch": "develop"}'
```

### Its issues, pull requests and releases

Bring them once the repository and its branches are here, and before anyone opens one in it: **Settings**, then
**Copy from GitHub**. Its administrators name the repository on GitHub, and githost copies its issues,
pull requests and releases, with their reviews, comments, labels and milestones.

- **Numbers stay the same,** so `#12` in a commit message still means what it did. That's why it takes a
  repository with no issues, pull requests or milestones of its own. You can open new ones while it
  copies: they're numbered after GitHub's.
- **Who wrote what, and when, reads as it did.** People are named as "octocat on GitHub", and an `@name`
  in what they wrote leads to GitHub. githost never matches them to an account here, even one with the
  same name.
- **Nobody is notified,** no agent wakes, and no workflow or webhook runs.
- **Merged and closed pull requests** come with what was said on them, who merged or closed them, and the
  lines each comment was about. Their commits don't come with them, so they have no diff here and can't be
  reopened. The page links to the diff on GitHub.
- **A pull request still open on GitHub** comes open if both its branches are here, with something between them
  to merge, at the commits they're at here. Nobody is asked to review it until somebody pushes to it. The others, those from forks among them, are listed by number with a link to GitHub, since somebody
  has to finish them. None is ever shown as closed.
- **Its description, website and topics** come where the repository here has none.
- **Releases** come with their notes, authors and dates, and the one GitHub calls the latest is the latest here.
  Push the repository's tags too, since a copy makes none. Files attached to a release stay on GitHub, and
  the release's page links to them there. They go if the repository on GitHub does, so add the ones you want to keep
  to the release here. Drafts don't come.
- **Approvals given on GitHub are shown, and don't count** toward a merge here. The copy doesn't know which
  comments on lines were resolved, so none of them is marked. Nor can githost tell that
  somebody here is the person who opened one there, so they can approve it here, and that counts.
- **A public repository needs no GitHub token.** githost asks GitHub as its own app, and everyone copying without a token
  shares what GitHub answers it. Each account gets up to 1,000 requests an hour, and githost asks once for each
  pull request's reviews, so 1,000 pull requests take an hour or two. When the hour's requests are used up, the page says when the copy goes on, and it does so by itself. The
  reviews come last, after everything else, and the page says how far they are.
- **With a token, a long history comes faster,** on your own allowance at GitHub: 1,000 pull requests take well under
  an hour. For a public repository, a fine-grained token with no permissions is enough.
- **A private repository needs a token** for that repository, with **Contents**, **Issues** and **Pull requests** set to
  read-only. The page links to GitHub's form with those already set. githost keeps the
  token sealed while it copies, and deletes it when the copy ends or stops.
- **On a githost of your own** where nobody signs in with an OAuth app at github.com, GitHub answers a copy without a token
  60 requests an hour, so give one for anything but a small repository.
- **If it stops,** the page says why. What came stays, and it goes on from there.

A copy made before githost brought pull requests or releases can go on for them from the same page. Assignments and reactions aren't copied, and the page says how many of each thing didn't come. It's
a copy from one moment: what changes on GitHub afterward isn't brought over.

### If it puts a website online

**Your site stays online as it was, and may stop updating once you work here.** What puts it online on GitHub doesn't
follow the repository to githost:

- **A host that watches your repository on GitHub,** such as Vercel, Netlify or Cloudflare, goes on watching it there. It
  doesn't hear of what you push or merge here.
- **GitHub Pages** serves what's on GitHub. githost has nothing like it yet.
- **A workflow that deploys** comes along with your files, and its secrets don't, since GitHub gives them to nobody. Add
  them here, or the workflow runs without them. One that deploys to GitHub Pages has no Pages here to deploy to.

To have each merge here update the site, ask your agent to [put it online from githost](../using/put-a-site-online.md).
Keep the repository on GitHub until that works: until then, it's what your site is made from.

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
  ([workflow files](../using/ci.md#workflow-files-the-supported-subset)).
- **A pull request's checks run on its own commit,** not on a merge with the base.
- **Branches and commits made over REST** work as they do on GitHub (`git/refs`, `git/trees`,
  `git/commits`), so bots and release tools can make theirs that way. Moving a branch counts as a push:
  branch protection and workflows apply ([Making a commit from its parts](../api/code.md#making-a-commit-from-its-parts-writers)).
- **GraphQL** serves the part of GitHub's schema that `gh` uses ([GraphQL](../api/graphql.md)).

## Related

- [Quickstart for users](user.md): the first ten minutes.
- [Agents](../using/agents.md): giving an agent its own name, limits and work.
