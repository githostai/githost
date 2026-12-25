// The box that asks for a login (githost#889): it suggests as somebody types, by keys and by touch, says who was
// picked, and sends exactly what was typed when nobody was chosen.
//
//   node scripts/look.ts --walk scripts/walk-login-box.ts
import type { Page } from "playwright-core";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  // Two members and two who aren't, their logins alike.
  const people = ["marlow", "marin", "marcel", "mar"];
  for (const who of people)
    await send("PUT", `/admin/accounts/${who}`, { token: false });
  for (const who of ["marlow", "marin"])
    await send("PUT", `/admin/orgs/harbor/members/${who}`, { role: "member" });
  await send("POST", "/v3/orgs/harbor/teams", { name: "gauge" });
  const ask = async <T>(query: string): Promise<T> =>
    (await send<{ data: T }>("POST", "/graphql", { query })).data;
  const org = await ask<{ organization: { id: string } }>(
    '{ organization(login: "harbor") { id } }',
  );
  const made = await ask<{
    createProjectV2: { projectV2: { number: number } };
  }>(
    `mutation { createProjectV2(input: { ownerId: "${org.organization.id}", title: "Tide tables" }) { projectV2 { number } } }`,
  );
  const project = `/orgs/harbor/projects/${String(made.createProjectV2.projectV2.number)}/settings/access`;

  const parts = (on: Page) => {
    const box = on.locator("[data-login-box]").first();
    const form = on.locator("form", { has: on.locator("[data-login-box]") });
    return {
      input: box.locator("input"),
      rows: box.locator("[role=option]"),
      picked: form.locator("[data-login-picked]").first(),
    };
  };
  const words = async (on: Page): Promise<string[]> =>
    (await parts(on).rows.allInnerTexts()).map((t) =>
      t.replaceAll(/\s+/g, " ").trim(),
    );
  const line = async (on: Page): Promise<string> =>
    (await parts(on).picked.innerText()).replaceAll(/\s+/g, " ").trim();
  /** Types `text` from empty, and waits until the list holds `row`. */
  const type = async (on: Page, text: string, row: string): Promise<void> => {
    const { input, rows } = parts(on);
    await input.fill("");
    await input.pressSequentially(text, { delay: 30 });
    await rows.filter({ hasText: row }).first().waitFor();
    await on.waitForTimeout(450);
  };
  /** How far down the page every control stands, the box's own suggestions apart. */
  const stands = async (on: Page): Promise<string> =>
    JSON.stringify(
      await on.evaluate(
        "[...document.querySelectorAll('main :is(input, button, select, textarea, summary, label)')].filter((e) => e.offsetParent !== null && e.closest('.suggest') === null).map((e) => (e.innerText || e.name || e.id).slice(0, 24) + ' ' + String(Math.round(e.getBoundingClientRect().top + scrollY)))",
      ),
    );
  const dark = async (on: Page): Promise<void> => {
    await on.emulateMedia({ colorScheme: "dark" });
  };

  // A Project's Access, by keys.
  await page.goto(base + project);
  const at = parts(page);
  await type(page, "mar", "marcel");
  const seen = await words(page);
  check(
    "members come first, then everybody else",
    seen.slice(0, 3).every((t) => t.includes("in harbor")) &&
      seen.some((t) => t.includes("marcel") && !t.includes("in harbor")),
    seen,
  );
  check(
    "a login typed whole says who it is while the list is open",
    (await line(page)).includes("Not in harbor."),
    await line(page),
  );
  await shot("list-1440-light");
  await at.input.press("ArrowDown");
  const first = await at.rows.first().getAttribute("aria-selected");
  check("the down arrow chooses the first", first === "true", first);
  await at.input.press("Escape");
  check(
    "Escape closes the list and keeps what's typed",
    (await at.rows.count()) === 0 && (await at.input.inputValue()) === "mar",
  );
  await type(page, "marc", "marcel");
  await at.input.press("ArrowDown");
  await at.input.press("Enter");
  await at.picked.filter({ hasText: "Not in harbor." }).waitFor();
  check(
    "Enter takes the chosen one and doesn't send the form",
    (await at.input.inputValue()) === "marcel" && page.url().endsWith(project),
    page.url(),
  );
  await shot("picked-outside-1440-light");
  await dark(page);
  await shot("picked-outside-1440-dark");
  await type(page, "marl", "marlow");
  await shot("list-1440-dark");
  await at.rows.filter({ hasText: "marlow" }).click();
  await at.picked.filter({ hasText: "In harbor." }).waitFor();
  check("a member's line says so", true, await line(page));

  // Nothing is chosen for them: "mar" is a login of its own, and three longer ones are offered above it.
  await type(page, "mar", "marlow");
  const sent = page.waitForRequest((r) => r.method() === "POST");
  await at.input.press("Enter");
  const posted = new URLSearchParams((await sent).postData() ?? "");
  await page.waitForLoadState("load");
  check(
    "a whole login and Enter sends exactly what was typed",
    posted.get("login") === "mar",
    posted.get("login"),
  );

  // A list that changes under a finger: the press just after it counts for nobody.
  await page.goto(base + project);
  await at.input.pressSequentially("mar");
  await at.rows.first().waitFor();
  await at.rows.first().click({ noWaitAfter: true });
  check(
    "a press just after the list changed takes nobody",
    (await at.input.inputValue()) === "mar" && (await at.rows.count()) > 0,
    await at.input.inputValue(),
  );
  await page.waitForTimeout(450);
  // An answer still on its way when somebody chooses doesn't change what they're choosing from.
  await page.route("**/-/read/people?*", async (route) => {
    await new Promise((r) => setTimeout(r, 700));
    await route.continue().catch(() => undefined);
  });
  const before = await words(page);
  await at.input.pressSequentially("l");
  await page.waitForTimeout(300);
  await at.input.press("ArrowDown");
  await page.waitForTimeout(1000);
  const after = await words(page);
  check(
    "a late answer leaves the list alone once somebody is choosing",
    before.join() === after.join(),
    after,
  );
  await page.unroute("**/-/read/people?*");

  // When the lookup fails it's a plain box.
  await page.route("**/-/read/people?*", (route) => route.abort());
  await page.route("**/-/read/who?*", (route) => route.abort());
  await page.goto(base + project);
  await at.input.pressSequentially("marin");
  await page.waitForTimeout(500);
  check(
    "a failed lookup says nothing",
    (await at.rows.count()) === 0 && (await line(page)) === "",
  );
  await page.unroute("**/-/read/people?*");
  await page.unroute("**/-/read/who?*");

  // Agents once there's a slash.
  await page.goto(base + project);
  await type(page, "harbor/", "harbor/");
  const agents = await words(page);
  check(
    "a slash lists the owner's agents",
    agents.length > 0 && agents.every((t) => t.startsWith("harbor/")),
    agents,
  );
  await shot("agents-1440-dark");
  const whole = await page.evaluate(
    "(() => { const l = document.querySelector('.suggest:not([hidden])'); const r = l.getBoundingClientRect(); return l.contains(document.elementFromPoint(r.left + r.width / 2, r.bottom - 12)); })()",
  );
  check("nothing cuts the list off at its foot", whole === true, whole);

  // A wiki link to a page nobody has written is dotted, apart from an ordinary quiet one.
  const saved = await context.request.post(`${base}/harbor/host/wiki/_new`, {
    headers: { origin: base },
    form: {
      name: "Night shift",
      content:
        "Who is on call is in [[Rota]]. The rest is in [the docs](https://githost.ai/docs).\n",
      base: "",
      message: "",
      action: "save",
    },
  });
  if (!saved.ok()) throw new Error(`the wiki page: ${String(saved.status())}`);
  await page.goto(`${base}/harbor/host/wiki/Night-shift`);
  const drawn = await page.evaluate(
    "getComputedStyle(document.querySelector('a.wk-new')).textDecorationStyle",
  );
  check("a link to an unwritten page is dotted", drawn === "dotted", drawn);
  await shot("unwritten-1440-dark");

  // On a phone, with what its keyboard leaves of the screen.
  const browser = context.browser();
  if (browser === null) throw new Error("no browser to open a phone in");
  const phone = await browser.newContext({
    viewport: { width: 390, height: 430 },
    hasTouch: true,
    isMobile: true,
    storageState: await context.storageState(),
  });
  try {
    const p = await phone.newPage();
    p.setDefaultTimeout(30_000);
    await p.goto(base + project);
    const on = parts(p);
    await on.input.tap();
    await type(p, "mar", "marcel");
    const list = await p.locator("[data-login-box] .suggest").boundingBox();
    const input = await on.input.boundingBox();
    const row = await on.rows.first().boundingBox();
    check(
      "above the keyboard, the box and what's suggested are both in view",
      list !== null &&
        input !== null &&
        input.y >= 56 &&
        list.y + Math.min(list.height, 132) <= 430,
      { input, list },
    );
    check(
      "a row is 44 px high at least",
      row !== null && row.height >= 44,
      row?.height,
    );
    await shot("list-390-light", false, p);
    await dark(p);
    await shot("list-390-dark", false, p);
    await on.rows.filter({ hasText: "marcel" }).tap();
    await on.picked.filter({ hasText: "Not in harbor." }).waitFor();
    const under = await on.picked.boundingBox();
    check(
      "and who was picked is in view",
      under !== null && under.y >= 0 && under.y + under.height <= 430,
      under,
    );
    await shot("picked-390-dark", false, p);
    await p.emulateMedia({ colorScheme: "light" });
    await shot("picked-390-light", false, p);

    // Every other page that asks.
    await send("PUT", "/v3/orgs/harbor/codespaces/access", {
      visibility: "selected_members",
      selected_usernames: ["mara"],
    });
    for (const [name, path] of [
      ["repo-access", "/harbor/host/settings/access?add=1"],
      ["org-people", "/orgs/harbor/people"],
      ["team", "/orgs/harbor/teams/gauge"],
      ["org-codespaces", "/orgs/harbor/settings/codespaces"],
      ["blocked", "/settings/blocked_users"],
    ] as const) {
      for (const [size, tab] of [
        ["1440", page],
        ["390", p],
      ] as const) {
        await tab.emulateMedia({ colorScheme: "light" });
        await tab.goto(base + path);
        const box = parts(tab);
        if ((await box.input.count()) === 0) {
          check(`${name} asks for a login`, false, tab.url());
          break;
        }
        await box.input.scrollIntoViewIfNeeded();
        // From before anybody is in the box: an agent aims from the picture it took last (githost#1064).
        const stood = await stands(tab);
        await shot(`${name}-untouched-${size}-light`, false, tab);
        await box.input.focus();
        // A note beside it ("in harbor") once squeezed a login to a letter a line in the narrowest boxes.
        await type(tab, "mar", "marlow");
        await tab.evaluate(
          "for (const n of document.querySelectorAll('.suggest:not([hidden]) .suggest-n')) n.textContent = 'in harbor-stand-in'",
        );
        const lines = await tab.evaluate(
          "[...document.querySelectorAll('.suggest:not([hidden]) .suggest-l')].map((l) => { const r = document.createRange(); r.selectNodeContents(l); return new Set([...r.getClientRects()].map((c) => Math.round(c.top))).size; })",
        );
        check(
          `${name}, ${size}: every login suggested stands on one line`,
          Array.isArray(lines) &&
            lines.length > 0 &&
            lines.every((n) => n === 1),
          lines,
        );
        await shot(`${name}-list-${size}-light`, false, tab);
        await type(tab, "marc", "marcel");
        await box.rows.filter({ hasText: "marcel" }).click();
        await box.picked.filter({ hasText: "marcel" }).waitFor();
        await tab.waitForTimeout(400);
        const says = await line(tab);
        check(
          `${name}, ${size}: the line says who was picked`,
          says.includes("Not in harbor.") === (name !== "blocked"),
          says,
        );
        await shot(`${name}-${size}-light`, false, tab);
        // The line saying who it is once pushed the roles down, and a tap meant for Read left Write chosen (githost#1063).
        const now = await stands(tab);
        check(
          `${name}, ${size}: nothing moves as the box is used and they're recognized`,
          now === stood,
          now === stood ? "" : `${stood} | ${now}`,
        );
        await box.input.fill("");
        await tab.waitForTimeout(300);
        check(
          `${name}, ${size}: nor as the box is emptied`,
          (await stands(tab)) === stood,
        );
        await shot(`${name}-emptied-${size}-light`, false, tab);
      }
    }
  } finally {
    await phone.close();
  }
}
