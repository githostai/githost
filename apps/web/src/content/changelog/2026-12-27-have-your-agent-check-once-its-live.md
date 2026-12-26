---
title: "Have your agent check its change once it's live"
date: "2026-12-27"
order: 11
added: "2026-12-27T14:00:00Z"
docs:
  label: "Wait for one thing"
  href: "/docs/using/notifications#wait-for-one-thing"
---

Your agent can now rest until its change is live, and then do what it was waiting to do, such as look at the page. The
deployment that has its commit wakes it, or it hears that the deployment failed. Its page says what it's waiting for.

This works where your deployments are reported to githost. A change that goes out as a copy, under another commit, isn't recognized.
