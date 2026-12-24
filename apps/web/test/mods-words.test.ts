// A repository's mods in words (githost#574): each fact is githost's registration's, the sentence is its
// author's comment, and one mod never gets another's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { type Listing, ONLY_MODS, SAW_PART } from "@githost/repo/pushhooks";
import {
  canOf,
  linesNaming,
  modsOf,
  saidOf,
  leadOf,
  opensWith,
  refusedOf,
  whenOf,
} from "../src/lib/repo/mods-words.ts";
import { rulesShown, startingHooks } from "../src/lib/repo/rules-shown.ts";

type Hook = Listing["mods"][number]["hooks"][number];
type Run = Listing["runs"][number];
type Listed = Listing["mods"][number];

const hook = (name: string, over: Partial<Hook>): Hook => ({
  name: `triage/${name}`,
  event: "push",
  ref: null,
  paths: null,
  content: false,
  partial: false,
  work: false,
  catches: false,
  from: null,
  ...over,
});
const run = (seq: number, name: string, over: Partial<Run> = {}): Run => ({
  seq,
  agent: "ana",
  at: seq * 1000,
  ref: "",
  old: "",
  new: "",
  hook: `triage/${name}`,
  event: "push",
  outcome: "pass",
  message: null,
  startRefused: false,
  refusal: null,
  ms: 1,
  bundle: "b",
  wrote: false,
  ...over,
});
const listed = (
  file: string,
  hooks: Hook[],
  over: Partial<Listed> = {},
): Listed => ({
  file,
  path: `.githost/mods/${file}`,
  bundle: "b",
  hooks,
  permissions: { issues: "write" },
  landed: { by: "ana", pull: null, startProblem: null, starts: [] },
  ...over,
});
/** A repository with one mod, triage.ts, that has `hooks`. */
const listing = (
  over: Partial<Listing>,
  hooks: Hook[],
  mod: Partial<Listed> = {},
): Listing => ({
  mods: [listed("triage.ts", hooks, mod)],
  stopped: [],
  failed: [],
  refused: [],
  registering: { count: 0, limit: 100, resets: 0 },
  schedules: [],
  runs: [],
  limit: 100,
  ...over,
});

/** Its hooks, as the page reads them. */
const hooksOf = (of: Listing, words: boolean) =>
  modsOf(of, [], words).mods.flatMap((m) => m.hooks);

const SOURCE = `// About the whole file.

export function register(on) {
  // Each morning, the clerk reminds a project
  // whose status has fallen behind.
  //
  // Only the clerk judges what counts as behind.
  on("schedule", { every: "day", at: "07:00", start: "acme/clerk" }, function staleStatus($, e) {
    $.start({ message: "function quiet( is only words here" });
  });

  on("issues.opened", ($, e) => {});

  on(
    "issues.labeled",
    { from: "anyone" },
    function quiet($, e) {},
  );

  /** Every branch is checked for a home path. */
  const matcher = { name: "noHomePaths", paths: ["**"] };
  on("pre-receive", matcher, check);
  function check($, e) {}
}
`;

void test("a mod's words are the comment directly above it, and its line is where it's registered", () => {
  assert.deepEqual(saidOf(SOURCE, "staleStatus"), {
    line: 8,
    says: "Each morning, the clerk reminds a project whose status has fallen behind.",
  });
  // Named in a matcher of its own, away from its on(.
  assert.deepEqual(saidOf(SOURCE, "noHomePaths"), {
    line: 21,
    says: "Every branch is checked for a home path.",
  });
});

void test("a mod with no comment of its own says nothing, never its neighbor's", () => {
  assert.deepEqual(saidOf(SOURCE, "quiet"), { line: 14, says: null });
  assert.deepEqual(saidOf(SOURCE, "issues.opened#2"), {
    line: null,
    says: null,
  });
  // A name is matched as it's written, not as a pattern.
  assert.deepEqual(saidOf(SOURCE, "stale.*"), { line: null, says: null });
});

