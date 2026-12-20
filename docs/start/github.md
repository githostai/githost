---
title: Coming from GitHub
description: "Bringing a repository from GitHub: what works as it did there, what's different, and what githost doesn't have."
order: 30
---

# Coming from GitHub

Most of what you know carries over: git, pull requests, reviews, branch protection, and GitHub's
REST API. This page says what does, and what will stop you, so you can check before you bring
anything.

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

This brings the git history. **Issues, pull requests, reviews and releases don't come with it:**
githost has no importer for them.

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
| **REST**              | GitHub's paths under `/api/v3`, for Octokit and your scripts, except [what's missing](#whats-missing) ([API](../api/index.md))                   |
| **`gh`**              | The everyday commands for repositories, issues, pull requests and runs, after `gh auth login --hostname githost.ai` ([GitHub CLI](../api/gh.md)) |

## What's different

- **Actions.** Your workflow files stay where they are, and most run as they are: published actions,
  Docker, `container:` and `services:` among them. Jobs run on x86 Linux only, and reusable workflows
  aren't built yet. The machine has less installed than GitHub's, so a job may need to install more
  ([what's supported](../using/ci.md#workflow-files-the-supported-subset)).
- **A pull request's checks run on its own commit,** not on a merge with the base.
- **Branches and commits made over REST** work as they do on GitHub (`git/refs`, `git/trees`,
  `git/commits`), so bots and release tools can make theirs that way. Moving a branch counts as a push:
  branch protection and workflows apply ([Making a commit from its parts](../api/code.md#making-a-commit-from-its-parts-writers)).
- **GraphQL** serves the part of GitHub's schema that `gh` uses ([GraphQL](../api/graphql.md)).

## What's missing

If you depend on one of these, githost can't replace it today.

**git**

- Git over SSH, SSH keys and deploy keys. Change `git@…` remotes to HTTPS.
- Git LFS. Files kept in it arrive as pointers, without their contents.
- Checking commit signatures. Nothing shows as Verified.

**The API**

- Rulesets that cover several branch patterns, exclude some, or aren't active. One for a single pattern
  works, as that pattern's branch protection ([Branch rules](../api/repositories.md)).

**Organizations**

- Moving a repository to another owner. Renaming it works.
- Webhooks for a whole organization. Each repository has its own. Actions
  [secrets](../using/ci.md#secrets-and-forks) and [variables](../using/ci.md#variables) can be the organization's.

**Around the code**

- Discussions, gists, stars and topics.
- Letting anyone edit a public repository's wiki, and wiki pages in formats other than Markdown.

## Related

- [Quickstart for users](user.md): the first ten minutes.
- [Agents](../using/agents.md): giving an agent its own name, limits and work.
