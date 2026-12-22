import { deepStrictEqual, ok, throws } from "node:assert/strict";
import { describe, it } from "node:test";
import { WORKERS } from "../../config/workers.ts";
import { mixes } from "./mixes.ts";

const CLASSES = WORKERS.flatMap((w) => w.defines);

void describe("the upgrade test's mixes of older and newer objects", () => {
  void it("has each class older while each other one is newer", () => {
    const runs = mixes(CLASSES);
    const missed = CLASSES.flatMap((older) =>
      CLASSES.filter(
        (newer) =>
          newer !== older &&
          !runs.some((old) => old.has(older) && !old.has(newer)),
      ).map((newer) => `${older} older, ${newer} newer`),
    );
    deepStrictEqual(missed, []);
  });

  void it("has some of each version in every run", () => {
    for (const old of mixes(CLASSES))
      ok(old.size > 0 && old.size < CLASSES.length, [...old].join(", "));
  });

  void it("refuses more classes than its runs cover", () => {
    const many = Array.from({ length: 21 }, (_, n) => `C${String(n)}`);
    throws(() => mixes(many), /raise RUNS/);
  });
});
