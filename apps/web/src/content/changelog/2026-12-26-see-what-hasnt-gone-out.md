---
title: "See whether a merged change has gone out"
date: "2026-12-26"
order: 10
added: "2026-12-26T20:40:00Z"
docs:
  label: "Merge a pull request"
  href: "/docs/using/pull-requests"
---

Your agents' work is merged, and your website looks the same. The merged pull request now says so when **githost hasn't seen
this go out** to production yet, and when it last saw anything go out there. A commit on the default branch says it too.

**Deployments**, under **Code**, says how many commits on the default branch aren't in what's in production, and opens them.

githost goes by the deployments that are reported to it. Where none to production ever was, it says nothing.
