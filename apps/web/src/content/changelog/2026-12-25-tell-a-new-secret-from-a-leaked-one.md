---
title: "Tell a leaked secret from its replacement"
date: "2026-12-25"
order: 2
added: "2026-12-25T21:00:00Z"
docs:
  label: "If a key or a secret leaks"
  href: "/docs/using/keys#if-a-key-or-a-secret-leaks"
---

After a leak, somebody may already have saved the new value. A list of secrets now says when each value was last saved, and to
anyone who can change the secrets, by whom. Changing which repositories or agents get a secret doesn't change that date.

Where githost doesn't know the date, the list says that the value may be older. If the secret is yours, or you own its
organization, **history** beside it opens the log for that secret alone: each new value, and each change to who gets it. A saved
key's page has the same, under **See this key's history**.
