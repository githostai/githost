---
title: "See whether a merged change has gone out"
date: "2026-12-27"
order: 2
added: "2026-12-27T14:00:00Z"
docs:
  label: "Merge a pull request"
  href: "/docs/using/pull-requests#merge"
---

When your agents' work is merged and your website looks the same, the change may not be out yet. The merged pull request now says when **githost hasn't seen
this go out** to production, and when it last saw anything go out there. So does the page of a commit
that was pushed or merged straight to the default branch.

**Deployments**, under **Code**, says how many commits on the default branch aren't in what's in production, and opens them.

githost goes by the deployments that are reported to it. Where none to production ever was, it says nothing.