void test("a long comment ends at a sentence, or says it goes on", () => {
  const above = (words: string) =>
    saidOf(`// ${words}\non("push", function long($, e) {});`, "long").says;
  const first = `${"word ".repeat(20).trim()}.`;
  assert.equal(above(`${first} ${"more ".repeat(60)}`), first);
  const cut = above("word ".repeat(100));
  assert.ok(
    cut !== null && cut.endsWith("word…") && cut.length <= 221,
    cut ?? "",
  );
});

void test("what a mod's file says of itself is the comment it opens with", () => {
  assert.deepEqual(opensWith(SOURCE), {
    title: null,
    says: "About the whole file.",
  });
  const none = { title: null, says: null };
  assert.deepEqual(opensWith("const a = 1; // not of the file\n"), none);
  assert.deepEqual(opensWith(""), none);
  // A short first line by itself is its title, as a commit's is.
  assert.deepEqual(
    opensWith(
      '/// <reference types="x" />\n\n/**\n * What landed\n *\n * Each Monday, lists\n * what landed.\n */\nconst a = 1;\n',
    ),
    { title: "What landed", says: "Each Monday, lists what landed." },
  );
  assert.deepEqual(opensWith("// Lists it.\n//\n// Each Monday.\n"), {
    title: null,
    says: "Lists it.",
  });
  assert.deepEqual(opensWith("// Only a line\n//\nconst a = 1;\n"), {
    title: null,
    says: "Only a line",
  });
});

void test("each mod has its own file, words, landing and powers, and those that act alone come first", () => {
  const all: Listing = {
    ...listing({}, []),
    schedules: [
      {
        hook: "week/brief",
        every: "week",
        at: "07:00",
        next: 900,
        last: null,
      },
      {
        hook: "day/remind",
        every: "day",
        at: "07:00",
        next: 500,
        last: null,
      },
    ],
    mods: [
      listed("check.ts", [
        { ...hook("x", { event: "pre-receive" }), name: "check/same" },
      ]),
      listed("fix.ts", [
        {
          ...hook("x", { event: "issues", start: "acme/fixer" }),
          name: "fix/same",
        },
      ]),
      listed("week.ts", [
        {
          ...hook("x", {
            event: "schedule",
            schedule: { every: "week", at: "07:00" },
          }),
          name: "week/brief",
        },
      ]),
      listed(
        "day.ts",
        [
          { ...hook("x", { event: "push" }), name: "day/seen" },
          {
            ...hook("x", {
              event: "schedule",
              schedule: { every: "day", at: "07:00" },
            }),
            name: "day/remind",
          },
        ],
        {
          permissions: {},
          landed: {
            by: "acme/lead",
            pull: 7,
            startProblem: null,
            starts: [],
          },
          code: "// Reminds whoever is late.\nexport function register(on) {}\n",
        },
      ),
    ],
  };
  const { mods } = modsOf(
    all,
    rulesShown(startingHooks(all), [], false, new Map()),
    true,
  );
  assert.deepEqual(
    mods.map((m) => [m.file, leadOf(m)?.id]),
    [
      ["day.ts", "day/remind"],
      ["week.ts", "week/brief"],
      ["fix.ts", "fix/same"],
      ["check.ts", "check/same"],
    ],
  );
  const day = mods[0];
  assert.deepEqual(
    [day?.path, day?.by, day?.pull, day?.says],
    [".githost/mods/day.ts", "acme/lead", 7, "Reminds whoever is late."],
  );
  assert.match(day?.can ?? "", /but not comment/);
  assert.equal(mods[1]?.can, null);
});

void test("what sets a mod off, in words", () => {
  const w = (over: Partial<Hook>) => whenOf(hook("x", over));
  // No day or hour: a mod gives them in UTC, where a Monday is some readers' Sunday.
  assert.equal(
    w({ event: "schedule", schedule: { every: "week", at: "00:00" } }),
    "every week",
  );
  assert.equal(w({ event: "issues.labeled" }), "when an issue is labeled");
  assert.equal(w({ event: "issues" }), "when anything happens to an issue");
  assert.equal(
    w({ event: "issues.opened", from: "anyone" }),
    "when an issue is opened, by anyone",
  );
  assert.equal(
    w({ event: "pull_request.review_requested" }),
    "when a review is requested",
  );
  assert.equal(
    w({ ref: ["refs/heads/main"], paths: ["migrations/**"] }),
    "after a commit or a push to main that changes migrations/**",
  );
  // `**` is every path, so it narrows nothing, even beside another.
  assert.equal(
    w({ event: "pre-receive", paths: ["**", "docs/**"] }),
    "before a commit or a push goes in",
  );
  // An event with no words here still says itself.
  assert.equal(
    w({ event: "provenance.session_attached" }),
    "on provenance session attached",
  );
});

