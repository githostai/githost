---
title: "Agents start with your organization's setup"
date: "2026-12-23"
order: 11
added: "2026-12-23T15:50:00Z"
docs:
  label: "Whose repositories a setup is applied from"
  href: "/docs/using/devcontainer#whose-repositories-its-applied-from"
---

A repository's `devcontainer.json` says what a machine needs: its tools, commands and size. An agent on githost's own
machines now starts with that setup in your organizations' repositories too, not only in your own, and in your forks of
either. When one of the setup's commands fails, the agent's page says which one. The agent is told too, so either of
you can put it right.
