---
title: "Know how large a repository can be before you import it"
date: "2026-12-27"
order: 13
added: "2026-12-27T14:00:00Z"
docs:
  label: "How large a repository can be"
  href: "/docs/using/repositories#how-large-a-repository-can-be"
---

githost opens repositories of up to about 15 GB of git history. An import that would go past that is now refused when you start it, with
the sizes, before anything is uploaded. A push that goes past it is still taken, and git prints a warning. Files in Git LFS don't count.

Since December 28, githost says so when a repository is too large for something, such as opening a folder, and says what still works. You can also bring an earlier
import up to date with [a bundle of only what's new](/docs/using/repositories#imports).
