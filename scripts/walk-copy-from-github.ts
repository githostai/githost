// A GitHub repository's issues and pull requests copied here (githost#605), from a made-up GitHub on loopback: the page before,
// a wrong name said on the form, the copy running, waiting for GitHub's limit, stopped and gone on with, what
// didn't come, the repository's front page, and a long copied conversation, whose people and @names lead to
// GitHub. Then its pull requests: a merged one with its review and line comments and no diff, one still open whose
// branches are here, and one that isn't here and is listed. No request leaves the computer.
//
// With an app to sign in at github.com, as below, nobody gives a token and githost asks as that app.
//
//   AUTH_GITHUB_CLIENT_ID=walk AUTH_GITHUB_CLIENT_SECRET=walk \
//     GITHOST_GITHUB_API=http://127.0.0.1:7799 LOOK_OUT=<folder> \
//     node scripts/look.ts --walk scripts/walk-copy-from-github.ts
import { createServer, type ServerResponse } from "node:http";
import type { Walk } from "./look.ts";

const NAME = "copied-here";
const PEOPLE = [
  { id: 583231, login: "octocat" },
  { id: 9919, login: "hubot" },
  // Somebody here is mara too. These words aren't hers.
  { id: 77, login: "mara" },
];
const by = (i: number) => PEOPLE[i % PEOPLE.length];
const day = (n: number): string =>
  new Date(Date.UTC(2021, 2, 1) + n * 86_400_000).toISOString();

const LABELS = [
  { name: "bug", color: "d73a4a", description: "Something isn't working" },
  { name: "help wanted", color: "008672", description: null },
];
const TITLES = [
  "Reader loses its place after a reload",
  "Add tide times for the southern harbors",
  "Dates before 1970 read as today",
  "Say which station a reading came from",
];
const issues = Array.from({ length: 46 }, (_, i) => ({
  number: i + 1,
  title: TITLES[i % TITLES.length],
  body: 'As @mara said in tides/almanac#12, this began with #1.\n\n```js\nread("@station")\n```',
  user: by(i),
  // A pull request is closed unless it's one of the last two.
  state: i % 3 === 0 || (i % 6 === 5 && i < 35) ? "closed" : "open",
  state_reason: i % 3 === 0 ? "completed" : null,
  closed_at: i % 3 === 0 ? day(i + 20) : null,
  closed_by: i % 3 === 0 || i % 6 === 5 ? by(i + 1) : null,
  labels: i % 2 === 0 ? [LABELS[0]] : [],
  assignees: i % 5 === 0 ? [by(i)] : [],
  reactions: { total_count: i % 4 },
  created_at: day(i),
  updated_at: day(i + 1),
  ...(i % 6 === 5 ? { pull_request: {} } : {}),
}));
const comments = Array.from({ length: 130 }, (_, i) => ({
  id: 9000 + i,
  // Most on one issue: a long thread.
  issue_url: `https://api.github.com/repos/tides/reader/issues/${String(i < 60 ? 1 : (i % 46) + 1)}`,
  user: i % 17 === 0 ? null : by(i),
  body:
    i % 5 === 0
      ? "I can still see this on the latest release, @octocat. The reading is right and the date is wrong, so I think it's how the station's own zone is read."
      : "Same here.",
  reactions: { total_count: 0 },
  created_at: day(30 + i),
  updated_at: day(30 + i + (i % 9 === 0 ? 1 : 0)),
}));

const oid = (n: number): string => n.toString(16).padStart(40, "a");
const HUNK =
  "@@ -12,5 +12,7 @@ export function read(station) {\n   const at = clock.now();\n-  return tide(station);\n+  const zone = zoneOf(station);\n+  return tide(station, zone);";
