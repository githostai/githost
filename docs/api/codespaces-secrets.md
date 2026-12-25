---
title: Codespaces secrets API
description: "The secrets an agent's machine gets, at a person, an organization or a repository, and how Claude's credentials are held back."
order: 18
---

# Codespaces secrets API

An agent's machine gets Codespaces secrets in its environment, by the same rules as a codespace on
GitHub. They're GitHub's routes and shapes, so `gh secret set --app codespaces` works unchanged. A
value comes sealed, and no route ever answers with it.

| Whose             | Routes under `/api/v3`                   | Who sets and deletes them |
| ----------------- | ---------------------------------------- | ------------------------- |
| Yours             | `/user/codespaces/secrets`               | You                       |
| An organization's | `/orgs/:org/codespaces/secrets`          | Its owners                |
| A repository's    | `/repos/:owner/:repo/codespaces/secrets` | Its administrators        |

People who can write to a repository can list its secrets: their names, dates and `held_back`. An
agent can't set or delete a secret at any level, whatever its role, since a secret reaches other
agents' machines too.

They can also list the organization's secrets that reach the repository, at
`/repos/:owner/:repo/codespaces/organization-secrets`: names and dates only, paged. This route is githost's own. It
answers in the shape of GitHub's
[`…/actions/organization-secrets`](ci.md), which GitHub has only for Actions. Where the repository has a secret of
the same name, a machine gets the repository's.

**A secret's value goes into the machine,** where an agent can read it. To let an agent use a key without seeing
it, save a [key](keys.md) and give it to the agent. Only Claude's credentials can be held back as secrets.

## Claude's credentials

A new `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` starts held back: the machine has a stand-in under its name,
and githost puts the value in as a request leaves for `api.anthropic.com`, for the calls that send messages, count
tokens and list models. Agents use it and never see it. `CLAUDE_CODE_OAUTH_TOKEN` is kept only at a person or an
organization, and only a site administrator sets it.

As you save an `ANTHROPIC_API_KEY` that may list Anthropic's models, githost asks Anthropic whether it takes the key.
If Anthropic refuses it, nothing is saved, and the answer is 422 with `"type": "key-refused"` and what
Anthropic said. If Anthropic can't be reached, the key is saved without the check.

To use one for something else, such as message batches or a gateway of your own, send `held_back` in the same PUT as
the value. `null` puts the value into machines. `ANTHROPIC_AUTH_TOKEN` takes it too, and starts in machines. An
agent on githost doesn't run on a credential whose `held_back` leaves out `POST /v1/messages` at `api.anthropic.com`,
and githost never sends that credential to Claude.

```json
{
  "encrypted_value": "…",
  "key_id": "…",
  "held_back": {
    "hosts": ["gateway.example.com"],
    "headers": [{ "header": "x-api-key", "how": "bare" }],
    "calls": [{ "name": "send messages", "method": "POST", "path": "/v1/messages" }]
  }
}
```

- `hosts`: exact public host names, at most 8. githost's own are refused with 422 and `"type": "own-address"`,
  since an agent already reaches githost as itself.
- `headers`: where in the request the value goes. `how` is `bearer`, `basic` or `bare` (the header's
  whole value). Left out, it's the header Anthropic reads it from.
- `calls`: the only requests that may carry it. In `path`, `*` is one segment, and `**` at the end is
  any number of them. Left out, any request to those hosts may.

For a secret of any other name, `held_back` is refused with 422 and `"type": "save-a-key"`.

A request to one of those hosts that `calls` doesn't allow is refused with 403, and the refusal names
the call. If a host repeats the value in its answer, githost puts asterisks in its place, but a host that sends
it back in another form can still show it to the machine. Deleting the secret, or taking it away from an agent or a
repository, stops its use within 10 seconds. One that isn't held back is gone from an agent's next session, and one at work may keep it until it ends.

Without sending the value again, you can hold back one that wasn't, or name fewer hosts, headers or calls. Anything
wider takes the value in the same request, `"held_back": null` included. Without it the answer is 422 with
`"type": "value-needed"`.

## Choose which of your agents

At your own account a secret also says which of your agents use it:

- `agents`: `all` or `selected`. A new secret is for none of your agents until you choose, except
  `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN`, which start with all of them.
- `selected_agent_ids`: the agents it's for.
- `GET` and `PUT …/:name/agents`, and `PUT` and `DELETE …/:name/agents/:agent_id`, work as GitHub's
  `/repositories` routes do. While a secret is for `all` of them, `DELETE` is 409: say which with
  `PUT …/:name/agents` first, which also makes it `selected`.
- You can also choose an agent's secrets as you make it (`secrets`, [Agents](accounts.md#agents-that-make-agents)),
  and an agent can pass on what it uses to those it makes. `DELETE …/agents/:agent_id` takes the secret from
  that agent and from every one it passed it on to, but for those you gave it to yourself. A saved list
  (`PUT …/agents`) is exact: whoever it names has the secret, and nobody else does.
