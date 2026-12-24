---
title: Codespaces
description: "Your own codespaces and your agents' machines as GitHub's codespaces: make, list, read, start, stop and delete them over GitHub's Codespaces REST API, and with gh codespace."
order: 23
---

# Codespaces

Every agent that githost runs in its own container has a **machine**. That's the container, with the agent's
folder, its shell and its files. githost answers GitHub's
[Codespaces REST API](https://docs.github.com/en/rest/codespaces) over these machines, and over the
codespaces a person makes for themselves on a repository, where they and their agents work. Tools built for
GitHub read both as they read GitHub's. An agent's machine is named `<owner>-<agent>-<id>`, and a codespace of
your own is named for its display name and 16 letters and digits, such as `harbor-k3x9q2m7v8w4p1zt`.

```sh
export GITHUB_API_URL=https://githost.ai/api/v3 GITHUB_SERVER_URL=https://githost.ai
export GH_HOST=githost.ai GH_ENTERPRISE_TOKEN=<your githost token>
gh codespace create -R mona/kiosk -b main
gh codespace list
gh codespace view -c mona-helper-9ix
gh codespace stop -c mona-helper-9ix
gh api -X POST user/codespaces/mona-helper-9ix/start
```

gh's codespace commands read `GITHUB_API_URL` and `GITHUB_SERVER_URL`, not the host you signed in to, and
`gh api` reads `GH_HOST`. To gh, any host but github.com is an enterprise host, and it sends that host
`GH_ENTERPRISE_TOKEN`. `GH_TOKEN` is only for github.com, so with `GH_TOKEN` alone gh asks without a token and
githost answers 401.

## Who sees a codespace

A codespace of your own is yours alone. Only you see it, open it, start, stop or delete it, by any path. An
organization's owner, a site administrator and an agent get 404 for it, as anyone else does. Making one takes
you signed in or on a full-access token: a fine-grained token gets 403, and an agent can't make one. A
fine-grained token lists and reads only those on repositories it reads, and gets 404 for the rest. A
codespace's `repository` is `null` where you no longer read it.

Seeing an agent's machine takes the same as opening its machine. That's the agent's person, or a person in its chain,
on a full-access token or signed in. Your list has your own agents' machines, and those of each organization
you belong to whose agents you started, from your own account and up to three organizations, lowest id first.
A machine comes with its agent's session: once that has ended, or the agent is revoked or retired, it's off the list and
answers 404 by name, until the agent is started again. githost still keeps the agent's files then.
Retiring the agent ends that: what it hadn't saved is then [on its page to download](../using/agents.md#what-couldnt-be-saved).
An organization past those is left out of the list, and each of its machines still opens by name. A site administrator can't see one, and neither can an agent, its own
included. A machine that runs on someone's Claude login (Remote Control) opens only for that person, so it's
left out of everyone else's list, and reading it answers 403 `machine-login-person-only`. Anyone else gets 404.

## Endpoints

| Method and path                                                           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/v3/user/codespaces`                                             | Your own codespaces, last used first, then your agents' machines, `{total_count, codespaces}`. Takes `?repository_id=` and `?per_page=` (at most 100), and pages by `Link`. `total_count` is what the page holds and one more while `Link` names a next page.                                                                                                                                                                                                                                                                                                                                    |
| `POST /api/v3/user/codespaces`                                            | Makes a codespace of your own on `repository_id`, a repository you read, with GitHub's `ref`, `machine`, `devcontainer_path`, `display_name`, `idle_timeout_minutes` and `retention_period_minutes`. Answers 201 and the codespace, `Queued` while its machine comes up.                                                                                                                                                                                                                                                                                                                         |
| `PATCH /api/v3/user/codespaces/{codespace_name}`                          | Changes a codespace of your own: `display_name`, `machine` or both, as `gh codespace edit` sends them. A new machine type takes effect the next time the codespace starts, and one that's running keeps running as it is. Answers the codespace. An agent's machine takes both from its agent: 422.                                                                                                                                                                                                                                                                                              |
| `DELETE /api/v3/user/codespaces/{codespace_name}`                         | Deletes a codespace of your own and its disk. Answers 202. An agent's machine isn't deleted this way: 422.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET /api/v3/repos/{owner}/{repo}/codespaces`                             | The same, for your own on that repository and the machines last started for it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POST /api/v3/repos/{owner}/{repo}/codespaces`                            | Makes a codespace of your own on that repository, as `POST /api/v3/user/codespaces` does.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `GET /api/v3/user/codespaces/{codespace_name}`                            | One codespace. With `?internal=true`, as gh asks before it connects, it carries `connection` (see "Connecting").                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /api/v3/user/codespaces/{codespace_name}/start`                     | One of your own starts, `Starting` until it's up; 403 once your access to its repository has ended, as it no longer opens, and 409 `locked` after you signed out everywhere or the token that made it was revoked, until you start it from its page. An agent's: wakes its machine without waking the agent. The container boots, its folder is restored and its door is served, but no Claude session starts, so nothing of the agent's budget is spent. Answers the codespace, `Starting` until the container is up. 409 `no-machine` if the agent has no live session: start the agent first. |
| `POST /api/v3/user/codespaces/{codespace_name}/stop`                      | One of your own stops, `ShuttingDown`, and its disk stays. An agent's: stops a machine that was woken for a visit while its agent sleeps. githost-runner saves the folder and exits. Answers the codespace as `ShuttingDown`. While the agent is working in it, the answer is 409 `agent-working`: a machine call never ends an agent's work, so stop the agent instead (`PUT /api/v3/users/{agent}/suspended`).                                                                                                                                                                                 |
| `GET /api/v3/user/codespaces/{codespace_name}/machines`                   | The machine types, `{total_count, machines}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GET /api/v3/repos/{owner}/{repo}/codespaces/machines`                    | The same, for a repository you read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /api/v3/repos/{owner}/{repo}/codespaces/devcontainers`               | The `devcontainer.json` files a codespace there can be set up by, on `?ref=` or the default branch, `{total_count, devcontainers}`. Each has its `path`, its `name` when the file gives one, and a `display_name`.                                                                                                                                                                                                                                                                                                                                                                               |
| `GET /api/v3/repositories/{id}/codespaces/machines` and `…/devcontainers` | The same two by the repository's id, as `gh codespace create` asks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## An organization's say

An organization's owners decide which people may have a codespace of their own on its private and internal
repositories. Anyone may have one on a public repository, and the setting isn't about agents' machines.

| `visibility`                            | Who may, of those with access to the repository                       |
| --------------------------------------- | --------------------------------------------------------------------- |
| `all_members_and_outside_collaborators` | Everyone. It's what an organization has until an owner says otherwise |
| `all_members`                           | Members                                                               |
| `selected_members`                      | The people chosen by name, at most 1,000                              |
| `disabled`                              | Nobody, its owners included                                           |

A private fork holds the code of the repository it was forked from, so that one's owners decide for the fork
too, whoever the fork belongs to. For a fork of a fork, so do the owners of the first original.

| Method and path                                              | What it does                                                                                                                                                                                                                                           |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/v3/orgs/{org}/codespaces/access`                   | githost's own, since GitHub has no route that reads it: `{visibility, total_count, selected_users, next}`, the people chosen 100 a page (`?cursor=` the last page's `next`), whether or not the setting counts them now.                               |
| `PUT /api/v3/orgs/{org}/codespaces/access`                   | `{visibility, selected_usernames}`, 204. With `selected_members`, `selected_usernames` is required and is exactly who may, at most 100 of them. With any other value it's ignored, and the people chosen stay on the list for when an owner goes back. |
| `POST /api/v3/orgs/{org}/codespaces/access/selected_users`   | `{selected_usernames}`, at most 100: chosen too, 204. 422 while the setting isn't `selected_members`.                                                                                                                                                  |
| `DELETE /api/v3/orgs/{org}/codespaces/access/selected_users` | `{selected_usernames}`, at most 100: chosen no more, 204. 422 while the setting isn't `selected_members`.                                                                                                                                              |

