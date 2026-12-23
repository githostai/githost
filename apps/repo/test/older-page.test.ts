// The minutes after a deploy: a repository's object still on release 57's code answers a page without
// what's new since the reader left off, what's pinned, whether they may pin, and which agents are quiet
// (ARCHITECTURE.md, "Old and new code side by side"). Each client reads those as nothing.
import type { DomainStub } from "@githost/lib/domain-fetch";
import { expect, it } from "vitest";
import * as IssuesClient from "../src/issues/issues-client.ts";
import * as PullsClient from "../src/pulls/pulls-client.ts";

const NO = { allowed: false, reason: "Sign in to comment.", hint: null };
const viewer = {
  account: null,
  role: null,
  can: { comment: NO, edit: NO, close: NO, triage: NO, lock: NO, react: NO },
  reactions: [],
  subscription: null,
};
const NO_PIN = { allowed: false, reason: null, hint: null };

/** A repository's object that gives `answer` to every call. */
const answering = (answer: unknown): IssuesClient.CollabAccess => ({
  RepoDomain: {
    getByName: (): DomainStub => ({
      fetch: () => Promise.resolve(Response.json(answer)),
    }),
  },
  token: "seal",
});

it("an older object's issue page has nothing new, nothing pinned, no pinning and nobody quiet", async () => {
  const page = await IssuesClient.page(answering({ viewer }), 1, 1);
  expect(page).toEqual({
    viewer: { ...viewer, can: { ...viewer.can, pin: NO_PIN } },
    fresh: null,
    pinned: [],
    quiet: [],
  });
});

it("an older object's pull request page has none of them either, nor new comments on lines", async () => {
  const pull = { merge: NO };
  const page = await PullsClient.page(
    answering({ viewer: { ...viewer, pull } }),
    1,
    1,
  );
  expect(page).toEqual({
    viewer: { ...viewer, pull, can: { ...viewer.can, pin: NO_PIN } },
    fresh: null,
    pinned: [],
    freshLines: 0,
  });
});

it("an older object's list of issues says nobody is quiet", async () => {
  const list = await IssuesClient.list(
    answering({ items: [], next: null }),
    1,
    {},
  );
  expect(list).toEqual({ items: [], next: null, quiet: [] });
});

it("a current object's answer is what it was", async () => {
  const now = {
    viewer: { ...viewer, can: { ...viewer.can, pin: NO } },
    fresh: { comments: 2, reviews: 0, firstAt: 5 },
    pinned: [{ before: "c", after: 1 }],
    quiet: [{ agentId: 7, days: 3 }],
  };
  expect(await IssuesClient.page(answering(now), 1, 1)).toEqual(now);
});