/** 6 to 36: merged, or closed from a fork that's gone. 42 is open, and so is 36, from a fork. */
const pulls = issues.flatMap((issue) => {
  if (!("pull_request" in issue)) return [];
  const { number: n, pull_request: _, ...rest } = issue;
  const open = n >= 36;
  const merged = !open && n % 12 === 6;
  return [
    {
      ...rest,
      number: n,
      state: open ? "open" : "closed",
      closed_at: open ? null : day(n + 20),
      draft: false,
      merged_at: merged ? day(n + 20) : null,
      merge_commit_sha: merged ? oid(n + 500) : null,
      head: {
        ref: n === 42 ? "zones" : "patch-" + String(n),
        sha: oid(n),
        repo: merged || n === 42 ? { id: 1 } : n === 36 ? { id: 2 } : null,
      },
      base: { ref: "main", sha: oid(900), repo: { id: 1 } },
    },
  ];
});
/** The ones that come: 36 is open from a fork, so it's left on GitHub. */
const came = pulls.filter((p) => p.number !== 36);
const REVIEWS: Readonly<Record<string, readonly object[]>> = {
  "6": [
    {
      id: 1,
      user: by(1),
      state: "CHANGES_REQUESTED",
      body: "Close, but this reads the zone twice.",
      commit_id: oid(6),
      submitted_at: day(16),
    },
    {
      id: 2,
      user: by(0),
      state: "APPROVED",
      body: "",
      commit_id: oid(6),
      submitted_at: day(19),
    },
  ],
  "42": [
    {
      id: 3,
      user: by(1),
      state: "APPROVED",
      body: "Ship it.",
      commit_id: oid(42),
      submitted_at: day(60),
    },
  ],
};
const lines = [
  { id: 1, by: 1, body: "Could this be read once, outside the loop?" },
  { id: 2, by: 2, reply: 1, body: "Yes. Done, and @hubot was right, @mara." },
].map((c) => ({
  id: c.id,
  pull_request_url: "https://api.github.com/repos/tides/reader/pulls/6",
  pull_request_review_id: c.reply === undefined ? 1 : null,
  ...(c.reply === undefined ? {} : { in_reply_to_id: c.reply }),
  user: by(c.by),
  body: c.body,
  path: "src/reader.ts",
  line: 14,
  side: "RIGHT",
  commit_id: oid(6),
  original_commit_id: oid(6),
  original_line: 14,
  diff_hunk: HUNK,
  created_at: day(16 + c.id),
  updated_at: day(16 + c.id),
}));

const RELEASES = [
  {
    tag_name: "v1.1.1",
    target_commitish: "main",
    name: "1.1.1",
    body: "A fix for readers who can't move to 2.0 yet.",
    draft: false,
    prerelease: false,
    author: by(1),
    assets: [],
    created_at: day(95),
    published_at: day(95),
  },
  {
    tag_name: "v2.0.0",
    target_commitish: "main",
    name: "2.0: every southern harbor",
    body: "## What's new\n\n- Tide times for the southern harbors (#6), thanks to @mara\n- Dates before 1970 read as they should\n\n`read()` now takes a station **and** a zone.",
    draft: false,
    prerelease: false,
    author: by(0),
    assets: [{ id: 1 }, { id: 2 }, { id: 3 }],
    created_at: day(90),
    published_at: day(90),
  },
  {
    tag_name: "v2.0.0-beta.1",
    target_commitish: "main",
    name: null,
    body: null,
    draft: false,
    prerelease: true,
    author: null,
    assets: [],
    created_at: day(80),
    published_at: day(80),
  },
];

