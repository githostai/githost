// Changes a token in place and renews it, signed in as mara on the seeded team (scripts/look.ts --walk,
// githost#548): a fine-grained token made narrow, widened by Change… with its value kept, then renewed to a
// new end with a new value shown once; and an agent's token, whose Change… takes only a name and an end.
// Only made-up people and repositories.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(20_000);
  const main = (): Promise<string> => page.locator("main").innerText();
  const says = async (what: string, words: string): Promise<void> => {
    const text = await main();
    check(what, text.includes(words), text.slice(0, 1200));
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  // A narrow token: one repository, read only.
  await page.goto(base + "/settings/tokens?new=1");
  await page.fill("#token-name", "notes-sync");
  await page.check('input[name="repositories"][value="selected"]');
  await page.fill("#token-repos", "harbor/host");
  await page.selectOption("#token-expires", "30");
  await page.selectOption("#perm-contents", "read");
  await page.getByRole("button", { name: "Generate token" }).click();
  await says("the token is made", "Token “notes-sync” created.");
  const secret = await page.locator(".token-secret input").inputValue();

  // Change…: the form as it was made, its end only sooner.
  await page.goto(base + "/settings/tokens");
  await page.getByRole("link", { name: "Change notes-sync" }).click();
  await says("Change… opens filled in", "Change “notes-sync”");
  check(
    "its permissions are as made",
    (await page.locator("#change-perm-contents").inputValue()) === "read",
  );
  await four("token-change-form");
  await page.selectOption("#change-perm-contents", "write");
  await page.fill("#change-name", "notes");
  await page.getByRole("button", { name: "Save changes" }).click();
  await says("it's changed in place", "“notes” is changed. It keeps its value");
  await four("token-changed");

  // The same value still works.
  const still = await fetch(base + "/api/v3/repos/harbor/host", {
    headers: { Authorization: "Bearer " + secret },
  });
  check("its value still works", still.status === 200, still.status);

  // Renew…: a new end and a new value, shown once; the old value ends.
  await page.getByRole("link", { name: "Renew notes" }).click();
  await says("Renew… says what ends", "stops working at once");
  await four("token-renew-ask");
  await page.selectOption("#renew-expires", "90");
  await page.getByRole("button", { name: "Renew “notes”" }).click();
  await says("renewed, shown once", "Token “notes” renewed.");
  await says("one row, its last use kept", "New value not used yet");
  check("no second row for the old value", !(await main()).includes("Revoked"));
  await four("token-renewed");
  const old = await fetch(base + "/api/v3/repos/harbor/host", {
    headers: { Authorization: "Bearer " + secret },
  });
  check("the old value stops", old.status === 401, old.status);

  // Revoked, it's out of the way of what still works, and a press away (githost#916).
  await page.goto(base + "/settings/tokens");
  await page.getByRole("link", { name: "Revoke notes" }).click();
  await page.getByRole("button", { name: "Revoke “notes”" }).click();
  await page.goto(base + "/settings/tokens");
  const live = page.locator(".set-sheet > .set-rows");
  check(
    "it isn't among the active ones",
    !(await live.allInnerTexts()).join().includes("notes"),
  );
  const ended = page.locator("details.token-ended");
  check("the ended ones are folded", !(await ended.locator("ul").isVisible()));
  await four("tokens-folded");
  await ended.locator("summary").first().click();
  check("it's there once opened", (await ended.innerText()).includes("notes"));
  await four("tokens-unfolded");

  // An agent's token: a name and an end, nothing more.
  const r = await page.goto(base + "/settings/tokens?for=harbor/lead");
  check("the agent's tokens open", r?.status() === 200, r?.status());
  const change = page.getByRole("link", { name: /^Change / }).first();
  if ((await change.count()) > 0) {
    await change.click();
    check(
      "an agent's token has no permissions to change",
      (await page.locator("#change-perm-contents").count()) === 0,
    );
    await four("token-change-agent");
  } else check("the agent has a live token to change", false, await main());
}
