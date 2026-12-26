---
title: "Hear when your repository's mirror stops updating"
date: "2026-12-26"
order: 6
added: "2026-12-26T16:00:00Z"
docs:
  label: "Repository settings"
  href: "/docs/using/repositories#settings"
---

A repository can keep a copy of its default branch and its version tags on another host, such as GitHub, under
**Settings › Mirror**. If the copy stops updating, whoever set it up now gets a notification that says why. It comes at once when only a
person can mend it, and otherwise after an hour of trying again.

A private repository can be mirrored now too, and only to a place that strangers can't read. githost checks that before each
push. If it finds that anybody can read the copy, or can't tell, it sends nothing.

Since December 26, you set a mirror up on one page: say where it pushes, paste a key that may push there, and press **Mirror
it**. For GitHub, the page links to where you make that key.