/** What the made-up GitHub does to the next page of comments. */
type Mood = "answer" | "hold" | "limit" | "gone";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  const at = process.env["GITHOST_GITHUB_API"];
  if (at === undefined)
    throw new Error("GITHOST_GITHUB_API says where the made-up GitHub is");
  let mood: Mood = "hold";
  let held: (() => void) | undefined;
  /** Who asked, of every request. */
  const asked = new Set<string>();
  const github = createServer((req, res: ServerResponse) => {
    asked.add(req.headers.authorization ?? "nobody");
    const url = new URL(req.url ?? "/", at);
    const send = (
      status: number,
      body: unknown,
      headers: Record<string, string> = {},
    ): void => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    const [, list] = /^\/repos\/tides\/reader\/(.+)$/.exec(url.pathname) ?? [];
    const reviewed = /^pulls\/(\d+)\/reviews$/.exec(list ?? "")?.[1];
    const all: readonly object[] | undefined =
      reviewed !== undefined
        ? (REVIEWS[reviewed] ?? [])
        : {
            labels: LABELS,
            milestones: [],
            pulls,
            issues,
            "issues/comments": comments,
            "pulls/comments": lines,
            releases: RELEASES,
          }[list ?? ""];
    if (url.pathname === "/repos/tides/reader")
      return send(200, {
        description: "Reads tide stations along the coast",
        homepage: "https://tides.example",
        topics: ["tides", "typescript"],
      });
    if (list === "releases/latest") return send(200, RELEASES[1]);
    if (all === undefined) return send(404, {});
    const page = Number(url.searchParams.get("page") ?? "1");
    const per = Number(url.searchParams.get("per_page"));
    const newest = url.searchParams.get("direction") === "desc";
    url.searchParams.set("page", String(page + 1));
    const answer = (): void =>
      send(
        200,
        newest ? all.slice(-per) : all.slice((page - 1) * per, page * per),
        !newest && page * per < all.length
          ? {
              link: `<https://api.github.com${url.pathname}${url.search}>; rel="next"`,
            }
          : {},
      );
    if (list !== "issues/comments" || mood === "answer") return answer();
    if (mood === "hold") held = answer;
    else if (mood === "gone") send(410, {});
    else
      send(
        403,
        {},
        {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 12),
        },
      );
  });
  await new Promise<void>((up) =>
    github.listen(Number(new URL(at).port), "127.0.0.1", up),
  );
  try {
    page.setDefaultTimeout(30_000);
    const ask = (method: string, path: string, body?: unknown) =>
      fetch(base + path, {
        method,
        headers: {
          authorization: `Bearer ${seed.token}`,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const both = async (name: string, full = true): Promise<void> => {
      await shot(name, full);
      await page.setViewportSize({ width: 390, height: 844 });
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - window.innerWidth",
      );
      check(`${name} fits a phone`, over <= 0, over);
      await shot(name + "-390", full);
      await page.setViewportSize({ width: 1440, height: 900 });
    };
    const heading = (name: RegExp) =>
      page.getByRole("heading", { name }).first().waitFor();
    const made = await ask("POST", "/api/v3/orgs/harbor/repos", {
      name: NAME,
      private: false,
    });
    check("a repository to copy into", made.status === 201, made.status);
    const repo = `/harbor/${NAME}`;
    // The two branches pull request 42 is between.
    const put = (path: string, branch?: string) =>
      ask("PUT", `/api/v3/repos${repo}/contents/${path}`, {
        message: "Add " + path,
        content: Buffer.from("tides\n").toString("base64"),
        ...(branch === undefined ? {} : { branch }),
      });
    const first = (await (await put("README.md")).json()) as {
      commit: { sha: string };
    };
    await ask("POST", `/api/v3/repos${repo}/git/refs`, {
      ref: "refs/heads/zones",
      sha: first.commit.sha,
    });
    // Its other releases' tags weren't pushed.
    await ask("POST", `/api/v3/repos${repo}/git/refs`, {
      ref: "refs/tags/v2.0.0",
      sha: first.commit.sha,
    });
    const second = await put("zones.txt", "zones");
    check("a branch to open one from", second.status === 201, second.status);
    const here = `${base}${repo}/import`;

    await page.goto(here);
    await both("1-before");
    await page.fill("#gi-repo", "tides/no-such-repository");
    await page.click("button[value=start]");
    await page.getByText(/no such repository/).waitFor();
    await both("2-refused");

    await page.fill("#gi-repo", "tides/reader");
    await page.click("button[value=start]");
    await heading(/Reading comments/);
    await both("3-running");
    await page.goto(base + repo);
    await heading(/Copying from GitHub/);
    await both("4-front-running");

    // The page follows by itself: nothing reloads it from here.
    await page.goto(here);
    mood = "limit";
    held?.();
    await heading(/Waiting for GitHub/);
    await both("5-waiting");
    mood = "gone";
    await page.getByText(/stopped before the end/).waitFor({ timeout: 60_000 });
    await page.reload();
    await both("6-stopped");
    await page.goto(base + repo);
    await both("7-front-stopped");

    await page.goto(here);
    mood = "answer";
    await page.click("button[value=start]");
    await heading(/What came/);
    await page.reload();
    await both("8-done");
    check(
      "one still open on GitHub is listed by its title",
      (await page
        .getByRole("link", { name: /^Say which station/ })
        .getAttribute("href")) === "https://github.com/tides/reader/pull/36",
    );
    await page.emulateMedia({ colorScheme: "dark" });
    await both("8-done-dark");
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(base + repo);
    check(
      "the front page says what didn't come",
      await page
        .getByText("1 pull request still open on GitHub and more didn't come.")
        .isVisible(),
    );
    check(
      "and what the repository says it is",
      (await page
        .getByText("Reads tide stations along the coast")
        .first()
        .isVisible()) &&
        (await page
          .getByRole("link", { name: "tides.example", exact: true })
          .getAttribute("href")) === "https://tides.example/",
    );
    await both("9-front-done");
    const site = page.getByLabel("Website", { exact: true });
    const setSite = async (typed: string, said: string): Promise<void> => {
      await page.goto(`${base}${repo}/settings`);
      await site.fill(typed);
      await page
        .locator("form", { has: site })
        .getByRole("button", { name: "Save" })
        .click();
      await page.getByText(said).first().waitFor();
    };
    await setSite("javascript:alert(1)", "isn't a website's address");
    await both("9-settings-refused");
    await setSite("tides.example/docs", "Saved.");
    await page.goto(base + repo);
    check(
      "a website typed without https:// is linked with it",
      (await page
        .getByRole("link", { name: "tides.example/docs", exact: true })
        .getAttribute("href")) === "https://tides.example/docs",
    );

    const list = (await (
      await ask("GET", `/api/v3/repos${repo}/issues?state=all&per_page=100`)
    ).json()) as { user: { login: string; type: string } }[];
    check(
      "every issue and pull request came once",
      list.length === 45,
      list.length,
    );
    check(
      "each by somebody on GitHub",
      list.every(
        (i) =>
          i.user.type === "Mannequin" &&
          /^github\.com\/[\w-]+$/.test(i.user.login),
      ),
      list[0]?.user,
    );
    // As gh and agents read them: one whose fork was never here is in every list with the others.
    const read = async (path: string) => {
      const res = await ask("GET", `/api/v3/repos${repo}${path}`);
      return { status: res.status, body: await res.json() };
    };
    const all = await read("/pulls?state=all&per_page=100");
    check(
      "every pull request is in the API's list, closed from a fork or not",
      all.status === 200 &&
        Array.isArray(all.body) &&
        all.body.length === came.length,
      all,
    );
    for (const path of [
      ...came.map((p) => `/pulls/${String(p.number)}`),
      "/pulls/6/reviews",
      "/pulls/6/comments",
      "/issues/1",
      "/issues/1/comments",
      "/issues/comments",
      "/labels",
      "/milestones?state=all",
      "/releases",
    ]) {
      const one = await read(path);
      check(`the API reads ${path}`, one.status === 200, one);
    }
    const [owner = "", name = ""] = repo.slice(1).split("/");
    const graph = await ask("POST", "/api/graphql", {
      query:
        "query($o:String!,$n:String!){ repository(owner:$o,name:$n){ pullRequests(first:100){ nodes{ number headRefName isCrossRepository headRepository{ nameWithOwner } headRepositoryOwner{ login } author{ login } } } } }",
      variables: { o: owner, n: name },
    });
    const graphed = (await graph.json()) as {
      data?: { repository: { pullRequests: { nodes: unknown[] } } };
      errors?: unknown;
    };
    check(
      "and GraphQL lists them all, as gh asks",
      graphed.errors === undefined &&
        graphed.data?.repository.pullRequests.nodes.length === came.length,
      graphed,
    );
    // `gh pr view` asks all of this at once, so one part refused would lose the rest.
    for (const number of [6, 12]) {
      const viewed = (await (
        await ask("POST", "/api/graphql", {
          query:
            "query($o:String!,$n:String!,$p:Int!){ repository(owner:$o,name:$n){ pullRequest(number:$p){ title body state author{ login } mergedBy{ login } mergeCommit{ oid } commits(first:100){ totalCount nodes{ commit{ oid messageHeadline } } } statusCheckRollup: commits(last:1){ nodes{ commit{ statusCheckRollup{ contexts(first:100){ nodes{ __typename } } } } } } files(first:100){ nodes{ path } } comments(first:100){ nodes{ author{ login } body } } reviews(first:100){ nodes{ author{ login } state body } } latestReviews(first:100){ nodes{ author{ login } state } } reviewRequests(first:100){ nodes{ requestedReviewer{ __typename } } } labels(first:100){ nodes{ name } } headRepository{ name } headRepositoryOwner{ login } } } }",
          variables: { o: owner, n: name, p: number },
        })
      ).json()) as { errors?: unknown };
      check(
        `gh pr view's question answers for #${String(number)}`,
        viewed.errors === undefined,
        viewed,
      );
    }
    await page.goto(`${base}${repo}/issues/1`);
    const names = await page.evaluate<string[]>(
      "[...document.querySelectorAll('a.user-mention')].map((a) => a.href)",
    );
    check(
      "an @name leads to GitHub",
      names.length > 0 &&
        names.every((h) => h.startsWith("https://github.com/")),
      names.slice(0, 3),
    );
    const elsewhere = await page.evaluate<string[]>(
      "[...document.querySelectorAll('a.issue-link')].map((a) => a.href).filter((h) => h.includes('almanac'))",
    );
    check(
      "and so does another repository's issue",
      elsewhere.length > 0 &&
        elsewhere.every((h) => h.startsWith("https://github.com/")),
      elsewhere.slice(0, 3),
    );
    await both("10-conversation", false);
    await page.goto(`${base}${repo}/issues`);
    await both("11-list", false);
    await page.goto(`${base}${repo}/pulls?q=is%3Apr`);
    await both("12-pulls", false);
    await page.goto(`${base}${repo}/pull/6`);
    check(
      "a merged one names who merged it, on GitHub",
      await page
        .getByText(/on GitHub.*merged/)
        .first()
        .isVisible(),
    );
    check(
      "and isn't offered to be reopened",
      (await page.getByRole("button", { name: /Reopen/ }).count()) === 0,
    );
    check(
      "its reviews show",
      (await page.getByText("this reads the zone twice").isVisible()) &&
        (await page.locator(".side-list").getByText("approved").count()) > 0,
    );
    const said = await page.evaluate<string[]>(
      "[...document.querySelectorAll('a.user-mention')].map((a) => a.href)",
    );
    check(
      "names in its reviews and line comments lead to GitHub",
      said.some((h) => h.endsWith("/hubot")) &&
        said.every((h) => h.startsWith("https://github.com/")),
      said,
    );
    await both("13-merged");
    await page.goto(`${base}${repo}/pull/6/files`);
    await heading(/files aren't here/);
    check(
      "its files lead to GitHub",
      (await page
        .getByRole("link", { name: "See them on GitHub" })
        .getAttribute("href")) ===
        "https://github.com/tides/reader/pull/6/files",
    );
    await both("14-merged-files");
    await page.goto(`${base}${repo}/pull/12`);
    await both("15-closed");
    await page.goto(`${base}${repo}/pull/42`);
    await page.getByText("No conflicts").waitFor({ timeout: 60_000 });
    await both("16-open");
    await page.goto(`${base}${repo}/pull/42/files`);
    await both("17-open-files");
    await page.goto(`${base}${repo}/releases`);
    const latest = page.locator(".release", {
      has: page.getByText("Latest", { exact: true }),
    });
    check(
      "the latest is GitHub's, not the one published last",
      await latest.getByRole("link", { name: /^2\.0/ }).isVisible(),
    );
    check(
      "an @name in its notes leads to GitHub",
      (await latest
        .getByRole("link", { name: "@mara", exact: true })
        .getAttribute("href")) === "https://github.com/mara",
    );
    await both("18-releases");
    await page.goto(`${base}${repo}/releases/tag/v2.0.0`);
    check(
      "its files are on GitHub",
      (await page
        .getByRole("link", { name: "3 files on GitHub" })
        .getAttribute("href")) ===
        "https://github.com/tides/reader/releases/tag/v2.0.0",
    );
    await both("19-release");
    await page.goto(`${base}${repo}/releases/tag/v2.0.0-beta.1`);
    await both("20-release-no-tag");
    // Somebody who may see it, and its issues, and not its pull requests: a private repository, opened by an
    // agent whose token leaves them out. A person's browser is always all of them.
    const send = async <T>(
      method: string,
      path: string,
      token: string,
      body: unknown,
    ): Promise<T> => {
      const r = await fetch(`${base}/api/v3${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (!r.ok)
        throw new Error(
          `${method} ${path}: ${String(r.status)} ${await r.text()}`,
        );
      return (await r.json()) as T;
    };
    await send("PATCH", `/repos${repo}`, seed.token, { private: true });
    const reader = await send<{ token: string }>(
      "POST",
      "/user/agents",
      seed.token,
      { name: "tern", repositories: [`harbor/${NAME}`], role: "read" },
    );
    const from = Date.now();
    while (
      !(
        await fetch(`${base}/api/v3/repos${repo}`, {
          headers: { authorization: `Bearer ${reader.token}` },
        })
      ).ok &&
      Date.now() - from < 60_000
    )
      await new Promise((d) => setTimeout(d, 1000));
    const token = await send<{ token: string }>(
      "POST",
      "/user/tokens",
      reader.token,
      {
        name: "no-pulls",
        permissions: { metadata: "read", issues: "read" },
        repositories: [`harbor/${NAME}`],
      },
    );
    const link = await send<{ url: string }>(
      "POST",
      "/user/web-session",
      token.token,
      { next: new URL(here).pathname },
    );
    const browser = page.context().browser();
    if (browser === null) throw new Error("no browser to open another in");
    const narrow = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    try {
      const theirs = await narrow.newPage();
      await theirs.goto(link.url);
      await theirs.waitForURL(here);
      check(
        "without reading pull requests, it says how many are still open there",
        await theirs
          .getByText("1 pull request still open on GitHub", { exact: true })
          .isVisible(),
      );
      check(
        "and not which",
        !(await theirs.content()).includes("Say which station"),
      );
      await shot("21-without-pulls", true, theirs);
    } finally {
      await narrow.close();
    }
    const heard = (await (
      await ask("GET", "/api/v3/notifications?all=true")
    ).json()) as { repository: { name: string } }[];
    check(
      "nobody was notified",
      heard.every((n) => n.repository.name !== NAME),
    );
    const app = process.env["AUTH_GITHUB_CLIENT_ID"];
    const secret = process.env["AUTH_GITHUB_CLIENT_SECRET"];
    const who =
      app === undefined || secret === undefined
        ? "nobody"
        : "Basic " + Buffer.from(`${app}:${secret}`).toString("base64");
    check(
      "every page was asked for as githost's app, where it has one",
      asked.size === 1 && asked.has(who),
      asked.size,
    );
  } finally {
    github.closeAllConnections();
    github.close();
  }
}
