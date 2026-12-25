// Trying a pull request's pages, somebody follows their links from one to the next, and the arrow over them still leads
// back to where they started (githost#1077).
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-back-to-start.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 10;
const AGENT = "tide-tables";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const pages = { boats: "marigold", marigold: "school", school: "boats" };
  await tool(team, token, "commit_files", {
    repo: "harbor/host",
    branch: "agents/boat-pages",
    from: "main",
    message: "A page for each boat",
    edits: Object.entries(pages).map(([name, to]) => ({
      path: `boats/${name}.html`,
      base: null,
      content: `<!doctype html><title>${name}</title><h1>${name}</h1><p>In the water since April.</p><p><a href="${to}.html">${to}</a></p>\n`,
    })),
  });
  const made = await tool(team, token, "open_pull_request", {
    repo: "harbor/host",
    head: "agents/boat-pages",
    base: "main",
    title: "A page for each boat",
    body: `Start with [the boats](${base}/harbor/host/open?ref=agents%2Fboat-pages&path=boats%2Fboats.html). They lead to each other.`,
    reviewers: ["mara"],
  });
  const start = `${base}/harbor/host/pull/${String(made["number"])}`;
  const heading = page.frameLocator("iframe").locator("h1");
  const on = async (name: string): Promise<void> => {
    await page.waitForURL((u) =>
      (u.searchParams.get("path") ?? "").endsWith(`/${name}.html`),
    );
    await heading.waitFor();
    check(`${name} runs`, (await heading.innerText()) === name);
  };
  const follow = async (to: string): Promise<void> => {
    await page.frameLocator("iframe").locator("a").click();
    await on(to);
  };
  const back = page.locator("[data-back]");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(start);
    await page.locator("#issue-body a", { hasText: "the boats" }).click();
    await on("boats");
    await follow("marigold");
    await follow("school");
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await shot(`third-page-${String(width)}-${colorScheme}`);
    }
    check(
      `at ${String(width)}, the arrow says where it leads`,
      (await back.getAttribute("aria-label")) === "Back to where you started",
    );
    // The browser's own Back still goes a page at a time.
    await page.goBack();
    await on("marigold");
    await follow("school");
    await back.click();
    await page.waitForURL(start);
    await shot(`back-${String(width)}`);
  }
}
