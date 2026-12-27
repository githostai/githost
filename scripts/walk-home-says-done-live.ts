// Three real agents out of three put their work straight on main, named no issue there, commented, and said that they
// were done, one of them with nothing that shows it (githost#1114): where Home sends their person to look before Done
// or Not yet. No model runs: the agents' own calls are made here.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-home-says-done-live.ts
//
// Everything it makes is named walk-says-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 15;

const TAG = `walk-says-${Date.now().toString(36).slice(-5)}`;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

interface Working {
  readonly name: string;
  readonly token: string;
  readonly issue: number;
}

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(60_000);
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
  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const agents: string[] = [];
  let computer: PlayedComputer | undefined;
  let made = false;
  try {
    step("four agents say that they're done, each its own way");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    computer = await playComputer(w, me, `${TAG}-desk`, 12);
    const { team, start } = computer;
    const works = async (short: string, title: string): Promise<Working> => {
      const name = `${TAG}-${short}`;
      const issue = Number(
        field(await must("POST", `/repos/${repo}/issues`, { title }), "number"),
      );
      await must("POST", "/user/agents", {
        name,
        repositories: [repo],
        role: "write",
      });
      agents.push(name);
      await must("PUT", `/users/${me}/${name}/goal`, {
        sentence: `${repo}#${String(issue)}`,
      });
      return { name, token: await start(name), issue };
    };
    const pushes = async (
      a: Working,
      path: string,
      message: string,
    ): Promise<string> => {
      await tool(team, a.token, "commit_files", {
        repo,
        branch: "main",
        message,
        edits: [{ path, base: null, content: `${message}.\n` }],
      });
      return String(
        field(await must("GET", `/repos/${repo}/commits/main`), "sha"),
      );
    };
    const ends = async (
      a: Working,
      words: string,
      evidence: readonly object[],
    ): Promise<void> => {
      await tool(team, a.token, "comment", {
        repo,
        number: a.issue,
        markdown: words,
      });
      await tool(team, a.token, "goal_done", { evidence });
      await turn(team, a.token, a.name, "over");
    };
    const hall = await works("hall", "Our page is too long to read");
    const cut = await pushes(hall, "page.md", "Make our page shorter");
    await ends(
      hall,
      `Done in ${cut.slice(0, 7)}. The page is half as long.`,
      [],
    );
    const rates = await works("rates", "Put the summer rates on the page");
    const put = await pushes(rates, "rates.md", "Add the summer rates");
    await ends(rates, `Done in ${put.slice(0, 7)}.`, [
      { kind: "commit", ref: `${repo}@${put}` },
    ]);
    // As one of the twenty did (githost#1121): it merges its own, tidies up after, and gives nothing to check.
    const hours = await works("hours", "Say when the harbor is open");
    await tool(team, hours.token, "commit_files", {
      repo,
      branch: "hours",
      from: "main",
      message: "Add the hours",
      edits: [{ path: "hours.md", base: null, content: "Nine to five.\n" }],
    });
    const pull = Number(
      field(
        await tool(team, hours.token, "open_pull_request", {
          repo,
          head: "hours",
          base: "main",
          title: "The harbor's hours are on the page",
          body: `Refs #${String(hours.issue)}.`,
        }),
        "number",
      ),
    );
    await tool(team, hours.token, "merge_pull_request", { repo, number: pull });
    await pushes(hours, "after.md", "Tidy up");
    await ends(hours, "The hours are on the page.", []);
    const boats = await works("boats", "Find out which boat is rented most");
    await ends(boats, "The red one, by far.", []);
    await page.waitForTimeout(8_000);

    step("their person comes to Home");
    await page.goto(`${base}/`);
    const rowOf = (a: Working) =>
      page.locator(".wt-row", {
        has: page.locator(`.wt-name[title$="/${a.name}"]`),
      });
    const leads = async (
      a: Working,
      href: string,
      what: string,
    ): Promise<void> => {
      const row = rowOf(a);
      const said = flat(await row.innerText());
      console.log(`SAID ${a.name}: ${said}`);
      check(
        `${a.name}: its row leads to ${what}`,
        (await row.locator(`a.btn[href$="${href}"]`).count()) === 1,
        said,
      );
    };
    await leads(hall, `/${repo}/commit/${cut}`, "the commit");
    // The one commit it gave to show it: one button to the commit, with the question on it (githost#1142).
    await leads(
      rates,
      `/agents/${me}/${rates.name}/answer`,
      "its commit and the question at once",
    );
    await rowOf(rates)
      .getByRole("link", { name: /^Look and answer/ })
      .click();
    await page.waitForURL(new RegExp(`/commit/${put}\\?answer=`));
    await page.goto(`${base}/`);
    const mergedRow = flat(await rowOf(hours).innerText());
    check(
      `${hours.name}: its row leads to the pull request it merged`,
      (await rowOf(hours)
        .locator(`a.btn[href$="/${repo}/pull/${String(pull)}"]`)
        .count()) === 1,
      mergedRow,
    );
    const none = flat(await rowOf(boats).innerText());
    check(
      `${boats.name}: with nothing pushed, Home claims nothing`,
      !none.includes("it pushed"),
      none,
    );
    check(
      `${boats.name}: and leads to the issue, where its answer is`,
      (await rowOf(boats)
        .locator(`a.btn[href$="/${repo}/issues/${String(boats.issue)}"]`)
        .count()) === 1,
      none,
    );
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`Home fits ${String(width)}`, over <= 0, over);
        await shot(`home-${String(width)}-${colorScheme}`, true);
      }
    await page.emulateMedia({ colorScheme: "light" });
    await rowOf(hall)
      .getByRole("link", { name: /^Look at it/ })
      .click();
    await page.waitForURL(/\/commit\//);
    const commitPage = flat(await page.locator("main").innerText());
    check(
      "the commit's page has the request that the agent had as its goal",
      commitPage.includes("Our page is too long to read") &&
        !commitPage.includes("doesn't say which request"),
      commitPage.slice(0, 600),
    );
    await shot("commit", true);
    await page.goto(`${base}/`);
    await rowOf(hall)
      .getByRole("link", { name: /^Answer/ })
      .click();
    await page.waitForURL(/#goal$/);
    await shot("answer", true);
  } finally {
    step("takes away what was made");
    for (const name of agents) {
      const r = await api("POST", `/users/${me}/${name}/retire`);
      check(`${name} is retired`, r.status < 300, r.status);
    }
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${repo}`)).status < 300,
      );
    await computer?.remove();
  }
}
