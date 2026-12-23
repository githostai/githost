// The Agents page stays put while somebody's on it (githost#388): a row says what's so now where it was, a button says
// what's held back, naming who has begun to wait for the reader, and puts the list in order when it's pressed.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-list-stays.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const held = page.locator(".live-held button");
  const names = async (): Promise<string[]> =>
    await page.evaluate<string[]>(
      `[...document.querySelectorAll("[data-live-row]")].map((r) => r.dataset.liveKey)`,
    );
  const say = async (agent: string, text: string): Promise<number> =>
    (
      await fetch(`${base}/api/v3/user/statuses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${seed.agents[agent] ?? ""}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text }),
      })
    ).status;
  let round = 0;
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      round += 1;
      await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/agents`);
      await page.locator("[data-live-page][data-live]").waitFor();
      const before = await names();
      // One from the middle speaks: it belongs near the top now.
      const quiet = before[Math.floor(before.length / 2) - round] ?? "";
      const words = `Round ${String(round)}: the list stays where it is.`;
      const answered = await say(quiet, words);
      const row = page.locator(`[data-live-key="${quiet}"]`);
      await row.filter({ hasText: words }).waitFor();
      check(
        "its row says so where it was",
        JSON.stringify(await names()) === JSON.stringify(before),
        { answered, quiet },
      );
      await held.waitFor();
      const changed = await held.innerText();
      check(
        "and the button says that something changed",
        /^\d+ changed$/.test(changed),
        changed,
      );
      await shot(`changed-${String(width)}-${colorScheme}`);
      const at = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`it fits ${String(width)}`, at <= 0, at);
      if (round === 4) {
        // By keyboard, and somebody new waits for her.
        const asker = before.find(
          (n) => n !== quiet && /worker|docs|pages|keys/.test(n),
        );
        const sent = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${seed.agents[asker ?? ""] ?? ""}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "comment",
              arguments: {
                repo: "harbor/host",
                number: seed.issues["floor"],
                markdown: "@mara Shall I go on with the second half?",
                asks: true,
              },
            },
          }),
        }).then(async (r) => (await r.text()).slice(0, 300));
        const until = Date.now() + 90_000;
        while (
          Date.now() < until &&
          !(await held.innerText()).includes("waiting for you")
        )
          await page.waitForTimeout(1_000);
        const said = await held.innerText();
        check(
          "one that begins to wait is named",
          said === `${(asker ?? "").split("/")[1] ?? ""} is waiting for you`,
          { said, asker, sent },
        );
        await shot("waiting-1440-dark");
        await held.focus();
        await page.keyboard.press("Enter");
        check(
          "pressed, its row has the keyboard",
          (await page.evaluate<string | null>(
            `document.activeElement.dataset.liveKey ?? null`,
          )) === asker,
        );
        await shot("pressed-waiting-1440-dark");
      } else {
        const said = await held.innerText();
        await held.click();
        const after = await names();
        check(
          "pressed, the list is in its new order",
          after.indexOf(quiet) < before.indexOf(quiet),
          [before.indexOf(quiet), after.indexOf(quiet)],
        );
        const on = await page.evaluate<string | null>(
          `document.activeElement.dataset.liveKey ?? null`,
        );
        // The made-up team goes on meanwhile. Where another changed too, the first of them in the new order has it.
        check(
          "and it's at the row that changed",
          said === "1 changed"
            ? on === quiet
            : on !== null && after.indexOf(on) <= after.indexOf(quiet),
          { said, on, quiet },
        );
        await shot(`pressed-${String(width)}-${colorScheme}`);
      }
      check("and the button's gone", !(await held.isVisible()));
    }

  // Home's "Waiting for you": the row she'd press stays where it is while the one above it is seen to in another tab.
  for (const [width, colorScheme] of [
    [390, "light"],
    [1440, "dark"],
  ] as const) {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme });
    await page.goto(base);
    await page.locator("[data-live-page][data-live]").waitFor();
    const before = await names();
    // The first may wait for something else than an answer, such as a computer.
    const close = { name: /^Close without answering/ };
    const asking = await page
      .locator("[data-live-row]")
      .filter({ has: page.getByRole("button", close) })
      .all();
    const asks = await Promise.all(
      asking.map(
        async (row) => (await row.getAttribute("data-live-key")) ?? "",
      ),
    );
    const closed = asks.find((k) => before.indexOf(k) < before.length - 1);
    if (closed === undefined) {
      check(`Home has rows to try this on, at ${String(width)}`, false, before);
      return;
    }
    const below = before[before.indexOf(closed) + 1] ?? "";
    const second = page.locator(`[data-live-key="${below}"]`);
    await second.scrollIntoViewIfNeeded();
    const y = async (): Promise<number> =>
      Math.round((await second.boundingBox())?.y ?? -1);
    const was = await y();
    const also = await page.locator("[data-live-also]").allInnerTexts();
    const other = await page.context().newPage();
    await other.goto(base);
    await other
      .locator(`[data-live-key="${closed}"]`)
      .getByRole("button", close)
      .click();
    await other.waitForLoadState();
    await other.close();
    await held.waitFor({ timeout: 90_000 });
    check(
      `Home's rows stay where they were, at ${String(width)}`,
      JSON.stringify(await names()) === JSON.stringify(before) &&
        Math.abs((await y()) - was) <= 1,
      { closed, below, was, now: await y(), said: await held.innerText() },
    );
    // The next one moves up from "Also waiting for you" into the room: it waited all along.
    const says = await held.innerText();
    const named = / is waiting for you$/.test(says)
      ? says.replace(/ is waiting for you$/, "")
      : undefined;
    check(
      "and the button names nobody who already waited",
      named === undefined || !also.join(" ").includes(named),
      { says, also },
    );
    const who = await page
      .locator("[data-live-also] a[href^='/agents/']")
      .allInnerTexts();
    check(
      "and each that also waits is named once",
      new Set(who).size === who.length,
      who,
    );
    await shot(`home-held-${String(width)}-${colorScheme}`);
    await held.click();
    check(
      "pressed, the one that was seen to is gone",
      !(await names()).includes(closed),
    );
    await shot(`home-pressed-${String(width)}-${colorScheme}`);
  }
}
