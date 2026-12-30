// A setup file: a test whose calls auth or repo would refuse fails, and says which (judged.ts).
import { afterEach, expect } from "vitest";
import { takeWrong } from "./judged.ts";

afterEach(() => {
  expect(takeWrong(), "calls the real service refuses").toEqual([]);
});
