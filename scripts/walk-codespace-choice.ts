// A person's own codespace offered on an agent's start form (githost/program#474), for
// `PEOPLES_CODESPACES=open node scripts/look.ts --walk scripts/walk-codespace-choice.ts /codespaces`, signed in as
// mara on the seeded team: a codespace of hers made from /codespaces/new, an agent made, and its start form, where
// the codespace is a choice after her computers with what a start does there and its walls; chosen, the Sessions
// tab names it. Served without containers, no machine comes up behind the codespace, so it reads as not standing
// by, and the line says a start brings it up. Only made-up people and repositories.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(45_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const says = async (what: string, re: RegExp): Promise<void> => {
    const text = await main();
    check(what, re.test(text), text.slice(0, 900));
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  // 1. A codespace of hers, made as a person makes one.
  await page.goto(`${base}/codespaces/new?repo=harbor/host`);
  await page.locator("form[data-cn] button[type=submit]").click();
  await page.waitForLoadState("load");
  const made = page.url().replace(base, "");
  check("a codespace is made", /^\/codespaces\//.test(made), made);
  await page.goto(`${base}/codespaces`);
  const name = (
    await page.locator(".cs-row a[href^='/codespaces/']").first().innerText()
  ).trim();
  check("it's on her list", name !== "", name);

  // 2. An agent made: the step after Create offers the codespace after her computers.
  await page.goto(`${base}/settings/agents?new=1`);
  await page.locator("#agent-login").fill("tern");
  await page.locator("#agent-repo-1").fill("harbor/host");
  await page.locator('button[value="create"]').click();
  await page.waitForLoadState("load");
  await says("it's made", /tern is made/);
  const choice = page.locator("label.wf-choice", {
    hasText: /your codespace/,
  });
  check("the codespace is a choice", (await choice.count()) === 1);
  await choice.locator("input").check();
  await says(
    "it says what a start does there, and the walls",
    /On \S+, your codespace A start brings it up and runs githost-runner there\.( |, then waits for you to sign in to Claude\. )Agents there work under their own names, and can't see your sign-ins or your home folder\./,
  );
  await four("start-form");

  // 3. Chosen on the Sessions tab, its place says it by name.
  await page.goto(`${base}/agents/mara/tern?tab=sessions&where=1`);
  const there = page.locator("label.wf-choice", { hasText: /your codespace/ });
  check("the Sessions tab offers it too", (await there.count()) === 1);
  await there.locator("input").check();
  await four("choose-where");
  await page.getByRole("button", { name: /^Save$/ }).click();
  await page.waitForLoadState("load");
  await says("its place names the codespace", /Runs on \S+, your codespace\./);
  await four("sessions-tab");
}
