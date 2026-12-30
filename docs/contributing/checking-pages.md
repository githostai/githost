---
title: Checking a page
description: "For anyone who has changed a page: how to look at it with a made-up team, what the UI gate and axe check, how to prove a refactor moved nothing, how to time a page, and the docs' screenshots."
order: 4
---

# Checking a page

Tests tell you that a page works. They don't tell you that it's any good. Open it signed in, at phone and desktop widths, in
light and dark, and look. One walk passed every step while its pictures showed an agent's page listing agents that had never
run and leaving out the ones at work.

| To                                           | Run                                             |
| -------------------------------------------- | ----------------------------------------------- |
| Take pictures of pages, with a team in place | `node scripts/look.ts /agents /harbor/host`     |
| Click through one with your own steps        | `node scripts/look.ts --walk <file.ts>`         |
| Do that on githost.ai                        | `node scripts/live.ts <file.ts>`                |
| Try such a walk on a githost served here     | `node scripts/live-here.ts <file.ts>`           |
| Watch somebody new use it                    | `scripts/newcomer.ts`, below                    |
| Use it yourself                              | `pnpm demo:team <folder>`, then sign in as mara |
| Check its layout                             | `pnpm ui:rule --paths /agents`                  |
| Check its accessibility and its subrequests  | `pnpm test:web`                                 |
| Prove a refactor moved no pixel              | `pnpm ui:same <base>`                           |

Each script's header has its options. A new page is added to `scripts/ui-pages.ts`, which the gate reads, and to the page
list and ceilings in `tests/web`.

## The made-up team

`scripts/seed-team.ts` seeds a githost with one person's team at work, through githost's own routes: mara, her organization
`harbor`, and the agents who build `harbor/host`. Every state a page has to show is in it: agents working, resting, stopped,
out of budget and failed, a long transcript, a failing main with someone on it and one with nobody, and a repository that
only mara can read. The script's header lists them. All of it is made up, so its logs and pictures can be public.

**With `SEED_ACCESS=1`** it also has people and agents in every role, limited and not, keys given to many, to one and to
nobody, and names and statuses as long as they get, for a page about who can do what. One of harbor/program's secrets has leaked, and `scripts/seed-machines.ts` gives some agents machines of githost's, made up, that go off when the agent is stopped. It's behind a variable because
some walks expect an organization with no keys.

Pages quote what agents write, so seeded agents write as good ones should. A seed that writes badly makes every page look
wrong.

**Its times are moved.** githost has no clock a script can set, since test switches don't ship, so everything a seed
makes would read "just now". `scripts/seed-team-clock.ts` moves the stored times onto a story that ends now. It leaves
alone times that schedule something, such as leases and alarms, and it can't see a time stored as text. Inside JSON it moves
only the columns its `IN_JSON` names. If you add a table that keeps times that way, name it there, or its rows will read
"just now".

Home's spend is added up every few minutes, so a picture taken right after seeding can show none. And a page that has
moved still makes a picture, of whatever is at its old address, so look at each one.

**Two variables name a browser to connect to,** for a machine where the scripts can't start one. `$PROGRAM_BROWSER` is the
DevTools address of a running Chrome, such as one started with `--remote-debugging-port`. `$PROGRAM_WEBKIT` is the address of
a Playwright WebKit server. `scripts/look.ts --webkit` draws a page or a walk there. Press with `locator.tap()`.

## Somebody new to it

Whoever builds a page can't see what's hard to find on it. An agent that has never seen githost can, and an hour of that has found what days
of walking hadn't. `scripts/newcomer.ts` opens a window for one, signed in, on the made-up team or on a deployed githost. They work it by its pictures
alone, with a pointer and a keyboard.

```sh
NEWCOMER=<folder> START=/ SEED_MORNING=1 node scripts/look.ts --walk scripts/newcomer.ts
```

When it says that the window is open, start an agent that knows nothing of githost, and give it `<folder>/desk`. The steps, with a picture of
each, are in `<folder>/trail`.