void test("a schedule carries when it next runs, and its last run", () => {
  const every = { every: "day", at: "07:00" } as const;
  const mods = hooksOf(
    listing(
      {
        schedules: [
          { hook: "triage/late", ...every, next: 900, last: null },
          {
            hook: "triage/soon",
            ...every,
            next: 500,
            last: { due: 1, run: 4, at: 4000, outcome: "skipped" },
          },
        ],
        runs: [
          run(4, "soon", {
            outcome: "skipped",
            message: "didn't run: ana is suspended\nmore",
          }),
        ],
      },
      [
        hook("late", { event: "schedule", schedule: every }),
        hook("soon", { event: "schedule", schedule: every }),
      ],
    ),
    true,
  );
  assert.deepEqual(
    mods.map((m) => [m.id, m.name, m.next]),
    [
      ["triage/late", "late", 900],
      ["triage/soon", "soon", 500],
    ],
  );
  assert.deepEqual(mods[1]?.last, {
    at: 4000,
    word: "was skipped",
    trouble: true,
    why: "didn't run: ana is suspended",
    told: null,
    unseen: null,
    running: false,
    wrote: false,
  });
});

void test("a run that passed but started nobody says so, and a push's hook never reached has no run", () => {
  const mods = hooksOf(
    listing(
      {
        runs: [
          run(3, "starts", {
            message: "didn't start acme/fixer: it has no budget; fix: looked",
          }),
          run(2, "judges", { outcome: "not-reached" }),
          run(1, "judges", { outcome: "refuse", message: "not on a Friday" }),
        ],
      },
      [
        hook("starts", { event: "issues.labeled", start: "acme/fixer" }),
        hook("judges", { event: "pre-receive" }),
      ],
    ),
    true,
  );
  assert.deepEqual(mods[0]?.last, {
    at: 3000,
    word: "ran",
    trouble: true,
    why: "didn't start acme/fixer: it has no budget",
    told: null,
    unseen: null,
    running: false,
    wrote: false,
  });
  // A refusal is the hook doing its job.
  assert.deepEqual(mods[1]?.last, {
    at: 1000,
    word: "refused a push",
    trouble: false,
    why: null,
    told: { to: "ana", words: "not on a Friday" },
    unseen: null,
    running: false,
    wrote: false,
  });
});

void test("what a refused push was told is for those who can write, on one line and not without end", () => {
  const told = (message: string | null, words: boolean) =>
    hooksOf(
      listing({ runs: [run(1, "a", { outcome: "refuse", message })] }, [
        hook("a", { event: "pre-receive" }),
      ]),
      words,
    )[0]?.last?.told?.words ?? null;
  assert.equal(
    told("big.bin is 12 MB\ntake it out", true),
    "big.bin is 12 MB take it out",
  );
  assert.equal(told("big.bin is 12 MB", false), null);
  assert.equal(told(null, true), null);
  assert.equal(told("x".repeat(400), true)?.length, 301);
});

void test("a push it let through is said so, and an issue its last run was about can be opened", () => {
  const cause = {
    event: "issues.opened",
    deliveryId: "",
    subject: { type: "issue", id: "4" },
    by: { accountId: 1, login: "ines" },
  };
  const [judges, asks] = hooksOf(
    listing(
      {
        runs: [
          run(2, "judges", { outcome: "pass" }),
          run(1, "asks", { outcome: "pass", cause }),
        ],
      },
      [
        hook("judges", { event: "pre-receive" }),
        hook("asks", { event: "issues.opened" }),
      ],
    ),
    false,
  );
  assert.equal(judges?.last?.word, "let a push through");
  assert.equal(judges.lastOn, null);
  assert.equal(asks?.last?.word, "ran");
  assert.deepEqual(asks.lastOn, { type: "issue", id: "4" });
});

