// A GitHub repository's issues copied here (githost#605), from a made-up GitHub on loopback: the page before,
// a wrong name said on the form, the copy running, waiting for GitHub's limit, stopped and gone on with, what
// didn't come, the repository's front page, and a long copied conversation, whose people and @names lead to
// GitHub. No request leaves the computer.
//
//   GITHOST_GITHUB_API=http://127.0.0.1:7799 LOOK_OUT=<folder> \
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
  state: i % 3 === 0 ? "closed" : "open",
  state_reason: i % 3 === 0 ? "completed" : null,
  closed_at: i % 3 === 0 ? day(i + 20) : null,
  closed_by: i % 3 === 0 ? by(i + 1) : null,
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

/** What the made-up GitHub does to the next page of comments. */
type Mood = "answer" | "hold" | "limit" | "gone";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  const at = process.env["GITHOST_GITHUB_API"];
  if (at === undefined)
    throw new Error("GITHOST_GITHUB_API says where the made-up GitHub is");
  let mood: Mood = "hold";
  let held: (() => void) | undefined;
  const github = createServer((req, res: ServerResponse) => {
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
    const all = {
      labels: LABELS,
      milestones: [],
      issues,
      "issues/comments": comments,
    }[list ?? ""];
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
    await heading(/Copying issues from GitHub/);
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
    await page.emulateMedia({ colorScheme: "dark" });
    await both("8-done-dark");
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(base + repo);
    check(
      "the front page says what didn't come",
      await page.getByText("7 pull requests and more didn't come.").isVisible(),
    );
    await both("9-front-done");

    const list = (await (
      await ask("GET", `/api/v3/repos${repo}/issues?state=all&per_page=100`)
    ).json()) as { user: { login: string; type: string } }[];
    check("every issue came once", list.length === 39, list.length);
    check(
      "each by somebody on GitHub",
      list.every(
        (i) =>
          i.user.type === "Mannequin" && i.user.login.endsWith(" on GitHub"),
      ),
      list[0]?.user,
    );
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
    const heard = (await (
      await ask("GET", "/api/v3/notifications?all=true")
    ).json()) as { repository: { name: string } }[];
    check(
      "nobody was notified",
      heard.every((n) => n.repository.name !== NAME),
    );
  } finally {
    github.closeAllConnections();
    github.close();
  }
}