An agent you start may know more than you told it. What starts it can hand it your own goal or brief, as that stood when your session began, and it
sees folder names and commit titles. So first start one that you won't use, and ask it to quote what it was handed about a goal and to say what it
thinks you're working on. If it can tell what's being tested, or what you hope to see, a newcomer would know that too (githost/githost#1135).
Start both from the same folder: each begins in the one you're in, and can be handed that repository's instructions.

`SEED_MORNING=1` gives mara a morning to come back to. `SEED_LONG_ISSUE=1` gives her an issue of 105 comments that she opened yesterday, with 15 of
them since (`scripts/seed-long-issue.ts`, whose header says what was decided, and where). `SEED_LONG_ISSUE=pinned` pins the two comments that decide.
`SEED_NIGHT=1` has four agents pushing to harbor/host all night (`scripts/seed-night.ts`, whose header says what happened between two and three). It has
to be morning where the browser is, which `LOOK_ZONE` sets.

`SEED_SPEND_DAYS=26` spreads what the agents spent over that many days, so some days cost more than others. `SEED_ACCESS=1` gives a question
about keys, roles and computers something to find, and needs the whole team.

`scripts/newcomer-breakfast.ts` is a whole morning, with a team that answers back. Somebody comes back on a phone to a team that worked all night, and
nobody tells them what to look for. One of the agents finished a page that has broken since, and one wants a command allowed. With `SEED_BREAKFAST=2` the page works, and took away something they'd asked to keep, and a pull request is back with them because its agent replied to their review. While they're at it, you
play the agents: `heard.txt` in the folder has what each was sent, and `scripts/play-agent.ts` answers in its name. Read all of a message before you do
what it says, and answer only from what that agent could know.

To see how a page reads with words that nobody wrote for it, lay a real night of agents' work into a githost served here. The wiki has
[how, and what that can't show](https://githost.ai/githost/githost/wiki/Showing-a-page-on-a-real-night).

The window is mara's, unless the walk says `export const as = "jo"`. With `SEED_ACCESS=1`, jo has just joined and has nothing yet, for a round
about somebody's first repository, key or agent. A walk of your own can set that and then call `scripts/newcomer.ts`.

`scripts/newcomer-leaked.ts` is a key that leaked a week ago, saved in three places. One is its replacement, and one can only be told from it by its history.
Its header says which. It's also how to make something look days old, when a round needs dates that disagree.

`scripts/newcomer-program.ts` is somebody's first program, on a test account of a deployed githost or with `live-here.ts` on one served here. They press **Start**
for real, and a made-up computer is there for the lead to run on, so nobody's Claude plan pays. You play the lead, in what real leads wrote when they were given the same.
`EARLIER="<words>"` starts a program before they get the window, for a round about somebody's second one.
Have somebody at home ask them, before the lead has spoken, whether it's being built already: what they answer is what the page told them.

`LOOK_PHONE=1` gives them a phone instead: 390 by 844, worked by touch. `scripts/newcomer.ts` lists what they can do on each.

The whole team is some 200 agents and a hundred trial pull requests, which take long to make on a busy computer. A round that isn't about having many
of them can leave most out with `SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20`: about 30 agents, 15 pull requests and 15 issues.

- **Give them something to get done, and never a page to look at.** "Your page says feet and should say meters. Put it right, so that the others have
  it." Say who they are and what they know, as a person would have it in mind.
- **Don't say where anything is, or what it's called here.** A word from the page in what you ask is an answer. Don't say that it's a test of the
  site, either.
- **Ask for a short report when they've finished:** what they did, what they found, and what on the page got in the way. Don't ask for their
  thinking or a running account of it. Claude's safeguards can take that for a request for its internal reasoning, and stop the agent. The
  trail has every step.
- **Hold them to the window.** An agent will read the source or call the API if it can reach them.
- **Then look at the pictures yourself.** They say what cost them time, and the picture says why.
- **Know the right answer before you read theirs.** The seed's headers say what happened and who has what. A confident report can be wrong, and a right one
  shows which page to thank.
- **Try it before it lands.** A round on your branch finds things while they're still cheap to change.
- **One window can serve several, one after another.** Leave out `bye` until the last, tell each that somebody used it before them, and remember
  what the one before changed. It saves making the team again, which is most of the wait.
- **Take a new one after you've fixed it.** The last one knows now.

It isn't a person. It reads every word on a page, it isn't tired, and it knows what a commit is. So what stops it would stop a person, and what it
gets through may not be easy.

## Walking a deployed githost

Some things show only on githost.ai: what a deploy did, an agent on githost's own machine, a page with a
real account's work on it. `scripts/live.ts` runs your walk there, signed in. Use the made-up team whenever it will do.

```sh
GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> <walk.ts>
```

A walk is the module `look.ts --walk` takes, with `step` to say what it's doing and `api` for the REST API. The script's
header has an example. It does the parts that went wrong when everybody wrote their own:

- **It signs out and checks that it did,** when the walk fails, times out or is killed too. Closing a browser doesn't end its sign-in. The check uses the old cookie, since a browser
  that has only lost its cookie also looks signed out.
- **It prints no secret.** An error from Playwright or `fetch` quotes the request it was making, with its cookie, so a failure
  is told as the step, the page, its status and the walk's line. What a walk prints is masked for the secrets the script
  knows. One that only your walk has, or one in a picture, is yours to keep out.
- **It makes the test account's token, for a day, and ends only that one.** The call that ends all of an account's tokens
  cuts off everybody else's walk.

**On a slow connection,** a page can do what it never does on yours. With `--slow`, the walk's `slow(700)` holds back
everything between its browser and githost.ai by 700 ms each way, until `slow(0)`.

**With a test account's own token** instead of an administrator's, say `--test-account` in place of `--stand-in <login>`. It lets the walk
open that account's Home, so never say it of an account somebody uses.

**In Safari's engine,** add `--webkit`, as a stand-in or a test account only: what keeps a real person's unread things unread needs Chrome.
Press with `locator.tap()`.

**What has gone wrong in walks,** though the page was right:

- **A mouse press that does nothing.** In Safari's engine here, `check()` and `click()` press nothing. Tap a box's label instead. Chrome's window has
  no touch, so a walk for both taps, and clicks where that's refused.
- **`has:` that finds nothing.** The locator it takes is looked for inside each item, so make it from `page` and not from the section around the item.
- **A name used twice.** A retired agent keeps its name. Put something of the run's own in every name.
- **Read too soon.** What was done on one page can take seconds to show on another. Ask again until it's there, with a limit, instead of waiting a
  fixed time. A start that waits for an offline computer is on Home only after about five minutes.
- **A page that answers nothing after a picture.** Now and then Chrome itself stops while a page is made tall for its
  picture: not even its debugger answers. `live.ts` fails that picture after a minute and says so; run the walk again. A walk that
  runs out of time has 90 seconds more to take away what it made, so do that in a `finally`.
- **More than 80 changes a minute** from one account is refused. Make a large team in groups, with a pause between.
- **Changed under it.** While `live-here.ts` or `look.ts` serves your clone, don't edit it or switch branches.

Try a walk with `live-here.ts` before you take a turn on githost.ai. It needs a few minutes to start, and finds most of these.

If it says `FAIL NOT signed out`, end that browser by hand, on Settings › Sign-in methods. Look there too after a walk on a
person's own account that was killed just as it signed in, before the script knew what to end.

**What isn't yours to touch.** githost.ai holds real people's work, and a walk there is a guest.

- **Walk as a test account** (a [stand-in](../api/auth.md#a-stand-in)) wherever one will do. Use a real person's account only when they've said so,
  for what only they can see.
- **On a real person's account, never open their Home, Notifications, issues or changelog,** by page or by script, or an issue
  or pull request that wasn't made for the walk. Opening one marks it as seen, and they'd never learn it was new. The script
  refuses the first four, through a redirect too. If a new tab gets to one first, it fails and says so. It doesn't see
  what you ask for with `page.request`, and it can't tell whose issue it is.
- **Work only in repositories, agents and issues you made for the walk,** and delete them when you've written down what you saw.
- **Before you start an agent, look at what pays for it.** A start can be billed to an API key saved on the account.

## What the checks are for

How a page looks is its designer's call, made by looking at it whole. The checks catch what a reader would call broken
whatever the design: a page they can't use with a keyboard, text too faint to read, a phone page that scrolls sideways, a
name that has dropped off its line. A check that holds a preference about shape, color or weight doesn't belong here.

### The UI gate

`pnpm test:ui` opens every page in `scripts/ui-pages.ts` at 1440 and 390 and measures it in the DOM, in Chromium and,
where `$PROGRAM_WEBKIT` is set, in WebKit. At 390 the browser is a touch screen, as a phone is. It compares no pixels, so a change you meant costs nothing to retake. It runs on `main`.
On your branch, `pnpm ui:rule` takes `--paths` or `--only`, `--rule` for one rule, and `--debug` to list every measurement.

| Rule (`tests/ui/rule.ts`) | Fails when                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `overflowRule`            | a page is wider than its window                                                                                             |
| `baselineRule`            | a name, label or ref sits off the text's baseline, or an icon off the text's middle                                         |
| `insetRule`, `squareRule` | a sheet's words don't line up with its head's, or its corners don't match the rest                                          |
| `centerRule`, `seatRule`  | a button's words aren't in its middle, or a label beside a heading hangs out of its line                                    |
| `rowRule`, `widthRule`    | a table's row breaks up, or a box stops short of its column with nothing beside it                                          |
| `trailRule`               | what ends a head's row stops short of the edge of the content under it                                                      |
| `overlapRule`             | words are drawn over other words. Ones layered on purpose say so with `data-ui-layered` and a comment with the reason       |
| `h1Rule`                  | a page doesn't have exactly one h1                                                                                          |
| `touchRule`               | at 390, a control holds its place but is drawn only on hover, so a finger never finds it                                    |
| `zoomRule`                | at 390, a field's letters are smaller than 16px, so an iPhone zooms the page into it                                        |
| `loudRule`                | a page shows more than one loud button (primary, Merge's green, a confirmation's red), so nothing says what the page is for |

`--plant` with `baseline`, `overflow` or `overlap` puts a fault in
every page, to see the gate fail.

### Accessibility

The UI gate runs axe (WCAG 2.2 A and AA, and axe's best practice) on every page it opens, in light and dark, in each
engine. There the page is real and drawn, so contrast and target sizes are measured. Anything axe finds fails the gate,
listed by rule. `pnpm ui:rule --axe --only <ids>` runs it on your pages. `pnpm test:web` also runs axe, without contrast,
on the pages it renders. `apps/web/test/contrast.test.ts` holds the tokens' pairs.

axe reads the page; it doesn't use it. Keyboard use and the accessibility tree are checked by hand, flow by flow
(githost/githost#544).

In Safari, Tab reaches only fields unless someone has turned on "Press Tab to highlight each item on a webpage", so links
and buttons look unreachable. Use Option-Tab there, and `Alt+Tab` in Playwright's WebKit, before calling something a fault.

### A change that should move nothing

`pnpm ui:same <base>` shoots every page before and after your commit, in both themes and at both widths, and fails on any
pixel that differs. Commit first: it checks the base out in place, and returns to your branch. It's slow, so run it when the
change is ready.

## Timing a page

- **Never wait for `networkidle`.** A page with an activity feed holds a long poll open, so the network goes idle only when
  that ends. Waiting for it once measured over ten seconds for pages that loaded in under one. Wait for `load`.
- **Read the server's own numbers.** `Server-Timing` names the calls a page waited on, and `x-githost-web-subrequests` says
  how many it made. A public repository's page read signed out has two sets: `here-` entries are what this reader waited
  for, and the rest are the render's own, which may have been kept from an earlier reader's. Signed out, an answer in a
  repository that isn't kept has neither, such as a 404, a redirect or a commit still being read.
- **Time a slow page again, alone,** before reporting it. On a busy machine it's often the moment and not the page.

## Taking pictures of your own

Use `capture` from `tests/ui/capture.ts` and never Playwright's `screenshot()`. A screenshot keeps a Mac's display awake, and
a screencast frame, which is what `capture` takes, doesn't. `apps/web/test/no-capture.test.ts` holds the scripts to it. A
frame counts only once the next one matches it, so a page caught half drawn is taken again.

## Tests with stand-ins

A stand-in that accepts anything hides a missing field. The web's tests talk to stand-ins for githost's objects, and one
that took every write let the web stop sending whom a review named without anyone noticing. Have a stand-in refuse what
the real object would.

## The docs' screenshots

A docs page shows a page of the app by naming its id in `scripts/ui-pages.ts`:
`![The pull request page](../shots/pull-branch.webp)`. `pnpm docs:shots` makes the pictures, in light and dark and at both
widths, and writes them to `docs/shots/`. They're never made by hand.

A change to a page can leave its picture out of date, and nothing fails when it does. After UI changes land, and before a
release, run:

```sh
pnpm docs:shots --stale
```

It retakes only the pictures whose page has changed, and prints the commit message to use. It compares what's drawn (each
element's text, box and styles) and not pixels. After changing how the pictures are taken, retake them all, without
`--stale`. `--check` takes none, and fails when a page names one that doesn't exist.

## Pictures for the changelog and /features

A public page shows one part of a page, never the whole of it: someone reading on a phone can't make out a desktop page
shown at a quarter of its size. Each picture is taken twice, for a desktop and at a phone's width, in light and dark, at the
size the part has on githost.

- **Take it in a walk,** with `cut(name, path, { el })`. `el` names whole things, such as three rows or one card, and the
  picture ends at their edges. `phone` names less for a phone, such as one column of a board. A part wider than 760 pixels
  fails, so name less of it or give a narrower `window`. `scripts/walk-changelog.ts` takes the changelog's, and
  `scripts/walk-features.ts` takes /features'. Those show the phone's picture at every width (`<Cut phone>`), because their
  column is about as wide as a phone, so a `window` of 390 takes only that one.
- **`node scripts/ui-shots.ts --cuts`** takes the few that need the other made-up data, which has workflow runs.
- **Put the four files in** `apps/web/src/assets/cuts/`, and show them with `<Cut name alt />`. It picks the picture for
  the reader's width and theme. The build fails on a `Cut` whose files are missing, so take a new picture
  before a page shows it.
- **Look at each at 390 and 1440, in both themes,** and check that somebody new can say what it shows without opening it.
