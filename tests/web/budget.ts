// The web Worker's subrequest audit (charter: a small, fixed number per invocation, whatever the
// data). Every UI response carries the middleware's count, `x-githost-web-subrequests`: the
// shell's own calls (who's signed in, the unread dot) plus the page's. tests/web/run.ts records
// it for every request it makes; at the end it fails if
//   - a response lacks the header,
//   - a page under apps/web/src/pages has no ceiling here (an unaudited page),
//   - a page wasn't requested at all (a ceiling nobody measured),
//   - a request went past its page's ceiling, or
//   - a page, requested again after the worst-case seeding (more repositories than a page holds,
//     long feeds, many issues and notifications), costs over MORE_TO_SHOW more than it did before.
// A stranger's profile from the named cache is held to CACHE_HIT; a miss to its page's ceiling plus
// the cache's two calls. A stranger's page of a public repository, forwarded to the cache-enabled
// entrypoint (apps/web/src/lib/stranger-pages.ts), is held to PAGES_FORWARD in the default entry,
// and its render (x-githost-pages-subrequests, its own invocation) to its page's ceiling.
// Ceilings are what each page was measured at, at the worst cases; docs/contributing/ui.md "Budget" explains.
import { globSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const HEADER = "x-githost-web-subrequests";
/** A stranger's page served from the edge cache: the page-view charge and the cache's match. */
const CACHE_HIT = 2;
/** What a stranger's miss adds to its page: the cache's match and put. */
const CACHE_CALLS = 2;
/** A forwarded stranger's page, in the default entry: the page-view charge, the beacon, the forward. */
const PAGES_FORWARD = 3;

/** Server islands: rendered by the Worker at /_server-islands/<name>, audited by their component
 *  (relative to apps/web/src/pages, as the pages are). */
const ISLAND_FILE = "../components/docs/DocsHeader.astro";
const ISSUE_SPENT_FILE = "../components/spend/IssueSpent.astro";
const STILL_ON_FILE = "../components/agents/StillOn.astro";
const STILL_HOLDS_FILE = "../components/agents/StillHolds.astro";
const WORK_WORDS_FILE = "../components/agents/WorkWords.astro";
const ONLINE_YET_FILE = "../components/collab/OnlineYet.astro";
const ASK_ONLINE_FILE = "../components/collab/AskOnline.astro";
const SIDE_PROJECTS_FILE = "../components/collab/SideProjects.astro";
const LATE_FRONT_FILE = "../components/repo/LateFront.astro";
const LATE_FORK_FILE = "../components/repo/LateFork.astro";
const LATE_MOD_TRIAL_FILE = "../components/repo/LateModTrial.astro";
const MODS_HERE_FILE = "../components/repo/ModsHere.astro";
const LATE_MOD_HERE_FILE = "../components/repo/LateModHere.astro";
const ISLANDS = new Map([
  ["/_server-islands/ModsHere", MODS_HERE_FILE],
  ["/_server-islands/LateModHere", LATE_MOD_HERE_FILE],
  ["/_server-islands/LateModTrial", LATE_MOD_TRIAL_FILE],
  ["/_server-islands/DocsHeader", ISLAND_FILE],
  ["/_server-islands/IssueSpent", ISSUE_SPENT_FILE],
  ["/_server-islands/SideProjects", SIDE_PROJECTS_FILE],
  ["/_server-islands/StillOn", STILL_ON_FILE],
  ["/_server-islands/StillHolds", STILL_HOLDS_FILE],
  ["/_server-islands/WorkWords", WORK_WORDS_FILE],
  ["/_server-islands/OnlineYet", ONLINE_YET_FILE],
  ["/_server-islands/AskOnline", ASK_ONLINE_FILE],
  ["/_server-islands/LateFront", LATE_FRONT_FILE],
  ["/_server-islands/LateFork", LATE_FORK_FILE],
]);

/**
 * What a page may cost more on the same URL once there is more to show: a read it makes only when
 * something is there or past one page (who the new rows name, the totals past a full ref picker).
 * The worst case seeds over a hundred of everything, so a call per item is far past this. A page with
 * more such reads is asked for again just before that data goes in (run.ts, Notifications).
 */
const MORE_TO_SHOW = 2;

/**
 * Each page's ceiling, by its file under apps/web/src/pages. A page not listed fails.
 *
 * Measured on serve:system: web asks the directory, the Repo, the Tenant and the Account itself. The notes beside the
 * numbers say what a page asks for, and some of their sums are out of date.
 */
export const CEILINGS: Record<string, number> = {
  // A person's public profile, for a stranger: the page-view limit, the account, its public view and
  // its Tenant's repositories, plus the edge cache.
  "-/diff-view.ts": 2, // the shell's 2; a diff's whitespace switch remembers the choice in a cookie and redirects
  "-/machine/[op].ts": 5, // the agent by its login, then its Account, which carries the call to its machine (2)
  "-/profile/[...name].astro": 16, // an agent: who it is (2), then what strangers may read of its work (lib/account/agent-to-strangers.ts, 12), plus the shell's 2; a person, 6
  // What an open page polls: the shell's 2, then its reads; a tail that's refused reads the head (+1).
  "-/read/activity/[...name].ts": 7, // the login, then the tail (3)
  "-/read/events.ts": 6, // the tail (3)
  "-/read/pick.ts": 5, // Add item's # picker by words: the repository and whether the viewer may read it (2), then its issues, plus the shell's 2
  "-/read/agent.ts": 6, // whether an open agent's page has fallen behind: the agent, its home's row, its session and its answers, plus the shell's 2
  "-/read/reach.ts": 7, // the repository and the agent (one batch), its Account, the names (one batch), the viewer's role, the goal's title, plus the shell's 2
  "-/read/orgs.ts": 4, // the viewer's organizations and their names (2), plus the shell's 2
  "-/read/roles.ts": 4, // whether the viewer reads the repository and its roles (2), plus the shell's 2
  "-/read/agents.ts": 10, // the agents a box offers for a repository: who may be assigned there (1), its owner's id (1), and what each last said at that owner's home and at the reader's own (2), and after a comment's @ those asked for what's typed at each (2), who of them has a role (1) and their issues' titles (1), plus the shell's 2
  "-/read/people.ts": 5, // whom a login box suggests: the organization's members (1), the directory (1), and for part of an agent's name whether the viewer may read its owner's list (1), plus the shell's 2
  "-/read/who.ts": 4, // who a login is: the directory (1), then whether they're the organization's member (1), plus the shell's 2
  "-/read/changelog.ts": 3, // where the reader last read the changelog to, and this read, from the Inbox (1), plus the shell's 2
  "-/zone.ts": 3, // the time zone the viewer's browser is in, kept by their Account (1), plus the shell's 2
  "-/read/where.ts": 5, // what a branch an agent pushed to has that the default one lacks (1), and the open pull request from it (2), plus the shell's 2
  "-/read/base-since.ts": 3, // what merging a pull request does now that it didn't on its old base: the comparison (1), plus the shell's 2
  "-/read/opened.ts": 3, // marking what was looked at read, in the viewer's Inbox (1), plus the shell's 2
  "-/read/reached.ts": 3, // how far the viewer got in a conversation, kept in their Inbox (1), plus the shell's 2
  "-/read/unread.ts": 3, // marking it unread again, in the viewer's Inbox (1), plus the shell's 2
  "-/read/starting.ts": 4, // whether a new repository's template files are there: the repository (2), plus the shell's 2
  "-/read/session.ts": 10, // the agent, its tree, the session, its budget, its activity (4)
  "-/read/transcript.ts": 4, // the agent and one page of the transcript, plus the shell's 2
  "-/read/picture.ts": 4, // the agent and one picture it looked at, plus the shell's 2
  "-/read/subagent.ts": 4, // the agent and what one of its subagents did, plus the shell's 2
  "-/ui.astro": 2,
  "-/port.astro": 4, // a browser sent by an app's address: the agent's machine (1), then its name where it's asleep or a one-use code where it's up (1), plus the shell's 2; a wake (POST) is 1, then a redirect
  "404.astro": 2,
  "-/deleted-org/[org].astro": 6, // a deleted organization's page, rewritten to from [org].astro and counted there: the deleted organization (lib/account/org-deletion.ts deletedOrg, 3), and Restore (1), plus the shell's 2
  "-/kept.astro": 2, // a save that wasn't made, with its words, and one refused for a key reads its repository (2): counted in the page it stands for; asked for directly, the shell's alone
  "-/unsure.astro": 2, // something sent that nobody can say was posted: counted in the page it stands for; asked for directly, the shell's alone
  "-/not-a-key.astro": 6, // what was taken for a key goes in (a post): the repository (2), and each of at most 3 allowed (1); asked for directly, the shell's alone
  "-/sent.astro": 6, // what became of it (a post): the repository (2), its standing with the reader and the send (1), or an edit of what it posted (2); asked for directly, the shell's alone
  "-/refused.astro": 2, // a 403 the middleware rewrites to, counted in the page it stands for; requested directly, the shell's alone
  "-/busy.astro": 2, // a repository with more visitors than places: counted in the page it stands for; asked for directly, the shell's alone
  "-/unanswered.astro": 2, // a page part of githost didn't answer: counted in the page it stands for; asked for directly, the shell's alone
  "-/edit-conflict.astro": 2, // an edit refused because its text changed since, with both versions: counted in the page it stands for; asked for directly, the shell's alone
  "-/issue-deleted.astro": 2, // a deleted issue's page, rewritten to from issues/[n].astro and counted there: who deleted it and when (its record, then the name); asked for directly, a 404, the shell's alone
  "-/run-deleted.astro": 2, // a job whose run was deleted, rewritten to from actions/jobs/[id].astro and counted there; asked for directly, a 404, the shell's alone
  "429.astro": 2, // the page-view limit's answer, a rewrite from the middleware; requested directly, a 404
  "500.astro": 2,
  "[org].astro": 10, // the login (4 with a base role) and a page of repositories (1), plus the shell's 2; to a member, the team: its members and their names (2) and its agents (1)
  "[owner]/[repo]/actions/index.astro": 13, // the list, 8; one workflow's page, its file for Run workflow (writers) and what it cost this month (whoever pays): 10. An actor's login, a workflow past those listed, and a run by hand that's refused, 1 each
  "[owner]/[repo]/actions/jobs/[id].astro": 13, // +1 for a page of its annotations; +4 for a job that wrote a step summary: the summary, then its Markdown rendered as a comment's is (at most 3: link facts, accounts, the render)
  "[owner]/[repo]/actions/runs/[id].astro": 14, // +1 the run's artifacts (one page); +5 for a run that deploys: its approvals, the reviewers' names and teams, and what would go out to two environments
  // A download passes through: the shell's 2, the repository's name, the stream.
  "[owner]/[repo]/actions/jobs/[id]/logs.ts": 4,
  "[owner]/[repo]/actions/jobs/[id]/summary.ts": 4,
  "[owner]/[repo]/actions/jobs/[id]/live.ts": 5, // what an open job page polls: the shell's 2, the repository's name, the job, its live log's page
  "[owner]/[repo]/actions/runs/[id]/logs.ts": 4,
  "[owner]/[repo]/actions/runs/[id]/artifacts/[artifact].ts": 4,
  "[owner]/[repo]/actions/runs/[id]/job/[job].ts": 2,
  "[owner]/[repo]/actions/workflows/[file].ts": 2,
  "[owner]/[repo]/blob/[...path].ts": 5, // GitHub's address: the repository (2) and the refs it starts with (1), plus the shell's fixed calls; a commit or HEAD asks nothing
  "[owner]/[repo]/tree/[...path].ts": 5,
  "[owner]/[repo]/blame/[...path].ts": 5,
  "[owner]/[repo]/commits/[...path].ts": 5,
  "[owner]/[repo]/edit.astro": 11, // the repository (2), then the branch's tip and the file (2); a post saves instead (1) and asks who else did when the edits overlap (1); a preview renders (≤3); plus the shell's fixed calls
  "[owner]/[repo]/delete.astro": 11, // the repository (2), then the branch's tip and the file (2) and, for one in Git LFS, whether its contents are here (1); a post commits (1) and finds its pull request and folder (2), or refused reads the tip and file again and who changed it (1); plus the shell's fixed calls
  "[owner]/[repo]/upload.astro": 13, // the repository (2), then the branch's tip and the folder (2); a post reads the folder as it was opened (1) and commits (1), and only when it's refused the tip and folder again (2) and who changed the file meanwhile (1); plus the shell's fixed calls
  "[owner]/[repo]/upload/file.ts": 5, // a file the upload page sends ahead of its commit: the repository (2), then RepoService streaming it to storage (1), plus the shell's 2
  "[owner]/[repo]/agents.astro": 9, // the repository (2), what agents said and their merged pull requests (2), the names and the agents the words mention (1), what the words point to (1), plus the shell's 2
  "[owner]/[repo]/mods.astro": 11, // the repository (2), whether any agent can work there (1), and whether the one typed can (a post, 1), its mods with their code (1), the secrets its mods may send, for a writer (1), what the agents it starts spent (1) and one ask per owner whether the viewer may see it (2), plus the shell's 2
  "[owner]/[repo]/mods/[mod].astro": 8, // the repository (2), for one that starts an agent whether any can work there (1) and whether the one typed can (a post, 1), plus the shell's 2; a post commits the mod's file (1)
  [LATE_MOD_HERE_FILE]: 12, // one of the repository's own mods, tried on the past (5 at most) and as if its schedule were due (1), what it would write rendered (3), plus the shell's 2
  [LATE_MOD_TRIAL_FILE]: 11, // an offered mod tried on the repository (1, or for one that runs on what happens, 5 pages of the past at most), what it would write rendered (3), plus the shell's 2
  "[owner]/[repo]/branches.astro": 13, // 6 with the deleted branches (…/archived-refs?deleted=1); what deleting one would close +1; a restore's post +1, and +1 more only when it's refused for a taken name; a new branch's post +2 (the source's tip, the ref), with the lists again when it's refused
  "[owner]/[repo]/queue/[...branch].astro": 7, // repo, GET …/merge-queue?branch= (entries with titles and their merge groups' checks, from the Repo DO), plus the shell's fixed calls
  "[owner]/[repo]/deployments/index.astro": 12, // +3 how many commits of the default branch aren't in what's in production, for at most 3 environments; the repository (2), the environments with their newest deployments (1), the people (1); plus the shell's fixed calls
  "[owner]/[repo]/deployments/activity_log.astro": 9, // the repository (2), a page of deployments (1), the people (1); plus the shell's fixed calls
  "[owner]/[repo]/releases/index.astro": 10, // GET …/releases as html+json (notes rendered in the same call), plus the shell's and page's fixed calls
  "[owner]/[repo]/releases/new.astro": 15, // the repository (2), notes written (5), a preview (3) or a save (1, after 3 at most to allow what isn't a key), then the branches and tags (2); plus the shell's fixed calls
  "[owner]/[repo]/releases/edit/[...tag].astro": 16, // the repository (2), then the release, the latest, and the branches and tags (4), or notes written (5), a preview (3), or a save (1, 2 when someone changed it, after 3 at most to allow what isn't a key) and the branches and tags, and its files (3); plus the shell's fixed calls
  "[owner]/[repo]/releases/tag/[...tag].astro": 11, // the release by tag (html+json), the tag's commit (one commits call), plus the shell's and page's fixed calls
  "[owner]/[repo]/releases/assets.ts": 5, // a file the release form begins: the repository (2), then Repo's begin (1), plus the shell's 2
  "[owner]/[repo]/releases/assets/[id].ts": 5, // one of its parts, its end or its delete: the repository (2), then RepoService streaming it to storage, or Repo (1), plus the shell's 2
  "[owner]/[repo]/people.astro": 8, // +1 asking to leave: the viewer's codespaces here; the Tenant's people by role (every group's first rows, or one group's page, one call) and their names (one), plus the shell's and page's fixed calls
  "[owner]/[repo]/labels.astro": 8, // the repository (2), a page of labels or those matching what was typed (1), those deleted lately (1), a write (1); plus the shell's fixed calls
  "[owner]/[repo]/milestones.astro": 10, // the repository (2), a page of milestones with how many are open and closed and those deleted lately (4), or the one being changed (1), and a write (1); plus the shell's fixed calls
  "[owner]/[repo]/tags.astro": 10, // the tags with their dates, authors' accounts and releases, plus the shell's and page's fixed calls
  "[owner]/[repo]/blame.astro": 12, // the repository and its refs (the branch picker), the blob, its blame, its highlighting, the header's open pull request count, plus the shell's fixed calls (was 7, with no picker)
  "[owner]/[repo]/blob.astro": 11, // the repository's refs (the branch picker, +1), the blob, its highlighting, and the latest commit that touched it (one history call, limit 1), the viewer's watches here (Watch), plus the shell's fixed calls
  "[owner]/[repo]/commit/[oid].astro": 28, // +2 whether the reader may answer the goal its agent says is done, and close its issue with it (lib/repo/commit-read.ts mayAnswer), only where one waits; +6 one on the default branch: its deployments, what stands in each environment, whether that has it (at most 3, lib/repo/went-out.ts), and who put it there; +9 one that an agent put on the default branch with no pull request: the commits of its push (1), what its issues asked for (1), who they name (1) and their words as HTML (3), then which pages it changes and their old and new versions (3, lib/repo/words-changed.ts); +1 a late one's message, counted after its headers so never here; +1 the slice of check runs Load more opened (checks_after), +1 repo's roll-up (…/ci/states) when one page doesn't hold them; the commit, its check runs (…/ci/commits/:oid/checks?order=state) and combined status (…/status), the people they name, the pull request it landed, plus the shell's fixed calls (was 10 before the checks were read: +1, the people)
  "[owner]/[repo]/commit/[oid]/colors.astro": 4, // the commit alone (1), which checks its reader, plus the shell's fixed calls: a commit's page asks when its colors weren't ready
  "[owner]/[repo]/commits.astro": 10, // refs, the page of history, the listed commits' checks rolled up (…/ci/states, one call), plus the shell's and page's fixed calls (was 8 while the checks were a gap)
  "[owner]/[repo]/compare.astro": 19, // refs, repo, compare, the open pull request for this head and base (branches, writers), plus the shell's and page's fixed calls; a refused "Create pull request" post adds POST /pulls; a head in another repository of the fork network adds its name (1), its branches (1) and the repositories to choose from (the parent 2, the forks 4)
  "[owner]/[repo]/index.astro": 18, // the Overview: on a fork, its parent's name, whether the viewer reads it, and how the branch stands (3, lib/repo/forks.ts); who is added directly, repo (with its description), refs, the ref log (30), open pulls (100), the README, the people they name; with no README, the files and each one's last commit (2); plus the shell's fixed calls
  // The Projects tab (lib/projects/repo-projects.ts): the repository's linked Projects. The shell's 2,
  // the repository (2), the caller's standing with its owner (1, signed in and not the owner: whether
  // the owner's private Projects show), then one directory batch, a page of 30 with the Open and
  // Closed counts (1) and,
  // for a writer, the owner's Projects Link a project offers (1): 8 whatever the number linked.
  // A link that's refused draws the page after its write (+1); one that's made redirects first. New
  // project makes the Project at the owner's Tenant (1), names its first view for its layout (1) and
  // links it (1), then redirects to it before any read (6); refused, the page after the make (+1). An organization's templates, for New project
  // (1).
  "[owner]/[repo]/projects/index.astro": 11,
  "[owner]/[repo]/issues/[n].astro": 18, // +2 the agents started on it, at the owner's home and the viewer's own; +1 where the viewer left off (their Inbox's read marker); +1 which of its images the viewer may delete (one read, only when it shows any); +2 a refused relationship, drawn with what was typed: the title search that found it (repo reads reviews) and its refused write; repo, …/issues/:n/page (issue, its timeline's window: head, Load more slice, tail), …/issues/:n/lists (menus), what agents said they're on about it (1), plus the shell's and page's fixed calls
  "[owner]/[repo]/issues/index.astro": 13, // a typed query: the repository 2, search at most 5, its issues by number 1 and their people 1, the label and milestone menus 2, who can be assigned 1, and the shell's
  "[owner]/[repo]/issues/new.astro": 14, // the repository (2), on a first draw its issue templates (1), the labels, milestones and who can be assigned (3), and for triage the types (1), the linked Projects (2) and those an issue form names (1); started from a Project, that Project by its number and as the viewer sees it (2); a post names its people (1), opens it (1) and adds it to the Projects chosen (at most 5, or the starting one and 4 more, which adds it and sets its place: 2), then redirects, or, refused, draws the form again; plus the shell's fixed calls
  "[owner]/[repo]/issues/new/choose.astro": 9, // the repository (2) and its issue templates (1), plus the shell's fixed calls
  "[owner]/[repo]/issues/new/who.astro": 16, // the repository (2), how its default branch stands (1), who pushed the commit that failed (1), and who can take it with what each was asked for (8, lib/people-box/agents-here.ts), plus the shell's fixed calls; choosing one names them (1) and opens the issue (1), then redirects, or, refused, draws the list again
  "[owner]/[repo]/issues/[n]/projects/[project]/fields/index.astro": 8, // the repository (2) and the item with its Project's fields (1), saving it (1), plus the shell's fixed calls
  "[owner]/[repo]/issues/[n]/projects/[project]/fields/[field].astro": 9, // the repository (2), the Project's fields and the issue's place in it (2), setting it (1), plus the shell's fixed calls
  "[owner]/[repo]/issues/[n]/projects/[project]/fields/[field]/menu.astro": 6, // the repository (2) and the Project's fields and the issue's place in it (2), plus the session's
  "[owner]/[repo]/codespaces/menu.astro": 7, // the repository (2), the viewer's codespaces on it (1) and whether they may make one, with the name of who said no (2), plus the session's
  "[owner]/[repo]/open.astro": 9, // a web page filling the window: the repository (2), its refs and the file's newest changes, plus the shell's fixed calls; the page itself is frame.ts's
  "[owner]/[repo]/preview.astro": 8, // the repository (2) and the text rendered as a comment's is (at most 3), plus the shell's fixed calls
  "[owner]/[repo]/activity.astro": 10, // 5; asking to restore a deleted name +1 (whether it's in use again); a restore's post +1 (…/archived-refs/restore), and +1 more only when it's refused for a taken name (one check that the suggested name is free)
  "[owner]/[repo]/import.astro": 8, // the shell's 2, the repository (2), then whoever began the copy (1) and what is still open on GitHub (1), and a few open issues to put an agent on (1); a POST's one write redirects, or once it's refused the page says why
  "[owner]/[repo]/activity/removals/file.astro": 7, // the shell's 2, the repository (3: its name, its view, who may know of it) and how the file stands (1), and on a POST that's refused the removal before it (1)
  "[owner]/[repo]/activity/removals/index.astro": 6, // the shell's 2, the repository (2), and on a POST the ask (1) before the redirect
  "[owner]/[repo]/activity/removals/[id].astro": 7, // the shell's 2, the repository (2), then a GET's removal and its commit (2), or a POST's confirm (1)
  "[owner]/[repo]/pull/[n]/[...rest].ts": 2, // a redirect: the shell's
  "[owner]/[repo]/pull/[n]/commits.astro": 12, // +1 the names of the teams asked to review it, only where one was; +1 the owner of a fork's head (the header's owner:branch); 5, +1 the last page (the newest), +1 the slice Load more opened
  "[owner]/[repo]/pull/[n]/files.astro": 14, // +1 whether the agents asked to review it are at work, only once nothing has happened for an hour (lib/repo/not-coming.ts); +1 its merge box, for whoever's approval may count (whether approving merges it); +1 the names of the teams asked to review it, only where one was; +1 the owner of a fork's head (the header's owner:branch); +1 a later page of line comments (comments_page, only then); +1 the head's check-run annotations (…/commits/:sha/check-annotations, ci-runner, collab-lead ok); repo, …/pulls/:n/page (pull, reviews, review comments), …/pulls/:n/files?hl=1, plus the shell's and page's fixed calls (was 8: pull, reviews, review comments each a call)
  "[owner]/[repo]/pull/[n]/index.astro": 36, // +1 whether the agents asked to review it are at work, only once nothing has happened for an hour (lib/repo/not-coming.ts); +1 while it's open, where its newest commit has been put online (lib/repo/went-out.ts); +3 while it's open, or once its own agent merged it with no person's review, and it changes a page of words: which files, then the old and the new versions of at most 20, all of each at once (lib/repo/words-changed.ts); +1 once its merge was the viewer's Done, the title of the issue its agent's goal was, or, where they asked it since to put this online, the question open in its session; +2 once merged, the deployments of the commit its merge made and what stands in each environment, and +3 only where another deployment is there, whether that has it (at most 3, lib/repo/went-out.ts); +1 where the viewer left off (their Inbox's read marker); +1 the names of the teams asked to review it, only where one was; +3 merged by a push at another commit than its head: that commit's checks (2, and 1 their roll-up past 100); +1 which of its images the viewer may delete (one read, only when it shows any); at most, however much it holds: the owner of a fork's head (1, the header's owner:branch); the shell's 2, the repository (2), the pull's page (1), its merge box, GET pull (3), its head's checks (2, and 1 their roll-up past 100), the people all of it names (1), its bodies as HTML (3), which other repositories it names (1), who may be assigned (1), and what someone said to it (1, left out beside a roll-up unless the viewer just sent it). run.ts's "where the work stands" drives all of it at once
  "[owner]/[repo]/pulls/index.astro": 11, // repo, the page, open and closed counts, the names of the teams asked to review (1, inside the organization), and for "Compare & pull request" refs, the ref log (30) and the open pulls (100), plus the shell's fixed calls
  "[owner]/[repo]/runs/[id].astro": 12, // at most: the shell's 2, the repository (2), the check run (1), then its annotations, the person who reported it and its summary and text rendered (at most 5), and the pull requests holding its commit (1)
  "[owner]/[repo]/history.astro": 7, // a thing's kept versions (githost#416): the repository (2), whether the viewer ignores it, for the header (1), its versions (1) and the people who made them (1, however many; none for an empty history), plus the shell's 2; a restore or a delete has a write (1) for those last two, then redirects
  "[owner]/[repo]/invitations.astro": 6, // the caller's pending repository invitations (one call); answering is one more, then a redirect
  "[owner]/[repo]/search.astro": 12, // the repository (2), and a code or commit search (1 a repository it names, 5 at most, and 2 for an owner's list) or an issue search (3) or a wiki's (2: its name, its index), plus the shell's fixed calls
  // +1 pending invitations, to those who manage access. A refused add or change (an old tab's, 409;
  // an organization's own agent, 422) spends its directory lookup and its Tenant call, then draws the
  // page again with what was typed: 12 at most, the same for any repository.
  // +3 asking to remove somebody: who they are, the saved keys they gave and saved here, and the names.
  // Or +3 once a team is taken out: the team, its people and their names; +2 once a person is, where the list isn't
  // everybody: who they are, and whether anything else lets them in.
  "[owner]/[repo]/settings/access.astro": 16,
  "[owner]/[repo]/settings/collaborators.ts": 2, // a redirect: the shell's
  "[owner]/[repo]/compare-colors.astro": 4, // the comparison alone (1), which checks its reader, plus the shell's fixed calls: a comparison's page asks when its colors weren't ready
  "[owner]/[repo]/compare/[...spec].ts": 2, // a redirect: the shell's
  "[owner]/[repo]/releases/download/[...path].ts": 6, // the shell's 2, the repository (2), its release, the stream
  "[owner]/[repo]/images/index.ts": 5, // an image put into a comment: the shell's 2, the repository (2), RepoService's stream to storage (1)
  "[owner]/[repo]/images/[id].ts": 5, // an image, or its delete: the shell's 2, the repository (2), then RepoService's stream, or Repo's delete (1)
  "[owner]/[repo]/tree.json.ts": 4, // a folder for a starting codespace's files: the code read (1), with the shell's 2 and its claim
  "[owner]/[repo]/branches.json.ts": 4, // the branch picker's search: the code read (1), with the shell's 2 and its claim
  "[owner]/[repo]/similar.ts": 5, // the shell's 2, the repository (2), the similar issues
  "[owner]/[repo]/settings/actions.astro": 11, // the branches page's calls, plus the secrets' names, a page of variables, what its environments hold (#420), whether its workflows are shared (#578) and the computers offered, and the variable being changed or a write
  "[owner]/[repo]/settings/branches/index.astro": 6, // the repository (2) and its rules (1), plus the shell's
  "[owner]/[repo]/settings/branches/[...pattern].astro": 13, // +1 the jobs the default branch's workflow files name, which its checks lack until they have run; the branches page's calls, plus the rule (GET …/protection), the default branch's tip and its latest check runs (job names), and the organization's teams: 9; the names of whoever the rule lets skip it or who turned it off (1), its teams past the first page (1), and the branches a pattern covers, asked only before it's turned off (1); a save, its one PUT of the rule
  "[owner]/[repo]/settings/environments/index.astro": 8, // the shell's and the repository's, the environments, their reviewers and teams
  "[owner]/[repo]/settings/environments/[...path].astro": 12, // the shell's and the repository's, the environment, its secrets and its variables, the organization's teams, who administers here, and the names of reviewers and teams; a save, at most 3
  "[owner]/[repo]/settings/index.astro": 15, // 7, and a move's confirmation counts what stays behind: the repository's, its keys', its Codespaces secrets', and its Tenant's grants and teams; and who reaches it at the new owner: its account, its base permission and its agents on every repository
  "[owner]/[repo]/settings/keys/index.astro": 9, // +1 once a key is removed: where else its name is saved; the keys, whether workflows have secrets, agents' asks and the names, plus the shell's and page's fixed calls
  "[owner]/[repo]/settings/keys/asks/[id].astro": 12, // the ask, with the key of its name, and the names, the agent (1), who can direct it (2) and what it's working on (2), plus the shell's and page's fixed calls; answering or declining one more
  "[owner]/[repo]/settings/hooks/index.astro": 6, // the shell's 3 (6 measured signed in), the repository (2), its webhooks (1)
  "[owner]/[repo]/settings/hooks/[id].astro": 8, // the shell's 3 (8 measured with a delivery open), the repository (2), the hook, a page of its deliveries, and the one opened; a ping, redelivery or delete is 1
  "[owner]/[repo]/settings/hooks/new.astro": 6, // the shell's 3 (5 measured, before an add), the repository (2), the add
  "[owner]/[repo]/settings/hooks/[id]/edit.astro": 7, // the shell's 3, the repository (2), the hook, and the change
  "[owner]/[repo]/settings/security_analysis.astro": 6, // the shell's and the repository's, then a save of push protection
  "[owner]/[repo]/security/secret-scanning/unblock-secret/[placeholder].astro": 7, // the shell's and the repository's, the placeholder, and taking its bypass
  "[owner]/[repo]/settings/mirror.astro": 14, // the mirror, then the keys and the names (or, with none, the keys to choose from), plus the shell's; a change one more, or four with a key pasted there
  "[owner]/[repo]/settings/keys/new.astro": 7, // a save, and the list once more when its name is taken
  "[owner]/[repo]/settings/keys/[number].astro": 18, // which agents are at work (1); who can have an agent use it, on press (7 at most: the agent, its chain, the tokens of 4 above it, their names); the key and its names; giving it, the agent by login and the write; and once that's refused, the agents to choose from and their names
  "[owner]/[repo]/fork.astro": 14, // the repository (2), the owners you may fork into (2), and making it: rest's createFork (7), plus the shell's
  "[owner]/[repo]/forks.astro": 9, // the repository (2) and a page of its forks (4: its name, the list, which the viewer reads, their names), plus the shell's
  "[owner]/[repo]/rules/[...id].astro": 6, // the repository (2) and its rules (1), plus the shell's
  "[owner]/[repo]/starting.ts": 5, // a new repository's template again, or starting empty: the repository (2) and the press (1), plus the shell's
  "[owner]/[repo]/sync.ts": 5, // Sync fork: the repository (2) and the sync (1), plus the shell's
  // Watch or Unwatch: the session's calls, then at most your watches here and one write.
  "[owner]/[repo]/watch.ts": 6,
  "[owner]/[repo]/subscription.ts": 6, // the repository (2), the Inbox's mute and the repository's watch (2), plus the shell's 2
  "[owner]/[repo]/wiki/[...page].astro": 14, // a wiki page (lib/wiki.ts): the repository (2), its wiki's (2), the wiki's file list (1: where the page's file is), then at once the page rendered, _Sidebar.md, _Footer.md rendered and the page's last edit (4), and on Home and Recent edits, for a writer, the work saved and not published (1), plus the shell's fixed calls (2); the worst case is a page deleted from a folder, below; a save that overlaps: the first five, the save and whose the other was (7); one edit: the first five, its history, then the page before and after, rendered, and _Sidebar.md (9); two versions compared: those, and the edit the older one was (10); undoing one: the first five, the edit, the page before and after, and the save (9); a page that isn't there (no footer, as it shows under a page's text): the first five, _Renamed.md, _Sidebar.md, then at once the file's history at the root, the latest edits and commit search for its deletion, then, for a page that was in a folder, the deletion's files to find its path (11); renaming one: the first five, the save, the page read back if it was merged, _Sidebar.md, _Renamed.md, and the move (10)
  "[owner]/[repo]/tree.astro": 19, // on a fork, at the top, its parent and how the branch stands (3, lib/repo/forks.ts); the root lists who is added directly (+1); at the top, Code's front page: repo, refs, the ref log, open pulls, the tree, the latest commit, each entry's last commit (one tree/commits walk), README, the viewer's watches (Watch files, githost#897), plus the shell's; below it repo, refs (the branch picker), the tree, each entry's last commit (which names the folder's latest too) and the viewer's watches, plus the shell's
  "activity.astro": 7, // the merged events, the people and the repositories they name (3), plus the shell's 2; kept to one repository (?repo=), finding it (2)
  "agents/[...name].astro": 25, // on the start form alone, what its address says was asked of another agent (3, lib/account/asked-again.ts); how the agents it waits for stand, only where it waits for one (1); what it asks to run, or the question its address names (1); whether the viewer has answered what it asked them in a comment (1); what it answered to the messages shown (1); what its statuses name (1); what it may use, its keys and whether it holds the viewer's Claude login (+2); the agent, its activity, its account, its sessions (docs/api/runners.md), and the owner's runners (names), plus the shell's, and on the Sessions tab its budget ledger; on the overview the agents it started, and, stopped, what the stop put down (+2) and, its session over, whether its machine is still on (1), or, stopped for now with its goal open, whether it was written to (1, the same row, never both); waiting for a place instead, how many of its owner's agents run at once (1, never with a stop's), or which limit for the month its account is past (1, never with either); retired, which none of those is, what its machine couldn't save (1)
  // An agent's codespace: the shell's alone; its island reads the codespace itself, through -/machine/[op].ts.
  "agents/[...name]/codespace.astro": 2,
  // What you and an agent have written to each other (lib/account/exchange.ts, 9 with the agent's own row), and for an agent that has never started,
  // where these words would start it (lib/account/first-start.ts, 3), plus the shell's 2.
  "agents/[...name]/messages.astro": 14,
  // The goals an agent has had (lib/account/goals-had.ts, 10 with its own row), plus the shell's 2.
  "agents/[...name]/goals.astro": 12,
  // A retired agent's download passes through: the shell's 2, the agent by login, the stream.
  "agents/[...name]/left.ts": 4,
  // Where an agent's goal is answered (lib/account/to-answer.ts): the agent by login, its goal, plus the shell's 2.
  "agents/[...name]/answer.ts": 4,
  // Close without answering (lib/account/close-question.ts, 3), plus the shell's 2.
  "agents/[...name]/close.ts": 5,
  // A start that waits, called off (lib/account/profile.ts agentAct, 2), plus the shell's 2.
  "agents/[...name]/call-off.ts": 4,
  // Stopped with everyone under it (lib/account/stopped-together.ts): the agent by login, how they stand and the names of those not reached yet (3), plus the shell's 2.
  "agents/[...name]/stopped.astro": 5,
  // All of a person's agents: how they stand (2), and before it's pressed how many there are and how many are working (2), plus the shell's 2.
  "agents/stop-all.astro": 6,
  // Restore…: the agent by login and its restore (lib/account/profile.ts agentRestore, 2), plus the shell's 2; refused, a redirect to its page.
  "agents/[...name]/restore.astro": 4,
  // Start it again…: the agent by login and a page of its keys (2); a post, a call for each repository a key is taken from (at most 8), then its stop taken off (2) and the start (2); plus the shell's 2.
  "agents/[...name]/again.astro": 14,
  // A session (lib/account/sessions.ts sessionPage, 18): the agent by name, the session and the two it follows, the agent
  // itself (auth's page read), what it may use (2) and its own row (1), for its header, the transcript's first page, the names, the owner's runners,
  // its activity (its acts, 4), its pull requests (1), what woke it (2) and what it hasn't pushed (1); then its goal's repository and title (2), plus the shell's 2;
  // and, waiting for a place, how many of its owner's agents run at once (1), in place of what it hasn't pushed.
  // And where it left wiki pages, the wiki (2), what they'd change (2) and whether the viewer asked it to merge them (2).
  "agents/[...name]/sessions/[id].astro": 29,
  "agents/index.astro": 23, // a message refused because its readers changed: the agent by login, its chain, their names (3) and its issue's repository (1), with no stops; at most, whatever the number of agents: your organizations (2), what each agent last said (its owners, up to four of their lists, the names: 6; again from the newest for a refused cursor, which then reads no stops), which of their issues' repositories you read (1), what stopped by itself (6), the titles of what the page names (1), where a row asked you in a comment, what it asked and which of those repositories you read (2, lib/account/asked-in.ts), what agents asked you and can't go on without (3, lib/home/ready.ts readQuestions), plus the shell's 2 (lib/account/spoke.ts): 23
  "agents/everyone.astro": 17, // a site administrator's every agent (main's /agents, as it was): your organizations (2), the agents and people (3), the latest events (1), each agent's newest words, the decisions and pull requests ready for you (3), who and which repositories they name (2), what the agents' words point to (1), the words of the newest answers (2), plus the shell's 2 (lib/account/at-work.ts)
  "agents/made-by.astro": 6, // auth's word that the viewer administers, the person by login and the agents they made (the directory, 2), and the sealed claim (1), plus the shell's 2
  "agents/asked.astro": 10, // however much they asked for, of however many agents: whose agents they may ask (1), both lists at each of up to three owners' Tenants (6) and the names (1), plus the shell's 2 (lib/account/asked-by-me.ts)
  "agents/find.astro": 17, // whatever the number of agents or organizations: whose lists the reader may open (1), the names (1), up to four owners' Tenants (4), up to four asked what theirs were asked for (4), who those owners are (1) and who they answered (1), who started those that never said anything (1), which of their issues' repositories the reader reads (1) and what their words point to (1), plus the shell's 2 (lib/account/find-agents.ts)
  "agents/needs.astro": 14, // whatever the number of agents or organizations: what needs the reader and its names (2), whose those are (1), the reader's organizations (1), up to four owners' Tenants (4), and as agents/find.astro's rows (3), the computer they lost (1), plus the shell's 2 (lib/account/needing.ts); one press restarts at most 10, for 2 and then 1 each, and a redirect
  "agents/restarted.astro": 11, // at most ten agents, whoever's they are: whose those are (1), the reader's organizations (1), up to four owners' Tenants (4), and as agents/find.astro's rows (3), plus the shell's 2 (lib/account/needing.ts)
  "agents/spend.astro": 12, // your organizations (2), then where their agents' money went, whatever the number of agents: whom you answer for (1), up to four owners' Tenants (4), their names (1), and the titles of the issues it names (1), whether machines of githost's own are counted elsewhere (1), plus the shell's 2 (lib/account/spent.ts)
  "agents/stopped.astro": 8, // your organizations (1), the viewer as owner (1), the agents that stopped (1) and which goals' repositories the viewer reads (1), plus the shell's 2; a restart is its stop taken off (2) and the start (2), then a redirect (lib/account/start-again.ts)
  "agents/tree.astro": 16, // your organizations (2), how many agents the viewer and up to three of those have (4, when nothing was asked), below one agent its name (1), the team with its newest statuses (1), which of their issues' repositories the viewer reads (1), whom those that wait are waiting on and where, named (2, none when nobody waits), whether the viewer has answered those that asked them in a comment (1) and the titles of the issues their goals are (1), and for an agent its person (1), plus the shell's 2 (lib/account/team.ts readMembers)
  "orgs/[org]/settings/runners/index.astro": 11, // the org, its runners, whether githost runs containers, who added each (1), plus the shell's (a code adds one write)
  "orgs/[org]/settings/runners/[id].astro": 11, // the org, the runner, who may start agents on it, the repositories whose workflows it runs, plus the shell's
  "settings/runners/index.astro": 11, // the runners, whether githost runs containers, the person's computers, the organizations they own (2), who added or used each (1), plus the shell's (a code adds one write)
  "settings/runners/join/[id].astro": 10, // who starts by itself once this is there, and their budgets (2, lib/account/waiting.ts); the join, or a press's one write, who it names (2) and the join as a wrong word left it, plus the shell's
  "orgs/[org]/settings/runners/join/[id].astro": 13, // who starts by itself once this is there, and their budgets (2, lib/account/waiting.ts); the org, the join, or a press's one write, who it names (2) and the join as a wrong word left it, plus the shell's
  "settings/runners/computers/[id].astro": 7, // the person's computers, the agents used on it, named together (1), once an organization's agent is revoked the organizations they own (2), plus the shell's (an answer redirects after its one write)
  "settings/runners/[id].astro": 8, // the runner, who may start agents on it, the repositories whose workflows it runs, plus the shell's (a write redirects before it)
  // Home's rows: its calls declare at most 944 read, within a budget of 1,100 (the wiki's "What the main
  // pages read"; what a merge got done, githost#218, is 44 of them, and picking who leads among 20 an owner,
  // githost#157, 60; which agents need somebody, wherever they are, 40). Measured on a program-sized team: 671.
  // Its calls are web's 24 for a site administrator, 23 for anyone else, at the most: whatever Home reads next takes a
  // call away first, or raises BUDGET with this, since a page past that fails whole.
  "index.astro": 26, // a site administrator's security fix waiting (1); the viewer's computers, for one with a githost-runner nobody should stay on (1, lib/home/behind.ts); the shell's 2; what's ready for you, from your Inbox (your computers' questions among it, githost#481), the repositories it's in and who mentioned you (3, lib/home/ready.ts), when your last visit was (1), and whom you answer for (1); the same owners' agents' newest words and totals (up to HOME_OWNERS each, lib/home/agents.ts) and the owners' names (1, @githost/rest/home), and which of your agents need somebody, wherever they are (2, the same); which Projects the issues they name are on (up to ORDER_REPOS) and the orders shown (up to ORDERS_SHOWN, lib/home/order.ts); the people named (1) and which of the repositories the agents and the asks name you read (1, lib/home/read.ts), and what the agents you lead asked you there, in their words (1, only when one did), and the titles of what their goals name (1, only when one does, beside those, githost#157); somebody with no agents has their own pull requests and repositories instead (4, lib/home/mine.ts), so never with the orders
  "new.astro": 12, // at most a refused post with first files for an organization: whom one may create for (2), the organization (1), the owner's name for the license (1), the create (1), the templates offered (5); a template named is 2 (4 under an old name) and offers none; plus the shell's 2
  "new/import.astro": 8, // whom one may bring a project for (2), then a press: what GitHub shows of it (1), an organization (1), the create (1) and the copy begun (1), plus the shell's 2
  "new/program.astro": 23, // the shell's 2, whom they asked already (9, lib/account/asked-already.ts: beside the empty form alone, so never with a proposal or the press), a proposal (1), whom it may belong to and where it could run (4), whether the lead's name is free (1), a repository they have (3) or whether a new one's name is free (1), and the press (1): what it makes is auth's, from its own queue
  "new/program/[id].astro": 14, // the shell's 2; the proposal (1), then the issue, how the lead stands, its status and who can read the repository (4) and the comments' HTML (3), and once it says it's done what it still asks to run (1); an answer to the lead's goal, whom its words mention, their comment and its issue closed (4), or telling the lead: its issue opened again, whom it mentions, the comment, and what's next as its goal (4), or a stopped start goes on (1)
  "notifications/index.astro": 25, // the shell's 2, the page's threads (2, or 4 for one repository's), what's ready on the first page (2 or 4) and the newest 100 (2), the reader's orgs (2), so their agents go by their own names, and on the first page the pull requests their agents have waiting on them (3: the review index, their authors' and repositories' names), and which of the asks' repositories are archived (1); and there the agents that wait on them by how they stand (5, lib/inbox/agents-wait.ts, Home's read), and what a read question still asks, in its words (1, only when one does), and the titles of the issues its messages name as goals (1, only when one does)
  "notifications/new.astro": 4, // the shell's 2; sending, the agent by name (1) and its Inbox (1), then a redirect
  "notifications/[id].astro": 10, // the shell's, the thread, marking it read, your replies to an agent (the directory, its timeline), the reader's organizations for someone else's agent (2); a reply sends instead of reading (POST /api/v3/users/:login/messages)
  "orgs/[org]/agents.astro": 22, // for someone outside it, the org (2) and lib/account/org-at-work.ts (3) alone; for a member, an open box's repository (1); the org (who you are in it: 2), what its agents last said (4; again from the newest for a refused cursor, which then reads no stops), which of their issues' repositories you read (1), for its owners what stopped by itself (6), where a row asked you in a comment, what it asked and which of those repositories you read (2, lib/account/asked-in.ts), the titles of what the page names (1), what agents asked you and can't go on without (3, lib/home/ready.ts readQuestions), plus the shell's 2 (lib/account/spoke.ts)
  "orgs/[org]/settings/agents.astro": 14, // what the form's address says was asked of another agent (3, lib/account/asked-again.ts); the org (who you are in it), its agents and which have a role everywhere, Settings' own (whether the host has plans, for its Billing link), plus the shell's fixed calls; an action is one write in place of a read
  "orgs/[org]/people.astro": 17, // +1 what every member gets, for the invitation's words; asking to leave reads whether you have a codespace here (3), and made agents for it (1); +2 asking to take somebody off: who they are and the saved keys they gave (one Tenant read); taking unticked ones away is one a repository, 8 at most; the org (3), the shell's 2; a member reads a page of members and their names (2); an owner, members and invitations named in one call (4) and how many owners (1), and asking to take an agent off, its id and how many are below it (2); an owner's change is the Tenant's write (inviting names the invitee first), then a redirect
  // A Project (GitHub's Projects v2, lib/projects/project-page.ts): the shell's 2, the directory's
  // number (1), then the Project's. /projects/:n asks its views (1) for the first, and redirects. A
  // view asks its page (1: the Grid or the roadmap, by the layout applied), which answers the tabs
  // and the caller's role too, and a cell's Load more or a group's Show more its page beside it (+1).
  // Every form about a Project finds it by its number (1) and as the viewer sees it (1) before looking at what was
  // sent (`opened`), so what's below counts both.
  // A write posts to the view (lib/projects/project-write.ts): the
  // shell's 2, the Project (2), then one PATCH (1); for a set the fields, which say how
  // to read its values, and the PATCH (2); for Add item the draft and its column's values (2); for
  // Check other owners one POST (1), which a page with JavaScript makes by itself, a round at a time. Then
  // it redirects (303) to the view, a request of its own. It redirects rather
  // than drawing the view in the same answer so a reload never posts again and the POST stays under
  // the GET's ceiling: drawing it there would add the page (and a Load more's cell) to the write.
  // An owner's Projects (lib/projects/project-lists.ts): the shell's 2, the owner (an organization's
  // profile 3, a person's login 1), then the page with both counts (1), whatever the number of
  // Projects, and an organization's templates for New project (1). New project makes it at the owner's Tenant (+1), names its first view for its layout (+1) and redirects. An owner of the other
  // kind redirects after one more lookup.
  "orgs/[org]/projects/index.astro": 9, // the one past those above: for whoever is in the organization, which of its private Projects a list shows them
  "users/[user]/projects/index.astro": 11, // on their own page, 5 and who shared Projects with them (1), and whether each of up to 5 still counts (SHARED_OWNERS); on anybody else's 6, the one past those above: for whoever is signed in and isn't them, which of their private Projects a list shows
  "orgs/[org]/projects/[n]/index.astro": 5, // +1 where there's none: a deleted one's id and the Project, in place of its views
  // A Project's status updates (lib/projects/status-updates.ts): the shell's 2, the Project (1), a page
  // of its updates (1). A post, an edit or a delete is the Project (2) and the write (1), then redirects.
  "orgs/[org]/projects/[n]/updates.astro": 5,
  "users/[user]/projects/[n]/updates.astro": 5,
  // Export view data (lib/projects/view-export.ts): the shell's 2, the Project (1), and the whole view
  // in one read from its object (1), whatever the number of items.
  "orgs/[org]/projects/[n]/views/[v]/export.ts": 4,
  "users/[user]/projects/[n]/views/[v]/export.ts": 4,
  "orgs/[org]/projects/[n]/views/[v].astro": 12, // +3 with an issue open in the panel: its last comments, their authors and, past ten, how many in all (below)
  "[owner]/[repo]/projects/add.astro": 7, // the repository (2), the viewer's standing with its owner (1) and the Projects to choose from (1); a post adds every number ticked in one batch (1) and redirects; plus the shell's 2
  "orgs/[org]/projects/[n]/views/[v]/add.astro": 8, // the Project by its number and as the viewer sees it (2), then the repository and whether the viewer may read it, its issues and which are already items (or recent repositories), plus the shell's 2
  "orgs/[org]/projects/[n]/views/[v]/new.astro": 6, // the Project by its number and as the viewer sees it (2), then the viewer's recent repositories and the Project's links (none once a repository is named: it hands on), plus the shell's 2
  "users/[user]/projects/[n]/index.astro": 5, // +1 where there's none: a deleted one's id and the Project, in place of its views
  "users/[user]/projects/[n]/views/[v].astro": 12, // +3 with an issue open in the panel: its last comments, their authors and, past ten, how many in all (below)
  "users/[user]/projects/[n]/views/[v]/add.astro": 8, // the Project by its number and as the viewer sees it (2), then the repository and whether the viewer may read it, its issues and which are already items (or recent repositories), plus the shell's 2
  "users/[user]/projects/[n]/views/[v]/new.astro": 6, // the Project by its number and as the viewer sees it (2), then the viewer's recent repositories and the Project's links (none once a repository is named: it hands on), plus the shell's 2
  // A deleted Project (lib/projects/deleted-projects.ts): the shell's 2, its id by its number (1), the Project
  // (1). A form reads both and writes once (1), then redirects.
  "orgs/[org]/projects/[n]/deleted.astro": 5,
  "users/[user]/projects/[n]/deleted.astro": 5,
  // A Project's settings (lib/projects/project-settings.ts): the shell's 2, the directory's number
  // (1), the Project (1). A form is the Project (2) and one PATCH or DELETE (1), then redirects.
  "orgs/[org]/projects/[n]/settings.astro": 7, // +1 its deleted fields; +1 a refused save, which reads the Project again to show it with what was typed
  "users/[user]/projects/[n]/settings.astro": 7, // +1 its deleted fields; +1 a refused save, which reads the Project again to show it with what was typed
  // An item's writes from its panel (lib/projects/item-pane.ts): the shell's 2, the Project
  // (2), a draft's PATCH (1, or 2 when only something else about the item changed meanwhile);
  // a convert saves the draft's unsaved text first (the same), finds the repository as the viewer may know it (2) and converts
  // (1). Then it redirects. Refused, it draws the view with what was typed instead of redirecting,
  // which would lose it: the number, the page and the item (3), and, when someone else converted the
  // draft meanwhile, its issue's text (1) as HTML (3). A view with the panel open reads the item (1)
  // and, for an issue or pull request, its text the same way, in place of a Load more's cell, with
  // its last comments (1, read beside the text) and who wrote them (1), rendered in the same call as
  // the text; past ten, the issue for how many in all (1, beside the render). Its fields, saved from the panel, are the item (1) and one PATCH (1), then a redirect.
  "orgs/[org]/projects/[n]/items/[item].astro": 18,
  "users/[user]/projects/[n]/items/[item].astro": 18,
  // A Project's workflows (lib/projects/project-workflows.ts): the shell's 2, the directory's number
  // (1), the workflows (1). A form is the Project (2) and one write (1), then redirects; a new auto-add also
  // finds the repository it names as the viewer may know it (2).
  "orgs/[org]/projects/[n]/workflows.astro": 7,
  "users/[user]/projects/[n]/workflows.astro": 7,
  // Who can reach a Project (lib/projects/project-access.ts): the shell's 2, the directory's number
  // (1), its access (1). A form is the Project (2), the account by login in the directory (1), then one PUT (1).
  "orgs/[org]/projects/[n]/settings/access.astro": 8, // +1 the teams there are to add (one read, ≤ 100); +1 its teams named by the organization (one read, ≤ 100), or a team named by slug for a write; +1 which of the people listed are its members (one read, ≤ 100)
  "users/[user]/projects/[n]/settings/access.astro": 6,
  // A Project's fields (lib/projects/project-fields.ts): the shell's 2, the directory's number (1),
  // the field and its use, or the Project for a new one (1). A form is the Project (2), then reads the
  // field and writes it (2); a new field is one POST, and refused reads the Project (1).
  "orgs/[org]/projects/[n]/settings/fields/new.astro": 6,
  "users/[user]/projects/[n]/settings/fields/new.astro": 6,
  "orgs/[org]/projects/[n]/settings/fields/[field].astro": 6,
  "users/[user]/projects/[n]/settings/fields/[field].astro": 6,
  // A Project's insights (lib/projects/project-insights.ts): the shell's 2, the directory's number
  // (1), the chart (1), and the chart as saved (1) when the query asks for one that can't be drawn.
  "orgs/[org]/projects/[n]/insights.astro": 5,
  "users/[user]/projects/[n]/insights.astro": 5,
  // A Project's archived items (lib/projects/project-archive.ts): the shell's 2, the directory's
  // number (1), a page of items (1). A form is the Project (2) and one write (1), whatever it names.
  "orgs/[org]/projects/[n]/archive.astro": 5,
  "users/[user]/projects/[n]/archive.astro": 5,
  // Making a copy (lib/projects/project-copy.ts): the shell's 2, the directory's number (1), the
  // Project (1). Its post: the Project (2), the new owner by login (1), the copy (1), then a redirect.
  "orgs/[org]/projects/[n]/copy.astro": 6,
  "users/[user]/projects/[n]/copy.astro": 6,
  "orgs/[org]/invitation.astro": 5, // the caller's pending memberships (one call); answering is one more, then a redirect
  // An org's settings pages (SettingsLayout's org scope): the org (3), the sign-in info's switches for
  // the nav's Billing entry (1), the shell's 2, then each page's own.
  "orgs/[org]/settings.astro": 9, // General: saving its description is one write, then a redirect; asked to delete it, its counts, its computers and its plan (3)
  "orgs/[org]/settings/member-privileges.astro": 9, // the org with its base permissions (4); asking to lower them, who has nothing else and their names (2); saving them is one write
  "orgs/[org]/settings/codespaces.astro": 11, // the org (3) and the sign-in switches (1), who may and the names of a page of people chosen (2), a page of the codespaces there and their names (2), the shell's 2; adding one, or stopping a codespace, is 2, then a redirect
  "orgs/[org]/settings/billing.astro": 11, // its plan, its cloud machines' month (1) and the names of who used the most (1), and with billing its subscription; a billing action is Stripe's redirect instead
  "orgs/[org]/teams/[slug].astro": 13, // the org (3), the team by its slug (1), a page of its members and their names (2), its first page of repositories (1) and of Projects (which of them a list shows the viewer, 1, and the directory, 1), the shell's 2; an owner's change finds the team and the account again (2) and writes (1)
  "orgs/[org]/teams/id/[id].astro": 6, // the org (3), the team by its id (1), then a redirect to its page; the shell's 2 where there's no such team
  "orgs/[org]/teams/index.astro": 7, // the org (directory, account, who you are in it), its teams, plus the shell's fixed calls
  "orgs/index.astro": 6, // the shell's 2, the viewer's organizations and their names (2), the invitations waiting for them and theirs (2)
  "pulls.astro": 5,
  "issues.astro": 5, // a search (lib/search/read.ts searchIssues): the merged reviews, the people they name, their repositories, plus the shell's fixed calls; the @me batch and the shell's share one call, measured 5, as /pulls
  "repos.astro": 7,
  // The search (one call), and, when a line links to your repositories, your repositories.
  "search/index.astro": 21, // +2 for a key's name: the reader's organizations and their names, to link to their keys; a word: the repositories (1), whether it's an owner (1), and the agents with it in their name or in what they were asked for (at most 15, whatever their number: lib/account/find-agents.ts), plus the shell's 2; an issue search that names a repository is 7: the directory, whether you read it, the reviews, then their people and repositories; across wikis, one
  "settings/agents.astro": 15, // what the form's address says was asked of another agent (3, lib/account/asked-again.ts); the viewer's agents (with stats) and which have a role everywhere, the secrets a new one can be given while its form shows (2), plus the orgs they're in and their names (2), and the shell's
  // The owner's connector: the shell's 2, then one call (the list, or a revoke that redirects).
  "settings/connections.astro": 4,
  "settings/blocked_users.astro": 5, // whom they block and their names (2), plus the shell's; a block, the login and the write
  // A person's own codespaces (lib/account/codespaces.ts): the shell's 2, then a page of them, their
  // repositories' names and which the viewer still reads (3).
  "codespaces/index.astro": 7, // and whether a limit stops them (1), and what was saved of those deleted (1)
  // What was saved of a deleted codespace passes through: the shell's 2, the viewer's own object, which may ask whether
  // they still read the repository.
  "codespaces/downloads.ts": 3,
  // The shell's 2, the month's machine time (1), and the viewer's repositories to offer (2).
  "codespaces/new.astro": 12, // who starts by itself once this is there, and their budgets (2, lib/account/waiting.ts); the month's machine time (1), whether a limit is reached (1), the repositories offered (2), the one filled in (2) and whether they may there (2), the shell's 2; a refused press is the repository, auth and the form again
  // A codespace of the viewer's own: the codespace (lib/own-codespace.ts, 1), plus the shell's 2; its island reads the rest through -/machine/[op].ts.
  "codespaces/[name].astro": 8, // its codespace (1), whether a limit stops it (1), who's at work there and their names (2), what each is about (1 for each account they belong to, 4 at most) and, where one asked in a comment, what's been answered (2), and while it isn't running its repository's name (2), with the shell's 2
  // Every terminal on one page: the shell's 2, then a page of them as the list reads it (3); a press is 1 (2 past
  // 20), then a redirect. Each terminal is a socket of its own, its own request.
  "codespaces/terminals.astro": 6, // a page of them and their repositories (3), whether a machine limit stops them (1), the shell's 2
  // The shell's 2, the codespace, its repository's name and whether the viewer still reads it (3).
  "codespaces/[name]/settings.astro": 7, // and whether a limit stops it (1)
  "settings/security-log.astro": 4, // the shell's 2, then their Tenant's log (which reads the directory once for names)
  "settings/keys/[...path].astro": 15, // a key, its names and which agents are at work (4), with the form that gives it (the agents, 1) and who can have an agent use it, on press (7 at most), plus the shell's; the list 8: the keys and their names, the asks and theirs, auth's claim and the Claude credentials; an ask 3 and its answer 1
  "orgs/[org]/settings/keys/[...path].astro": 20, // as a person's, with the organization's repositories to choose from (1), the org (3) and the sign-in switches (1)
  "settings/saved.astro": 5, // the shell's 2 and the sign-in switches (whether Billing is listed), then every name saved, in one read of their Tenant, and who saved each (1)
  "orgs/[org]/settings/saved.astro": 8, // the shell's, the org (3) and the sign-in switches (1), then the names (1) and who saved each (1)
  "settings/codespaces/[...path].astro": 14, // who starts by itself once this is there, and their budgets (2, lib/account/waiting.ts); a secret's form (8): auth's claim, the secret, the key, the repositories and the agents it's selected for and their names, and those to choose from (2), plus the shell's; a refused save: both claims, the secret, the store, then the form again
  "orgs/[org]/settings/secrets/[kind]/[...path].astro": 16, // who starts by itself once this is there, and their budgets (2, lib/account/waiting.ts); the org (3) and the sign-in switches (whether Billing is listed); a secret's form (6): auth's claim, the secret, the key, the repositories it's selected for and their names, and those to choose from, plus the shell's; a refused save as a person's
  "[owner]/[repo]/settings/secrets/[kind]/[...path].astro": 11, // the repository's page reads; the list and who changed each (2), its organization's (2) and, as one is about to be deleted, the agents that may have it (3), or once it is, or was in the last day, when (1) and its agents (4); a secret's form: it and the key (2), plus the shell's; a save and its reply, 2
  // The shell's 2, then the sealed request's view; an answer that's refused, then shows it again (+1).
  "connect.astro": 4,
  // gh's device flow: the shell's 2, then a look (the address's charge, auth's look), or an approve
  // (repo's read of named repositories, auth's approve), or one refused that shows the request
  // again (the read, then the look's 2).
  "login/device.astro": 5,
  "organizations/new.astro": 4, // making one: the organization, then its base role, plus the shell's 2
  // Sign-in (src/signin/): the shell's 2, the instance's settings and who its invites and links
  // name; a new sign-in link is made, then shown on the page itself (+1).
  "settings/instance/sign-in.astro": 6,
  // The shell's 2 and the sign-in info, auth's word that they administer, and the list; a name
  // refused (auth, the directory, the Tenant: 3) draws the list again. While some organizations haven't
  // told their owners, the list asks four of them and is read again (+6).
  "settings/instance/organizations.astro": 14,
  // The shell's 2 and the sign-in info, then auth's one answer.
  "settings/instance/version.astro": 4,
  // The same, with auth's list, and whose the steps are.
  "settings/instance/stuck.astro": 5,
  // The shell's 2, the person's identities, the enabled providers, the browsers they're signed in on;
  // and signing out everywhere with no linked account, whether they're a stand-in;
  // and their codespaces, which it stops.
  "settings/sign-in.astro": 7,
  "settings/index.astro": 2,
  // Every watch you keep (one Inbox DO read; the first 100), plus the shell's fixed calls; Unwatch adds its one write.
  "settings/watching.astro": 6, // +1 the repositories watched whole
  // The shell's 2, then four reads in parallel (the instance's push key, devices, watches, mutes);
  // a form's one write (two for a mute: mute, then read) redirects before them.
  "settings/notifications.astro": 7,
  // The service worker's renewal: the session's calls, then one Inbox write.
  "settings/notifications/renew.ts": 3,
  "settings/plan.astro": 3, // where Billing was: a 301, past the shell's fixed calls
  "settings/billing.astro": 5, // the plan (with plans), the cloud machines' month and the names of who used the most, plus the shell's fixed calls
  "settings/profile.astro": 4,
  // Agents whose tokens end: the list, and your organizations when one is another owner's (their
  // seal and sources), plus the shell's; carrying them on is one call, then a redirect.
  "settings/tokens/ending.astro": 5,
  "settings/tokens.astro": 12, // a form revoking the agents a token made: a call each, at most 10 (AGENTS_PICKED), plus the shell's; making a token: your organizations (2), the repositories named, the token, the list (2), plus the shell's
  // The public front page: one instance read. Signed out it's served at / (counted there); signed in,
  // /-/front adds the shell's 2.
  "-/front.astro": 3,
  // Pricing: public, one instance read (its name, whether joining is open, its plans). Its header
  // is the docs' island, counted on its own.
  "pricing.astro": 1,
  // /features: public, one instance read (its name), like /pricing.
  "features.astro": 1,
  // The docs: public, the same for everyone, and no API call at all. The pages are prerendered
  // (static assets: no Worker invocation, so no header; see PRERENDERED); search runs in the Worker
  // over an index bundled with it, and an address with no page gets the docs 404.
  "docs/[...slug].astro": 0,
  "docs/[...slug].txt.ts": 0,
  "docs/search.astro": 0,
  "docs/search.json.ts": 0,
  "-/docs-missing.astro": 0,
  // The changelog: prerendered like the docs, with the same header island.
  "changelog.astro": 0,
  "changelog/feed.atom.ts": 0,
  // The web app manifest: prerendered, a static file.
  "manifest.webmanifest.ts": 0,
  // The docs' header, a server island the prerendered pages ask for: signed in, the shell's two
  // calls (who, the unread dot); signed out, none.
  [ISLAND_FILE]: 2,
  // "Spent on this" in an issue's sidebar (program #389): the shell's two, the issue's rows
  // (1), one readers ask per owner, at most 2, and the agents' names (2).
  [LATE_FORK_FILE]: 3, // how a fork stands beside its parent, when that came after its page: the shell's 2 and the comparison (1)
  [LATE_FRONT_FILE]: 5, // a README that came after its page: the shell's 2, the README (1), or with none the files in its place and their commits (2)
  [ISSUE_SPENT_FILE]: 7,
  [MODS_HERE_FILE]: 6, // the shell's 2, the registration (1), what the agents its mods start spent (1), and one ask per owner of those, at most 2
  [STILL_HOLDS_FILE]: 14, // what it still asks to run (1), and: the shell's 2, the agent by its login (1), its account (1), its open issues and its open pull requests (3 each), its roles (1), its keys (1), and how many are under it (1)
  [WORK_WORDS_FILE]: 18, // the shell's 2, the repository (2), the commit (1), the pull request that brought it (1), and what its agent was asked, did and changed in the whole job, as its own page reads them (12)
  [ONLINE_YET_FILE]: 11, // the shell's 2, the repository (2), the pull request or commit that finished the work (1), its deployments and what stands in each environment (2), whether that has it (at most 3), and who put that there (1, on a page alone)
  [ASK_ONLINE_FILE]: 8, // the shell's 2, the repository (2), what stands in its environments (1), the run that put it there (1), its workflow's file (1), and what else is merged since (1)
  [STILL_ON_FILE]: 6, // the shell's 2, the agent by its login (1), the issues assigned to it with their repositories and authors (3)
  [SIDE_PROJECTS_FILE]: 7, // the shell's 2, the Projects it's in (1), the viewer's standing with the owner (1), their names (1) and the linked ones it could join (1)
  // Signing up (auth's own /signin/* sends people here): the shell's 2, and what the page shows.
  "join/claim.astro": 3,
  "join/refused.astro": 2,
  "orgs/[org]/settings/audit-log.astro": 9,
  // The shell's 2, readOrg's 4 and the Tenant's list of types; a form, readOrg and one write.
  "orgs/[org]/settings/issue-types.astro": 8,
  "orgs/[org]/settings/hooks/index.astro": 8, // the org (3), its webhooks (1), plus the shell's
  "orgs/[org]/settings/hooks/[id].astro": 11, // the org (3), the hook, a page of its deliveries, the one opened and their repositories' names, plus the shell's; a ping, redelivery or delete is 1
  "orgs/[org]/settings/hooks/new.astro": 8, // the org (3), the add, plus the shell's
  "orgs/[org]/settings/hooks/[id]/edit.astro": 9, // the org (3), the hook, and the change, plus the shell's
  "orgs/[org]/settings/blocked_users.astro": 8, // the org (who you are in it), whom it blocks and their names (2), plus the shell's
  "orgs/[org]/settings/repositories.astro": 10, // its deleted repositories, and its deleted Projects (1)
  "settings/repositories.astro": 11, // +1: your deleted Projects; +4: what's shared with you (your repositories and who pushed last, your organizations and their names)
  // Downloads, and deleted repositories to restore: the shell's 2, then what each file's header says.
  "[owner]/[repo]/archive/[...file].ts": 4,
  "[owner]/[repo]/raw.ts": 4,
  "[owner]/[repo]/frame.ts": 4, // the file, as raw reads it
  "signin.astro": 2,
  // A provider sign-in's own steps: who's asking (2), then the enabled providers.
  "join.astro": 3,
  "join/link.astro": 3,
};

/** Pages prerendered at build time: served as static assets, never invoking the Worker, so they
 *  make no subrequest and carry no header. */
export const PRERENDERED = new Set([
  "docs/[...slug].astro",
  "docs/[...slug].txt.ts",
  "changelog.astro",
  "changelog/feed.atom.ts",
  "manifest.webmanifest.ts",
]);
/** Pages the suite needn't request. Most render inside another page's invocation (a rewrite, a throw), so they're
 *  counted there, and their ceilings bind only a direct request. */
const NOT_ASKED = new Set([
  "404.astro",
  "429.astro",
  "500.astro",
  "-/refused.astro",
  "-/busy.astro",
  "-/unanswered.astro",
  "-/kept.astro",
  "-/unsure.astro",
  "-/not-a-key.astro",
  "-/sent.astro",
  "-/deleted-org/[org].astro",
  "-/edit-conflict.astro",
  "-/issue-deleted.astro",
  "-/run-deleted.astro",
  ASK_ONLINE_FILE, // only half an hour after a merge (scripts/walk-not-out.ts, which counts its reads)
  LATE_FORK_FILE, // only when a comparison is slow (ui.test.ts)
  LATE_FRONT_FILE, // only when a README is slow, which this suite can't make one (ui.test.ts does)
]);
/** Pages the suite reaches by a link or a redirect another page gives, so its source has no address of theirs. */
const FOLLOWED = new Set([
  "-/docs-missing.astro",
  "[owner]/[repo]/actions/runs/[id]/job/[job].ts",
  "[owner]/[repo]/rules/[...id].astro",
]);

/** Pages with no ceiling, and ceilings with no page. */
function ceilingProblems(files: readonly string[]): readonly string[] {
  return [
    ...files
      .filter((f) => CEILINGS[f] === undefined)
      .map(
        (f) =>
          `unaudited page: ${f} (add it to CEILINGS in tests/web/budget.ts)`,
      ),
    ...Object.keys(CEILINGS)
      .filter((f) => !files.includes(f))
      .map((f) => `a ceiling for a page that doesn't exist: ${f}`),
  ];
}

/** The components some .astro file under `srcDir` draws as server islands. */
export function islandsUsed(srcDir: string): readonly string[] {
  const names = new Set<string>();
  for (const f of globSync("**/*.astro", { cwd: srcDir })) {
    const drawn = readFileSync(join(srcDir, f), "utf8")
      .split("\n")
      // A component's own comment shows how it's used.
      .filter((l) => !/^\s*\*/.test(l))
      .join("\n");
    for (const [, name] of drawn.matchAll(
      /<([A-Z]\w*)\b[^<>]*?\sserver:defer\b/g,
    ))
      if (name !== undefined) names.add(name);
  }
  return [...names].sort();
}

/**
 * What a whole run would say at its end, as far as the files alone tell: the ceilings, a page whose address has a
 * part that's nowhere in the suite's source (`asks`), and the same of the server islands the pages draw (`islands`). One
 * it does name may still go unrequested, which only the run sees.
 */
export function pageProblems(
  pages: readonly string[],
  asks: string,
  islands: readonly string[],
): readonly string[] {
  const problems = [...ceilingProblems([...pages, ...ISLANDS.values()])];
  for (const name of islands) {
    const f = ISLANDS.get(`/_server-islands/${name}`);
    if (f === undefined)
      problems.push(
        `unaudited island: ${name} (add it to ISLANDS and CEILINGS in tests/web/budget.ts)`,
      );
    else if (!NOT_ASKED.has(f) && !new RegExp(`["/]${name}\\b`).test(asks))
      problems.push(
        `never requested: ${f} (nothing in tests/web/run.ts asks for /_server-islands/${name}: request it at its worst case)`,
      );
  }
  for (const f of pages) {
    if (NOT_ASKED.has(f) || FOLLOWED.has(f) || PRERENDERED.has(f)) continue;
    const unnamed = f
      .replace(/\.(astro|ts)$/, "")
      .split("/")
      .filter((s) => !s.includes("[") && s !== "index")
      .find(
        (s) => !new RegExp(`/${s.replaceAll(".", "\\.")}(?![\\w-])`).test(asks),
      );
    if (unnamed !== undefined)
      problems.push(
        `never requested: ${f} (nothing in tests/web/run.ts asks for /${unnamed}: request it at its worst case)`,
      );
  }
  return problems;
}

/** A /docs address that isn't a page reaches the Worker only to be rewritten to the docs 404. */
const docsMiss = (url: string, status: number): boolean =>
  status === 404 && /^\/docs\//.test(url);

/** Every page file, and a matcher from a URL path to it: static segments beat parameters, as
 *  Astro routes them. */
export function pageRoutes(pagesDir: string) {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(astro|ts)$/.test(f)) files.push(relative(pagesDir, p));
    }
  };
  walk(pagesDir);
  const routes = files.map((file) => {
    const segs = file.replace(/\.(astro|ts)$/, "").split("/");
    if (segs.at(-1) === "index") segs.pop();
    const parts = (rest: string) => {
      const re = segs
        .map((s) =>
          // `[...slug].txt`: a parameter and an ending of its own, which an address has to have.
          s.startsWith("[") && !s.endsWith("]")
            ? `${s.startsWith("[...") ? "/.+" : "/[^/]+"}${s.slice(s.indexOf("]") + 1).replaceAll(".", "\\.")}`
            : s.startsWith("[...")
              ? rest
              : s.startsWith("[")
                ? "/[^/]+"
                : "/" + s.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&"),
        )
        .join("");
      return re === "" ? "/" : re;
    };
    // One with an ending goes just before the same without it.
    const rank = segs.map(
      (s) =>
        (s.startsWith("[...") ? 2 : s.startsWith("[") ? 1 : 0) -
        (s.startsWith("[") && !s.endsWith("]") ? 0.5 : 0),
    );
    return {
      file,
      // A rest parameter matches nothing too (`tree/[...path]` serves `/tree`), in the route's own turn.
      re: new RegExp(`^${parts("(?:/.+)?")}/?$`),
      rank,
    };
  });
  // Astro's priority: static before dynamic segment by segment, then more segments first, unless what's more is a
  // rest parameter (`settings/keys` before `settings/keys/[...path]`).
  routes.sort((a, b) => {
    for (const [i, ra] of a.rank.entries()) {
      const rb = b.rank[i];
      if (rb === undefined) break;
      if (ra !== rb) return ra - rb;
    }
    if (a.rank[b.rank.length] === 2) return 1;
    if (b.rank[a.rank.length] === 2) return -1;
    return b.rank.length - a.rank.length;
  });
  const match = (path: string): string | null => {
    // split always yields a first element; the default is never taken.
    const [beforeQuery = ""] = path.split("?");
    const p = decodeURI(beforeQuery);
    // /docs is the docs home, a static asset prerendered from docs/[...slug] with an empty rest,
    // answered before any route ([org] would otherwise match it here).
    if (p === "/docs") return "docs/[...slug].astro";
    return routes.find((r) => r.re.test(p))?.file ?? null;
  };
  return { files, match };
}

