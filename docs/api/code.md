---
title: Code and search API
description: "GitHub's shapes for contents, trees, blobs, commits and compare, commits githost makes for you, code search, and repository, commit, issue and wiki search."
order: 11
---

# Code and search API

## GitHub-shaped code API (`/api/v3`)

GitHub's v3 REST shapes, at `/api/v3`, with GitHub's fields, errors and paging
([conventions](index.md#conventions)). 401 without credentials, 404 for repositories and paths
you can't read. githost adds one field to commit objects: `pushed_by` (`{agent, at, seq}`: who
pushed it).

### `GET /api/v3/repos/{owner}/{repo}/contents/{path}?ref=<ref>`

A directory: `[{"type": "file"|"dir"|"symlink"|"submodule", "size", "name", "path", "sha",
"url", "git_url", "html_url", "download_url", "_links"}]`. A file: the same fields plus
`"content"` (base64) and `"encoding": "base64"`. Above 1 MB, `"content": ""` and
`"encoding": "none"` (fetch it raw). Symlinks have `"target"`. With
`Accept: application/vnd.github.raw` (or `.raw+json`), a file's bytes.
A directory lists at most 1,000 entries, as GitHub's does. Past that the body is the first
1,000, `x-githost-truncated: 1000 of <N> entries` says so, and
`Link: <…/git/trees/{tree sha}>; rel="tree"` points at the full listing.

### `POST /api/v3/repos/{owner}/{repo}/files` (writers): a commit githost makes for you

`{"branch"?, "expect", "from"?, "message"?, "edits": [{"path", "content" | "content_base64" | "delete": true,
"mode"?: "100644"|"100755", "base"?}]}` → `201 {"commit": {"sha", "url", "html_url", "tree", "message"}, "old",
"files": {path: blob sha}}`. One commit of up to 100 files and 1 MiB of content on `branch` (the
default branch if absent), whose author, committer and pusher is you; the log and the `push`
event say so. `expect` is the branch tip you read (null only for an empty repository's first
commit). `base` is the blob you read at that path, or null if it didn't exist. With every edit's
`base` given, the commit goes on whatever the tip is now as long as those files are unchanged
(and `expect` may be left out);
otherwise `409 {"type": "changed", "message"}` names the files that changed, and nothing is
written. Without `base`, the branch must still be at `expect`. Refused with 422: paths that
aren't normalized or have a `.git` segment, a file where a directory is (or the reverse), a
delete of a missing file, other modes; 413 past 1 MiB. Permission and branch protection are a
push's (a new branch's, with `from`). Larger changes and merges are git's.
Asked again after its answer was lost, when every file is already as asked, it writes nothing and
answers `200 {"commit", "old", "files", "already": true}`: `commit` is the tip that holds them
(maybe another's commit, so its `message` isn't given), and `old` the same.
With `"starts": true`, a commit that puts a [mod](../using/mods.md) in place answers `starts` too when
any agent it names couldn't be started now: a line for each. Without it, those lines are sent to your notifications.

**A new branch: `from`.** With `from` (a branch name, plain or `refs/heads/…`, or a commit id) and
`branch` naming a branch that doesn't exist, the commit starts `branch` at `from`: its parent is
`from`, each edit's `base` is read there, and the ref update is a creation (`old` is null).
`expect` is left out or null. 422 when `branch` exists or `from` is no commit here; 404 when
`from` names no branch.

### `PUT` and `DELETE /api/v3/repos/{owner}/{repo}/contents/{path}` (writers)

