---
title: "Required checks hold for files saved on the page"
date: "2026-12-24"
order: 10
added: "2026-12-24T20:00:00Z"
docs:
  label: "Require a check"
  href: "/docs/using/ci#require-a-check"
---

Where a branch requires a check, githost already refused a push whose commit hadn't passed it. The same now goes for a file
you save on githost or through the API, and for updating a branch from its base. Bring those changes in with a pull
request instead. Whoever the branch's rule lets past still gets through, and the audit log says so.
