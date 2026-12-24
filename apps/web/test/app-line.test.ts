import assert from "node:assert/strict";
import { test } from "node:test";
import { appLine } from "../src/lib/account/app-line.ts";

const held = (
  running: boolean,
  ...apps: { port: number; program: string | null }[]
) => ({ session: "s2", running, apps, at: 5 });
const vite = { port: 5173, program: "node vite" };
const opens = { computer: null, opens: true };

void test("an app it has running is told by its port", () => {
  assert.deepEqual(appLine(held(true, vite), "s2", opens), {
    line: "It has an app running on port 5173.",
    act: "See it",
    ask: null,
  });
  assert.equal(
    appLine(held(true, vite, { port: 8000, program: null }), "s2", opens)?.line,
    "It has 2 apps running, on ports 5173 and 8000.",
  );
});

void test("one that stopped as it went to sleep says so, where it can be started again", () => {
  assert.deepEqual(appLine(held(false, vite), "s2", opens), {
    line: "Its app stopped after it had rested for a while.",
    act: "Start it again",
    ask: "Please start your app on port 5173 (node vite) again. It stopped when you went to sleep.",
  });
  assert.equal(
    appLine(held(false, vite), "s2", { computer: "studio", opens: false }),
    null,
  );
});

void test("on a person's own computer, its address there", () => {
  assert.deepEqual(
    appLine(held(true, vite), "s2", { computer: "studio", opens: false }),
    {
      line: "It has an app running on studio. In a browser there, open localhost:5173.",
      act: null,
      ask: null,
    },
  );
});

void test("nothing is said of none, of another session's, or to somebody who can't open it", () => {
  assert.equal(appLine(null, "s2", opens), null);
  assert.equal(appLine(held(true), "s2", opens), null);
  assert.equal(appLine(held(true, vite), "s3", opens), null);
  assert.equal(appLine(held(true, vite), undefined, opens), null);
  assert.equal(
    appLine(held(true, vite), "s2", { computer: null, opens: false }),
    null,
  );
});
