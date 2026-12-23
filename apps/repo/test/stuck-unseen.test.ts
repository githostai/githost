// The kinds of step the administrators' page says can't be seen to be stuck yet (lib's stuck-unseen.ts): each
// is one that must not be lost, under the word its policy has, and there are no more than there were.
import { UNSEEN } from "@githost/lib/stuck-unseen";
import type * as Queue from "@githost/lib/queue";
import { expect, it } from "vitest";
import * as RepoMessages from "../src/repo/repo-messages.ts";

const POLICIES: Readonly<Record<string, Queue.TypePolicy>> =
  RepoMessages.policies;

it("names steps that must not be lost, by their policies' own words", () => {
  expect(
    UNSEEN.map(({ step }) => ({ step, means: POLICIES[step]?.ifStuck })),
  ).toEqual(UNSEEN);
});

it("only shrinks", () => {
  expect(UNSEEN.length).toBeLessThanOrEqual(1);
});
