// One page from GitHub (github-read.ts): what's asked for and with what, what a page holds, where the list
// goes on, and what each refusal means for the import: ask again later, or stop and say why. The answers
// are GitHub's own, as api.github.com gave them for public repositories, cut to what's read.
import { describe, expect, it } from "vitest";
import * as GithubRead from "../src/github-import/github-read.ts";

const KY = { owner: "sindresorhus", name: "ky" };
const NOW = Date.parse("2026-12-23T10:00:00Z");
const TOKEN = "a-token-of-somebodys";

const mona = { login: "mona", id: 170_270, type: "User" };
const issue = {
  number: 2,
  title: "More comprehensive `retry` option",
  user: mona,
  labels: [
    { name: "help wanted", color: "008672", description: "Extra attention" },
    "only a name",
  ],
  state: "closed",
  state_reason: "completed",
  locked: true,
  active_lock_reason: "resolved",
  assignees: [{ login: "hubot", id: 36_894_700 }],
  milestone: { number: 3, title: "2.0.0" },
  created_at: "2018-09-04T17:01:49Z",
  updated_at: "2019-08-23T12:02:31Z",
  closed_at: "2019-08-23T11:57:52Z",
  closed_by: mona,
  body: "Same as Got.",
  reactions: { total_count: 6, "+1": 6 },
};
const comment = {
  id: 418_449_274,
  issue_url: "https://api.github.com/repos/sindresorhus/ky/issues/4",
  user: mona,
  created_at: "2018-09-04T17:20:02Z",
  updated_at: "2018-09-04T17:20:02Z",
  body: "This is built into Fetch already.",
};

interface Asked {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect: string;
}

/** A GitHub that answers every request with `answer`, and what it was asked. */
function github(answer: () => Response): {
  readonly send: GithubRead.Send;
  readonly asked: Asked[];
} {
  const asked: Asked[] = [];
  return {
    asked,
    send: (url, init) => {
      asked.push({ url, headers: init.headers, redirect: init.redirect });
      return Promise.resolve(answer());
    },
  };
}

const read = <L extends GithubRead.List>(
  list: L,
  answer: () => Response,
  token: string | null = TOKEN,
): Promise<GithubRead.Page<GithubRead.Items[L]>> =>
  GithubRead.readPage(
    github(answer).send,
    list,
    GithubRead.firstPage(KY, list),
    token,
    NOW,
  );

const refusedWith = (
  status: number,
  headers: Record<string, string> = {},
): Promise<GithubRead.Page<GithubRead.Issue>> =>
  read("issues", () => new Response("words of GitHub's", { status, headers }));

describe("which repository", () => {
  it("takes owner/name and its address on github.com", () => {
    for (const text of [
      "sindresorhus/ky",
      " https://github.com/sindresorhus/ky ",
      "https://github.com/sindresorhus/ky.git",
      "github.com/sindresorhus/ky/",
    ])
      expect(GithubRead.repositoryOf(text)).toEqual(KY);
  });

  it("is found in the address of any page in it, as a phone gives it", () => {
    for (const text of [
      "https://github.com/sindresorhus/ky?tab=readme-ov-file",
      "https://github.com/sindresorhus/ky/tree/main/source",
      "github.com/sindresorhus/ky/issues?q=is%3Aopen#top",
      "https://github.com/sindresorhus/ky.git",
      "git@github.com:sindresorhus/ky.git",
      "ssh://git@github.com/sindresorhus/ky.git",
    ])
      expect(GithubRead.repositoryOf(text)).toEqual(KY);
    for (const text of [
      "https://github.com/sindresorhus",
      "https://github.com/../user",
      "https://github.com.example.com/a/b",
      "https://example.com/github.com/a/b",
      "git@example.com:a/b.git",
      "https://github.com@example.com/a/b",
    ])
      expect(GithubRead.repositoryOf(text)).toBeUndefined();
  });

  it("takes nothing that could ask GitHub for another address", () => {
    for (const text of [
      "",
      "ky",
      "a/b/c",
      "../user",
      "a/..",
      "a/b?x=1",
      "a/b#c",
      "a b/c",
      "https://example.com/a/b",
    ])
      expect(GithubRead.repositoryOf(text)).toBeUndefined();
  });
});

