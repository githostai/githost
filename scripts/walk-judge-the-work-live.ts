// Somebody judges their agent's finished work on its pull request, on a deployed githost: what they asked for, what's
// gone from a page (githost#1095) or turned around by a word (githost#1103), a link that opens the work with its changes (githost#1097), a merge box that hands
// the judging over (githost#1099) in a line each (githost#1104), a table read whole (githost#1100), and who changed
// their request's words (githost#1101), new prices on many pages (githost#1108), and work that went straight to main
// (githost#1114). Its agent is played and no model runs, so nobody pays for it.
//
//   LOOK_OUT=<folder> node scripts/live-here.ts scripts/walk-judge-the-work-live.ts
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-judge-the-work-live.ts
//
// Everything it makes is named walk-judge-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool, type Team } from "./play-agent.ts";

export const minutes = 25;

const TAG = `walk-judge-${Date.now().toString(36).slice(-5)}`;
const AGENT = `${TAG}-tide`;
const LOST = "Children under 12 wear a life jacket and go with an adult.";
const DOGS = "Dogs may not ride in the bow of the boat.";
const TURNED = "Dogs may ride in the bow of the boat.";
const NEW = "From November, we open at ten.";
const ASKED =
  "The rates are hard to read on a phone. Keep every rule, in our words.";
const HEIGHT = 844;
const rates = (...says: readonly string[]): string =>
  `<!doctype html><title>Rates</title><h1>Rates</h1>${says.map((s) => `<p>${s}</p>`).join("")}\n`;
const ROOMS = ["Heron", "Swan", "Robin", "Wren", "Owl", "Lark"];
const room = (name: string, price: number): string =>
  `<!doctype html><title>The ${name} room</title><h1>The ${name} room</h1><p>A night in the ${name} room is $${String(price)}.</p>\n`;
