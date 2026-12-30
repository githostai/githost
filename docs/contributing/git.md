---
title: Storing and serving git
description: "For contributors: which git work runs in a Worker and which in the engine, what a push may not lose, how clean-up knows what to keep, and what to run before changing either."
order: 18
---

# Storing and serving git

Read this before you change how githost takes a push, serves a clone, or tidies what it stores. [ARCHITECTURE.md](../../ARCHITECTURE.md#a-push) follows a push and a clone from end to end.

## What runs where

**A Worker streams what's already stored, and never holds more as a repository grows.** It has 128 MB of memory and a fixed number of calls. So it checks who's asking, moves refs, and passes through stored packs, archives, raw files and the ref listing, each read from R2 a piece at a time.

**The engine does everything that has to compute:** receiving a push, building a pack, merging, blame, history, diffs, search, repacking and reclaiming. Its memory and disk are large but not endless, so every walk in it has a cap, and an answer that met one says so and how to ask for less.

When repositories were grown one way at a time (bytes, commits, refs, files) until something failed, the number of calls never grew. What failed was memory, time and disk, nearly always for one of these reasons:

- **An answer was built whole before it was sent.** 100,000 refs, or a folder of 50,000 files as JSON, filled a Worker. Stream it, or cut it at a size GitHub cuts it at.
- **A Worker parsed what it only had to pass on.** Let the engine write the final bytes.
- **A step started over:** reading every ref for each ref pushed, rescanning the pack folder for each object, or restarting a walk of history from its tip. Do the read once, and remember the place.
- **Objects were looked up one at a time through their deltas.** One pass over a pack against its index does the same work hundreds of times faster.

**Bytes cost CPU in every Worker they pass through.** workerd hands JavaScript a body in pieces of about 4 KiB, so code that steps once a piece can meet the CPU limit partway through a large clone, and git says only "early EOF". Read in 1 MiB slices, as `apps/git/src/sliced.ts` does. Smaller ones save memory and cost CPU: with 19 clones at once on Cloudflare, 128 KiB slices in git's Worker and 256 KiB in the engine's took git's CPU from about 0.9 to 1.4 s a clone of 420 MB, and in two rounds of three the clones took twice as long. `apps/engine/test/stream-cost.test.ts` holds the largest fetch to what each Worker may spend.

**Pass a body on natively, or it costs memory too.** All the clones in one Worker instance share its 128 MB. A stream made in JavaScript and piped into a native one keeps about 100 bytes for each 4 KiB piece until it ends, about 25 MiB for each GiB. So a pack followed from storage is piped part by part, body to answer (`apps/repo/src/git/follow.ts`), and a piece of an answer that has to wait or choose writes itself into the answer (`Piped` in `git-answer.ts`) instead of wrapping a stream. `apps/git/test/node/relay-memory.test.ts` reads the heap partway through a pack to hold this, since local workerd doesn't enforce the 128 MB. A release file on its way to storage has its bytes counted in JavaScript, so it's read in 256 KiB slices first (`apps/repo/src/exact-body.ts`, held by `upload-memory.test.ts`).

## Taking a push

- **The pack reaches R2 before anything else is done with it** (`apps/repo/src/git/push-parts.ts`). Git can't send it twice, so a step that fails later is retried from the stored copy. The part buffers come from one fixed pool, so many pushes at once wait for each other and don't fill the Worker.
- **The engine checks it without downloading the repository.** It needs the indexes of the packs already there, and a few objects read by range (`crates/engine/src/ranged.rs`). Filling its cache first made every push wait whenever a Container started.
- **One transaction commits it** (`git-receive.ts`): the refs if they haven't moved, the pack, the ref log and the event, with what follows queued as [one message](queues.md). If anything before that fails, no branch has moved.
- **The ref log is kept for good.** It's the repository's record of who moved what. A tip that a force push or a deletion replaced is kept 90 days, so the mistake can be undone.

**Every name in every tree is checked before a branch moves** (`check_name` in `crates/commit`). githost refuses any spelling of `.git` that some file system reads as `.git`, a `.gitmodules` that's a symbolic link, and names that would be written outside their folder or that most file systems can't hold. Once such a tree is stored, every clone carries it to somebody's machine, so the push is the one place to stop it. Edits on the web and through the API pass the same check. Names that only Windows refuses, such as `CON`, are allowed.

**Say no in a way git will show.** Git prints the body of a refused GET as `remote:` lines, but shows nothing from a refused POST except the status. So a refusal during a push is a normal git answer that names each ref and the reason, sent after reading what git is still sending. Cut the connection at once, and the person sees "Broken pipe". It's also why a signed-out clone meets its tighter rate limit at the first GET.

### What a status or plan page reads

A repository's status and plan are files, but no page reads git to show them. Shortly after a branch moves, one pass reads them and stores a summary (`apps/repo/src/record/`), and a burst of pushes shares it. The pass remembers which folders are projects and at which commit, and walks the tree again only when that could have changed. Keep it to one engine call, whatever the repository's size.

## Starting from a template

A repository made from a template gets its files and none of its history (`apps/repo/src/templates/`). The create asks the template as the caller before it claims the name, so a refusal leaves nothing behind, and answers at once. The new repository's queue does the rest: the engine writes one new commit for each branch and one pack of all they hold, in a single call however large the template.

- **Who may have the files is asked twice:** at the press, and again when the copy runs, for the same person as their account stands then. A template that was closed to them, unmarked or force-pushed in between fails the copy, and only people who can write in the new repository are told which template it was.
- **The copy is the new repository's own.** It doesn't share the template's packs as a fork does, so deleting either changes nothing in the other, and it counts against the new repository's owner.
- **A push wins.** The step that writes the branches looks for others in the same transaction, and lets its own pack go if it finds one.

## Fetching a project from GitHub

A copy from GitHub brings the code before anything that hangs on it (`apps/repo/src/github-import/github-code-ops.ts`). githost is
git's client here: the engine asks GitHub for every branch and tag, and takes the pack in as it would a push
(`crates/engine/src/fetch.rs`).

- **It's a pack job,** so it goes on with nobody watching, is ended at its deadline, and reports as any other does. Its key belongs to
  the job until the copy's next step lands it: in one transaction the branches and tags are written and the pack is listed, only
  while the repository has neither. Every other end makes the key garbage and lets the held room go, so a try leaves nothing for the
  next one to trip over.
- **How far it is, only the machine knows.** What the repository keeps goes on saying "asking" until the code is
  here. `GET /github-import` asks the machine, and the copy's page and the repository's front page ask that while the
  code comes (`codeNow` in `apps/web/src/lib/repo/github-import.ts`). With no answer they say only that the code is on its way:
  "Nothing new" is the machine's to say ([#1180](https://githost.ai/githost/githost/issues/1180)). `scripts/walk-code-share.ts` watches it with a real fetch.
- **The Container reaches two addresses,** the project's `info/refs` and `git-upload-pack`, through a door
  (`apps/engine/src/github-door.ts`). The door builds the address from what the repository answers, never from what the Container
  asked for, and it asks the repository again before each call, so a stop or a lost role ends the next one. It follows no redirect.
  The person's token is sealed to the door for that one fetch, and the Container never has it.
- **Its size is counted as it arrives.** GitHub's word for a project's size is only near, so it decides what machine is asked for and
  what room is held. The limit is what a repository here can be, or what its payer has left where that's less.
- **No push begins meanwhile** (`arrives` in `can.ts`). One that had begun before the copy did can still land, since a push asks as
  it opens: then what was pushed stays, the fetched pack goes, and the copy ends and says why.
- **Its beginning and its end are each a line in the repository Worker's log,** `{"githubCode":"coming","repo":"r…","run":"…"}` and then
  `here` or `missing`, for the same `run`. A `coming` with neither after it is a copy to stop before going back to a release that
  doesn't fetch code: that release would leave it waiting, or finish it without its code. Once the new one is back, it can go on.
- **The branches here are compared with GitHub's list in the transaction that writes them,** because somebody may delete the
  original on the strength of the page saying they came.
- **Closed pull requests' commits are a fetch of their own,** the same job given `pulls`. It asks for a head only where GitHub still
  lists that head for the pull request, and names GitHub's own branches and tags that are here, so only what's new is sent. GitHub
  refuses a whole request for one commit it doesn't have, before it sends any pack. So a base or a merge commit it refuses is left
  out and the rest are asked for again. The answer's `whole` says which pull requests have all of their commits here, and some can
  when no pack was needed.
- **Going back to a release that doesn't know of that fetch means stopping the copies first.** Nothing there would ever end its job,
  and until it ends the repository gets no repack, clean-up or removal of commits. Each has a line as it begins,
  `{"githubCommits":"coming","repo":"r…","run":"…"}`, and one with `ended`. Stopping the copy on the newer release ends the fetch
  properly. Any other copy still running is worth stopping too: one that finishes on the older release never gets these commits.

**The files a project keeps in Git LFS** come after its code and before its issues, with no engine
(`apps/repo/src/github-import/github-files-ops.ts`, githost#1193). The repository's object asks GitHub's batch call where each is,
and streams it from there to R2.

- **Those the default branch shows come by themselves,** and the older ones once somebody asks. They can be many times as large, and
  GitHub counts each download against the project's owner. The engine names today's first, so its limit of 10,000 cuts older ones.
- **The person's token goes to the batch call on `github.com` and nowhere else** (`github-lfs-read.ts`). Its address is built from the
  project's name, and a repository's `.lfsconfig` never decides it. The files are fetched from one host, over https, with no header
  and no redirect. A file's address is a key to it for an hour, so it's never stored, logged or put in an error.
- **Nothing GitHub says of a file is trusted but where it is.** The stream is held to the pointer's size, and R2 checks its SHA-256.
- **A step is a few files, or one large one,** since the repository's other queued work waits for it. It has a message of its own
  (`github-import/files`), for the calls it makes.
- **A file that doesn't come is counted, with why, and stops nothing.** Going on with the copy asks again for those that could come.
- **A try is counted before it begins,** since each download counts against the project's owner, and an alarm that's cut off says
  nothing. The repository's alarm begins no message after four minutes, so that a large file has the rest of Cloudflare's 15.
- **Going back to a release that doesn't know of them means stopping the copies first.** There, one that's bringing files says it's
  running and does nothing. What came stays. Once the newer release is back, going on brings the rest.

## Serving a clone

A full clone of at most 8 packs that don't overlap is streamed straight from R2, with no Container. That makes the number of packs what a clone costs, and it's why githost repacks.

When the packs can't be streamed as they are, the clone gets packs the engine built ahead of time: a **base**, which is everything the default branch reached, and a **rest**, which is what the other refs add (`apps/repo/src/packs/cover-ops.ts`). A single pack of everything was tried first. On a busy repository some ref had nearly always moved before it was finished, and it couldn't be used. Nothing another branch does makes a base stale.

Everything else is built as it's asked for: fetches, shallow and partial clones. What a fetch of up to 255 commits adds is found commit by commit, against each one's parents. From 256 on, it's one walk of their trees that reads each only once, since comparing thousands of commits took minutes (`new_objects_walked` in `crates/engine/src/main.rs`). A repository whose tree is so large that holding its ids would outgrow the fetch's permit (`EDGES_HELD`) still goes commit by commit. When the engine's cache lacks some of the repository's packs, a short fetch reads what it needs from them by range, commit by commit. A long one fills the cache first: from 256 commits, or from one commit for every 250 KB the repository's packs hold, whichever is more (`write_cold`). While it fills and while it counts, the engine says how far it is: `repo` gives up on a build that says nothing new for 150 seconds. Clones that ask for the same commit at the same depth share one build, for ten minutes after the last of them has read it, so twenty CI jobs that start on one push cost one. That holds after somebody pushes again, when the jobs' commit is no longer a branch's tip: if the default branch has only moved forward from it, a whole clone of it is served as a clone of the branch is (`heldWant` in `apps/repo/src/git/git-fetch.ts`), and any other commit asked for by its id is checked for each clone before that clone joins the build. The engine writes the pack to R2 in parts and the Worker reads it from there, so a deploy that restarts the engine's object doesn't cut a clone.

**Heavy work waits its turn for memory.** Every build, fetch, push and background job takes a permit for what it's expected to hold, in one of three lanes, so a pull never waits behind a whole clone (`crates/engine/src/flight.rs`). A shallow clone goes in the pulls' lane too: it holds what its tree does, however long the history is. Whatever turns out to bring a long history, such as `git fetch --unshallow`, takes a clone's permit before it's counted. Work you add that holds memory in proportion to a repository takes one too. A pack built for one client alone stops, and gives its permit back, once that client has been gone for half a minute with none of the pack stored. A clone that others can join goes on. Without permits, thirty clones after a deploy ran the Container out of memory and ended every one of them.

## When the engine dies partway

An engine can end at any moment: its Container runs out of memory, its machine is lost, or a deploy replaces it. Nothing that was accepted is lost by it, because the engine never decides. It writes packs, and a pack counts only once the repository's own object lists it, in the transaction that moves the branch. What each person meets:

- **A push** is asked of the engine again, up to three calls in all, from the pack githost already holds, so git waits a few seconds longer and the push lands. If the third is cut too, git is told to fetch, to see whether the push arrived, and push again.
- **A clone or a fetch** that streams stored packs needs no engine. One the engine builds is asked for again while git has heard nothing. Once the engine has begun its answer, git is told within about ten seconds that "the pack was cut short… fetch again". It's never given a short pack that looks whole, and the next clone starts afresh.
- **A merge, a commit page, a file and a code search** are asked for once more, a second later (`apps/repo/src/repo/engine-cut.ts`). A merge asks with the same key and the same clock, so the second writes the same pack in the same place. If that's cut too, the merge box says it wasn't merged and nothing changed, and the next press merges it.
- **A job in the background** (a repack, an index, a scan) is found lost when the engine is next asked about it, and ends as refused. The next push that makes a repack due starts another, and until then the packs it would have merged serve as they are.

A call that's cut waits before the next: with no wait, a push's three calls were all spent before another engine was up. Reads and merges get one more call, not three, because a request that itself ends the engine ends it for everyone in that repository each time.

`tests/system/engine-dies.test.ts` kills the engine's process at a chosen call to storage in each of these, before the call arrives or once storage has it.

## Files kept in Git LFS

Git holds a pointer, and git-lfs sends the contents apart from git, by their SHA-256 (`apps/repo/src/lfs/`, and `apps/git/src/lfs.ts` for its API). The bytes go straight between the client and R2, at addresses the repository's Worker signs, so a file of several GB passes through no Worker. A template's copy, a copy from GitHub and a download from a page do stream through one.

- **A signed address isn't a stored file.** A row is `expected` until R2 is seen to hold the file, at the size and SHA-256 its pointer names. Only one that's `here` is ever served or taken as sent.
- **A key is never written twice.** Each batch of uploads has a folder of its own, and nobody is given an address that writes to a file that's here.
- **Whoever may read the repository may read its files.** Sending takes what a push takes. A batch looks only at this repository's own rows, and never says that a file is on githost somewhere else.
- **Storage is reserved before an address is signed,** the whole batch together, and given back a day later for whatever never came.
- **A fork borrows,** as it does packs: its row names a key of the repository the file came from, held in the network's ledger. A pull request's files come to the base the same way, and count there only once it's merged.
- **Letting go waits.** A key is deleted from R2 once no address signed for it works, and once no fork borrows it.
- **The engine names the files a push's pointers stand for** (`crates/engine/src/lfs.rs`), so the repository knows which are missing. Clean-up of packs never touches them: a file is let go of by [an administrator](../api/archived-refs.md#removing-a-file-kept-in-git-lfs), or with the repository.
- **A removed file comes back only when somebody who may push sends it.** `lfs_removed` keeps who removed it, and nothing is borrowed from a fork over that row (`lfs-borrow.ts` `take`), whatever its commits name. Removing one asks first whether the default branch uses it (`lfs-use.ts`): one walk of its tree, for the pointer's blob.

## What a push is told the repository has

git decides what to send before it asks anything: it leaves out what the tips in the push's advertisement hold, if the clone has those commits. A clone that's behind has none of today's tips, so git used to send the whole history with a one-line branch, and a large repository's push went past Cloudflare's 100 MB (githost#920). So the advertisement also names the default branch's earlier tips, as `.have` lines, which every git reads with nothing set (`selectEarlierTips` in `apps/repo/src/refs/refs-sql.ts`). The last 16 are named, then each is twice as far back as the one before, and the first 16 are named too, so a long history costs some forty lines. The first matter because a large history arrives in several pushes of up to 100 MB each: with only the very first tip named, a clone from among them sent 159 MB again and was cut off.

- **None from before the branch's last force push.** Reclaim may have taken those commits, and git would leave out what isn't here.
- **`push.negotiate` isn't offered** (`wait-for-done` in v2's `fetch`). It's off unless a person sets it, it costs every push another request, and it would find nothing the `.have` lines miss on a clone of the default branch.

## Repacking

A repack joins small packs and removes duplicates. It never drops an object, even one nothing reaches, so a push in progress can rely on what it saw. Nor does it change what can be read by its id: a pack pushed since the last scan vouches for what it holds, so it's merged only with others that do, and an object stays in the merge when the only other copy is one nobody may be given, such as one the scan found unreachable. The next scan settles those copies. Two limits keep a repack's cost down:

- **It copies entries and doesn't search for new deltas,** and reads at most 4 GiB. A pack over half of that is **frozen** and isn't merged again, so any two others always fit in one merge.
- **Packs that only kept history needs are hidden from clones,** and are merged only with each other. So a merge never widens what a clone may be sent.
- **Saved work in a public repository is hidden the same way** (githost#776). git never signs in to a public repository, because it's never asked to, so nearly every clone is a stranger's, and a stranger isn't shown an `ended/` branch. Its pack is hidden from the moment it's pushed, and the other packs stream on as if it weren't there. A clone that does want it gets a pack the engine builds.
  - **A push isn't told of those branches.** Its check doesn't look in the hidden packs, so git has to send whatever the save also holds. That means `git push --delete` can't find one either: an administrator deletes it on the branches page or through the API.
  - **A branch made from a save, or a pull request opened from one,** marks the hidden packs. Clones are built by the engine, and pushes are checked against those packs too, until a scan and a rewrite have moved what the branch needs into a pack clones are given.
  - **A pack that holds a save beside something else** (both in one push, or a repository made public) is marked `may-hold-saved`. It isn't streamed until a rewrite has split it.
  - **A save's commits that are pushed to a branch later** are then in two packs, and the scan sees that no clone needs the hidden one. Without that, every resumed agent would stop the streams until a rewrite.

The Container's size follows the repository's (`apps/engine/src/engine-size.ts`): each start picks the smallest instance with the memory to index its objects and the disk to hold its packs, with room beside them for a merge's output.

## Reclaiming what nothing reaches

In time, the engine rewrites a pack without the objects nothing needs anymore. **This is the part of githost that could lose somebody's work,** so most of it is about knowing what to keep. The code is `apps/repo/src/packs/reclaim-ops.ts` and `crates/engine/src/reclaim.rs`.

**What to keep is whatever the roots reach.** A root is a ref, a kept tip, a pull request's head, base or merge commit, a release's target, a merge queue's entry, or an object made through the API. Each aspect lists its own in a `ROOTS` query. Reading every root for every job cost millions of rows an hour on a busy repository, so:

1. **Triggers log every change to a root,** and not code in the paths that write them, so no path can forget. Moves of branches and tags are in the ref log already.
2. **Clean-up keeps its own copy of the list** and applies the log to it, a page at a time.
3. **The engine is given the list as an object in R2,** with what has changed since.

**When it runs.** A force push or a deletion keeps the old tip first, so what only it reached can't go until that keeping ends or someone removes it. A **scan** then measures how much of each pack is still reachable, at most once a day after a deletion, or ten minutes after the last scan when a refused push left something behind. One unreachable byte is enough for a pack to be rewritten. Duplicates have to add up first (`reclaimPick` in `apps/repo/src/packs/plan.ts`).

**Four things protect what's stored:**

- **The whole list is compared with the real roots before a rewrite takes effect,** a page per `packs/swap` message, so a repository of any size checks in bounded steps (`wrongPage`). The last page and the swap are one message, and a root made between pages is in the log, which the swap asks in its own transaction. If they differ, the old pack stays and the list is built again.
- **A missing object below a root fails the job.** The engine can't know what that object led to, so it doesn't guess. A root that isn't stored itself is skipped and counted.
- **The engine reports which list it read,** and a rewrite from any other list is refused. For a few minutes after a deploy the two run different versions.
- **The replaced pack is kept for a week,** and can be [put back by hand](../selfhost/data.md#on-a-bad-day). When someone asked for a commit to be removed, it goes after 15 minutes instead, as a repack's inputs do.

Some of it looks odd until you know why:

- **The roots are read before the packs are listed.** The other way round, a push landing in between would look like a commit with nothing behind it.
- **A delta is written out whole when its base is dropped.** Taking a secret out of a file often leaves the new version stored as a delta on the old one, and keeping the base would keep the secret.
- **A root that moves during a rewrite doesn't start it over.** The rewrite goes on a minute later, from where it was. In a busy repository it would otherwise never finish.

### Before you change it

- **A new column that names a commit may be a root.** If it is, add it to its aspect's `ROOTS`, index it, and give it triggers. A migration that rebuilds such a table [makes its triggers again](storage.md#rebuilding-a-table). `apps/repo/test/roots-log.test.ts` fails if a root's table doesn't log its changes, but it can't know about a root you didn't list.
- **Run `roots-log`, `reclaim`, `reclaim-cost` and `pack-jobs`** in `apps/repo/test`. `reclaim-cost` holds what an hour of clean-up reads and writes.
- **Then try it for real.** Those tests use a stand-in for the engine, and some of the worst faults were in how the two fit together. Serve githost, push to it for a while with force pushes among them, wait for a rewrite to take effect, clone, and run `git fsck`. `GET /api/admin/repos/:owner%2F:repo/check` reports any object that's missing.
