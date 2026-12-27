// Who can be assigned, or asked to review: under each agent what it was asked for, found by a word of that (githost#1122),
// on an issue, a new issue and a pull request. The agents and their work are made up.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-assignees-asked.ts
import { signInByLink } from "../tests/signin/claim.ts";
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
    /** Types it, and waits for what's found by what was asked. */
    const search = async (typed: string): Promise<void> => {
      const words = new URLSearchParams({ text: typed }).toString();
      await Promise.all([
        page.waitForResponse((r) => r.url().includes(words)),
        find.fill(typed),
      ]);
      await sec
        .locator("[data-choices-none]", { hasNotText: "Looking" })
        .waitFor({ state: "attached" });
      await page.waitForTimeout(400);
    };
    let reads = 0;
    const count = (r: { url: () => string }): void => {
      if (r.url().includes("/-/read/agents")) reads += 1;
    };
    page.on("request", count);
    await page.goto(`${base}/${REPO}/${path}`);
    check(`${name}: nothing is asked before it's opened`, reads === 0, reads);
    await sec.locator("summary").first().click();
    await sec.locator(".choice-asked").first().waitFor();
    const words = await sec.locator(".choice-asked").allInnerTexts();
    const over = await page.evaluate<number>(
      `(() => {
        const all = [...document.querySelectorAll("section:has(> ${menu}) .choice")];
        return all.slice(1).filter((one, i) => all[i].getBoundingClientRect().bottom > one.getBoundingClientRect().top + 1).length;
      })()`,
    );
    check(`${name}: no row lies over another`, over === 0, over);
    check(
      `${name}: agents say what they were asked for`,
      words.some((t) => t.startsWith("You asked: ")),
      words.length,
    );
    const all = await shown.count();
    if (name === "pull") {
      // A pull request's page asks for itself again as it's read: the words are still there after that.
      await page.waitForResponse((r) => r.url() === page.url(), {
        timeout: 90_000,
      });
      await page.waitForTimeout(1_000);
      const still = await sec.locator(".choice-asked").count();
      check(
        "pull: the words outlive the page's next reading",
        still > 0,
        still,
      );
    }
    await four(`${name}-open`, menu);
    for (const typed of ["ferry", "last ferry", "tide-ta"]) {
      await search(typed);
      const left = await shown.allInnerTexts();
      check(
        `${name}: “${typed}” finds it`,
        left.length < all &&
          left.some((t) => t.includes("tide-tables") && t.includes(ASKED)),
        left,
      );
      check(
        `${name}: with “${typed}” it no longer says that it's the first 100`,
        !(await sec.locator(".menu-filter-note").isVisible()),
      );
      if (typed === "last ferry") await four(`${name}-found`, menu);
    }
    await find.fill("zeppelin");
    await sec.getByText("Nobody matches").waitFor();
    await find.fill("");
    await page.waitForTimeout(400);
    check(`${name}: cleared, all are back`, (await shown.count()) >= all, all);
    await search("ferry");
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

  // ines may assign there, and doesn't answer for the agent: she's told its name, and nothing of what it was asked.
  const admin = async (
    method: string,
    path: string,
    token: string,
    body: unknown,
  ): Promise<string> => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    check(`${method} ${path}`, r.ok, r.ok ? r.status : text.slice(0, 200));
    return text;
  };
  await admin("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = JSON.parse(
    await admin("POST", "/api/admin/signin/links", seed.session, {
      login: "ines",
    }),
  ) as { url: string };
  const ines = await signInByLink(base, link.url, "ines", "ines");
  await admin("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "member",
  });
  await admin("PUT", `/api/v3/repos/${REPO}/collaborators/ines`, seed.token, {
    permission: "push",
  });
  await page.context().clearCookies();
  await page
    .context()
    .addCookies([{ name: "githost_session", value: ines.session, url: base }]);
  await page.goto(`${base}/${REPO}/issues/${String(number)}`);
  const sec = page.locator("section:has(> #side-assignees)");
  const answer = (): Promise<unknown> =>
    page.waitForResponse((r) => r.url().includes("/-/read/agents"));
  // Who can be assigned is told to her once harbor has heard that she's joined.
  const edit = sec.locator("summary").first();
  for (let i = 0; i < 30 && !(await edit.isVisible()); i++) {
    await page.waitForTimeout(1_000);
    await page.reload();
  }
  check("ines: she may assign", await edit.isVisible());
  await Promise.all([answer(), edit.click()]);
  await page.waitForTimeout(400);
  const row = sec.locator(`.choice:has(input[value="${who}"])`);
  await Promise.all([
    answer(),
    sec.locator("input[type=search]").fill("tide-tables"),
  ]);
  await row.waitFor();
  const under = await row.locator(".choice-asked").allInnerTexts();
  check(
    "ines: nothing of what it was asked",
    !/ferry/.test(under.join()),
    under,
  );
  await Promise.all([
    answer(),
    sec.locator("input[type=search]").fill("last ferry"),
  ]);
  await sec.getByText("Nobody matches").waitFor();
  check(
    "ines: “last ferry” finds nobody",
    (await sec.locator(".choice:not([hidden])").count()) === 0,
  );
  await shot("ines-finds-nobody");
  const herself = await fetchPeople(page, REPO, "ines");
  check("ines: she finds herself", herself.includes("ines"), herself);
}

/** Whom the list's own read finds for `typed`, as the page's reader. */
async function fetchPeople(
  page: Walk["page"],
  repo: string,
  typed: string,
): Promise<string[]> {
  const at = new URL("/-/read/agents", page.url());
  at.search = new URLSearchParams({ repo, asked: "1", text: typed }).toString();
  const r = await page.request.get(at.href);
  const { people } = (await r.json()) as { people: { login: string }[] };
  return people.map((p) => p.login);
}
