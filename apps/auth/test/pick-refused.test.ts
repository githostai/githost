// What a start that has nowhere to go is told (src/runner/pick-refused.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { refused } from "../src/runner/pick-refused.ts";

const none = { picked: false, why: "none" } as const;

void test("a start in a codespace that's shut is told why (githost#851)", () => {
  const said = (shut: "access-ended" | "locked") =>
    refused(
      { picked: false, why: "shut", name: "harbor", shut },
      "mona/child",
      "mona",
      "harbor",
    );
  assert.equal(said("locked").type, "codespace-shut");
  assert.match(
    said("locked").message,
    /signed out everywhere.*Put harbor back/,
  );
  assert.match(
    said("access-ended").message,
    /^Your access to the repository of harbor ended/,
  );
});

void test("an agent with nowhere to start another is told whom to ask, and for what", () => {
  assert.equal(
    refused(none, "mona/child", "mona/lead", null).message,
    "There's nowhere to run mona/child: its owner has no computer, and nobody has chosen githost for it. " +
      "Whoever mona/lead answers to can choose that on mona/lead's page, and the agents mona/lead starts run there too",
  );
});

void test("a person with nowhere to start one is told what to set up", () => {
  assert.equal(
    refused(none, "mona/child", "mona", null).message,
    "mona/child needs a way to use Claude before it can start. That can be your own computer, a codespace where you sign in to " +
      "Claude, or an Anthropic API key. Start, on mona/child's page, opens each",
  );
  // An organization's agent works in nobody's own codespace.
  assert.equal(
    refused(none, "acme/child", "mona", null).message,
    "acme/child needs a way to use Claude before it can start. That can be a computer of acme's, or an Anthropic API key that " +
      "acme keeps for its agents",
  );
});
