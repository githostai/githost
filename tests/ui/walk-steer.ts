// A walk for scripts/look.ts (--walk): writing to an agent from its line on /agents, as mara, on the
// seeded team (scripts/seed-team.ts). She opens lead's box in place, reads who can read it, sends, and
// finds her words under its line; a send whose readers changed is refused with her words kept; and the
// list offers the box nowhere on a repository's public page. Pictures at 1440 and 390, light and dark.
//
//   node $CARGO_HOME/../look.ts --mine --walk tests/ui/walk-steer.ts /agents
import type { Walk } from "../../scripts/look.ts";

const WORDS =
  "Not the whole list at once. Ship the part that works today, then tell me what the rest needs.";

export default async function walk({
  page,
  base,
  seed,
  shot,
  check,
}: Walk): Promise<void> {
  const row = (name: string) => page.locator(`#a-${name}`);
  const way = (name: string) => row(name).locator(".sr-write");
  const box = page.locator("[data-row-box]");
  const text = async (name: string) =>
    ((await row(name).textContent()) ?? "").replace(/\s+/g, " ");
  const both = async (name: string) => {
    for (const [width, height] of [
      [1440, 900],
      [390, 844],
    ] as const)
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ colorScheme });
        await page.evaluate(() =>
          document
            .querySelector("[data-row-box], [data-steer] .st")
            ?.closest("li")
            ?.scrollIntoView({ block: "center" }),
        );
        await shot(`${name}.${String(width)}.${colorScheme}`);
        check(
          `${name} fits ${String(width)}`,
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        );
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  await page.goto(`${base}/agents`);
  // Open in place: no load, the words of who can read it, and the keyboard in the box.
  const here = page.url();
  await way("lead").click();
  await box.waitFor();
  check("opens in place", page.url() === here, page.url());
  check(
    "the box has the keyboard",
    await page.evaluate(() => document.activeElement?.id === "write-text"),
  );
  check(
    "names who can read it",
    (await text("lead")).includes("Only you and lead can read this."),
    await text("lead"),
  );
  await box.locator("textarea").fill(WORDS);
  await both("write");

  // Opening another's keeps these words; so does Escape.
  await way("main-fix").click();
  await row("main-fix").locator("[data-row-box]").waitFor();
  check("one box at a time", (await box.count()) === 1);
  check(
    "names everyone above a worker",
    /Only you, main-fix and those it answers to can read this: [\w-]+((, [\w-]+)* and [\w-]+)?\./.test(
      await text("main-fix"),
    ),
    await text("main-fix"),
  );
  await page.keyboard.press("Escape");
  check("Escape closes it", (await box.count()) === 0);
  check(
    "and goes back to its button",
    await way("main-fix").evaluate((b) => document.activeElement === b),
  );
  await way("lead").click();
  await box.waitFor();
  check("words kept", (await box.locator("textarea").inputValue()) === WORDS);

  // Somebody else has come above it since the box was drawn: nothing goes.
  await box
    .locator("input[name=readers]")
    .evaluate((i) => ((i as HTMLInputElement).value = "mara harbor/nobody"));
  await box.getByRole("button", { name: "Send" }).click();
  await box.getByRole("alert").waitFor();
  check(
    "refused, words kept",
    (await box.locator("textarea").inputValue()) === WORDS,
    await text("lead"),
  );
  await both("changed");
  await box.getByRole("button", { name: "Send" }).click();
  await page.waitForURL(/sent=/);
  await row("lead").locator(".st-words").first().waitFor({ timeout: 30_000 });
  check(
    "her words are under the line",
    (await text("lead")).includes("Ship the part that works today"),
    await text("lead"),
  );
  await both("sent");

  // Every state's box says when it'll be read.
  for (const name of ["keys-door", "runner-pool"]) {
    if ((await row(name).count()) === 0) continue;
    await way(name).click();
    await row(name).locator("[data-row-box]").waitFor();
    await row(name).scrollIntoViewIfNeeded();
    await shot(`state-${name}`);
    check(`${name} says when`, / reads this /.test(await text(name)));
  }

  // Without JavaScript every step is a page: the link opens the box, and the form sends.
  const plain = await page
    .context()
    .browser()
    ?.newContext({
      javaScriptEnabled: false,
      storageState: await page.context().storageState(),
    });
  if (plain !== undefined) {
    const p = await plain.newPage();
    await p.goto(`${base}/agents`);
    await p.locator("#a-main-fix .sr-write").click();
    await p.locator("[data-row-box] textarea").fill("Which test fails?");
    await p
      .locator("[data-row-box]")
      .getByRole("button", { name: "Send" })
      .click();
    check("sends without JavaScript", p.url().includes("sent="), p.url());
    await plain.close();
  }

  // As mara's API sees it, the message is hers and main-fix's: the repository's page has no box.
  await page.goto(`${base}/harbor/host/agents`);
  check(
    "no box on a repository's page",
    (await page.locator("[data-write-open], [data-steer]").count()) === 0,
  );
  await page.goto(`${base}/orgs/harbor/agents`);
  check(
    "the organization's tab has it",
    (await page.locator("[data-write-open]").count()) > 0,
  );
  check("seeded", seed.token !== "");
}