describe("a page", () => {
  it("is asked for oldest first, with the token, following no redirect", async () => {
    const { send, asked } = github(() => Response.json([]));
    const url = GithubRead.firstPage(KY, "issues");
    await GithubRead.readPage(send, "issues", url, TOKEN, NOW);
    await GithubRead.readPage(send, "issues", url, null, NOW);
    expect(asked[0]).toMatchObject({
      url: "https://api.github.com/repos/sindresorhus/ky/issues?state=all&sort=created&direction=asc&per_page=100",
      headers: { authorization: "Bearer " + TOKEN },
      redirect: "manual",
    });
    expect(asked[1]?.headers).not.toHaveProperty("authorization");
    // Each lists all its files, so fewer of them a page.
    expect(GithubRead.firstPage(KY, "releases")).toBe(
      "https://api.github.com/repos/sindresorhus/ky/releases?per_page=30",
    );
  });

  it("holds an issue whole", async () => {
    expect(await read("issues", () => Response.json([issue]))).toEqual({
      kind: "page",
      unread: 0,
      next: null,
      items: [
        {
          number: 2,
          isPull: false,
          title: "More comprehensive `retry` option",
          body: "Same as Got.",
          author: { id: 170_270, login: "mona" },
          state: "closed",
          stateReason: "completed",
          locked: true,
          lockReason: "resolved",
          labels: [
            {
              name: "help wanted",
              color: "008672",
              description: "Extra attention",
            },
            { name: "only a name", color: "ededed", description: null },
          ],
          milestone: 3,
          assignees: [{ id: 36_894_700, login: "hubot" }],
          reactions: 6,
          createdAt: Date.parse("2018-09-04T17:01:49Z"),
          updatedAt: Date.parse("2019-08-23T12:02:31Z"),
          closedAt: Date.parse("2019-08-23T11:57:52Z"),
          closedBy: { id: 170_270, login: "mona" },
        },
      ],
    });
  });

  it("tells a pull request from an issue, and an author who's gone from GitHub", async () => {
    const page = await read("issues", () =>
      Response.json([
        { ...issue, user: null, body: null, pull_request: { url: "…" } },
      ]),
    );
    expect(page).toMatchObject({
      items: [{ isPull: true, author: null, body: "" }],
    });
  });

  it("holds a comment, with the issue it's on", async () => {
    expect(
      await read("comments", () => Response.json([comment])),
    ).toMatchObject({
      items: [{ id: 418_449_274, number: 4, author: { login: "mona" } }],
    });
  });

  it("holds labels and milestones", async () => {
    expect(
      await read("labels", () =>
        Response.json([{ name: "bug", color: "D73A4A", description: null }]),
      ),
    ).toMatchObject({
      items: [{ name: "bug", color: "d73a4a", description: null }],
    });
    expect(
      await read("milestones", () =>
        Response.json([
          {
            number: 2,
            title: "2.0.0",
            state: "open",
            creator: mona,
            created_at: "2024-08-17T19:08:32Z",
            due_on: null,
          },
        ]),
      ),
    ).toMatchObject({ items: [{ number: 2, state: "open", dueOn: null }] });
  });

  it("counts what it can't place, and brings the rest", async () => {
    const page = await read("issues", () =>
      Response.json([{ ...issue, number: undefined }, issue, null]),
    );
    expect(page).toMatchObject({ unread: 2, items: [{ number: 2 }] });
  });
});

describe("where a list goes on", () => {
  const link = (url: string): string =>
    `<${url}>; rel="next", <https://api.github.com/x>; rel="last"`;

  it("is GitHub's own next page", async () => {
    const next =
      "https://api.github.com/repositories/147375544/issues?state=all&per_page=100&after=Y3Vy&page=2";
    const page = await read("issues", () =>
      Response.json([issue], { headers: { link: link(next) } }),
    );
    expect(page).toMatchObject({ next });
  });

  it("is never another host, or another of GitHub's lists: the token would go there", async () => {
    for (const next of [
      "https://example.com/repositories/1/issues",
      "http://api.github.com/repositories/1/issues",
      "https://api.github.com.example.com/repositories/1/issues",
      "https://mona@api.github.com/repositories/1/issues",
      "https://api.github.com/repositories/1/issues/comments",
      "https://api.github.com/user/issues",
      "issues",
    ]) {
      expect(GithubRead.nextOf(link(next), "issues")).toBeUndefined();
      expect(
        await read("issues", () =>
          Response.json([issue], { headers: { link: link(next) } }),
        ),
      ).toEqual({ kind: "refused", why: "unreadable" });
    }
  });

  it("is nowhere at the end", () => {
    expect(GithubRead.nextOf(null, "issues")).toBeNull();
    expect(
      GithubRead.nextOf('<https://api.github.com/x>; rel="prev"', "issues"),
    ).toBeNull();
  });
});

