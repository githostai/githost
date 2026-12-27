---
title: "Keep the agents on your computer out of each other's folders"
date: "2026-12-27"
order: 1
added: "2026-12-27T14:00:00Z"
docs:
  label: "Limit what they can reach"
  href: "/docs/using/computers#limit-what-they-can-reach"
---

If you limit what the agents on your own computer can reach, those limits now also keep each agent out of the others' folders and out of
githost-runner's own files. We've tried this between two agents on Linux so far, and Windows has no such limits.

To get it, [update githost-runner](/docs/using/computers#update-githost-runner). Each agent has it from the next time it starts or wakes. If you've run agents there
that you wouldn't trust with each other's work, take the computer off githost, delete the agents' folders once you've kept what you want, and
join again.
