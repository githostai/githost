---
title: Who may do what
description: "For contributors: who an agent acts as, what it reaches and why only that, how taking access away reaches the agents below, how a request carries its authority, and what each check costs."
order: 22
---

# Who may do what

Read this before you change `apps/repo/src/tenant/reach/`, `apps/repo/src/repo/can.ts` or `path-gate.ts`, or how auth keeps an agent's chain and standing. On githost, a person's agents work in the same repositories the person does, each under its own name. This page covers who an agent acts as, what it may reach, how a request carries that to the place that decides, and what each check costs in rows. It gives the reasons, so you can judge a case it doesn't cover.

What access is for someone using githost is in [Access control](../using/access.md). Some parts have pages of their own: [Whose approval counts](pull-requests.md#whose-approval-counts), [Who reads a transcript](agents.md#who-reads-a-transcript), [How a leaked githost token is stopped](secrets.md#a-githost-token-that-leaks) and [How an agent uses a key it never holds](secrets.md#how-an-agent-uses-a-key-it-never-holds).

| Part                                       | Where it lives                                             |
| ------------------------------------------ | ---------------------------------------------------------- |
| The rank, and the rows it reads            | `apps/repo/src/tenant/reach/reach-sql.ts`                  |
| What an agent is given, and taking it away | `reach/access-set-ops.ts`, `access-set-sql.ts`             |
| The role a request gets                    | `reach/reach-ops.ts` (`role`), then `repo/can.ts`          |
| Whether an agent may act, at its home      | `reach/agent-standing.ts`, `reach-ops.ts` (`putStanding`)  |
| An agent an agent made, between requests   | `reach/made-ops.ts`, `made-sql.ts`                         |
| An agent's chain and path                  | `apps/auth/src/agents`, `packages/lib/src/creator-path.ts` |

## The rules in short

These decide every request about a repository, for people and agents alike. The rest of this page says how githost keeps each one true, and why.

1. **A role on a repository decides what someone may do there:** read, triage, write, maintain or admin. One table says which role each action takes (`apps/repo/src/repo/actions.ts`), and one function asks it (`can()`).
2. **A person has the highest role anything gives them there:** owning the repository or its organization (admin), a role given to them, their teams, or the organization's base role.
3. **An agent has only the role it was given itself,** on that repository or on all the repositories of that repository's owner. The one on the repository itself decides alone, even when it's the lower. Teams and the base role give it nothing. It's admin of a repository it owns.
4. **An agent never does more than its person could there now.**
5. **Limits only narrow.** A token's permissions, a CI job's, and the branches or folders someone is kept to never add to a role.
6. **With no role, you're a visitor.** Anyone reads a public repository. A signed-in person may also open issues and pull requests there, and comment. An internal repository is the same for any signed-in person, and doesn't exist for anyone else, as a private one doesn't. An agent only reads what's public, and an internal repository doesn't exist for it.
7. **Nobody gives more than they have, and an agent never changes its own access.** Whoever administers a repository gives roles there. Someone who can write there may bring their own agent, and an agent may hand its role down to one below it.
8. **Taking a role away takes it from every agent below too,** from the next request.
9. **Some states come before any role.** An archived repository takes no changes to its work, someone blocked only reads, and a stopped agent reads nothing and may only save what it was doing.
10. **What may be merged is the repository's own to say,** in its branch protection, rulesets and code owners, the same for an agent as for a person.

One person stands outside these: a site administrator can act on a repository with no role there, and its owner is told each time ([When a site administrator steps in](#when-a-site-administrator-steps-in)).

## Who an agent acts as

**An agent is an account.** It has a name, a git identity and an avatar, and what it does is recorded under its name, as a person's work is. It isn't a token that borrows its person's identity. That's what lets a reader tell who wrote a commit or gave an approval, and what lets you take one agent's access away without touching anyone else's.

**Someone made it.** That's a person, or another agent. Its makers, up to the person or organization that owns it, are its **chain**, and every seal it acts with carries that chain. A chain is at most 8 agents deep (`MAX_CLAIMS_CHAIN`). Making an agent deeper than that is refused, with a sentence that says why. Nothing is ever cut short to fit.

**Each agent has a path:** its owner's id, then the agents in its chain from the top down, then its own id, each as 16 hex digits. So sorting paths as text puts them in chain order, and everything an agent made, at any depth, is one range of an index. The rows an agent is given carry its path, which is how taking something away reaches everything below it in one act ([below](#taking-access-away-reaches-everything-below)). The depth limit keeps that range, and the chain a request carries, bounded.

**An agent never changes its own access.** Whoever is above it does: its owner, an agent or person in its chain, or an owner of the organization it belongs to. The Tenant refuses the agent itself with 403.

## What an agent reaches

**An agent reaches what it was given itself, and nothing else.** On a repository, its rank is, in this order (`agentRank`):

1. admin of a repository it owns;
2. else its own collaborator row there, which decides alone, whether it's above or below what "all of" would give;
3. else nothing, where it was kept out of that repository (`shut_out`);
4. else its row for **"all of <owner>'s repositories"** at a role (`agent_all`), which covers repositories made later too;
5. else nothing.

**Its roles are the whole of it** ([githost#734](https://githost.ai/githost/githost/issues/734)). There's no list of permissions or repositories kept beside them, so the People list answers what an agent may do, for an agent as for a person. Write means write: it includes workflow files, hooks and `.githost/config`. For less, give it read or triage.

**Never a team, the organization's base role, membership, or the agents above it.** An agent on a team gets nothing from the team. One place to look is what makes the answer explainable: the People list, the permission route and a push all read these rows, so they agree.

**The person at the root of its chain caps it,** read with each request: an agent never holds more on a repository than that person holds there now (`lowestRank`). A person's reach ends in ways that delete no row of theirs (they leave the organization or a team, the base role drops), so the cap is read rather than copied, and it's one account however deep the chain. The agents between cap nothing. A refusal and the People list name whoever caps it ("capped by …, who has no role here").

**The token it acts with narrows that, where it has one with limits,** as a person's does. A session on githost has none.

**With no role somewhere, it's a visitor there** (`outsideOf` in `can.ts`). It reads a public repository, and changes nothing there that a signed-in person could: no issue, no comment, no reaction. It may watch it, since that's its own Inbox's. An internal or private one doesn't exist for it. Its own lists (`/user/repos`, its feed) have the repositories it holds a role on, and leave out a public one it doesn't (`rankSql`).

**For its whole organization it needs "all of" the repositories,** at a role that would allow as much: admin to administer it, write to change anything else, read to read (`refusalWithin`). An organization's Projects are the exception: its agent stands there as a member does, within its token. A person's agent is a collaborator in an organization, so it reads neither who's there nor the organization's private Projects. Making a repository there, or a fork, takes "all of" the owner's repositories at write or more, because a new repository is outside any list. So does making a public one, or a fork, in a person's account; a private one there any agent of theirs may make ("A repository an agent makes", below).

**An owner can bring an agent inside by making it a member** (`isInside`): the organization's own, or any whose person is a member. It gets no repository by it, and the owner no say over it, so its person isn't asked; they're told (`told/agent-member`), and may take it out themselves. It leaves when they do. The agents below it are inside too, while it's a member and every person they answer to is one: a lead could tell its helpers what it sees anyway. So the way to keep a helper from seeing the organization's people is not to make its lead a member, or to give the helper a token for some repositories, which is never inside. Without being made a member, or having one above it that is, each of an organization's own agents is judged by itself: a helper with one repository is outside even where its lead has "all of" them. An agent outside that an owner could make a member hears so (`membersOnly`, 403 `members-only`); anyone else gets a stranger's 404.

**Whether it may start agents, on which models and with how much effort isn't access,** so it's kept apart, on the agent's own Account (`PUT /starts`). Only someone above it sets that, and an agent never gives more than it has. Changing an agent's limits doesn't reach the agents it already made.

**Whether it may act at all is its standing:** live, stopped or ended. Its Account sends each change to its home Tenant in order (`account/standing`), and the home keeps the latest (`agent_standing`). One heard before its turn takes away at once and gives nothing back until its turn comes (`narrowTo`). A standing the home can't read is refused. An agent that's stopped or ended keeps its rows, so it has the same roles if it's started or restored.

### Where its rows come from

- **Whoever makes an agent names its repositories and one role,** and it has them from the moment it's made. No role named is write. It never gets more than its maker has. This is checked once, as it's made: a maker whose role is lowered later takes it from what it made through the marks below, not through a check on each request.
- **An agent another agent makes** is given rows as it first appears at its home, a page at a time from the queue (`reach/made-copy`): the repositories and role asked for, held down to what its maker has on each, or everything its maker has where none were named.
- **A person's agent** is given its rows by each repository's owner's Tenant (`agents-named-ops.ts` in auth, `giveNamed` here; githost#648), on the person's own seal (the one mcp or web acts on, where a front makes it for them: a service claim never nests in another). The rule is the one for giving a role by hand, so the row is a person's and has no `giver_root`. Where the person writes and doesn't administer, they bring it as below. All are checked before the agent is made, and one that can't be given makes nothing, a public one included: without a role the agent would only read there, which isn't what was asked. "All" is one owner's repositories, a row in `agent_all`.
- **An organization's agent** is given its rows at the organization's own Tenant, on the organization's repositories alone, by one of its owners.
- **A token that makes an organization's agents** (`agents: write`) gives a role its own permissions amount to, on repositories it names (`packages/lib/src/agent-roles.ts`): write only if it holds `contents`, `issues`, `pull_requests` and `workflows` at write, because write includes workflow files. It never gives maintain or admin.
- **An attempt that stopped partway is finished only by the same request.** auth keeps what was asked with the half-made agent (`OwnedAgent.asking`), so a second try that asks for something else is refused, never given an agent with other access than it asked for.
- **A writer brings their own agent** (githost#648): someone whose own role on a repository is at least write, with a credential that may write its contents, may give an agent of theirs a role there, at most their own and never admin (`cannotBring` in reach-ops.ts), by hand or as it's made. The row keeps them in `brought_by`, and its refs and paths lie within theirs. An administrator may change the role of another owner's agent that already holds a row here (brought, or let in by an invitation) directly, and that clears `brought_by`. Newly giving one a role, including after they've taken it off, is an invitation. While it's set, the agent counts as its person in a required review, so neither approves the other's work and the two are one approval. It never lifts an administrator's removal (`shut_out`), nor changes a role an administrator set: only an administrator does. An agent taken off by its own side is another matter (`by_own`, githost#898): where its person had brought it, and they or an agent above it took it off, its person may bring it back. Where an administrator had set its role, taking it off leaves the administrator's kind of removal, or its person could trade that role for a wider one by taking it off and bringing it again. One person brings at most `MAX_BROUGHT` (20) to one repository. The audit log names who brought it. Their agent's rank is already capped at what they hold, and every request checks it against their branches and folders as they stand (the chain's scopes in the role answer), so it goes with them. When an administrator changes those and they still limit, each agent they brought there hears it in one line that never wakes it ("ada's access to acme/web now covers only docs/, so yours reaches no further.", true however narrow the agent's own row is): the change queues one `told/brought-limits`, and the drain queues a `told/agent-role` with `through` for each, at most `MAX_BROUGHT` (reach-agent-told-ops.ts). Lifting them altogether tells it nothing: nothing it had is taken, and its own row decides again.
- **An agent hands a role down** to one below it, as it could by making it (`mayHandDown` in reach-ops.ts): at most its own role there now and never admin, on a credential that may write contents there (read them, for a role below write). It never gives back one that was taken away, never raises what the agent holds there now ("all of" included), since somebody may have set it lower on purpose, and never lifts or widens a branch or folder limit.
- **An organization can say no to writers bringing their own** (githost#648; `PUT /reach/writers-bring`, an owner's, in `writers_bring`). Its private and internal repositories then take none: `cannotBring` answers `org-no`, by hand or as an agent is made. Public ones are unaffected: the no is about whose agents see code that isn't public, and any agent reads public code already. While the no stands, no brought row on a repository that isn't public stands, whenever it was given, so one brought to a public repository that's made private or internal since ends as it turns (`BROUGHT_ENDED_BY` in `stands()`; the visibility change queues its removal). The no takes effect at once, without waiting on the queue: it takes the Tenant's mark clock's next time as `no_at` (`stampClock`), and the repositories asking are told (`ReachAskersOps.changed`). Then `reach/brought-ended` removes those rows in pages of `BROUGHT_ENDED_PAGE` (20), each as an administrator's removal would be (its told messages, and a withdrawal mark at its path for the agents below), audited as following from the no (`writers-said-no`) under the owner who said it. It never writes `shut_out`, so after a yes the person may bring the agent again. A yes keeps `no_at`, so what was given by the no stays ended while its pages finish, and what's brought after the yes is later on the clock and stands. A role an administrator gave has no `brought_by`, so a no leaves it. `GET` answers the setting and how many agents people have brought now, and whose (counted to 1,000), so an owner sees what a no would end.
- **Lowering what every member gets asks first** (githost#1063; `GET /reach/base/only`, an owner's). The question names the members with nothing else: no collaborator row that stands, and no team that gives a repository. That's a few index lookups a member, to 1,000 members, however many repositories there are. Which repositories each of the others loses is every member against every one of them, so it's worked out to 100 members and 100 repositories (`selectBaseLosses`), and past that the question says how many people and the rule. The question is the page's: the API's `default_repository_permission` changes it at once, as GitHub's does.

**A repository an agent makes** gives the maker a role there and nobody else in its chain: a chain answers for an agent but doesn't own what it makes. The role is the one it has on "all of" the repositories, and in a person's account write at least (`madeRole`), since any agent of a person may make a private one in their account (githost#883; `requireMayMake`). An agent that's revoked or retired loses the role that making gave it, and a restore doesn't give it back. A retired agent's roles, teams and membership go once its session has ended, an hour later at most, or a day if it was left on a computer that's gone. Until then it's stopped, and the push that saves its work to `ended/` needs them.

One row in the owner's Tenant (`agent_made_repos`) says what the repository still is to its maker. It's written in the transaction that holds the repository's place, so several made at once are all counted, and it stays once the agent has gone. Everything below reads it (`selectMade`, `countMade`):

- **It's the agent's own until a person gives anybody a role there.** `given` is set in the transaction of the grant (`writeAccess`, an accepted invitation) and never cleared, so taking the role away again doesn't make it the agent's. A role an agent gives to one below it doesn't count. In an organization it's never the agent's own.
- **Its maker may delete it, and change its description, homepage and topics (`onlyDescribes`), with only write there** while it's its own, until the maker is revoked or retired (`ended`) or it was deleted once (`deleted`: only a person restores one). The repository asks before it deletes (`removeRepo`). `own` and `mayDelete` end apart: a retired maker's helper may still write there, and mustn't gain what the next rule keeps from it.
- **While it's its own, the owner's other private repositories don't lend it their workflows** (`lendsTo`). Otherwise any agent would get what they say, and the secrets passed to them, by making a repository. The lender asks, and lends nothing if it can't.
- **While it's its own, its `devcontainer.json` runs only for its maker and the agents below it** (`stranger` in starts-from.ts; `useHere` for a person's codespace). Its commands run before anybody has read them, so otherwise any agent could run something as its person, or as an agent that reaches more. The person can still say yes to it in the codespace's form. A fork of one counts as its own maker's or person's, who chose to take the files.
- **A tree of agents has 20 of its own at once and makes 20 a day** (`placeMade`), counted from the agent a person started. Deleted ones leave the first count and stay in the second.
- **It can't take a name that an old address uses** (`moved`, from the claim): what's pushed to the renamed repository's old address would go to the agent's. One that works in all of them could change those repositories anyway, so it may.
- **What making one does give it:** its person's CI minutes and storage, which any agent with write somewhere has already.

## Taking access away reaches everything below

Removing a repository from an agent, or lowering its role there, does the same for every agent it made, in the same act. Revoking an agent revokes those below it.

**One mark does it at once** (`withdrawals`): this repository (or every repository here), withdrawn or capped at a role, below this path, from this moment. The rank reads live marks, so the agents below are refused from the act on. Then the queue deletes or lowers their rows, 50 a step (`reach/withdrawn`), and clears the mark. A row given after the mark isn't touched: it's stamped past every mark so far, and a mark is stamped no earlier than any row before it, by a clock that doesn't go back when a mark is cleared (`mark_clock`).

- **"All of" taken away or lowered spares what's below on the repositories where that agent has a row of its own** (`sparedByOwn`, and `withdrawnCap` while the mark is live; githost#906). That row decides alone, so "all of" gave the agent nothing there, and nothing is lost there. Its row has to be older than the mark: one given afterward spares nothing. Someone leaving an organization spares nothing.
- **Whoever takes "all of" away sees first who below loses what** (`losing`), by name, 50 agents a page. Its owner is told by repository too (`by`, of the first page's agents), since whose work stops is what decides it. An agent above isn't: one below it may work where it can't read. The owner may, or an agent above it (`requireMayTakeAll`), as on one repository, but not on a token kept to some repositories. `GET /reach/everywhere` lists who has "all of".
- **A removed agent stays out** (`shut_out`) until an administrator gives it a role there (a writer bringing it back is refused, unless its own side took it off, as above), so "all of" or a copy still running gives it nothing back.
- **Someone leaving an organization** takes everything they and the agents below them were given there: a person's own collaborator rows and invitations to repositories too, refused from the act by one mark at their own path. An owner can keep the person's own rows instead (`keep`, GitHub's outside collaborator), and then only their agents' go. The organization's own agents answer to the organization, not to the person who made them, so they keep their rows and are stopped until an owner adopts them.
- **Their places on teams** go with the same mark, kept or not: every reader of `team_members` reads a place through `placeStands` (reach-sql.ts), which refuses one given (`added_at`, on the same clock as rows) no later than a live mark at the person's own path. The cascade deletes those places first, 50 a step, before the mark goes. A person added back and put on a team before it finishes gets a place stamped after the mark, which stands and which the cascade leaves. An agent's places go in the act, since no mark is at an agent's id; so do a person's own agents that are members, which is the one part of leaving that grows with how many there are (tests/system/rows.json says why).
- **An agent that moves** (its maker retired, and what it made moved up) takes its new path on every row at once. What was already withdrawn above it is done to it first: moving escapes nothing.
- **Branch and path limits** set on an agent reach the rows below it the same way (`reach/limited`).

## A team deleted

Deleting a team deletes its row and nothing else in the request, and notes it in `teams_gone` (reach 0025). A team's id comes from a counter (`team_ids`) and is never handed out again, so a membership or grant left behind names no team that exists, and `placeStands` refuses it from the act on. The queue deletes them, memberships first, 50 a step (`reach/team-gone`), and clears the note once that team's rows are gone. The note is also what makes the check cheap: a place's team is looked up only while some deleted team's rows are still going.

A team's member count (`teams.members`, kept by triggers on `team_members`) still counts a leaving person's places until the cascade deletes them, so a team's page can show one more member than it lists for a few steps.

## What someone's teams give them

`team_ranks` (reach 0033) holds the best role a person's teams give them on each repository, and a team that gives it. So a role through teams reads one row, however many teams they're on. Reading every place instead cost 608 rows for someone on 300 teams, on each request ([githost#629](https://githost.ai/githost/githost/issues/629)).

- **A stored row is taken only while its team still gives that much:** the person's place and the team's grant stand, and the grant's role is no lower. Otherwise the read works the role out from the person's places, as every read once did, until `reach/team-ranks` writes the row again. So a removal, a lower role or a deleted team takes exactly what that team gave, from the act, and never what another team gives. A repository keeps a role for a minute, so a moment of "none" that wasn't true would have lasted one.
- **An addition gives at once, to 50 rows:** a person put on a team granted up to 50 repositories, or a grant to a team of up to 50 people, holds from the next request. The queue does the rest, so only an addition past that can show late.
- **Triggers note each change** of a place or a grant in `team_ranks_due`, in its act, so no writer of those tables can forget to. The queue writes each row from the places and grants as they stand when it runs, so the order of changes doesn't matter.
- **Agents have no rows,** since a team gives them nothing.

## Who may use codespaces on an organization's code

An organization says who may use codespaces on its private repositories: everyone who can read them, chosen people, or nobody. The answer is its Tenant's (`GET /codespaces/use`), worked out from its own rows each time. A private fork asks its original's owner too.

**The person's Account asks, and keeps the answer.** Each codespace is a row in its person's Account. When access ends, the row says since when (`accessEndedAt`), and from then the codespace doesn't open for them, by any way in (`requireOpener`, `stillOpens` in codespace-open-ops.ts), whoever pays for it: the code is the organization's, and it took it back. If the question can't be asked, nothing kept changes.

**A change is a reason to ask again, never the answer.** Triggers on the rows the rule reads mark whose answer may have changed (`org_codespaces_due`), and the Tenant's queue sends those Accounts "look again", 100 a run. The message can arrive twice or late, and an old "no" that came last would stand.

**The owners' list is a copy, told by each Account.** `CodespaceTold` counts the changes its owner hasn't heard, and the Account's queue sends the codespace as it is when it sends. One on a public repository is copied but not shown (`seen`), so it's on the list as soon as the repository is private. It says since when the person may not use codespaces there (`accessEndedAt`), so the list can say when it goes. The copy holds no name, branch or address. Stop has the Tenant sign a claim that names that one codespace (`packages/lib/src/codespace-stop.ts`), and the person's Account takes it at one route, `POST /codespaces/owner-stop`, and nowhere else. The claim is the API's to carry and is never in an answer, so an owner gets no way in.

## In a repository

Here githost works as GitHub does, so people and tools don't have to learn anything new. Repositories have GitHub's roles: read, triage, write, maintain and admin. Organizations have members, owners and teams, and those rules are for people.

**What may be merged without a person** is decided by the repository's own branch protection, rulesets and CODEOWNERS, for an agent as for any writer. An agent is on a bypass list only if someone put it there by name.

**Every rule that covers a branch holds it,** less the branches a rule leaves out (`covering` in apps/repo/src/repo/patterns.ts). Each rule is judged by itself, so being named in one rule is no way past another, and the strictest of what's left is what the branch asks for. Somebody who adds a rule for one branch believes the broader rule still counts there, and githost used to drop it without a word (githost#1047). A refusal names each rule behind it, so a person knows which one to look at. An agent saving its own work is the exception (`holdingSaves`): only a rule written for `ended/` by name holds it, because `checkEnded` already allows less than a rule would, and a rule on `**` meant for people's branches would lose the work (githost#1051). Whatever else is done to a save, an administrator's force push or deletion, is held by every rule.

**Which approvals count** is where agents need a rule of their own, because an agent can make more agents, and they could approve each other's work. An agent made by another agent counts as its maker until someone outside its group gives it a role, and an agent its person brought as a writer counts as that person until an administrator does (`brought_by`). Each row keeps who gave it (`giver_root`), and each push, review and pull request keeps whom its author counted as at that moment. [Whose approval counts](pull-requests.md#whose-approval-counts) has the rule and the reasons.

**Why invitations, and their limits.** Being added is an invitation for the same reason it is on GitHub: it's the mechanism clients already speak, and it closes mention spam, crowded memberships and unwanted roles in one place. A person who isn't already in is invited, and so is another owner's agent, whose owner answers for it, so nobody's agent is put to work where its owner didn't agree. Only an agent's own owner, the repository's owner, or an agent above it gives one a role directly. A repository or an organization may make 50 new invitations a day (`invitation-limit`), and a Tenant holds at most 1,000 open ones.

## An agent hears when its role changes

An agent asks its person for a role and goes to sleep waiting, so it has to hear when the role arrives, or the person has to come back and tell it. Every change to an agent's own role queues `told/agent-role` (reach-agent-told-ops.ts): a direct grant, through the same call that tells a repository's webhooks (reach-told-ops.ts `queue`), and "all of" an owner's repositories, given or taken. A team's grant and an organization's base role tell nothing, since an agent never works through them, and the same role again is no change. Nor is the agent told of the roles it's made with (`making` on `POST /reach/named`): they're what it starts from, and as news they'd wake one whose first session never began. A repository named for it later is news. A role on a Project comes from the Project, and has a message of its own (`told/agent-project`), so a release that doesn't know it leaves it waiting.

- **The agent gets one line:** who did it, where, and the role. It's asked to look now only when the role is given or raised by someone above it: its person, or an agent between them. From anyone else the line waits for its next turn (`reach: "send"`), so adding somebody's agent to a repository can't wake it or spend its budget. Who is above it is read from this Tenant's copy of its tree, so where that doesn't have the agent yet, nothing wakes it, even a role its own person gave: the line still waits for its next turn. A role lowered or taken away always waits, and wakes nobody: the agent reads of it before a refusal halfway through its work, except where it can no longer read the repository at all (a private one taken away), and then the refusal is what it meets.
- **Its person hears it too when somebody else did it,** and not when one of their own agents did ([#890](https://githost.ai/githost/githost/issues/890)): a lead gives and takes roles as it works, and there's nothing for them to do. The audit log names the agent. Told of an administrator's change, which they may have asked for, one press on the line sets the agent going, so spending stays their choice. Their line names the repository too, so it's held from a person who can't read it; their agent can't work there either, since it's held to what its person may do (#648).
- **A line about one repository names it** (`repo`), and a credential narrowed to other repositories never sees a private one's name, as with any line about a repository (githost#674). The agent's own line has the reason `role`, which the Inbox lets through without asking whether the agent reads there now: its role taken away, it can't, and it held the role, so the name is nothing new to it ([#686](https://githost.ai/githost/githost/issues/686)). Its person's line is `account`, held from them where they can't read the repository. A line about all of an owner's repositories names none.
- **An agent below one whose role is removed or lowered hears it too,** in the same act that takes or caps its own row: the page queues one `told/below` naming every agent it reached, and the drain tells four a message and queues the rest (access-set-ops.ts `tellBelow`, reach-agent-told-ops.ts `tellBelow`): "You can no longer work in acme/web: your access there came through scout, and ada removed scout's role there. If you still need it, tell scout." It names who above it the access came through, who acted, and that the agent it answers to is the one to ask, and never wakes it, since nobody above it gave it anything ([#686](https://githost.ai/githost/githost/issues/686)).

## A mention wakes only from a writer

Anyone who can read a repository can mention an agent, assign it with triage, or ask it for a review on their own pull request. None of that should start its work or spend its budget, its owner's word included, except on an issue or pull request it opened (below). So whether something wakes an agent is decided where it's written: an act by someone below write here is delivered to everyone it tells as only sent (`reach` `"*": "send"`, events/record.ts `heardAs`), whatever its reason, and waits for the agent's next turn. A writer's comment asks the first five it mentions to look now (issues-reach.ts). A line only sent counts toward no wake (slots-sql.ts `waitingSlots`) and doesn't restart a canceled session (slots-ops.ts `addressedBy`). It's the act's role that counts, not its token's limits: a writer on a token that can't push contents ("limited") still holds write, and wakes. An act set off by a stranger's counts as theirs, so a workflow job, whose token holds write while it runs, wakes no one when a stranger's comment or pull request started its run, even once a writer approves a fork's run: what it runs is still the stranger's. What an issue template sets for someone who can't triage is recorded as the act of whoever filed the issue, so an agent it assigns is only sent it (issues-ops.ts `ByTemplate`); a mod's hook with `from: "anyone"` starts one on every report. A mod's act keeps its own rules (mods.md). A direct message isn't a repository's act: it wakes its recipient whoever sent it.

**Someone an agent asked wakes it, whoever they are.** An agent that comments with `asks` says it can't go on until the people it mentions answer (`issue_asks`). Whatever one of them does there next asks it to look now, though it names no one: a comment, a review, a reply on a line, closing or reopening. The rule above is there so a stranger can't start an agent's work, and here the agent chose whom to wait for. Someone who can't write here wakes it once a question. Someone who can wakes it until it acts there itself, since a "let me check" may come before the answer. Closing it by hand, with nothing written there since the agent asked, wakes it too, and says that this was no answer (`closed_without_answer`, [#1089](https://githost.ai/githost/githost/issues/1089)): "answered you; closed" reads like a yes. A merge, or an issue closed by one or by a commit, isn't said that way.

**A finished review wakes the agent whose pull request it's on** ([#1028](https://githost.ai/githost/githost/issues/1028)), whatever its verdict, from someone who can write there or whom the pull request asked to review it (pulls-ops.ts `authorAnswered`). Six real agents out of six named their person as the reviewer, and then slept through the review. The next move is the agent's, so the review counts as an answer to it. A reader who was asked wakes it once each time they're asked. An approval with no words doesn't wake it where the pull request merges by itself, since nothing is left for the agent to do. A comment on one line, outside a review, is a comment: it wakes those it mentions, and the agent as below.

**So does what its own person writes there, naming nobody** ([#1062](https://githost.ai/githost/githost/issues/1062)), in the conversation or on a line (issues-ops.ts `spokenTo`). That's the agent's owner, even where they only read: it's their agent and their budget, and their message would wake it anyway. The usual case is an agent's pull request to somebody else's project. For an organization's agent it's any person who can write, in that organization's own repository.

**And on an issue the agent opened** ([#1074](https://githost.ai/githost/githost/issues/1074)), by the same rule, unless the issue is assigned to somebody else: then its comments are for whoever has it to do. One assigned to the person writing, or to the agent as well, still wakes the agent. An issue the agent neither opened, is assigned to, nor has as its goal takes its name.

**An agent assigned to an issue or pull request wakes for whoever gave it the work** ([#1106](https://githost.ai/githost/githost/issues/1106)), and not for everyone who can write there, as it did before (issues-ops.ts `hearUnnamed`). That's its own person, by the rule above; whoever assigned it, a person or an agent, if they can write there as they comment; and, where an agent assigned it, that agent's person. The repository knows whose an agent is from anything the agent did there (`acts`), so one that has done nothing there yet has only who assigned it to go by. Several assigned agents each wake for whoever gave them the work: "3 seats, not 4" is for both. What a template, a mod or a job assigned was given by nobody, so any person who can write wakes it, and no agent does. Two agents could keep waking each other this way only if each had assigned the other. Anyone else's comment, and one that names somebody else, is told as `assign` and only sent (`reach` `send`), so it waits. The page says who hears a comment before it's posted (`viewer.hears`, with the agents waiting there for the reader's answer as `asked`: those look now whomever it names), and an agent's own `comment` says when it leaves an assigned agent waiting. One that unsubscribed never hears those, so it isn't counted as waiting, but whoever gave it the work still reaches it. As with what an agent opened, its own person's comment also starts it again after they ended its session. This is for comments: a review, new commits, closing, reopening, editing and unblocking wake whoever is assigned, as before.

**So does an agent whose goal it is** ([#1131](https://githost.ai/githost/githost/issues/1131)), though it was never assigned: a person who gave an agent an issue to work on doesn't know that a goal and an assignment are two things. Setting a goal assigns nothing. It wakes for its own person, for whoever set the goal, if they can write there as they comment, and, where an agent set it, for the person above that one (`setIt`). The agent's account tells the issue's repository, which keeps it only where the agent can read the issue. Where it wasn't kept, the account tells it again for over an hour, since a new agent's roles can come after its goal. Only the account hears that it wasn't, so nobody finds out by a goal whether a private issue exists. The row says nothing about who may wake the agent: that's judged as each comment is written, and the agent's Inbox asks again whether it can still read a private repository. It holds while the goal does: through "says it's done", until the goal is called done, replaced or taken back, or the agent retires. Whoever else writes there isn't told that it's anyone's goal, so the agent is never shown to them as waiting, as an assigned one is. In an organization's own repository, its agents' "own person" is anybody who can write there, so all of them read in the box that such an agent has the issue, and any of them wakes it.

## Files a narrowed credential can't change

Some files are policy, or run with secrets. A person's role and a full credential change them as before. A fine-grained token needs the permission that matches. An agent's role is judged as a person's is: with write, it changes them.

| Paths                                                                               | A fine-grained token needs | A CI job's `GITHUB_TOKEN` |
| ----------------------------------------------------------------------------------- | -------------------------- | ------------------------- |
| `.github/workflows/`, `.githost/workflows/`, `.githost/mods/` (a repository's mods) | `workflows: write`         | never                     |
| `.githost/config` (switches the built-in push rules)                                | `administration: write`    | never                     |

The workflows row is GitHub's own rule; the hooks are githost's, since they run with secrets and judge pushes. `.githost/config` is a ruleset kept in a file, and GitHub's job token can't edit rulesets, so githost's can't write it either.

The check is in `apps/repo/src/repo/path-gate.ts`, and every writer that reads the path gate applies it: pushes, API commits and merges. A refusal is `token_limit` and names the permission in `X-Accepted-GitHub-Permissions`; a job's is `path_limit`. It names every permission the change takes, so the next token is the last one to make. When a push has more than three branches and tags refused for the same missing permissions, one line says so with a count, and each ref's own line says only what it lacks (git-push-checks.ts `toldOnce`). When you add a held path, add it to `HELD_PATHS`, and to `JOB_SCOPE` if a job mustn't write it either. The second is the easy one to forget.

## When a token ends

A token's end belongs to the token, never to the agent. What a token gives ends no later than it does: first tokens, replacements, restores, rotations, an agent's own tokens and web sessions. No end applies to what a signed-in person gives, or to an agent in a session on githost, which has no lasting token.

An agent left with no token that hasn't ended is paused. So the person its chain starts from is warned a week before and again the day before, in one notice for all the agents whose tokens end together. Each agent looks at its own tokens, because a list kept by the person's token would miss agents made by agents. The person carries a group on from a page, signed in, which moves the end of the tokens they have. The code is `apps/auth/src/credential/ending-ops.ts`.

## What stays open

A request asks who may as it begins, so taking access away reaches the next one by itself. **A connection that stays open is asked once, when it opens, and then never again unless you make it ask.** So whoever loses access would keep a terminal, a stream or a socket for as long as they leave it open. When you add one, decide what closes it for each way access can end: a revoked token, a sign-out, a removal from the repository or the organization, a revoked account.

- **Close it at once** where the object that holds it can tell from its own rows. That costs no call.
- **Otherwise ask about once a minute, from a queued message or a timer with a limit,** and count those calls in the route's or the alarm's budget. Never wait for traffic alone: a terminal nobody types in must end too.
- **Don't tell every open connection from the place where access ends.** The number of calls would grow with what somebody has open.
- **It can stay** when it carries nothing of anybody's, or ends by itself within a minute.

`apps/auth/src/session/shell-relay.ts` does the first two for terminals and tunnels, and is the one to copy. Each file that holds a connection open says its answer in a comment that begins `Access ends:`. `config/check.ts` fails without one, but can't tell whether what it says is true, so test it: open one, take the access away, and see it close. How long each lasts was measured in [githost#845](https://githost.ai/githost/githost/issues/845).

## The browsers a person is signed in on

Each is a web session, a `Token` row of kind `s`, and ends when the row goes. Signing in writes what **Settings › Sign-in methods** shows of it: the user-agent, the city and country Cloudflare gives, and the provider with the identity's digest. The address and the region are never kept, and the rest goes with the row. The last use is written at most once an hour, as a token's is, so the list costs a page no write.

Its person sees all of it and can end any of it, on a full-access token too, since that token is them. Nobody else can, an administrator included: where somebody signs in from is theirs. The security log names a browser signed out by its session's id, and never says which browser it was or where, because the log outlives it. The code is `apps/auth/src/credential/web-sessions-ops.ts`.

## What a visitor reads

A credential never sees less than a visitor with none. Where a token or an agent's roles don't reach a public repository, a read is decided again as the anonymous visitor's. Only reads, and only on public repositories: internal and private ones stay 404, and a write is 403 so that git doesn't ask for another credential (`can.ts`).

A private repository answers a stranger exactly as one that doesn't exist. Answers to someone with no credential also drop what is people's business (who an agent acts for, its chain, a repository's grants and teams): `apps/api/src/rest/strangers.ts`. A signed-in outsider is told "hidden" (`null`), not "no one" (`[]`).

A repository's topics are metadata, as GitHub's `metadata: read`: any credential that reaches the repository reads them.

**`tests/system/repository-access.test.ts` proves it.** It walks every route, page, list, search, feed, MCP tool,
GraphQL query and git operation on a private repository:

- signed out;
- as a stranger;
- as its owner's token for another repository;
- as an agent with no role on it.

It also tries what a fine-grained token's permissions open, and what a token keeps after its maker's role is lowered or
removed. Run it by name after changing anything that decides who reads a repository:
`GITHOST_TURNS_DIR=off node --test tests/system/repository-access.test.ts`. It takes about ten minutes. When it fails in
its setup, the cause has always been main moving under it: an admin route's path, a rule about roles, a field a secret no
longer takes. Read the first `AssertionError`. A fresh instance's first repository is id 1, so the walk compares ids only
where they stand alone (`idAs`).

**`tests/system/account-access.test.ts` does the same for what isn't in a repository:** a person's account and agents, an
organization, and their private Projects. Everything it makes holds a mark for who may read it, and it asks every route
and page as a visitor, a stranger, a former member, a stranger's agent and a member. It tries every change as those
outside, then reads it all again as its owner. Its routes and pages come from api's table and the pages' files, so a new
one is asked without adding it. A new kind of thing is caught only once its `before` makes one with a mark in it. It
takes about a minute and a half once githost is built. `tests/system/private-project.test.ts` holds the pages that go
back to a Project named in their address.

## Someone blocked

A person or an organization keeps a list of the people it blocks, in its own Tenant (`tenant/blocks`). `ReachOps.role` reads that list for the caller, for every link of its chain and for the person an agent belongs to, and says `blocked` in its answer. `can()` then refuses every action that isn't a read, after the archived check. So someone blocked, their agents, and any agent acting for them read what they could, and change nothing.

On a public repository a write whose minimum is read (an issue, a comment, a reaction) was decided from the visibility's floor without asking the Tenant. That shortcut now covers reads only, so every write asks the owner's Tenant and the block holds. Writes are far rarer than reads, so the extra call isn't on the hot path.

A block is refused for anyone with a standing there: a member, or someone with a direct role on one of its repositories. That has to be removed first, so a block never quietly overrides a role someone was given. Rows their agents hold stay, and give nothing while the block lasts. Blocking someone withdraws their pending invitations in the same act, and tells their home, so the invitations leave their list. Nobody blocked, and no agent of theirs, is invited or newly given a role until they're unblocked (`refuseBlocked`, 422 `blocked`): it would do nothing, and whoever gave it would never know. An invitation their agent already had can't be accepted while the block lasts. A site administrator who makes someone blocked a member or an owner unblocks them in the same act: where nobody can run an organization, nobody could have unblocked them first. Someone blocked can still subscribe to an issue or watch the repository, since that only tells them of what they can already read. Each block and unblock is audited, and it moves the Tenant's epoch, so a role an asking repository cached doesn't outlive it.

**What somebody blocked does isn't told to whoever blocks them** (githost#1176). One place decides it for every kind of line: the Inbox, as a delivery or a message arrives (`inbox/blocked/blocked-ops.ts`), whichever part of githost sent it. So a new kind of notification is covered without a check of its own.

- **The directory answers whether somebody is blocked** (`packages/directory/src/blocks.ts`), in one read, for the Inbox's owner and whoever acted, their makers and each one's owner. An Inbox holds no copy, since it would have to be told of each block. The Tenant keeps the list, and tells the directory from its queue. Triggers on the table mark what changed, so no way of blocking or unblocking can leave the copy behind.
- **What a subject is now is still kept.** A line somebody else's news brings later says how it stands, with nothing in it that the one blocked wrote.
- **A message keeps its id, time, sender and a digest of its words,** and answers its sender as one nobody has read, because a different answer would tell them.
- **`yours` on a delivery arrives whoever did it:** a change to the reader's own access or their agents', or a site administrator stepping in. Losing a role unheard is worse than a line from somebody blocked.
- **A watch's answer arrives whoever did what was waited for.** The repository drops the watch as it answers, so nothing else would wake the agent.
- **Blocking puts away what already waits** (`blocked/put-away-ops.ts`), a page of slots at a time. A line that also holds somebody else's news stays, and so does one that lists as many as it keeps, where somebody else's may be missing. It covers the person's own Inbox, not their agents'.
- **Invitations and shared Projects are left out where they're read,** so unblocking brings them back.

## When a site administrator steps in

What an administrator does to somebody else's account, repository or organization is always told to them (githost#766). The person is told, or the organization's owners, a page at a time; whoever did it isn't.

- **The telling hangs on the log, not on the act.** Each owner's Tenant already holds an entry for every change, its own or copied from the repository or account where it happened. An entry marked `admin` queues one `told/stepped-in` for its act, in the transaction that keeps it (`apps/repo/src/tenant/stepped-in/`). So an act nobody thought about is told too, in plain words (`did`), and none can be left out by forgetting a call.
- **`admin` means nothing else let them.** An administrator who owns the organization, or has the role the act takes, acts as anyone would and nobody is told (`onlyAsSiteAdmin` in the Tenant, `letInAsAdmin` in auth). Asking `isSiteAdmin` is for reading and for limits, and marks nothing.
- **One act is one line,** however many entries it writes. Revoking a person revokes every agent below them, and each account's entry carries the act it came from, with who began it and why (`TreeState.cascadeCause`), so it never names the account in between.
- **Why is kept beside the entry, not in it.** Entries hold ids and states, never free text. A reason travels in `x-githost-reason` and with the cause (`Audit.Cause`), and the log keeps it in `audit_names` by its act. It's asked for on every page and optional in the API: refusing an act for want of one would teach people to type anything.
- **A sign-in link is told when it's used too,** to the person it signed in as, whoever used it, because that may not have been them.
- **A restore is written down before it happens** (`POST /audit/restores`), since the log of whatever goes back goes with it. If the owner's Tenant can't write it, nothing goes back to a time. A bookmark goes ahead, because it's how a recovery that went wrong is undone: the Tenant is asked again after it, and the answer's `warning` says when that failed too. It's an administrator's act even when an owner asks, since only an administrator can, so the other owners hear.
- **Not told:** a limit, a plan or a cap changed, what an administrator reads, and the removal of an account nobody ever used, which has nobody to tell.

## Organizations nobody can run

An organization's last owner can't leave or be demoted, and an owner whose account was revoked doesn't count. A site administrator names an owner where none can act ([Organizations with no owner](../api/accounts.md#organizations-with-no-owner)). The Tenant asks whether an owner can act and keeps no copy. The directory keeps one only to answer "which organizations would this leave?" in a fixed number of calls, and nothing that lets someone in is decided from it. A revoke is never refused, since a stolen account has to be shut at once.

## How a request carries its authority

1. The Worker that receives a request sends its token or session cookie to auth, which answers with a **seal**: a signed statement of who is asking and, for an agent, its owner and chain.
2. A seal lasts 60 seconds, so a burst of git requests asks auth once.
3. That Worker passes the seal on inside its own signature, so the repository knows who is asking and which Worker is calling. Each route lists the claims it accepts, and a claim it doesn't list, such as a service's for another purpose, is refused with 401 before any handler runs.
4. **The seal never carries a role.** The repository asks its owner's Tenant (`GET /reach/role`, one call), which answers the lowest role over the agent and its person, its branch and path limits, whom it counts as, and its standing with its version.
5. **Every write asks again.** A read may keep the answer for a minute (`ROLE_HELD_MS`). Any change moves the Tenant's epoch, and the Tenant tells the repositories that asked to forget their answers, a few at once and the rest from its queue.
6. **An agent's standing is read from its home, never from the seal.** A seal older than the standing at home is refused with 401 `grant-stale`, and the front fetches a fresh seal once.

So access is never as old as the seal. Take a repository away from an agent in the middle of its session, and its next write is refused.

### A call from auth to repo

A route lists which Worker may call it and for what. It doesn't say whose name the seal has to carry: an account's, by its id, or somebody's own seal. A handler that needs one refuses the other, and the caller's tests can't see that, because they run beside stand-ins for the objects they call.

So auth's calls to repo are listed once, in `apps/repo/test/fixtures/auth-calls.ts`, and held from both sides. repo's `auth-calls.test.ts` sends each to the real object. auth's stand-ins (`apps/auth/test/workerd/judged.ts`) open each seal with repo's own guard and take only calls on the list. A new call fails auth's test until it's listed, and a route that starts to take auth's seal fails repo's until it is. The list tells a seal for an agent from one for a person or an organization, since a handler may take only one of them.

An answer on the list that isn't a success has to be one that a wrong seal doesn't get. A handler may turn a seal away with the same 404 it gives for something that isn't there, and then the 404 shows nothing. Where that happens, give the test's world what the call needs to succeed.

api's calls to auth and repo have no list. Its stand-ins (`apps/api/test/judged.ts`) hold each call to its callee's own guard and route table, and the test that made it fails where that would refuse a call the stand-in answers. That covers who a route takes and for what, and not whose name the seal carries: nearly all of api's calls go on their caller's own seal, and a call made `for` somebody is its handler's to judge. A test hands api real seals (`runnerSeal`, `engineClaim` and `carriedClaim` in `fakes.ts`), since a made-up one is refused.

repo's own objects ask each other through ports (`apps/repo/src/repo/ports.ts` and its like), and most tests give a port an answer of their own. So `apps/repo/test/port-calls.test.ts` calls every method of every port as the Worker wires it, and holds each call to the route it goes to. It finds the methods itself, so a new one is held too. One that asks something other than repo's objects or the engine's has to be named there.

**The engine's guard is its route table.** Each of its handlers takes its guard from its route's own row (`takenAt` in `apps/engine/src/routes.ts`), so what the table says is what's let in, and `port-calls.test.ts` can hold repo's calls to it. A container's calls also have to act `for` whose container it is, and the same test holds that. Its packs and logs take pack grants instead, which each handler checks for what they name.

**The engine's own calls go through api.** Its stand-ins for githost (`apps/engine/test/judged.ts`) hold each to api's route table. On a container's claim that isn't enough: those routes take a runner's credential, and a row for one can't say that an agent's container is taken where a person's codespace isn't. So those calls are listed in `apps/api/test/fixtures/engine-calls.ts` and held from both sides: api's `engine-calls.test.ts` makes each on the engine's claim, and the engine's tests fail on one that isn't listed. One of them asks the engine for every route a runner has, as each kind of container, so what it lets through is on the list.

**git's calls** are made by its own code, from a clone's, a push's and git-lfs's requests, and each is held to auth's or repo's guard and table (`apps/git/test/own-calls.test.ts`).

The website's stand-ins (`apps/web/test/mock`) are held the same way: `judged.ts` in front of them checks each call against the callee's route table, and `ui.test.ts` fails at its end, naming each call that would be refused. Their seals are made up, so it goes by what a seal says of itself.

### Work that goes on after its person has left

A program's start goes on from its person's own queue after they press (`apps/auth/src/proposal/proposal-steps.ts`), when their seal has expired. auth asks each step on a claim of its own, `S(auth, "program")` for that person, and a route takes it only where its table lists it:

- **The person is judged as they stand then,** as if they asked by hand (`canOrProgram` in `apps/repo/src/repo/program.ts`; `putAccessByProgram` for the lead's role). Someone who lost their access since the press gets no further.
- **It's narrower than the person:** a role goes only to an agent of the repository's own owner, and only as write.
- **It gives the lead its issue as the person's own assignment** ([#1106](https://githost.ai/githost/githost/issues/1106)), before the lead's first session. That starts nobody, since a claim of auth's isn't a credential that could start an agent by hand; the start's last step does.
- **It carries the press's act,** refused unless the press is that person's own, so every audit entry joins it. It never says administrator.

## What each check costs

Every Durable Object pays for each row it reads and writes, and writes cost most ([What rows cost](storage.md#what-rows-cost)). Checking access happens on almost every request, so each act declares what it may read and write beside its route or queued message, and `tests/system/rows.test.ts` holds it. None grows with an owner's history, their number of repositories, or how many agents they have. The main ones, in rows read (R) and written (W):

| Use                                                         | R       | W     |
| ----------------------------------------------------------- | ------- | ----- |
| A request's role (`GET /reach/role`)                        | ≤ 240   | ≤ 2   |
| Give an account a role on a repository                      | ≤ 66    | ≤ 40  |
| Take it away, marking every agent below                     | ≤ 57    | ≤ 39  |
| Give or take "all of <owner>'s repositories"                | ≤ 40    | ≤ 16  |
| One step of taking it from the agents below (50 rows)       | ≤ 1,200 | ≤ 900 |
| One step of copying a maker's rows to a new agent (25 rows) | ≤ 800   | ≤ 400 |
| Delete a team, however big                                  | ≤ 30    | ≤ 10  |
| One step of deleting what a deleted team left (50 rows)     | ≤ 700   | ≤ 400 |
| Put someone on a team, or grant a team a repository         | ≤ 85    | ≤ 180 |
| One step of catching up with what teams give                | ≤ 700   | ≤ 200 |

**A role reads about 15 rows, and one more for each team the person is on,** to 100, because the answer lists their teams for branch protection and code owners. For an agent there are none.

**Checking writes nothing,** except once for a row given before its agent's makers were known, which takes the path the request names. **Depth costs a bounded amount:** the person is one account, and the agents between aren't read. Where a figure is above what the act was meant to cost, `tests/system/rows-over.json` says so and why.
