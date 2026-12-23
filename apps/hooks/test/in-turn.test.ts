// No local runtime holds a request to Cloudflare's four Dynamic Workers at once: this does.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AT_ONCE, inTurn } from "../src/in-turn.ts";
import { JUDGES_MAX } from "../src/types.ts";

void it("runs the mods that judge a push four at a time, each answer in its mod's place", async () => {
  const mods = Array.from({ length: JUDGES_MAX }, (_, i) => i);
  let going = 0;
  let most = 0;
  const answers = await inTurn(mods, async (i) => {
    going++;
    most = Math.max(most, going);
    await sleep(i % 2 === 0 ? 5 : 1);
    going--;
    return `mod ${String(i)}`;
  });
  deepStrictEqual(
    answers,
    mods.map((i) => `mod ${String(i)}`),
  );
  strictEqual(most, AT_ONCE);
  strictEqual(AT_ONCE, 4);
});
