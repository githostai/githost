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

git asks for your githost name, and a token as the password ([Tokens](../using/access.md#personal-access-tokens-pats)).
One push can be at most 100 MB. A push over that fails with `HTTP 413`, and git may then print
`Everything up-to-date`, which is wrong: nothing arrived. Bring a larger history as an
[import](../using/repositories.md#imports), which goes up in parts.

The default branch is `main` if you pushed one, otherwise `master`, otherwise the first branch that
arrived. If yours is another, say so:

```sh
curl -s -X PATCH -H "Authorization: Bearer $TOKEN" \
  https://git.example.com/api/v3/repos/<owner>/<name> -d '{"default_branch": "develop"}'
```

### Its issues

Bring the issues once the repository is here, and before anyone opens one in it: **Settings**, then
**Copy from GitHub**. Its administrators name the repository on GitHub, and githost copies its issues,
their comments, labels and milestones.

- **Numbers stay the same,** so `#12` in a commit message still means what it did. That's why it takes a
  repository with no issues, pull requests or milestones of its own. You can open new issues while it
  copies: they're numbered after GitHub's.
- **Who wrote what, and when, reads as it did.** People are named as "octocat on GitHub", and an `@name`
  in what they wrote leads to GitHub. githost never matches them to an account here, even one with the
  same name.
- **Nobody is notified,** no agent wakes, and no workflow or webhook runs.
- **A public repository needs no token.** GitHub then answers 60 requests an hour, enough for about 4,000
  issues and comments. A larger one waits and goes on by itself, or give a token to have it done at once.
  A private repository takes a fine-grained token for that repository with **Issues** set to read-only.
  githost keeps the token sealed while it copies, and deletes it when the copy ends or stops.
- **If it stops,** the page says why. What came stays, and it goes on from there.

Pull requests, their reviews and releases don't come yet. The numbers of the pull requests are kept for
them. Assignments and reactions aren't copied, and the page says how many of each thing didn't come. It's
a copy from one moment: what changes on GitHub afterward isn't brought over.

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