describe("when GitHub gives no page", () => {
  it("waits out the hourly limit until GitHub says it starts over", async () => {
    const reset = NOW / 1000 + 1800;
    for (const status of [403, 429])
      expect(
        await refusedWith(status, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(reset),
        }),
      ).toEqual({ kind: "wait", at: reset * 1000 + 1000, limited: true });
  });

  it("waits as long as GitHub asks after a burst", async () => {
    expect(
      await refusedWith(403, {
        "retry-after": "90",
        "x-ratelimit-remaining": "4000",
      }),
    ).toEqual({ kind: "wait", at: NOW + 90_000, limited: true });
    expect(await refusedWith(429)).toMatchObject({ kind: "wait" });
  });

  it("asks again after GitHub's own trouble, or none reached", async () => {
    expect(await refusedWith(502)).toMatchObject({
      kind: "wait",
      limited: false,
    });
    const unreached = await GithubRead.readPage(
      () => Promise.reject(new Error("connection lost")),
      "issues",
      GithubRead.firstPage(KY, "issues"),
      TOKEN,
      NOW,
    );
    expect(unreached).toMatchObject({ kind: "wait", limited: false });
  });

  it("stops at what asking again won't change, and says which", async () => {
    for (const [status, why] of [
      [401, "token"],
      [403, "forbidden"],
      [404, "not-found"],
      [410, "gone"],
      [301, "unreadable"],
      [422, "unreadable"],
    ] as const)
      expect(
        await refusedWith(status, { "x-ratelimit-remaining": "12" }),
      ).toEqual({ kind: "refused", why });
  });

  it("stops at an answer that isn't a list", async () => {
    for (const answer of [
      () => new Response("<html>"),
      () => Response.json({ message: "hello" }),
      () => new Response(null),
    ])
      expect(await read("issues", answer)).toEqual({
        kind: "refused",
        why: "unreadable",
      });
  });

  it("stops at a page too large to read, and says so", async () => {
    const whole = new Response("[" + " ".repeat(12 << 20) + "]");
    expect(await read("issues", () => whole)).toEqual({
      kind: "refused",
      why: "too-large",
    });
  });
});

describe("what a token for a private project lacks", () => {
  /** A GitHub that answers for each part by its path. */
  const parts = (
    answers: Readonly<Record<string, () => Response>>,
  ): { readonly send: GithubRead.Send; readonly asked: Asked[] } => {
    const asked: Asked[] = [];
    return {
      asked,
      send: (url, init) => {
        asked.push({ url, headers: init.headers, redirect: init.redirect });
        const part = new URL(url).pathname.split("/").at(-1) ?? "";
        return Promise.resolve(answers[part]?.() ?? Response.json([]));
      },
    };
  };
  const status =
    (n: number, headers = {}) =>
    (): Response =>
      new Response("{}", { status: n, headers });

  it("is what GitHub forbids it, asked once each, of the same project and with no redirect followed", async () => {
    const { send, asked } = parts({ issues: status(403), pulls: status(403) });
    expect(await GithubRead.readWithheld(send, KY, TOKEN, NOW)).toEqual([
      "issues",
      "pulls",
    ]);
    expect(asked.map((a) => new URL(a.url).pathname).toSorted()).toEqual([
      "/repos/sindresorhus/ky/branches",
      "/repos/sindresorhus/ky/issues",
      "/repos/sindresorhus/ky/pulls",
    ]);
    for (const a of asked) {
      expect(new URL(a.url).origin).toBe("https://api.github.com");
      expect(a.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(a.redirect).toBe("manual");
    }
  });

  it("is nothing where the answer isn't clearly about the token", async () => {
    for (const unclear of [
      status(404),
      status(410),
      status(500),
      status(429),
      status(403, { "retry-after": "60" }),
      status(403, { "x-ratelimit-remaining": "0" }),
    ]) {
      const { send } = parts({
        branches: unclear,
        issues: unclear,
        pulls: unclear,
      });
      expect(await GithubRead.readWithheld(send, KY, TOKEN, NOW)).toEqual([]);
    }
    const gone: GithubRead.Send = () => Promise.reject(new Error("no answer"));
    expect(await GithubRead.readWithheld(gone, KY, TOKEN, NOW)).toEqual([]);
  });
});
