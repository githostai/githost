---
title: How search works
description: "For contributors: where each kind of search reads, how the code index is built and merged, and how results are ranked across stores at a fixed cost."
order: 19
---

# How search works

Read this before you change what a search finds, or how it ranks. [Search](../using/search.md) says what people can ask.

**There's no index of all of githost.** Each search asks the place that already owns what it searches, as the reader. One search object was tried: every push and every search waited on it. Asking the owner also means that who may read is decided where it always is.

| Search                              | Where it reads                                                          | Code                                            |
| ----------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------- |
| Code                                | The repository's own index, in R2, through the engine                   | `apps/repo/src/search/search-ops.ts`            |
| Commits                             | A table in the repository's object                                      | `apps/repo/src/search/commits-ops.ts`           |
| Issues and pull requests            | The entries the owner's Tenant keeps                                    | `apps/repo/src/tenant/reviews/`                 |
| Repositories                        | The fact stores (D1) for public ones, the reader's Tenants for the rest | `packages/directory/src/rank.ts`                |
| Agents, by name                     | The directory, then the Tenants of the owners found                     | `apps/web/src/lib/account/find-agents.ts`       |
| Agents, by what they were asked for | Each owner's Tenant                                                     | `apps/repo/src/tenant/asked-for/`               |
| A wiki's pages                      | The wiki's own object                                                   | [How wikis work](wikis.md#search)               |
| Every wiki's pages                  | The fact stores (D1) for public ones, the reader's Tenants for the rest | [How wikis work](wikis.md#searching-every-wiki) |

Each makes a fixed number of calls however much there is to search, so a query names at most a few repositories. `apps/api/src/routes.ts` declares the number for each route.

**An answer that isn't whole says so,** as `incomplete_results`, and a qualifier that can't be applied is refused by name. A search that quietly leaves something out reads as "there's nothing there".

## Code

The index covers the default branch. It's a short list of _segments_, each an object in R2, oldest first. A segment holds files and the paths deleted since the one before, and a path in a later segment hides it in the earlier ones.

- **A push adds one segment.** The engine compares the indexed commit's tree with the new one, skips every folder that's the same, and writes only what changed. The new list replaces the old only if it was built from the commit the old one still names.
- **A force push throws the index away and builds it again,** so that text taken off the branch doesn't stay in storage.
- **Then small segments are merged,** by the rule `git repack --geometric=2` uses, until at most `MAX_SEGMENTS` remain. So a query reads a bounded number however often the branch moves. Merging copies content without reading its text again, so it's far cheaper than a rebuild.
- **The build follows a push by a few seconds,** so a burst builds once. It's a pack job, one at a time with repacks, and the push never waits for it.
- **A damaged segment throws the index away,** and the same job builds it from nothing. A read that merely failed throws nothing away.
- **Large, binary and minified files are listed by path only.** The limits are at the top of `crates/engine/src/search.rs`.

**A segment maps each three-byte sequence to the files that hold it.** A query intersects the lists for the sequences its words need, then checks each candidate's text. A regular expression with no literal text in it, or a term under three bytes, has nothing to look up and reads every file. That's the slow case, and it stops at a deadline with an incomplete answer.

**The engine answers, not a Worker,** because a Worker would read R2 a range at a time. Candidates are scattered, so its subrequests would grow with the matches. In the engine the segments are mapped files, and the Worker makes one call. Building streams too: ten times the text took the same 66 MB of heap (December 2026).

**If you change what a segment holds, raise `VERSION` in `search.rs`.** Any other version is read as damaged, so each index builds itself again. `search_bench.rs` measures a build and its queries.

## Commits

A push walks only its new commits into a table in the repository's object, one page an engine call, so a step costs the same however long the history is. Each commit's message and signatures are kept there, so a page of results needs no call to git.

A step that fails keeps its place, and waits an hour, then six, then a day. Each try can make the engine read all of a repository's packs, so a history it can't page would otherwise cost that on every push.

Unlike code, commits that a force push takes off the branch stay searchable.

## Issues and pull requests

Each repository sends its owner's Tenant one entry per issue and pull request, as it changes. Search, Home's review lists and the pull requests list all read those entries.

- **People are rows of their own,** one for each way someone is involved. There's no cap on a thread's commenters, since the answer past a cap would be wrong with nothing to show it.
- **A search that names an owner asks that owner's Tenant alone,** whoever asks: all its repositories are there,
  and it answers with what the reader may read, the public ones among them.
- **A reader who can't read everything in a Tenant is held to what they can.** Their repositories are found first
  (`readableFor`), and each one's own index is walked and merged. The page, its count, where it stops and whether it's
  whole then rest on those alone.
- **What such a list costs grows with the repositories it merges,** so it keeps to the ones pushed to last: 50
  (`MAX_READABLE`), or 1,000 where the list is about one person (`MAX_PERSONS`). That person's own rows name the
  repositories they're in (`reposOf`), so only those are merged, for about 24 rows each. `/reviews` declares the most
  one page has read (`REVIEWS_PAGE_READ`).
- **A list that keeps to some of a reader's repositories says how many,** as `heldTo`. No later page has the rest, so
  the pages say where to look (`LeftOut.astro`) and the API answers `incomplete_results`. It's counted over what the
  reader may read, so it never says that something they can't read exists.
- **A label is sent once when it changes,** never once for each issue that has it.
- **A pull request's place in a merge queue is worked out when it's read,** so one leaving the queue sends nothing about those behind it.
- **Don't send an issue's whole state to everyone involved.** That filled an index for each person once, and one busy test sent 41,907 deliveries for 4,675 events.

## Repositories

Results are ranked by BM25 over names and descriptions, as one index over every store would rank them. The rows are split across stores, and how rare a word is depends on all of them.

- **Each store answers with its candidates and its counts together.** The root adds up the counts and scores every candidate itself. Asking for the counts first would double every search's calls, and scores from different stores can't be compared as they are.
- **Stores are read as a tree,** each node asking at most `FANOUT`, so only the depth grows. The stores are declared in `apps/repo/src/fact-stores.ts`.
- **The one approximation** is that each store sends its own best results, up to a limit. One that ranks high overall and not in its own store could be missed. With one store, nothing is.
- **Private repositories never count toward how rare a word is,** so their names can't shape anyone else's results.
- **Words are split exactly as SQLite splits them.** JavaScript's own Unicode rules differ, so `tokens.ts` uses tables read back from SQLite, and `tokens.test.ts` checks every character.

`packages/directory/test/rank.test.ts` holds the root's scores equal to SQLite's over one store that has everything.

## Agents

A name often says what the work is, so part of one finds an agent only for whoever may open its owner's list. A whole
`owner/name` finds it for anybody signed in, as opening its address does.

- **One query looks through every owner's agents:** the reader's own and those of each organization their home Tenant says they're a member
  of. So no match is missed, however many organizations there are.
- **Then each owner's own Tenant decides,** as it answers what its agents are doing. At most four are asked, the reader's own first.
- **An organization past the four is named, and nothing it has is,** with a link that asks it alone.

**People remember what they asked for, and seldom which agent has it** ([#1126](https://githost.ai/githost/githost/issues/1126)). So the
words of a goal find its agent too, whether it's under way, waiting or done (`GET /agents/asked-for`). The names after a comment's `@` ask the same.

- **Each owner's Tenant keeps an entry for each goal its agents were ever given** (`job`,
  [#1127](https://githost.ai/githost/githost/issues/1127)): its words whole, or the title of the issue here that the goal is, with who set it,
  what came of it and which status the agent posted last while it had it. Never the brief. Earlier ones come apart from those agents have now.
  Whoever is above the agent is a word in the entry too, so a member's own are found in the index, however many others match. Handing an agent
  on rewrites that word on each of its goals: 1,000 took 135 ms and 2,008 rows.
- **It's a copy.** An agent's account keeps its goals for good and tells each change (`account/goal`, whose `words` are the goal whole).
  It can tell them all again, 50 at a time (`goal/tell-again`): asked by an administrator, or by itself after a recovery. Each page says which
  stretch of time it covers, so a goal the recovery undid goes from the copy.
- **Every match is judged for the reader before anything is counted, cut or put in order:** a goal is for whoever answers for the agent,
  and an issue's title for whoever reads its repository as well. That includes deciding that no goal has every word. A goal they may not
  read changes nothing in the answer, and `asked-for.test.ts` compares whole answers to hold it.
  That's exact up to 500 matches. Past those, the 500 newest made are judged, so a readable one may be left out.
- **SQLite's own rank isn't used.** It weighs a word by how many entries have it, other people's goals included. The last asked comes first.
- **Not found:** the brief beside a goal, and an issue in another owner's repository by its title.