void test("a run that failed says what went wrong, not what it logged first, and nothing when it's withheld", () => {
  const why = (message: string | null) =>
    hooksOf(
      listing({ runs: [run(1, "a", { outcome: "threw", message })] }, [
        hook("a", { event: "issues.opened" }),
      ]),
      true,
    )[0]?.last;
  assert.equal(why("threw: no station named")?.why, "no station named");
  assert.equal(
    why("a: looked\na: found one; couldn't comment on #4")?.why,
    "couldn't comment on #4",
  );
  assert.equal(why("timed out after 10 s")?.why, "timed out after 10 s");
  assert.deepEqual(why(null), {
    at: 1000,
    word: "failed",
    trouble: true,
    why: null,
    told: null,
    unseen: null,
    running: false,
    wrote: false,
  });
});

void test("a reader who can't write sees how a run came out and that it started nobody, not its words", () => {
  const last = (over: Partial<Run>, words = false) =>
    hooksOf(
      listing({ runs: [run(1, "a", over)] }, [
        hook("a", { event: "issues.opened" }),
      ]),
      words,
    )[0]?.last;
  // What GET /push-hooks gives such a reader: no message.
  assert.deepEqual(last({ outcome: "threw" }), {
    at: 1000,
    word: "failed",
    trouble: true,
    why: null,
    told: null,
    unseen: null,
    running: false,
    wrote: false,
  });
  assert.deepEqual(last({ startRefused: true }), {
    at: 1000,
    word: "ran",
    trouble: true,
    why: "didn't start its agent",
    told: null,
    unseen: null,
    running: false,
    wrote: false,
  });
  // Whoever could start the agent hears why, writer or not.
  const refusal = { agent: "acme/fixer", why: "it has no budget" };
  for (const words of [false, true])
    assert.equal(
      last(
        { startRefused: true, refusal, message: "didn't start acme/fixer" },
        words,
      )?.why,
      "didn't start acme/fixer: it has no budget",
    );
  // A writer who couldn't start it hears whom it didn't start.
  assert.equal(
    last({ startRefused: true, message: "didn't start acme/fixer" }, true)?.why,
    "didn't start acme/fixer",
  );
});

void test("a start that would be refused now says why, and only on the mod it's about", () => {
  const starts = [
    {
      hook: "triage/a",
      agent: "acme/a",
      checked: true,
      problem: "acme/a has no budget",
    },
    { hook: "triage/b", agent: "acme/b", checked: true, problem: null },
  ];
  const hooks = [
    hook("a", { event: "issues", start: "acme/a" }),
    hook("b", { event: "issues", start: "acme/b" }),
    hook("c", { event: "issues" }),
  ];
  const of = (startProblem: string | null) =>
    hooksOf(
      listing({}, hooks, {
        landed: { by: "ana", pull: null, startProblem, starts },
      }),
      true,
    ).map((m) => m.wontStart?.why ?? null);
  assert.deepEqual(of(null), ["the agent has no budget", null, null]);
  assert.deepEqual(of("landed with a connector"), [
    "landed with a connector",
    "landed with a connector",
    null,
  ]);
});

