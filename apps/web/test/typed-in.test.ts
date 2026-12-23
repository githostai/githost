// What's typed in a terminal goes in while it's fresh, once and in order, or not at all (githost/program#474).
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  HOLD_MS,
  QUIET_MOST_MS,
  QUIET_MS,
  type Typed,
  typedIn,
} from "../src/lib/typed-in.ts";

/**
 * A page, and a machine that takes and refuses as githostd's `Typing` does. Its clock is an hour and more off the
 * page's, and what each sends the other is on its way until the test delivers it.
 */
const world = (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 50_000_000 });
  const clock = () => Date.now() - 4_000_000;
  const told: Typed[] = [];
  let toMachine: (Uint8Array | number)[] = [];
  let toPage: { took: number; now: number; refused: boolean }[] = [];
  let ran = "";
  let took = 0;
  let knowing: number | undefined;
  let refused = false;
  let up: { due: number; said: Uint8Array | number }[] = [];
  let down: { due: number; said: (typeof toPage)[number] }[] = [];
  const page = typedIn({
    send: (bytes) => toMachine.push(bytes),
    knowing: (now) => toMachine.push(now),
    told: (now) => told.push(now),
  });
  const reads = () => {
    for (const said of toMachine) {
      if (typeof said === "number") {
        if (said !== knowing) refused = false;
        knowing = said;
      } else if (!refused) {
        refused = knowing !== undefined && clock() - knowing > HOLD_MS;
        if (!refused) {
          ran += new TextDecoder().decode(said);
          took += said.length;
        }
        if (knowing !== undefined) toPage.push({ took, now: clock(), refused });
      }
    }
    toMachine = [];
  };
  const answers = () => {
    const said = toPage;
    toPage = [];
    for (const one of said) {
      page.heard();
      page.took(one);
    }
  };
  return {
    page,
    told,
    clock,
    ran: () => ran,
    reads,
    answers,
    /** Everything on its way arrives, both ways, until nothing is. */
    settles: () => {
      while (toMachine.length > 0 || toPage.length > 0) {
        reads();
        answers();
      }
    },
    passes: (ms: number) => t.mock.timers.tick(ms),
    /** Time passes on a connection where everything arrives `each` ms after it's sent, both ways. */
    flows: (ms: number, each: number) => {
      const step = 10;
      for (let gone = 0; gone < ms; gone += step) {
        t.mock.timers.tick(step);
        const due = Date.now() + each;
        up.push(...toMachine.map((said) => ({ due, said })));
        toMachine = up
          .filter((one) => one.due <= Date.now())
          .map((one) => one.said);
        up = up.filter((one) => one.due > Date.now());
        const waiting = toPage;
        toPage = [];
        reads();
        down.push(...[...waiting, ...toPage].map((said) => ({ due, said })));
        toPage = down
          .filter((one) => one.due <= Date.now())
          .map((one) => one.said);
        down = down.filter((one) => one.due > Date.now());
        answers();
      }
    },
  };
};

void test("what's typed before it opens goes in whole, ahead of what comes after", (t) => {
  const { page, told, clock, ran, settles, passes } = world(t);
  for (const key of "echo ") page.typed(key);
  passes(HOLD_MS - 1);
  page.opened(clock());
  page.typed("hi\r");
  settles();
  assert.equal(ran(), "echo hi\r");
  passes(HOLD_MS * 2);
  assert.deepEqual(told, ["waits", "none"]);
});

void test("the first word after a pause goes in once and in order, however the answers fall", (t) => {
  const { page, told, clock, ran, reads, settles, passes } = world(t);
  page.opened(clock());
  passes(3_600_000);
  // Keys go out before the refusal of the first is back, and more while the second try is on its way.
  for (const key of "git ") page.typed(key);
  reads();
  page.typed("sta");
  reads();
  page.typed("tus");
  settles();
  page.typed(" -s é\r");
  settles();
  assert.equal(ran(), "git status -s é\r");
  passes(HOLD_MS * 2);
  assert.deepEqual(told, []);
});

void test("on a slow connection each key still goes in once, and nothing is said", (t) => {
  const { page, told, clock, ran, reads, settles, passes } = world(t);
  page.opened(clock());
  passes(60_000);
  for (const key of "make test") {
    page.typed(key);
    passes(150);
    reads();
  }
  settles();
  assert.equal(ran(), "make test");
  assert.deepEqual(told, []);
});

void test("a line that passes ten seconds halfway goes in as it was typed", (t) => {
  const line = "echo one >> two; echo three\r";
  // On a quick connection and on slow ones, after each pause around the machine's limit.
  for (const each of [50, 200, 500, 1_500])
    for (let pause = HOLD_MS - 5_000; pause <= HOLD_MS + 500; pause += 50) {
      const { page, clock, ran, flows } = world(t);
      page.opened(clock());
      page.typed("a");
      flows(pause, each);
      for (const key of line) {
        page.typed(key);
        flows(60, each);
      }
      flows(6 * each + 100, each);
      assert.equal(
        ran(),
        `a${line}`,
        `${String(each)} ms, ${String(pause)} ms`,
      );
      page.stop();
      t.mock.timers.reset();
    }
});

