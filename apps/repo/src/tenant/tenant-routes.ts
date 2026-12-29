// Every route the Tenant Domain serves. Paths are within the
// Tenant's object, `t<accountId>`. The edge reads the claims once, before the gate, and checks
// `aud`; then a Tenant not constructed answers 404 to everything but `POST /`.
//
// Issuers: `auth` is Account (construct, its stream, delete, list, which, usage) and the principal
// seals fronts carry; `repo` is the repo Worker's own code (Repo, another Tenant, the merge).

//
// A route a principal calls may be acting for an agent, so its bound counts one read of the agent's
// grant version at its home Tenant (`GET /reach/standings/:accountId`; 401
// grant-stale on an older seal). A Tenant that is the agent's home reads its own row instead.
//
// A route that changes who may do what also tells up to TOLD_AT_ONCE repositories to forget the
// role they hold (reach-askers-ops.ts), a call each.
import {
  FRONTS,
  anonymous,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";
import { TOLD_AT_ONCE } from "./reach/reach-askers.ts";
import {
  HOOK_DELIVERIES,
  KEEP_DELIVERIES,
} from "../webhooks/webhooks-routes.ts";

/** Copies one `POST /audit/copies` carries (AuditSql.MAX_COPIES, whose file needs a Worker's loader). */
const AUDIT_COPIES = 100;
/** `GET /reach/agent-keys/:accountId/uses`: how many repositories one page asks, at most. */
const KEY_REPOS = 8;
/** And how many people's and organizations' keys its first page asks: the agent's owner, and whoever it has answered to. */
const KEY_ACCOUNTS = 4;

/** At most this many events in one delivery (and under DO SQL's 100 KB statement limit, applied per event). */
const MAX_DELIVER_EVENTS = 100;

/** A Tenant's live invitations at most (reach-ops.ts MAX_INVITATIONS). */
const MAX_INVITATIONS = 1_000;

/**
 * GET /directory/search at a Tenant's repository cap (usage-ops.ts MAX_REPOSITORIES, 1,000): about 8
 * rows each to match and rank, and the count's walk to MAX_SEARCH_COUNT (1,000) more.
 */
const SEARCH_ROWS = 8 * 1_000 + 1_000 + 100;
/** Most items one receive carries. */
const MAX_RECEIVE_ITEMS = 100;
/**
 * A page of reviews, however it's asked (GET /reviews, GET /feed/pull): its measured worst, 39,359 R, and a
 * fifth. That's `involves:` for somebody in 1,000 repositories who doesn't read everything here
 * (reviews-ops.ts MAX_PERSONS, #839): about 39 R a repository they're in, and 24 for any other list about one
 * person, so 1,453 in 50 of them. Any other list, 7,019 R (tenant-domain.test.ts, #489, #359).
 */
const REVIEWS_PAGE_READ = 47_300;
/**
 * A page of one actor's events (GET /feed/events, GET /feed/pull): its measured worst, 12,510 R
 * (feed-actor.test.ts: the reader ranked on MAX_ACTED (500) repositories, a deepest agent given each,
 * and MAX_SCAN (1,000) events walked turn by turn, every one about a deleted issue), and a fifth.
 */
const ACTOR_EVENTS_READ = 15_000;

const TENANT_ROUTES: readonly Route[] = [
  // tenant
  {
    aspect: "tenant",
    method: "POST",
    path: "/",
    accepts: [service(["auth"], "construct")],
    subrequests: 1,
    // Its first invocation constructs it, held to a first wake's allowance. Measured in repo's own
    // tests (rows-from-units.ts) after that, answering 409: nothing past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "Construct (Account's create, for a person or an org; never for an agent). 201, or 409 once constructed. The body must name this object. An org's first owner's home is told of the membership (1).",
  },
  {
    aspect: "tenant",
    method: "GET",
    path: "/removal",
    accepts: [service(["auth", "repo"], "org-removed")],
    subrequests: 0,
    summary:
      "For an organization's removal for good: {deletion: {at, until} | null, repos}, its deletion mark, which a repository checks before it goes, and the first 8 by id of the repositories still listed here.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "tenant",
    method: "POST",
    path: "/org-removed",
    accepts: [service(["auth"], "org-removed")],
    subrequests: 1,
    summary:
      "From the Account of the organization, once nobody can restore it and everything else of its is gone ({org, at} → {answer: going | gone}): the home of everyone with a place here is told it's none (from the queue), and once all have heard, the directory's rows of its owners and its Projects' numbers go (1) and this object empties itself. 409, and nothing changes, unless the deletion at `at` stands here and is over, or while a repository is still listed.",
    rows: { read: 20, written: 6 },
  },
  {
    aspect: "tenant",
    method: "GET",
    path: "/",
    accepts: [principal, service(["auth", "repo"], "tenant")],
    subrequests: 1,
    summary:
      "The entity, and an org's base role: null for a person's, and for a principal outside the org.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "tenant",
    method: "DELETE",
    path: "/",
    accepts: [service(["auth"], "delete")],
    subrequests: 0,
    // deleteAll is one storage call, not rows a statement counts. Measured in repo's own tests
    // (rows-from-units.ts): nothing past the floor.
    rows: { read: 10, written: 0 },
    summary:
      "Delete (a step of Account's deletion saga): deleteAll, which also ends the alarm. Idempotent.",
  },
  // ingest
  {
    aspect: "ingest",
    method: "POST",
    path: "/replication/deliver",
    accepts: [service(["auth", "repo"], "replication")],
    subrequests: 0,
    summary:
      "A batch of ≤100 events from one stream, in increasing seq order, applied in one transaction. Answers {acked, refused}. Recipients are computed here; the send runs on the next alarm turn.",
    // Measured at 16 and 11 for one event, 84 and 83 for ten. The design's event is 8 and 6. An
    // agent's retirement, once it has ended, also drops its made_agents row, 7 R 3 W with that row's
    // triggers, and up to RETIRED_AT_ONCE (4) of its rows here: 97 and 52 in all, with the rest queued.
    // One that leaves also has the budget it spent from kept (AgentTimeOps.leaving): 1 R 1 W, and 3 R for
    // each agent from the owner's down to it, so 10 and 1 for one three down. And what it had spent that
    // waited for the next step is added up then (SpendOps.addUp): to it and up to 7 agents above it, the
    // team, and up to 6 goals of its and of the team's, 74 and 116 at most. One telling what it spent after it
    // retired is the same: 59 and 76 measured, and 102 and 83 for its retirement (spent.test.ts). It
    // tells only while its session ends, so one is in the floor and none in each event's. A repository's first
    // repo/saved-names writes two rows a name, usually a few and at most SavedNames.MAX_NAMES (600); after it, only
    // what changed.
    rows: {
      read: 171,
      written: 161,
      each: { read: 10, written: 8, most: MAX_DELIVER_EVENTS },
    },
  },
  {
    aspect: "ingest",
    method: "GET",
    path: "/ingest/refused",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "The events this Tenant refused and keeps, oldest first, each whole (?after=<next>&limit=≤100): {refused: [{stream, seq, type, refused_at, event}], next}. A site administrator's, through api.",
    // Each shown, and its row's index entry; ties on refused_at (one delivery's, at most
    // MAX_DELIVER_EVENTS) are read whole to sort (tenant-domain.test.ts, "what the directory's…").
    rows: {
      read: 2 * MAX_DELIVER_EVENTS,
      written: 0,
      each: { read: 3, written: 0, most: 100 },
    },
  },
  {
    aspect: "ingest",
    method: "POST",
    path: "/ingest/replay",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "{stream: {kind, id}, seq}: a refused event applied again, as delivered now (an authority event that throws denies its agent, as on delivery). {applied: true} forgets it; {applied: false, why} keeps it. 404 not-refused. A site administrator's, through api.",
    // One event applied as /replication/deliver applies it (its floor and one event's), with the
    // refusal read and forgotten: 22 read and 6 written for a rename.
    rows: { read: 174, written: 176 },
  },
  // directory
  {
    aspect: "directory",
    method: "GET",
    path: "/directory/repos",
    accepts: [anonymous, principal, service(["auth"], "list")],
    subrequests: 1,
    summary:
      "Repositories in GitHub's orders (?sort=name|created|updated|pushed&direction=&ownerId=&privacy=public|private&fork=true|false&template=true&cursor=&limit=, ≤100), by a keyset on (key, repoId): what a principal reaches by the one rule, within an agent's grant and the token, each with the reader's role; public ones signed out; all of them for Account acting for an id.",
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "directory",
    method: "POST",
    path: "/directory/repos/by-name",
    accepts: [principal, service(["repo"], "resolve")],
    subrequests: 1,
    summary:
      "≤100 names to repositories, ranked for the principal; on up to three whose default branch is failing, which of the owner's agents are at work on what's about it, of those whose goals the principal may read.",
    // Each name is the rule's own reads, about 13: 70 for five. And who's at work on up to three failing branches, at most
    // 100 rows each (asked-for.test.ts).
    rows: { read: 310, written: 0, each: { read: 14, written: 0, most: 100 } },
  },
  {
    aspect: "directory",
    method: "GET",
    path: "/directory/repos/shown",
    accepts: [service(["repo"], "shown")],
    subrequests: 0,
    summary:
      "Which of these repositories (?ids=, 1 to 100) are public, and which of those show everyone what agents say about them (`publicStatuses`): {public: ids, shown: ids}. One that isn't here is in neither. At most one row read for each.",
    rows: { read: 5, written: 0, each: { read: 3, written: 0, most: 100 } },
  },
  {
    aspect: "directory",
    method: "GET",
    path: "/directory/repos/:repoId/agents",
    accepts: [service(["repo"], "shown")],
    subrequests: 0,
    summary:
      "Which of these agents (?ids=, 1 to 100) have a role on a repository, for its Agents page: {agents: ids}. Judged as a request of theirs is (judgedRank), over the whole chain this Tenant keeps for each, without what being public gives. About 8 rows read for each, its own and its chain's person's, however deep its chain: at most 10, 1,000 for a page.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "directory",
    method: "GET",
    path: "/directory/search",
    accepts: [principal],
    subrequests: 1,
    summary: "Search the Tenant's repositories (?q=&cursor=&limit=), ranked.",
    // Every repository the Tenant holds is matched and ranked for the reader (about 8 rows each), and
    // a count goes on to at most MAX_SEARCH_COUNT (1,000) matches: the Tenant's repositories are at
    // most its cap (usage-ops.ts MAX_REPOSITORIES, 1,000), so this is that cap's; a site administrator's
    // higher cap for one Tenant raises it with the cap.
    rows: { read: SEARCH_ROWS, written: 0 },
  },
  {
    aspect: "audit",
    method: "POST",
    path: "/audit/restores",
    accepts: [service(["api"], "admin")],
    subrequests: 0,
    summary:
      "{act, kind: repository | account | agent, id, to}: a site administrator (whom api has asked auth about) is about to put it back as it was at `to` (epoch ms; null where a bookmark says it). Kept in this log as theirs, with why, once for each `act` (a UUID), and its owners are told (told/stepped-in), before anything goes back.",
    // The entry and its indexes, the reason, the look at people's codespaces and the telling (17 and 13 measured,
    // tenant-domain.test.ts), and up to 50 newer entries about the same thing, for whether it was just asked.
    rows: { read: 75, written: 16 },
  },
  {
    aspect: "audit",
    method: "POST",
    path: "/audit/copies",
    // repo's objects (a repository, its keys) and auth's Accounts (audit/audit-actor.ts there).
    accepts: [service(["repo", "auth"], "audit")],
    subrequests: 0,
    summary:
      "Keep copies of an object's audit entries, as they were written (at most 100): {origin, copies: [{seq, entry, names, signIn?, key?}]}, `signIn` the email of the way to sign in an entry is about, `key` what the key it's on is called. One that's here already changes nothing. A Claude secret saved or given queues a word to the agents asleep for want of one (claude/saved). auth sends an Account's own, and its origin must be that account's (`a<id>`, the id it acts for).",
    // Its items are the entries (2 read, 9 written: the row, its six indexes, a seventh that has entries of secrets only, and the sequence) and the
    // accounts they name, each counted once (2 read; 2 written the first time this Tenant hears of it), and
    // the emails of how a person signs in and the names of keys, the same: an entry has
    // one of those two, never both.
    rows: {
      read: 2,
      // The day's check of the names, queued with the first (audit-names.ts), and the word that a Claude
      // secret was saved (claude-saved-actor.ts).
      written: 8,
      each: { read: 3, written: 9, most: 3 * AUDIT_COPIES },
    },
  },
  {
    aspect: "audit",
    method: "GET",
    path: "/audit",
    accepts: [principal, service(["api"], "admin")],
    // The agent's read, and the directory once for the names the page lacks (audit-read.ts).
    subrequests: 2,
    // At most 1,000 entries looked at (a row each), and the names of the 100 it answers: about 14 rows for a key's use
    // an agent passed on, which names a giver, both agents, a key and its repository (1,507 for a page of 100,
    // tenant-domain.test.ts).
    rows: { read: 2_550, written: 0 },
    summary:
      "The audit log, the latest to happen first (?before=<seq of the last entry read>&limit=≤100&by=&what=&why=&key=&secret=): this Tenant's own entries and the copies its objects sent, each with where it was written and the names it needs as they were then. `by` is the id of whoever did it, or began what it followed from, and is read by an index. `key` is a saved key's id, as r12.3: only what happened to it, removed or not, by an index too. `secret` is one secret, as r12/codespaces/NPM_TOKEN (secret-place.ts): only what happened to it and to who gets it, by an index of its own. Looks at 1000 entries at most a page, so a narrow filter answers a short page and `next`. The person whose Tenant it is or an org owner (administration:read on a token and grant for every repository), or a site administrator; 404 outside, 403 for a member.",
  },
  {
    aspect: "directory",
    method: "DELETE",
    path: "/directory/repos/:repoId",
    accepts: [service(["repo"], "unlist")],
    subrequests: 0,
    summary:
      "Unlist (Repo's delete saga), with the act that purged it ({cause}). 204 also when already gone; a newer repoId under the same name is untouched.",
    // Each of the repository's grants and invitations goes, with its audit entry and what the
    // views are told: about 11 read and 8 written each. Its invitations are found down their own
    // index (reach 0030). Its grants have no cap of their own: each was written once when given, and
    // goes once, here.
    rows: {
      read: 100,
      written: 60,
      each: { read: 12, written: 9, most: 2 * MAX_INVITATIONS },
    },
  },
  {
    aspect: "directory",
    method: "POST",
    path: "/directory/accounts/which",
    accepts: [service(["repo"], "accounts")],
    subrequests: 1,
    summary:
      "≤100 account ids to their logins, kinds and names, for display: repo's own (against an org's Tenant it says who's a member, collaborator or agent there, which isn't a principal's to ask).",
    rows: { read: 5, written: 0, each: { read: 2, written: 0, most: 100 } },
  },
  // reach
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/role",
    accepts: [
      service(["repo"], "authorize"),
      // auth's wake check, for an agent: only its own role (reach-ops.ts requireOwnRole), over its
      // chain and grant, where a teammate writes.
      service(["auth"], "wake"),
    ],
    subrequests: 1,
    summary:
      "{role, epoch} for ?repoId=&accountId=&chain= (≤8 ids): the lowest role over the principal and each link, with an agent's standing and its version (one read at its home Tenant, &homeId=, when that isn't this one). 400 chain-too-long; 403 no-grant for an agent whose home holds none.",
    // The role reads the same however many teams the person is on (removals-paged.test.ts). Listing
    // their teams, for branch protection and code owners, reads a row each, two while a deleted team's
    // rows are going, to teamsOf's 100: 16 read on one team, 55 on 40.
    // An agent's first request here fills its rows' path where they were given before it was known:
    // once for a row, its index with it. Whether any of them is blocked (githost#363): a key each, at most 9.
    rows: { read: 240, written: 2 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/mentioned",
    accepts: [service(["api", "web"], "reach")],
    subrequests: 0,
    summary:
      "{reads, works, writes, offline} for ?repoId=&agentId=&chain= (≤8 ids), for a comment box on the viewer's seal: whether the viewer reads the repository, and whether the agent was given a role on it (a public repository's openness is none). `works` is false to a viewer who can't read it, and says no role. `offline`: the computer it sleeps on is offline, for the front to tell only those who may read its sessions. 400 chain-too-long.",
    // Measured 20 read at 5 and at 120 of everything (reach-rows.test.ts): the viewer's rank and
    // the agent's, over its chain (≤8 ids) as GET /reach/role reads it, which is 22 at the deepest chain.
    rows: { read: 50, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/standings/:accountId",
    accepts: [service(["repo"], "authorize"), service(["auth"], "replication")],
    subrequests: 0,
    summary:
      "An agent homed here: its standing and version, so a Domain acting for it refuses an older seal (401 grant-stale). 404 for any other account, and for an agent whose grant hasn't arrived (the caller refuses it: fail closed). The agent's own account reads the version held here as it starts its stream over.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/key-standing",
    accepts: [service(["repo"], "authorize")],
    subrequests: 1,
    summary:
      "May an agent use a repository's keys now: ?repoId=&accountId=&homeId= to Reach.KeyStanding. Whether it and every agent above it may act, at its home (1 when that isn't this one), then everyone's role here.",
    // Measured 17 read at 5 and 120 of everything, the agent homed here: its standing and its chain's,
    // then its role over the chain. None grows with what the Tenant holds.
    rows: { read: 25, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/key-grant",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "key-standing's half at the agent's home: Reach.KeyGrant. An agent not homed here, or stopped, or with no standing or chain kept, may not.",
    // Measured 7 read at 5 and 120 of everything: the agent, its chain and each agent's standing in it (≤8).
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/account-key-standing",
    accepts: [service(["repo"], "authorize")],
    subrequests: 1,
    summary:
      "May an agent use the keys this person or organization keeps for their agents: ?accountId=&homeId= and ?repoId=, the repository it works in, to Keys.Stands. Whether it and every agent above it may act, at its home (1 when that isn't this one); `own`, that it answers to this person or is this organization's; `there`, that the repository is still this organization's and it may write there.",
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/account-keys-admit",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "At the agents' home, before a key of an account's is given to them: {accountId, agentIds} (at most a key's users) to [{agentId, grant: Reach.KeyGrant, or `not-theirs` for an account that neither owns the agent nor is above it}], the account noted for each that may.",
    rows: { read: 2000, written: 200 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/agent-key-names",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "At the agents' home, from a keys object: how the keys they were given stand, {scope, keys: [{agentId, number, name | null, until}]} (at most 100), for a page to name. Never leave to use one. 204.",
    rows: { read: 400, written: 300 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/repo-keys",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "At whoever has the repository, from its keys object: how many keys are saved in it now, {repoId, keys}, for their Keys page to name it. 204.",
    rows: { read: 5, written: 2 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/key-names",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "At the agents' home: {asked: [{agentId, name}]} (at most 300) to what each has of that name, by scope and number, and whether it's stopped or cut off.",
    rows: { read: 2000, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/key-saver",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "At an agent's home, for a change to a key it saved, or its being given after the agent retired: ?accountId=&above= to Reach.KeySaverAnswer, whether `above` is in its chain as kept here, or a person who owns this home, and whether it has retired. No for an account that isn't an agent homed here.",
    // Measured 6 read at 5 and 120 of everything: the agent, its chain, and a member's row.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/agent-keys/:accountId",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "At the agent's home, before a person's letting it use a key is written: {repoId}. 204; 404 when it isn't homed here.",
    // Measured 5 read and 1 written at 5 and 120 of everything: the agent's row, and the repository's on its list.
    rows: { read: 10, written: 2 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/agent-keys/:accountId/uses",
    accepts: [principal],
    subrequests: KEY_REPOS + KEY_ACCOUNTS + 2,
    summary:
      "The saved keys an agent has, at its home (?after=<repoId>): Reach.AgentKeyUses, by repository, from each one's keys object (at most 8 a page), and on the first page by the person or organization that gave it one by name (at most 4, and `moreAccounts` when there are others) and what the agent's organization gave the repositories it may write in (`through`, 1), each key with when the agent last used it; the repositories, those accounts and who gave each key named by the directory (1), with whether the reader may take them away. For the agent, its chain or the Tenant's owners, on a full credential. 503 rather than leave one out, save what the organization gave its repositories: `through` is null where that can't be asked.",
    // Measured 12 read with 5 repositories and 16 with 120 (a page of KEY_REPOS), none of whose keys objects
    // had a key for it; each of the page's repositories that has one also has the reader's role on it judged
    // (about 10 rows), so 8 of them at most.
    // What its organization gave repositories is the most of it: each of up to 300 is ranked for the agent and for the
    // reader, and named (30 rows each: 9,000 read for 300, by an agent with a role on every repository). A quarter more.
    rows: { read: 11_400, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/keys-by/:accountId",
    accepts: [principal],
    subrequests: KEY_REPOS + 1,
    summary:
      "The saved keys somebody saved in this organization's repositories, and the uses they gave (?after=): Reach.KeysBy, by repository, from each one's keys object (at most 8 a page), the repositories and the agents named by the directory (1). For the Tenant's owners, on a full credential. 503 rather than leave a repository out.",
    rows: { read: 100, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/agent-keys/:accountId",
    accepts: [service(["auth", "api", "web"], "reach")],
    subrequests: 0,
    summary:
      "At the agent's home: the repositories where it may have a saved key, Reach.AgentKeys, and whether an agent below it may have one. Never too few; each repository says whether it still has one.",
    // A page of its repositories (MAX_AGENT_KEYS + 1), and whether an agent below it has a key, two seeks
    // of agent_keys_above (reach-sql.ts hasAgentKeysBelow) however many keys this home's agents hold:
    // measured 10 read with 5 keys of its own, 106 with 120, where its page stops (reach-rows.test.ts).
    rows: { read: 120, written: 0 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/members/which",
    accepts: [
      service(["auth"], "members"),
      service(["repo"], "members"),
      principal,
    ],
    subrequests: 0,
    summary:
      "{ids ≤100} to {members, owners}. 422 too-many-ids, never truncated.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/members",
    accepts: [
      principal,
      service(["auth"], "members"),
      // api's read for a site administrator, whom api has asked auth about.
      service(["api"], "admin"),
    ],
    subrequests: 1,
    summary:
      "The org's members by account id, paged (?after=&limit=), only owners or only members with ?role= (an index, in the read), each saying whether its membership is public, and the total of the role asked (a trigger-kept count).",
    // A page (≤100) and the trigger-kept total: measured 18 read with 11 members, 108 with 241, a full page.
    rows: { read: 115, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/public-members",
    accepts: [anonymous, principal],
    subrequests: 1,
    summary:
      "The org's public members (GitHub's public_members), to anyone, a stranger too: paged as GET /reach/members is (?after=&limit=&skip=, or ?sort=login&cursor=; ?role=), each public, through their own indexes (members_public, members_public_by_role) and never the private ones; the total of the role asked is a trigger-kept count (reach 0029).",
    // A page (≤100) and the trigger-kept total, as GET /reach/members: measured 106 read with 118 public.
    rows: { read: 115, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/public-members/:accountId",
    accepts: [anonymous, principal],
    subrequests: 1,
    summary:
      "{public}: whether that account's membership here is public, to anyone: its row by its key. An agent's never is.",
    // Measured 4 read at 5 and 120 of everything.
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/public-members/:accountId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The caller makes their own membership public (GitHub's publicize): only that member, anyone else 403 (an owner too). 422 not-a-user for an agent, whose membership is never public; 403 not-a-member.",
    // The member's row, its two partial indexes and the trigger-kept count: measured 8 read and 4 written.
    rows: { read: 10, written: 6 },
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/public-members/:accountId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The caller makes their own membership private again (GitHub's conceal), as PUT's rule: only that member.",
    // Measured 8 read and 2 written.
    rows: { read: 10, written: 6 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/members/:accountId/leaving",
    accepts: [principal],
    subrequests: 1,
    summary:
      "What goes with an account if it leaves (an org owner): how many agents below it hold anything here, and the repositories a person was given by name, each counted to 100. An agent's makers are read from the directory where they aren't known here (≤1).",
    // The caller's standing, two index seeks for each agent counted (101 at most), and the same for each repository.
    rows: { read: 440, written: 0 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/members/:accountId",
    accepts: [principal],
    subrequests: 4 + TOLD_AT_ONCE,
    summary:
      "Change a member's role, or invite an account that isn't one (pending until it accepts; an org owner). An agent of the org's or of a member's joins at once, as a member only, and its person is told where somebody else did it: its owner is read from the directory when it isn't known here (≤1); 422 not-a-member where they aren't one. An owner's demotion asks the directory whether another owner can act (1), and clears the member's source at their home in the request (1). Refuses last-owner (none of the others can act: their accounts are revoked) and not-a-user.",
    // Measured 42 read and 23 written changing a role, at 5 and 120 of everything, the message that tells
    // the person among them (told/person, githost#1175: 4 to 6 written). Inviting an account
    // counts the live invitations through invitations_live, as POST /reach/invitations does: 271 read
    // with 240 live, and 1,000 at most.
    rows: { read: 1_060, written: 30 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/by-admin/members/:accountId",
    accepts: [service(["api"], "admin")],
    subrequests: 3 + TOLD_AT_ONCE,
    summary:
      "A member a site administrator adds (whom api has asked auth about): with no invitation; an open invitation to the org for them goes. An agent's owner is read from the directory (≤1), and must be a member here first. The member's home hears it in the request (1). Refuses last-owner and not-a-user.",
    // Measured 38 read and 18 written at 5 and 120 of everything: the member, its invitation, the
    // owners' and logins' marks, and its home's outbox. Making a member an owner writes more: the row's
    // update with its triggers (its count, its audit entry, the owners told, the public counts, the
    // codespaces due) 13, the owners' and logins' marks 8, the epoch 1; measured 29 in the system suite
    // (access-removed, 2026-12-21). Someone blocked made an owner is unblocked too, a row and its audit
    // entry (githost#363): 40 and 28 here, where a member made an owner is 35 and 17.
    rows: { read: 50, written: 42 },
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/members/:accountId",
    accepts: [principal],
    subrequests: 3 + TOLD_AT_ONCE,
    summary:
      "Remove a member (an org owner, the member leaving, or an agent's person), or cancel the invitation to join of somebody who isn't one yet: their places on teams and every role they and their agents were given here, refused from this act on, in one transaction; with ?keep=1 (an owner's) a person keeps the roles given them by name; their home's source is cleared in the request (1). An owner's asks the directory whether another can act (1). Refuses last-owner.",
    // A person's places on teams and their rows go after, from the queue (reach/withdrawn), refused by the
    // mark of their leaving meanwhile. Measured 76 read and 23 written for a member on no team, 56 and 22
    // for one on every team, at 5 and 120 of everything alike, and 66 and 19 for an agent, on no team
    // (reach-rows.test.ts); the system suites' costliest was 39 and 25 past the class's floor
    // (2026-12-19). A person's own agents that are members leave in the act, with their places on teams:
    // tests/system/rows.json's `grows` says so.
    rows: { read: 80, written: 32 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/owners/:accountId",
    accepts: [service(["api", "web"], "admin")],
    subrequests: 2 + TOLD_AT_ONCE,
    // The owners read twice, 100 at most each (OwnersSql.selectOwnerIds); measured at 247 and 27 with 150,
    // and 251 and 34 when they name someone blocked, whose block goes with its audit entry (githost#363): 47 written since the log has an index by who
    // (githost#916) and the directory is told that the block ended (githost#1176).
    rows: { read: 270, written: 52 },
    summary:
      "A site administrator (whom api or web has asked auth about) names an owner of an organization nobody can run, at once and with no invitation: the directory says no owner can act and this person can (1), and their home hears it (1). Refuses has-owner, where any owner can act, owners-changed, when they did meanwhile, and not-a-user.",
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/owners/tell",
    accepts: [service(["api", "web"], "admin")],
    subrequests: 1,
    // The owners, 100 at most; measured at 112 and 1 with 150.
    rows: { read: 115, written: 2 },
    summary:
      "Write this organization's owners to the directory's copy now (1), rather than when it next wakes: api or web asks a few that haven't told theirs, when an administrator looks for organizations without an owner.",
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/base",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary: "The org's base role (an org owner). Bumps the epoch.",
    rows: { read: 33, written: 17 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/base/only",
    accepts: [principal],
    // The one the caller pays, and the directory once, for whom agents act that nothing here says.
    subrequests: 2,
    summary:
      "The members who have nothing here but the base role, so lose all of it when it goes (githost#1063): {count, more, accountIds, keep, losses}, among the first 1,000 members, the first 10 by id. `keep` is how many have something else; `losses` says which repositories each of those loses, {repositories, count, people: [{accountId, count, names, keeps: {count, names}}], agents}, or null past 100 of them, 100 repositories or 3,000 rows of what they and their teams were given. Who loses every one that isn't public, having something only on public ones, is then in `count`, not `keep`. `agents` is who loses one with their person, {count, accountIds}, or null past 3,000 rows of agents' roles, 500 agents, or 100 the directory is asked about, and where one's person can't be named. An owner's.",
    // Up to 1,001 members by their index, for each the first of their own rows and their teams, and each team's grants
    // once: 5,026 with 1,100 members on a team whose 500 repositories were all deleted. Who loses which reads up to 3,001
    // rows more of what 100 of them and their teams were given, about two reads each: 11,614 at the most, with 1,000
    // members and 40 teams for each of the 100. The agents who lose one with them read up to 3,001 more, a few
    // reads each, and up to 500 of them are looked up: 27,367 with 2,420 roles of 480 agents (reach-rows.test.ts), and a
    // quarter more.
    rows: { read: 34_500, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/teams",
    accepts: [principal, service(["api"], "admin")],
    subrequests: 1,
    summary:
      "The org's teams by id after `after`, or by slug after `slug`, paged, each with its member count, and the total (a trigger-kept count).",
    // A page (≤100) and the trigger-kept total: measured 13 read with 6 teams, 107 with 121, a full page.
    rows: { read: 115, written: 0 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/roles",
    accepts: [
      service(["repo"], "authorize"),
      // api's collaborator reads, bounded by their viewer (reach-ops.ts rolesSeen): their own role on
      // a repository they read, anyone's on one they write.
      service(["api"], "reach"),
    ],
    subrequests: 0,
    summary:
      "{repos ≤20, accounts ≤64} to each pair's role by the one rule, pairs without one left out: an Inbox settle turn's who's-asking and readability in one call, api's collaborator reads (only what their viewer may see). With assignable: true, only the pairs whose account may be assigned (repo's check of assignees and reviewers); with people: true, no organization's (with granted: true, repo's check of whom a review is asked of). 422 too-many-pairs, never truncated.",
    // Each pair is judged by itself: 59 read, floor included, in a settle turn that asked about some six accounts.
    rows: {
      read: 30,
      written: 0,
      each: { read: 10, written: 0, most: 1280 },
    },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/teams/which",
    accepts: [
      service(["repo", "auth"], "teams"),
      // api's org routes, which name a team by slug: anyone inside, or a site administrator through
      // api.
      principal,
      service(["api"], "admin"),
    ],
    subrequests: 0,
    summary:
      "{slugs ≤100} to {teams: [{slug, teamId}]}, the ones this org has (Repo's code owners; auth naming an org's agent). With opens, a repository's id, at most 15 and only those that can open it, for a principal who can (404). 422 too-many-slugs, never truncated.",
    // With opens, a grant for each team named (MAX_OPENS).
    rows: { read: 60, written: 0 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/teams/expand",
    accepts: [service(["repo"], "teams")],
    subrequests: 0,
    summary:
      "{slugs ≤10, actorId, after?} to {members ≤100, next}: whom the teams hold between them, read live, a page at a time (notify's team mentions, one call a page); none unless actorId is the org's member. 422 too-many-slugs.",
    // A page of each team's members (MAX_TEAM_MENTION_PAGE + 1, for ≤ MAX_MENTION_TEAMS teams): measured
    // 50 read for 5 teams of 5, 1,034 for 10 teams of 120, each a full page.
    rows: { read: 1_050, written: 0 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/teams",
    accepts: [principal, service(["api"], "admin")],
    subrequests: 2,
    summary:
      "Create a team (an org owner); the Tenant picks its id, never one used before. 409 slug-taken for another team's slug or one of the org's agents' names (the directory, 1).",
    rows: { read: 20, written: 11 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/teams/:teamId",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Rename a team (an org owner, or the team's maintainer); 404 for a team that isn't. 409 slug-taken as for create (the directory, 1), and for a maintainer a slug another team has had.",
    // Measured 14 read and 9 written at 5 and 120 of everything: the team, its slug's other holders, and its new
    // name's audit row.
    rows: { read: 20, written: 12 },
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/teams/:teamId",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "Delete a team (an org owner; never a team maintainer). Nobody holds anything through it from this act on; its members and grants are deleted after, from the queue (reach/team-gone).",
    // The team's row, its note in teams_gone and the queued step: measured 20 read and 8 written for a team
    // with no members and no grants, 20 and 6 for one with 10 or 240 (the step queued already), at 5 and
    // 120 of everything alike (reach-rows.test.ts).
    rows: { read: 30, written: 10 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/teams/:teamId/members/:accountId",
    accepts: [principal, service(["api"], "admin")],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "{role?: member|maintainer}: add a team member, who must be an org member (not-a-member), or set their role (none: member, or the role they have); answers {role}. An org owner, the team's maintainer, or a site administrator through api.",
    // What the team is granted, they hold in the act, to RANKS_AT_ONCE (50), 3 rows written each: measured
    // 34 read and 30 written on a team granted 5 repositories, 78 and 165 on one granted 120
    // (reach-rows.test.ts).
    rows: { read: 85, written: 180 },
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/teams/:teamId/members/:accountId",
    accepts: [principal],
    subrequests: 2 + TOLD_AT_ONCE,
    summary:
      "Remove a team member (an org owner, or the team's maintainer); their home's source is cleared in the request (1).",
    // Measured 28 read and 17 written at 5 and 120 of everything, and 29 and 21 whole in the system suite
    // (access-removed, 2026-12-28): the message that tells the person is 3 and 6 of it (told/person, githost#1175).
    rows: { read: 35, written: 24 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/teams/:teamId/members",
    accepts: [principal, service(["api"], "admin")],
    subrequests: 1,
    summary:
      "A team's members with their roles, paged (?after=&limit=), ?role=member|maintainer|all.",
    // A page (≤100): measured 11 read with 5 members, 105 with 120, a full page.
    rows: { read: 115, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/teams/by-slug/:slug",
    accepts: [principal],
    subrequests: 0,
    summary:
      "One team by slug with its member count, and with ?account= whether that account is on it and its role there (api's team reads). A principal inside only: anyone else, and an unknown slug, 404.",
    // Measured 6 read at 5 and 120 of everything: the team by its slug, and the account's place on it.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/teams/:teamId/grants/:repoId",
    accepts: [principal, service(["api"], "admin")],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "Grant a team a role on a repository: an org owner, or a site administrator through api .",
    // Its people whose best role this now is hold it in the act, to RANKS_AT_ONCE (50), 3 rows written
    // each: measured 32 read and 30 written with 5 people and 76 and 165 with 120 (reach-rows.test.ts).
    rows: { read: 85, written: 180 },
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/teams/:teamId/grants/:repoId",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary: "Withdraw a team's grant. Bumps the epoch.",
    // Measured 23 read and 12 written at 5 and 120 of everything.
    rows: { read: 30, written: 15 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/team-slugs/:slug/grants/:repoId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{team, role}: the team by its slug and its role on the repository (anyone inside the org); 404 no such team, repository or grant.",
    // Measured 7 read at 5 and 120 of everything: the repository, the team by slug, its grant.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/team-slugs/:slug/grants/:repoId",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "{role}: as PUT /reach/teams/:teamId/grants/:repoId, the team by its slug (an org owner).",
    // Its people whose best role this now is hold it in the act, to RANKS_AT_ONCE (50), 3 rows written
    // each: measured 33 read and 28 written with 5 people and 77 and 163 with 120 (reach-rows.test.ts).
    rows: { read: 85, written: 180 },
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/team-slugs/:slug/grants/:repoId",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "As DELETE /reach/teams/:teamId/grants/:repoId, the team by its slug (an org owner). 404 no such team.",
    // Measured 23 read and 11 written at 5 and 120 of everything.
    rows: { read: 30, written: 15 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/team-slugs/:slug/repos",
    accepts: [principal],
    subrequests: 0,
    summary:
      "A team's repositories by id (?after=<repoId>&limit= ≤100), each with its facts and the team's role (api's GET /orgs/:org/teams/:team_slug/repos). A principal inside only: anyone else, and an unknown slug, 404.",
    // A page (≤100), each repository with its facts: measured 21 read with 4, 366 with 119, a full page.
    rows: { read: 380, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/repos/:repoId/teams",
    // api asks for its caller on their seal (reach), or for a site administrator (admin).
    accepts: [principal, service(["api"], "reach"), service(["api"], "admin")],
    subrequests: 1,
    summary:
      "A page of the teams granted a repository, by team id (?after, ?limit ≤100), with their roles and next (a repository maintainer, or a site administrator through api, which says ?deleted=true of one the directory has as deleted).",
    // A page (≤100): measured 16 read with 5 teams granted, 205 with 120, a full page.
    rows: { read: 220, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/repos/:repoId/grants",
    // api asks for its caller on their seal (reach), or for a site administrator (admin).
    accepts: [principal, service(["api"], "reach"), service(["api"], "admin")],
    subrequests: 1,
    summary:
      "A page of a repository's direct grants as they hold now, by account id (?after, ?limit ≤100): {grants: [{accountId, role, refs, paths, giverRoot}], next}, a row a live withdrawal takes left out and one it caps at its cap, for its export (a repository admin, or a site administrator through api, which says ?deleted=true of one the directory has as deleted).",
    // A page (≤100), each grant as it holds now (the marks over it): measured 61 read with 10 grants,
    // 507 with 240, a full page.
    rows: { read: 520, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/repos/:repoId/returning",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Who gets access back when a deleted repository is restored, for the question before it: {accounts: [{accountId, role}], teams: [{slug, name, role}], base, all, invited, more}, at most 100 of each, as the grants hold now; `invited` counts the invitations still open. Its owner's, or an organization's owners'; 404 for one that isn't deleted. The directory, for whom agents act where their chain isn't kept here (1).",
    rows: { read: 4_000, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/repos/:repoId/shut-out",
    // api asks for its caller on their seal (reach), or for a site administrator (admin).
    accepts: [principal, service(["api"], "reach"), service(["api"], "admin")],
    subrequests: 1,
    summary:
      "A page of the agents shut out of a repository, by account id (?after, ?limit ≤100): {accountIds, next}, for its export (a repository admin, or a site administrator through api, which says ?deleted=true of one the directory has as deleted).",
    // A page (≤100): measured 10 read with 5 agents shut out, 105 with 120, a full page.
    rows: { read: 115, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/waiting",
    // As a repository's grants are read.
    accepts: [service(["api"], "reach"), service(["api"], "admin")],
    subrequests: 1,
    summary:
      "A page of the invitations to a repository (?repoId=) nobody has answered and that haven't lapsed, for its export: oldest first (?after, ?limit ≤100): {invitations: [{inviteeId, role, refs, paths, invitedBy, createdAt, expiresAt}], next}. Its admin, or a site administrator, who says ?deleted=true of one the directory has as deleted.",
    // Walked by id past the lapsed ones and other places' until the page is full: 1,000 can wait here.
    rows: { read: 2500, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/repos/:repoId/made",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "The owner's agent that made a repository, for the repository deciding whether it may delete it, and for one asked to lend it workflows: {made: {agentId, own, mayDelete}}, or {made: null}.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/repos/:repoId/makers",
    accepts: [service(["api"], "reach"), service(["api"], "admin")],
    subrequests: 1,
    summary:
      "For a repository's export: {agentIds}, the owner's agents that made it (≤100), which reach it besides what their grants name (a repository admin, or a site administrator, who says ?deleted=true of one the directory has as deleted).",
    rows: { read: 220, written: 0 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/access/:repoId",
    accepts: [service(["api"], "acceptance")],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "Direct grants in bulk (≤100) at once, in one transaction: acceptance's writers and readers. Another owner's agent's home is learned first, from the directory in one read (none when every one is held), so the grant reaches its lists. No invitations. Idempotent.",
    // Each grant: the row, its audit row, its logins row, and the grantee's standing and grant in its
    // home's outbox, about 24 read and 20 written: measured 39 and 22 for one, 2,118 and 2,095 for 100
    // people, 83 and 68 for five of the organization's agents, at 5 and 120 of everything
    // (reach-rows.test.ts). The api suite measured 189 and 113 for acceptance's (2026-12-20): one or two
    // agents of another owner on a repository just made, which this suite doesn't reach; until that's
    // found, the rest is what it measured.
    rows: {
      read: 170,
      written: 100,
      // most: reach.ts MAX_BULK_GRANTS (100); more is 422.
      each: { read: 25, written: 20, most: 100 },
    },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/named",
    accepts: [service(["auth"], "named")],
    // The directory twice, once for them all: the agent's home, and its path.
    subrequests: 2 + TOLD_AT_ONCE,
    summary:
      "{repos ≤100 or \"all\", role, agentId, making, checkFor?} on the seal of the agent's person, or of an owner of its organization: each repository here, or \"all\" of this owner's as PUT /reach/agents/:accountId/all gives it, given to it as PUT /reach/access gives one, where that credential administers it (githost#648). agentId null writes nothing, and checkFor is the agent it asks for, where that is made already. 200 {refused: [{repoId, why: not-found|not-admin|removed|admin-set|too-many|org-no}]}, the rest given; one they can't read answers not-found. 422 for an agent that isn't theirs, 403 for an agent asking.",
    // Rows: 65 R / 25 W for one, 5,510 R / 2,203 W for a hundred (reach-rows.test.ts), and a quarter more.
    rows: {
      read: 30,
      written: 10,
      // most: reach.ts MAX_BULK_GRANTS (100); more is 422.
      each: { read: 64, written: 27, most: 100 },
    },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/writers-bring",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Whether people who can write to the organization's private repositories may bring their own agents there (githost#648): {allowed, brought: {count, more, people: [{accountId, agents}]}}, the agents brought now, counted to 1,000. An owner's.",
    // The setting, and the brought rows by their index, up to 1,001 of them.
    rows: { read: 1_030, written: 0 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/writers-bring",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "{allowed} (an owner): a no ends every agent brought to a private repository here at once, and the queue removes their rows; a yes lets people bring theirs again. 200 as GET.",
    // The setting, its audit entry, the queued step, the epoch, and GET's answer.
    rows: { read: 1_060, written: 10 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/access/:repoId/:accountId",
    // mcp's set_access: an agent gives or takes what one below it may do. auth's: a program's start gives its lead write.
    accepts: [
      principal,
      service(["mcp"], "access"),
      service(["auth"], "program"),
    ],
    // The directory twice: an agent's home, and its path where this Tenant doesn't hold its tree.
    subrequests: 2 + TOLD_AT_ONCE,
    summary:
      "A direct grant (a repository admin): an agent, an org member, an agent below the caller's own, at most at the caller's own role (githost#734), or a change to a person's grant; a person new to it is invited instead (422). `refs` or `paths` left out stays as it is; null lifts it. It replaces an invitation they have waiting here, and starts from its limits. 200 {role, refs, paths}, the grant in force. The grant is an outbox item to the grantee's home; another owner's agent's home is read from the directory once (1). Or a token with agents: write for this organization, its person an owner: never admin, on a repository it names, for the organization's own agent that reaches nothing past it and who isn't an admin there. Or a program's start, for its person, who owns this account or organization: write, for its own agent alone, `cause` the press.",
    // Measured 50 read and 18 written giving an organization's agent a repository, 65 and 23 changing a
    // person's grant, which tells them (told/person, githost#1175), at 5 and 120 of everything; the system suites' costliest was 55 and 33 whole
    // (2026-12-19): an agent's role is judged on its makers and its person, and kept with its path.
    rows: { read: 75, written: 40 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/by-admin/base",
    accepts: [service(["api"], "admin")],
    subrequests: TOLD_AT_ONCE,
    summary:
      "{base}: the base role of an organization a site administrator made with no owner (whom api has asked auth about), with no owner asked; audited as organization-made. Bumps the epoch.",
    // Measured 15 read and 4 written at 5 and 120 of everything: the base row, its audit row, the epoch.
    rows: { read: 20, written: 6 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/by-admin/access/:repoId/:accountId",
    accepts: [service(["api"], "admin")],
    subrequests: 2 + TOLD_AT_ONCE,
    summary:
      "A direct grant a site administrator gives (whom api has asked auth about), with no invitation for a person new to the repository or another owner's agent. An agent's home is read from the directory once (1).",
    // Measured 49 read and 24 written giving a person one at 5 and 120 of everything, the message that tells
    // them among it (told/person, githost#1175).
    rows: { read: 60, written: 30 },
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/access/:repoId/:accountId",
    // mcp's set_access: an agent gives or takes what one below it may do.
    accepts: [principal, service(["mcp"], "access")],
    // The directory once for an agent's path where neither its row nor this Tenant holds it.
    subrequests: 3 + TOLD_AT_ONCE,
    summary:
      "Withdraw a direct grant and an invitation waiting here; a non-member's home is told in the request (1), so it's gone at once. A repository the caller can't see is 404, as one that isn't here, unless an agent of theirs has something here to lose. From an agent, it's withdrawn from every agent it made too, in the same act: one mark at its path refuses the repository below it from the next request, and the queue deletes their rows a page at a time (docs/contributing/access.md).",
    // Measured 47 read and 26 written taking an agent's, 60 and 21 a person's, at 5 and 120 of
    // everything; the system suites' costliest was 47 and 32 whole (2026-12-19). From an agent it's one
    // mark at its path, however many agents are below it; the queue deletes their rows.
    rows: { read: 65, written: 40 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/agents/:accountId/like",
    accepts: [service(["repo"], "made-copy")],
    subrequests: 0,
    summary:
      "From an agent's home, as it's made by another agent: a page of what its maker holds here (≤25 repositories, from {after}: the ones {repos} names, or every one, its \"all of\" row last) given to it at its {path}, each at what its maker holds now, with its branch and path limits, never over a row it has nor where it's kept out. {next}: the repository to go on after, or null (docs/contributing/access.md).",
    // About 29 read and 13 written a repository (one of them the mark clock, for each row's time),
    // and the last page reads each row its maker has. Measured 807 for a page of 25.
    rows: { read: 850, written: 400 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/agents/:accountId/within",
    accepts: [service(["auth"], "reach")],
    subrequests: 0,
    summary:
      "At an agent's home, before a token that manages its organization's agents is given the agent's own: {scopes, repos} to {within}, whether every role the agent holds is one that token could give, and none is at another owner's.",
    // One statement that stops at the first past it, over its rows here; at most every one.
    rows: { read: 700, written: 0 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/agents/:accountId/path",
    accepts: [service(["repo"], "made-copy")],
    subrequests: 0,
    summary:
      "From an agent's home, as it answers to someone else now: its rows here take its new {path}, so a withdrawal from its new maker reaches them. What's already withdrawn or limited above it here is done to them first. Told twice, it changes nothing. 204.",
    // 3 read and 2 written a repository it has a row on, all at once, so it escapes nothing.
    rows: { read: 600, written: 420 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/agents/:accountId/all",
    accepts: [principal],
    subrequests: 0,
    summary:
      "An agent's \"all of <owner>'s repositories\" row here: {role, givenAt}, or null. Anyone inside the Tenant.",
    rows: { read: 8, written: 0 },
  },
  {
    aspect: "reach",
    method: "PUT",
    path: "/reach/agents/:accountId/all",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "Give one of this owner's agents \"all of <owner>'s repositories\" at {role}, covering repositories made later: one row (the owner, on a full credential; never the agent itself). Lowered, the agents below it are capped in the same act (a mark), then their rows in pages. The directory once for its path where this Tenant doesn't hold its tree. 200 the row.",
    // A mark writes the mark clock too (mark_clock). The agent's telling (#674) is a queue row and its index:
    // measured 21 written lowering it (access-rows.test.ts).
    rows: { read: 40, written: 22 },
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/agents/:accountId/all",
    accepts: [principal],
    subrequests: 1 + TOLD_AT_ONCE,
    summary:
      "Take \"all of <owner>'s repositories\" from an agent and from every agent below it, in the same act (one mark on every repository here): its own collaborator rows stay, and those below it on the same repositories. The owner, or an agent above it (githost#906). The directory once for its path where this Tenant doesn't hold its tree. 204.",
    // A mark writes the mark clock too (mark_clock). The agent's telling (#674) is a queue row and its index:
    // measured 21 written lowering it (access-rows.test.ts).
    rows: { read: 40, written: 22 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/agents/:accountId/all/losing",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Before that DELETE, for whoever may make it: {role, givenAt, agents: [{accountId, login, role, repositories}], next, by, known}, a page (?after=) of the agents below that lose what they have with it; `by`, to its owner on the first page, says it by repository and what the agent keeps; `role` null where it has none. The directory once, as there.",
    // 50 agents, each a seek in two indexes, its "all of" row, its name, and its rows until 100 go, each with its repository (16,067 at the most, access-rows.test.ts); then 20 repositories by name, and 21 of the agent's own.
    rows: { read: 17_000, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/everywhere",
    accepts: [principal],
    subrequests: 0,
    summary:
      "The agents with a role on every repository here (?after=&limit=; ?working=1, not the revoked), highest role first, then by login: {agents: [{accountId, login, role, maker, givenAt}], total, next}. Anyone inside the Tenant.",
    // Every such row twice, with its name, for the order and the count: they're kept in no order. 100 of them.
    rows: { read: 900, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/approvers",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "Whom a run held for approval tells (?repoId=&except=&owner=): the people who administer the repository, by id, at most 20, never an organization or an agent, nor `except` (whose change it is). And whom a deleted private fork tells of itself: `owner` is its owner then, since a deleted repository isn't listed here.",
    // Five sources of at most 20 each (reach-sql.ts administrators), the repository's row and its owner's.
    rows: { read: 120, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/assignable",
    accepts: [principal, service(["repo"], "reads")],
    subrequests: 0,
    summary:
      "Who an issue or pull request may be assigned to (?repoId=): ids, at most 500, for the directory to name; with ?reviews=1, `readers` too for triage and up: whoever else has a role, who can be asked to review, and to a reader inside the org the `teams` that can open it (≤100). Empty for a reader outside the Tenant below triage: it names the org's members.",
    // Ranks up to MAX_ASSIGNABLE_SCANNED candidates, about 13 rows each: measured 266 read with 20,
    // 7,113 with 480, and 24,199 with 2,200, where the scan stops (reach-rows.test.ts).
    rows: { read: 25_000, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/people",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Who holds a role on a repository, by login, with each source (?repoId=&affiliation=all|direct|outside&after=&limit=): any reader but a public-only one (403), trimmed to direct grants and the owner outside the org.",
    // 2,808 for a page of agents, 6,342 where its window of PEOPLE_WINDOW logins is full.
    rows: { read: 8_000, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/people/by-role",
    accepts: [principal, service(["mcp"], "access")],
    subrequests: 1,
    // 29,027 for a page of ROLE_WINDOW agents past the people, each with a limit of its own, asked who can write to a
    // ref while somebody is blocked; 26,525 without the ref (reach-rows.test.ts).
    rows: { read: 35_000, written: 0 },
    summary:
      "Members' groups (?repoId=&role=admin|maintain|write|triage|read|none&find=&everywhere=1&ref=&writesRef=1&after=&limit=): highest role first, people before agents, each by login, `find` only logins it's in, `everywhere` only agents with a role on every repository of the owner's, whose number is said; with `ref`, how many can write to it and how many only elsewhere, and with `writesRef` those alone; without role, each group's first 20 and a cursor for the rest. Reads one window of 500 people in that order (up to about 60 rows each: their sources, grant and chain), so a group may be short with `next`. Who may ask, as /reach/people.",
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/users",
    accepts: [principal],
    subrequests: 0,
    summary:
      "The Users list (?after=&limit=), by login: the Tenant's person and agents, an org's members, and everyone with a direct grant here, each with its standing, its role on every repository, and up to 5 repositories where a grant gives more; for whoever is inside (an org's own agent too, never a member's), filtered to what a non-owner can see and to the viewer's token and grant.",
    // Reads up to PEOPLE_WINDOW people by login, about 16 rows each for one who holds nothing here (who's
    // passed over), fewer for one listed: measured 318 read with 21 people, 2,568 with 481, and 15,824
    // with 1,000 who hold nothing first, where the window ends (reach-rows.test.ts).
    rows: { read: 16_500, written: 0 },
  },
  {
    aspect: "reach",
    method: "GET",
    path: "/reach/invitations",
    accepts: [principal],
    subrequests: 7,
    summary:
      "The Tenant's open invitations (?kind=org|repo&repoId=): an org owner sees all, a repository admin the repository's, an invitee their own, a person their agents', an owner of an org its agents'; each `answerable` or not. Invited agents' owners from the directory (1, for those not held); each other owning org asked whether the viewer owns it (1 each, at most 4: `omitted` past it). In one repository's list, for its admins, each invited agent has the role of the person it works for (1, for those whose chain isn't held).",
    // Every live invitation, read whole through invitations_live (no lapsed one), at most MAX_INVITATIONS:
    // measured 14 read with 10, 244 with 240, 1,003 with 998. A viewer who isn't an owner has its role
    // judged on each repository invited to, once (about 14 rows, one of them the look at whether a team
    // or a member's leaving is still going, ReachSql.placeStands): 13,920 read with 989 of them
    // (reach-rows.test.ts).
    rows: { read: 14_500, written: 0 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/invitations",
    accepts: [principal],
    subrequests: 3,
    summary:
      "Invite (an org owner, or a repository admin for a repository). `refs` or `paths` left out stays as the pending invitation, or the grant they hold, has it. An outbox item tells the invitee's home, delivered before the answer (1), so their list has it at once; another owner's agent the Tenant doesn't know has its home read from the directory first (1). A repository's invitation is told in the Inbox of whoever answers it, from the queue.",
    // The live invitations counted, through invitations_live, against MAX_INVITATIONS (a row each, so 1,000
    // at most), then the invitation and its outbox item: measured 49 read and 20 written with 10 live,
    // 279 with 240, and 1,034 and 22 with 998 (reach-rows.test.ts). A lapsed one isn't read.
    rows: { read: 1_060, written: 28 },
  },
  {
    aspect: "reach",
    method: "DELETE",
    path: "/reach/invitations/:inviteId",
    accepts: [principal, service(["auth"], "remove")],
    subrequests: 4,
    summary:
      "Revoke an invitation (auth's S(auth, remove), for an account being removed, only one of its own), or decline it as the invitee or whoever answers for the invited agent: its person, or an owner of its organization (a directory read when the Tenant doesn't hold the agent, 1; the owning org's Tenant asked, 1). The invitee's home is told before the answer (1), so it's gone from their list at once.",
    // Measured 30 read and 14 written at 5 and 120 of everything: the invitation, its audit row, and the
    // invitee's home's outbox, delivered.
    rows: { read: 35, written: 18 },
  },
  {
    aspect: "reach",
    method: "POST",
    path: "/reach/invitations/:inviteId/accept",
    accepts: [principal],
    subrequests: 4 + TOLD_AT_ONCE,
    summary:
      "Accept as the invitee, or for an agent as whoever answers for it: its person, or an owner of its organization (a directory read when the Tenant doesn't hold the agent, 1; the owning org's Tenant asked, 1). The invitation goes and the membership or grant is the invitee's, written in one transaction; the invitee's home is told before the answer (1), so their list and reach show it at once.",
    // Measured 67 read and 36 written accepting a repository's at 5 and 120 of everything, 53 and 32 the
    // organization's; the system suites' costliest was 58 and 46 (2026-12-19).
    rows: { read: 85, written: 57 },
  },
  // usage
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/reserve",
    accepts: [service(["repo"], "admit")],
    subrequests: 0,
    summary:
      "Hold bytes (and a repository's slot) before a push or an upload, in one transaction. 403 over-limit with the readable refusal.",
    // What's reserved is a row however many are in flight; up to RELEASE (10) expired ones are
    // released first, and past them usage/expired is queued for the rest.
    // An agent's create also counts what its tree has of its own and made today (20 of each, placeMade), names some
    // of them in a refusal, and clears up to 10 that never came to be.
    rows: { read: 40 + 20 + 160, written: 6 + 20 + 65 },
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/settle",
    accepts: [service(["repo"], "usage")],
    subrequests: 0,
    summary:
      "Settle a reservation, or apply a counter change (repack, create, delete), once: by its reservation, else by its id.",
    rows: { read: 20, written: 11 },
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/images",
    accepts: [service(["repo"], "usage")],
    subrequests: 0,
    summary:
      "The bytes of images this payer or its agents have in the comments of someone else's public repository, {repoId, bytes, reservationId?}: a total, so a repeat counts nothing twice, and 0 once they're gone.",
    // The reservation with its index, the repository's row, the totals and the limits; and a notice queued when it crosses 80% or 100%.
    rows: { read: 12, written: 8 },
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/ci/admit",
    accepts: [service(["repo"], "admit")],
    subrequests: 0,
    summary:
      "May a new CI dispatch start: 403 over-limit past the period's minutes, or once the month's limit on what cloud machines cost is reached. A running job is never stopped.",
    // The limits and the meters, what's reserved as one row once up to RELEASE (10) expired
    // reservations are released (usage/expired queued past them). Then as /usage/minutes/admit's, whose
    // refusal it is, without the wait.
    rows: { read: 10 + 20 + 25 + 70, written: 20 + 70 },
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/minutes/admit",
    accepts: [service(["repo"], "admit")],
    subrequests: 0,
    summary:
      "May an agent's or a codespace's machine start, {runnerId}: 204, or 403 over-limit with `planLimit` once the month's limit on what cloud machines cost is reached, or past the plan's minutes for the period, which it shares with CI. Refused, the runner is told when it may (a limit raised, another plan, or the month turning). Reads what runs now as a row a size, and only where a limit is set.",
    // Up to LAPSE places that ran out taken out with their machines (machines/lapsed), then at a limit
    // the month: the limits, what was charged, and what runs now by size. 17 R at a limit beside 1, 20
    // or 60 machines, 14 R with none; a refusal keeps the wait and queues the tell (tenant-domain.test.ts).
    // What ran out and is taken out is written: 7 R and 7 W a place (machine-time-actor.ts).
    rows: { read: 25 + 70, written: 5 + 70 },
  },
  {
    aspect: "usage",
    method: "GET",
    path: "/usage/machines",
    accepts: [
      service(["auth"], "usage"),
      service(["api"], "places"),
      principal,
    ],
    subrequests: 0,
    summary:
      "What the payer's cloud machines cost this month, in micro-dollars: {period, endsAt, limitMicros, siteLimitMicros, ownLimitMicros, usedMicros, running, rates, refused}, what runs now included; `refused` is why no machine would start now, {message, limit}, or null; limitMicros is the lower of the site's and the account's own. For the owner (an org's owners). Reads what runs now as a row a size, however many run.",
    // The limits, the month and what runs now by size; and up to LAPSE places that ran out, with their
    // machines, taken out first (7 R and 7 W each); then whether a start would be refused: the limits
    // again, the plan's, its minutes and whose account it is.
    rows: { read: 35 + 70, written: 70 },
  },
  {
    aspect: "usage",
    method: "PUT",
    path: "/usage/machines",
    accepts: [service(["api"], "places")],
    subrequests: 0,
    summary:
      "The most whoever runs this githost lets the payer's cloud machines cost a month, {limitMicros}, micro-dollars; null for no limit. At the limit nothing new starts on one. The state, as GET.",
    // The limit and its look-again written, then the state as GET's, places that ran out taken out first.
    rows: { read: 20 + 70, written: 5 + 70 },
  },
  {
    aspect: "usage",
    method: "PUT",
    path: "/usage/machines/own",
    accepts: [principal],
    subrequests: 0,
    summary:
      "The most the payer lets its own cloud machines cost a month, {limitMicros}, micro-dollars; null for none. The lower of this and the site's holds. The person's, or an org owner's, never an agent's. Answers as GET /usage/machines/most.",
    // The limit and its look-again written, then the month as GET /usage/machines/most's.
    rows: { read: 430 + 70, written: 5 + 70 },
  },
  {
    aspect: "usage",
    method: "GET",
    path: "/usage/machines/most",
    accepts: [principal],
    subrequests: 0,
    summary:
      "The state, as GET /usage/machines, with who used the most of it this month: {most: [{agentId, micros}, {codespace, micros} or {repoId, repo, path, name, jobs, ms, micros}, a workflow's], more}, at most 100, most first. For the owner (an org's owners).",
    // 101 agents, 101 codespaces and 101 workflows by index, the name of each of the 100 shown that's a
    // workflow's repository, the month, and what runs now by size. Up to LAPSE places that ran out taken out first (7 R, 7 W each).
    rows: { read: 430 + 70, written: 70 },
  },
  {
    aspect: "usage",
    method: "GET",
    path: "/usage/machines/workflow",
    accepts: [principal],
    subrequests: 0,
    summary:
      "What one workflow used of this month on cloud machines, ?repoId=&path=: {jobs, ms, micros}, each job as it ended; null when it used none. For the owner (an org's owners).",
    // Its row, by key.
    rows: { read: 5, written: 0 },
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/ci/charge",
    accepts: [service(["repo"], "usage")],
    subrequests: 0,
    summary:
      "Charge CI seconds once per key, in their period, and in money the machine they ran on: an agent's or a codespace's stretch (`machine`), or a workflow's finished job (`workflow`, {repoId, path, name, size, ms}). The 80% and 100% notices go out through notify, once a period each.",
    // The charge kept once per key, and a page of old ones pruned (100). The 80% and 100% notices,
    // at most two a period, also read the meters: what's reserved is a row however many uploads are
    // in flight, after up to RELEASE (10) expired ones are released and usage/expired queued past
    // them. 1 R / 4 W past the floor measured. A cloud
    // machine's stretch writes its month and its user's, each user's twice for the index of who used the
    // most: 11 W measured across a month's turn, and an agent's two more for what it used (agent-time). A notice's
    // record and its queueing come on top.
    rows: { read: 30 + 20, written: 16 + 20 },
  },
  {
    aspect: "agent-time",
    method: "POST",
    path: "/usage/agents/:agentId/ci",
    accepts: [service(["repo"], "usage")],
    subrequests: 0,
    summary:
      "The CI of a finished run attempt this owner's agent set going, {chargeKey, seconds}, once by the key: added to what the budget it spends from used (githost#456). Charged to nobody here: the run's payer has its own.",
    // The key kept and two old ones pruned, the agents above it by id, and two totals.
    rows: { read: 40, written: 10 },
  },
  {
    aspect: "agent-time",
    method: "GET",
    path: "/usage/agents/:agentId/time",
    accepts: [service(["auth"], "usage")],
    subrequests: 0,
    summary:
      "What an agent used besides model calls, {machineMs, ciSeconds, own, countedSince}: ?over=budget, everyone spending from its budget; ?over=self, itself, out of the budget it spends from. `own` is the part of it that's its own. Its machine's stretch so far is in both. With ?spent_since=, a quarter hour's start in the days kept, `below` is what the agents below it spent since then. Auth says who may read it, with its budget.",
    // Its budget's total and its own, each by key, its running machine by index and, for its own, the agents above it by id.
    // What those below it spent, and since when that's counted: a row each.
    rows: { read: 27, written: 0 },
  },
  {
    aspect: "usage",
    method: "POST",
    path: "/usage/engine",
    accepts: [service(["repo"], "usage")],
    subrequests: 0,
    summary: "Record engine time per push (for the operator; never limited).",
    // The push's id kept once, and the period's seconds: 7 R, 5 W.
    rows: { read: 10, written: 5 },
  },
  {
    aspect: "usage",
    method: "GET",
    path: "/usage",
    accepts: [service(["auth", "repo"], "usage"), principal],
    subrequests: 0,
    summary:
      "Limits, counters and warnings: for Account's billing, Repo's view (its administrators' plan warnings), or the owner (an org's owners).",
    // The limits and totals, and what's reserved as one row once up to RELEASE (10) expired
    // reservations are released (usage/expired queued past them).
    rows: { read: 10 + 20, written: 20 },
  },
  {
    aspect: "usage",
    method: "GET",
    path: "/usage/deletion",
    accepts: [principal],
    subrequests: 0,
    summary:
      "What deleting the organization stops, for its owners' confirmation (githost/githost#362): its repositories, its live agents and those working, and their budget not yet spent.",
    // The repositories' count, and the agents' counts as one row.
    rows: { read: 40, written: 0 },
  },
  // projects (GitHub's Projects: src/projects)
  {
    aspect: "projects",
    method: "GET",
    path: "/projects/standing",
    // mcp's projects tool, on the caller's seal, as POST's.
    accepts: [principal, service(["mcp"], "projects")],
    subrequests: 0,
    summary:
      "Projects.ListStanding, for a front that lists this owner's Projects: who the caller is to this owner, as its Tenant judges its own people (a person and their agents own theirs; an org's owners own it, its members by isInside), for a member the teams they're in (≤ 100), and for anyone but an owner since when a role by name counts, unless their token gives such a role nothing. A Project's roles start from it.",
    // A person's teams, each its place and its team (≤ 100 of each).
    rows: { read: 220, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/projects/standing",
    // mcp's projects tool, on the caller's seal: whether its private Projects show.
    accepts: [anonymous, principal, service(["mcp"], "projects")],
    subrequests: 0,
    summary:
      "{repos: number[] (≤ 1000)} → Projects.StandingAnswer: the caller's standing, as GET /projects/standing's; an agent's cap on what a collaborator's role gives it, by its grant's and token's organization_projects; and which of those repositories (a Project's items') the caller reads here, as GET /reach/role judges it, an agent's chain, grant and token narrowing it; signed out, the public ones. A repository not this Tenant's isn't read here. A Project redacts an item whose repository isn't in it. With {teams: number[] (≤ MAX_TEAM_COLLABORATORS)}, the Project's own: which of them the caller is in, a person inside an organization only.",
    // The Project's teams add at most a team_members row and a teams row each (≤ 100 of each).
    rows: { read: 210, written: 0 },
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/projects/roles-ended",
    accepts: [service(["repo"], "roles-ended")],
    subrequests: 0,
    // For each account (≤ 200): its row, its home, and who of it and those above it left or is blocked.
    rows: { read: 4000, written: 0 },
    summary:
      "{accountIds: number[] (≤ 200)} → Projects.RolesEndedAnswer: of these accounts, those whose named roles on the owner's Projects ended, and when: they, or whoever their agent answers to, last left the organization, or are blocked now.",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/projects/roles-changing",
    accepts: [service(["repo"], "roles-changing")],
    subrequests: 0,
    // One message queued, whoever it names.
    rows: { read: 10, written: 4 },
    summary:
      "Projects.RolesChanging {projectId, number, by, were: [{accountId, from}] (≤ 100)}: a Project of this owner's is about to change these roles by name. Queued (told/project): a few seconds on, the Project is asked what they are, and each whose role is another is told in a line. 204.",
  },
  {
    aspect: "projects",
    method: "POST",
    path: "/projects",
    accepts: [principal],
    subrequests: 3,
    // The caller's standing and the owner's numbering: 5 read (projects-rows.test.ts).
    rows: { read: 12, written: 2 },
    summary:
      "{title, ownerLogin}: createProjectV2, for anyone inside. The directory numbers it (1), the Project is made (1), and on a failure there its row goes again (1). 201 Projects.ProjectVal; 404 for one outside.",
  },
  // issue types (GitHub's: an organization's)
  {
    aspect: "issue-types",
    method: "GET",
    path: "/issue-types",
    accepts: [
      anonymous,
      principal,
      service([...FRONTS, "repo"], "issue-types"),
    ],
    subrequests: 0,
    summary:
      "The organization's issue types, oldest first (at most 25), to anyone: a public repository's issues show theirs. [] for a person's Tenant.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "issue-types",
    method: "POST",
    path: "/issue-types",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{name, is_enabled, description?, color?}: a new issue type (an owner of the organization). 201 with it; 422 for a name taken or past 25.",
    // Counts the types there are, at most MAX_ISSUE_TYPES (25), then the row, its index and the sequence.
    rows: { read: 40, written: 10 },
  },
  {
    aspect: "issue-types",
    method: "PUT",
    path: "/issue-types/:typeId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{name, is_enabled, description?, color?}: the issue type replaced whole, as GitHub's PUT (an owner of the organization).",
    rows: { read: 10, written: 8 },
  },
  {
    aspect: "issue-types",
    method: "DELETE",
    path: "/issue-types/:typeId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The issue type deleted (an owner of the organization): an issue that carried it carries none. 204.",
    // The row and its index: no issue is touched (each repository reads the types again, issues-types.ts).
    rows: { read: 10, written: 6 },
  },
  // org-hooks (GitHub's /orgs/{org}/hooks, githost#604): the organization's owners, as webhooks-routes.ts's are a
  // repository's administrators; each row there says what the route does. 404 on a person's own Tenant.
  {
    aspect: "org-hooks",
    method: "GET",
    path: "/webhooks",
    accepts: [principal],
    subrequests: 0,
    summary:
      "The organization's webhooks, oldest first (an owner, on a credential for every repository).",
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "org-hooks",
    method: "POST",
    path: "/webhooks",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Create one (an owner in person, never an agent): Webhooks.Write with its url. 201 with Webhooks.Val; 422 past MAX_HOOKS or for a URL that isn't public. An active hook is pinged: one send.",
    rows: { read: 80, written: 28 },
  },
  {
    aspect: "org-hooks",
    method: "GET",
    path: "/webhooks/:webhook_id(\\d+)",
    accepts: [principal],
    subrequests: 0,
    summary: "One webhook (an owner).",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "org-hooks",
    method: "PATCH",
    path: "/webhooks/:webhook_id(\\d+)",
    accepts: [principal],
    subrequests: 0,
    summary:
      "Change one (an owner in person): Webhooks.Write, absent fields kept. 200 with Webhooks.Val.",
    rows: { read: 50, written: 20 },
  },
  {
    aspect: "org-hooks",
    method: "DELETE",
    path: "/webhooks/:webhook_id(\\d+)",
    accepts: [principal],
    subrequests: 0,
    summary: "Delete one and its deliveries (an owner in person). 204.",
    rows: { read: 2 * KEEP_DELIVERIES + 60, written: 2 * KEEP_DELIVERIES + 30 },
  },
  {
    aspect: "org-hooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/pings",
    accepts: [principal],
    subrequests: 1,
    summary: "Ping one (an owner in person): one send. 204.",
    rows: { read: 16, written: 2 },
  },
  {
    aspect: "org-hooks",
    method: "GET",
    path: "/webhooks/:webhook_id(\\d+)/deliveries",
    accepts: [principal],
    subrequests: 0,
    summary:
      "A page of its deliveries, newest first (an owner): ?limit, ?cursor and ?status (success or failure). Repo.Page of Webhooks.DeliverySummary, each with its repository.",
    rows: { read: 120, written: 0 },
  },
  {
    aspect: "org-hooks",
    method: "GET",
    path: "/webhooks/:webhook_id(\\d+)/deliveries/:delivery_id(\\d+)",
    accepts: [principal],
    subrequests: 0,
    summary:
      "One delivery with its request and response (an owner): Webhooks.DeliveryVal.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "org-hooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/deliveries/:delivery_id(\\d+)/attempts",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Send a delivery again, under its guid, to the address the hook has now (an owner in person): one send. 202.",
    rows: { read: 20, written: 2 },
  },
  {
    aspect: "org-hooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/prepare",
    accepts: [service(HOOK_DELIVERIES.iss, HOOK_DELIVERIES.purpose)],
    subrequests: 0,
    summary:
      "For the delivery consumer: {message, body} in, the signed request out, or 204 when there is nothing to send. The body is the repository's (its POST /webhooks/body), or null where it is here.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "org-hooks",
    method: "POST",
    path: "/webhooks/:webhook_id(\\d+)/deliveries",
    accepts: [service(HOOK_DELIVERIES.iss, HOOK_DELIVERIES.purpose)],
    subrequests: 0,
    summary:
      "For the delivery consumer: record what a delivery saw (Webhooks.DeliveryResult). 201 with its id, or 204 when the hook has gone.",
    rows: { read: 80, written: 7 },
  },
  // blocks (GitHub's /user/blocks and /orgs/{org}/blocks, githost#363): the account itself, or the org's owners
  {
    aspect: "blocks",
    method: "GET",
    path: "/blocks",
    accepts: [principal],
    subrequests: 0,
    summary:
      "Whom this account or organization blocks, newest first, at most 1,000 (the account itself, or an owner of the organization): [{accountId, blockedAt, byId}].",
    // The list (MAX_BLOCKS), and who's asking.
    rows: { read: 1_010, written: 0 },
  },
  {
    aspect: "blocks",
    method: "GET",
    path: "/blocks/:accountId",
    accepts: [principal],
    subrequests: 0,
    summary:
      "Whether it blocks them (the account itself, or an owner of the organization): the block, or 404.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "blocks",
    method: "PUT",
    path: "/blocks/:accountId",
    accepts: [principal],
    subrequests: 0,
    summary:
      "Block them (the account itself, or an owner of the organization; never an organization, which the front refuses). 422 `has-standing` for a member or someone with a direct role here, which is taken away first; 422 for this account itself or past 1,000. Their pending invitations here are withdrawn and their roles on deleted repositories taken away in the same act, each repository asking hears it at once, and it's audited. Again, nothing changes. 204.",
    // Their standing (a member row, any direct grant), the count, the row and its audit entry, their invitations
    // (at most one to the org and one per repository, each removed and its home told: 10 read, 9 written), a page of
    // their roles on deleted repositories (reach/blocked-roles' bound), and the askers told (reach-askers' bound).
    rows: {
      read: 1_700 + 10 * MAX_INVITATIONS,
      written: 510 + 9 * MAX_INVITATIONS,
    },
  },
  {
    aspect: "blocks",
    method: "DELETE",
    path: "/blocks/:accountId",
    accepts: [principal],
    subrequests: 0,
    summary:
      "Unblock them (the account itself, or an owner of the organization): audited, and each repository asking hears it at once. Not blocked, nothing changes. 204.",
    rows: { read: 40, written: 40 },
  },
  // account-keys: the keys a person or an organization keeps for their agents (githost#757)
  {
    aspect: "account-keys",
    method: "GET",
    path: "/account-keys",
    accepts: [principal],
    subrequests: 6,
    summary:
      "The keys this person or organization keeps for their agents, by name, with who has each: AccountKeys.Answer. The keys object (1), and what agents homed elsewhere have (at most 5). The person themself, or an owner in person, on a full credential; as every route here but an agent's own two.",
    // Rows: Who has the keys, by their homes here, and how many agents may write in each repository (at most
    // reach-sql COUNTED_ROWS rows of each table, then it says it doesn't know): 622 read at 100 keys, agents and
    // repositories with three real agents, and up to 15,000 more with the most agents it counts.
    // Then the repositories with keys of their own: two rows for each, at most MAX_KEEPING_READ (1,000).
    rows: { read: 17_000, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "GET",
    path: "/names-kept",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Every key's and secret's name saved here and in the repositories, a page at a time in order: NamesKept.List. ?find=<part of a name> and ?after=<a page's next>. For the same readers as /account-keys/names/:name, from the same rows and the same two calls.",
    // Rows: a search's window of MAX_SEARCHED names, each with its repository, and MAX_LOOKED repositories looked at for
    // one that hasn't told: 12,159 read with more than either (names-kept.test.ts). A quarter more.
    rows: { read: 15_500, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "GET",
    path: "/account-keys/names/:name",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Every place here that saves a key or a secret of this name, and what hasn't said: NamesKept.Answer. ?except=<key id> leaves one key out, the one looked at or just removed. What each repository last told, from the rows here, and the account's own: its keys object (1), and an organization's Actions secrets (1).",
    // Rows: At most MAX_COUNTED places with each one's repository, and MAX_LOOKED repositories looked at for one that
    // hasn't told: 15,161 read with more than either (names-kept.test.ts). A quarter more.
    rows: { read: 19_000, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "POST",
    path: "/account-keys",
    accepts: [principal],
    subrequests: 6,
    summary:
      "Save a key and give it in the same write: KeysParse.readAccountSave, with `agents` and, an organization's, `repoIds` of its own, until `reposUntil`. All or nothing; 422 names each agent that couldn't use it (`errors`). 201 AccountKeys.View, as stored.",
    // Rows: Who has the keys, by their homes here, and how many agents may write in each repository (at most
    // reach-sql COUNTED_ROWS rows of each table, then it says it doesn't know): 55 read at 100 keys, agents and
    // repositories with three real agents, and up to 15,000 more with the most agents it counts.
    // An agent's home here notes the account once for each.
    rows: { read: 16_000, written: 200 },
  },
  {
    aspect: "account-keys",
    method: "POST",
    path: "/account-keys/asks",
    accepts: [principal, service(["mcp"], "keys")],
    subrequests: 6,
    summary:
      "At an agent's home, by that agent on its own token: ask for a key of its person's, or its organization's, it lacks: {name, where, why, repoId?}. 201 Keys.AskMade, with who heard. The keys object (1), the directory (1), a delivery to at most 3 (3), and who was told kept (1).",
    // What it now waits for is a row and its index: 2 written.
    rows: { read: 60, written: 3 },
  },
  {
    aspect: "account-keys",
    method: "GET",
    path: "/account-keys/asks",
    accepts: [principal],
    subrequests: 1,
    summary: "What agents have asked for here, oldest first: Keys.AsksAnswer.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "GET",
    path: "/account-keys/asks/:id",
    accepts: [principal],
    subrequests: 6,
    summary:
      "One ask, waiting or over, and the key of its name now with who has it: AccountKeys.AskAnswer. The keys object (1), and what agents homed elsewhere have (at most 5).",
    // Rows: one key's view, as GET /account-keys/:key.
    rows: { read: 16_000, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "PUT",
    path: "/account-keys/asks/:id",
    accepts: [principal],
    subrequests: 6,
    summary:
      "Give the agent the key it asked for: {value?, where?, until?, mayPassOn?, sure?}, saved first at `where` when there's none of the name. AccountKeys.View.",
    rows: { read: 16_000, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "DELETE",
    path: "/account-keys/asks/:id",
    accepts: [principal],
    subrequests: 1,
    summary: "Say no to an ask: {because?}, which the agent hears. 204.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "POST",
    path: "/account-keys/take",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Take several uses away at once: {uses: [{number, user}]}, `user` an agent's id, or everyone, alone: every agent and repository that has the key. One that's gone already is no refusal. 204.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "GET",
    path: "/account-keys/:key",
    accepts: [principal],
    subrequests: 7,
    summary:
      "One key, by its number or (1 call more, as below) its name, and everyone who has it: AccountKeys.View.",
    // Rows: Who has the keys, by their homes here, and how many agents may write in each repository (at most
    // reach-sql COUNTED_ROWS rows of each table, then it says it doesn't know): 223 read at 100 keys, agents and
    // repositories with three real agents, and up to 15,000 more with the most agents it counts.
    rows: { read: 16_000, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "GET",
    path: "/account-keys/:key/uses",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Its record of use, latest first (?after=): Keys.UsedAnswer, each row with the repositories the agent worked in.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "PUT",
    path: "/account-keys/:key",
    accepts: [principal],
    subrequests: 7,
    summary:
      "Another value, place or line of what it's for: KeysParse.readChange, whose `version` may be left out when it's said by its name. AccountKeys.View.",
    // Rows: Who has the keys, by their homes here, and how many agents may write in each repository (at most
    // reach-sql COUNTED_ROWS rows of each table, then it says it doesn't know): 223 read at 100 keys, agents and
    // repositories with three real agents, and up to 15,000 more with the most agents it counts.
    rows: { read: 16_000, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "DELETE",
    path: "/account-keys/:key",
    accepts: [principal],
    subrequests: 2,
    summary: "The key and every use of it. 204.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "PUT",
    path: "/account-keys/:key/agents/:agentId",
    accepts: [principal],
    subrequests: 7,
    summary:
      "Give it to an agent: {ownerId, until?, mayPassOn?}. AccountKeys.View.",
    // Rows: Who has the keys, by their homes here, and how many agents may write in each repository (at most
    // reach-sql COUNTED_ROWS rows of each table, then it says it doesn't know): 235 read at 100 keys, agents and
    // repositories with three real agents, and up to 15,000 more with the most agents it counts.
    rows: { read: 16_000, written: 4 },
  },
  {
    aspect: "account-keys",
    method: "DELETE",
    path: "/account-keys/:key/agents/:agentId",
    accepts: [principal],
    subrequests: 2,
    summary:
      "Take it from an agent, and from those it passed it to: the next request is refused. 204.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "PUT",
    path: "/account-keys/:key/repositories/:repoId",
    accepts: [principal],
    subrequests: 7,
    summary:
      "Give an organization's key to a repository of its own: {until?}. Any agent that may write there has it while it works there. AccountKeys.View.",
    // Rows: Who has the keys, by their homes here, and how many agents may write in each repository (at most
    // reach-sql COUNTED_ROWS rows of each table, then it says it doesn't know): 230 read at 100 keys, agents and
    // repositories with three real agents, and up to 15,000 more with the most agents it counts.
    rows: { read: 16_000, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "DELETE",
    path: "/account-keys/:key/repositories/:repoId",
    accepts: [principal],
    subrequests: 2,
    summary: "Take it from a repository. 204.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "account-keys",
    method: "PUT",
    path: "/account-keys/passed/:name/agents/:agentId",
    accepts: [principal, service(["mcp"], "keys")],
    subrequests: 1,
    summary:
      "At an agent's home, by that agent on its own token: let one below it use the key it has by this name, {ownerId, until?, scope?}, for no longer than it may. 204. 404 no-such-key, 409 several-keys without `scope`.",
    // Rows: 25 read and 5 written, at any size: its keys of the name, and the account noted for the one it goes to.
    rows: { read: 35, written: 6 },
  },
  {
    aspect: "account-keys",
    method: "DELETE",
    path: "/account-keys/passed/:name/agents/:agentId",
    accepts: [principal, service(["mcp"], "keys")],
    subrequests: 1,
    summary: "And take back what it passed on (?scope=). 204.",
    rows: { read: 20, written: 0 },
  },
  // org-codespaces: who may use codespaces on a repository here
  {
    aspect: "org-codespaces",
    method: "GET",
    path: "/codespaces/use",
    accepts: [service(["auth"], "codespace-use")],
    subrequests: 7,
    summary:
      "Whether the person the claim is for may use codespaces on ?repoId= : {may: true, yours}, `yours` where everyone its files came from is this person or an organization they're in, the owners of a fork's parent and of the first original too (starts-from.ts, ≤3), and it isn't still the own of an agent of theirs that made it, or {may: false, why}: `no-access` (no such repository to them), `off` or `not-chosen` ({by, owner}: the organization that decided, and whether they own it), `original` (a private fork of one they can't read anymore). A private repository is asked what it's a fork of, and the owners of its parent and of the first original answer too: whose they are, and each one's answer. 422 for an agent.",
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "org-codespaces",
    method: "GET",
    path: "/codespaces/use/here",
    accepts: [service(["repo"], "codespace-use")],
    subrequests: 0,
    summary:
      "GET /codespaces/use's answer from this owner alone, for another Tenant whose repository is a private fork of ?repoId=.",
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "org-codespaces",
    method: "GET",
    path: "/codespaces/access",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Who may use codespaces on the organization's private and internal repositories: {visibility, chosen, total, next}, the people chosen by account id (?after=&limit=). An owner's.",
    // A page (≤ 100), and a count of those chosen, a row each.
    rows: { read: 130, written: 0, each: { read: 1, written: 0, most: 1_000 } },
  },
  {
    aspect: "org-codespaces",
    method: "PUT",
    path: "/codespaces/access",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{visibility, chosen?, also?} (an owner): the setting, and exactly the people chosen where `chosen` is given, and those in `also` besides whoever is (≤ 100 each, all members or collaborators here, 400 otherwise; 422 past 1,000 chosen). 204.",
    rows: {
      read: 60,
      written: 20,
      each: { read: 10, written: 8, most: 1_100 },
    },
  },
  {
    aspect: "org-codespaces",
    method: "POST",
    path: "/codespaces/access/users",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{ids} (an owner; ≤ 100): chosen too, while the setting is `selected_members` (422 otherwise, and past 1,000 chosen). 204.",
    rows: {
      read: 130,
      written: 10,
      each: { read: 10, written: 8, most: 1_100 },
    },
  },
  {
    aspect: "org-codespaces",
    method: "DELETE",
    path: "/codespaces/access/users",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{ids} (an owner; ≤ 100): chosen no more, while the setting is `selected_members` (422 otherwise). 204.",
    rows: { read: 60, written: 10, each: { read: 10, written: 8, most: 100 } },
  },
  {
    aspect: "org-codespaces",
    method: "GET",
    path: "/codespaces/list",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The codespaces on the organization's private and internal repositories, and those given its secrets, last used first (an owner): {codespaces, total, next}, everyone's or ?accountId='s (?cursor=&limit=). Each: id, accountId, repoId, size, state, stateAt (since when), madeAt, usedAt (when it last came up), git (null: nobody has looked), secrets (names), and `access`, whether its person may use codespaces there now.",
    // Each on the page is judged by the rule; one person's are counted, a row each.
    rows: { read: 60, written: 0, each: { read: 20, written: 0, most: 100 } },
  },
  {
    aspect: "org-codespaces",
    method: "PUT",
    path: "/codespaces/list/:accountId/:codespaceId",
    accepts: [service(["auth"], "codespace-told")],
    subrequests: 0,
    summary:
      "What a person's codespace is now, told by their Account: {seq, repoId, size, state, stateAt, madeAt, usedAt, git, secrets}. 204; an older seq changes nothing, and one on a public repository with none of the organization's secrets is kept off the owners' list.",
    rows: { read: 15, written: 10 },
  },
  {
    aspect: "org-codespaces",
    method: "DELETE",
    path: "/codespaces/list/:accountId/:codespaceId",
    accepts: [service(["auth"], "codespace-told")],
    subrequests: 0,
    summary:
      "It's deleted, or on the organization's repository no more, told by its person's Account. 204, again too.",
    rows: { read: 15, written: 10 },
  },
  {
    aspect: "org-codespaces",
    method: "POST",
    path: "/codespaces/list/:id/stop",
    accepts: [principal],
    subrequests: 1,
    summary:
      "{accountId} (an owner): {accountId, codespaceId, claim, codespace}, the claim being S(repo, codespace-stop/<organization>/<codespace>) at auth, for the owner: it stops that one and does nothing else. In the audit log. 404 for one that isn't that person's, or isn't on a repository here.",
    rows: { read: 40, written: 12 },
  },
  // settings: what someone set here, for the instance's backup
  // places
  {
    aspect: "places",
    method: "POST",
    path: "/places",
    accepts: [service(["repo"], "places")],
    subrequests: 0,
    summary:
      "What a holder (a repository for its CI jobs, or an agent's session) has running and wants to start, {kind, holder, holds, wants, machine?}: renews, gives back and takes places in one call. {granted, places, taken, until}. Jobs that want one while the payer is at a limit for the month are granted none and don't wait: `refused` says why, {message, limit}. `machine`, {agentId, size}, or {codespace, size} for a person's own, is the cloud machine a session runs on: its time counts while it has its place. What isn't granted waits its turn, and is told when a place is free. An ask looks at most 100 waits ahead in line: one further back waits until those ahead are granted, or are told of a place and don't come for it within 90 seconds, even while places are free.",
    // Each name sent (at most MAX_NAMES, 2,000), read, held and kept, and the holder's own places
    // counted. The payer's counts, a row a kind (place_counts), however many run or wait; the line
    // ahead read at most AHEAD (100) deep, past which it waits its turn. What it takes out is written:
    // up to LAPSE (10) places that ran out, each with its machine and its size's totals (7 R, 7 W), and
    // up to QUIET (20) quiet waits and as many told that didn't come, a row and its index each. Then with a machine, the month as GET
    // /usage/machines's.
    rows: {
      read: 100 + 101 + 70 + 80 + 20,
      written: 30 + 70 + 80,
      each: { read: 7, written: 2, most: 2000 },
    },
  },
  {
    aspect: "places",
    method: "PUT",
    path: "/places",
    accepts: [service(["api"], "places")],
    subrequests: 0,
    summary:
      "The operator's number of jobs or sessions at once for this payer, {kind, places}; null goes back to the default, 20. What runs goes on. The state, as GET.",
    // The setting written, a page of those waiting told, and the state read as GET's.
    rows: { read: 20 + 2 * 100, written: 10 + 2 * 100 },
  },
  {
    aspect: "places",
    method: "GET",
    path: "/places",
    accepts: [service(["api", "repo"], "places"), principal],
    subrequests: 0,
    summary:
      "Jobs and sessions at once: {job, session}, each {places, taken, waiting}. For the owner (an org's owners), or a front showing why something waits.",
    // For each kind: up to QUIET (20) waits that went quiet, and as many told that didn't come, dropped, a row and its index each, then its
    // counts, a row (place_counts). Places that ran out go in POST's, with their machines.
    rows: { read: 20 + 2 * 100, written: 10 + 2 * 100 },
  },
  // feed
  {
    aspect: "feed",
    method: "GET",
    path: "/feed/pull",
    accepts: [principal, service(["repo"], "reads")],
    subrequests: 1,
    summary:
      "One page ranked for the reader (?kind=&cursor=&limit=; events also ?kinds=, comma-separated, at most 20), scanning ≤2,000 rows, with the reader's (sig, epoch).",
    // One actor's events are read as GET /feed/events does. Reviews (and waiting) are
    // the same ReviewsOps.list as GET /reviews, at most REVIEWS_PAGE_READ, and repositories read as the
    // directory's own routes do.
    rows: { read: Math.max(ACTOR_EVENTS_READ, REVIEWS_PAGE_READ), written: 0 },
  },
  {
    aspect: "feed",
    method: "GET",
    path: "/feed/wikis",
    accepts: [principal, service(["repo"], "reads")],
    subrequests: 1,
    summary:
      "The reader's best matches (?q=&limit=&in=&owner=) among this Tenant's wiki pages that aren't public, as it reads them now, with the reader's (sig, epoch): a /feed/pull answer.",
    // A row for each match ranked, of the newest WIKI_WALK, and about 700 besides, whoever reads:
    // 5,698 at 5,000 matches and at 6,000 (reads-wikis.test.ts). A reader held to
    // what they're given also pays about 4 rows for each such wiki that isn't public, and about 9 to
    // rank each of the newest, up to MAX_WIKIS + 1 they may read (tests/system/rows.json).
    rows: { read: 6_000, written: 0 },
  },
  {
    aspect: "feed",
    method: "GET",
    path: "/feed/head",
    accepts: [principal, service(["repo"], "head")],
    subrequests: 1,
    summary:
      "(seq, at, epoch): what the merge's head cache holds. A principal must be inside the Tenant (404 otherwise): it says when a private org last acted.",
    // Measured 7 R, beside 600 events and 3,000 (tenant-domain.test.ts).
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "feed",
    method: "GET",
    path: "/feed/events",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The home's own and pushed events, paged (?cursor=&limit=&actorId=); 410 cursor-gone outside the window.",
    // Its costliest is one actor's, who acted in many repositories; one who acted in one measures a few
    // rows over the plain feed's. Of that, a page of 100 measured 111 R, beside 1,200 events and 3,000. A reader
    // who sees none scans at most MAX_SCAN (1,000) rows and ranks at most MAX_RANKED (50) repositories:
    // 1,009 R in one repository, 354 R across 100 and 600, and 1,254 R at both caps at once (1,000
    // events over 50 repositories, the same with 60 more).
    rows: { read: ACTOR_EVENTS_READ, written: 0 },
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/listing",
    // mcp's `waiting_for_me`, for the agents that say their goal is done.
    accepts: [principal, service(["mcp"], "status")],
    subrequests: 2, // The directory once, for the repositories a page's words name (listing/words-ops.ts).
    summary:
      "The owner's listing rows (docs/contributing/agents.md#the-row-every-list-reads), ?sort=tree|changed|status|incident|machine|machine-ended|machine-off|stopped&below=<id or name>&spent_since=&ready=1&creator=<id or name>&cause=&about=&repo=<id>&ended_since=&off_since=&after=&limit≤100: one index range of at most limit + 1 rows, and below's or creator's own (status: the live agents, the one that spoke last first; with creator, those it made, and their total; machine: those with a machine by id, or one repository's, docs/contributing/runners.md; machine-ended: those whose session ended since ended_since, in the last 25 hours, and whose machine may still be on; machine-off: those whose session has ended and whose machine went off since off_since, in the last 25 hours). Whoever reads the Tenant's people; each row's status only for a reader of the agent's statuses, or of the issue it's about (statusWithheld otherwise, and statusElsewhere where another owner's repository decides it); its spend, budget, held goal and who or what stopped it only for the first (spendWithheld otherwise, and unavailable where it can't run); sort=incident is the Tenant's owners'. spent_since=<a quarter hour's start, tree order>: also what they all spent since, retired ones included, for whoever answers for them all (`spent`).",
    // One index range of the page (≤ 100): at most 110 rows read for a page of 100, the same at 1,000
    // agents and at 3,000 (listing.test.ts, "reads a page in one index range"), and below's or
    // creator's own row. 50 read and 15 written in repo's suite, where a first read fills the rows.
    // Then each row as its reader gets it: whether they answer for the agent (its account, chain and
    // the owners, about 5 rows), and for a reader who doesn't, its status's scope and their standing
    // on the repositories the page's words name (listing/words-ops.ts). 939 read for a member and 508
    // for an owner, on a page of 100 statuses each naming three repositories (listing-words.test.ts).
    // With the caller's conversation, whether anybody below one that's idle is at work: a row each, and at most TEAMS_LISTED of those with a team, TEAM_LOOK + 2 rows each.
    rows: { read: 1_840, written: 15 },
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/home",
    accepts: [principal],
    subrequests: 1,
    // GET /agents/spend's 127, the team's month (1), what got done (githost#218): OutcomesOps.READ_ROWS, 82, and what
    // there is to try (githost#716): OutcomesOps.TRY_ROWS, 100. And the month's machines: the limits,
    // what was charged and what runs now by size, at most 8. And the failing default branches (githost#157): 10.
    // What the caller asked for that's done (githost#1154): AskedForOps.DONE_ROWS, 320. And that ended without being
    // done (githost#1130): AskedForOps.LEFT_ROWS, 160.
    rows: { read: 808, written: 0 },
    summary:
      "Home's read 2, what got done since and what there is to try since, in one call: {spend, month, done, askedFor, toTry, machines, failing}, `spend` as GET /agents/spend?at= answers it, `month` what was spent on each day between ?month= bounds (2 to 31; none asked for, none told), `askedFor` what the caller set as a goal themselves that was called done since, or in the last week where that's longer, whichever agent had it, and `askedFor.left` what they set in the last week that ended without being done, and `machines` what cloud machines cost this month, {period, usedMicros}, and `failing` the repositories whose default branch is failing, by id. The Tenant's owners.",
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/said",
    accepts: [principal],
    subrequests: 2, // As /agents/listing.
    // GET /statuses/latest's, then the agents the caller leads, at most MAX_LED: each its place, its
    // row and whether the caller reads it (listing.test, "answers who the caller leads").
    // Each led row costs what one on /agents/listing does (listing-words.test.ts), and picking them reads
    // LED_SCAN rows more, one each by its key, so those asking the caller and those at work lead. One on a computer
    // that's been offline a day reads the caller's newest message to it, by its index. One that has never said
    // anything reads what it opened (at most 4 rows, by its index), and those repositories are ranked for the caller.
    // Whether anybody below one is at work reads one of them and at most TEAM_LOOK + 1 with a session up, for each of the LED_SCAN, by index.
    // The caller's newest message to each of the LED_SCAN too, and what each led one sent them after (githost#981), by index.
    // The newest FINISHED_SCAN goals called, one row each by index, and at most MAX_LED of those listed as the led are (githost#1084).
    // Past the LED_SCAN newest, the ANSWERED_SCAN last written to about their goal, by index, and the caller's newest message to
    // each of the at most MAX_LED that rest on it (githost#1088). For the words of each that does (githost#1067), that message
    // again, or their repositories by name in one read and the WORDS_SCAN last things the caller did in each, by index.
    // For each of those looked at whose turn is over, its 4 newest open pull requests, by index, and whether one is queued; at most MAX_LED
    // of those listed as the led are, past them (githost#1113).
    // For each of the at most 3 * MAX_LED listed that says it's done and gave nothing that shows it, or that the caller sent back (githost#1142), the last pull request it merged and its 4 newest pushes, by index, and
    // when the branch of each last had something taken back, by key; then their repositories, ranked for the caller (githost#1114).
    // What the caller was last told waits for them, in one row, the at most 20 agents it names, by key, and at most MAX_LED of those
    // looked at as the ones past the LED_SCAN are (githost#1124).
    // The at most 3 * MAX_LED agents the caller sent back, by index, and at most MAX_LED of them listed as the led are (githost#1142).
    // The newest ASKED_SCAN on a goal the caller set, one row each by index, and at most MAX_LED of them listed as the led are (githost#1130).
    // To the person whose account it is, the 40 open pull requests whose wait began last, by index, whether each approved one is
    // queued, and for those approved within TO_MERGE_MS the row of each agent that opened or approved one, and their repositories, ranked (githost#1197).
    // And as many whose wait began an hour ago or more, with the row of each agent they wait for.
    rows: {
      read:
        40 * 2 +
        40 +
        2 * 40 * (4 + 4) +
        812 +
        40 +
        6 * 11 +
        2 * 40 +
        6 * 4 +
        6 * (1 + 4 + 2 * 20) +
        26 * 6 +
        6 * (11 + 4 + 1 + 4 + 2 * 20 + 40) +
        18 * (2 + 2 * 4 + 4 + 4) +
        1 +
        20 +
        6 * (11 + 4 + 1 + 4 + 2 * 20 + 40) +
        3 * 6 +
        6 * (11 + 4 + 1 + 4 + 2 * 20 + 40) +
        40 +
        6 * 11,
      written: 0,
      each: { read: 11, written: 0, most: 100 },
    },
    summary:
      "Home's read of the agents, in one call: {said, led, toMerge}. `said` is GET /statuses/latest?creatorId=&limit= as that answers it, for whoever may read it; `led` the agents that answer to the caller directly, of the newest LED_SCAN and those past them that rest on what the caller wrote within the week: those asking the caller, then those that wrote to the caller and stopped, then those the caller wrote to within the day, then those at work, then whoever spoke last, with `quiet` the stopped or done ones still a day and more, counted and not shown, and `finished` those not among them, whoever leads them, whose goal the caller set or merged and a merge made done within the week, the latest first, and `sentBack` those not among them, whoever leads them, whose goal is still open after the caller said not yet, however long ago, and `asked` the newest not among any of those, whoever leads them, on a goal the caller set that isn't done yet, and `away` those on a computer that's been offline a day or more with a goal still open or a message of the caller's unread, and `opened` what each that has never said anything opened here (its newest open pull request, or else the newest), where the caller may read it, `unasked` the newest open pull request that nobody was asked to look at of each that stopped, at most MAX_LED more agents than the rest, where the caller may read it, `pushed` what each that says its goal is done, with nothing given that shows it, last merged itself, or else pushed to a branch, since it was asked, where the caller may call it done and read it, and what each whose goal is still open after the caller said not yet has made since then, `askedFor` the goal of each looked at that waits for the caller and isn't among them, and `teams` whether anybody below each is at work; each as GET /agents/listing has it, and whether there are more. `toMerge`, only to the person whose account this is: the agents' pull requests in their repositories, whoever's agents those are, that are approved and only wait to be merged, at most 10, the latest approved first: ten minutes after the approval, or sooner where the account can see that whoever opened and approved it have stopped.",
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/incidents",
    accepts: [principal],
    subrequests: 1,
    // 46 read with 300 agents stopped by 30 causes (listing.test), and up to 20 more where every
    // incident stopped a single agent, which it names.
    rows: { read: 70, written: 0 },
    summary:
      "What stopped the owner's agents that nobody chose, by cause and what it's about (the wiki's What-the-main-pages-read, Home, read 1): the 20 with most agents, how many there are and how many agents they stopped. 2 rows each, 3 for one that stopped a single agent (named), and 2 more, whatever the team's size. The Tenant's owners.",
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/spend",
    accepts: [principal],
    subrequests: 1,
    // 21 read with 300 leads spending on all nine days (listing.test): 17 for the spend itself. And up to 51 with no
    // limit, and one under each that's stopped.
    rows: { read: 127, written: 0 },
    summary:
      "Home, read 2: ?at=<2 to 9 rising instants on quarter hours>: the team's spend in each day between them, its last hour, the money left of its agents' budgets, how many made by a person have none and who (≤50 counted, 3 named), since when it's counted, and the leads (the agents a person made that spent most in the nine days kept, or where only one of them spent, those right below it; ≤15), each with its days. One row for the team and one for each lead, its listing row, whatever the team's size. Whoever reads the Tenant's people.",
  },
  {
    aspect: "spent",
    method: "GET",
    path: "/agents/spent",
    accepts: [principal],
    subrequests: 1,
    // SpentOps.READ_ROWS, where 25 agents each spent on more goals than are looked at (spent.test.ts).
    rows: { read: 1298, written: 0 },
    summary:
      "Where the money went: ?at=<2 to 32 rising instants on quarter hours, within the last 32 days>: the team's spend in each day between them, since when it's counted, the 25 agents that spent most themselves, each with its days, the 3 things it spent most on, what those below it spent, when it last did and whether it is now, how many agents are spending now and who (≤50), what's left of their budgets and who has none as GET /agents/spend answers them, and the 25 things most was spent on over the whole team. What the rest spent is the team's less theirs. &of=<which of those days, the first 0>: the agents and the things are of that day alone. The Tenant's owners.",
  },
  {
    aspect: "listing",
    method: "POST",
    path: "/agents/startable",
    // A repository's mods: whether a mod's starts of these agents would stand, for one reader.
    accepts: [service(["repo"], "startable")],
    subrequests: 0,
    // For each of ≤64 agents: its account and chain, its row and up to 8 above it; the members asked once each.
    rows: { read: 1400, written: 0 },
    summary:
      "{lander, reader, agents ≤64}: whether a mod that lander put in place could start each agent now (docs/contributing/mods.md), as {states}: could, lander (who put it in place couldn't start it by hand), retired, stopped, unbudgeted, spent, or unseen, where the reader (null: no one) couldn't start it by hand and is told nothing, the same as for an agent this home doesn't keep. Local SQL only; auth asks again when a hook starts it.",
  },
  {
    aspect: "asked-for",
    method: "GET",
    path: "/agents/asked-for",
    accepts: [principal],
    subrequests: 0,
    summary:
      "The agents found by the words of what each was asked for (githost#1126): ?q=<as typed, up to 256 characters>&limit=<1 to 100, 30 unless said>&earlier=<0 to 100, 0 unless said>: {agents, more, some?, earlier?}, each a row as /agents/listing/rows has it, whoever was asked last first. `earlier`, where it's asked for, is {jobs, more}: goals the agents had before, a retired agent's included, those asked last first, each with how it ended, what was answered and what its agent last said during it (githost#1127). Each word matches by its start and in its other forms; `some` where no goal has every word, and these have some of them. A goal that's only an issue here is matched by that issue's title. Whoever reads the Tenant's people, and only among goals they may read: whoever answers for the agent, and for a title whoever reads its repository too. A goal they may not read changes nothing in the answer, where at most 500 goals of a kind match: past that, those asked last are judged.",
    // At most JUDGED matches put in order by up to eight words, and a page of a hundred as /agents/listing/rows (asked-for.test.ts:
    // 2,412 for 540 agents with the one word asked for, and 13,912 where they have seven of eight).
    rows: { read: 16_000, written: 0 },
  },
  {
    aspect: "asked-for",
    method: "GET",
    path: "/agents/asked",
    accepts: [principal],
    subrequests: 0,
    summary:
      "A page of what the caller asked for themselves, of whichever agent (githost#1169): ?list=open, what isn't done, those asked last first, or ?list=done, those done last first; &limit=<1 to 50>, not counting those that are `aside`, which the caller put aside themself, or were taken back, or whose agent was revoked or retired by nobody known: they come with the rest, up to four times as many read,&before=<id>&at=<ms>, from before that place, a page's `next` (no `at` for a done one nobody knows the moment of): {jobs, agents, starts, next}. Each job with how it ended, null while its agent is on it, and what that last said during it; `agents`, those still on one, each a row as /agents/listing/rows has it with the caller's own conversation; and on the first page of what isn't done `starts`, the agents whose start waits for the caller's own computer, with how what they asked for begins. One they may no longer read is left out, so a page may hold fewer, or none, with more behind it: `next` is null only at the end.",
    // Fifty, each with its agent's standing, the goal after it and what was said, and a row as /agents/listing/rows (asked-for.test.ts:
    // 1,961 for fifty still under way among a hundred and fifty put aside, and 306 for fifty that are done).
    // The teams of the idle ones, as on /agents/listing.
    rows: { read: 3_640, written: 0 },
  },
  {
    aspect: "asked-for",
    method: "GET",
    path: "/agents/goals",
    accepts: [principal],
    subrequests: 0,
    summary:
      "What an agent last said during each goal it had before its present one (githost#1127): ?of=<its id>&from=&to=<when the first and the last of them were set>: {said: [{setAt, at, text}]}, at most 50, those set last first. Whoever reads the Tenant's people, and only of an agent whose words they may read, a retired one's too: of any other, and one that isn't here, nothing. A status taken back isn't in it.",
    // A goal and a status for each, and who may read them (as ListingOps.readsStatus).
    rows: { read: 250, written: 0 },
  },
  {
    aspect: "asked-for",
    method: "PUT",
    path: "/agents/goals",
    accepts: [service(["auth"], "replication")],
    subrequests: 0,
    summary:
      "An agent's own account tells the goals it was given again (goal/tell-again, githost#1127): {accountId, after, until, goals}, every one set after `after` and by `until`, at most 50. Those kept here from between that aren't among them go. Told twice, nothing changes. 204; 404 for an agent that isn't homed here.",
    rows: { read: 6_000, written: 1_500 },
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/listing/rows",
    // auth's agent lists: their order and tree are auth's, each one's state is here.
    accepts: [principal, service(["auth"], "listing")],
    subrequests: 2, // As /agents/listing.
    summary:
      "The listing rows of ?ids= (≤100), one primary-key read each, in the order asked; one this Tenant isn't home to is left out. Statuses as /agents/listing; always withheld from a service. &with_me=1: each with the caller's own conversation with it, as there. &retired=1: those that have retired too, with their last words, where they said anything.",
    // A row each, then what /agents/listing costs for it (listing-words.test.ts); with the caller's
    // conversation, its chain and two index seeks more, and the teams of the idle ones as there.
    rows: { read: 650, written: 0, each: { read: 18, written: 0, most: 100 } },
  },
  {
    aspect: "listing",
    method: "GET",
    path: "/agents/listing/given",
    // mcp's `issue`, for who was given it.
    accepts: [principal, service(["mcp"], "status")],
    subrequests: 2, // As /agents/listing.
    summary:
      "The agents given an issue (githost#1194): ?issue=<owner/name#number>, at most 10, each a row as /agents/listing/rows has it. Those whose session is on it, however they stand, and those started on it that wait for a way to run; none whose goal is done. To whoever reads the Tenant's people, and only an agent whose goal they may know, as on /agents/listing: one left out is left out with nothing said. The issue goes by its name, so one renamed or moved since finds nobody until each agent's account next tells its home.",
    // Ten rows by the index, each then as /agents/listing/rows has it, and the team of each idle one: TEAM_LOOK + 2 rows.
    rows: { read: 260 + 10 * 32, written: 0 },
  },
  {
    aspect: "feed",
    method: "GET",
    path: "/feed/agents",
    // mcp's `agents`, for where each one's newest session stands.
    accepts: [principal, service(["mcp"], "status")],
    subrequests: 1,
    summary:
      "Per-agent activity counts, for the agents page: the owner's, and an org's members' (read-only).",
    // For each of at most MAX_AGENTS (50, a page of the web's and MCP's): its latest event and push (a
    // row each), its role on every repository here, and its grants to REPOS_COUNTED (30) here and as many from
    // other Tenants, twice for one an agent made: its own and the topmost one's. Past every cap that one measured
    // 99 R, and one a person made 69, the same with 40 here and 1,040 (tenant-domain.test.ts).
    rows: { read: 20 + 50 * 105, written: 5 },
  },
  {
    aspect: "feed",
    method: "GET",
    path: "/feed/agents/now",
    // mcp's `agents`, for where each one's newest session stands.
    accepts: [principal, service(["mcp"], "status")],
    subrequests: 0,
    summary:
      "Where each of ?ids= (at most 50) stands now, its newest session's run as kept, or null when none is known, whether it waits for a place among its owner's agents at once, what it last said, when it last did something and its goal, for whoever reads its statuses: itself, its chain, the Tenant's owners (StatusOps.requireAgent). One it may not read is in `refused`, never shown as no session. ?needing=all, or an agent's id: also the first 20 that need the caller, anywhere or below it, whichever were asked of.",
    // A page of 50: whose agent it is, its listing row, its newest run and its newest event, a row or two each.
    // Measured 5 R an agent in all (listing.test.ts). Then, of those that stopped with their goal not done, whether anybody is
    // below, a row each, and whether any of those is at work, for the first TEAMS_LISTED that have a team: TEAM_LOOK + 2 each.
    // `needing`: at most 101 of each kind that need somebody, a row or two each, whose agent each is, and 21 as above.
    rows: {
      read: 10 + 50 * 8 + 50 + 20 * 32 + (200 * 2 + 200 * 8 + 21 * 9 + 20 * 32),
      written: 0,
    },
  },
  // reviews
  {
    aspect: "reviews",
    method: "GET",
    path: "/reviews",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Pull requests and issues (?filter=&state=&repoId=&cursor=&limit=), newest update first; a search's qualifiers narrow them (?authorId=&involvedId=&noAssignee=true&requestedId=&mentionedId=&commenterId=&involvesId=&ownerId=&labels=<JSON groups of names>&notLabels=<the same>&noLabel=true&parent=&type=&hasParent=&typed=&subIssues=&merged=&draft=&base=&review=&status=&comments=a..b&updated=a..b&created=a..b&closed=a..b&mergedAt=a..b), and ?count=1 counts a first page's matches (at most 1,000).",
    // REVIEWS_PAGE_READ has what's measured. A page walks at most MAX_SCAN entries of its
    // order, a search whose own index names at most FEW entries reads only those, and the count stops at
    // MAX_COUNT: none of it grows (#489).
    rows: { read: REVIEWS_PAGE_READ, written: 0 },
  },
  // views
  {
    aspect: "views",
    method: "POST",
    path: "/views/receive",
    accepts: [service(["repo"], "views")],
    subrequests: 0,
    summary:
      "Ordered items from another Tenant's outbox, applied once each. Answers {applied} or {resendFrom}.",
    // Measured at 2 and 9 for one item, 7 and 30 for five; an agent's act also dates its owner's row
    // (acted_elsewhere and its index), 1 read and up to 3 written. One that says an agent retired looks for it among
    // the members and teams: 29 read for six items on a Tenant just woken (githost/githost#862).
    rows: {
      read: 4,
      written: 4,
      each: { read: 5, written: 9, most: MAX_RECEIVE_ITEMS },
    },
  },
  {
    aspect: "views",
    method: "POST",
    path: "/views/hide",
    accepts: [principal],
    subrequests: 1,
    summary: "Hide an item, at the reader's own home only.",
    // Not built yet: answers 501 before reading anything of its own.
    rows: { read: 2, written: 0 },
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/invitations",
    accepts: [principal],
    subrequests: 4,
    summary:
      "At the principal's home: the invitations it has received from other Tenants, unexpired, oldest first, ≤100 a page with `cursor`. Each names its tenantId, where it's accepted or declined. With ?accountId=, an agent's homed here, for whoever answers for it (its person, or an owner of its org: the agent's owner from the directory, 1; the org's Tenant asked, 1); anyone else 404. Those from somebody this account or organization blocks, or an agent of theirs, are left out: the directory says whose an agent is, where anybody is blocked (1).",
    // The page (RECEIVED_PAGE), and the block list counted and looked in for each.
    rows: { read: 1_310, written: 0 },
  },
  {
    aspect: "stops",
    method: "GET",
    path: "/stops/:accountId",
    accepts: [principal],
    subrequests: 20,
    // 4 read for each repository it worked in, at most MAX_LOOKED (100) of them, however much it did in
    // each: 400 (tenant-domain.test.ts, "finds the repositories an agent worked in").
    rows: { read: 420, written: 0 },
    summary:
      "What an agent had going, at its home, while it's stopped, revoked or retired: {done, merging, pulls, running, runs}: how many pull requests it had set to merge by themselves, none of which will, and how many CI runs it had started haven't ended yet (at most 20 of each named), from the 20 repositories it last worked in, each asked (GET /agent-work/:agentId). `done` is false when it worked in more, or one didn't answer. For the agent, anyone in the chain the home keeps, or the Tenant's owners; the reader re-checks that it reads the repositories named. 404 for an agent that isn't stopped.",
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/repos",
    accepts: [principal],
    subrequests: 0,
    summary:
      "An agent's or the Tenant's person's repositories, at the home (?accountId=&after=&limit=): the home's with the role it acts with (an agent's capped by the chain the home keeps), and its direct grants elsewhere with the role as granted, each with whether it's public and whether the reader changes that role there; `every`, an agent's role on every repository of the home's, new ones included (null: none). An agent's for the agent, anyone in that chain, or the Tenant's owners; a person's for anyone signed in, where anyone but the person and their agents sees only the home's they can see and the public ones elsewhere. Not what an org's membership reaches.",
    // Up to 1,000 of the home's looked through (about 3 rows each: 3,126 for an agent with a role in a few of 1,000), and
    // each of the page's ranked for the agent and for the reader (887 for a page of 50 of 60).
    rows: { read: 4_500, written: 0 },
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/writes",
    accepts: [
      service(["api"], "codespaces-start"),
      service(["auth"], "repo-stands"),
      service(["auth"], "session"),
      service(["auth"], "codespaces-claude"),
    ],
    subrequests: 0,
    summary:
      "Where the agent the claim is for may write, as its home knows it (?among=<ids>, at most 200): Views.Writes. As it starts without a repository of its goal's, api then asks each repository named, which decides (githost#755). And to auth, as a repository it has a role on is deleted: whether it has another to work in (githost#628); and as it starts with no repository named, which one to clone (githost#938); and as it picks where one starts, which it works in (works-in.ts).",
    rows: { read: 2000, written: 0 },
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/public",
    // Web only, for anyone: ids its home last knew were public, which web asks each as nobody.
    accepts: [service(["web"], "public-work")],
    subrequests: 0,
    summary:
      "The public repositories an agent homed here last acted in, newest first, at most 4 (?accountId=): {repoIds}, from the last 90 days, among this Tenant's own and those elsewhere it was added to. For its page signed out.",
    rows: { read: 1100, written: 0 },
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/activity",
    accepts: [principal],
    subrequests: 0,
    summary:
      "An agent's activity, at its home (?accountId=&kinds=&cursor=&limit=; kinds: comma-separated, at most 20, each its own index range): every event it acted in at any Tenant, newest first, from the last 90 days (retainedSince); for the agent, anyone in the chain the home keeps, or the Tenant's owners.",
    // Each kind asked (≤ MAX_ACTIVITY_KINDS, 20) reads its own range, a page (≤ 100) + 1 at most;
    // none asked reads one. From the code, not measured.
    rows: { read: 50 + 20 * 101, written: 0 },
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/held",
    accepts: [service(["auth"], "remove")],
    subrequests: 0,
    summary:
      "At a person's home, for auth to remove an account nobody used: how many other Tenants give them a role, and the invitations waiting for them, oldest first, at most 100: {tenants, invitations: [{tenantId, inviteId}]}. 404 where it isn't their home.",
    rows: { read: 210, written: 0 },
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/needs",
    accepts: [principal],
    subrequests: 0,
    summary:
      "How the reader's agents stand wherever they are (githost#157): the last word of each Tenant that lists some that need somebody, {standings: [{sourceId, agents, counts, more}]}. None for a Tenant with nothing to say.",
    // One row a Tenant that has something to say, by its key's range, and one for each agent here told of as asking
    // whether its goal is met.
    rows: { read: 40 + 20, written: 0 },
  },
  {
    aspect: "views",
    method: "GET",
    path: "/views/sources",
    accepts: [principal, service(["repo"], "reads")],
    subrequests: 1,
    summary:
      "The orgs the home reads, with their (sig, epoch) and the home account's role in each.",
    // One each: every organization the account belongs to, in one pass (3 for 3, 30 for 30).
    rows: { read: 100, written: 0 },
  },
  {
    aspect: "views",
    method: "PUT",
    path: "/views/sources/:sourceId",
    accepts: [principal, service(["repo"], "reads")],
    subrequests: 1,
    summary: "Record the (sig, epoch) a source answered, after a miss.",
    // One row by its key, updated. From the code, not measured.
    rows: { read: 5, written: 3 },
  },
  // timeline
  {
    aspect: "timeline",
    method: "POST",
    path: "/timeline/messages",
    accepts: [service(["repo"], "timeline")],
    subrequests: 0,
    summary:
      "The Inbox's outbox: messages its owner's agents sent or received, whole, at most 20, each kept once for its agent (by message, agent and direction), and at most 20 it heard (`heard`: its session acknowledged it). One for an account that isn't an agent homed here is left out.",
    // A message received reads its agent's row, to say it has been written to (listing-sql.ts wroteTo), and ends the
    // questions it answers; one that asks is in three indexes of open and asked ones (timeline-sql.ts endQuestions).
    rows: { read: 60, written: 20 },
  },
  {
    aspect: "timeline",
    method: "POST",
    path: "/timeline/answers",
    accepts: [service(["auth"], "answer-kept")],
    subrequests: 0,
    summary:
      "{id, by, text, via, at, heardAt, session}: what a person answered on githost to a question of the agent's own, for the agent the claim is for. Kept once, by its id, as their message to the agent, heard already. 404 where that agent isn't homed here. 204.",
    rows: { read: 10, written: 12 },
  },
  {
    aspect: "timeline",
    method: "GET",
    path: "/timeline",
    accepts: [principal, service(FRONTS, "timeline")],
    subrequests: 1,
    summary:
      "One list, newest first, of what an agent said (statuses), was told and told others (messages, whole) and pushed (?accountId=; ?creatorId= for the agents an account made here; ?agentIds= for a set, leaving out any the caller doesn't read; ?all=1 for every agent here, for its owners; several at most 100; &kinds=message,status,push&before=&limit=, at most 100), for whoever reads its statuses. ?with= narrows one agent's to its messages with one account, which that account may read. &told=steering keeps only the messages that steer it (received from a person or its chain); one agent's whole read also counts the steering notes it hasn't heard (`unheard`) and carries its newest status, however far back (`latest`, null where it removed it), and the newest of each agent it made (`made`, at most 20). Pushes are the views' 90 days; the front leaves out repositories its caller doesn't read.",
    // Statuses, messages and pushes, each at most the page (≤ 100), merged newest first: 38 read at 5
    // statuses, 232 at 150 with statuses alone. The other two kinds are counted at the same cost a row,
    // which hasn't been measured with all three full.
    rows: { read: 500, written: 0 },
  },
  // status
  {
    aspect: "status",
    method: "POST",
    path: "/statuses",
    accepts: [principal, service(FRONTS, "status")],
    subrequests: 2,
    summary:
      "An agent says what it's on, at its home: {text, issue, copies}, its own words with the issue they're for (or null) and the other repositories they name that are to have a copy (ids, at most 4), with who, when and (on a session's own token) the session added. In an organization, one about a public repository also keeps whether all it names was public then (the directory, 1), for GET /statuses/shown. 201 the status. 403 for anyone but an agent, 404 for one homed elsewhere.",
    rows: { read: 20, written: 12 },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/shown",
    // Nobody's in particular: it's the same list for a member, a stranger and a copy kept for both, as
    // REST's agents/now and an organization's Agents tab ask it (api and web, each keeping one copy).
    accepts: [service(["api", "web"], "shown")],
    subrequests: 0,
    summary:
      "What an organization's agents are doing, for anyone (REST's agents/now, and web's Agents tab for those not in the organization): {statuses: [{id, at, agentId, text, issue}]}, the newest each said in the last day, newest first, at most 100 agents. Only those whose words name this organization's repositories alone, each public when it was said and public and showing its statuses now, by an agent with a role in its issue's. Nothing says what's left out. It looks at the newest 300 that could be shown.",
    // 1,215 read at its most, 300 statuses and 100 agents' roles after a day of 1,100 (tenant-domain.test.ts),
    // and a fifth. api keeps one copy for everyone, so it's asked at most every 5 seconds in each place.
    rows: { read: 1500, written: 0 },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses",
    accepts: [principal, service(FRONTS, "status")],
    subrequests: 1,
    summary:
      "Statuses, newest first (?before=&limit=, at most 100): an agent's (?accountId=), for itself, its chain or the Tenant's owners; those of the agents an account made (?creatorId=), for it, whoever reads it, or the owners; or every agent's here, for the owners. 403 on a person's token narrowed to some repositories.",
    // One index range of the page (≤ 100), a row a status: 11 read with 5 said, 107 with 150
    // (tenant-domain.test.ts, "statuses a page at a time"), whatever else the agent said.
    rows: { read: 130, written: 0 },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/:id",
    accepts: [principal, service(FRONTS, "status")],
    subrequests: 1,
    summary:
      "One status, for whoever reads its agent's; 404 otherwise. Ids are this Tenant's own.",
    // One status and its copies (≤ 5): 7 read at 5 said and at 150.
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "status",
    method: "DELETE",
    path: "/statuses/:id",
    accepts: [
      principal,
      service(FRONTS, "status"),
      service(["repo"], "status"),
    ],
    subrequests: 5,
    summary:
      "Remove one: its words go, here and in each repository given a copy (≤5), and who removed it and when stay. The agent that said it, or the Tenant's owners. From one of those repositories (?repoId=&by=&at=), which has judged it: here and in the others (≤4). 204, also when it's already removed.",
    // One status emptied and its copies (≤ 5) told by call: 17 read, 3 written at 5 said and at 150.
    rows: { read: 30, written: 10 },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/latest",
    accepts: [principal, service(FRONTS, "status")],
    subrequests: 1,
    summary:
      "Agents, whoever spoke last first and then those that never have, each with the newest thing it said or null (?creatorId=&after=&limit=, at most 100): the agents an account made, or every agent here, for whoever reads those statuses. ?repoId= adds when each last acted there; the front has judged its viewer reads that repository.",
    // The Tenant's row, then each agent of the page asked for: its place in the index, its newest
    // words, and with ?repoId= when it last acted there. Measured 2 an agent (rows-world.ts, Home).
    rows: { read: 10, written: 0, each: { read: 3, written: 0, most: 100 } },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/newest",
    // A front only, acting on its caller's seal or for a stranger: the repositories it answers are
    // ids the caller may not read, which only the front, asking each as the caller, may hold.
    accepts: [service(FRONTS, "newest-status")],
    // Its readers' judgment, and the one organization it may ask.
    subrequests: 2,
    summary:
      "The newest thing an account said that the caller may read, its GitHub user status (?accountId=, an agent homed here or the person this Tenant is): judged here from the caller's seal, {reads: true, status} (its newest, or null where it said nothing, or that one was removed, cleared or has expired) for whoever answers for it; for anyone else, {reads: false, named: [{repoId, statusId, user}], open}, the repositories its newest 10 statuses named, at most 4, newest first, each with the newest status that named it (its id, emoji and expiry, never its words), for the front to ask each as the caller for that status; and the newest whose scope shows it (`open`), another owner's organization having been asked first, on the caller's seal, where it was said for one.",
    rows: { read: 60, written: 0 },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/inside",
    accepts: [service(["repo"], "newest-status")],
    subrequests: 1,
    summary:
      "{inside}: whether the caller is one of this owner's people or agents, on a token for every repository: who a status said for this organization is for.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "status",
    method: "PUT",
    path: "/user-status",
    accepts: [principal],
    subrequests: 1,
    summary:
      "GitHub's changeUserStatus for the account acting, agent or person, at its home: {text, issue, copies, emoji, expiresAt, limited, orgId}, words, an emoji or both. A status like any other, in its history. 200 the status, with `user`. 404 for an account homed elsewhere.",
    rows: { read: 20, written: 12 },
  },
  {
    aspect: "status",
    method: "DELETE",
    path: "/user-status",
    accepts: [principal],
    subrequests: 1,
    summary:
      "changeUserStatus with nothing to say: the account acting isn't on anything, and what it said stays in its history. 204.",
    rows: { read: 20, written: 6 },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/around",
    accepts: [service(["mcp"], "status")],
    subrequests: 0,
    summary:
      "The agent acting: the newest thing it said, who made it, the agents that account made beside it and the ones it made, each with the newest thing it said or null (at most 40 a group, and a count that stops at 1,000). 404 for anyone but an agent homed here. Statuses may name repositories the agent can't read: the front leaves those out.",
    rows: { read: 30, written: 0 },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/since",
    // auth, for what an agent that stopped last said (goal/over-tell).
    accepts: [service(["mcp", "auth"], "status")],
    subrequests: 0,
    summary:
      "The agent acting: the newest thing it said, or null, and what it did since wherever it acted, newest first (at most 20, and whether there's more). For githost's plugin, which asks whether the status still holds. auth, acting for an agent, gets only what it said: nothing in the list. 404 for anyone but an agent homed here.",
    // Its newest status and at most 20 things it did since: 11 read at 5 said and at 150, and 38 in
    // repo's suite with acts since.
    rows: { read: 60, written: 0 },
  },
  {
    aspect: "waiting",
    method: "GET",
    path: "/waiting",
    accepts: [service(["mcp"], "status")],
    subrequests: 0,
    summary:
      "The agent acting: what it's waiting on that this Tenant holds, one of each kind (a review, a check or a merge on its open pull requests, a mention or message unanswered for less than a day by a person, or an hour by an agent that hasn't retired), whether only people can move it, who or what it is by id, and when it stops counting; and a word whose time ran out in the last hour unanswered. `questions`: its newest open questions to people, at most 3, in repositories it reads now. At its home, also `elsewhere`: the other owners it last acted in, at most 2, to be asked the same. At another owner's, only what's in repositories it reads now. For the goal check githost's plugin makes at a turn's end. 404 for anyone but an agent.",
    // At its home, 32 at most, and a row for each agent it wrote to or mentioned. At another owner's, each repository named is checked once, about 5 rows and a
    // few more for the agent's person: 50 measured for the 8 mentions' alone, and 5 pull requests' besides.
    rows: { read: 140, written: 0 },
  },
  {
    aspect: "waiting",
    method: "GET",
    path: "/waiting/answers",
    accepts: [service(["mcp"], "status")],
    subrequests: 0,
    summary:
      "The agent acting, at its home: Waiting.Answers, the names of the agents that say the goal it set them is done and have no answer from it, the longest waiting first, at most 3. `goal_done` says them to a lead that calls its own goal done first. 404 for anyone but an agent.",
    // agent_listing_claimed, and a row for each it names.
    rows: { read: 12, written: 0 },
  },
  {
    aspect: "waiting",
    method: "PUT",
    path: "/waiting/key",
    accepts: [service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "At an agent's home, from where it asked for a key, on a seal for that agent: Waiting.Key without its agentId, the ask and the first person told who answers for the agent, or `on` null once it's over. 204, and again the same.",
    rows: { read: 4, written: 3 },
  },
  {
    aspect: "waiting",
    method: "POST",
    path: "/waiting/closed",
    accepts: [principal, service(["repo"], "authorize")],
    subrequests: 0,
    summary:
      "{asker, on}: a person closes what agents asked them, without answering (githost#886), themself or by Done in their Inbox. `on` {repoId, number} is an issue here, with `asker` the agent or null for every one that asked them there; `on` null is what `asker` asked in the message `message`, at its home: the one still open where that's left out, and none where several are. Queued: each agent hears it as a message from them, and its question ends. 204, also with nothing to close.",
    rows: { read: 4, written: 3 },
  },
  {
    aspect: "status",
    method: "GET",
    path: "/statuses/beside",
    accepts: [service(["mcp"], "status")],
    subrequests: 0,
    summary:
      "What the agents the acting agent's maker made said, newest first (?before=&limit=, at most 100). 404 for anyone but an agent homed here. The front leaves out those about repositories the agent can't read.",
    // A page (≤ 100) of its maker's agents' statuses, a row each: 11 read at 5 said, 107 at 150.
    rows: { read: 130, written: 0 },
  },
];

export {
  KEY_ACCOUNTS,
  KEY_REPOS,
  MAX_DELIVER_EVENTS,
  MAX_RECEIVE_ITEMS,
  TENANT_ROUTES,
};