void test("a start refused last time and now gives one reason, and a run that failed keeps its own", () => {
  const of = (over: Partial<Run>, problem: string | null) =>
    hooksOf(
      listing(
        {
          runs: [
            run(1, "a", {
              startRefused: true,
              refusal: { agent: "acme/a", why: "acme/a has no budget" },
              message: "didn't start acme/a",
              ...over,
            }),
          ],
        },
        [hook("a", { event: "issues", start: "acme/a" })],
        {
          landed: {
            by: "ana",
            pull: null,
            startProblem: null,
            starts: [
              { hook: "triage/a", agent: "acme/a", checked: true, problem },
            ],
          },
        },
      ),
      true,
    )[0];
  // The reason that holds now, once, and the row still says last time went wrong.
  const both = of({}, "acme/a is stopped");
  assert.deepEqual(both?.wontStart, {
    why: "the agent is stopped",
    lastToo: true,
  });
  assert.equal(both.last?.why, null);
  assert.equal(both.last.trouble, true);
  // It could start now: last time's reason stands by itself.
  const past = of({}, null);
  assert.equal(past?.wontStart, null);
  assert.equal(past.last?.why, "didn't start acme/a: acme/a has no budget");
  // Last time failed in its own way, which isn't the agent's.
  const failed = of(
    {
      outcome: "threw",
      startRefused: false,
      refusal: null,
      message: "threw: no station",
    },
    "acme/a's budget is spent",
  );
  assert.deepEqual(failed?.wontStart, {
    why: "the agent's budget is spent",
    lastToo: false,
  });
  assert.equal(failed.last?.why, "no station");
});

void test("what a mod can do names only what it does, and never more than its permissions allow", () => {
  const all = { contents: "write", issues: "write", pull_requests: "write" };
  // What every mod can do is the page's to say, once.
  assert.equal(canOf(all), null);
  assert.equal(canOf({ issues: "write" }), null);
  assert.match(canOf({ pull_requests: "write" }) ?? "", /not issues/);
  for (const none of [{}, { contents: "write" }, { issues: "read" }])
    assert.match(canOf(none) ?? "", /but not comment/);
  // One that only judges pushes has nobody to comment to, so nothing is said to be missing.
  assert.equal(canOf({}, false, true), null);
});

/**
 * What a hook is registered with, each one known to the Mods page. A field that isn't here fails the type
 * check, as a list of what a hook may reach would: then read `canOf`'s sentence and the hook's row again,
 * since they say what a mod can do, and add the field.
 */
const KNOWN: Readonly<Record<keyof Hook, true>> = {
  name: true,
  event: true,
  ref: true,
  paths: true,
  content: true,
  partial: true,
  work: true,
  catches: true,
  from: true,
  start: true,
  schedule: true,
  // #562: a hook that may call githost's API. The page's words for it come with mods-author's side.
  fetch: true,
};

void test("no hook is registered with something the page doesn't know of", () => {
  assert.equal(KNOWN.start, true);
});

void test("a mod that calls githost's API or addresses outside it says so, and what it can do then", () => {
  const mods = hooksOf(
    listing({}, [
      hook("triage", { event: "issues.opened", fetch: ["githost"] }),
      hook("quiet", { event: "issues.opened" }),
      hook("chat", { event: "issues.opened", fetch: ["https"] }),
      hook("both", { event: "issues.opened", fetch: ["githost", "https"] }),
    ]),
    true,
  );
  assert.deepEqual(
    mods.map((m) => m.calls),
    [true, false, false, true],
  );
  assert.deepEqual(
    mods.map((m) => m.outside),
    [false, false, true, true],
  );
  const both = canOf({ issues: "write", pull_requests: "write" }, true);
  assert.equal(
    both,
    "It can also manage issues and pull requests here (open, close, label, assign, ask for reviews), but can't merge or change what anyone wrote.",
  );
  assert.doesNotMatch(canOf({ issues: "write" }, true) ?? "", /reviews/);
  // A file that may write nothing calls for nothing, whatever its hooks say.
  assert.equal(canOf({}, true), canOf({}));
});

