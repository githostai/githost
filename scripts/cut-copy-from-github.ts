// The changelog's picture of an issue copied from GitHub (githost#605): four issues of a made-up repository, from a
// made-up GitHub on loopback, and the conversation on one of them, with who wrote it, when, and its number as they
// were. No request leaves the computer. walk-copy-from-github.ts checks the copy itself.
//
//   GITHOST_GITHUB_API=http://127.0.0.1:7799 LOOK_OUT=<folder> \
//     node scripts/look.ts --walk scripts/cut-copy-from-github.ts
import { createServer } from "node:http";
import type { Walk } from "./look.ts";

const NAME = "reader";
const OCTOCAT = { id: 583231, login: "octocat" };
const HUBOT = { id: 9919, login: "hubot" };
const BUG = { name: "bug", color: "d73a4a", description: null };

const issue = (
  number: number,
  title: string,
  body: string,
  created_at: string,
) => ({
  number,
  title,
  body,
  user: OCTOCAT,
  state: "open",
  state_reason: null,
  closed_at: null,
  closed_by: null,
  labels: [BUG],
  assignees: [],
  reactions: { total_count: 0 },
  created_at,
  updated_at: created_at,
});
const issues = [
  issue(1, "Show tomorrow's tides too", "", "2021-03-01T17:00:00Z"),
  issue(2, "Reader loses its place", "", "2021-03-02T17:00:00Z"),
  issue(3, "Say which station it read", "", "2021-03-03T17:00:00Z"),
  issue(
    4,
    "Dates before 1970 read as today",
    "The almanac goes back to 1961, and every page before 1970 shows today's date. The heights are right.",
    "2021-03-08T17:00:00Z",
  ),
];
const comment = (
  id: number,
  user: typeof OCTOCAT,
  body: string,
  created_at: string,
) => ({
  id,
  issue_url: "https://api.github.com/repos/tides/reader/issues/4",
  user,
  body,
  reactions: { total_count: 0 },
  created_at,
  updated_at: created_at,
});
const comments = [
  comment(
    9001,
    HUBOT,
    "A time before 1970 is a negative number, and the reader takes that for a missing one. @octocat, does it happen on the 1969 page too?",
    "2021-03-09T18:00:00Z",
  ),
  comment(
    9002,
    OCTOCAT,
    "Yes, on every page up to December 31, 1969.",
    "2021-03-09T21:00:00Z",
  ),
];

export default async function walk({
  page,
  base,
  seed,
  cut,
}: Walk): Promise<void> {
  const at = process.env["GITHOST_GITHUB_API"];
  if (at === undefined)
    throw new Error("GITHOST_GITHUB_API says where the made-up GitHub is");
  const lists: Readonly<Record<string, readonly unknown[]>> = {
    labels: [BUG],
    milestones: [],
    issues,
    "issues/comments": comments,
    pulls: [],
    "pulls/comments": [],
  };
  const github = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? "/", at);
    const list = lists[pathname.replace("/repos/tides/reader/", "")];
    res.writeHead(list === undefined ? 404 : 200, {
      "content-type": "application/json",
    });
    res.end(JSON.stringify(list ?? {}));
  });
  await new Promise<void>((up) =>
    github.listen(Number(new URL(at).port), "127.0.0.1", up),
  );
  try {
    page.setDefaultTimeout(30_000);
    const made = await fetch(`${base}/api/v3/orgs/harbor/repos`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: NAME, private: false }),
    });
    if (made.status !== 201)
      throw new Error(`the repository: ${String(made.status)}`);
    await page.goto(`${base}/harbor/${NAME}/import`);
    await page.fill("#gi-repo", "tides/reader");
    await page.click("button[value=start]");
    await page.getByRole("heading", { name: /What came/ }).waitFor();
    await cut("issue-from-github", `/harbor/${NAME}/issues/4`, {
      el: 'h1, [id^="issuecomment-"]',
      window: 780,
    });
  } finally {
    github.closeAllConnections();
    github.close();
  }
}
