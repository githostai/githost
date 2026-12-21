// What a session page says woke it (lib/account/woken-from.ts): each comment, review, assignment, review
// request or message, linked, for a viewer who reads it, and how many there were; nothing of the rest.
import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  alsoRepos,
  wokenFromOf,
  wokenOn,
  wokenParts,
  wokenWhen,
} from "../src/lib/account/woken-from.ts";

const AGENT = 900;
const agent = { id: AGENT, login: "ada/scout" };
const VIEWER = 101;
const from = {
  by: VIEWER,
  repoId: 7,
  number: 12,
  what: "comment",
  id: 34,
} as const;
const repo = { owner: "ada", name: "notes" };
const issue = { title: "Find the slow query", isPull: false };
/** What a page with one cause says, `from` read as `on` in `repo`. */
const one = (
  f: Parameters<typeof wokenFromOf>[0]["from"],
  on: Parameters<typeof wokenFromOf>[0]["on"],
  r: Parameters<typeof wokenFromOf>[0]["repo"] = repo,
) =>
  wokenFromOf({
    from: f,
    on,
    repo: r,
    also: null,
    readable: new Map(),
    viewer: VIEWER,
    agent,
  });

void test("links what was written, by its kind, on its issue or pull request", async () => {
  const on = await wokenOn(from, AGENT, () => Promise.resolve(issue));
  assert.deepEqual(one(from, on), {
    causes: [
      {
        words: "a comment on",
        title: "Find the slow query",
        quoted: true,
        href: "/ada/notes/issues/12#issuecomment-34",
      },
    ],
    count: 1,
  });
  const pull = { ...issue, isPull: true };
  assert.equal(
    one({ ...from, what: "review" }, pull)?.causes[0]?.href,
    "/ada/notes/pull/12#pullrequestreview-34",
  );
  assert.deepEqual(one({ ...from, what: "review_comment" }, pull)?.causes, [
    {
      words: "a line comment on",
      title: "Find the slow query",
      quoted: true,
      href: "/ada/notes/pull/12#discussion_r34",
    },
  ]);
});

void test("links an assignment to its issue, a review request to its pull request, and a message to its sender only", async () => {
  const assigned = {
    by: VIEWER,
    repoId: 7,
    number: 12,
    what: "assignment",
  } as const;
  assert.deepEqual(one(assigned, issue)?.causes, [
    {
      words: "an assignment to",
      title: "Find the slow query",
      quoted: true,
      href: "/ada/notes/issues/12",
    },
  ]);
  assert.deepEqual(
    one({ ...assigned, what: "review_request" }, { ...issue, isPull: true })
      ?.causes,
    [
      {
        words: "a review request on",
        title: "Find the slow query",
        quoted: true,
        href: "/ada/notes/pull/12",
      },
    ],
  );
  const message = {
    by: VIEWER,
    what: "message",
    id: "0123456789abcdef",
  } as const;
  // Nothing to read for a message: its sender sees it among their messages with the agent.
  let asked = 0;
  const on = await wokenOn(message, AGENT, () => {
    asked++;
    return Promise.resolve(issue);
  });
  assert.equal(asked, 0);
  assert.deepEqual(one(message, on, undefined)?.causes, [
    {
      words: "your message",
      title: null,
      quoted: false,
      href: "/agents/ada/scout/messages#0123456789abcdef",
    },
  ]);
  assert.equal(one({ ...message, by: 202 }, null, undefined), null);
});

void test("names each other cause the viewer reads, by its repository's name, and counts the rest", () => {
  const also = {
    count: 5,
    also: [
      { by: 202, repoId: 8, number: 3, what: "review_request" },
      { by: 202, repoId: 9, number: 4, what: "assignment" },
      { by: VIEWER, what: "message", id: "ab" },
      { by: AGENT, repoId: 8, number: 5, what: "comment", id: 6 },
    ],
  } as const;
  assert.deepEqual(alsoRepos(also, AGENT), [8, 9]);
  const w = wokenFromOf({
    from,
    on: issue,
    repo,
    also,
    // Repository 9 is one they don't read.
    readable: new Map([[8, "ada/tools"]]),
    viewer: VIEWER,
    agent,
  });
  assert.deepEqual(w, {
    causes: [
      {
        words: "a comment on",
        title: "Find the slow query",
        quoted: true,
        href: "/ada/notes/issues/12#issuecomment-34",
      },
      {
        words: "a review request on",
        title: "ada/tools#3",
        quoted: false,
        href: "/ada/tools/pull/3",
      },
      {
        words: "your message",
        title: null,
        quoted: false,
        href: "/agents/ada/scout/messages#ab",
      },
    ],
    count: 5,
  });
  const said = (parts: ReturnType<typeof wokenParts>) =>
    parts
      .map((p) => (p.kind === "text" ? p.text : p.cause.words + "…"))
      .join("");
  assert.equal(
    said(wokenParts(w)),
    "a comment on…, a review request on…, your message… and 2 more",
  );
  // None the viewer reads: only how many.
  const none = wokenFromOf({
    from,
    on: null,
    repo,
    also,
    readable: new Map(),
    viewer: 303,
    agent,
  });
  assert.deepEqual(none, { causes: [], count: 5 });
  assert.equal(said(wokenParts(none)), "5 notifications");
  assert.equal(
    said(wokenParts({ causes: w.causes.slice(0, 2), count: 2 })),
    "a comment on… and a review request on…",
  );
});

void test("says no title or link to a viewer who can't read the repository, nor while it's away", async () => {
  for (const [status, type] of [
    [404, "not-found"],
    [403, "forbidden"],
    [503, "unavailable"],
  ] as const) {
    const on = await wokenOn(from, AGENT, () =>
      Promise.reject(new HttpError({ status, type, message: "no" })),
    );
    assert.equal(one(from, on), null, String(status));
  }
  const down = await wokenOn(from, AGENT, () =>
    Promise.reject(new TypeError("Network connection lost.")),
  );
  assert.equal(one(from, down), null);
});

void test("reads nothing when nothing it names woke it, or its own act did", async () => {
  const read = () => Promise.reject(new Error("read"));
  assert.equal(await wokenOn(null, AGENT, read), null);
  let asked = 0;
  await wokenOn({ ...from, by: AGENT }, AGENT, () => {
    asked++;
    return Promise.resolve(issue);
  });
  assert.equal(asked, 0);
  assert.equal(one({ ...from, by: AGENT }, issue), null);
  // Its repository gone from the directory: nothing to link.
  assert.equal(
    wokenFromOf({
      from,
      on: issue,
      repo: undefined,
      also: null,
      readable: new Map(),
      viewer: VIEWER,
      agent,
    }),
    null,
  );
});

void test("the woken line agrees with the state: waking until the wake is taken, then woken, then last woken", () => {
  const at = 1_000_000;
  assert.equal(wokenWhen({ state: "asleep", since: at, wokenAt: null }), null);
  assert.equal(
    wokenWhen({ state: "asleep", since: at - 5 * 3_600_000, wokenAt: at }),
    "waking",
  );
  assert.equal(
    wokenWhen({ state: "starting", since: at + 1_000, wokenAt: at }),
    "waking",
  );
  assert.equal(
    wokenWhen({ state: "running", since: at + 2_000, wokenAt: at }),
    "woken",
  );
  assert.equal(
    wokenWhen({ state: "asleep", since: at + 60_000, wokenAt: at }),
    "last",
  );
  assert.equal(
    wokenWhen({ state: "ended", since: at + 60_000, wokenAt: at }),
    "last",
  );
});