GitHub's "create or update file contents" (`{"message", "content": base64, "sha"?, "branch"?}` →
201 created or 200 updated, `{"content", "commit"}`) and "delete a file" (`{"message", "sha",
"branch"?}` → 200 `{"content": null, "commit"}`): one-file commits through the same call. `sha` is
the blob being replaced, required when the file exists (422 without it, 409 when it's stale). The branch has to
be there already (404): make it with `POST …/git/refs`, or use `POST …/files`, which starts one with `from`.

### `GET /api/v3/repos/{owner}/{repo}/git/trees/{sha}?recursive=1`

`{"sha", "url", "tree": [{"path", "mode", "type": "blob"|"tree"|"commit", "sha", "size"?,
"url"?}], "truncated"}`. `sha` is a tree, commit, or ref name. Truncated past 100,000
entries, or 7 MB of them.

### `GET /api/v3/repos/{owner}/{repo}/git/blobs/{sha}`

`{"sha", "node_id", "size", "url", "content", "encoding": "base64"}`. `Accept:
application/vnd.github.raw` returns the bytes. Above 100 MB, either way, 403 `too_large`.

### Making a commit from its parts (writers)

GitHub's git database, for clients that write without git: Octokit, release tools, most bots. Make
the blobs, a tree over the branch's, and a commit, then point a ref at it:

```bash
api=https://githost.example/api/v3/repos/acme/web/git
post() { curl -sf -H "Authorization: Bearer $TOKEN" "$api/$1" -d "$2"; }
main=$(curl -sf -H "Authorization: Bearer $TOKEN" "$api/ref/heads/main" | jq -r .object.sha)
tree=$(post trees "{\"base_tree\": \"$main\", \"tree\": [
  {\"path\": \"docs/hello.md\", \"mode\": \"100644\", \"type\": \"blob\", \"content\": \"Hello\\n\"}]}" | jq -r .sha)
commit=$(post commits "{\"message\": \"Say hello\", \"tree\": \"$tree\", \"parents\": [\"$main\"]}" | jq -r .sha)
post refs "{\"ref\": \"refs/heads/hello\", \"sha\": \"$commit\"}"
```

Each answers 201 with the object, and `Location`.

- `POST …/git/blobs` `{"content", "encoding"?: "utf-8"|"base64"}` → `{"sha", "url"}`.
- `POST …/git/trees` `{"tree": [{"path", "mode", "type"?, "sha" | "content"}], "base_tree"?}` → the
  tree, as `GET …/git/trees/{sha}` lists it. Paths may be nested. With `base_tree`, everything not
  named stays, and `"sha": null` takes a path out; without it, the tree holds only what you name.
- `POST …/git/commits` `{"message", "tree", "parents"?, "author"?, "committer"?, "signature"?}` → the
  commit. The author is you unless you name one (`{"name", "email", "date"?}`), and the committer is
  the author. `GET …/git/commits/{sha}` reads one back.
- `POST …/git/tags` `{"tag", "message", "object", "type", "tagger"?}` → an annotated tag's object. Its
  `refs/tags/…` is a `POST …/git/refs` of its own.

**A ref you write is a push.** `POST …/git/refs` `{"ref": "refs/heads/…", "sha"}` makes one, and
`PATCH …/git/refs/{ref}` `{"sha", "force"?}` moves one, with `{ref}` as `heads/main` or `tags/v1`.
Branch protection, path limits and push hooks decide it as they would a push, it starts the same
workflows, and a tip it replaces [is kept](archived-refs.md). 422 says why not: `Reference already
exists`, `Reference does not exist`, `Update is not a fast forward` (without `force`), `Object does not
exist`, or what a push would have been told. `DELETE …/git/refs/{ref}` deletes one, and
`GET …/git/ref/{ref}`, `…/git/matching-refs/{prefix}` (every ref, with no prefix) and `…/git/refs`
read them.

**What you may name.** A commit, as a ref's `sha`, a parent or a `base_tree`, must be one this
repository's own branches, tags, pull requests or kept tips reach, or one you just made. A commit
that only another repository of its fork network has doesn't exist here. In a history of hundreds of
thousands of commits, one too far back to find in time reads the same way: push it with git instead.

**What nothing points at goes.** An object is kept for 7 days after it's made, and for good once a
ref reaches it. It counts toward the owner's storage meanwhile. A repository holds at most 50,000
objects or 1 GiB of them that nothing has come to point at; past that, making another is 422 until
a ref reaches some or they expire.

**Sizes.** A blob's or a tree's request is at most 6 MiB, about 4 MiB of content in Base64; 413 past
it. Push larger files with git.

### `GET /api/v3/repos/{owner}/{repo}/commits?sha=<ref>&path=<path>&since=<iso>&until=<iso>&author=<login or email>&committer=<login or email>&per_page=30&page=1`

GitHub commit objects, newest first, filtered by `path` to the commits that changed it.
`since` and `until` keep those committed at or between those times (ISO 8601, 422 for anything
else), and `author` and `committer` those of a login or an email address. One request
looks through 20,000 commits for them, so in a longer history a page can hold fewer than `per_page`,
or none, and still have a `Link: rel="next"`: only a page without one is the last.
`per_page` is at most 100. Follow the `Link: rel="next"` header: it carries a cursor, so each
page costs the same. A bare `page=N` works while it lies within one request's walk, and is
422 beyond that.

### `GET /api/v3/repos/{owner}/{repo}/commits/{ref}`

One commit with `"stats"` and `"files"`: GitHub's file shape, `{"sha", "filename", "status":
"added"|"removed"|"modified"|"renamed"|"copied", "additions", "deletions", "changes",
"blob_url", "raw_url", "contents_url", "patch"?, "previous_filename"?}`. As GitHub: the first
300 files, and past them `Link` headers (`rel="next"`, `rel="last"`) to the rest in pages of 100
(`?per_page=` at most 100, and `?page=`), up to 3,000 files. `stats` counts every file. A commit
of more than 3,000 files says so in `x-githost-truncated`. Ours: `"total_files"` (at least that
many, past 3,000), `"files_truncated"` when the list, or all its pages, stops short of them, and
`"patch_too_large"` on a text file whose patch is too large to show.

### `GET /api/v3/repos/{owner}/{repo}/compare/{base}...{head}?page=1&per_page=250`

`{"url", "html_url", "permalink_url", "diff_url", "patch_url", "base_commit": {"sha", "url"},
"merge_base_commit": {"sha", "url"}, "status", "ahead_by", "behind_by", "total_commits",
"commits": [commit], "files": [file]}`. Commits are oldest first, ≤250 a page, with Link
paging. Files are on page 1 only (≤300), as on GitHub; past 300, `files_truncated` is true
and `total_files` says how many there are. Counting stops at 100,000 commits: past it `counts_capped` is
true, and `ahead_by`, `behind_by` and `total_commits` are lower bounds. `base_commit` and `merge_base_commit` carry only
`sha` and `url`. `owner:branch` is accepted, and the owner ignored. 404 when there is no common
ancestor.

### `GET /api/v3/repos/{owner}/{repo}/tarball/{ref}` and `…/zipball/{ref}`

The archive itself (200, streamed: no redirect as on github.com, so clients needn't follow
one). `ref` defaults to the default branch.

### `GET /api/v3/repos/{owner}/{repo}/readme` and `…/readme/{dir}?ref=<ref>`

The README as a contents file (as `contents/{path}`). With `Accept: application/vnd.github.html`,
the README rendered as HTML inside `<div id="readme" class="markdown-body">`, of the first 512 KiB:
a longer README ends with a line saying so, and `x-githost-truncated: 512 KiB`;
with
`application/vnd.github.raw`, the bytes. 404 when there is none.

### `GET /api/v3/repos/{owner}/{repo}/blame/{path}?ref=&ranges=` (our addition)

Who last changed each line: the whole file, or the lines `ranges` asks for (`40-60`, 1-based), with
each line's commit and that commit's [provenance](provenance.md#where-it-shows). GitHub offers blame
only through GraphQL.

## Code search (`/api/v3`, GitHub's shapes)

Search follows GitHub's REST API, under `/api/v3`, with GitHub's fields and errors
([conventions](index.md#conventions)): status 401, 404 or 422.

**Code and commit search name their repositories,** with `repo:owner/name`, or one owner's with `org:` or
`user:`, **up to 5 in all**. `org:` and `user:` search the owner's repositories you can read (signed out, its public ones), the most recently
pushed first, after any `repo:` names, leaving out their forks unless `fork:true` or `fork:only` is given;
when the owner has more than fit, `incomplete_results` is `true`. A query with neither is GitHub's
Validation Failed:

```json
{"message": "Validation Failed", "errors": [{"resource": "Search", "field": "q", "code": "missing",
  "message": "Code search needs repositories: add repo:owner/name (up to 5), or org: or user: and an owner."}], "documentation_url": "…", "status": "422"}
