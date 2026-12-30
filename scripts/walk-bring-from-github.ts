// A project brought from GitHub by its address (githost#1180), from a made-up GitHub on loopback: the form, what it refuses,
// and each way its page can stand afterwards. The states of the code are written into the copies' rows with githost
// stopped, one repository to a state, so that each can be looked at without a project that takes an hour.
//
//   GITHOST_GITHUB_API=http://127.0.0.1:7801 GITHOST_GITHUB=http://127.0.0.1:7801 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 LOOK_OUT=<folder> \
//     node scripts/look.ts --walk scripts/walk-bring-from-github.ts
import { createServer, type ServerResponse } from "node:http";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Locator } from "playwright-core";
import type { Walk } from "./look.ts";

export const minutes = 30;

const MINUTE = 60_000;
const day = (n: number): string =>
  new Date(Date.UTC(2026, 2, 1) + n * 86_400_000).toISOString();
const octocat = { id: 583231, login: "octocat" };
const TITLES = [
  "Reader loses its place after a reload",
  "Add tide times for the southern harbors",
  "Dates before 1970 read as today",
  "`stationOf` names the wrong harbor",
];
const issues = TITLES.map((title, i) => ({
  number: i + 1,
  title,
  body: "It happens on a phone.",
  user: octocat,
  state: "open",
  labels: [],
  assignees: [],
  reactions: { total_count: 0 },
  created_at: day(i),
  updated_at: day(i),
}));

const objects = { arrived: 28_999, of: 48_210 };
const LISTED = 12 * MINUTE;
export interface State {
  readonly row: Readonly<Record<string, unknown>>;
  readonly code: object;
  /** How long ago the fetch last said anything; 4 seconds unless said. */
  readonly heard?: number;
  readonly here?: object;
  readonly there?: object;
}
/** What each repository's copy says, by the project it came from. Times are how long ago. */
const STATES: Readonly<Record<string, State>> = {
  // As it's kept while the code comes: how far that is, only the machine that fetches it knows, and there's none behind
  // this one. The share is seen with a real fetch, in walk-code-share.ts.
  arriving: {
    row: { state: "running" },
    code: { state: "coming", step: "asking", bytes: 0 },
    heard: 14 * MINUTE,
  },
  halfway: {
    row: { state: "stopped", stopped: "trouble" },
    code: { state: "missing", step: "fetching", objects, bytes: 61_000_000 },
  },
  "rest-coming": {
    row: {
      state: "running",
      list: "reviews",
      reviewed: 212,
      came: { issues: 4, pulls: 640, comments: 1820, labels: 9, releases: 14 },
    },
    code: { state: "here", step: "checking", bytes: 102_000_000 },
    here: { branches: 14, tags: 32, submodules: 0, workflows: true },
  },
  "commits-coming": {
    row: {
      state: "running",
      list: "reviews",
      came: { issues: 4, pulls: 640, comments: 1820, labels: 9, releases: 14 },
      commits: { state: "coming", came: 0, left: 0, bytes: 0 },
    },
    code: { state: "here", step: "checking", bytes: 102_000_000 },
    here: { branches: 14, tags: 32, submodules: 0, workflows: true },
  },
  "rest-stopped": {
    row: {
      state: "stopped",
      stopped: "token",
      list: "comments",
      came: { issues: 4, pulls: 640, comments: 300, labels: 9 },
    },
    code: { state: "here", step: "checking", bytes: 102_000_000 },
    here: { branches: 14, tags: 32, submodules: 0, workflows: false },
  },
  // All of it came, and none of its issues is open.
  whole: {
    row: {
      state: "done",
      came: { issues: 10, pulls: 6, comments: 25, labels: 9, releases: 7 },
      pulls: 1,
      releases: 1,
    },
    code: { state: "here", step: "checking", bytes: 1_200_000 },
    here: { branches: 1, tags: 7, submodules: 0, workflows: true },
  },
  partway: {
    row: {
      state: "done",
      came: { issues: 4, pulls: 640, comments: 1820, labels: 9, releases: 14 },
      missed: { "open-pull-requests": 31, "release-files": 42, reactions: 77 },
      pulls: 1,
      releases: 1,
      commits: { state: "here", came: 606, left: 3, bytes: 48_000_000 },
    },
    code: { state: "here", step: "checking", bytes: 102_000_000 },
    here: {
      branches: 14,
      tags: 32,
      largeFiles: { count: 214, bytes: 1_200_000_000 },
      submodules: 2,
      workflows: true,
    },
    there: { wiki: true, discussions: false, protectedBranches: 1 },
  },
};

