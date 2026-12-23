import { deepStrictEqual, strictEqual } from "node:assert";
import { test } from "node:test";
import {
  sessionFailedTurnOf,
  sessionFailedTurnOfRow,
} from "../src/session-failed-turn.ts";

const why =
  "its last turn failed: The model refused its last turn, and would refuse it again.";

void test("a failed turn keeps its cause and time, and says why in githost's words alone", () => {
  const said = { cause: "turn-refused", why, at: 5_000 };
  deepStrictEqual(sessionFailedTurnOf({ ...said, text: "more" }), said);
  // A runner is a program on somebody's computer: its own words go no further.
  strictEqual(
    sessionFailedTurnOf({ ...said, why: "its last turn failed: a secret" })
      ?.why,
    "its last turn failed: Claude's API refused the turn",
  );
  // From a runner newer than githost: it failed all the same.
  strictEqual(
    sessionFailedTurnOf({ ...said, cause: "something-new" })?.cause,
    "turn-refused",
  );
  for (const none of [
    undefined,
    null,
    "failed",
    {},
    { ...said, at: 0 },
    { ...said, why: "stopped" },
  ])
    strictEqual(sessionFailedTurnOf(none), undefined);
});

void test("a row's reads back, and nothing for none", () => {
  strictEqual(sessionFailedTurnOfRow(null), null);
  strictEqual(sessionFailedTurnOfRow("{}"), null);
  const said = { cause: "no-model", why, at: 7 } as const;
  deepStrictEqual(sessionFailedTurnOfRow(JSON.stringify(said)), said);
});
