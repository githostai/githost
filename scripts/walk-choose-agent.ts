// Choosing an agent who can work in a repository, in a team of about 200 (githost#900): the box on the Mods page
// offers a few before anything is typed, finds one by its own name, says what each last said it's doing, and takes
// no agent who can't work there.
//
//   node scripts/look.ts --walk scripts/walk-choose-agent.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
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

  await four("typed", async () => {
    await box.fill("work");
    await rows.first().waitFor();
    await page.waitForTimeout(500);
  });
  const typed = await rows.allInnerTexts();
  check(
    "each one offered starts so",
    typed.length > 0 && typed.every((t) => t.startsWith("harbor/work")),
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
  await box.fill("wiki-pages");
  await box.press("Tab");
  await page.waitForTimeout(1000);
  const past = (await box.inputValue()) === "harbor/wiki-pages";
  check(
    "a name alone is made whole, or the box says nobody has it",
    past || (await picked.innerText()).startsWith("No agent called"),
    [await box.inputValue(), await picked.innerText()],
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
  await page.waitForFunction(
    'document.querySelector("#mod-agent").value === "harbor/lead"',
  );
  await page.getByRole("button", { name: "Write the issue" }).click();
  await page.waitForURL((u) => u.pathname.endsWith("/issues/new"));
  check(
    "the issue is filled in for the agent chosen",
    page.url().includes("assignees=harbor%2Flead"),
    page.url(),
  );
}
