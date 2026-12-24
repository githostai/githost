// What a client answers when the object it asked is still on the version before this one, as some are for a few
// minutes after a deploy (githost#931).

import { describe, expect, it } from "vitest";
import * as MergeClient from "../src/merge/merge-client.ts";
import * as RepoClient from "../src/repo/repo-client.ts";

/** An object that answers every call with `answer`. */
const answering = (answer: unknown) => ({
  getByName: () => ({ fetch: () => Promise.resolve(Response.json(answer)) }),
});

describe("a repository on the version before", () => {
  it("doesn't say whose rule a merge would go past (githost#1047)", async () => {
    const read = (answer: unknown) =>
      MergeClient.readMergeBox(
        { RepoDomain: answering(answer), token: undefined },
        1,
        2,
      );
    const box = (skip: object) => ({
      gate: { canMerge: true, bypassed: [{ rule: "reviews", ...skip }] },
    });
    expect(await read(box({}))).toEqual(box({ patterns: [] }));
    const said = box({ patterns: ["refs/heads/main"] });
    expect(await read(said)).toEqual(said);
  });
});

describe("a repository's branch rules, from one on the version before", () => {
  it("leave nothing out, as none could there (githost#1047)", async () => {
    const view = await RepoClient.get(
      {
        RepoDomain: answering({
          repo: { repoId: 1 },
          protectedRefs: ["refs/heads/main"],
        }),
        token: undefined,
      },
      1,
    );
    expect(view.protects).toEqual([
      { pattern: "refs/heads/main", exclude: [] },
    ]);
  });
});
