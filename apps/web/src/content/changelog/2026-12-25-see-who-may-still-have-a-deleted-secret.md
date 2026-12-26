---
title: "See which agents may still have a secret you deleted"
date: "2026-12-25"
order: 9
added: "2026-12-25T20:00:00Z"
docs:
  label: "Secrets and forks"
  href: "/docs/using/ci#secrets-and-forks"
---

An agent that's already running keeps a secret until its machine goes off, even once you've deleted it. When you delete one
of your organization's Codespaces secrets, or one of its repositories', githost now names the agents on its own machines
that may still have it. Open each one and choose **Renew…** to let it go on with its work without the secret, or **End
session** or **Stop…** to end its work there. An organization's owners find the names on the secrets page for a day, and
on a repository's page they can end several agents' sessions at once.

If the secret leaked, end it at its service too. That stops every copy, including one that an agent saved in a file: the
file comes back each time the agent starts, until the agent deletes it.

Since December 26, an agent whose machine has gone off since you deleted the secret stays on the secrets page too, for the
same day, so you still know which ones to ask about files.
