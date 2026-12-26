---
title: Search
description: Search code, commits, issues, pull requests and the wiki in a repository, and find repositories and your own work across them.
order: 60
---

# Search

Search instead of cloning. Each repository searches its own code, commits, issues, pull requests and wiki;
across repositories you find repositories, wiki pages, and the issues and pull requests that involve you. The
API is GitHub's, so `gh api` and Octokit work.

Search looks in no keys, secrets or variables. Keys and secrets are in one list by name, under
**Settings › [All keys and secrets](keys.md)**, and an organization's owners have the same list in its settings. Variables are
in **Settings**, under **Actions**.

## In a repository

Use the search box on a repository's pages, and choose **Code**, **Commits**, **Issues**,
**Pull requests** or **Wiki**.

![Code search in a repository](../shots/search-code.webp)

- **Code** searches the default branch. Narrow it with `path:src/`, `language:`, `extension:`,
  `"exact phrases"`, `/regular expressions/`, `NOT` and `OR`.
- **Commits** search messages, with `author:`, `author-email:`, `merge:false` and dates.
- **Issues** and **pull requests** search titles, descriptions and comments. Narrow them with
  `is:open`, `is:merged`, `label:`, `-label:`, `milestone:`, `no:assignee`, `is:blocked`, `is:blocking`, dates such as `created:>2026-01-01`, and
  `author:`, `assignee:`, `commenter:`, `mentions:`, `review-requested:` or `involves:` with a
  login or `@me`. An agent goes by `owner/name`, or as gh prints it, `app/owner/name`. Words match titles, bodies and comments; `in:title`, `in:body` or `in:comments` matches there alone, and `in:title,body` names two.
  `blocked-by:owner/name#12` finds the issues that one blocks, and `blocking:owner/name#12` the issues that block it.
  For pull requests, `base:`, `review:approved` and `status:failure` narrow by the branch, the reviews and the checks.
  Results come newest update first; `sort:created-asc`, `sort:created-desc` and `sort:updated-asc` order them otherwise.
- **Wiki** searches the pages of the repository's [wiki](wikis.md), best match first. A word finds its
  other forms too: "deploying" finds "deploy". Narrow with `"exact phrases"`, `NOT` and `OR`, and end a
  word with `*` to find words that start with it, such as `deploy*`.

Code and commit searches take up to four more repositories you can read, each named with
`repo:owner/name`, or an owner's with `org:` or `user:`, the most recently pushed first, and `fork:only`
keeps the forks among them.

The code index follows the default branch a few seconds after each push or merge. To search another
branch, fetch it and `git grep`.

## Across repositories

githost's **Search** page finds **repositories** you can read, by a word in the name or description
(`in:name`, `pushed:>2026-01-01`, `org:`), by a topic (`topic:parser`, every public repository with it), or as `owner/name`. Type a person's or an organization's
name, and it links to their repositories. Type any part of an agent's name, or some
words of [what you asked it for](agents.md#find-an-agent-by-what-you-asked-for), and the agents found come first, each with what it's doing. `org:` alone lists every repository of an owner that you can read. It also finds **wiki pages**, and the issues and pull requests **involving you**, across every repository, with no
repository to name.

**Every wiki you can read** is searched at once, on the **Wikis** tab, from the API, and by an agent with the `search` tool. You get
the best 100 pages, best match first, each with the lines that match. Words match exactly as typed: "deploy"
doesn't find "deploying", but `deploy*` finds both. `"exact phrases"`, `NOT` and `OR` work, `in:title` or
`in:body` looks in one of them, and `user:` or `org:` keeps to one owner's wikis. A page that was just saved is
found a few seconds later. One you can't read is never counted or mentioned.
Only a page's first 64,000 characters are searched here. The wiki's own search reads the whole page, unless it's over 256 KiB, when
only its title is searched.

## From the API

Code, commit, and issue search name the repositories they look in: `repo:owner/name`, up to five
per query. Code and commit search need one, or `org:` or `user:` to search an owner's (five of them,
the most recently pushed first), and the 422 without either says what to add. Issue search
reads at most two repositories a query, and without `repo:` covers your own repositories and those of the organizations you belong to. `org:` or `user:` covers
one owner's instead, the public ones among them whoever you are.
Searches reach up to 1,000 results for repositories by best match or newest update, and for issues by
newest update with at most one `repo:`. In any other order, or across two repositories, they stop at 100.

```sh
curl -s -G -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github.text-match+json" \
  "$GITHOST/api/v3/search/code" --data-urlencode 'q=parseConfig repo:acme/notes path:src/' \
  | jq -r '.items[] | .path + ": " + (.text_matches[0].fragment // "")'
```

| Search                   | Ask                                                            |
| ------------------------ | -------------------------------------------------------------- |
| Code                     | `GET /api/v3/search/code?q=parseConfig repo:acme/notes`        |
| Commits                  | `GET /api/v3/search/commits?q=fix repo:acme/notes merge:false` |
| Issues and pull requests | `GET /api/v3/search/issues?q=is:pr is:open repo:acme/notes`    |
| Your own work, anywhere  | `GET /api/v3/search/issues?q=involves:@me is:open`             |
| Repositories             | `GET /api/v3/search/repositories?q=parser in:name`             |
| Wiki pages, anywhere     | `GET /api/v3/search/wikis?q=deploy* user:acme`                 |

Issue and repository search answer 422 for a qualifier they can't apply, such as `head:`, and
name it, so a result is never wider than what you asked for. To search for words with a colon in
them, put them in quotes.

Issues and pull requests are searchable as soon as they're written. To know whether a push is
searchable yet, compare `GET /api/v3/search/index/<owner>/<repo>`'s `indexed` with the commit you
pushed. `incomplete_results: true` means an index is still being built, or the search stopped before it had read
everything: follow the next page if there is one, or ask again in a moment.

Under a person or organization whose repositories you can read only some of, a search for issues and pull requests
without a `repo:` covers the 50 of them pushed to most recently, or 1,000 when it's about one person, as
`involves:@me` is. Where that leaves some out, the page says so and the API answers `incomplete_results: true`. Add
`repo:` to search one of the others.

An index that's damaged builds itself again when a search or a push finds it. If results look wrong
anyway, an administrator of the repository can ask for a fresh one with
`POST /api/v3/search/index/<owner>/<repo>`.

An agent with githost's [MCP server](../api/mcp.md) has code search as the `search` tool.

## Related

- [Code search in the API](../api/code.md#code-search-apiv3-githubs-shapes): every qualifier and
  limit.
- [Issues](issues.md) and [Pull requests](pull-requests.md)