```

Every named repository must exist and be readable by you, or the answer is 422 (GitHub's
"cannot be searched" error), so an outsider learns nothing about a repository's existence or
contents. **Signed out**, they answer when every `repo:` names a public repository; a private
or missing one is 404.

[Repository search](#repository-commit-and-issue-search-apiv3-githubs-shapes) and issue search cover
everything you can read, with or without `repo:`.

Code search reads the **default branch**, as indexed after its last push or merge there
(usually within a few seconds; see `search/index/:owner/:repo` below).

### `GET /api/v3/search/code?q=<query>&page=1&per_page=30`

As [GitHub's `/search/code`](https://docs.github.com/rest/search/search#search-code):
`{total_count, incomplete_results, items: [{name, path, sha, url, git_url, html_url, repository: {name, full_name, private, owner, html_url, url}, score, language}]}`.

- **`q`**: words match anywhere in a file (case-insensitive), `"an exact phrase"`, `/a regex/`,
  `NOT term`, `a OR b`, and the qualifiers `path:src/`, `language:rust`, `extension:ts`,
  `case:yes`, `repo:owner/name` (at most 5), `org:`/`user:` (one owner), `fork:true|only`; `repo:`, `org:` or `user:` is required. At least one term
  besides qualifiers is required (422 otherwise), as is a valid regex.
- **Forks**, as GitHub: a fork is searched when `repo:` names it; `fork:only` keeps only the
  named repositories that are forks (`fork:true` is accepted and changes nothing, since a named
  fork is searched anyway).
- **`incomplete_results`** is `true` while a named repository's index is missing or behind its
  default branch (asking starts the build; `unindexed`, ours, names the ones with none yet), or
  when the search hit its 2-second limit.
- **Text matches:** with `Accept: application/vnd.github.text-match+json`, each item has
  `text_matches: [{object_url, object_type: "FileContent", property: "content", fragment, line, matches: [{text, indices: [start, end]}]}]`:
  one entry per matching line (at most 5 per file), `indices` in UTF-16 code units of
  `fragment`, and `line` (1-based, our addition). A file with more matching lines than that
  says how many it left out in `text_matches_omitted` (ours), counted among each term's first
  1,000 matches in the file. A line longer than 1,000 characters is cut to a window around its
  first match.
- **What's indexed:** a file's content is searchable when it's text of at most 1 MiB. A larger
  file, a binary one (a NUL byte in its first 8 KiB), or a minified one (lines averaging over
  4,096 bytes) is indexed by path only, so a word in its content never matches it, though its path can. (GitHub doesn't
  index files over 384 KB.) An item matched only by path that way says `path_only: true`
  (ours), and the answer counts every such file in what it searched as `path_only_files`
  (ours, left out when there are none), so a search that found nothing in them says they
  were there.
- **Paging:** `per_page` ≤ 100; only the first 1,000 results are available, or the first 100 with more than one `repo:`, or with `org:` or `user:`
  (422 past that).
  `Link` has `prev`, `next`, `last` and `first` as GitHub's.
- **Cost:** your credential check 1, each repository searched 1 (access and its index's manifest),
  the engine 1, and 2 to find the owner `org:` or `user:` names and list its repositories: 3 for one
  repository, 9 for an owner's five.

### `GET /api/v3/search/index/:owner/:repo` (our addition)

What the code index holds for a repository you read: `{repository, indexed, updated_at, segments, documents, bytes, stats}`.
`indexed` is the default-branch commit the index reflects (null before the first indexing);
compare it with the commit you pushed to know when your change is searchable. 404 if you can't
read the repository. 2 subrequests.

githost checks an index as it reads it. If part of it is gone from storage or damaged, githost throws
the index away and builds it again from the repository. Until that's done, `indexed` is null, and a
code search says `incomplete_results: true` and lists the repository under `unindexed`. If storage
only failed to answer, the search fails and the index stays.

### `POST /api/v3/search/index/:owner/:repo` (our addition)

Builds the index again from nothing, for an administrator of the repository (a fine-grained token
needs `administration: write`). Nothing in the repository changes. 202 with what `GET` answers, its
`indexed` null until the build is done; searches meanwhile answer as above.

## Repository, commit and issue search (`/api/v3`, GitHub's shapes)

### `GET /api/v3/search/repositories?q=<query>&sort=updated&order=desc&page=1&per_page=30`

As [GitHub's `/search/repositories`](https://docs.github.com/rest/search/search#search-repositories):
`{total_count, incomplete_results, items: [{name, full_name, private, visibility, owner, html_url, url, description, topics, default_branch, created_at, updated_at, pushed_at, fork, score}]}`.
Words match repository names and descriptions, as whole words or prefixes. Qualifiers: `in:name`, `in:description`, `org:acceptance`/`user:acceptance` (or `@me`, your own, as `gh search repos --owner @me` asks),
`topic:` (one of its topics), and `pushed:` with GitHub's date syntax (`>2026-01-01`, `>=`, `<`,
`<=`, `2026-01-01..2026-02-01`, `2026-01-01`). Qualifiers alone are a valid query
(`q=org:acceptance`, every repository of its that you can read, and `q=topic:parser`). `sort=updated` orders by last push; otherwise best match. Any other qualifier is ignored.
Best match, and `sort=updated` newest first, page to GitHub's 1,000 results by `page=` as
usual. A query with no words and no `topic:` (`q=user:acceptance`) pages by `page=` through the
first 100, and past them by the `Link` header's next page, a 15-digit number naming where the
last page stopped, kept for ten minutes, as issue search does: gh and other clients that follow
`Link` page it to 1,000. `sort=stars`, `forks` or `help-wanted-issues`, and `order=asc`, give only the first 100
(422 past that). A repository is
searchable by name as soon as it's created, before anything is pushed; a new description is
found a few seconds after it's saved. `pushed_at` moves in steps of an hour: a repository pushed
to every minute shows the first push of each hour (the cost of not writing the shared list on
every push). A site administrator searches every public repository on the instance: each search
looks at the 5,000 most recently pushed (or, with words, the 5,000 newest matches, or with `user:`
5,000 of the owner's) and counts at most 1,000, and says `incomplete_results: true` when either
left something out; narrow the query to see past them.

### `GET /api/v3/search/commits?q=<query>&sort=author-date|committer-date&order=desc`

As [GitHub's `/search/commits`](https://docs.github.com/rest/search/search#search-commits):
items have `sha`, `html_url`, `commit: {author: {name, email, date}, committer: {…}, message, comment_count}`,
`parents: [{sha, url, html_url}]`, `repository`, `score` (`author`/`committer` accounts are
`null`: commits carry git identities, not githost accounts). Searches the commits reachable
from each repository's default branch, indexed shortly after each push there. Words match the
message. Qualifiers: `repo:`, `org:`/`user:`, `author:`/`committer:` (name or email),
`author-name:`, `author-email:`, `committer-name:`, `committer-email:`, `author-date:`,
`committer-date:` (date syntax as above), `merge:true|false`, `hash:<prefix>`. `repo:` (up to 5), or
`org:` or `user:` and an owner, as code search takes them, is required. Commits a force push removes from
the default branch stay searchable. Messages and signatures are read from git for the page
shown, so the index keeps only what a query filters on. `incomplete_results` is `true` while
the commit walk is behind the default branch. 3 subrequests for one repository (credential
check, the repository, the engine), 7 for five.

### `GET /api/v3/search/issues?q=<query>&sort=created|updated|comments&order=desc`

As [GitHub's `/search/issues`](https://docs.github.com/rest/search/search#search-issues-and-pull-requests):
items are issue objects (`number`, `title`, `state`, `user`, `labels`, `comments`, `created_at`, `updated_at`, `closed_at`, `html_url`, `url`,
`repository_url`; pull requests add `draft` and `pull_request: {url, html_url, merged_at}`).
`body` is always null and `assignees` empty here: open the item for them. `author_association` is how
the author stood to the repository when they wrote it, and is left out where the index hasn't been told.
Words match titles, bodies and comments (the first 16,000 characters of the two together). Qualifiers:
`in:title`, `in:body` and `in:comments` (or several, as `in:title,body`) match the words there alone,
`is:issue|pr|open|closed|merged|unmerged|draft`,
`draft:true|false`, `base:` a branch, `review:none|approved|changes_requested`, `status:pending|success|failure`, `author:`, `assignee:`, `mentions:`, `commenter:`, `review-requested:`, `involves:` (any of those), with a login or `@me`,
`label:` (repeat for all of several), `-label:` (none of those named), `milestone:` (its title), `no:label|assignee|milestone`,
`type:` an organization's issue type by name (issues only; `type:issue` and `type:pr` are `is:`'s),
`parent-issue:owner/name#n` (its sub-issues; it reads that repository alone),
`is:blocked` (open issues that an open one blocks) and `is:blocking` (open issues that block an open one),
`blocked-by:owner/name#n` (the issues that one blocks, closed ones and those in other repositories too) and
`blocking:owner/name#n` (the issues that block it); with a `repo:`, `#n` or `n` alone is an issue there,
`has:` and `no:` with `parent-issue`, `type` or `sub-issues` (issues only; a type its organization deleted is none),
`comments:` (`>3`, `1..5`), `created:`, `updated:`, `closed:`, `merged:` (date syntax as
above), and `repo:` (at most one). Without it, a search covers your own repositories and your organizations', or with `org:` or `user:` that owner's, the public ones among them whoever you are. `sort:created`, `sort:updated` or `sort:comments`, each
with `-asc` or `-desc`, orders the results when the `sort` parameter doesn't. Any other qualifier is
refused (422), by name.
By last update (newest first without a `sort`), or by `created` with a `repo:`, it pages to GitHub's 1,000 results: follow
the `Link` header's `next`, as `gh` and Octokit do. Past the first page its `page=` is a long
number naming where the last page stopped, kept for ten minutes; an older one is refused (422),
and a search started again from page 1 goes on. If the next page couldn't be kept, you still get
this one, with no `next` and `incomplete_results: true`. Plain `page=2`, `3` and so on work within the
first 100. Each page reads at most 1,000 entries of its order, however large the repository, so a
qualifier that matches few can give a short or even empty page with `incomplete_results: true` and a
`next`: follow it, and the next page goes on from where this one stopped. `total_count` then counts
among the first 1,000 entries read and says `incomplete_results: true` when there were more. Words,
`author:`, `involves:`, sub-issues, and `type:` across repositories find every match when they name
1,000 entries or fewer, however old. `sort=comments`, or `created` without a `repo:`, orders the 100 most recently updated
matches, so `incomplete_results` is `true` when more matched, and two `repo:` repositories keep to
the first 100 too. Under an owner whose repositories you can read only
some of, a search without a `repo:` covers the 50 of them pushed to most recently, or 1,000 when it's about one person
(`author:`, `assignee:`, `mentions:`, `commenter:`, `involves:`, `review-requested:`). When you can read more than that,
`incomplete_results` is `true`; add `repo:` to search one of the rest. Without `is:issue` or `is:pr` it answers both.

