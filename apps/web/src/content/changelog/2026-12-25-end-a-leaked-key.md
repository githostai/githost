---
title: "See who has a leaked key, and where else it is"
date: "2026-12-25"
order: 5
added: "2026-12-25T18:00:00Z"
docs:
  label: "Take a key away"
  href: "/docs/using/keys#take-it-away"
---

When a key leaks, its page now helps you end it. It names the agents at work with it right now. Before you remove it, it
lists the other places in your account that save a key or a secret under the same name, or in your organization if you're
one of its owners, and says which repositories it hasn't checked yet.

Removing a key from githost doesn't end it at its service, and the page reminds you to do that. Once it's removed, **See
who had it** opens that key's own history. When you delete a secret instead, the page leads to the agents, codespaces and
runs that may still be running with it.
