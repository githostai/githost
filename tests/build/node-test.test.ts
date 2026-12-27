// A package whose tests run under `node --test` says its time limit too (scripts/node-test.ts).
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { NODE_TEST } from "../../scripts/node-test.ts";

const ROOT = resolve(import.meta.dirname, "../..");

void it("every package's node --test has the time limit, and ends once its tests have", () => {
  const wants = `node ${NODE_TEST.join(" ")}`;
  let seen = 0;
  for (const file of globSync("{apps,packages}/*/package.json", {
    cwd: ROOT,
  })) {
    const { scripts } = JSON.parse(readFileSync(join(ROOT, file), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const script = scripts?.test ?? "";
    if (!script.includes("node --test")) continue;
    seen++;
    assert.ok(
      script.includes(wants),
      `${file}: its test script runs "node --test" without the time limit. Write "${wants}" (scripts/node-test.ts says why).`,
    );
  }
  assert.ok(seen > 0, "no package runs node --test");
});
