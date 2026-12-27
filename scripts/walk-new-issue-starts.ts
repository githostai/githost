// New issue says, above its button, what opening it does for each agent ticked or named (githost#1122): one that starts,
// one only named; and follows what's ticked and typed.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-new-issue-starts.ts
import type { Walk } from "./look.ts";

export const minutes = 6;
const REPO = "harbor/host";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const api = (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> =>
    fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  // One of mara's own that has never run: assigned, it starts.
  const made = await api("POST", "/user/agents", { name: "ferry-times" });
  check("an agent is made", made.ok, made.status);
  const joined = await api(
    "PUT",
    `/repos/${REPO}/collaborators/mara%2Fferry-times`,
    { permission: "push" },
  );
  check("and works here", joined.ok, joined.status);
  const box = page.locator("[data-opening]");
  const lines = async (): Promise<string[]> =>
    (await box.locator(".reach-row").allInnerTexts()).map((t) =>
      t.replace(/\s+/g, " ").trim(),
    );
  const till = async (what: string, is: (l: string[]) => boolean) => {
    for (let i = 0; i < 60 && !is(await lines()); i++)
      await page.waitForTimeout(250);
    const now = await lines();
    check(what, is(now), now);
  };
  const starts = /ferry-times starts on this when you open the issue\./;
  const link = new URLSearchParams({
    title: "The ferry's new times",
    body: "The last ferry goes at 9 now. @tide-tables wrote the old page.",
    assignees: "mara/ferry-times",
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const path = `${base}/${REPO}/issues/new?${link.toString()}`;
  const drawn = await (await page.context().request.get(path)).text();
  check(
    "the page comes with the assignee's line, before any script",
    /ferry-times<\/a><span[^>]*> is assigned this, and may start on it right away\./.test(
      drawn,
    ),
  );
  await page.goto(path);
  await till(
    "its assignee starts, and whom its text names has a line too",
    (l) =>
      l.length === 2 &&
      starts.test(l[0] ?? "") &&
      /tide-tables/.test(l[1] ?? ""),
  );
  const above = await page.evaluate<boolean>(
    `document.querySelector("[data-opening]").getBoundingClientRect().bottom <= [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Open issue").getBoundingClientRect().top`,
  );
  check("it's above the button", above);
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await box.scrollIntoViewIfNeeded();
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`fits ${String(width)}`, over <= 0, over);
      await shot(`opens-for-${String(width)}-${colorScheme}`);
    }
  const people = page.locator("section:has(> #new-assignees)");
  await people.locator("summary").first().click();
  const tick = people.locator('input[name=assignee][value="mara/ferry-times"]');
  await tick.first().uncheck();
  await till(
    "unticked, its line goes",
    (l) => l.length === 1 && !starts.test(l[0] ?? ""),
  );
  await page.locator("#body").fill("The last ferry goes at 9 now.");
  await till("the name taken out, so does the other's", (l) => l.length === 0);
  await tick.first().check();
  await till(
    "ticked again, it's back",
    (l) => l.length === 1 && starts.test(l[0] ?? ""),
  );
  await page.getByRole("button", { name: "Open issue" }).click();
  await page.waitForURL(/\/issues\/\d+/);
  const has = await page.locator("main").innerText();
  check("and it's opened, assigned to it", has.includes("ferry-times"));
}
