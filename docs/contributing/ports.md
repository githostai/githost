---
title: Apps in an agent's machine
description: How an app on a port opens in the browser of somebody who may open that machine, and why it's built this way.
---

# Apps in an agent's machine

An app that listens on a port in an agent's machine opens in a browser at an address of its own, for a person who
may open that machine. This page is how that works and why it's built this way. What people do with it is in
[Codespaces](../api/codespaces.md).

## The address

`https://m<agent id, base 36>-<port>.<apps domain>`, such as `https://m9ix-5173.apps.example`. It's built and read by
one module, `packages/lib/src/app-address.ts`.

- **The apps domain is never githost's own.** An app is code githost hasn't seen, and a page on githost's domain could
  set cookies there. `APPS_DOMAIN` names it, on `web` and `ports`. Empty means this githost serves no apps, and so does
  a name whose last two labels are githost's own (`appsApart`): above, below or beside githost, the two would be one
  site to a browser.
- **One label holds the machine and the port,** so one wildcard certificate covers them all, and each port is an origin
  of its own: a page at one can't read another.
- **On your own computer** it's `http://m9ix-5173.localhost:<port>`, with githost at `127.0.0.1`, which a browser
  treats as another site.

## How a browser gets in

githost's session never reaches the address. Three short-lived things do, each made from the one before:

| What      | Made by                                  | Lasts                                     | Opens                                         |
| --------- | ---------------------------------------- | ----------------------------------------- | --------------------------------------------- |
| **Code**  | The person's Account, for githost's page | One use, within a minute                  | One pass, for the browser and port that asked |
| **Pass**  | The person's Account, for a code         | 12 hours, or until that session signs out | Grants for one port of one machine            |
| **Grant** | The agent's Account, for a pass          | A minute                                  | Requests to that port                         |

1. A browser with no pass goes to a page. The `ports` Worker keeps a random state in a cookie at that address, and
   sends the browser to githost's `/-/port` with the state's hash.
2. There githost knows who it is. If they may open the machine and it's up, it sends the browser back with a code.
3. `ports` trades the code and the state for a pass, in a cookie of that address alone, and goes on to the app.
4. With the pass, it asks the agent's Account for a grant at most once a minute, and sends each request to the
   machine's `ContainerDomain`, which checks the grant itself. githostd's door hands it to the app.

So a page of hundreds of requests asks the accounts once a minute, each request makes two calls at most, and
someone who signs out or may no longer open the machine stops seeing it within a minute. A live connection asks
again every five minutes it's used.

**Only a browser its person signed in to gets a code.** A token, an agent, a connected app and a session that a token
opened don't: a leaked token shouldn't also open what runs in somebody's machines.

## What a page there can't do

- **Reach githost as the person.** It's another site: githost's cookies aren't sent with its requests, and it can't read
  githost's answers.
- **Reach another app.** The pass is a cookie, which browsers also send with requests other pages make. So `ports`
  judges where a request comes from before it looks at the pass (`apps/ports/src/admit.ts`): an address takes its own
  page's requests, and a person going to it, and nothing else. Two ports of one machine count as two apps. A front end
  that calls an API on another port has to send those requests through its own server, such as Vite's `server.proxy`.
- **Learn who's looking, or keep the way in.** The app is sent neither the pass nor the person's name, and can't set or
  read githost's cookies at its address.

## What the app sees

The request as the browser sent it, as a visit to `http://localhost:<port>`: that's its `Host`, and what the page's
`Origin` and `Referer` say. Nothing says it was forwarded. A redirect to its own `localhost` address is rewritten to the
one the browser can reach.

**Why one address all the way through.** Before a framework takes a form, it checks that the page's origin is its own
address, and each looks for that address in a different place. We posted a real form to each (program#474), with `Host`
as `localhost` every time:

| `Origin`      | Forwarded headers | Django 6.1 | Next.js 16.5 | Rails 7.2      |
| ------------- | ----------------- | ---------- | ------------ | -------------- |
| `localhost`   | none              | works      | works        | works          |
| `localhost`   | the real address  | works      | refused      | no page at all |
| the real page | the real address  | refused    | works        | no page at all |
| the real page | none              | refused    | refused      | refused        |

**What it costs:** an app can't learn the address people see from a request. A full link that it builds to itself
points at `localhost`.

githost's own processes in the machine aren't apps. `crates/githostd/src/ports.rs` knows them by which process holds the
socket, never by a list of ports.

## Trying it

`tests/system/walk-app.ts` opens a real Vite app in Chrome and WebKit against a githost of its own, and tries what a page
isn't allowed. `tests/system/walk-ports.ts` does the same with the real `gh`. They need Docker, and run best on Linux.
