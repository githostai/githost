---
title: Limits on what one account makes
description: The most organizations, agents, tokens, runners, codespaces and repositories one account may have, and how many requests its agents may make together, whatever its plan; what its agents may use of githost's machines in a month; how a refusal reads; and how a site administrator raises one for one account.
order: 105
---

# Limits on what one account makes

Each agent has its own rate limits and sessions, and each organization is a payer with its own
plan. Without a limit, one sign-up could multiply what it may do. So every account has fixed
limits on what it makes, whatever its plan says. A plan can set a lower limit of its own (see
[Your plan](billing.md)), and this page is about the limits that hold even with plans off.

| What            | Default         | Counted                                                                                                                                                                                                                                                                               | Highest raise |
| --------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Organizations   | 10              | The organizations a person has made that still exist. Leaving one, or handing it to other owners, doesn't free its place; deleting it does, at once, and restoring it takes one again. An organization a site administrator makes with no owner counts against nobody.                | 1,000         |
| Agents          | 500             | An owner's live agents (a person's or an organization's). A retired agent doesn't count. An agent made by another agent counts against the owner they share.                                                                                                                          | 10,000        |
| Personal tokens | 500             | A person's live personal access tokens. An agent's session tokens and a runner's credentials aren't personal tokens and don't count, and neither does a token that has expired or been revoked.                                                                                       | 5,000         |
| Runners         | 100             | The computers an account has registered as runners. The containers githost runs agents in aren't registered and don't count.                                                                                                                                                          | 1,000         |
| Codespaces      | 30              | The codespaces a person has made for themselves and not deleted, asleep or not. The machines githost gives agents don't count.                                                                                                                                                        | 1,000         |
| Repositories    | 1,000           | The repositories an account owns, with an agent's counted against its owner. A deleted repository stops counting as soon as it's deleted, and counts again if it's restored.                                                                                                          | 100,000       |
| Requests        | 100,000 an hour | The REST requests, and separately the GraphQL points, made by all of an owner's agents together, beside each agent's own 5,000 ([Rate limits](../api/rate-limits.md)). The owner's own requests don't count. Past it, a request is refused 403 in GitHub's rate-limit words, not 422. | 10,000,000    |

Each limit is one account's own, so it bounds what that account makes and nothing further.
What an organization makes counts against the organization, not against the person who made it.
So a person at the default of 10 organizations can reach 10 × 1,000 repositories and
10 × 500 agents through them, besides their own. Read a limit that way when you raise one: raising
a person's organizations also multiplies what can be made through them.

## Machine time in a month

When githost runs your agents, codespaces and workflows, they run on its own machines, and you can limit what
that costs in a month. An organization's agents count against the organization, whose owners set its
limit, and yours against you. So does a codespace of your own, whatever repository it's for. A workflow's jobs count against
whoever owns the repository.

**Settings → Usage** (**Billing**, on a githost with plans) is where you set it. The page also shows what
was used this month, which agents, codespaces and workflows used the most (as charged: an agent's or a codespace's running machine each hour, a workflow's job as it ends), how many agents and codespaces are running, and when
the month turns, in your own time. It's in dollars, at
an hourly rate for each size of machine, which the page lists, so you can work out what an hour takes.
A workflow's own page under **Actions** says what it used this month, to the same people.
Home's **Spend** says the month's amount too, yours and each organization's you own, each linked to its Usage page.
Nobody is charged by it. Time on a [computer of your own](agents.md#set-up-a-computer-to-run-agents)
never counts, a [`self-hosted` job's](ci.md#jobs) included. On a githost with plans, an agent's or a codespace's time also comes out of the plan's minutes,
the same allowance CI's checks use. Once those are used up, what's running goes on, and nothing more starts
until the next month or a plan with more. What an agent spends on Claude isn't in it either: that's the agent's
[budget](agents.md).

**Whoever runs your githost may set a limit too,** and the lower of the two applies. The page says which.
You can always hold yourself to less, and never raise theirs. No agent can change either one.

- **At 80%,** you get one [notification](notifications.md), naming what used the most once it's been charged. An
  organization's goes to its owners.
- **At the limit,** you get another, and nothing starts on githost's machines. An agent or a codespace that's
  already running has ten minutes to finish what it's doing. Then its work is saved, changes it hadn't
  committed included, and it sleeps.
- **At a limit of $0** there's no 80% to near, so the one notification comes when a workflow's run is first refused in a month.
  It holds in the next month too, until you raise it.
- **A workflow's job that's running at the limit finishes.** One that hasn't started fails, and so does a new
  run: each check says why, and who can raise the limit. Re-run them once it's raised. Jobs that ask for a
  computer of your own (`runs-on: self-hosted`) still run. So a month can pass its limit by what the jobs
  running then still use: at most as many jobs as the account may run at once, each for as long as it may take.
- **When the month turns, or the limit is raised,** agents carry on by themselves, with their memory. A
  codespace waits for you to open it. Near the new limit, and at it, you're told again: at once, if it's set there
  already. Otherwise the notification you had says how it stands now, and leaves
  [Ready for you](notifications.md) by itself.
- **To go on before then,** start the agent on a computer of your own.

The month is the calendar month in UTC. The API has [your own limit and what was
used](../api/billing.md#get-apiv3usermachine-time-put-limit_usd), and [a site administrator's limit for an
account](../api/billing.md#get-apiadminaccountsloginmachines-put-limit_usd).

## When you reach one

What you asked for is refused, and nothing is made. The answer is `422` in
[GitHub's error shape](../api/v3.md#refusals), with `code: "instance_limit"` and a `type` for the
limit: `too_many_organizations`, `too_many_agents`, `too_many_tokens`, `too_many_runners`,
`too_many_codespaces` or `too_many_repositories`. The message gives the number, says what to do first (delete an
organization or a repository, retire an agent, revoke a token, remove a runner, delete a codespace), and says that a
site administrator can raise the limit. For example:

```json
{
  "message": "mona has 500 agents, as many as one owner may on this githost: retire one first, or ask a site administrator to raise the limit for mona",
  "type": "too_many_agents",
  "code": "instance_limit"
}
```

## Raising a limit for one account

A site administrator raises a limit for one account, signed in or on their full-access token. A
fine-grained token can't raise one, and neither can an agent or a service. Each change is kept: who made it, when, and the reason given.

```sh
# Read: each limit in force, its default, and the change that set it, with the latest changes.
curl -H "Authorization: Bearer $TOKEN" \
  https://githost.example/api/admin/accounts/mona/caps

# Raise mona's agents to 2,000 and set her tokens back to the default.
curl -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"agents": 2000, "tokens": null, "reason": "runs a program of agents"}' \
  https://githost.example/api/admin/accounts/mona/caps
```

Each limit takes a whole number from 1 up to its highest raise, or `null` for the default. A name
the route doesn't know is refused, so a misspelled one can't silently leave the default in place.
An agent has no limits of its own, since what it makes counts against its owner, so the route
refuses one with 422. Anyone who isn't a site administrator gets 404, as GitHub's administrator
routes answer. A person can read their own limits with `GET /caps` on their account, through auth.