They're for the organization's owners. Everyone chosen has to be a member, or a collaborator on one of its
repositories (400 otherwise), and someone who leaves, or loses their last repository there, isn't chosen anymore.
Each change is in the organization's audit log, as `codespaces`.

```sh
gh api -X PUT orgs/harbor/codespaces/access -f visibility=selected_members -f 'selected_usernames[]=mara'
```

## What an organization's owners see

| Method and path                                                               | What it does                                                                                                                                                                                        |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v3/orgs/{org}/codespaces`                                           | `{total_count, codespaces}`: people's own codespaces on the organization's private and internal repositories, and any that was given one of its secrets. Last used first, by `per_page` and `Link`. |
| `GET /api/v3/orgs/{org}/members/{username}/codespaces`                        | The same, for one person, a member or not.                                                                                                                                                          |
| `POST /api/v3/orgs/{org}/members/{username}/codespaces/{codespace_name}/stop` | Stops one, by its name on this list: it saves its disk and shuts. Answers the codespace as it then is, `ShuttingDown` while it saves.                                                               |

For the organization's owners. Each is GitHub's codespace object, with whose it is, its repository, machine,
state and last use, which as on GitHub is when it was last started. `git_status` says whether there's work of that repository's that was never pushed. githost looks as a
codespace goes to sleep, so it's empty for one that's awake, and for one githost couldn't look at. githost adds `state_at`, since when it's been in its state, so when one that's asleep went to sleep;
`secrets`, the names of the organization's secrets it was given; and `access`,
whether its person may use codespaces on that repository now.

A stop is in the organization's audit log and in the person's own, as `codespace`, with who did it.

An owner can't open one. Its name here, `codespace-12`, is only for this list: what its person calls it, its
branch and its address are theirs, so those fields are null.

## Connecting: `gh codespace ssh`, `cp` and `ports`

```sh
gh codespace ssh -c mona-helper-9ix
gh codespace cp -e -c mona-helper-9ix notes.md remote:/workspaces/notes.md
gh codespace ports -c mona-helper-9ix
gh codespace ports forward 5173:5173 -c mona-helper-9ix
```

gh connects the way it does to GitHub: it reads the codespace with `?internal=true`, then asks the Dev Tunnels
service its `connection` names for the tunnel's relay, and opens an SSH session through it to the machine.
It's the same for a codespace of your own, while you may still use codespaces on its repository, and for an
agent's machine you may open. A fine-grained token gets no `connection`. A connection lasts as long as the token
`gh` used: revoke it, and what it opened closes, at once in a codespace of your own and within about a minute in
an agent's machine.

- **`connection.tunnelProperties`** names this instance as the tunnel service (`serviceUri` is its origin,
  `clusterId` its host's first label, `domain` its host) and the tunnel by the codespace's name. It carries
  two tokens, minted for you when you read it and good for 2 minutes: `connectAccessToken` opens the relay,
  and `managePortsAccessToken` the tunnel's management calls. Each works only for its own purpose, on that
  codespace, for you, and only while you may still open its machine and the token you read it with stands.
  Reading the codespace again gives fresh ones.
- **The tunnel's management calls** are at the origin's root, `Authorization: Tunnel <token>`:

  | Method and path                                                                      | What it answers                                                                            |
  | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
  | `GET /tunnels/{codespace_name}`                                                      | The tunnel: its relay endpoint (`clientRelayUri`), where gh opens its WebSocket.           |
  | `GET /tunnels/{codespace_name}/ports`                                                | `{value: [...]}`: what listens in the machine now, without githost's or Claude Code's own. |
  | `GET /tunnels/{codespace_name}/ports/{port}`                                         | That port, or 404 while nothing listens on it.                                             |
  | `PUT /tunnels/{codespace_name}/ports/{port}`, `POST /tunnels/{codespace_name}/ports` | The port as sent; 403 `port-private-only` for one that lets others in.                     |
  | `DELETE /tunnels/{codespace_name}/ports/{port}`                                      | `{}`                                                                                       |

  githost keeps no ports: a read asks the machine. gh forwards a port inside its SSH session to the machine,
  and creates one here only to make sure it's listed. They don't count against the API's rate
  limits: each makes at most two calls, and a call without a token makes none.

- **`gh codespace ports`** lists what listens in the machine at its loopback address or at every address,
  each `private`: only someone who may open the codespace can reach one. `ports visibility` takes `private`
  alone, as `runtime_constraints` says. **The address gh prints is GitHub's** (`…app.github.dev`): it's
  written into gh, whatever host it talks to, and doesn't lead here.
- **`gh codespace ports forward <port>:<local port>`** makes an app in the codespace answer at
  `http://localhost:<local port>` on your computer, live updates included, for as long as it runs. It can be
  started before the app is, and carries on while the app restarts.
