// Choosing an agent who can work in a repository, in a team of about 200 (githost#900): the box on the Mods page
// offers a few before anything is typed, finds one by its own name, says what each last said it's doing, and takes
// no agent who can't work there. The form that gives a key asks the same way.
//
//   node scripts/look.ts --walk scripts/walk-choose-agent.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  /** Until the box holds `value`; a page's own policy refuses a script given as words, so it's asked again. */
  const holds = async (box: string, value: string): Promise<void> => {
    for (let i = 0; i < 100 && (await page.inputValue(box)) !== value; i++)
      await page.waitForTimeout(100);
    check(`${box} holds ${value}`, (await page.inputValue(box)) === value);
  };
  const mods = `${base}/harbor/host/mods`;
  const box = page.locator("#mod-agent");
  const rows = page.locator("#mod-agent-list [role=option]");
  const picked = page.locator("#mod-agent-who");
  const words = "When somebody files a bug, ask them for the steps.";
  const four = async (
    name: string,
    ready: () => Promise<void>,
  ): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(mods);
        await ready();
        // The whole list can be seen and pressed: nothing around it cuts it off.
        const cut = await page.evaluate<boolean>(`(() => {
          const all = document.querySelectorAll("#mod-agent-list [role=option]");
          const row = all[all.length - 1];
          row.scrollIntoView({ block: "nearest" });
          const at = row.getBoundingClientRect();
          const hit = document.elementFromPoint(at.x + 20, at.y + at.height / 2);
          all[0].scrollIntoView({ block: "nearest" });
          return !row.contains(hit);
        })()`);
        check(`${name}: the last one offered can be pressed`, !cut);
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };

  await four("first", async () => {
    await box.click();
    await rows.first().waitFor();
  });
  const first = await rows.allInnerTexts();
  check("ten are offered before anything is typed", first.length === 10, first);
  check(
    "whose work changed last, not the first by name",
    first.some((t) => t > "harbor/c"),
    first.map((t) => t.split("\n")[0]),
  );

  await four("typed", async () => {
    await box.fill("docs");
    await rows.first().waitFor();
    await page.waitForTimeout(500);
  });
  const typed = await rows.allInnerTexts();
  check(
    "each one offered has it in its name",
    typed.length > 0 &&
      typed.every((t) => (t.split("\n")[0] ?? "").includes("docs")),
    typed,
  );

  // By the keyboard alone: down to the second, Enter takes it and sends nothing.
  await box.fill("bench-1");
  await rows.nth(1).waitFor();
  await page.waitForTimeout(500);
  await box.press("ArrowDown");
  await box.press("ArrowDown");
  const second = (await rows.nth(1).innerText()).split("\n")[0] ?? "";
  await box.press("Enter");
  check(
    "the arrows and Enter take one, and it's said under the box",
    second.startsWith(await box.inputValue()) &&
      (await picked.innerText()).includes(await box.inputValue()) &&
      page.url() === mods,
    [second, await box.inputValue(), await picked.innerText()],
  );

  // One past the first hundred by name, by its own name alone.
  await box.fill("team-pages");
  await box.press("Tab");
  await page.waitForTimeout(1000);
  check(
    "a name alone is made whole, though it's past the first hundred",
    (await box.inputValue()) === "harbor/team-pages",
    [await box.inputValue(), await picked.innerText()],
  );

  // The middle of a name, as somebody who knows the team's work but not how its names start.
  await box.fill("tests");
  await rows.filter({ hasText: "harbor/routes-tests" }).waitFor();

  // A name nobody has is answered as it's typed.
  await box.fill("zz");
  await picked.waitFor();
  check(
    "nobody by that name is said",
    (await picked.innerText()).startsWith("No agent that can work"),
    await picked.innerText(),
  );

  // One who can't work here: said on the way, and refused with the words kept.
  await page.fill("#mod-words", words);
  await box.fill("harbor/nobody-at-all");
  await page.getByRole("button", { name: "Write the issue" }).click();
  await page.locator("#mod-agent-why").waitFor();
  check(
    "one who can't is refused, and what was typed is kept",
    (await page.inputValue("#mod-words")) === words &&
      (await box.inputValue()) === "harbor/nobody-at-all",
  );
  await shot("refused-1440-dark");

  await box.fill("lead");
  await box.press("Tab");
  await holds("#mod-agent", "harbor/lead");
  await page.getByRole("button", { name: "Write the issue" }).click();
  await page.waitForURL((u) => u.pathname.endsWith("/issues/new"));
  check(
    "the issue is filled in for the agent chosen",
    page.url().includes("assignees=harbor%2Flead"),
    page.url(),
  );

  // The form that gives a key asks the same way: an organization's own agents, or a repository for any agent there.
  const org = `${base}/orgs/harbor/settings/keys`;
  await page.goto(`${org}/new`);
  await page.fill("#key-name", "DEPLOY_TOKEN");
  await page.fill("#key-key", "not-a-real-key-1");
  await page.fill("#key-hosts", "deploy.example.com");
  await page.locator("[name=requests]").fill("POST /v1/deploys");
  await page
    .getByRole("checkbox", { name: "harbor/lead", exact: true })
    .check();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForURL((u) => /\/keys\/\d+$/.test(u.pathname));
  const to = page.locator("#key-agent");
  const offered = page.locator("#key-agent-list [role=option]");
  const give = `${org}/1?give=1`;
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.goto(give);
      await page.waitForTimeout(500);
      check(
        "the form opens in the box, with nothing over the rest of it",
        (await page.evaluate<string>("document.activeElement?.id ?? ''")) ===
          "key-agent" && (await offered.count()) === 0,
      );
      await to.click();
      await offered.first().waitFor();
      await shot(`key-first-${String(width)}-${colorScheme}`);
      await to.fill("lead");
      await offered.filter({ hasText: "has it already" }).waitFor();
      await shot(`key-has-${String(width)}-${colorScheme}`);
      await to.fill("host");
      await offered
        .filter({ hasText: "Any agent working in harbor/host" })
        .waitFor();
      await shot(`key-repository-${String(width)}-${colorScheme}`);
    }
  await to.press("ArrowUp");
  await to.press("Enter");
  const chosen = await to.inputValue();
  check(
    "the last one offered is a repository, and the arrows take it",
    chosen.startsWith("Any agent working in harbor/"),
    chosen,
  );
  await page
    .getByRole("button", { name: "Cancel" })
    .or(page.getByRole("link", { name: "Cancel" }))
    .click();
  await page.goto(give);
  await to.fill("team-pages");
  await to.press("Tab");
  await holds("#key-agent", "harbor/team-pages");
  await page.getByRole("button", { name: "Give the key" }).click();
  await page
    .getByText(/^Done\./)
    .first()
    .waitFor();
  check(
    "the key is given to the agent named",
    (await page.locator("main").innerText()).includes("harbor/team-pages"),
  );
}
