// A setup file: a test whose calls repo would refuse fails, and says which (judged.ts).
import { afterEach, expect } from "vitest";
import { takeWrong } from "./judged.ts";

afterEach(() => {
  expect(takeWrong(), "calls to repo that repo doesn't answer").toEqual([]);
});