- **In your browser,** where this githost has a domain for apps: an app on port 5173 of the machine
  `mona-helper-9ix` opens at `https://m9ix-5173.<apps domain>`, live updates included, and one on port 3000 of a
  codespace of your own opens at `https://<its name>-3000.<apps domain>`, as GitHub's would. The app needs no
  changes and can listen on `localhost`. githost signs you in on the way, and only someone who may open the
  machine gets there: for your own codespace, you alone, and not once your access to its repository has ended. Each port is a site of its own, apart from githost, so a page there can't act as you. It takes requests
  from its own pages only: if a front end calls an API on another port, have the front end's server pass those
  requests on (in Vite, `server.proxy`). Without a domain for apps, use `ports forward`.
  [How it works](../contributing/ports.md).
- **`gh codespace cp` needs `-e`** (or `-- -O`), because of a bug in gh itself: it runs `scp` in a mode
  the server side doesn't take ([cli/cli#12775](https://github.com/cli/cli/issues/12775)). GitHub's own
  codespaces have it too.
- **`gh codespace logs`** reads the machine's creation log over the same SSH session.

## The codespace object

GitHub's object, with these values:

- **`name`** is `<owner>-<agent name>-<agent id in base36>`, lowercased, for example `mona-helper-9ix`. It's
  unique and never changes, because an agent's id never does. A name whose words don't match the agent its id
  names is 404.
