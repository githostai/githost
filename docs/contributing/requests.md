---
title: Serving a request
description: "For contributors: what every request passes through, and how to add a route, a page, a cache or a gh command without making a request's cost grow."
order: 14
---

# Serving a request

Read this before you add a route, a page, a cache, or a call from one part of githost to another.

One rule shapes the rest: **a request makes a small, fixed number of calls, whatever is stored.** It may not make more because a repository is large, an organization has many members or an agent has pushed all day.

## Counting calls

A _subrequest_ is any call a Worker makes while it handles one request: a `fetch()`, a call to another Worker or a Durable Object, or a call to R2, KV, D1 or a queue. An object's own SQL isn't one. Cloudflare has two limits:

- **Subrequests for each invocation.** Workers Paid allows thousands, so a loop over repositories works until somebody's account is big enough.
- **[32 Worker invocations for one request](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/#limits), across the whole chain.** When web calls api, api calls repo and repo calls the engine, each hop counts. This is the one a page meets first.

Local development enforces neither, so a design that breaks one passes every test here unless the calls are counted. They are:

- **Each route, queue consumer and alarm declares its number** in its Worker's `src/routes.ts`, with what the calls are. A Worker's limit in production is its largest number plus a quarter (`subrequestLimit` in `config/resources.ts`).
- **The test serve counts what really happened.** With `GITHOST_COUNT_SUBREQUESTS=1`, `tests/system/subrequests.ts` reads the runtime's own trace, and fails a request that made more calls than its route declares, or matches no route. It fails an alarm over its budget, and a queued message over its own `cost`, too.
- **Each web page has a ceiling** in `tests/web/budget.ts`, and its count in the `x-githost-web-subrequests` header. The web suite fails a page that goes past it, or that costs more once there's more data.
- **Opening a web page writes only what's listed** in `tests/web/writes.ts`, each with why. The web suite reads what every page's Durable Object requests wrote, and fails on a write that isn't there. It doesn't see D1, KV or R2.

### Work no request is waiting for

Nobody sees it fail, and no route's number covers it: an alarm, a queue, a timer, an open connection, or what goes on after the answer. Ask of anything new: **what here can run longer than one answer, and what does it call each time round?** A terminal's connection once asked every five minutes whether it was still allowed, for as long as it stayed open. By auth's limit then, 23, a quiet terminal would have run out within two hours, and every test passed.

| Work                                    | What bounds it                                                                                                                                                                                                                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **An alarm**                            | `ALARM_BUDGETS` in its Worker's `src/routes.ts`, a number for each class. The Worker's limit is set from it as from a route's. A [queue](queues.md) runs a message only while its `cost` still fits                                                                             |
| **A queue consumer, a cron**            | The batch size times each message's number, and `crons` in the Worker's `resources.ts`                                                                                                                                                                                          |
| **A connection that stays open**        | It calls nothing itself. What must be asked while it's open goes on the object's queue, as a terminal's does (`apps/auth/src/session/relay-actor.ts`), or is asked a fixed number of times that the route declares, as an app's is (`MAX_CHECKS` in `apps/ports/src/routes.ts`) |
| **Work after the answer** (`waitUntil`) | It's part of the request, so the route's number includes it                                                                                                                                                                                                                     |

`pnpm check:workers` fails when a class has an alarm with no number, or when a file keeps a connection, an interval or work after its answer without a comment beside it that begins `Unasked calls:`, saying what that calls and what bounds it. The check reads only that something is said, so make sure that it's true. It doesn't look for `setTimeout`, because most wait inside a request that has declared its calls: a timer that sets itself again needs the same care.

**A deploy that looks fine proves nothing here.** [Cloudflare says](https://developers.cloudflare.com/workers/wrangler/configuration/#limits) that a Worker may run over its limit now and then, and is stopped once it does so consistently. It says so of limits in general, and not of calls by name. A trial fits that: on December 22, 2026, with `limits.subrequests` at 10, a Durable Object made 12 calls to another in each of 21 requests over a few minutes, and none was stopped. Nor were a timer's 40, or an alarm's 12. The trial didn't cover a `fetch()`, R2, D1, KV, a call to another Worker, or a Worker over its limit for longer. So something over the limit can pass every test, look fine after a deploy, and fail once it's busy. Our own counts are the guard. githost keeps to the strictest reading: an alarm is held to its Worker's limit, and a timer's calls count against the request that started it.

**Count the invocations across a chain yourself.** The counts above are for each Worker. If your route calls a Worker that calls another, stay well under 32. Prefer one call that does the work to several that each start a Worker.

When something needs more, read one page of a list in one call, send the work to a Container, or split it into steps that [the object's queue](queues.md) or the client drives one at a time. Count retries too: polling a Container until it starts once made a single call cost 304. Fix a loop like that, and don't raise the number to fit it.

**Watch for one object that everyone's requests reach,** which is the same mistake in another form. What an organization says about a person is kept for about a minute in each repository's object (`apps/repo/src/tenant/reach/`), so reading a busy organization's repositories doesn't call its one Tenant each time.

## Every read has a cap

- **The code enforces the cap, whatever the client asks for,** and before the work. An answer cut after everything was loaded still costs all of it.
- **A cut says so:** a total, `truncated`, a `Link` header, `next`, or an `omitted` reason. Cut silently, part of an answer is taken for the whole.
- **Streaming isn't a cap.** It hides the size and doesn't bound the work.
- **A test makes more than the cap,** and counts what comes back and what was read to get it.

The engine judges an object by its header before reading it. A diff spends one budget across all its files, and says which it left out (`crates/engine/src/api.rs`, `Budget`). Trees, blobs and archives have their own limits in `code.rs`.

## What an API request passes through

The api Worker holds no state. It turns a request into calls to the parts that do, and their answers into GitHub's JSON:

1. **Shed.** One charge to the key's own limit object (`LimitDomain`, `packages/lib/src/limits.ts`), before any other object is called.
2. **Who's asking.** One call to auth turns the credential into a signed statement, a _seal_ (`apps/api/src/caller/caller-ops.ts`).
3. **Names to ids.** One read of the directory.
4. **The part that holds the data decides** what the caller may do. api decides nothing about access.
5. **The answer's shape.** `packages/github-shapes` maps the part's types to GitHub's. A part never builds GitHub's JSON.

Some rules are applied once, on the way in or out, so a new route can't forget them:

- **A fine-grained token can't write outside its repositories.** A new account or organization route refuses these tokens until someone opens it (`refuseFineGrainedWrite` in `apps/api/src/rest/rest-ops.ts`).
- **A signed-out reader isn't told about people's business,** such as who owns an agent or who has access to a repository (`strangers.ts`, beside it). `null` there means hidden, where `[]` means none.
- **A refusal never says that a repository is there to someone who can't see it.** Under a repository's path it goes out only once the caller is shown to see the repository, and is otherwise the not found of a name nothing has (`unseen.ts`, beside it). That costs two calls, and only on a refusal. An answer that isn't a refusal is the route's own to get right.
- **Every `200` with JSON carries an `ETag`,** and [a match answers `304`](../api/v3.md#conditional-requests), because agents poll. Don't put a relative time such as "2 hours ago" in a body: it changes on every read, and no `304` would ever match. The tag is checked after access is.

**A ref written through the API is a push with an empty pack,** judged by the code that judges any other push. Don't write a ref another way, or branch protection, path limits and the ref log would each need a second copy.

**Nothing githost-only goes in `GET /user`,** which `gh` and Octokit read. It goes in `GET /api/me`.

## Where limits are counted

[Rate limits](../api/rate-limits.md) has the numbers. Each account counts its own requests in memory, in the object that checks its credential, so counting costs no extra call and no rows (`apps/auth/src/ratelimit/`). The count is exact, the same from every location, and can say how much is left. The shed's limit objects only say yes or no. The price is that an account's window starts again when its object restarts, so a limit can come out looser than it says.

- **An owner's agents share one bucket,** or making agents would multiply an allowance. An agent takes up to 200 requests at a time from it, so it doesn't ask for each one.
- **The shed in front protects the objects, not the allowance** (`packages/lib/src/shed.ts`). Its ceiling is far above what the real limits allow. A credential gets a key of its own only once it has verified. Until then its address is charged, so made-up credentials are shed before they cost auth anything.
- **Nothing is shed by repository,** which would turn away many readers for the load of a few.

## Caching

**Cache a read only where many readers reach one object for it,** and measure that they do. Anywhere else a cache adds only stale answers. **Don't add a cache of who may see something.** Access is checked first, every time, and the cache holds only what's shown after. The one exception is what an organization says about a person, kept [for about a minute](#counting-calls), because asking each time would cost a call on every request.

- **Code reads** (trees, diffs, blame) are kept in KV, because every view of a popular repository would otherwise reach its one Container. The key holds everything that makes the answer what it is: the repository's id, its pack epoch and the object ids asked for. So a value can't go stale, which matters because KV can't be cleared quickly. Failures and refusals aren't kept (`apps/repo/src/code/code-cache.ts`). When the engine starts to answer the same read differently, the version it's kept under has to be raised with it, and the engine's `kept_answers` test fails until it is. Rendered Markdown has one of its own, `RENDERED_VERSION`, and everything else has `CODE_CACHE_VERSION`, so a change to how Markdown is drawn doesn't have every comparison worked out again.
- **Many visitors at once.** A repository has one engine, which its pushes, its fetches and everybody signed in share. So code reads for people who aren't signed in take turns there: a few are worked on at once, a few more wait, and any past those get a 503 with `Retry-After` before the Container hears of them (`apps/engine/src/visitor-line.ts`). Comparisons, commits and blame have places apart from folders and files. Visitors who open the same thing at the same moment wait for one read (`apps/repo/src/code/code-together.ts`). A page of changes says with its first question to the repository what it's for (`repoPage`), and with the places taken it's refused there, before it asks anything else (`apps/repo/src/code/code-door.ts`). That comes before anybody knows whether its answer is kept, so while the places are taken a page that needs no engine may be refused too. A new code read made for a surface gets its grant from `readGrant` (`code-ops.ts`), which says whether anybody is signed in.
- **A repository's front page** (its README, files, their last commits and the latest commit) is kept in the repository's own object instead, for the default branch's latest commit, so opening it needs no Container however long ago anybody last did. It's worked out ten seconds after the branch goes quiet, or by the first read that finds it missing. A README is kept with marks where its links go, and each reader's own are put in. A removal deletes it all (`apps/repo/src/code/code-front.ts`).
- **A public repository's pages, for signed-out readers,** are kept for 5 seconds. The page view is charged and the repository's visibility asked before a copy is served. Nothing else clears a copy, so a commit removed for good or a comment deleted may still be read by a stranger for that long (`apps/web/src/lib/stranger-pages.ts`). Cloudflare's cache doesn't run locally, so the tests prove githost's side, and a hit can be seen only in production.

Branch lists, issues, anyone's Inbox and settings aren't cached: each belongs to one repository or one reader, whose object carries the reads itself.

## Calls between githost's parts

A Durable Object or a Worker is called over HTTP: a route in its `fetch`, and a typed function for each route in a `*-client.ts`. So a new method on an object is a route.

Workers RPC, which calls a method on another object directly, came first and was dropped. Errors lost their class on the way, so refusals surfaced as 500s. Every method had to remember to check who was asking, and nothing checked its arguments. With one `fetch`, access is checked in one place, every failure is one `HttpError`, and a caller from before a deploy gets an answer it can read. RPC would earn its place only where a capability has to be handed to code we don't trust.

### Adding a field to a seal

A seal's reader refuses a field it doesn't know, because the field might narrow what the seal allows. For a few minutes after a deploy, objects on the old code [still read what the new code signs](../../ARCHITECTURE.md#old-and-new-code-side-by-side). Twice, a new field shipped in one release and signed-in pages failed until the last object had moved.

So it takes two releases: the first reads both shapes and writes the old one, and the second writes the new. A seal a Worker can't open yet answers 503 with `Retry-After`, never 401, so nobody is signed out. Every seal a release has made is kept in `packages/lib/test/fixtures/claims`. Add to those fixtures and never remake one, since they're what proves that old seals still open.

## Logging a failure

Whatever a Worker catches and logs goes through one function, `failureLine` (`packages/lib/src/failure-line.ts`), at whichever level it deserves:

```ts
console.error(failureLine(`git: a push failed (${rid})`, error));
```

- **It makes one string,** with the kind of error, its status, its reason, its causes and where it was thrown. Workers Logs keeps a string whole. Of an error handed to `console` it keeps only the stack, so the line would say where something failed and never why.
- **It cleans the reason first,** since an error often quotes what it was reading. What's in quotes goes, and so does everything after the first line, an address's password and query, email addresses, and whatever is named or shaped like a key. Where a pattern can't tell, the reason is lost and the kind, status and stack stay.
- **For a reason with no error to go with it,** such as one kept in a row, log `wordsShown(reason)`. Inside a line of JSON, use `errorText(error)`.
- **The words you write around it aren't cleaned.** Name things by their ids there, and never by what somebody wrote.

`scripts/sources.ts` refuses a caught error logged any other way.

## Making a `gh` command work

A `gh` command works here when githost answers every request it makes, in the shape GitHub would. [The `gh` page](../api/gh.md) lists the commands that work.

1. **Run it and see what it asks,** since neither the command nor GitHub's documentation tells you. One command can mix REST and GraphQL. `node tests/gh/run.ts --serve --only issue` drives a real, pinned `gh`, and `GH_DEBUG=api` prints each request. `gh` also asks which fields exist and builds its next query from the answer, so run it again after each fix. The suite's host, `githost.test`, is an Enterprise Server to `gh`, as githost.ai is. `gh` can ask github.com something different, and it takes `github.localhost` for github.com, so don't judge a command by that name.
2. **Answer within the fixed cost.** githost adds up a GraphQL query's calls before it makes any, and refuses one that costs more than `GRAPHQL_SUBREQUESTS` (`apps/api/src/routes.ts`). `graphql-sources.ts` says which read answers each field and what it costs, and `graphql-plan.ts` adds them up. A field that needs a read of its own is refused inside a list, so have the list's read bring it for every item. Look for a read the query already makes before you add one.
3. **Each field is answered by the route a REST client would call,** with that route's check. GraphQL grants nothing of its own.
4. **Refuse by name what you can't apply.** A search that ignores a filter returns the wrong list, and nobody can tell.
5. **Record the new queries** with `--record`, read the change to `tests/gh/catalog.json`, and run `apps/api/test/graphql.test.ts`, which checks that each recorded query still fits. Check what `gh` printed as well as its exit status: it can succeed with an empty list.

To move to a new `gh`, change the version and checksums in `tests/gh/fetch-gh.ts`, and record again.
