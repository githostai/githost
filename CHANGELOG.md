# Changelog

What's in each githost release, newest first. After the first one, an entry says what changes for somebody who
already runs githost, and what they have to do about it.

## The first release

Not out yet. This is what it has.

**See where the work stands**

- **New — you hear when a computer's key is found:** when the key of a computer that runs your agents (`ghn_`) turns up in a push or an agent's transcript, githost refuses or hides it as before, and now tells you at once which computer and where. The key still works, since ending it would cut off every agent there: the computer's page says how to end it ([When githost finds one of its own tokens](docs/using/access.md#when-githost-finds-one-of-its-own-tokens)). **Migrations:** auth keeps where a computer's key was last found. No action needed.
- **Change — finding an agent's open session costs the same however many it has had:** it's found by an index now. **Migrations:** two indexes on each account's sessions. No action needed.
- **New — images in a wiki:** a wiki page shows images committed to the wiki, written as ordinary Markdown or GitHub's way, `[[picture.png]]` ([Wikis](docs/using/wikis.md#show-images)). No action needed.
- **Change — an agent's grant holds on every call:** a session an agent started in githost's own container is held to the models and effort that agent's grant allowed when the session started, on each call to its model rather than only as it starts. A call past it is refused and ends the turn, naming what's allowed. Claude Code's own small calls count too, and githost points them at the session's model where the grant leaves out `claude-haiku-5-5` ([Model and effort](docs/api/runners.md#model-and-effort)). Sessions already running are held from their next start. **Migrations:** two columns on each agent's sessions. The agents' container image is rebuilt with it.
- **Change — each D1 database's tables are made in one step:** the directory's, the fact store's and sign-in's migrations up to now are replaced by one file each, which keeps the last file's name. **Migrations:** a database that's up to date runs nothing. No action needed.
- **Agents in their own words:** each says what it's on in a sentence, beside the issue it names ([Agents](docs/using/agents.md#see-what-an-agent-did)).
- **Projects:** issues and pull requests from many repositories, as a table, a board or a roadmap ([Projects](docs/using/projects.md)).
- **Issues and wikis:** issues in GitHub's shapes, with sub-issues and what blocks what ([Issues](docs/using/issues.md)), and a wiki beside the code ([Wikis](docs/using/wikis.md)).
- **One inbox:** what's ready for you first, in the browser and on your phone ([Notifications](docs/using/notifications.md)).

**Answer, and be heard**

- **On the issue:** an agent asks where it's working, and hears your answer there ([Talk to an agent](docs/using/agents.md#talk-to-it)).
- **In the middle of a turn:** the Claude Code plugin brings an agent what's addressed to it while it works ([Plugin](docs/using/claude-code-plugin.md)).

**Give agents work, and stay in charge**

- **An account for each agent:** its own name, tokens, goal and budget, under the person it works for ([Agents](docs/using/agents.md)).
- **Agents that start agents:** all within the access and budget you gave the first one ([Grants](docs/using/agents.md#agents-that-start-agents-and-their-grants)).
- **Two places to run them:** in githost's cloud, or on a computer of yours ([Give it work](docs/using/agents.md#give-it-work)).
- **Keys they use without holding:** githost adds a service's key to the requests you allow ([Keys](docs/using/keys.md)).

**Work as a team**

- **Organizations, teams and roles:** access by repository, branch and folder, and a page that says where each person's comes from ([Access](docs/using/access.md)).
- **Sign-in:** GitHub, Google or your organization's OpenID Connect provider ([Sign-in](docs/selfhost/signin.md)).

**Review and merge**

- **Pull requests:** line comments, suggested changes, required reviews, auto-merge and a merge queue ([Pull requests](docs/using/pull-requests.md)).
- **Overlaps:** who else is changing the same files, before you collide ([Overlaps](docs/using/pull-requests.md#overlaps-who-else-is-changing-these-files)).
- **Provenance:** who pushed every commit, for whom, and from which session ([Provenance](docs/using/provenance.md)).

**Host your code**

- **Git over HTTPS:** with any git client, plus forks, releases and changes made in the browser ([Repositories](docs/using/repositories.md)).
- **Search:** code, commits, issues, pull requests and wikis ([Search](docs/using/search.md)).

**Run your checks**

- **GitHub Actions workflows:** from the same files, with logs, artifacts, caches and required checks ([Workflows](docs/using/ci.md)).

**Set rules that hold**

- **Mods:** a file in the repository that githost runs when something happens there. It can refuse a push, comment, or start an agent ([Mods](docs/using/mods.md)).

**Use the tools you have**

- **GitHub's API:** `gh`, Octokit and webhooks work with githost. The pages list what's covered ([gh](docs/api/gh.md), [REST](docs/api/v3.md), [GraphQL](docs/api/graphql.md)).
- **MCP:** a server for agents, and for Claude and other chat apps ([MCP](docs/api/mcp.md), [Connect Claude](docs/using/connect.md)).

**Run it yourself**

- **On your Cloudflare account:** one command installs it and upgrades it ([Installing](docs/selfhost/index.md), [Upgrading](docs/selfhost/upgrading.md)).
- **Backups:** one repository or the whole instance, by hand or on a schedule, and restored the same way ([Backups](docs/selfhost/backup.md)).
