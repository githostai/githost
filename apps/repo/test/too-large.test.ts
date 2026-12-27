// What's said of a repository's size (src/repo/too-large.ts): near the limit once, past it every time.
import { LARGEST_ENGINE_DISK } from "@githost/engine/contract";
import { expect, it } from "vitest";
import {
  importRefusal,
  LARGEST_REPOSITORY,
  NEARLY,
  sizeLines,
} from "../src/repo/too-large.ts";

it("says a push is near the limit once, and past it each time", () => {
  expect(sizeLines(1, NEARLY)).toEqual([]);
  expect(sizeLines(NEARLY, NEARLY + 1).join(" ")).toMatch(/^This repository/);
  expect(sizeLines(NEARLY + 1, NEARLY + 2)).toEqual([]);
  expect(sizeLines(NEARLY + 1, LARGEST_REPOSITORY)).toEqual([]);
  for (const before of [LARGEST_REPOSITORY, LARGEST_REPOSITORY + 5])
    expect(sizeLines(before, before + 1)[0]).toMatch(
      /has 15\.1 GB of git history, more than the 15 GB/,
    );
});

it("takes an import up to the limit", () => {
  expect(importRefusal(0, LARGEST_REPOSITORY)).toBeUndefined();
  expect(importRefusal(1, LARGEST_REPOSITORY)).toMatch(/already has 1 kB/);
});

it("leaves the largest engine room for a merge's output beside it", () => {
  expect(LARGEST_REPOSITORY + 4 * 2 ** 30).toBeLessThan(LARGEST_ENGINE_DISK);
});
