// A repository's mods in words (githost#574): each fact is githost's registration's, the sentence is its
// author's comment, and one mod never gets another's.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Listing } from "@githost/repo/pushhooks";
import {
  canOf,
  linesNaming,
  modsOf,
  saidOf,
  scheduledOf,
  whenOf,
} from "../src/lib/repo/mods-words.ts";

type Hook = NonNullable<Listing["registration"]>["hooks"][number];
type Run = Listing["runs"][number];

const hook = (name: string, over: Partial<Hook>): Hook => ({
  module: "register.ts",
  name,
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
  hook: name,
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
const listing = (over: Partial<Listing>, hooks: Hook[]): Listing => ({
  registration: { tree: "t", bundle: "b", hooks, permissions: null },
  permissions: { issues: "write" },
  landed: { by: "ana", pull: null, startProblem: null, starts: [] },
  stopped: [],
  failed: [],
  registering: { count: 0, limit: 100, resets: 0 },
  schedules: [],
  runs: [],
  limit: 100,
  ...over,
});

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

void test("what sets a mod off, in words", () => {
  const w = (over: Partial<Hook>) => whenOf(hook("x", over));
  // No day or hour: register.ts gives them in UTC, where a Monday is some readers' Sunday.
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
    "after a push to main that changes migrations/**",
  );
  // `**` is every path, so it narrows nothing, even beside another.
  assert.equal(
    w({ event: "pre-receive", paths: ["**", "docs/**"] }),
    "before a push lands",
  );
  // An event with no words here still says itself.
  assert.equal(
    w({ event: "provenance.session_attached" }),
    "on provenance session attached",
  );
});

void test("a schedule carries when it next runs, soonest first, and its last run", () => {
  const every = { every: "day", at: "07:00" } as const;
  const { mods } = modsOf(
    listing(
      {
        schedules: [
          { hook: "late", ...every, next: 900, last: null },
          {
            hook: "soon",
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
    [],
    null,
    true,
  );
  assert.deepEqual(
    scheduledOf(mods).map((m) => [m.name, m.next]),
    [
      ["soon", 500],
      ["late", 900],
    ],
  );
  assert.deepEqual(scheduledOf(mods)[0]?.last, {
    at: 4000,
    word: "was skipped",
    trouble: true,
    why: "didn't run: ana is suspended",
    running: false,
    wrote: false,
  });
});

void test("a run that passed but started nobody says so, and a push's hook never reached has no run", () => {
  const { mods } = modsOf(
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
    [],
    null,
    true,
  );
  assert.deepEqual(mods[0]?.last, {
    at: 3000,
    word: "ran",
    trouble: true,
    why: "didn't start acme/fixer: it has no budget",
    running: false,
    wrote: false,
  });
  // A refusal is the hook doing its job.
  assert.deepEqual(mods[1]?.last, {
    at: 1000,
    word: "refused a push",
    trouble: false,
    why: null,
    running: false,
    wrote: false,
  });
});

void test("a run that failed says what went wrong, not what it logged first, and nothing when it's withheld", () => {
  const why = (message: string | null) =>
    modsOf(
      listing({ runs: [run(1, "a", { outcome: "threw", message })] }, [
        hook("a", { event: "issues.opened" }),
      ]),
      [],
      null,
      true,
    ).mods[0]?.last;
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
    running: false,
    wrote: false,
  });
});

void test("a reader who can't write sees how a run came out and that it started nobody, not its words", () => {
  const last = (over: Partial<Run>, words = false) =>
    modsOf(
      listing({ runs: [run(1, "a", over)] }, [
        hook("a", { event: "issues.opened" }),
      ]),
      [],
      null,
      words,
    ).mods[0]?.last;
  // What GET /push-hooks gives such a reader: no message.
  assert.deepEqual(last({ outcome: "threw" }), {
    at: 1000,
    word: "failed",
    trouble: true,
    why: null,
    running: false,
    wrote: false,
  });
  assert.deepEqual(last({ startRefused: true }), {
    at: 1000,
    word: "ran",
    trouble: true,
    why: "didn't start its agent",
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
      hook: "a",
      agent: "acme/a",
      checked: true,
      problem: "acme/a has no budget",
    },
    { hook: "b", agent: "acme/b", checked: true, problem: null },
  ];
  const hooks = [
    hook("a", { event: "issues", start: "acme/a" }),
    hook("b", { event: "issues", start: "acme/b" }),
    hook("c", { event: "issues" }),
  ];
  const of = (startProblem: string | null) =>
    modsOf(
      listing(
        { landed: { by: "ana", pull: null, startProblem, starts } },
        hooks,
      ),
      [],
      null,
      true,
    ).mods.map((m) => m.wontStart?.why ?? null);
  assert.deepEqual(of(null), ["the agent has no budget", null, null]);
  assert.deepEqual(of("landed with a connector"), [
    "landed with a connector",
    "landed with a connector",
    null,
  ]);
});

void test("a start refused last time and now gives one reason, and a run that failed keeps its own", () => {
  const of = (over: Partial<Run>, problem: string | null) =>
    modsOf(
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
          landed: {
            by: "ana",
            pull: null,
            startProblem: null,
            starts: [{ hook: "a", agent: "acme/a", checked: true, problem }],
          },
        },
        [hook("a", { event: "issues", start: "acme/a" })],
      ),
      [],
      null,
      true,
    ).mods[0];
  // The reason that holds now, once, and the row still says last time went wrong.
  const both = of({}, "acme/a is stopped");
  assert.deepEqual(both?.wontStart, {
    why: "the agent is stopped",
    lastToo: true,
  });
  assert.equal(both.last?.why, null);
  assert.equal(both.last?.trouble, true);
  // It could start now: last time's reason stands by itself.
  const past = of({}, null);
  assert.equal(past?.wontStart, null);
  assert.equal(past?.last?.why, "didn't start acme/a: acme/a has no budget");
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

void test("what a repository's mods can do names only what they do, and never more than register.ts allows", () => {
  const all = { contents: "write", issues: "write", pull_requests: "write" };
  assert.match(canOf(all), /comment on issues and pull requests/);
  assert.doesNotMatch(canOf(all), /contents|code/);
  assert.match(canOf({ issues: "write" }), /comment on issues and pull/);
  assert.match(canOf({ pull_requests: "write" }), /comment on pull requests/);
  for (const none of [{}, { contents: "write" }, { issues: "read" }])
    assert.match(canOf(none), /can't comment/);
});

/**
 * What a hook is registered with, each one known to the Mods page. A field that isn't here fails the type
 * check, as a list of what a hook may reach would: then read `canOf`'s sentence and the hook's row again,
 * since they say what a mod can do, and add the field.
 */
const KNOWN: Readonly<Record<keyof Hook, true>> = {
  module: true,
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
  const { mods } = modsOf(
    listing({}, [
      hook("triage", { event: "issues.opened", fetch: ["githost"] }),
      hook("quiet", { event: "issues.opened" }),
      hook("chat", { event: "issues.opened", fetch: ["https"] }),
      hook("both", { event: "issues.opened", fetch: ["githost", "https"] }),
    ]),
    [],
    null,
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
    "It can comment on issues and pull requests here, and notify people. A mod that calls its API can also manage issues and pull requests here (open, close, label, assign, ask for reviews), but can't merge or change what anyone wrote.",
  );
  assert.match(both, /ask for reviews/);
  assert.match(both, /can't merge/);
  assert.doesNotMatch(canOf({ issues: "write" }, true), /reviews/);
  // A file that may write nothing calls for nothing, whatever its hooks say.
  assert.match(canOf({}, true), /can't comment/);
});

void test("a run waiting or running, one that stopped partway, and one that failed after a write", () => {
  const of = (runs: Run[], stopped: Run[] = []) =>
    modsOf(
      listing({ runs, stopped }, [
        hook("a", { event: "issues.opened", fetch: ["githost"] }),
      ]),
      [],
      null,
      false,
    ).mods[0];
  assert.deepEqual(of([run(2, "a", { outcome: "running" })])?.last, {
    at: 2000,
    word: "was set off",
    trouble: false,
    why: null,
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
  const only = modsOf(
    listing({ runs: [lost], stopped: [lost] }, [
      hook("a", { event: "issues.opened", fetch: ["githost"] }),
    ]),
    [],
    null,
    true,
  ).mods[0];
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
  const writer = modsOf(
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
    [],
    null,
    true,
  ).mods[0];
  assert.equal(
    writer?.last?.why,
    "githost answered 422. It may have changed something before it failed",
  );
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
    modsOf(
      listing({ runs, failed: [failed] }, [
        hook("a", { event: "issues.labeled", ...over }),
      ]),
      [],
      null,
      words,
    ).mods[0]?.failed;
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

void test("a secret is named where register.ts writes its placeholder, not where a comment says its name", () => {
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
