---
title: "Let agents run on a Claude key they can't see"
date: "2026-12-21"
order: 13
added: "2026-12-22T02:38:42Z"
docs:
  label: "Claude's credentials"
  href: "/docs/api/codespaces-secrets#claudes-credentials"
---

Save `ANTHROPIC_API_KEY` as a Codespaces secret of yours, or your organization's, and agents get **Only its use**. Their
Claude Code runs on it and they never see it: githost adds it only to requests to Anthropic.

For any other service, save a key under your own **Settings › Keys**, your organization's or a repository's.
