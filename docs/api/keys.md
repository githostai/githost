---
title: Keys API
description: Save a key once for a person or an organization, give it to agents without their seeing it, take it back, and read who used it where.
order: 27
---

# Keys API

A key is a credential for a service outside githost, such as a Cloudflare token. An agent you give one to uses it
without seeing it: its machine has a stand-in, and githost puts the real key into each request bound for the
service's address. This page is about the keys **a person or an organization** keeps for their agents, wherever those
work. A key that belongs to one repository has [routes of its own](repositories.md#keys-apireposownerrepokeysname).

An agent has a key wherever it runs on githost, in its own container or in its person's codespace. On somebody's own
computer it has none, since nothing there stands between the agent and the network.

## An account's keys: `/api/accounts/:login/keys`

`:login` is you, or an organization you own. Every route here needs you in person, on a full credential: signed in, or
on a full token of your own. A fine-grained token, a connected app or an agent gets a 403.

| Request                                  | What it does                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------------- |
| `GET …/keys`                             | Every key, with the first agents and repositories that have it and how many there are |
| `POST …/keys`                            | Saves a key, and gives it in the same write                                           |
| `GET …/keys/:name`                       | One key, and everyone who has it                                                      |
| `PUT …/keys/:name`                       | Changes its `value`, `where` or `about`. A new host or header takes the value again   |
| `DELETE …/keys/:name`                    | Removes it, and every use of it                                                       |
| `PUT …/keys/:name/agents/:agent`         | Lets an agent use it: `{until?, mayPassOn?}`                                          |
| `DELETE …/keys/:name/agents/:agent`      | Takes it from the agent, and from those the agent passed it to                        |
| `PUT …/keys/:name/repositories/:repo`    | Gives an organization's key to a repository of its own: `{until?}`                    |
| `DELETE …/keys/:name/repositories/:repo` | Takes it from the repository                                                          |
| `GET …/keys/:name/uses?after=`           | Who used it and when, latest first, and in which repositories they were working       |

An agent's login has a slash in it, which a path takes as `%2F`: `…/agents/mona%2Fscout`. No answer has a key's value.

Save a key and give it to two agents:

```sh
curl -X POST https://githost.ai/api/accounts/mona/keys \
  -H "Authorization: Bearer $GITHOST_TOKEN" \
  -d '{
    "name": "CLOUDFLARE_API_TOKEN",
    "value": "…",
    "about": "Puts the maps site live",
    "where": {
      "hosts": ["api.cloudflare.com"],
      "headers": [{"header": "authorization", "how": "bearer"}],
      "calls": [{"name": "deploy", "method": "PUT", "path": "/client/v4/accounts/*/workers/**"}]
    },
    "agents": ["mona/scout", "mona/deployer"]
  }'
```

- **It's all or nothing.** If one of the agents can't use the key, nothing is saved, and the 422's `errors` name each one
  and why.
- **`calls` is required.** `null` allows any request to those hosts, which is everything the service lets the key do.
- **A person's key is for agents that answer to them,** and an organization's for its own agents, by name. An
  organization's key can also go to a repository: any agent that may write there has it, only while it works there.
- **`until`** is a time in ms, when the use ends by itself. Sent as a key is saved, it's for every agent and repository
  the key is given to in that write.
- **`mayPassOn: false`** keeps an agent from passing the key on to the agents below it. Left out, it may. Sent as a key
  is saved, it's for every agent named.
- **A key given to an agent by name is set while it works,** in githost's container or a codespace, usually within
  seconds: the commands it runs from then on have it. If its machine isn't running, or has another key of that name,
  it has it from its next start, as every agent has a key given to its repository. Taking it back works at once: the next request is refused, unless the key is also given to the repository it works in.

## Asking for one: `/api/keys/asks`

An agent on its own token can ask the person or organization it belongs to for a key it lacks, to have wherever it
works. For a key that belongs to one repository it [asks there](repositories.md#keys-apireposownerrepokeysname). Over MCP, both are
[`ask_for_key`](mcp.md).

- `POST /api/keys/asks`, `{name, where, why, repository?}`: `repository` (`owner/name`) is where it's working, for the
  person who decides. The answer is the ask, with `reached`, the logins of those told, and its `page`. An agent has one
  open ask per name and at most 3 in all, and an account at most 20.

It's told to the 2 nearest people the agent answers to who may give the key, and to whoever saved one of that name. If
nobody it answers to owns the organization, 2 of its owners are told. `reached` leaves out a saver the agent doesn't
answer to, so an agent can't learn who saved a key. They answer in Notifications, under
Settings › Keys, or here:

- `GET /api/accounts/:login/keys/asks`: the asks waiting.
- `GET …/keys/asks/:id`: one, waiting or over, as [a repository's](repositories.md#keys-apireposownerrepokeysname) is.
- `PUT …/keys/asks/:id`, `{value?, where?, until?, mayPassOn?, sure?}`: gives the agent the key, saving it first when there's none
  of that name.
- `DELETE …/keys/asks/:id`, `{because?}`: says no. The agent hears who did, and why.

An ask ends by itself when the agent that asked is retired or deleted.

## Which key an agent gets

An agent may have been given several keys of one name. It gets the nearest, chosen as it starts: the repository's it
works in, then another repository's, then that repository's organization's, then its own organization's, then its
person's. A saved key also comes before a Codespaces secret of the same name.

It works in its goal's repository, where it may write there, or else in the only repository it may write in. With
several and no goal it gets no key that was given to a repository, and it's told each one's name and where a goal
would bring it. It's told by name of every other key it can't have, too, and why: for instance, in a codespace, a key
that belongs to neither the codespace's person nor its repository's owner.

## Passing a key on: `/api/keys/:name/agents/:agent`

An agent, on its session's token or a full-access one, may let an agent below it use a key it has:

- `PUT /api/keys/:name/agents/:agent`, `{until?, of?}`: lets it, for no longer than the agent passing it on may use it.
- `DELETE /api/keys/:name/agents/:agent?of=`: takes it back.

`of` says which key when the agent has several of that name: a 409 `several-keys` lists them, such as `r12` or `a5`. It's
a 403 where whoever gave the key said `mayPassOn: false`. Over MCP, [`start_agent`](mcp.md) takes `keys`, the names of
keys to pass to the agent it starts.

When a key is taken from an agent, it goes from every agent it was passed on to from there.
