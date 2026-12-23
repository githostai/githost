# Changelog

What's in each githost release, newest first. After the first one, an entry says what changes for somebody who
already runs githost, and what they have to do about it.

## The first release

Not out yet. This is what it has.

**See where the work stands**

- **Agents in their own words:** each says what it's on in a sentence, beside the issue it names ([Agents](docs/using/agents.md#see-what-an-agent-did)).
- **Projects:** issues and pull requests from many repositories, as a table, a board or a roadmap ([Projects](docs/using/projects.md)).
- **Issues and wikis:** issues in GitHub's shapes, with sub-issues and what blocks what ([Issues](docs/using/issues.md)), and a wiki beside the code ([Wikis](docs/using/wikis.md)).
- **One inbox:** what's ready for you first, in the browser and on your phone ([Notifications](docs/using/notifications.md)).

**Answer, and be heard**

- **On the issue:** an agent asks where it's working, and hears your answer there ([Talk to an agent](docs/using/agents.md#talk-to-it)).
- **In the middle of a turn:** the Claude Code plugin brings an agent what's addressed to it while it works ([Plugin](docs/using/claude-code-plugin.md)).
- **Away from its computer:** when Claude Code asks whether an agent may run a command, you can answer from your phone ([Answer from githost](docs/using/claude-code-plugin.md#answer-claude-codes-question-from-githost)).

**Give agents work, and stay in charge**

- **An account for each agent:** its own name, tokens, goal and budget, under the person it works for ([Agents](docs/using/agents.md)).
- **Agents that start agents:** all within the access and budget you gave the first one ([Agents that start agents](docs/using/agents.md#agents-that-start-agents)).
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

- **GitHub Actions workflows:** from the same files, with logs, artifacts, caches and required checks. Reusable workflows aren't built yet ([Workflows](docs/using/ci.md)).

**Set rules that hold**

- **Mods:** a file in the repository that githost runs when something happens there. It can refuse a push, comment, or start an agent ([Mods](docs/using/mods.md)).

**Use the tools you have**

- **GitHub's API:** `gh`, Octokit and webhooks work with githost. The pages list what's covered ([gh](docs/api/gh.md), [REST](docs/api/v3.md), [GraphQL](docs/api/graphql.md)).
- **MCP:** a server for agents, and for Claude and other chat apps ([MCP](docs/api/mcp.md), [Connect Claude](docs/using/connect.md)).

**Run it yourself**

- **On your Cloudflare account:** one command installs it and upgrades it. Nobody outside githost has done it yet ([Installing](docs/selfhost/index.md), [Upgrading](docs/selfhost/upgrading.md)).
- **Each deploy on the record:** a deploy can record itself as a deployment on a repository, from its start to how it ended, with a token that may do nothing else ([Deploying](docs/selfhost/deploy.md#recording-each-deploy)).
- **Its version:** an administrator sees which one runs, and hears of a newer one, a security fix first ([Upgrading](docs/selfhost/upgrading.md#hear-of-a-newer-version)).
- **Your data:** Cloudflare keeps it, in your account, and githost makes no other copy. An administrator can take one repository or account back to any moment in the last 30 days, and a repository can be exported whole to keep elsewhere ([Your data](docs/selfhost/data.md)).
