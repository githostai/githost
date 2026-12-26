// An agent puts its work straight on main, another closes its issue with neither, and one is merged: what Home says got
// done, and where it leads (githost#1114). No model runs: the agents' own calls are made here.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-home-pushed-live.ts
//
// Everything it makes is named walk-pushed-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 15;

const TAG = `walk-pushed-${Date.now().toString(36).slice(-5)}`;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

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
  const agent = `${TAG}-tables`;
  let computer: PlayedComputer | undefined;
  let made = false;
  let agentMade = false;
  try {
    step("an agent finishes three jobs, each its own way");
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    computer = await playComputer(w, me, `${TAG}-desk`, 12);
    const { team, start } = computer;
    await must("POST", "/user/agents", {
      name: agent,
      repositories: [repo],
      role: "write",
    });
    agentMade = true;
    const issue = async (title: string): Promise<number> =>
      Number(
        field(await must("POST", `/repos/${repo}/issues`, { title }), "number"),
      );
    const pushed = await issue("Put the summer prices on the page");
    const merged = await issue("Say when the harbor is open");
    const looked = await issue("Find out which boat is rented most");
    await must("PUT", `/users/${me}/${agent}/goal`, {
      sentence: `${repo}#${String(pushed)}`,
    });
    const token = await start(agent);
    const commits = (branch: string, message: string): Promise<unknown> =>
      tool(team, token, "commit_files", {
        repo,
        branch,
        ...(branch === "main" ? {} : { from: "main" }),
        message,
        edits: [
          { path: `${branch}.md`, base: null, content: "Boats: 40 a day.\n" },
        ],
      });
    await commits("main", `Summer prices\n\nFixes #${String(pushed)}`);
    await commits("hours", "The harbor's hours");
    const pull = Number(
      (
        await tool(team, token, "open_pull_request", {
          repo,
          head: "hours",
          base: "main",
          title: "The harbor's hours are on the page",
          body: `Fixes #${String(merged)}`,
        })
      )["number"],
    );
    await must("PUT", `/repos/${repo}/pulls/${String(pull)}/merge`, {});
    await tool(team, token, "comment", {
      repo,
      number: looked,
      markdown: "The red one, by far.",
    });
    await tool(team, token, "update_issue", {
      repo,
      number: looked,
      state: "closed",
      state_reason: "completed",
    });
    await page.waitForTimeout(8_000);

    step("its person comes to Home");
    await page.goto(`${base}/`);
    const done = page.locator("section", { has: page.locator("#done-h") });
    const row = (title: string) =>
      done.locator("li", {
        has: page.locator("a.item-title", { hasText: title }),
      });
    for (const [title, to] of [
      ["Put the summer prices on the page", /\/commit\/[0-9a-f]{40}$/],
      ["Say when the harbor is open", /\/pull\/\d+$/],
    ] as const) {
      const link = row(title).getByRole("link", { name: "See what changed" });
      const href =
        (await link.count()) === 0 ? "" : await link.getAttribute("href");
      check(`"${title}" leads to what changed`, to.test(href ?? ""), href);
    }
    const alone = flat(await row("Find out which boat").innerText());
    check(
      "one with no change says no more than that it's done",
      alone !== "" && !alone.includes("See what changed"),
      alone,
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
    await row("Put the summer prices")
      .getByRole("link", { name: "See what changed" })
      .click();
    await page.waitForURL(/\/commit\//);
    await shot("commit-390-dark", true);
  } finally {
    step("takes away what was made");
    if (agentMade) await api("POST", `/users/${me}/${agent}/retire`);
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${repo}`)).status < 300,
      );
    await computer?.remove();
  }
}