- **`owner`** is the agent, a `Bot` with `agent_owner`, because the machine is the agent's.
  **`billable_owner`** is the agent's owner, who pays for it.
- **`display_name`** is the agent's display name.
- **`machine`** is the agent's size, as GitHub's machine object: `standard-1` to `standard-4`. GitHub counts
  `cpus` in whole cores, so `standard-1`'s half a vCPU shows as `cpus: 1`, and its `display_name` says
  "½-core".
- **`state`** is one of GitHub's values, as the machine last said it. A list and one codespace's read say
  the same, and each start, and each change githost-runner reports, reaches them within moments:

  | `state`        | The machine                                                                                           |
  | -------------- | ----------------------------------------------------------------------------------------------------- |
  | `Queued`       | asked up, and waiting for another of its owner's agents to finish: as many are running as may at once |
  | `Starting`     | asked up, its container not answering yet                                                             |
  | `Available`    | up, whether its agent is working or asleep                                                            |
  | `ShuttingDown` | saving its folder and going down                                                                      |
  | `Shutdown`     | down: the next start, or anything that wakes its agent, brings it back                                |
  | `Failed`       | its container couldn't start, or ended without being asked to                                         |

- **`owner`** is the agent, whose machine it is, and **`billable_owner`** is the person who owns the agent
  and pays for it. GitHub's `owner` is the person who made the codespace; here the agent is the one that
  lives in it, and a codespace is listed by the person who may open it.
- **`repository`** is the repository the machine's last start was for, as a GitHub codespace is of one
  repository. It's `null` for a start whose goal was in words, and when you can't read the repository.
- **`runtime_constraints.allowed_port_privacy_settings`** is `["private"]`: a forwarded port reaches only
  someone who may open the machine.
- **`web_url`** is the machine's page, `/agents/<owner>/<name>/machine`.
- **`url`**, **`start_url`**, **`stop_url`** and **`machines_url`** are this API's.
- **`idle_timeout_minutes`** is how long the machine stays up with nothing happening in it. githost sets it.
  It's `null` for one that idleness never shuts down, and until the machine has said.
- **`created_at`** is when the agent was made. **`updated_at`** is its session's or machine's latest change,
  and **`last_used_at`** the same or later.
