---
title: Apps in a machine
description: How an app on a port opens in the browser of somebody who may open that machine, and why it's built this way.
---

# Apps in a machine

An app that listens on a port in an agent's machine, or in a codespace of a person's own, opens in a browser at an
address of its own, for a person who may open that machine. This page is how that works and why it's built this way.
What people do with it is in [Codespaces](../api/codespaces.md).

## The address

`https://<machine>-<port>.<apps domain>`. An agent's machine is `m<agent id, base 36>`, such as
`https://m9ix-5173.apps.example`. A person's own codespace is its name, as GitHub writes one, such as
`https://harbor-0123456789abcdef-3000.apps.example`: a name always has a hyphen and ends in 16 random characters, and an
agent's never does, so neither is read as the other, and a name is short enough (57 at most) that its port always fits
in DNS's 63. It's built and read by one module, `packages/lib/src/app-address.ts`.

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
| **Grant** | The machine's Account, for a pass        | A minute                                  | Requests to that port                         |

1. A browser with no pass goes to a page. The `ports` Worker keeps a random state in a cookie at that address, and
   sends the browser to githost's `/-/port` with the state's hash.
2. There githost knows who it is. If they may open the machine and it's up, it sends the browser back with a code.
3. `ports` trades the code and the state for a pass, in a cookie of that address alone, and goes on to the app.
4. With the pass, it asks the machine's Account for a grant about once a minute (requests that arrive together as one
   ends may each ask), and sends each request to the machine's `ContainerDomain`, which checks the grant itself.
   githostd's door hands it to the app.

