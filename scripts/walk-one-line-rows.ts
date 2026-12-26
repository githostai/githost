// What doesn't stop a merge takes a line, so what's gone from a page shares a phone's screen with Merge, and what does
// stand in the way is still seen without a press (githost#1104).
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-one-line-rows.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 15;
const AGENT = "tide-tables";
const REPO = "harbor/host";
const LOST = "Children under 12 wear a life jacket and go with an adult.";
const rates = (...says: readonly string[]): string =>
  `<!doctype html><title>Rates</title><h1>Rates</h1>${says.map((s) => `<p>${s}</p>`).join("")}\n`;
const HEIGHT = 844;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const propose = async (
    branch: string,
    title: string,
    content: string,
    was: object,
  ): Promise<number> => {
    await tool(team, token, "commit_files", {
      repo: REPO,
      branch,
      from: "main",
      message: title,
      edits: [{ path: "hire/rates.html", content, ...was }],
    });
    const made = await tool(team, token, "open_pull_request", {
      repo: REPO,
      head: branch,
      base: "main",
      title,
      body: "You can now read the rates on a phone. Every rule is still there.",
      reviewers: ["mara"],
    });
    return Number(made["number"]);
  };
  const api = async (
    method: string,
    path: string,
    body?: object,
  ): Promise<unknown> => {
    const said = await fetch(`${base}/api/v3/repos/${REPO}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!said.ok) throw new Error(`${path}: ${await said.text()}`);
    return said.json();
  };
  const at = (n: number): string => `${base}/${REPO}/pull/${String(n)}`;

  await page.goto(
    at(
      await propose(
        "agents/rates",
        "The rates page",
        rates("Bring the boat back by six.", LOST, "Dogs are welcome."),
        { base: null },
      ),
    ),
  );
  await page.locator(".btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();

  const n = await propose(
    "agents/rates-phone",
    "The rates are easier to read on a phone",
    rates("Bring the boat back by six.", "Dogs are welcome."),
    {},
  );
  const others = [
    await propose(
      "agents/rates-dogs",
      "Dogs in the rates",
      rates("Bring the boat back by six.", LOST, "Dogs are very welcome."),
      {},
    ),
    await propose(
      "agents/rates-late",
      "Later hours in the rates",
      rates("Bring the boat back by eight.", LOST, "Dogs are welcome."),
      {},
    ),
  ];
  const { head } = (await api("GET", `/pulls/${String(n)}`)) as {
    head: { sha: string };
  };
  const report = (name: string, more: object) =>
    api("POST", "/check-runs", { name, head_sha: head.sha, ...more });
  await report("links", { status: "completed", conclusion: "success" });
  await report("spelling", { status: "completed", conclusion: "success" });

  // The overlap is worked out after the push, so the page is asked until it has both.
  const overlaps = page.locator("[data-overlaps='2']");
  for (let i = 0; i < 40; i++) {
    await page.goto(at(n));
    if ((await overlaps.count()) > 0) break;
    await page.waitForTimeout(1000);
  }
  const box = page.locator("#merge");
  const text = async (): Promise<string> =>
    (await box.innerText()).replace(/\s+/g, " ");
  const views = async (
    name: string,
    look: (as: string) => Promise<void>,
  ): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        const as = `${name}-${String(width)}-${colorScheme}`;
        await page.setViewportSize({ width, height: HEIGHT });
        await page.emulateMedia({ colorScheme });
        await page.goto(at(n));
        await look(as);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${as}: the page fits`, over <= 0, over);
      }
  };
  /** Merge at the bottom of the screen, as somebody's thumb finds it. */
  const toMerge = () =>
    page.evaluate(
      `document.querySelector("#merge .mb-go").scrollIntoView({ block: "end" })`,
    );

  await views("quiet", async (as) => {
    const says = await text();
    check(
      `${as}: a line each`,
      says.includes(
        "2 other branches change the same files, so they may need updating if this merges first",
      ) &&
        says.includes("2 checks passed · reported by mara") &&
        says.includes("No conflicts with main"),
      says,
    );
    check(
      `${as}: which ones is a press away, and said once`,
      !says.includes(`#${String(others[0])}`) && !says.includes("overlaps"),
      says,
    );
    await toMerge();
    const top = await page.evaluate<number>(
      `[...document.querySelectorAll(".words q")].find((q) => q.textContent === ${JSON.stringify(LOST)}).getBoundingClientRect().top`,
    );
    check(
      `${as}: the lost rule and Merge share the screen`,
      top >= 0 && top < HEIGHT,
      top,
    );
    await shot(as);
  });
  await views("opened", async (as) => {
    for (const fold of await box.locator(".mb-checks details > summary").all())
      await fold.click();
    const says = await text();
    check(
      `${as}: opened, each is named`,
      others.every((o) => says.includes(`#${String(o)}`)) &&
        says.includes("spelling"),
      says,
    );
    await toMerge();
    await shot(as);
  });

  await report("prices", { status: "in_progress" });
  await views("running", async (as) => {
    const says = await text();
    check(
      `${as}: a running check is seen without a press`,
      says.includes("1 in progress") &&
        says.includes("prices") &&
        !says.includes("checks passed"),
      says,
    );
    await toMerge();
    await shot(as);
  });
  await report("prices", { status: "completed", conclusion: "skipped" });
  await page.goto(at(n));
  const skipped = await text();
  check(
    "a skipped check is seen without a press",
    skipped.includes("1 skipped or neutral") && skipped.includes("prices"),
    skipped,
  );
  await report("prices", { status: "completed", conclusion: "failure" });
  await views("failed", async (as) => {
    const says = await text();
    check(
      `${as}: a failed check is seen without a press`,
      says.includes("1 failing") && says.includes("prices"),
      says,
    );
    await toMerge();
    await shot(as);
  });

  // The front page draws the same row, opened: whose branch it is, is what its picture is for.
  await page.context().clearCookies();
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const as = `front-${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: HEIGHT });
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.goto(base);
      const drawn = page.locator("figure.overlap");
      check(
        `${as}: it shows whose branch`,
        await drawn.getByText("backend/goals").isVisible(),
      );
      await drawn.scrollIntoViewIfNeeded();
      await shot(as);
    }
}