/** Every SQLite file under `dir`. */
const filesIn = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".sqlite"))
    .map((f) => join(dir, f));

/** Writes how each copy of `states` stands, by the project it came from, with githost stopped; which it found. */
export function write(
  state: string,
  states: Readonly<Record<string, State>>,
): string[] {
  const done: string[] = [];
  const now = Date.now();
  for (const file of filesIn(state)) {
    const db = new DatabaseSync(file);
    try {
      const has = db
        .prepare("SELECT 1 FROM sqlite_master WHERE name = 'github_import'")
        .get();
      const from =
        has === undefined
          ? undefined
          : db.prepare("SELECT repository FROM github_import").get();
      const name = String(from?.["repository"] ?? "").split("/")[1] ?? "";
      const s = states[name];
      if (s === undefined) continue;
      const row: Record<string, unknown> = {
        // Another run than any step that's queued: nothing moves it on.
        run: "looked-at",
        stopped: null,
        came: {},
        missed: {},
        started_at: now - 15 * MINUTE,
        ended_at: s.row["state"] === "running" ? null : now - 2 * MINUTE,
        ...s.row,
        code: {
          ...s.code,
          heardAt: now - (s.heard ?? 4000),
          ...(s.here === undefined
            ? {}
            : { here: { listedAt: now - LISTED, ...s.here } }),
        },
        only_there: s.there ?? null,
      };
      for (const [k, v] of Object.entries(row))
        db.prepare(`UPDATE github_import SET ${k} = ?`).run(
          typeof v === "object" && v !== null
            ? JSON.stringify(v)
            : (v as string | number | null),
        );
      done.push(name);
    } finally {
      db.close();
    }
  }
  return done;
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  const at = process.env["GITHOST_GITHUB_API"];
  // It has no code to give: each fetch ends at once, and the code is put there below.
  if (at === undefined || process.env["GITHOST_GITHUB"] !== at)
    throw new Error(
      "GITHOST_GITHUB_API and GITHOST_GITHUB both say where the made-up GitHub is",
    );
  const github = createServer((req, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", at);
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const [, name = "", list] =
      /^\/repos\/tides\/([^/]+)(?:\/(.+))?$/.exec(url.pathname) ?? [];
    if (name === "" || name === "nowhere") return send(404, {});
    // An hour's requests are used up, for whoever sends no token.
    if (name === "busy") {
      res.setHeader("x-ratelimit-remaining", "0");
      res.setHeader(
        "x-ratelimit-reset",
        String(Math.ceil(Date.now() / 1000) + 17 * 60),
      );
      return send(403, {});
    }
    // GitHub shows a private project only to somebody it knows.
    if (name === "secret" && req.headers.authorization === undefined)
      return send(404, {});
    if (list === undefined)
      return send(200, {
        full_name: `tides/${name}`,
        private: name === "secret",
        size: name === "huge" ? 22_000_000 : 99_000,
        description: "Reads tide stations along the coast",
        homepage: "",
        topics: [],
      });
    if (list === "releases/latest") return send(404, {});
    const newest = url.searchParams.get("direction") === "desc";
    send(200, list !== "issues" ? [] : newest ? issues.slice(-1) : issues);
  });
  await new Promise<void>((up) =>
    github.listen(Number(new URL(at).port), "127.0.0.1", up),
  );
  try {
    page.setDefaultTimeout(60_000);
    // look.ts --webkit has touch, and its mouse can miss.
    const safari = w.context.browser()?.browserType().name() === "webkit";
    const push = (what: Locator): Promise<void> =>
      safari ? what.tap() : what.click();
    const both = async (name: string, dark = false): Promise<void> => {
      await shot(name, true);
      await page.setViewportSize({ width: 390, height: 844 });
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - window.innerWidth",
      );
      check(`${name} fits a phone`, over <= 0, over);
      await shot(name + "-390", true);
      await page.setViewportSize({ width: 1440, height: 900 });
      if (!dark) return;
      await page.emulateMedia({ colorScheme: "dark" });
      await both(`${name}-dark`);
      await page.emulateMedia({ colorScheme: "light" });
    };
    const form = `${base}/new/import`;
    const project = page.getByLabel("Project on GitHub", { exact: true });
    const press = page.getByRole("button", { name: "Copy it here" });

    await page.goto(form);
    await both("1-form", true);
    await project.fill("https://github.com/tides/nowhere");
    await push(press);
    await page.getByText(/GitHub shows nobody a project/).waitFor();
    await both("2-nowhere");
    await project.fill("tides/busy");
    await push(press);
    await page.getByText(/a GitHub app of its own/).waitFor();
    // Nothing here is githost's app: it's asked for a token, and not told that waiting helps (githost#1180).
    await both("2-no-requests-left", true);
    await page.goto(form);
    await project.fill("tides/huge");
    await push(press);
    await page.getByText(/githost opens at most/).waitFor();
    await both("3-too-large");

    // Private there and public here: said, and nothing made.
    await project.fill("https://github.com/tides/secret");
    await push(page.getByText("Is it private on GitHub?", { exact: true }));
    await page.getByLabel("GitHub token", { exact: true }).fill("github_pat_x");
    const more = page.getByText(/^Change its name here/);
    if (!(await page.getByText(/Public: anyone/).isVisible())) await push(more);
    await push(page.getByText(/Public: anyone/));
    await push(press);
    await page.getByText("Not copied yet.").waitFor();
    await both("4-private-to-public", true);
    check(
      "the token isn't written back",
      (await page.getByLabel("GitHub token", { exact: true }).inputValue()) ===
        "",
    );

    for (const [name, s] of Object.entries(STATES)) {
      await page.goto(form);
      // As a phone's browser has it.
      await project.fill(`https://github.com/tides/${name}?tab=readme-ov-file`);
      await push(press);
      await page.waitForURL(new RegExp(`/${name}/import$`));
      const mine = new URL(page.url()).pathname.replace(/\/import$/, "");
      if (s.here === undefined) continue;
      // Refused while its code is coming.
      const commit = (): Promise<Response> =>
        fetch(`${base}/api/v3/repos${mine}/contents/README.md`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${seed.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            message: "Add README.md",
            content: Buffer.from("# Tides\n").toString("base64"),
          }),
        });
      let put = await commit();
      // Several are begun together, and one that isn't fetched at its first try is tried again a minute later.
      for (let i = 0; !put.ok && i < 150; i++) {
        await page.waitForTimeout(1000);
        put = await commit();
      }
      check(`${name} has code`, put.ok, put.status);
      if (name !== "partway") continue;
      // Its code never came from the made-up GitHub, so its issues weren't asked for. They're opened here,
      // after the four numbers kept for GitHub's: #5 to #8.
      for (const { title, body } of issues)
        await fetch(`${base}/api/v3/repos${mine}/issues`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${seed.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ title, body }),
        });
    }
    const owner = new URL(page.url()).pathname.split("/")[1] ?? "";
    await page.goto(form);
    await project.fill("tides/arriving");
    await push(press);
    await page.getByText(/can't be made here/).waitFor();
    await both("5-name-taken");

    let wrote: string[] = [];
    await w.whileDown((state) => {
      wrote = write(state, STATES);
    });
    check(
      "each copy has its state",
      wrote.length === Object.keys(STATES).length,
      wrote,
    );
    for (const name of Object.keys(STATES)) {
      await page.goto(`${base}/${owner}/${name}/import`);
      if (name === "arriving") {
        const says = await page.locator("main").innerText();
        check(
          "with no word from the machine, the code is on its way, and nothing more",
          says.includes("The code is on its way") &&
            !/Nothing new|Asking GitHub/.test(says),
          says,
        );
      }
      await both(`6-${name}`, true);
      await page.goto(`${base}/${owner}/${name}`);
      await both(`7-front-${name}`);
    }
    // From the issue itself, by somebody who has read it.
    await page.goto(`${base}/${owner}/partway/issues/7`);
    await both("8-issue", true);
    await push(page.getByRole("link", { name: "Start a new agent on it" }));
    await page.getByText("It's for").waitFor();
    check(
      "the new agent is for the issue they read",
      new URL(page.url()).searchParams.get("issue") === `${owner}/partway#7`,
    );
    await page.goto(`${base}/${owner}/partway/import`);
    await push(
      page.getByRole("link", { name: /^Give #\d+ to an agent/ }).first(),
    );
    await page.getByLabel("Login", { exact: true }).waitFor();
    await both("9-new-agent");
    await page.getByLabel("Login", { exact: true }).fill("tide-reader");
    await push(page.getByRole("button", { name: "Create agent" }));
    const works = await page.locator("[data-sf-for]").innerText();
    check(
      "the start form says which issue it works from, first",
      works.startsWith(`It works from ${owner}/partway#8: `),
      works,
    );
    const goal = await page.locator("#start-goal").inputValue();
    check("the start form has the issue", goal === `${owner}/partway#8`, goal);
    await both("10-start");
  } finally {
    github.closeAllConnections();
    github.close();
  }
}
