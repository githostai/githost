---
title: Deployments
description: "Deployments of a commit to an environment, their statuses, and environments, in GitHub's v3 shapes."
order: 24
---

# Deployments

GitHub's Deployments API at `/api/v3`, with GitHub's paths, fields, errors and paging
([conventions](index.md#conventions)): a **deployment** is a request to deploy one commit to an
**environment**, and its **statuses** say how that went. Anyone who deploys from a repository can
record it here, a person, an agent or a workflow, and `gh api` and GitHub's clients read it back.
People see it on the repository's **Deployments** page
([Deployments](../using/repositories.md#deployments)), and a workflow can
[report its own](../using/ci.md#report-a-deployment).

Reading needs read access (a token's `deployments: read`; anyone, for a public repository).
Creating a deployment or a status needs write access (`deployments: write`). Making, changing
or deleting an environment needs an administrator (`administration: write`), as on GitHub.
A workflow's `GITHUB_TOKEN` gets `deployments` from its `permissions:`.

## Deployments

- `GET /api/v3/repos/{owner}/{repo}/deployments?sha=&ref=&task=&environment=` → newest first, a bare
  array, paged with `per_page` (at most 100) and `Link: rel="next"`. `environment` matches without case.
- `POST …/deployments` `{ref, task?, required_contexts?, payload?, environment?, description?,
  transient_environment?, production_environment?}` → 201 with the deployment, `Location`.
  - `ref` is a branch, a tag (by name or full ref name) or a commit's 40-character id;
    the deployment's `sha` is the commit it names. 422 `No ref found for: …` otherwise.
  - `environment` is `production` when absent, and the environment is made if it's new.
    `production_environment` is true for `production` unless you say otherwise.
  - `required_contexts`: absent, every commit status and check run at the commit (the newest per
    context) must pass; a list, those contexts must (one that nothing reported is pending); `[]`
    checks none. A context that isn't passing is GitHub's 409 `Conflict: Commit status checks failed for …`.
  - `payload` is an object or a string, kept and returned as sent (at most 64 KB as JSON).
- `GET …/deployments/{deployment_id}` → the deployment, or 404.
- `DELETE …/deployments/{deployment_id}` → 204. As on GitHub, an active deployment (its newest status
  `success`) can only be deleted when it's the only deployment in its environment: make it
  inactive first (a status of `inactive`), or deploy something newer. 422 otherwise.

A deployment's fields are GitHub's: `url, id, node_id, sha, ref, task, payload, original_environment,
environment, description, creator, created_at, updated_at, statuses_url, repository_url,
transient_environment, production_environment, performed_via_github_app` (always null).

## Deployment statuses

- `GET …/deployments/{deployment_id}/statuses` → newest first, paged as above.
- `POST …/deployments/{deployment_id}/statuses` `{state, target_url?, log_url?, description?, environment?,
  environment_url?, auto_inactive?}` → 201 with the status.
  - `state` is one of `error, failure, inactive, in_progress, queued, pending, success`.
  - `log_url` sets `target_url` too, as GitHub's does. Each address must be `http:` or `https:` (422
    otherwise). `description` is at most 140 characters.
  - `environment` moves the deployment to that environment (its `original_environment` stays);
    absent, the previous status's environment, or the deployment's.
  - `auto_inactive` (default true): a `success` adds an `inactive` status to each earlier
    non-transient deployment in the same environment whose state is `success`. GitHub's docs
    leave production deployments out, but GitHub marks them inactive too, and so does githost.
  - A deployment has at most 1,000 statuses (422 past that).
- `GET …/deployments/{deployment_id}/statuses/{status_id}` → the status, or 404.

A status's fields are GitHub's: `url, id, node_id, state, creator, description, environment,
target_url, created_at, updated_at, deployment_url, repository_url, environment_url, log_url,
performed_via_github_app`.

## Environments

- `GET …/environments` → `{total_count, environments}`, by name, paged with `page` and `per_page`.
- `GET …/environments/{environment_name}` → the environment, or 404. A name with a slash is
  one segment, `%2F` encoded, as on GitHub. Names compare without case.
- `PUT …/environments/{environment_name}` `{wait_timer?, prevent_self_review?, reviewers?,
  deployment_branch_policy?}` → 200 with the environment, made or updated. An administrator's.
  - **The body is all of its rules, as on GitHub:** one it leaves out is taken off.
  - `wait_timer` is in minutes, up to 43200.
  - `reviewers` is up to six of `{"type": "User" or "Team", "id"}`. An agent is a `User` by its account's id. 422 for
    an account with no role here.
  - `deployment_branch_policy` is null for any ref, or `{"protected_branches", "custom_branch_policies"}` with
    exactly one true. With `protected_branches` and no protected branch, nothing deploys. GitHub lets everything.
- `DELETE …/environments/{environment_name}` → 204. Its rules, secrets and variables go, and jobs waiting there
  fail. Its deployments stay; a new deployment to it makes it again, with none of them.
- `GET …/environments/{environment_name}/deployment-branch-policies` → `{total_count, branch_policies}`, each
  `{id, node_id, name, type}`. `POST` `{name, type?}` adds one (`type` is `branch`, or `tag`); 409 for one that's
  there. `GET`, `PUT` `{name}` and `DELETE` `…/{branch_policy_id}` work on one.
- `…/environments/{environment_name}/secrets` takes what [`…/actions/secrets`](ci.md) does, as
  `gh secret set --env` calls it. A value is sealed to the repository's key, which `…/secrets/public-key` answers.
- `…/environments/{environment_name}/variables` takes what [`…/actions/variables`](ci.md#variables) does, as
  `gh variable set --env` calls it: at most 100, and 256 KiB in all. 404 for an environment that isn't there.
- Changing either takes write access, and an administrator's once the environment has reviewers, a wait or a
  `deployment_branch_policy`: 403 for anyone else. A fine-grained token needs `secrets: write` or `variables: write`, and no more.

An environment's fields are GitHub's: `id, node_id, name, url, html_url, created_at, updated_at,
protection_rules` and `deployment_branch_policy`. A team you can't see is a reviewer with only its `id`.

## Approvals

What an environment's rules ask of a workflow job is in
[Approve what's deployed](../using/ci.md#approve-whats-deployed). A run whose jobs wait there is `waiting`, and so
are they.

- `GET …/actions/runs/{run_id}/pending_deployments` → what waits, one for each environment: GitHub's `environment,
  wait_timer, wait_timer_started_at, current_user_can_approve, reviewers`, plus ours: `why_not` (why you can't
  approve it, or null), `job_ids`, and `last_deployment` `{sha, created_at, environment_url}`, what's there now.
- `POST …/actions/runs/{run_id}/pending_deployments` `{environment_ids, state, comment}` with `state` `approved` or
  `rejected` → 200. Ours: `job_ids` settles only those jobs. All of it happens or none: 403 says why you can't, 422
  when nothing waits there. The answer is always `[]`, since each deployment is made as its job goes. It takes
  `deployments: write`, and a workflow's own token never can.
- `GET …/actions/runs/{run_id}/approvals` → each approval and rejection: GitHub's `environments, state, user,
  comment`, plus ours: `created_at` and `job_ids`.