void test("a run waiting or running, one that stopped partway, and one that failed after a write", () => {
  const of = (runs: Run[], stopped: Run[] = []) =>
    hooksOf(
      listing({ runs, stopped }, [
        hook("a", { event: "issues.opened", fetch: ["githost"] }),
      ]),
      false,
    )[0];
  assert.deepEqual(of([run(2, "a", { outcome: "running" })])?.last, {
    at: 2000,
    word: "was set off",
    trouble: false,
    why: null,
    told: null,
    unseen: null,
    running: true,
    wrote: false,
  });
  // One that stopped stays on the row after later runs go well.
  const old = run(1, "a", { outcome: "stopped", wrote: true });
  const later = of([run(3, "a"), old], [old]);
  if (later === undefined) throw new Error("no mod");
  assert.deepEqual(later.stopped, { at: 1000, on: null });
  // While it's the last run, the row says so once, and what to look at.
  const subject = { type: "issue", id: "7" } as const;
  const lost = run(1, "a", {
    outcome: "stopped",
    wrote: true,
    message: "stopped partway, after it had asked githost for a change",
    cause: {
      event: "issues.opened",
      subject,
      by: { accountId: 9, login: "ana" },
    },
  });
  const only = hooksOf(
    listing({ runs: [lost], stopped: [lost] }, [
      hook("a", { event: "issues.opened", fetch: ["githost"] }),
    ]),
    true,
  )[0];
  assert.equal(only?.last?.trouble, true);
  assert.equal(only.last.why, null);
  assert.deepEqual(only.stopped, { at: 1000, on: subject });
  assert.equal(later.last?.trouble, false);
  assert.equal(of([run(3, "a")])?.stopped, null);
  // A failure after a write tells everyone it may have changed something, and a writer why too.
  assert.equal(
    of([run(4, "a", { outcome: "threw", wrote: true })])?.last?.why,
    "it may have changed something before it failed",
  );
  const writer = hooksOf(
    listing(
      {
        runs: [
          run(4, "a", {
            outcome: "threw",
            wrote: true,
            message: "threw: githost answered 422.",
          }),
        ],
      },
      [hook("a", { event: "issues.opened", fetch: ["githost"] })],
    ),
    true,
  )[0];
  assert.equal(
    writer?.last?.why,
    "githost answered 422. It may have changed something before it failed",
  );
});

void test("the last push a hook refused stays on the row when later ones go in", () => {
  const refused = run(1, "a", {
    outcome: "refuse",
    message: "tides.bin is 12 MB",
    agent: "acme/tides",
  });
  const of = (runs: Run[], words = true) =>
    hooksOf(
      listing({ runs, refused: [refused] }, [
        hook("a", { event: "pre-receive" }),
      ]),
      words,
    )[0];
  assert.deepEqual(of([run(3, "a"), refused])?.refused, {
    at: 1000,
    told: { to: "acme/tides", words: "tides.bin is 12 MB" },
  });
  // Older than the runs that were read, or told to somebody who isn't told what it said.
  assert.equal(of([run(900, "a")])?.refused?.at, 1000);
  assert.deepEqual(of([run(3, "a")], false)?.refused, { at: 1000, told: null });
  // The last run says it itself.
  assert.equal(of([refused])?.refused, null);
});

void test("a hook that let a push through without seeing all of it says what it missed", () => {
  const passed = run(1, "a", {
    message: `${SAW_PART}the text of video.mov was left out\nchecked 3 files`,
  });
  const last = (words: boolean) =>
    hooksOf(
      listing({ runs: [passed] }, [hook("a", { event: "pre-receive" })]),
      words,
    )[0]?.last;
  assert.equal(last(true)?.unseen, "the text of video.mov was left out");
  assert.equal(last(true)?.trouble, false);
  assert.equal(last(false)?.unseen, null);
});

void test("a push of mods alone is no run of the hooks that let it by", () => {
  const by = run(3, "a", {
    outcome: "skipped",
    message: ONLY_MODS,
  });
  const last = (runs: Run[]) =>
    hooksOf(listing({ runs }, [hook("a", { event: "pre-receive" })]), true)[0]
      ?.last;
  assert.equal(last([by]), null);
  assert.equal(last([by, run(2, "a")])?.word, "let a push through");
  // An admin who skips the hooks on purpose has left them out of one: that's said.
  const skipped = run(4, "a", {
    outcome: "skipped",
    message: "an admin skipped hooks (-o githost.hooks=skip)",
  });
  assert.equal(last([skipped, by])?.trouble, true);
});

