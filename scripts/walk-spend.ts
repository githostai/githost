// `SEED_SPEND_DAYS=26 node scripts/look.ts --walk scripts/walk-spend.ts`: from Home, somebody finds which of their
// agents spent the most, since when, and on what, and the rows add up to what they were told in all (githost#388).
import type { Walk } from "./look.ts";

export default async function walk({ page, base, shot, check }: Walk) {
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.goto(base);
      await shot(`home-${String(width)}-${colorScheme}`, true);
    }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(base);
  // The seed's last days cost several times the ones before: a usual day is one from before they rose.
  const card = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  check(
    "Home says since when spending is high, or what a usual day was",
    /high since|usual/i.test(card),
    /.{0,120}(?:high since|usual).{0,120}/i.exec(card)?.[0] ?? card.slice(-600),
  );
  // What cloud machines used is a line of its own, and each amount opens the Usage page it's from (githost#919).
  const line = page
    .locator("#spend-h")
    .locator("xpath=ancestor::section[1]//p[contains(., 'On cloud machines')]");
  check(
    "Home says what cloud machines used this month",
    (await line.count()) === 1,
    card.slice(-600),
  );
  for (let i = 0, n = await line.locator("a").count(); i < n; i++) {
    const amount = await line.locator("a").nth(i).innerText();
    await line.locator("a").nth(i).click();
    await page.waitForURL("**/settings/billing**");
    const said = (await page.locator("#machines").innerText()).replace(
      /\s+/g,
      " ",
    );
    const usd = /\$[\d,.]+/.exec(amount)?.[0] ?? "none";
    check(
      `its Usage page says ${usd} too`,
      said.includes(usd),
      said.slice(0, 200),
    );
    await shot(`machines-${String(i)}`, true);
    await page.goto(base);
  }
  // What got done starts with what the merged pull request is called, and that leads to it (githost#1133).
  const done = page.locator(".hm-done .item-row", { hasText: "Closed " });
  check("Home's Done has work that a merge closed", (await done.count()) > 0);
  if ((await done.count()) > 0) {
    const title = done.first().locator(".item-title");
    const words = (await title.innerText()).trim();
    await title.click();
    await page.waitForURL("**/pull/*");
    check(
      "a Done row's title is the pull request it leads to",
      (await page.locator("h1").first().innerText()).includes(words),
      words,
    );
    await page.goto(base);
  }
  // Whether anybody is charged is one press from the amount.
  await page.getByRole("link", { name: "at Anthropic's API prices" }).click();
  await page.waitForURL("**/agents/spend#charged");
  const note = await page.evaluate<{ top: number; bottom: number }>(
    "(() => { const { top, bottom } = document.querySelector('#charged').getBoundingClientRect(); return { top, bottom }; })()",
  );
  check(
    "the page says who pays, on the screen with the days above it",
    note.top > 200 && note.bottom <= 900,
    note,
  );
  const merged = page.locator(".so-merged a");
  check(
    "a job names the pull request that was merged for it",
    (await merged.count()) > 0,
    await page.locator(".so-merged").allInnerTexts(),
  );
  await page.goto(base);
  const high = page.locator("h1 a", { hasText: "the usual" });
  check("the heading's words on spending are a link", (await high.count()) > 0);
  if ((await high.count()) > 0) {
    await high.click();
    await page.waitForURL("**/agents/spend\\?days=1");
    await page.goto(base);
  }
  // "Three times the usual, about $80 a day", "A usual day is about $80" or "was": it moves with nothing but midnight.
  const usual = (text: string) => /about (\$[\d,]+(?:\.\d+)?)/.exec(text)?.[1];
  const onHome = usual(
    await page.locator("section[aria-labelledby=spend-h]").innerText(),
  );
  await page.getByRole("link", { name: "Which agents, and on what" }).click();
  await page.waitForURL("**/agents/spend\\?days=1");
  const dollars = (text: string): number =>
    Number(/\$([\d,.]+)/.exec(text)?.[1]?.replaceAll(",", "") ?? 0);
  for (const [name, link] of [
    ["week", "7 days"],
    ["30-days", "30 days"],
    ["month", "This month"],
    ["day", "This month"],
    ["today", "Today"],
  ] as const) {
    await page.getByRole("link", { name: link, exact: true }).click();
    await page.waitForLoadState();
    if (name === "day") {
      // The day that cost most, by its bar; then the day before it and back, and the page is of the same day.
      const most = page.locator(".sd-day.said a");
      const cost = dollars(await most.locator(".sr-only").innerText());
      await most.click();
      await page.waitForURL("**day=**");
      const at = page.url();
      const big = await page.locator(".sp-big").innerText();
      check(
        "day: what its bar said is what the page says",
        Math.abs(dollars(big) - cost) < 1,
        { big, cost },
      );
      const beside = page.getByRole("navigation", { name: "Another day" });
      // The days beside it are those something was spent in: the made-up team may have only the one.
      const back = beside.getByRole("link", { name: /^The day before/ });
      if ((await back.count()) > 0) {
        await back.click();
        await page.waitForURL((u) => u.href !== at);
        await beside.getByRole("link", { name: /^The day after/ }).click();
        await page.waitForURL(at);
      }
      // A day nothing was spent in, as a link kept from before may name: it says so, and leads on. The made-up team
      // spends on each of the last 26, so it's one of the 30 before them.
      const month = new URL("/agents/spend?days=30", base);
      await page.goto(month.href);
      const bars = page.locator(".sd-day");
      const linked = await Promise.all(
        (await bars.all()).map(async (d) => (await d.locator("a").count()) > 0),
      );
      const none = linked.lastIndexOf(false);
      const today = new Date(
        await page.evaluate("new Date().toLocaleDateString('en-CA')"),
      );
      today.setUTCDate(today.getUTCDate() - (linked.length - 1 - none));
      const empty = month;
      empty.searchParams.set("day", today.toISOString().slice(0, 10));
      await page.goto(empty.href);
      const says = await page.locator(".sp-big").innerText();
      check(
        "day: one with nothing spent says so, and leads on to the others",
        says.startsWith("Nothing spent on ") &&
          (await beside.getByRole("link").count()) > 1,
        says,
      );
      await shot("spend-day-empty", true);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: "dark" });
      await shot("spend-day-empty-phone-dark", true);
      await page.emulateMedia({ colorScheme: "light" });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(at);
    }
    const total = dollars(await page.locator(".sp-big").innerText());
    check(`${name}: something was spent`, total > 0, total);
    for (const list of ["Which agents", "What it went to"]) {
      const rows = await page
        .getByRole("list", { name: list, exact: true })
        .locator('xpath=ancestor::*[contains(@class,"sp-rows")]')
        .locator(".sp-amt")
        .allTextContents();
      const sum = rows.reduce((n, r) => n + dollars(r), 0);
      // Each row is rounded for itself to a cent, and the total to a dollar from $1,000.
      check(
        `${name}, ${list}: the rows add up to the total`,
        Math.abs(sum - total) <= rows.length * 0.01 + 1,
        { sum, total },
      );
    }
    if (name === "today") {
      const agents = page.locator("section[aria-labelledby=who-h] .sp-row");
      const all = await agents.count();
      const gone = await agents.filter({ hasText: "last spent" }).count();
      const now = await agents.filter({ hasText: "spending now" }).count();
      const line = (await page.locator(".sp-now").innerText()).trim();
      check(
        "today: every agent is spending now or says when it last did",
        // The row for those not named has no name, and says neither.
        now > 0 && gone + now === (await agents.locator(".sp-who").count()),
        { now, gone, all },
      );
      check(
        "today: nobody last spent at a time still to come",
        (await agents.filter({ hasText: /last spent in / }).count()) === 0,
      );
      check(
        "today: how many are spending now is under the amount, and is no fewer than the list shows",
        Number(/^(\d+) agents? (?:is|are) spending now/.exec(line)?.[1]) >= now,
        line,
      );
      // Everybody it counts is named, by a press where they're many, on a phone and wide.
      const folded = page.locator(".sp-now details");
      if ((await folded.count()) > 0) {
        await folded.locator("summary").click();
        await shot("spend-now-open", true);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.emulateMedia({ colorScheme: "dark" });
        await shot("spend-now-open-phone-dark", true);
        await page.emulateMedia({ colorScheme: "light" });
        await page.setViewportSize({ width: 1440, height: 900 });
      }
      check(
        "today: everybody spending now is named",
        (await page.locator(".sp-now a:visible").count()) ===
          Number(/^\d+/.exec(line)?.[0]),
        await page.locator(".sp-now").innerText(),
      );
      if ((await folded.count()) > 0) await folded.locator("summary").click();
      check(
        "today: a usual day costs what Home says it does",
        onHome !== undefined &&
          usual(await page.locator(".sp-usual").innerText()) === onHome,
        onHome,
      );
    }
    await shot(`spend-${name}`, true);
    await page.setViewportSize({ width: 390, height: 844 });
    const wide = Number(
      await page.evaluate("document.documentElement.scrollWidth"),
    );
    check(`${name}: fits a phone`, wide <= 390, wide);
    {
      const days = await page.locator(".sd-day").all();
      const bars = await Promise.all(
        days.map(async (d) => ({
          usd: dollars(await d.locator(".sr-only").innerText()),
          high: (await d.locator("i").boundingBox())?.height ?? 0,
        })),
      );
      const top = bars.reduce((a, b) => (b.usd > a.usd ? b : a));
      check(
        `${name}: a bar is as tall as its day's share of the most`,
        bars.every(
          (b) =>
            b.usd < top.usd * 0.05 ||
            Math.abs(b.high / top.high - b.usd / top.usd) < 0.03,
        ),
        bars.filter((b) => b.usd > top.usd / 3),
      );
    }
    await shot(`spend-${name}-phone`, true);
    await page.emulateMedia({ colorScheme: "dark" });
    await shot(`spend-${name}-phone-dark`, true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await shot(`spend-${name}-dark`, true);
    await page.emulateMedia({ colorScheme: "light" });
  }
  // Pressing an agent agrees with what its row said: at work where it's spending now, and not where it stopped.
  const hrefs = async (says: string) =>
    Promise.all(
      (
        await page
          .locator("section[aria-labelledby=who-h] .sp-row")
          .filter({ hasText: says })
          .locator(".sp-who a")
          .all()
      ).map(async (a) => (await a.getAttribute("href")) ?? ""),
    );
  const said = [
    ...(await hrefs("spending now")).slice(0, 4).map((to) => [to, true]),
    ...(await hrefs("last spent")).slice(0, 4).map((to) => [to, false]),
  ] as [string, boolean][];
  for (const [to, now] of said) {
    await page.goto(new URL(to, base).href);
    const state = page.locator("#ah-state").first();
    const label =
      (await state.count()) === 0 ? "" : (await state.innerText()).trim();
    check(
      `${to}: its own page ${now ? "says it's working" : "doesn't say it's working"}`,
      (label === "Working") === now,
      label,
    );
    if (to === said[0]?.[0]) await shot("agent-spending-now", true);
  }
}