void test("a connection slower than the page expects is said once, then waited for", (t) => {
  const { page, told, clock, ran, reads, answers, settles, passes } = world(t);
  page.opened(clock());
  for (const key of "abc") {
    page.typed(key);
    passes(QUIET_MS);
    reads();
    passes(500);
    answers();
  }
  assert.equal(ran(), "abc");
  assert.deepEqual(told, ["waits", "none"]);
  // One that then goes quiet is still said, well before what's typed is given up.
  page.typed("d");
  passes(QUIET_MOST_MS);
  assert.deepEqual(told, ["waits", "none", "waits"]);
  // Quick again, it's told as soon as it was at first.
  settles();
  page.typed("e");
  settles();
  page.typed("f");
  passes(QUIET_MS);
  assert.deepEqual(told.slice(3), ["none", "waits"]);
});

void test("it's settled only once every key is answered and nothing is left to say", (t) => {
  const { page, clock, settles, passes } = world(t);
  assert.equal(page.settled(), true);
  page.opened(clock());
  page.typed("a");
  assert.equal(page.settled(), false);
  settles();
  assert.equal(page.settled(), true);
  page.typed("b");
  passes(HOLD_MS);
  assert.equal(page.settled(), false);
  settles();
  page.typed("c");
  page.dropped();
  assert.equal(page.settled(), false);
  page.again();
  assert.equal(page.settled(), true);
});

void test("a slow opening isn't taken for a slow connection", (t) => {
  const { page, told, clock, settles, passes } = world(t);
  page.typed("a");
  passes(HOLD_MS - 1);
  page.opened(clock());
  settles();
  page.typed("b");
  passes(QUIET_MS);
  assert.deepEqual(told, ["waits", "none", "waits"]);
});

void test("a computer that sleeps runs nothing typed meanwhile, and the page says it waits, then that it's gone", (t) => {
  const { page, told, clock, ran, settles, passes } = world(t);
  page.opened(clock());
  page.typed("ls\r");
  settles();
  page.typed("rm -r build");
  passes(QUIET_MS);
  assert.deepEqual(told, ["waits"]);
  passes(HOLD_MS);
  assert.deepEqual(told, ["waits", "unsent"]);
  page.typed("/old\r");
  passes(150_000);
  settles();
  assert.equal(ran(), "ls\r");
  assert.equal(told.at(-1), "unsent");
  page.again();
  page.typed("ls\r");
  settles();
  assert.equal(ran(), "ls\rls\r");
  assert.equal(told.at(-1), "none");
});

void test("typing again while it's still silent sends only what came after", (t) => {
  const { page, clock, ran, settles, passes } = world(t);
  page.opened(clock());
  passes(60_000);
  page.typed("old\r");
  passes(HOLD_MS);
  page.again();
  page.typed("new\r");
  passes(1_000);
  settles();
  assert.equal(ran(), "new\r");
});

void test("what it took before going quiet isn't called lost once it says so", (t) => {
  const { page, told, clock, reads, settles, passes } = world(t);
  page.opened(clock());
  page.typed("ls\r");
  reads();
  passes(HOLD_MS);
  assert.equal(told.at(-1), "unsent");
  settles();
  assert.equal(told.at(-1), "none");
});

void test("a drop before the answer is said, and never sent again", (t) => {
  const { page, told, clock, ran, settles } = world(t);
  page.opened(clock());
  page.typed("ls\r");
  settles();
  page.dropped();
  assert.deepEqual(told, []);
  page.opened(clock());
  page.typed("make\r");
  page.dropped();
  assert.deepEqual(told, ["unsure"]);
  page.again();
  page.typed("w\r");
  assert.equal(told.at(-1), "waits");
  assert.equal(ran(), "ls\r");
});

void test("a githostd that gives no time takes everything as it comes", (t) => {
  const { page, told, ran, settles, passes } = world(t);
  page.typed("a");
  page.opened(undefined);
  passes(60_000);
  page.typed("b");
  settles();
  passes(60_000);
  assert.equal(ran(), "ab");
  assert.deepEqual(told, ["waits", "none"]);
});

void test("a terminal that ended keeps nothing for another", (t) => {
  const { page, told, clock, ran, settles, passes } = world(t);
  page.typed("ls");
  page.stop();
  page.opened(clock());
  settles();
  passes(HOLD_MS);
  assert.equal(ran(), "");
  assert.deepEqual(told, ["waits", "none"]);
});