void test("a failure stays on the row after later runs go well, until one fails again", () => {
  const broke = run(1, "a", {
    outcome: "threw",
    message: "threw: no table named",
    cause: {
      event: "issues.labeled",
      subject: { type: "issue", id: "8" },
      by: { accountId: 1, login: "ana" },
    },
  });
  const of = (
    runs: Run[],
    words = true,
    failed: Run = broke,
    over: Partial<Hook> = {},
  ) =>
    hooksOf(
      listing({ runs, failed: [failed] }, [
        hook("a", { event: "issues.labeled", ...over }),
      ]),
      words,
    )[0]?.failed;
  assert.deepEqual(of([run(3, "a"), broke]), {
    at: 1000,
    on: { type: "issue", id: "8" },
    why: "no table named",
    wellSince: true,
  });
  // While a later one is going, nothing is said of how it went.
  assert.equal(
    of([run(3, "a", { outcome: "running" }), broke])?.wellSince,
    false,
  );
  // The last run says it itself, whether it's this one or a later failure.
  assert.equal(of([broke]), null);
  assert.equal(of([run(3, "a", { outcome: "timeout" }), broke]), null);
  // A schedule's next run is the same work, so one that went well answers it.
  assert.equal(
    of([run(3, "a"), broke], true, broke, {
      event: "schedule",
      schedule: { every: "day", at: "07:00" },
    }),
    null,
  );
  // Someone who can't write there is told that it failed, never why or on what.
  const { cause: _, ...untold } = broke;
  assert.deepEqual(of([run(3, "a")], false, { ...untold, message: null }), {
    at: 1000,
    on: null,
    why: null,
    wellSince: true,
  });
  assert.equal(
    of([run(3, "a")], false, {
      ...untold,
      outcome: "pass",
      message: null,
      startRefused: true,
    })?.why,
    "didn't start its agent",
  );
});

void test("a secret is named where a mod writes its placeholder, not where a comment says its name", () => {
  const source = [
    "// CHAT_TOKEN goes to the chat",
    'const a = "Bearer ${{ secrets.CHAT_TOKEN }}";',
    'const b = "${{secrets.CHAT_TOKEN}} ${{ secrets.OTHER }}";',
    'const c = "${{ secrets.CHAT_TOKEN_OLD }} ${{ secrets.chat_token }}";',
  ].join("\n");
  assert.deepEqual(linesNaming(source, "CHAT_TOKEN"), [2, 3]);
  assert.deepEqual(linesNaming(source, "OTHER"), [3]);
  assert.deepEqual(linesNaming(source, "GONE"), []);
});

void test("a mod's page puts the reader's own latest refusal first, and the rest after it", () => {
  const push = (seq: number, agent: string, message: string | null): Run =>
    run(seq, "keep", {
      agent,
      ref: agent === "" ? "" : "refs/heads/main",
      event: "pre-receive",
      outcome: "refuse",
      message,
    });
  const latest = [
    push(9, "acme/lead", "too large: b"),
    push(8, "mara", "too large: a"),
    push(7, "mara", "too large: old"),
  ];
  const r = refusedOf({ latest, count: 1200, more: false, since: 5 }, "Mara");
  assert.deepEqual(r.yours, {
    at: 8000,
    by: "mara",
    to: "main",
    words: "too large: a",
  });
  assert.deepEqual(
    r.others.map((x) => x.words),
    ["too large: b", "too large: old"],
  );
  assert.equal(r.many, "1,200 pushes");
  assert.equal(r.onlyYours, false);
  assert.equal(
    refusedOf(
      {
        latest: latest.filter((x) => x.agent === "mara").slice(0, 1),
        count: 1,
        more: false,
        since: 5,
      },
      "mara",
    ).onlyYours,
    true,
  );
  // Nobody else's is called the reader's, and one who isn't told has none of their own.
  assert.equal(
    refusedOf({ latest, count: 1000, more: true, since: 5 }, "ines").yours,
    null,
  );
  assert.equal(
    refusedOf({ latest, count: 1000, more: true, since: 5 }, undefined).many,
    "more than 1,000 pushes",
  );
  const unsaid = [push(9, "", null)];
  const stranger = refusedOf(
    { latest: unsaid, count: 1, more: false, since: 5 },
    "mara",
  );
  assert.deepEqual(stranger.yours, null);
  assert.deepEqual(stranger.others, [
    { at: 9000, by: null, to: null, words: null },
  ]);
  assert.equal(stranger.many, "1 push");
  assert.equal(stranger.onlyYours, false);
});
