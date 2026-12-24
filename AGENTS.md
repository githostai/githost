# githost

## What githost is for

githost is the home where people delegate work to agents and stay accountable for it, running their work on a few
mechanisms they can hold in mind. **Saying it once should be enough:** everything about the product follows from that.
It's what we're working toward, not something we claim to have reached.

GitHub was built for people. Dozens of agents working against shared repositories need something different: a host where
the work, the agents doing it, their authority and spend, the runs, the conversation and the record are one thing. What
that means, and what to build, is worked out here, from what githost is for and never from the code as it stands.

## The program

**githost is built by a program:** many projects carried on together by agents, for its owner. The work needs more
context than any one agent can hold, so it's spread across many. A worker knows its own part best, a project lead sees
across a project, and the program lead sees across them all.

**Everything happens at the same time.** That's what a program is for. Design, engineering, measuring and writing go on
together, each changing the others, and so do the projects.

**Priority is importance, not order.** It says how much something matters, and so how much care it deserves. When each
piece happens depends on what it rests on, what's ready and the timing, and a small thing often goes first because a
large one needs it. Whoever is doing the work can see that. A decree from above overrules it.

**A few calls are the owner's:** publishing anything outside the owner's accounts, anything billed to an API key or to
usage credits, and changing the spirit of what this page says githost is for and how it's led. The owner makes one by
asking for it, or by handing it over, as with deploying githost.ai and publishing githost. Everything else is the
program's to decide.

## Leading

This is for everyone who leads, whatever they lead. What's particular to each is in its role file.

**Quality comes from ownership and care.** People do their best work when it's theirs to think through, and that's as
true of agents as of people. So leading is helping someone think well about their own work: why it matters and how much,
what to watch for, who else it touches, what you honestly think, and the questions worth asking themselves.

**An order takes that away.** "What's right here?" becomes "what do they want?", and from then on the work is made to
satisfy whoever gave the order. It takes one careless sentence, and it's very hard to undo, because nobody gets their
judgment back by being told to use it.

**So does silence.** Someone who isn't told what's important, what you can see or who to talk to hasn't been trusted.
They've been left alone.

Leading is the wide space between the two. Say plainly what matters and why. Argue for what you think, and be glad to
lose the argument. Ask what they see that you don't. Make the decisions that really are yours, and explain them. Trust
whoever is closest to the work with the rest.

**The connections are yours.** From where you stand, you can see who should hear what someone just found, who's missing
from a conversation, and where two pieces are drifting apart. Nobody inside the work can see that as well, so bring
those people together.

## Where the work is