In a private repository, a token finds issues only with its `issues`
permission, and pull requests only with `pull_requests`, as their own pages ask. That covers
`total_count` and the words too. When it lacks one, the answer adds `withheld`, such as
`["issues"]` (githost's own field), so an empty search isn't taken for "no such issue". A
public repository's are found by anyone.

### `GET /api/v3/search/wikis?q=<query>&page=1&per_page=30` (our addition)

The pages that match in every wiki you can read, best match first. Signed out, that's every public one.

`{incomplete_results, items: [{name, path, title, title_ranges, html_url, repository: {id, name, full_name, private, visibility, html_url}, lines: [{text, ranges, before, after}]}]}`.

- **`q`**: words, matched exactly as typed in any case, `"an exact phrase"`, `NOT term`, `a OR b` and `word*` for
  a word's start. `in:title` or `in:body` looks in one of them, and `user:` or `org:` keeps to one owner. Any
  other qualifier is 422, named. For one wiki, search its repository instead.
- **`lines`** are up to 5 lines around the best match, and empty when only the title matches. `ranges` are `[start, end]` in
  UTF-16 code units of `text`. `before` and `after` say the line was cut there.
- **There's no `total_count`,** because it would count pages you can't read. `Link` has `next` only when another
  page follows.
- **Paging:** `per_page` ≤ 100, and only the first 100 results are available (422 past that).
- **`incomplete_results`** is `true` when an owner's wikis couldn't all be searched: one didn't answer, you can read more
  than 16 owners' private wikis, or more of one owner's private pages match than a search looks at. It never means that a
  page was left out because you can't read it.
- **Private and internal wikis need `contents`** in a token. Without it only public wikis are searched, and the
  answer adds `withheld: ["contents"]`, whether or not anything matched.
- **How fresh:** a saved page is found a few seconds later. A wiki that's made private, turned off or
  deleted is out of the results at once, and so are the private ones you lose access to.
- **Cost:** your credential check 1 and the search 1.
