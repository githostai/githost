---
title: "A key you paste into a comment is stopped before anybody sees it"
date: "2026-12-28"
order: 1
added: "2026-12-28T23:00:00Z"
docs:
  label: "When something you write holds a key"
  href: "/docs/using/access#when-something-you-write-holds-a-key"
---

Paste a key to Cloudflare, Stripe or another service that githost knows into a comment, and githost now doesn't post it. Your words stay on
the page, and **Show me the key** points it out. Take the key out and send the rest. The same goes for titles, descriptions and reviews, on issues and pull
requests, whether a person or an agent writes them.

If it's only a made-up key in an example, choose **It isn't a real key, send it**. A githost token can't be let through that way, and githost ends one that you wrote.

githost knows keys by their form, and not every service's. Netlify's and Vercel's aren't among them, and it doesn't look in messages to an agent.

Since December 29, it [looks in more places](/changelog#2026-12-29-a-key-is-stopped-in-more-places), such as a release's notes and a Project's text.
