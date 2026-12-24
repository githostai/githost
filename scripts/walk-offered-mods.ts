// Adding a ready-made mod, and taking it out again, by keyboard alone (githost#881): from the Mods page to the mod's
// own, which says what it would do here, to the button that adds it. One that starts an agent asks which.
//
//   node scripts/look.ts --walk scripts/walk-offered-mods.ts
import type { Walk } from "./look.ts";

const HERE = `(() => {
  const el = document.activeElement;
  if (el === null || el === document.body) return "(the page)";
  const s = getComputedStyle(el);
  const at = el.getBoundingClientRect();
  const say = (el.getAttribute("aria-label") ?? (el.innerText || el.value || el.id || "")).replace(/\\s+/g, " ").slice(0, 80);
  const ring = (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== "none";
  const seen = at.width > 0 && at.bottom > 0 && at.top < innerHeight;
  return el.tagName.toLowerCase() + (el.id === "" ? "" : "#" + el.id) + " " + say + (ring ? "" : " NO RING") + (seen ? "" : " NOT SEEN");
})()`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const mods = `${base}/harbor/host/mods`;
  const here = () => page.evaluate<string>(HERE);
  /** Tabs until the keyboard is on what's wanted, and says every stop that can't be seen. */
  const tabTo = async (what: string, re: RegExp): Promise<void> => {
    const unseen: string[] = [];
    let at = "";
    let n = 0;
    while (!re.test(at) && n++ < 80) {
      await page.keyboard.press("Tab");
      at = await here();
      if (/NO RING|NOT SEEN/.test(at)) unseen.push(at);
    }
    check(`${what} is reached by Tab, in ${String(n)}`, re.test(at), at);
    check(
      `on the way to ${what}, each stop is seen`,
      unseen.length === 0,
      unseen,
    );
  };
  const four = async (name: string, path: string): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(path);
        await page.locator(".trials, .mod-cards").first().waitFor();
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const down = await page.evaluate<number>(
          `(document.querySelector(".offer-go")?.getBoundingClientRect().top ?? 0) + scrollY`,
        );
        console.log(
          `${name} at ${String(width)}: the button is ${String(Math.round(down))} px down, of 900 on the screen`,
        );
      }
  };
  await page.goto(mods);
  await page.evaluate(
    `document.querySelector(".mod-cards").scrollIntoView({ block: "start" })`,
  );
  await shot("ready");
  await four("large", `${mods}/no-large-files`);
  console.log("large says: " + (await page.locator(".offer").innerText()));
  await four("paths", `${mods}/no-home-paths`);
  console.log("paths says: " + (await page.locator(".offer").innerText()));
  await four("build", `${mods}/fix-the-build`);
  console.log("build says: " + (await page.locator(".offer").innerText()));

  // Nobody chosen, and then somebody who can't.
  const box = page.locator("#offer-agent");
  await box.fill("harbor/nobody-at-all");
  await page.keyboard.press("Escape");
  await page.locator(".offer-add button:visible").first().click();
  await page.locator("#offer-agent-why").waitFor();
  check(
    "one who can't work here is refused, and what was typed is kept",
    (await box.inputValue()) === "harbor/nobody-at-all",
    await page.locator("#offer-agent-why").innerText(),
  );
  await shot("build-refused");

  // The whole of it, by keyboard: add one that asks nothing, then take it out.
  await page.goto(mods);
  await tabTo("the ready-made mod", /^a Keep large files out/);
  // The button at the top is the short way there.
  await page.goto(mods);
  await tabTo("Add a mod", /^a Add a mod/);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  await tabTo("the ready-made mod, from Add a mod", /^a Keep large files out/);
  await page.keyboard.press("Enter");
  await page.waitForURL(`${mods}/no-large-files`);
  await page.locator(".trials").waitFor();
  await tabTo("the button that adds it", /^button Add/);
  await page.keyboard.press("Enter");
  await page.waitForURL(
    (u) => u.pathname.includes("/compare/") || u.searchParams.has("did"),
  );
  console.log("after adding: " + page.url());
  await shot("added");
  check("it's added, or on a branch to open", true, await here());
  // In a long list, the message leads to the new one, by the name it was added under.
  await tabTo("the way to what was added", /^a See it below/);
  await page.keyboard.press("Enter");
  const row = page.locator("#mod-no-large-files\\.ts");
  await page.waitForTimeout(500);
  const top = (await row.boundingBox())?.y ?? -1;
  check(
    "it's on the screen, clear of the edge, under its own name",
    top >= 8 &&
      top < 700 &&
      (await row.locator("h2").innerText()).startsWith("Keep large files out"),
    { top, row: await row.innerText() },
  );
  await shot("added-row");
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${mods}#mod-no-large-files.ts`);
  await shot("added-row-390");
  await page.goto(`${mods}?confirm=take-out&file=no-large-files.ts#take-out`);
  const asks = (await page.locator("#take-out").boundingBox())?.y ?? -1;
  check("the question is on the screen, clear of the edge", asks >= 8, asks);
  await shot("take-out-390");
  await page.setViewportSize({ width: 1440, height: 900 });

  // And the question that takes one out.
  await page.goto(mods);
  await tabTo("Take out", /^a Take out/);
  await page.keyboard.press("Enter");
  await page.locator("#take-out").waitFor();
  await page.waitForTimeout(500);
  await shot("take-out");
  check(
    "the question has the keyboard",
    (await here()) !== "(the page)",
    await here(),
  );
  await tabTo("the way out of the question", /^a Cancel|^button Cancel/);
  await page.keyboard.press("Enter");
  await page.waitForURL(`${mods}#mod-stale-work.ts`);
  await page.waitForTimeout(500);
  await tabTo("the same mod's Take out again", /^a Take out/);
  check(
    "Cancel comes back to the mod it was asked about",
    (await here()).includes("stale-work.ts"),
    await here(),
  );
}
