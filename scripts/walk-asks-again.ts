// Types on while githost's answer is still on its way (githost/program#448), on a served githost signed in
// as mara (scripts/look.ts --walk): the forms that ask again when one field changes, each answer held
// for a second and a half as a slow connection would. What's typed meanwhile stays, and is what's saved.
// Only made-up people and work.
import type { Walk } from "./look.ts";

interface Field {
  readonly id: number;
  readonly name: string;
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const api = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(base + path, {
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
    return (text === "" ? undefined : JSON.parse(text)) as T;
  };
  /** Every answer to what matches comes this much later, until it's called off. */
  const slow = async (
    match: RegExp,
    ms = 1_500,
  ): Promise<() => Promise<void>> => {
    await page.route(match, async (route) => {
      const answer = await route.fetch({ maxRedirects: 0 }).catch(() => null);
      await new Promise((r) => setTimeout(r, ms));
      if (answer === null) await route.abort().catch(() => undefined);
      else await route.fulfill({ response: answer }).catch(() => undefined);
    });
    return () => page.unroute(match);
  };
  const part = async (
    what: string,
    run: () => Promise<void>,
  ): Promise<void> => {
    try {
      await run();
    } catch (e) {
      check(what, false, e instanceof Error ? e.message : String(e));
    }
  };

  await part("Start a session", async () => {
    await api("POST", "/api/v3/orgs/harbor/agents", {
      name: "surveyor",
      grant: {
        permissions: { contents: "write", issues: "write" },
        repositories: ["harbor/host", "harbor/trials"],
        budget_usd: 20,
      },
    });
    for (const [repo, role] of [
      ["host", "worker"],
      ["trials", "tester"],
    ] as const)
      await api(
        "PUT",
        `/api/v3/repos/harbor/${repo}/contents/roles/${role}.md`,
        {
          message: `Add the ${role} role`,
          content: Buffer.from(`# ${role}\n\nFinish one piece.\n`).toString(
            "base64",
          ),
        },
      );
    await page.goto(`${base}/agents/harbor/surveyor?tab=sessions&start=1`);
    const fast = await slow(/\/-\/read\/roles/);
    await page
      .getByLabel(/^Issue/)
      .fill(`harbor/host#${String(Object.values(seed.issues)[0])}`);
    // The answer to the issue is on its way as she names the repository herself.
    const program = page.getByLabel("Repository its role is in");
    const role = page.getByLabel("Role", { exact: true });
    await role.locator('option[value="worker"]').waitFor({ state: "attached" });
    await page.locator(".rf-from > summary .rf-c").click();
    await page.getByLabel(/^Issue/).fill("harbor/trials#1");
    await page.waitForTimeout(500);
    await program.fill("harbor/ho");
    await page.waitForTimeout(2_000);
    const now = await program.inputValue();
    check(
      "Start a session: a repository half typed stays as an answer comes",
      now === "harbor/ho",
      now,
    );
    await fast();
  });

  await part("New pull request", async () => {
    for (const branch of ["walk-head", "walk-base"]) {
      const { object } = await api<{ object: { sha: string } }>(
        "GET",
        "/api/v3/repos/harbor/host/git/ref/heads/main",
      );
      await api("POST", "/api/v3/repos/harbor/host/git/refs", {
        ref: `refs/heads/${branch}`,
        sha: object.sha,
      });
    }
    await api("PUT", "/api/v3/repos/harbor/host/contents/walk.md", {
      message: "Add a note",
      content: Buffer.from("A note.\n").toString("base64"),
      branch: "walk-head",
    });
    await page.goto(`${base}/harbor/host/compare?base=main&head=walk-head`);
    await page.locator("#pr-title").fill("Say where the notes go");
    await page.locator("#pr-body").fill("Half a page about why.");
    const pick = page.locator('select[name="base"]');
    await pick.selectOption("walk-base");
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await page.waitForURL(/base=walk-base/);
    const title = await page.locator("#pr-title").inputValue();
    const body = await page.locator("#pr-body").inputValue();
    check(
      "New pull request: another base keeps the title and description",
      title === "Say where the notes go" && body === "Half a page about why.",
      { title, body },
    );
    await four("pr-other-base");
  });

  await part("a Project", async () => {
    await page.goto(`${base}/orgs/harbor/projects`);
    await page.locator("summary", { hasText: "New project" }).first().click();
    await page.fill("#np-title", "Slow answers");
    await page
      .locator('input[name="layout"][value="table"]')
      .check({ force: true });
    await page.getByRole("button", { name: "Create project" }).click();
    await page.waitForURL(/projects\/\d+/);
    const path = new URL(page.url()).pathname.replace(/\/views\/.*$/, "");
    const at = `/api/v3/orgs/harbor/projectsV2/${String(path.split("/").pop())}`;
    for (const name of ["Notes", "Next step"])
      await api("POST", `${at}/fields`, { name, data_type: "text" });
    const fields = await api<Field[]>("GET", `${at}/fields`);
    const field = (name: string): number => {
      const f = fields.find((x) => x.name === name);
      if (f === undefined) throw new Error(`no field ${name}`);
      return f.id;
    };
    const items: number[] = [];
    for (const number of Object.values(seed.issues).slice(0, 2)) {
      const item = await api<{ id: number }>("POST", `${at}/items`, {
        type: "Issue",
        owner: "harbor",
        repo: "host",
        number,
      });
      items.push(item.id);
    }
    await api("PATCH", `${at}/views/1`, {
      visible_fields: ["Title", "Notes", "Next step"].map(field),
    });
    const table = `${base}${path}/views/1`;
    await page.goto(table);
    const cell = (name: string, row: number) =>
      page.locator(`input[aria-label^="${name} of "]`).nth(row);
    const saved = async (): Promise<string> =>
      JSON.stringify(
        await api(
          "GET",
          `${at}/items?fields=${String(field("Notes"))},${String(field("Next step"))}`,
        ),
      );
    /** Whether all of `texts` are saved, soon: two answers may each be slowed twice. */
    const savedSoon = async (...texts: string[]): Promise<boolean> => {
      for (let i = 0; i < 30; i++) {
        const now = await saved();
        if (texts.every((t) => now.includes(t))) {
          await page.waitForTimeout(3_500);
          return true;
        }
        await page.waitForTimeout(500);
      }
      return false;
    };
    const flash = (): Promise<string> =>
      page.locator("[data-pj-flash]").innerText();

    // One cell saved, and the next one half typed as its answer comes: first another row's.
    let fast = await slow(/\/projects\/\d+\/views\/1/);
    await cell("Notes", 0).fill("first");
    await cell("Notes", 1).click();
    await page.keyboard.type("half a though");
    await page.waitForTimeout(3_800);
    const half = await cell("Notes", 1).inputValue();
    check(
      "a table: a cell half typed stays as another's answer comes",
      half === "half a though",
      half,
    );
    await page.keyboard.type("t");
    await page.keyboard.press("Enter");
    check(
      "a table: and is saved whole, once it's done",
      await savedSoon("half a thought"),
      await flash(),
    );
    // Then along one row, each sent before the last one's answer.
    await cell("Notes", 0).fill("along");
    await cell("Next step", 0).click();
    await page.keyboard.type("the row");
    await page.keyboard.press("Enter");
    check(
      "a table: two cells of a row typed quickly are both saved",
      await savedSoon("along", "the row"),
      await flash(),
    );
    // A new item's title, typed and left as another cell is saved.
    const add = page.locator("details[data-pj-add]").first();
    await add.locator("summary").click();
    await add.locator("input[name=title]").fill("A draft to come back to");
    await cell("Notes", 0).fill("again");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(4_000);
    const title = await page
      .locator("details[data-pj-add] input[name=title]")
      .first()
      .inputValue();
    check(
      "a table: a new item's title stays as a cell is saved",
      title === "A draft to come back to" &&
        (await page
          .locator("details[data-pj-add] input[name=title]")
          .first()
          .isVisible()),
      title,
    );
    await fast();

    // Somebody else set the same cell since the page was drawn.
    await page.goto(table);
    await api("PATCH", `${at}/items/${String(items[0])}`, {
      fields: [{ id: field("Notes"), value: "What somebody else wrote" }],
    });
    await cell("Notes", 0).fill("What mara wrote");
    await page.keyboard.press("Enter");
    await page
      .locator("[data-pj-flash]")
      .getByText("Someone changed this meanwhile.")
      .waitFor();
    const said = await flash();
    check(
      "a table: with somebody else's change, both versions are said",
      said.includes("What somebody else wrote") &&
        said.includes("What mara wrote"),
      said,
    );
    check(
      "a table: and nothing is saved over theirs",
      !(await saved()).includes("What mara wrote"),
    );
    await four("cell-both");
    const yours = page.getByRole("button", { name: "Save yours" });
    if ((await yours.count()) > 0) {
      await yours.click();
      check(
        "a table: Save yours saves it",
        await savedSoon("What mara wrote"),
        await flash(),
      );
    }

    // Her session ends as she saves a cell: what she typed is there to try again once she's back.
    // A list ticked slowly, while a cell's answer comes; then ticked and unticked before its own does.
    await page.goto(`${base}${path}/settings/fields/new`);
    await page.getByLabel("Name", { exact: true }).fill("Areas");
    await page.locator("input[name=type][value=MULTI_SELECT]").check();
    await page.locator("#pfn-options").fill("Docks\nTides\nSafety");
    await page.getByRole("button", { name: "Add field" }).click();
    await page.waitForURL((u) => !u.pathname.endsWith("/fields/new"));
    fields.push(
      ...(await api<Field[]>("GET", `${at}/fields`)).filter(
        (f) => f.name === "Areas",
      ),
    );
    await api("PATCH", `${at}/views/1`, {
      visible_fields: ["Title", "Notes", "Next step", "Areas"].map(field),
    });
    const areas = async (): Promise<string> =>
      JSON.stringify(
        await api("GET", `${at}/items?fields=${String(field("Areas"))}`),
      );
    await page.goto(table);
    fast = await slow(/\/projects\/\d+\/views\/1/);
    const list = page.locator(".pjm-list:popover-open");
    const tick = (name: string) =>
      list.locator(`input[data-name="${name}"]`).click();
    await cell("Notes", 1).fill("before the list");
    await page.locator(".pjm-b").first().click();
    await tick("Docks");
    await page.waitForTimeout(4_500);
    check(
      "a list: half ticked, it stays open as another's answer comes",
      (await list.count()) === 1 &&
        (await list.locator('input[data-name="Docks"]').isChecked()),
    );
    await shot("list-half-ticked");
    await tick("Tides");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
    await page.locator(".pjm-b").first().click();
    await tick("Docks");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(8_000);
    const ticked = await areas();
    check(
      "a list: unticked again before its answer, that is what's saved",
      ticked.includes("Tides") && !ticked.includes("Docks"),
      await flash(),
    );
    await fast();

    await page.goto(table);
    const cookies = await page.context().cookies();
    await cell("Next step", 1).fill("typed as it ended");
    await page.context().clearCookies();
    await page.keyboard.press("Enter");
    await page
      .locator("[data-pj-flash]")
      .getByText("Your session ended")
      .waitFor();
    check(
      "a table: and it says what she typed",
      (await flash()).includes("You typed “typed as it ended”."),
      await flash(),
    );
    await four("cell-session-ended");
    await page.context().addCookies(cookies);
    const again = page.getByRole("button", { name: "Try again" });
    if ((await again.count()) > 0) await again.click();
    check(
      "a table: a cell sent as the session ended is saved once she's back",
      await savedSoon("typed as it ended"),
      await flash(),
    );

    // An item's own fields, in its panel and from its issue: somebody else sets one she's typing in.
    const theirs = async (value: string): Promise<void> => {
      await api("PATCH", `${at}/items/${String(items[0])}`, {
        fields: [{ id: field("Notes"), value }],
      });
    };
    const inView = async (
      l: ReturnType<typeof page.locator>,
    ): Promise<boolean> => {
      const at = await l.boundingBox();
      const tall = page.viewportSize()?.height ?? 0;
      return at !== null && at.y >= 0 && at.y + at.height <= tall;
    };
    const issue = String(Object.values(seed.issues)[0]);
    await page.goto(`${base}/harbor/host/issues/${issue}`);
    const own = await page
      .locator('a[href*="/fields?item="]')
      .first()
      .getAttribute("href");
    for (const [name, href] of [
      ["fields-panel", `${path}/views/1?pane=issue&itemId=${String(items[0])}`],
      ["fields-issue", String(own)],
    ] as const) {
      await page.goto(new URL(href, base).href);
      const box = page.locator(".if").getByLabel("Notes", { exact: true });
      await box.fill(`Mine from ${name}`);
      await theirs(`Theirs meanwhile, ${name}`);
      const save = page
        .locator(".if")
        .getByRole("button", { name: "Save", exact: true });
      await save.click();
      await page.waitForLoadState();
      const shown = await page.locator("main").innerText();
      check(
        `${name}: both versions are shown`,
        shown.includes(`Theirs meanwhile, ${name}`) &&
          (await box.count()) === 1 &&
          (await box.inputValue()) === `Mine from ${name}`,
        shown.slice(0, 1500),
      );
      check(
        `${name}: and theirs still stands`,
        (await saved()).includes(`Theirs meanwhile, ${name}`),
      );
      await four(name);
      const go = page.getByRole("link", { name: "Go to Notes" });
      if ((await go.count()) > 0) {
        await page.setViewportSize({ width: 390, height: 900 });
        await go.click();
        check(`${name}: its link leads to the field`, await inView(box));
        await shot(`${name}-gone-to`);
        await page.setViewportSize({ width: 1440, height: 900 });
      } else check(`${name}: the field is in view`, await inView(box));
      if ((await save.count()) === 0) continue;
      await save.click();
      await page.waitForLoadState();
      check(
        `${name}: saved again, it's mine`,
        (await saved()).includes(`Mine from ${name}`),
      );
    }

    // Its Workflows: a switch turned while a filter in another sheet is half typed, and typed on in its own.
    await page.goto(`${base}${path}/workflows`);
    const filters = page.locator('input[name="filter"]');
    const typed = page.locator("#pjw-archive");
    await typed.fill("is:closed updated:<2026-01-0");
    const other = filters.first();
    const id = String(await other.getAttribute("id"));
    fast = await slow(/\/projects\/\d+\/workflows/);
    await page
      .locator("form", { has: page.locator(`#${id}`) })
      .locator("[data-pjw-switch]")
      .click({ force: true, noWaitAfter: true });
    await page.waitForTimeout(300);
    await other.pressSequentially("is:issue", { noWaitAfter: true });
    await page.waitForTimeout(4_500);
    const kept = await page.locator("#pjw-archive").inputValue();
    check(
      "Workflows: a filter half typed stays as another's switch is saved",
      kept === "is:closed updated:<2026-01-0",
      kept,
    );
    const on = await page.locator(`#${id}`).inputValue();
    check(
      "Workflows: and one typed after its own switch is",
      on.endsWith("is:issue"),
      on,
    );
    check(
      "Workflows: each shows its Save",
      await page
        .locator("form", { has: page.locator("#pjw-archive") })
        .getByRole("button", { name: "Save" })
        .isVisible(),
    );
    await fast();
    await four("workflows-kept");
  });
}
