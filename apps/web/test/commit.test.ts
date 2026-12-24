import assert from "node:assert/strict";
import { test } from "node:test";
import { lines, outcome, whoseCommits } from "../src/lib/workspace/commit.ts";

void test("an answer's lines come whole however it's cut up, letters of more than one byte too", async () => {
  const bytes = new TextEncoder().encode('{"said":"é✓"}\n{"done":1}\nrest');
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(c) {
      for (const b of bytes) c.enqueue(new Uint8Array([b]));
      c.close();
    },
  });
  const got: string[] = [];
  for await (const line of lines(body)) got.push(line);
  assert.deepEqual(got, ['{"said":"é✓"}', '{"done":1}', "rest"]);
});

void test("a commit that was made is never said not to have been", () => {
  for (const why of ["behind", "refused", "push", "no-remote", "detached"]) {
    const { text, good } = outcome({ commit: "a1", pushed: false, why }, "b");
    assert.match(text, /^Committed, but not pushed/);
    assert.equal(good, false);
  }
  assert.equal(
    outcome({ commit: "a1", pushed: false, why: "agents-machine" }, "b").text,
    "Committed on b.",
  );
  assert.equal(
    outcome({ commit: null, pushed: true, why: null }, "b").text,
    "Pushed to b.",
  );
});

void test("a push from an agent's folder says whose commits go with yours", () => {
  const by = (...names: string[]) => names.map((name) => ({ by: name }));
  const said = (...names: string[]) =>
    whoseCommits(by(...names), "mara", "harbor");
  assert.equal(
    said("mara", "mara/harbor", "harbor"),
    "1 of yours, 2 of harbor's",
  );
  assert.equal(said("mara"), "1 of yours");
  assert.equal(said("harbor", "theo"), "1 of harbor's, 1 of somebody else's");
  assert.equal(whoseCommits([{ by: undefined }], "mara", "harbor"), undefined);
});

void test("a push from a folder that changed meanwhile says to look again", () => {
  const { text, good } = outcome(
    { commit: null, pushed: false, why: "moved" },
    "b",
  );
  assert.equal(good, false);
  assert.match(text, /^Not pushed: this folder has changed since/);
});