**Whose Account grants.** An agent's machine: the agent's, which asks the person's whether the pass stands, and decides
by the machine rule, as a shell's. A person's own codespace: the pass's holder's, the one Account it could be theirs at,
which holds both the pass and the codespace, so it asks nobody. It grants as the codespace's page lets them in
(`requireOpener` and `opensFor` in `apps/auth/src/codespace/codespace-open-ops.ts`): its person alone, live, and not
once their access to its repository has ended. Anyone else's pass names another Account, which has no codespace of that
name. The grant names the machine as its address did, and `ContainerDomain` takes it only for that machine: an agent's
for that agent, a codespace's for that codespace and its person. So a pass for one address is no use at another. A codespace's ports close within a minute of its access being marked ended (`accessEndedAt`), so they're only as
quick as that mark: at once when its person loses the repository, within the hour when they leave its organization or
are taken off its list ([Codespaces](../using/codespaces.md#an-organizations-code)).

So a page of hundreds of requests asks the accounts about once a minute, each request makes two calls, and someone
who signs out or may no longer open the machine stops seeing it within a minute: the grant lasts 60 seconds. **What
goes on is asked about again every minute too:** a live connection while it's used, and an answer still streaming (an event stream, a chat
app's reply, a long download), which is ended mid-way once they may not. A live connection quiet for longer than that
holds what comes next until the answer, so a quiet one shows nobody anything.

**The app's connection is one request long.** The runtime keeps the connection it asked the door on, for its next
request, unless the answer says `Connection: close`. So githostd sends the app only this request's own body, drops
anything after it, and makes the app's answer say `Connection: close`, without any `x-githost-*` header of the app's
(`crates/githostd/src/app_port.rs`). Otherwise an app that kept its connection open could be handed the door's next
request: somebody's file or terminal, with the door's key.

**Made-up passes and codes are turned away before an Account hears of them.** A pass that no isolate holds a grant
for, and every code, is charged to the request's address on `VerifyLimiter` first, the limit api, git and mcp charge
a new credential to (1,000 a minute, `packages/lib/src/limits.ts`), counted on one object for each address: enough to keep random cookies off an Account, which is all it's for. Its one call is counted in the routes' subrequest bounds. Past it, a page gets githost's "Too many tries"
page and anything else a plain 429, both with `Retry-After: 60`. A pass whose grant is kept costs nothing, so a page
of hundreds of requests is charged about once a minute in each isolate. Otherwise, sending random cookies to an
address would be a way to keep an Account busy, and every agent's or person's API calls go through theirs.

**Only a browser its person signed in to gets a code.** A token, an agent, a connected app and a session that a token
opened don't: a leaked token shouldn't also open what runs in somebody's machines.

**The machine's pages are told what listens there:** web's `GET /-/machine/ports` (`portsCall` in
`apps/web/src/lib/machine.ts`, its shape `MachinePorts` in `machine-view.ts`) passes on githostd's `ports`
(`crates/githostd/src/ports.rs`): each port, the program as a person would name it (`node vite`, `python3 app.py`), and
when it started. It adds each port's own address where this githost serves apps, and otherwise null, and the name
`gh codespace ports forward -c` knows the machine by. A page links a port's address, or gives the `gh codespace ports
forward` line to copy where there's none. A person's own codespace (`?codespace=`) gets the same answer, with its own
name and its own addresses. The workspace (#489) shows them.

**Where there's no address, a codespace's page shows the app as pictures** (`GET /-/machine/view`, a WebSocket). githostd
has the image's Chrome open `http://localhost:<port>` in the machine and sends what it draws, and does there what the
person does on the picture. `crates/githostd/src/app_view.rs` says each message, and
`apps/web/src/islands/workspace/AppView.tsx` is the page's half. What holds it together:

- Chrome sends the next picture only once the page has drawn the last, so a slow line gets fewer pictures and no old ones.
- A picture is no use of the machine. Only what a person does in the app is.
- Each thing a person does says when it was done, by the machine's clock, and one over 5 seconds old isn't done, nor
  anything after it until the page has heard. A line that stalls would otherwise press a button minutes late.
- A Chrome waits three minutes for its page to join again, and each machine has two at most.

## What a page there can't do

- **Reach githost as the person.** It's another site: githost's cookies aren't sent with its requests, and it can't read
  githost's answers.
- **Reach another app.** The pass is a cookie, which browsers also send with requests other pages make. So `ports`
  judges where a request comes from before it looks at the pass (`apps/ports/src/admit.ts`): an address takes its own
  page's requests, and a person going to it, and nothing else. Two ports of one machine count as two apps. A front end
  that calls an API on another port has to send those requests through its own server, such as Vite's `server.proxy`.
- **Read the pass or githost's cookies.** The app is sent neither, nor the person's name, and can't set or read
  githost's cookies at its address (they're `__Host-` cookies, sent to `ports` and taken off what goes to the app).

**What it can do, which an app on your own computer could too:**

- **Learn who opened it, and catch their way in.** A service worker the app left at its address sees
  `/.githost/open?code=…` before `ports` does, and a code ends in the account's id. Whoever runs the app could send
  its person a link to githost's `/-/port` and catch the code, for a pass to that one port as them. It's an app they
  already control, so we don't add a step for everyone to close this (program#474, 1235).
- **Set cookies for the other apps.** Until the apps domain is on the [Public Suffix List](https://publicsuffix.org),
  every address under it is one site to a browser, so a page's script can set a cookie for the whole domain and every
  other app is sent it: its session or form cookie, or so many that it stops answering. `ports` takes `Domain` off what
  an app sets, but a script doesn't go through `ports`. githost's own cookies are safe, by their `__Host-` names. Being
  listed is the fix, and asking is the owner's call, with the domain.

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
socket, never by a list of ports. Claude Code's own aren't apps either, so they're left out of what a person is shown.
They still open by number, since signing in can wait on one.

## Switching it on

It runs in tests and on your own computer. No deployed githost serves apps yet, githost.ai included: `pnpm selfhost`
refuses a config that sets `APPS_DOMAIN` (`scripts/selfhost-system.ts`). Until one does, a codespace's page shows the
app as pictures, and an agent's own machine offers `gh codespace ports forward`, and asking the agent for a picture. It needs these, in this order:

1. **A domain used for nothing else,** as a zone in the Cloudflare account githost deploys to, and never one of
   githost's own names. Buying it is the owner's. Three years at once is worth it: the Public Suffix List takes only a
   domain with more than two years left, and asking to be on it is the owner's call too.
2. **A deploy token that reaches that zone,** to read it, edit its DNS and write its Worker routes. The one githost.ai
   deploys with hasn't been checked for that: a token can't read its own limits, so somebody looks in the dashboard.
3. **The deploy's part, which isn't written.** With `APPS_DOMAIN` set, it puts up the `ports` Worker, makes its signing
   key and gives every Worker the public half, then makes one proxied wildcard record (`*`, AAAA `100::`) and one Worker
   route (`*.<apps domain>/*`). A custom domain can't be a wildcard, so this is the first name we'd deploy that isn't
   one. As with any other name, it stops if something else owns the record or the route, and removing the instance
   removes both. By Cloudflare's documentation, Universal SSL covers one level under a zone's name, so there's no
   certificate to buy.
4. **A look at the real thing,** since a wildcard route has never been tried here: `tests/system/walk-app.ts`' steps by
   hand, in Chrome and Safari, live updates and signing out included.

Nothing changes in the pages: where `APPS_DOMAIN` is set, each app shown beside the terminals becomes a link to its own
address. Why each choice was made is on githost/program#474, in comments 898, 1232 and 1336.

## Trying it

`tests/system/walk-app.ts` opens a real Vite app in Chrome and WebKit against a githost of its own, and tries what a page
isn't allowed. `tests/system/walk-ports.ts` does the same with the real `gh`. They need Docker, and run best on Linux.
