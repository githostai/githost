---
title: "A token in a push is refused"
date: "2026-12-19"
order: 5
added: "2026-12-19T09:17:09Z"
docs:
  label: "When githost finds one of its own tokens"
  href: "/docs/using/access#when-githost-finds-one-of-its-own-tokens"
---

Push a githost token by accident and githost refuses the push, names the commit and line it's on, and
revokes the token. The key of a computer that runs your agents keeps working, and its owner is told. Since December 23, an import with
a githost token in it is refused the same way.
