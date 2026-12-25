---
title: How secrets and keys are kept
description: "For contributors: where each kind of secret is sealed and who can open it, how an agent uses a key it never holds, and what happens to a token or key that leaks."
order: 22
---

# How secrets and keys are kept

Read this before you change anything that stores, hands over or looks for a credential. [Keys](../using/keys.md) is for people using them.

**Whatever an agent can read can end up somewhere else:** in its transcript, at its model's provider, or in its next commit. Careful instructions don't prevent it, because one command that prints the environment is enough. And once a value is out, only the service can take it back. So where githost can keep a value out of a machine, it does, and taking it away is then something githost can do alone.

## The kinds

| Kind                | Who gets it                                                                                           | Does the machine hold the value?                        |
| ------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| An Actions secret   | The jobs of a repository's or an organization's workflows                                             | Yes, as on GitHub                                       |
| A Codespaces secret | Every machine it applies to, an agent's included                                                      | Yes, except Claude's credentials, which are _held back_ |
| A saved key         | Whoever it's given to: an agent, an organization's repository, a repository's workflows or its mirror | Never                                                   |

**A saved key is the one way to let an agent use something without seeing it** (githost#757). Any Codespaces secret could once be held back too, so which to use depended on where the secret had to live. Keys can now belong to a person or an organization, and they do more: they're given to chosen agents, until a date, with a record of each use. So only Claude's credentials are still held back (`notHeldBack` in `packages/lib/src/secret-names.ts`). They're what an agent runs on, and not something it's given for its work.

## How a value is stored

- **It's taken only sealed,** to its level's public key, as `gh secret set` sends it. The Settings pages seal it in the browser the same way. No route ever answers with a value.
- **Codespaces secrets and saved keys can be opened only by the engine.** The repository's Worker stores and serves them and holds no key that opens them, so a mistake there, or a leaked read of an object, shows only sealed boxes. A new value arrives sealed to its level's own key, which that Worker does hold, and it's sealed again for the engine within the same call.
- **Actions secrets, webhook secrets and exports are opened by the repository's Worker,** because it hands them over itself.
- **Each box is sealed for its own place,** by level and name, so one moved to another name or repository doesn't open. A saved key's seal includes where it may go, so nobody can send a key someone else saved to a host of their choosing. A new host, header or call takes the value again. Narrowing doesn't.

**A credential that belongs to a person is never a Worker secret.** The test: would that person rotate it, revoke it, or take it with them when they leave? Then it belongs in the sealed store, set by them, with a record of who set it and when. A Worker secret is the instance's own.

## How an agent uses a key it never holds

1. **The machine has a stand-in** where the key would be. It has the key's shape, so programs accept it, and where there's room it says what it is, so whoever finds one in a commit knows that no key got out. It's worked out from a secret of the engine's, the caller and the key's id (`stand-in.ts`). Nothing stores it, and another agent's is worth nothing.
2. **The machine's calls to the key's hosts pass through the engine** (`key-egress.ts`). One with no stand-in goes on as it was.
3. **Otherwise the engine asks whether this caller may use this key, for this call, now.** The answer brings the key still sealed.
4. **The engine opens it, puts it in that one header and sends the call** (`key-swap.ts`, `door.ts`). It takes the key out of whatever comes back.

Each rule in `apps/engine/src/door.ts` answers a way that a key gets out, and its head lists them. These are the ones a change is most likely to break:

- **Where a call goes is never read from the request.** Only listed headers go on, a redirect is handed back and not followed, and a path that could be read another way is refused and not tidied.
- **Anything that lets a caller name another method or path is refused before asking,** in a header, the query, or a form or JSON body. So is `TRACE`, which sends the key back. A multipart body is too large to read first, so it's checked as it streams and cut off where it names one. The service then gets a broken body and acts on nothing.
- **Taking the key out of the answer is a second layer and not a promise.** A service can repeat a request in a form we don't look for. That's why a key names the calls it may make, and why the docs advise making a narrow key at the service first.
- **The record says who, where and what was used, never the address.** An address can hold a secret too.
- **githost's own hosts never go through the door.** Otherwise a stand-in could act on githost as the key's owner. Calls to Anthropic go through the engine's model gateway, which meters them.
- **A key's name becomes a variable in the machine,** so names that programs read for something else, such as `LD_PRELOAD`, are refused when a key is saved and again when a machine starts (`packages/lib/src/key-names.ts`).

### What the machine has to trust

The engine has to read HTTPS, so a machine that holds keys adds a certificate to the system's list before anything else runs (`crates/githostd/trust-intercept.sh`). It goes straight onto the end of the list, and `update-ca-certificates` runs behind the start, since that takes about a second of a small machine's. Variables such as `NODE_EXTRA_CA_CERTS` point programs with a list of their own at the system's (`agent-keys.ts`). Every codespace and every agent's own machine has it from the start, with or without a key, because a key can be given later, and Cloudflare makes the certificate only for a machine that starts with a host to answer for.

It's been run with 18 command-line programs, npm, pip, gh, curl and wrangler among them. A program that pins a certificate refuses the engine's.

### What it can't do

It swaps only a whole credential in a header: a bearer token, a basic sign-in's user or password, or a header with the key and nothing else. A key that's sent in a body or used to sign a request, as S3's is, has to be in the program's own hands.

## Taking a key back

- **A saved key stops at the next request.** Every request asks, and nobody keeps the answer.
- **A person's secret taken from an agent goes from those it passed it on to.** An agent gives what it makes only the secrets it uses itself, checked in the transaction that gives them (`selectAgent`). Each giving keeps who gave it, so taking one back follows it down, and an agent the person gave it to as well keeps it (`takeFrom`).
- **A start's secrets don't hang on its goal** (`apps/api/src/runner/secrets-reach.ts`, githost#755). A person's own goes to an agent chosen for it that may write in any of its repositories. A repository's goes with the goal's, or with the only one the agent may write in. The agent's home says where to ask, and each repository decides, so a list a moment behind never gives one away. At most 8 repositories are asked for a person's secrets and 5 for the rest, and what's left out is named to the agent (`left`).
- **An organization's Claude credential is for agents that work in its repositories.** Where it isn't for all of them, `apps/repo/src/codespaces/works-in.ts` finds the one an agent works in, by the same rule as a repository's own secrets, and auth (as it picks where a start goes) and api (at each call to Claude) both ask it, so they agree. One that's for every repository costs no more calls. A person's goes wherever their agents work.
- **Whoever may list a repository's own secrets is told which of its organization's reach it** (githost#421), by name and date and nothing else (`apps/repo/src/codespaces/codespaces-org.ts`). That's GitHub's rule, and someone who can write there can already read the names from a job or a codespace of theirs. What reaches a repository is the condition a start uses, in one place (`appliesIn`), so the list can't say one thing and a job get another. A person's own secrets are in an object named as an organization's is, so the Repo first reads that its owner is an organization. A list that couldn't be read is an error, never empty.
- **A saved key belongs to a repository, a person or an organization** (githost#757), each in a keys object of its own. An agent has the nearest of each name, chosen once as it starts (`start-keys.ts`), since choosing at each use would let a key saved later change what a running program sends. The start tells a farther key's account which key was chosen in its place (`PUT /nearer`), only when that changed, so the farther key's page can say why the agent never uses it. The keys come in the same answer as the start's secrets, so a start has both or is asked again, and what an agent can't have is named to it. It's also told which variables hold a stand-in and for which hosts (`standIns`), so it doesn't take one for a broken key.
- **Whoever has a repository is told how many keys are saved in it** (`keys-count.ts`, githost#902), so their Keys page names the repositories with keys of their own in the one call it makes. Asking each repository would be a call for every one they have. The keys object marks a change by trigger and counts as it sends, from its alarm, and the mark goes only if nothing changed while the word was on its way. A home that answers 404 is asked again for about a day before it's taken as gone, since one still on the version before hasn't the route. The row at the home goes as the repository leaves, stays while a deleted one can be restored, and is only for showing.
- **A name's every place is answered by the owner's home** (`apps/repo/src/tenant/names-kept`, githost#1058): after a leak, an owner asks once where else a key's name is saved, `GET /account-keys/names/:name`. Each repository's stream carries `repo/saved-names`, every name of a key or a secret it saves, whole each time, and the home writes what differs. A repository with no row in `names_told` hasn't told, which is never shown as having none; nor is one that couldn't read all of its names. Only the account's owners, in person, are answered: a shorter list would read as "nowhere else". Names, never values, and none in a refused event or a log line. The repository tells, not its keys object (`apps/repo/src/saved-names`), since only the repository knows whose it is when nothing was ever saved: `saved-names/tell` is queued in the transaction that changes its own secrets, and around each write to its keys object, before the call and after. It reads the keys object's names, waits while a move is still being finished, and tells nothing if the repository changed hands while it read, so a new owner never sees the last one's names. A restore, a move and a recovery tell again, through `retell`. Whatever saves a name in a new place marks it there too. A name isn't a value: the same key may be saved under another one.
- **Deleting a secret names the agents that may still have it** (`apps/web/src/lib/secrets/still-running.ts`, githost#902), to whoever may delete it and reads the organization's agents. githost keeps no list of who was given a secret, so they're found by the repository each machine was last started for, on its row in the listing: one read for that repository's and one for all, whatever their number. Those started for the repository probably have it, and those started for none could, where it's the only one they may write in. So the words are never "nobody has it", and other owners' agents and people's codespaces are said to be left out. An agent in a codespace has its goal's repository's secrets, whichever of the owner's repositories the codespace is on, and its row has no machine, so that's said too. An agent is named until its machine is off, not until its session ends, since what it left running there may still have the secret: `container-life.ts` asks a machine with no work to stop after 5 minutes, and one whose stopped agent never finishes after 10, and ends it 10 minutes later. For a day, the page names them again to the organization's owners whenever it's opened: the audit log says what was deleted and when (`deleted-lately.ts`), so nothing is stored for it. When a machine came up isn't used to leave out those started since the delete: its state's time moves without a start too, and a list that hides one that has the secret is worse than one name too many. When the agent was made is used: one made since the newest delete never had it, so it's left out (with a minute's grace, as two objects' clocks tell the two times). **Renew** takes the secret from an agent that should go on working, since githostd asks for an agent's secrets at every launch, and so does waking one that's asleep; the page says both. While any agent is named, the message after a delete has a warning's color and says how many may still have it, since "deleted" on its own reads as done.
- **An agent has the secrets of its last launch, not of its machine's start** (githost#815). A machine stays up between sessions, so githostd asks at each start, resume and wake (`POST /agent-secrets/<session>` on `gateway.internal`), on the agent's own machine as in a codespace, and the answer takes the place of what was there, on the key door too (`ContainerDomain.launch`). If githost can't answer, it's asked again for 6 minutes, and then the session isn't launched: it never goes ahead with the last one's. What the machine itself started with is for what runs before any session, its repository's setup and a person who opens it.
- **Whose secrets a running machine holds only goes from nobody's to somebody's** (`ContainerDomain.bring`). A machine with a person's own secrets opens for them alone, and what an agent saved or left running may have them long after they're taken away, so only a start makes it nobody's again. A person's own come in at a launch only if nobody else has opened a shell, a tunnel or an app there since the start (`INSIDE`: one person, or several), and it holds nobody else's. Otherwise they're left out until its next start and named to the agent (`opened`), while its repository's and its organization's still come. Reading the machine through an agent's page isn't being inside, since pages ask by themselves.
- **They're never in Claude Code's daemon.** It gives every session the environment it was started with, over what that session was launched with (tried with 2.1.354). So they go in two files on `/dev/shm`, never saved and removed when the session ends: `secrets-now.sh`, which each command reads, and the settings the session is launched with, whose `env` its hooks and MCP servers get. The copy of those settings in githostd's saved folder has none of them. The names Claude Code would sign in with are only in the first.
- **A key given to an agent at work is set in the machine it has.** An agent that asked for a key is waiting for it, and somebody would have to restart it. The agent's home hears from the key's object that it's newly given, and sends the machine a `key` job. The engine then opens the way to the key's hosts and hands over the stand-in, asking api again whether the agent may have it. Commands the agent runs from then on have it, because they read `secrets-now.sh` as they start. What it began before doesn't, a program or an MCP server included. An agent that asked is told once, when the key is really there or with why it isn't, and is woken for it. Nothing already set is replaced: a nearer key of the same name waits for the next start, as the program running may be using the one it has. No machine is started for a key, and a key given to a whole repository is in each agent's machine from its next start.
- **An ask ends in the key's own object, however the key is given** (`givenAsk` in `apps/repo/src/keys/keys-ops.ts`). Giving the agent the key on its page answers the ask as the ask's own page does, so nobody is left with one that's done. The object tells how it ended from its alarm (`keys-asks-tell.ts`), and again until it's heard: each person's line leaves what waits for them, and a no goes to the agent's account, which wakes it. The page of an ask that's over still opens, for the last `MAX_ASKS_OVER`.
- **An agent that's gone asks for nothing** (githost/githost#873). Only its home hears that an agent was retired, revoked or deleted, and only its home knows everywhere it asked (`key_asked`). So the home ends each ask where it's kept, a few at a time (`apps/repo/src/tenant/waiting/waiting-actor.ts`), and drops a row only once its ask is over. An ask the home hears of late ends the same way. It's kept as ended by the agent itself, so its page can say that nobody answered. The pages also look at whether the agent is retired, and then show no form, for an ask the home never heard of.
- **What the machine said is kept beside the giving, and is no giving** (`keys_users.there`). The triggers that write the log and tell the agent's home fire only on the columns that say who may use a key. On any other they would log a giving nobody made, and tell the home, which would set the key again and be told again, without end.
- **An account's ask is made at the agent's home** (`apps/repo/src/tenant/account-keys/account-asks-ops.ts`), and told only to people who may give the key there. Where nobody above the agent owns the organization, its first owners are told, because an ask nobody hears of looks like one that's waiting. The repository an agent says it was working in is its own word, so it's shown only to a reader who can open it. It's kept only if the agent can read it: otherwise the ask itself would say that a private repository exists.
- **The engine keeps where an agent works, and says it at each use.** An organization's key given to a repository is for work there, and the machine would say whatever got it the key. So the repository is settled by api as the agent starts and kept beside the stand-in (`KeySwap.StandIn`).
- **In a person's codespace a key's id also names the session** (`r12.7@<session>`), so a use ends with it. Each use asks again that it's that agent's live session, and that the key is of the codespace's person or its repository's owner (`useKeyThere`): anyone else's setup could run beside their key.
- **An agent passes a key on only below itself, and for no longer than it has it.** Taking it from one agent takes it from everyone it reached from there, unless they were given it another way.
- **A held-back Claude credential stops within 10 seconds,** because the engine keeps each answer that long (`CACHE_MS` in `secret-use.ts`). Each call is still checked against the hosts and calls that answer named. Asking on every call would read the database at every model call an agent makes.
- **Stopping an agent stops its keys, and starting it again brings them back.** Retiring it ends its uses for good. The agents below a stopped one carry on, but one whose maker's access has ended can't use a key.
- **When the person who gave a key leaves, the uses they gave go on,** for agents that answer to somebody else. Quietly breaking an agent's work is worse than a use that someone can still see and take back. The agents that the person headed in that organization are stopped, so their keys stop too.

Who may use a key is written beside the key and not in the agent's permissions, since whoever may give a key often isn't who decides what the agent may do. Each use checks both sides: that the key is still given to this agent, hasn't run out and allows the call, and that the agent isn't stopped or retired and that it and everyone above it can still reach the repository (`reach-keys-ops.ts`).

**A key that an agent saved is that agent's to give,** and only to agents below it, never to the workflows or the mirror. Once it has retired, those above it and the people who administer the repository may give it instead. An agent given a key that a person saved may pass it on below itself, unless that person said not to.

Each repository's keys have an object of their own, and so do each person's and organization's, so that a deploy doesn't wait behind pushes and reviews. Many agents using one key all ask that object (githost/githost#419).

## The Claude sign-in for Remote Control

An agent under Remote Control on githost's own machine has a real Claude sign-in there, because Remote Control doesn't go through the engine's door. It's the one its person saved as the Codespaces secret `REMOTE_CONTROL_CREDENTIALS_JSON`, and `apps/engine/src/agent-login.ts` says how it's handed over.

- **It's lent to one machine at a time, by a lease.** Claude Code replaces the sign-in as it renews it, and the one before stops working. Two machines renewing the same one would sign each other out.
- **What the machine renews is kept for the next one,** and only when it's for the same Claude account. The file is on a machine where the agent runs commands, so what comes back from it isn't taken at its word: the engine asks Claude whose it is, and keeps the account's id in the sealed box, beside the sign-in. A different account's is left out, and the next machine starts from the person's own.
- **Only its person changes the account,** by saving another sign-in. A machine that's running is given the new one, and what it had is dropped.
- **A machine given a sign-in opens for the sign-in's person alone, until the machine's next start.** Anybody in the machine can read the sign-in's file. So the engine notes whose sign-in it is before handing it over (`holdsLoginOf`), by the same rule as a person's own secrets. Where somebody else has been in the machine, the engine doesn't hand the sign-in over, and the session starts in a new machine.
- **Remote Control goes off when the agent comes to answer to another person,** because an owner of the organization adopted the agent, or an agent above it. A session running under Remote Control in githost's machine is stopped then, with its work saved (`handOver`). The sign-in's lease ends as that machine is refused or lets go, and not before, since Claude Code may still be renewing it. The engine names whose sign-in is in the machine (`loginOf`), because by then the agent answers to somebody whose keys never lent one ([#847](https://githost.ai/githost/githost/issues/847)).
- **One that Claude turns away puts its agent to sleep,** for a cause of its own (`sign-in-refused`), because it's put right somewhere else than a key or a computer that's signed out. Its person is told which to save again, and where. Saving another wakes the agent in the session it had.

`tests/system/walk-login-refresh.ts` runs all of it in real containers, with made-up sign-ins.

## The mirror

githost can push a public repository on to GitHub, with a saved key given to "the mirror" (`apps/repo/src/mirror/`).

- **Naming the remote and giving the key are one act by one person.** A key goes to a host and not to one repository there, so an administrator who could change the remote could write with someone else's key.
- **It only fast-forwards,** the default branch and `v*` tags, so it can't destroy history on the other side.

## A githost token that leaks

githost looks for its own tokens in everything a write would store, whether it's a push, a merge or a commit made over the API, and in what an agent's session writes to its transcript. A token ends with its account's id, so a match says whose it is without asking anyone.

**Refusing the write and ending the token are two decisions. Keep them apart.** Refusing keeps the token out of githost, but it has already left the place it was meant to stay, so it's ended either way. The person who pushed can let the commit in, through GitHub's push protection routes, and an administrator can turn push protection off. Neither keeps the token alive.

- **What's reported is a hash and a place, never the text** (`crates/engine/src/leaked.rs`). Auth keeps tokens by the same hash, so it's enough to end one. Never print, store or return the text, in an error or anywhere else.
- **The scan reads each object's bytes as they're stored, and decodes nothing,** since every byte pushed goes through it. So a token in an archive, or in base64 or UTF-16, isn't found. Nor is one inside a file kept in Git LFS, whose bytes usually go straight to R2 and never through the scan. [The guide](../using/access.md) says both.
- **If ending it can't be queued, a push that was let through is refused after all.** Otherwise a working token would sit in a readable commit with nothing left to remember it.
- **Ending it is tried until it works,** however long that takes, since the token works meanwhile (`apps/auth/src/queue-retry.ts`, and `githost-dead` puts it back when its queue gives up). From about 20 minutes in, each failure is logged as `STUCK`, with the account and the hash.
- **A write that holds more than `MAX_LEAKS` is refused whatever was allowed,** because a token that isn't named can't be ended.
- **In a transcript, every token is written over before it's stored** (`apps/auth/src/transcript/transcript-leaks.ts`). The agent's own, and those of the people it answers to, go on working, since whoever reads the transcript already answers for the agent. Anyone else's is ended, and its holder is told. A line cut across two appends, as only one over 4 MiB is, is stored as spaces, so no part of a token ever is; one split there isn't found, and so isn't ended.
- **A leak follows further than a revoke does** (`apps/auth/src/lineage`). A revoke ends what a token made directly. Someone holding a full-access token can also open a browser, link an account of their own and sign in with it, so nothing they make next names the token. Each Account keeps the whole line each thing came from, browsers included, written when the thing is made, and a leak ends everything with the leaked id in its line. A person who retires an old token hasn't been robbed, so a revoke leaves what they made since in their own browsers.
- **Linked accounts are asked about at sign-in, not swept.** They're in D1, where nothing can be ended in the same transaction as the token. One with a leak in its line is refused while its person has a way in that isn't in question; otherwise it works, because locking a person out of their own account is the worse mistake. They unlink it or keep it, and keeping is written to the security log as an unlink and a link.

Test a change with a live token: it should work before the write, and answer 401 after.

## Another service's key that leaks

A push that holds another service's key is refused the same way, under the same bypass, and a transcript that prints one stores it starred out. githost can't end those, so it says where whoever holds the key can.

- **The formats are one list,** `crates/engine/outside-tokens.json`, read by the engine's scan of a push (`outside.rs`) and lib's of a transcript (`outside-tokens.ts`).
- **A wrong match refuses somebody's honest push,** so a format is listed only if it can hardly be anything else: a fixed start and an exact shape, with the service's own checksum where there is one, and otherwise enough different characters that a placeholder isn't taken for a key. A format that only looks random isn't listed. Neither is one that's meant to be public, such as a Google browser key. One shape is loose on purpose: a Claude login's refresh token (`sk-ant-ort01-`), whose length isn't published, matches at any of 40 to 200 characters, since an exact guess that was wrong would miss it without a word.
- **One already in that file where the push began isn't new,** so a made-up key in a test is allowed once and doesn't refuse every later edit beside it. The same key put in another file is new there.
- **So is a write made over the API** (`apps/repo/src/repo/leaked.ts`): a commit made from files (the contents API, `commit_files`, the web editor, the wiki, an applied suggestion), a file uploaded from a page, and an object made over the git database API, which the engine looks through as it does a push. A merge isn't looked through for one: the files it brings together were stored already. Its refusal names a placeholder for each key, at the same unblock page as a push's, and once the writer takes it, the same request goes in. It doesn't ask whether the file had the key already: the bypass covers a fixture's.
- **An import isn't refused for one.** Its history was published somewhere else already, and refusing it protects nothing.
- **What's kept is a hash, a type and a place,** and only for a refusal's bypass. A key that was let through is recorded nowhere but in the audit log's entry for the bypass, which doesn't name it.
- **Never write a whole made-up key in this repository.** Put it together as the test runs, or GitHub's push protection refuses the mirror.

## The instance's own keys

githost's Workers trust one another through signed statements, and a few keys seal what's stored. `config/keys.ts` makes them and `config/resources.ts` says which Worker holds which.

- **A secret lives only in the Worker whose own code reads it.**
- **Where one Worker signs and another checks, the key is a pair.** A key both held would let either make what the other trusts.
- **One key, one purpose,** and every statement names its purpose, so one kind can't pass for another and each key can be replaced alone.
- **Every key is a ring.** The first entry signs, every entry verifies, and what's signed names its key. So replacing one is add, switch, drop.
- **Tokens and sessions are stored as hashes,** so a copy of storage holds nothing that signs in.

## The record of who did it

**Every change to a secret, a saved key or who gets one is in the owner's audit log,** written in the change's own transaction. Database triggers write the entries, so a new route can't forget one, and a change made with nobody named as its author fails. An entry has the secret's name and its version, never its value, sealed or not. So whoever names a secret after something private puts that in the log. A saved key's entry has the key's id alone (`r12.3`), and the copy sent to the owner's log carries the key's name beside it (`key`), so the log still names a key that's gone.

- **A repository's log entries go to its owner's log,** and a transfer's go to both owners'. A repository's Codespaces secrets are deleted when it moves to a new owner, since they were chosen by people who no longer run it.
- **What stood before recording began has an entry by nobody,** `already-there`.

## Before you change it

- **Try real programs, and make the answers long enough to be compressed.** A short test answer was sent plain, passed, and proved nothing. An answer made inside the same Worker never meets the runtime's decompression either.
- **Measure rows after months of use.** A key used hourly for 90 days once wrote 52 rows for each repeat use, which an empty test database doesn't show.
- **Don't index a column that changes on every use.** SQLite rewrites the index entry each time, which doubles what a use writes.