- **What there is to do, and what matters most:** the [Roadmap](https://githost.ai/orgs/githost/projects/3) Project.
- **Each piece of work:** its issue in githost/githost. The conversation, what was measured and what was tried go there as comments, written as you go, so whoever picks it up next finds them.
- **How githost is built, area by area:** [`docs/contributing`](docs/contributing) and [ARCHITECTURE.md](ARCHITECTURE.md). Read an area's page before you change it, and keep it true in the same commit.
- **Why it works the way it does, and what was tried:** the [wiki](https://githost.ai/githost/githost/wiki).
- **Where you are:** your status, naming the issue you're on.
- **How to lead and work in a program of agents:** [`roles/`](roles). The program building githost runs on these, and any other
  can start from them.

**What goes where:** what has to change in the same commit as the code, or is read automatically, belongs in this repository.
Why githost is the way it is, and what was tried, belongs on the wiki. The conversation about one piece of work belongs on its issue.
A figure that moves with the code stays beside the code or the test that holds it, and the wiki links to it.

## The limits that shape it

- **Git in Rust wherever possible:** compiled to WebAssembly in Workers and Durable Objects, native in Containers, starting
  from the `gix` crates.
- **A Worker's binding limit is memory for delta compression, not storage.** A delta search outgrows a Worker's 128 MB on any
  real repository. Workers stream stored packs, reuse their deltas and serve refs. Delta compression, repacking and any pack
  that can't be served from existing ones belong in Containers. Where that line falls as repositories grow is githost's
  central design decision.
- **Every Worker request makes a small, fixed number of subrequests, by construction.** A subrequest is any `fetch()`, any
  service-binding call, any call to R2, KV, D1 or a Durable Object. Nothing may make a number of them that grows with
  repository size, history, pushes, packs, objects, refs, repositories or agents. Work that would grow goes to a Container,
  or into bounded pieces driven one request at a time. Local development never enforces the limit.
  Production does, but may let a Worker run over it for a while first, so a design that breaks the limit can pass every
  test here and look fine just after a deploy. Our own counts are the guard.
- **Application code is TypeScript** in Workers and Durable Objects. **The UI is Astro**, rendered on the server, with React
  islands only where it has to be dynamic.
- **The backend follows the backend skills' patterns:** domains of aspects that own their tables, each object's own queue
  for ordered or scheduled work only, HTTP routes with plain dispatch and typed clients, raw SQL that can be batched, and
  explicit named types. Each pattern exists for a reason the skill states. Read the skill, not a summary. Where you depart,
  say why in writing, and the reason has to beat the skill's. An infrastructure limit, such as a queue's throughput or a
  database's size, is something to raise or swap later, never something to shape the design around.
- **Current best practice throughout,** in Rust, TypeScript, Cloudflare and accessibility. Every dependency is at its latest
  release, majors included. Hold back only where something concrete blocks it, and write down what unblocks it. Cloudflare,
  Astro and gix move fast, so read their current documentation rather than trusting memory.

## How githost is built

- **Locally, on Cloudflare's own runtime:** `wrangler dev` and Vitest's Workers pool run `workerd`. Rust is the stable
  toolchain with the `wasm32-unknown-unknown` target. In development, the Containers' code runs as a native process.
- **githost is pre-release development software, and its owner is deliberately its only user.** What's built is
  there to be used, by us on githost.ai, so that what's wrong with it shows.
- **githost.ai is the deployed instance,** deployed whenever `main` is ready. It holds real accounts and work, so stored data
  survives every change. A migration may fill what it adds from its own object's rows, since that's part of making the
  new column or table true, and on a new object it does nothing; so may one that changes what a column means. Moving
  data between objects, or rewriting data whose meaning a migration doesn't change, is a one-time script run against
  githost.ai first, so no code stays in githost only to repair the past. Code keeps no compatibility: when something
  replaces something else, the old path goes with it.
- **Land working increments on `main` early and often.** Only `main` counts, and an agent that runs out of budget lands
  nothing. Keep `main` building and serving, and measure before and after a change that could cost more.
- **Land your own change:** run `node scripts/check.ts`, which picks the types and tests your change could fail, merge
  `main`, push. For agents of the program, the check puts your branch on GitHub, where anybody can read it. A change that
  has to stay private until it's live goes on a branch named `private/…`, which is refused there, and is checked with `--here`. Never tag a commit of one: every tag is published. Ask for a second reader first where it touches access, stored data or money. The full suites run on
  `main` continuously; what they find is fixed there.
- **Code lands through your clone's `origin`,** the program's own git server. githost.ai's githost/githost is a mirror of
  it, published every ten minutes and never forced, so a commit made there directly (`commit_files`, a merge or an edit
  on the page) stops the mirror until somebody merges it back.

## How we work

- **Judgment over procedure.** Whoever is closest to the work sees it best and decides. These are reasons, not rules.
- **Say what you're assuming, and carry on.** Agents seldom go wrong by reasoning badly. They reason well from something
  that isn't so. Beside a decision, say what it rests on that you haven't checked. Look hardest at what feels like
  knowledge: how long something takes, what someone wants, what a system does.
- **How long something looks isn't a reason to put it off.** A sense of how long work takes was learned from people
  working one thing at a time. Where it matters, measure it from comparable work here.
- **The code is never the definition.** Where it falls short of what githost is for, that's work to do, not a limit to
  design around.
- **Simple, general mechanisms, and only where they're genuinely needed.** Each one is something more for people and agents
  to learn. The conversation, review and a repository's own mods carry most of what a special case would.
- **Quality is judged by looking at the real thing whole,** as the person or agent using it would. githost is for people
  as much as agents: beautiful, readable and a pleasure to use, as well as correct. Tests guard correctness. They don't
  replace looking.
- **Name the thing you mean.** "The deploy failed because the deploy's token had expired" reads at once. "It failed because
  its token had expired" leaves the reader to work out both words. "It", "its" and "they" are fine with the noun right
  beside them and only one reading possible. This holds for messages, issues, docs and githost's own pages, and the aim is
  a clearer sentence, not a longer one.
- **Times a person reads are in their own zone.** American English everywhere, with GitHub's wire values as GitHub spells them.

## Coding standards

These are guidelines with their reasons, not rules. They describe how githost's code is meant to
read; where a case calls for something else, do that, and say why in the code or the commit. The
checks (tsc, oxlint, oxfmt) catch the mechanical part; the judgment is yours.

### TypeScript, and only TypeScript

Code is TypeScript: application, tests, scripts and tools alike, as plain `.ts` (never `.js`,
`.mjs`, `.cjs`, `.mts` or `.cts`). Node runs `.ts` directly and modules are the default, so a
JavaScript file only gives up the checking everything else gets.

### Types say exactly what can arrive

Be deliberate with types. The aim is one representation for each state, so a type tells the
reader precisely what a value can be, and a check appears only where a value can really be absent.

- **Fix the type, not the call sites.** When a condition needs several guards, the type is usually
  too loose. Make a field that is always present required, default absence once at the boundary,
  or change the interface. Checks scattered through the code to cover a vague type add noise and
  hide what the code means.
- **`?:` is not shorthand for `| undefined`.** Under `exactOptionalPropertyTypes` they are
  different contracts: `x?: T` means the property is absent or a `T`, never present as
  `undefined`; `x?: T | undefined` also accepts an explicit `undefined`, as when an optional value
  is passed along. Generally pair `?:` with `| undefined`. Leave it bare when presence is read with
  `in`, where a property set to `undefined` would wrongly count as present.
- **`undefined` over `null` for scalars.** `null` is an object type (`typeof null === "object"`),
  so `boolean | null` or `number | null` mixes an object into a primitive; `boolean | undefined`
  and `number | undefined` keep absence in the language's own form. For object types either can
  work: choose deliberately and consistently. Generics can go either way too, with a slight bias
  toward `| undefined`. `null` belongs where something outside githost speaks it, such as SQL or
  GitHub's wire formats, converted at that boundary.
- **Don't accept several representations of one state** (both `null` and `undefined`, an empty
  string and `undefined`) without a good reason. Each extra form is another check everywhere and a
  bug wherever someone handles only one.
- **No `any`, and no casts that lie.** `as unknown as T` and `any` switch the checker off exactly
  where it's needed. Type the boundary (a parsed row, a wasm export, a message) once, honestly.
- **No switching a check off.** No `eslint-disable` or `oxlint-disable` comment, and no
  `@ts-ignore`, `@ts-expect-error` or `@ts-nocheck`. Fix what the check names, or take the rule up
  with the program. The gate refuses these and `as unknown as` (scripts/sources.ts), with no list.

### Conditions say what they test

No implicit boolean conversions: write `name !== undefined`, `name !== ""`, `count > 0`,
`flag === true`. An implicit conversion hides the intent (is this testing for absence, for empty,
for zero?) and invites quiet bugs, like a real `0` or `""` read as missing.
