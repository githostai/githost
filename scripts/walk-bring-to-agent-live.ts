// Somebody with only a phone brings a project of theirs from GitHub to githost.ai, leaves while it comes, hears that
// it's whole, and starts an agent on one of its issues (githost/githost#1180): from Home, with the address pasted, to the agent's
// first words, found from Home. GitHub is the real one, asked for a small public project with no token, and the agent is played on a
// made-up computer, so nothing runs and nobody pays.
//
//   LOOK_PHONE=1 FROM=owner/name GITHOST_WALK_TOKEN="$(cat <file>)" \
//     node scripts/live.ts --stand-in <login> scripts/walk-bring-to-agent-live.ts
//
// FROM has an issue open. What it makes is gone at the end, and is private until then.
import type { Locator } from "playwright-core";
import type { LiveWalk } from "./live.ts";
import { sessionToken, tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 25;

const FROM = process.env["FROM"] ?? "sindresorhus/p-queue";
const COMPUTER = "ines-desk";
const FIRST =
  "I've read the issue and the code it's about. I'm writing a test that shows it first, and then I'll mend it.";
const field = (v: unknown, k: string): unknown => Reflect.get(Object(v), k);
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  page.setDefaultTimeout(60_000);
  const safari = page.context().browser()?.browserType().name() === "webkit";
  const push = (what: Locator): Promise<void> =>
    safari ? what.tap() : what.click();
  const text = async (at = "main"): Promise<string> =>
    (await page.locator(at).first().innerText()).replaceAll(/\s+/g, " ");
  const both = async (name: string): Promise<void> => {
    const over = await page.evaluate<number>(
      "document.documentElement.scrollWidth - window.innerWidth",
    );
    check(`${name} fits the phone`, over <= 0, over);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await shot(`${name}-${colorScheme}`, true);
    }
    await page.emulateMedia({ colorScheme: "light" });
  };
  const me = String(field((await api("GET", "/user")).body, "login"));
  // Only what this walk made is taken away: others may be at work in the same account.
  let repo = "";
  let agent = "";

  await page.setViewportSize({ width: 390, height: 844 });
  step("adds a made-up computer");
  const computer = await playComputer(w, me, COMPUTER, 2);
  try {
    step("finds it from Home, with nobody having said where it is");
    await page.goto(base);
    await page.waitForLoadState("networkidle").catch(() => undefined);
    await shot("0-home");
    await push(
      page.locator("header .create-menu").locator("summary, button").first(),
    );
    const way = page
      .getByRole("menuitem", { name: "Copy a project from GitHub" })
      .or(page.getByRole("link", { name: "Copy a project from GitHub" }))
      .first();
    await way.waitFor();
    await page.waitForTimeout(400);
    await shot("0-plus-light");
    await page.emulateMedia({ colorScheme: "dark" });
    await shot("0-plus-dark");
    await page.emulateMedia({ colorScheme: "light" });
    await push(way);
    await page.waitForURL((u) => u.pathname === "/new/import");
    check("+ on Home leads to it, in two presses", true);

    step("pastes the project's address");
    await page
      .getByLabel("Project on GitHub", { exact: true })
      .fill(`https://github.com/${FROM}?tab=readme-ov-file`);
    // A deleted repository holds its name for 90 days, and this walk deletes what it makes.
    await push(page.getByText(/^Change its name here/));
    const tag = Date.now().toString(36).slice(-4);
    await page.getByLabel(/^Name/).fill(`${FROM.replace(/^.*\//, "")}-${tag}`);
    await both("1-pasted");
    const began = Date.now();
    await push(page.getByRole("button", { name: "Copy it here" }));
    await page
      .waitForURL((u) => /^\/[^/]+\/[^/]+\/import$/.test(u.pathname))
      .catch(async (e: unknown) => {
        check("the form takes it", false, (await text()).slice(0, 700));
        await shot("refused", true);
        throw e;
      });
    const at = new URL(page.url()).pathname;
    repo = at.replace(/^\/|\/import$/g, "");
    await both("2-coming");
    const seen = field((await api("GET", `/repos/${repo}`)).body, "private");
    check("it's private here", seen === true, seen);

    step("leaves the page, and waits to hear");
    await page.goto(`${base}/docs`);
    let state: unknown = "running";
    for (let i = 0; i < 240 && state === "running"; i++) {
      await nap(2_500);
      // githost's own API, beside the /api/v3 that `api` asks.
      const { body } = await api("GET", `/../repos/${repo}/github-import`);
      state = field(body, "state");
    }
    check("the copy is whole", state === "done", state);
    const took = Math.round((Date.now() - began) / 1000);
    check(`it took ${String(took)} s from the press`, true);

    step("hears of it, and opens it from there");
    const heard = page.locator("main a", { hasText: /copied|copy/i }).first();
    for (let i = 0; i < 12; i++) {
      await page.goto(`${base}/notifications`);
      if ((await heard.count()) > 0) break;
      await nap(5_000);
    }
    check("the Inbox says so", (await heard.count()) > 0);
    await both("3-heard");
    await push(heard);
    await page.waitForURL((u) => u.pathname.startsWith(`/${repo}`));
    check(
      "it leads to the copy's page",
      new URL(page.url()).pathname === at,
      new URL(page.url()).pathname,
    );
    await both("4-whole");

    step("gives an issue to an agent");
    await push(
      page.getByRole("link", { name: /^Give #\d+ to an agent/ }).first(),
    );
    await page.getByLabel("Login", { exact: true }).waitFor();
    const issue = new URL(page.url()).searchParams.get("issue") ?? "";
    check("the form is for that issue", issue.startsWith(`${repo}#`), issue);
    await both("5-new-agent");
    await page.getByLabel("Login", { exact: true }).fill(`queue-mender-${tag}`);
    await push(page.getByRole("button", { name: "Create agent" }));
    await page.locator("[data-start-form]").waitFor();
    // Known from here on, so it's retired even if it never starts.
    const its = new URL(page.url()).pathname;
    agent = its.replace(/^.*\//, "");
    const form = await text("[data-start-form]");
    check("it says which issue it works from", form.includes(issue), form);
    await both("6-start");
    // Nobody pays: it's started on the made-up computer, or not at all.
    const where = page.getByRole("radio", { name: new RegExp(COMPUTER) });
    if ((await where.count()) > 0) {
      await where.first().check({ force: true });
      if (!(await where.first().isChecked()))
        throw new Error("the made-up computer isn't chosen");
    } else if (!form.includes(COMPUTER))
      throw new Error("the made-up computer isn't where it would start");
    const known = new Set(Object.keys(computer.team.sessions));
    await push(
      page
        .locator("[data-start-form]")
        .getByRole("button", { name: /^Start/ })
        .first(),
    );
    const started = await computer.next(known);
    check("it's the one just made", started === agent, started);
    const token = await sessionToken(computer.team, agent);
    await turn(computer.team, token, agent, "working");
    await tool(computer.team, token, "comment", {
      repo,
      number: Number(issue.replace(/^.*#/, "")),
      markdown: FIRST,
    });
    check(
      `${String(Math.round((Date.now() - began) / 1000))} s from the press to its first words`,
      true,
    );

    step("reads its first words");
    await page.goto(`${base}/${repo}/issues/${issue.replace(/^.*#/, "")}`);
    check("they're on the issue", (await text()).includes(FIRST));
    await both("7-first-words");
    await page.goto(base + its);
    await both("8-agent");
    await page.goto(base);
    await both("9-home");
  } finally {
    step("takes it all away");
    if (agent !== "")
      check(
        `${agent} is retired`,
        (await api("POST", `/users/${me}/${agent}/retire`)).status < 300,
      );
    if (repo !== "")
      check(
        `${repo} is deleted`,
        (await api("DELETE", `/repos/${repo}`)).status < 300,
      );
    await computer.remove();
  }
}