/** The recorder run.ts feeds every UI response to. */
export function budgetRecorder(pagesDir: string) {
  const routes = pageRoutes(pagesDir);
  const files = [...routes.files, ...ISLANDS.values()];
  const match = (url: string): string | null =>
    ISLANDS.get(url.split("?")[0] ?? "") ?? routes.match(url);
  const missing: string[] = []; // responses without the header
  const over: string[] = []; // responses past their page's ceiling
  const unknown = new Set<string>(); // paths no page matches (404s from the catch-all are "404.astro")
  const max = new Map<string, number>(); // page file → most seen
  // "METHOD url" as one viewer asked it → most seen, before the worst case. By viewer (their session, "" signed
  // out), so the worst case's pass compares a page with itself as the same viewer read it: a visitor's page
  // and a member's make different calls whatever the data (pl-org's project settings, 0 then 4).
  const byUrl = new Map<string, number>();
  const asked = new Set<string>(); // "METHOD url", whoever asked: what the worst case asks again
  let phase = "before";
  const grew: string[] = [];
  /** Page file → the checks that requested it (tests/web/pages.json): what a change to a page should run. */
  const checks = new Map<string, Set<string>>();
  let checking = "";
  return {
    /** The page file a URL is served by, as the map names it; null where none is. */
    pageOf(url: string): string | null {
      return match(url);
    },
    /** The check now running, whose requests are its own; "" between checks (the suite's setup). */
    checking(name: string) {
      checking = name;
    },
    /** Each page file requested within a check, and by which checks, sorted: tests/web/pages.json. */
    pages(): Record<string, string[]> {
      return Object.fromEntries(
        [...checks.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([f, names]) => [f, [...names].sort()]),
      );
    },
    record(
      method: string,
      url: string,
      res: { headers: Headers; status: number },
      viewer = "",
    ) {
      if (
        url.startsWith("/_astro/") ||
        /^\/(favicon[^/]*|icon-[^/]*|app-icon-[^/]*)$/.test(url) ||
        url.startsWith("/api/") ||
        url.startsWith("/signin/") || // auth's: /signin alone is a page
        url.startsWith("/acceptance/agents") ||
        url === "/acceptance/repos"
      )
        return;
      // Its page, for the map of which checks request which pages: the worst-case pass requests every
      // page again from one check, so only what checks request before it counts.
      if (checking !== "" && phase === "before") {
        const page = docsMiss(url, res.status)
          ? "-/docs-missing.astro"
          : match(url);
        if (page !== null)
          checks.set(page, (checks.get(page) ?? new Set()).add(checking));
      }
      let h = res.headers.get(HEADER);
      const asset = match(url);
      if (
        h === null &&
        res.status === 200 &&
        asset !== null &&
        PRERENDERED.has(asset)
      )
        h = "0";
      // A 404 says nothing of what was asked to answer it, nor does a signed-out redirect, or any answer
      // in a repository that isn't kept (apps/web/src/middleware.ts nothingFound): its page was requested, at a cost that can't be read here.
      if (
        h === null &&
        (res.status === 404 ||
          (res.status >= 300 && res.status < 400) ||
          (viewer === "" && match(url)?.startsWith("[owner]/[repo]/") === true))
      ) {
        const f = docsMiss(url, res.status)
          ? "-/docs-missing.astro"
          : match(url);
        if (f !== null) max.set(f, max.get(f) ?? 0);
        return;
      }
      if (h === null || !/^\d+$/.test(h)) {
        missing.push(`${method} ${url} (${res.status})`);
        return;
      }
      // A stranger's page from the edge cache (apps/web/src/middleware.ts, x-githost-cache): a hit
      // is the page-view charge and the cache, nothing else; a miss is the page plus its two cache
      // calls (match, put), held to the page's ceiling without them.
      const cache = res.headers.get("x-githost-cache");
      if (cache === "hit") {
        if (Number(h) > CACHE_HIT)
          over.push(
            `${method} ${url}: ${h} > ${CACHE_HIT} (an edge-cache hit)`,
          );
        return;
      }
      // Forwarded: the default entry's own calls here, and the render's against its page below.
      let n = Number(h) - (cache === "miss" ? CACHE_CALLS : 0);
      if (cache === "pages") {
        if (Number(h) > PAGES_FORWARD)
          over.push(
            `${method} ${url}: ${h} > ${PAGES_FORWARD} (a forwarded stranger's page)`,
          );
        const rendered = res.headers.get("x-githost-pages-subrequests");
        if (rendered === null || !/^\d+$/.test(rendered)) {
          missing.push(`${method} ${url} (${res.status}, its render's count)`);
          return;
        }
        n = Number(rendered);
      }
      // A page that answers 404 (Astro.rewrite) is still that page's invocation: count it there.
      const file = docsMiss(url, res.status)
        ? "-/docs-missing.astro"
        : match(url);
      if (file === null) {
        unknown.add(url);
        return;
      }
      max.set(file, Math.max(max.get(file) ?? 0, n));
      if (CEILINGS[file] !== undefined && n > CEILINGS[file])
        over.push(`${method} ${url}: ${n} > ${CEILINGS[file]} (${file})`);
      const k = `${method} ${url}`;
      const seen = `${viewer}\n${k}`;
      if (phase === "before") {
        byUrl.set(seen, Math.max(byUrl.get(seen) ?? 0, n));
        asked.add(k);
      } else if (byUrl.has(seen) && n > byUrl.get(seen)! + MORE_TO_SHOW)
        grew.push(`${k}: ${byUrl.get(seen)} → ${n} with more data (${file})`);
    },
    /** GET URLs seen so far, to request again after the worst-case seeding. */
    urls() {
      return [...asked]
        .filter((k) => k.startsWith("GET "))
        .map((k) => k.slice(4));
    },
    worstCase() {
      phase = "after";
    },
    /** `whole`: every check ran, so every page should have been requested, and what grew is growth. */
    report(whole: boolean) {
      const problems: string[] = [];
      for (const m of missing) problems.push(`no ${HEADER} header: ${m}`);
      problems.push(...ceilingProblems(files));
      for (const f of files)
        if (whole && !max.has(f) && !NOT_ASKED.has(f))
          problems.push(
            `never requested: ${f} (request it at its worst case in tests/web/run.ts)`,
          );
      // Growth with data is measured against what the whole suite made before the worst case: run alone, a page
      // first read with whole kinds of data missing (no queue, no runs) grows by reading them, which says nothing
      // about how it scales. Its ceiling still binds.
      problems.push(...over, ...(whole ? grew : []));
      for (const u of unknown) problems.push(`no page matches ${u}`);
      const table = files
        .map(
          (f) =>
            `${String(max.get(f) ?? "-").padStart(3)} / ${String(CEILINGS[f] ?? "-").padStart(2)}  ${f}`,
        )
        .join("\n");
      return { problems, table };
    },
  };
}
