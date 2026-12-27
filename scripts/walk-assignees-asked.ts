// Who can be assigned, or asked to review: under each agent what it was asked for, found by a word of that (githost#1122),
// on an issue, a new issue and a pull request. The agents and their work are made up.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-assignees-asked.ts
import type { Walk } from "./look.ts";

export const minutes = 10;
const REPO = "harbor/host";
const ASKED = "Take the time of the last ferry off the harbor page";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const api = (method: string, path: string, body: unknown) =>
    fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const who = "harbor/tide-tables";
  const set = await api("PUT", `/users/${who}/goal`, { sentence: ASKED });
  check("the goal is set", set.ok, set.status);
  const made = await api("POST", `/repos/${REPO}/issues`, {
    title: "The ferry's new times",
  });
  const { number } = (await made.json()) as { number: number };
  const pulls = await fetch(`${base}/api/v3/repos/${REPO}/pulls?state=open`, {
    headers: { authorization: `Bearer ${seed.token}` },
  });
  const pull = ((await pulls.json()) as { number: number }[])[0]?.number ?? 0;

  const four = async (name: string, at: string): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.locator(at).scrollIntoViewIfNeeded();
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  for (const [name, path, menu, box] of [
    ["issue", `issues/${String(number)}`, "#side-assignees", "assignee"],
    ["new", "issues/new", "#new-assignees", "assignee"],
    ["pull", `pull/${String(pull)}`, "#side-reviewers", "reviewer"],
  ] as const) {
    const sec = page.locator(`section:has(> ${menu})`);
    const row = sec.locator(`.choice:has(input[value="${who}"])`);
    const shown = sec.locator(".choice:not([hidden])");
    const find = sec.locator("input[type=search]");
    let reads = 0;
    const count = (r: { url: () => string }): void => {
      if (r.url().includes("/-/read/agents")) reads += 1;
    };
    page.on("request", count);
    await page.goto(`${base}/${REPO}/${path}`);
    check(`${name}: nothing is asked before it's opened`, reads === 0, reads);
    await sec.locator("summary").first().click();
    await sec.locator(".choice-asked").first().waitFor();
    const words = (await row.locator(".choice-asked").allInnerTexts()).join();
    const over = await sec.locator(".choice").evaluateAll(
      (all) =>
        all.slice(1).filter((one, i) => {
          const above = all[i]?.getBoundingClientRect();
          return (above?.bottom ?? 0) > one.getBoundingClientRect().top + 1;
        }).length,
    );
    check(`${name}: no row lies over another`, over === 0, over);
    check(`${name}: it says what was asked`, words.includes(ASKED), words);
    const all = await shown.count();
    await four(`${name}-open`, menu);
    for (const typed of ["ferry", "last ferry", "tide-ta"]) {
      await find.fill(typed);
      await page.waitForTimeout(1200);
      const left = await shown.allInnerTexts();
      check(
        `${name}: “${typed}” finds it`,
        left.length < all && left.some((t) => t.includes("tide-tables")),
        left,
      );
      if (typed === "last ferry") await four(`${name}-found`, menu);
    }
    await find.fill("zeppelin");
    await sec.getByText("Nobody matches").waitFor();
    await find.fill("");
    await page.waitForTimeout(400);
    check(`${name}: cleared, all are back`, (await shown.count()) >= all, all);
    await find.fill("ferry");
    await page.waitForTimeout(1200);
    await row.locator(`input[name=${box}]`).check();
    if (name === "new") {
      const line = await sec.locator(".side-chosen").innerText();
      check(
        "new: the line names it alone",
        line.includes("tide-tables") && !line.includes("ferry"),
        line,
      );
    }
    if (name === "issue") {
      await sec.getByRole("button", { name: "Apply assignees" }).click();
      await page.locator(`${menu} ~ .side-list`).waitFor();
      const now = await page.locator(`${menu} ~ .side-list`).innerText();
      check("issue: it's assigned", now.includes("tide-tables"), now);
    }
    page.off("request", count);
  }
}
