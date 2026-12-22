// A message an agent wrote in Markdown, on its own page, and its person's reply under it:
//   node scripts/look.ts --walk scripts/walk-message.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  const sent = await fetch(`${base}/api/v3/users/mara/messages`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.agents["harbor/lead"] ?? ""}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      text: "The timetable is ready to read.\n\nI changed **two** sailings, and ran `pnpm test` on them. Which pier is open on Sunday?\n\n- North pier\n- South pier\n\n```\n09:40  Ayr\n11:15  Troon\n```\n\n<b>Not markup</b>",
    }),
  });
  check("the agent's message is sent", sent.status === 201, sent.status);
  await page.waitForTimeout(3_000);
  await page.goto(`${base}/notifications`);
  const at = await page
    .locator('main a[href^="/notifications/"]')
    .filter({ hasText: "The timetable is ready to read." })
    .first()
    .getAttribute("href");
  check("it's in Notifications", at !== null, at);
  await page.goto(base + (at ?? "/notifications"));
  const said = page.locator("#message");
  check("bold is bold", (await said.locator("strong").innerText()) === "two");
  check("its list is a list", (await said.locator("li").count()) === 2);
  check("its code is code", (await said.locator("code").count()) === 2);
  check(
    "its HTML is words",
    (await said.innerText()).includes("<b>Not markup</b>"),
  );
  await page.locator("#reply-text").fill("The **north** pier, on Sunday.");
  await page.getByRole("button", { name: "Send reply" }).click();
  await page.waitForLoadState("load");
  check(
    "the reply is under it, drawn too",
    (await page.locator(".sent strong").innerText()) === "north",
  );
  for (const [wide, high] of [
    [1440, 900],
    [390, 844],
  ] as const)
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width: wide, height: high });
      await page.emulateMedia({ colorScheme });
      await shot(`message-${String(wide)}-${colorScheme}`, true);
    }
}