const TABLE = `
| Boat | September | October | November | December | January | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Marigold | $1,204.00 | $1,846.50 | $1,310.00 | $1,120.00 | $1,095.50 | $6,576.00 |
| Kittiwake | $1,870.00 | $1,122.00 | $1,496.00 | $1,210.00 | $1,180.00 | $6,878.00 |
`;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(45_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${String(r.status)}`);
    return r.body;
  };
  const four = async (
    look: (as: string, width: number) => Promise<void>,
  ): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        const as = `${String(width)}-${colorScheme}`;
        await page.setViewportSize({ width, height: HEIGHT });
        await page.emulateMedia({ colorScheme });
        await look(as, width);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${as}: the page fits`, over <= 0, over);
      }
  };

  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const playing: Team = { base, runner: "", sessions: {} };
  let made = false;
  let agent = false;
  try {
    step("makes a repository and an agent");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    const token = String(
      field(
        await must("POST", "/user/agents", {
          name: AGENT,
          repositories: [repo],
          role: "write",
        }),
        "token",
      ),
    );
    agent = true;
    const propose = async (
      branch: string,
      title: string,
      body: string,
      edits: readonly object[],
    ): Promise<number> => {
      await tool(playing, token, "commit_files", {
        repo,
        branch,
        from: "main",
        message: title,
        edits,
      });
      const opened = await tool(playing, token, "open_pull_request", {
        repo,
        head: branch,
        base: "main",
        title,
        body,
        reviewers: [me],
      });
      return Number(opened["number"]);
    };
    const at = (n: number): string => `${base}/${repo}/pull/${String(n)}`;

    step("takes in the first pages");
    const first = await propose("first", "The boat hire's pages", "Both.", [
      {
        path: "rates.html",
        base: null,
        content: rates(
          "Bring the boat back by six.",
          LOST,
          DOGS,
          "Dogs are welcome.",
        ),
      },
      { path: "hours.html", base: null, content: rates("Open 9 to 6.") },
      { path: "notes.txt", base: null, content: "to do\n" },
      { path: "jetty.html", base: null, content: rates("Open all day.", LOST) },
      ...ROOMS.map((name, i) => ({
        path: `rooms/${name.toLowerCase()}.html`,
        base: null,
        content: room(name, 60 + 3 * i),
      })),
    ]);
    await page.goto(at(first));
    await page.locator("#merge .btn-merge").click();
    await page.locator(".merge-box.merged").waitFor();

    step("asks for a change, and the agent edits the request");
    const issue = Number(
      field(
        await must("POST", `/repos/${repo}/issues`, {
          title: "Rates on a phone",
          body: ASKED,
        }),
        "number",
      ),
    );
    await tool(playing, token, "update_issue", {
      repo,
      number: issue,
      markdown: `${ASKED} The hours too.`,
    });
    await four(async (as) => {
      await page.goto(`${base}/${repo}/issues/${String(issue)}`);
      const head = flat(
        await page.locator("#issue-body .comment-head").innerText(),
      );
      check(
        `${as}: their request says their agent edited it`,
        head.includes(`edited by ${AGENT}`),
        head,
      );
      await shot(`edited-${as}`);
    });

    step("the agent proposes work that has lost a rule");
    const n = await propose(
      "phone",
      "The rates are easier to read on a phone",
      `You can now read [the rates](${base}/${repo}/blob/main/rates.html) on a phone. Every rule is still there.\n${TABLE}\nFixes #${String(issue)}`,
      [
        {
          path: "rates.html",
          content: rates(
            "Bring the boat back by six.",
            TURNED,
            "Dogs are welcome.",
          ),
        },
        { path: "hours.html", content: rates("Open 9 to 6.", NEW) },
      ],
    );
    await propose("dogs", "Dogs in the rates", "Dogs.", [
      {
        path: "rates.html",
        content: rates(
          "Bring the boat back by six.",
          LOST,
          DOGS,
          "Dogs are very welcome.",
        ),
      },
    ]);
    const sha = field(
      field(await must("GET", `/repos/${repo}/pulls/${String(n)}`), "head"),
      "sha",
    );
    for (const name of ["links", "spelling"])
      await must("POST", `/repos/${repo}/check-runs`, {
        name,
        head_sha: sha,
        status: "completed",
        conclusion: "success",
      });
    // githost's own note that another branch changes the same file comes a moment after the push.
    let noted = false;
    for (let i = 0; i < 30 && !noted; i++) {
      const runs = field(
        await must("GET", `/repos/${repo}/commits/${String(sha)}/check-runs`),
        "check_runs",
      );
      noted =
        Array.isArray(runs) &&
        runs.some((r: unknown) => field(r, "name") === "overlaps");
      if (!noted) await page.waitForTimeout(2_000);
    }
    check("githost noted who else changes the file", noted);

    step("judges it");
    const box = page.locator("#merge");
    await four(async (as, width) => {
      await page.goto(at(n));
      await box.getByText("Nothing blocks merging").waitFor();
      const asked = flat(await page.locator(".asked").innerText());
      check(
        `${as}: it says what they asked for, and that the agent changed it`,
        asked.includes("You asked for") &&
          asked.includes(ASKED) &&
          asked.includes("changed these words"),
        asked,
      );
      const words = flat(await page.locator(".words").innerText());
      check(`${as}: it says which rule is gone`, words.includes(LOST), words);
      check(
        `${as}: a rule turned around by one word stands once, with the word marked`,
        /Dogs may\s*\(was:\s*not\s*\)\s*ride in the bow/.test(words) &&
          !words.includes(DOGS) &&
          !words.includes(TURNED),
        words,
      );
      check(
        `${as}: a page that lost nothing takes a line`,
        words.includes("every sentence still there, 1 new") &&
          !words.includes(NEW),
        words,
      );
      const says = flat(await box.innerText());
      check(
        `${as}: the box hands the judging over`,
        says.includes("Whether the work is right is for you to judge.") &&
          !/requirements|Ready to merge/.test(says),
        says,
      );
      check(
        `${as}: a line each`,
        says.includes(`2 checks passed · reported by ${me}`) &&
          says.includes("No conflicts with main"),
        says,
      );
      await shot(`page-${as}`, true);
      await page.evaluate(
        `document.querySelector("#merge .mb-go").scrollIntoView({ block: "end" })`,
      );
      const top = await page.evaluate<number>(
        `[...document.querySelectorAll(".words q")].find((q) => q.textContent === ${JSON.stringify(LOST)})?.getBoundingClientRect().top ?? -1`,
      );
      check(
        `${as}: the lost rule and Merge share the screen`,
        top >= 0 && top < HEIGHT,
        top,
      );
      await shot(`merge-${as}`);

      const table = `document.querySelector("#issue-body table")`;
      const past = await page.evaluate<number>(
        `${table}.scrollWidth - ${table}.clientWidth`,
      );
      const more = page.locator("#issue-body .table-goes-on:visible").first();
      const goesOn = (await more.count()) === 1;
      check(
        `${as}: a table wider than a phone says what's past its edge`,
        width > 640 || (past > 1 && goesOn),
        past,
      );
      if (goesOn) {
        await more.click();
        await page.waitForTimeout(700);
        const left = await page.evaluate<number>(
          `${table}.scrollWidth - ${table}.clientWidth - ${table}.scrollLeft`,
        );
        check(`${as}: a press shows its last column`, left <= 1, left);
        await page.evaluate(`${table}.scrollIntoView({ block: "center" })`);
        await shot(`table-${as}`);
      }

      await page.locator("#issue-body a", { hasText: "the rates" }).click();
      const shown = page.frameLocator("iframe").locator("body");
      await shown.getByText("Dogs are welcome.").waitFor();
      const said = await shown.innerText();
      check(
        `${as}: the link opens the page with its changes`,
        !said.includes(LOST),
        said,
      );
      const note = flat(await page.locator(".rp-in").first().innerText());
      check(
        `${as}: and says so`,
        note.includes(
          `With pull request #${String(n)}'s changes, not merged yet`,
        ),
        note,
      );
      await shot(`landed-${as}`);
    });

    step("new prices, one of them wrong");
    const dearer = await propose("prices", "Every room is $5 more", "Done.", [
      ...ROOMS.map((name, i) => ({
        path: `rooms/${name.toLowerCase()}.html`,
        content: room(name, name === "Lark" ? 8 : 65 + 3 * i),
      })),
    ]);
    await four(async (as) => {
      await page.goto(at(dearer));
      await box.getByText("Nothing blocks merging").waitFor();
      const words = flat(await page.locator(".words").innerText());
      check(
        `${as}: the prices are one list, with how far each moved`,
        words.includes("Numbers changed on 6 pages") &&
          words.includes("Lark $75 $8 −$67") &&
          words.includes("5 went up by $5, Lark down by $67."),
        words,
      );
      await page.evaluate(
        `document.querySelector("#merge .mb-go").scrollIntoView({ block: "end" })`,
      );
      await shot(`prices-${as}`);
    });

    step("work that goes straight to main, and a tidy-up after it");
    const jetty = Number(
      field(
        await must("POST", `/repos/${repo}/issues`, {
          title: "The jetty page on a phone",
          body: "Make it easy to read. Keep every rule.",
        }),
        "number",
      ),
    );
    const blob = async (path: string): Promise<string> =>
      String(
        field(await must("GET", `/repos/${repo}/contents/${path}`), "sha"),
      );
    const straight = async (
      message: string,
      path: string,
      content: string,
    ): Promise<string> => {
      const base = await blob(path);
      const done = await tool(playing, token, "commit_files", {
        repo,
        branch: "main",
        message,
        edits: [{ path, content, base }],
      });
      return String(done["commit"]);
    };
    const work = await straight(
      `Larger type on the jetty page\n\nRefs ${repo}#${String(jetty)}`,
      "jetty.html",
      rates("Open all day."),
    );
    const tidy = await straight("Empty the notes", "notes.txt", "\n");
    // The issue names the commit once the push has been read, a moment later.
    const leads = page.getByRole("link", { name: "See what changed" });
    for (let i = 0; i < 20; i++) {
      await page.goto(`${base}/${repo}/issues/${String(jetty)}`);
      if ((await leads.count()) > 0) break;
      await page.waitForTimeout(2_000);
    }
    check(
      "the issue leads to what changed",
      (await leads.count()) === 1 &&
        (await leads.getAttribute("href")) === `/${repo}/commit/${work}`,
    );
    await shot("jetty-issue");
    await four(async (as) => {
      for (const [name, oid] of [
        ["work", work],
        ["tidy", tidy],
      ] as const) {
        await page.goto(`${base}/${repo}/commit/${oid}`);
        const says = flat(await page.locator("main").innerText());
        check(
          `${as}: ${name}: what they asked for, the lost rule, and whom to tell`,
          says.includes("You asked for") &&
            says.includes(LOST) &&
            says.includes("Nobody else reviewed it first.") &&
            says.includes("Is something wrong? Tell"),
          says,
        );
        await shot(`straight-${name}-${as}`, true);
      }
    });
  } finally {
    step("takes away what it made");
    if (agent) {
      const gone = await api("POST", `/users/${me}/${AGENT}/retire`);
      check("its agent is retired", gone.status < 300, gone.status);
    }
    if (made) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is gone", gone.status < 300, gone.status);
    }
  }
}
