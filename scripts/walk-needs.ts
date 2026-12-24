// Just the agents Home counts (githost#388): "6 agents aren't getting messages" and which 6, as mara on the made-up team.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-needs.ts
import { UNHEARD_LATE_MS } from "../packages/lib/src/unheard.ts";
import type { Walk } from "./look.ts";

interface Needs {
  readonly groups: readonly {
    readonly need: string;
    readonly why: string | null;
    readonly agents_count: number;
    readonly lead: unknown;
  }[];
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  const four = async (name: string, path: string): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + path);
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };

  const read = async (): Promise<Needs["groups"]> => {
    const r = await fetch(`${base}/api/v3/user/home/needs`, {
      headers: { authorization: `Bearer ${seed.token}` },
    });
    return ((await r.json()) as Needs).groups;
  };
  // Those that wait for a lead are on that lead's entry.
  const counted = (
    groups: Needs["groups"],
    need: string,
    why: string | null,
  ): number =>
    groups
      .filter(
        (g) =>
          g.need === need &&
          g.why === why &&
          !((need === "stuck" || need === "idle") && g.lead !== null),
      )
      .reduce((sum, g) => sum + g.agents_count, 0);
  // Home stays quiet about an agent that may come back by itself, for twenty minutes (lib's unheard.ts), longer than the team
  // is up. To see the late ones, walk a scratch commit with that at 75 seconds: this then waits for some.
  const late = async (): Promise<number> =>
    counted(await read(), "unheard", "late");
  const seesLate = UNHEARD_LATE_MS < 5 * 60_000;
  if (seesLate) {
    // The seed leaves only routes-tests unheard. These two took their deliveries once and nobody takes any for them now, so
    // a message each makes them late too.
    for (const name of ["product-head", "keys-lead"]) {
      const sent = await fetch(`${base}/api/v3/users/harbor/${name}/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${seed.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "Tell me when you've read this." }),
      });
      check(`mara writes to ${name}`, sent.ok, sent.status);
    }
    for (let left = 80; left > 0 && (await late()) < 2; left--)
      await page.waitForTimeout(3000);
    const now = await read();
    check(
      "some have gone too long without messages",
      counted(now, "unheard", "late") >= 2,
      {
        late: counted(now, "unheard", "late"),
        recent: counted(now, "unheard", "recent"),
      },
    );
  }
  const groups = await read();
  const seen = new Set<string>();
  for (const { need, why } of groups) {
    const key = [need, ...(why === null ? [] : [why])].join("-");
    if (seen.has(key)) continue;
    seen.add(key);
    // What was asked is on Agents.
    if (need === "asks") continue;
    const path = `/agents/needs?${new URLSearchParams({ need, ...(why === null ? {} : { why }) }).toString()}`;
    // A message counts as unheard once it has waited a while, so the number can change between two reads.
    const before = counted(await read(), need, why);
    await page.goto(base + path);
    const after = counted(await read(), need, why);
    const title = await page.locator("h1").innerText();
    const rows = await page.locator(".said-list > li").count();
    check(
      `${key}: as many rows as are counted, 20 at most`,
      [before, after].some((n) => rows === Math.min(n, 20)),
      { title, rows, before, after },
    );
    if (after > 0) await four(key, path);
  }
  check("something needs mara", seen.size > 0, [...seen]);
  // From Home, an entry about several agents opens just those, as many as it says.
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(base);
    const several = page.locator('main a[href^="/agents/needs"]');
    const count = await several.count();
    if (seesLate)
      check(
        `Home leads to the agents it counts, at ${String(width)}`,
        count > 0,
      );
    await shot(`home-${String(width)}`, true);
    for (let i = 0; i < count; i++) {
      const link = several.nth(i);
      const heading = link.locator("xpath=ancestor::li[1]//h3");
      const entry = await (
        (await heading.count()) > 0 ? heading : link
      ).innerText();
      await link.click();
      await page.waitForURL("**/agents/needs**");
      const title = await page.locator("h1").innerText();
      check(
        `"${entry}" opens a list by that name`,
        title.includes(entry),
        title,
      );
      await page.goto(base);
    }
  }

  // One press for all that need a restart.
  if (!seesLate) {
    await four("none", "/agents/needs?need=stuck&why=disk-full");
    return;
  }
  const deaf = "/agents/needs?need=unheard&why=late";
  await page.goto(`${base}/agents/needs?need=unheard`);
  check(
    "a link without the cause leads to those late",
    (await page.locator("h1").innerText()).includes("getting messages"),
  );
  const all = page.getByRole("link", {
    name: /^Restart (all \d+|\d+ of them)…$/,
  });
  check("one press restarts them all", (await all.count()) === 1);
  if ((await all.count()) === 1) {
    await four("restart-all", `${deaf}&confirm=restart#restart`);
    const named = await page.locator('input[name="agent"]').count();
    await page.locator(".confirm button[type=submit]").click();
    await page.waitForURL(/\/agents\/restarted\?/);
    const heading = page.locator("h1");
    const first = await heading.innerText();
    const rows = await page.locator(".said-list > li").count();
    check(
      "the page after it says they're restarting, and has each of them",
      first === `Restarting ${String(named)} agents` && rows === named,
      { named, rows, first },
    );
    await shot("restarted-all-1440-light");
    await page.setViewportSize({ width: 390, height: 900 });
    await shot("restarted-all-390-light");
    // Nothing runs them here, so once a start should be over the page has to say that it's taking long, by itself.
    const then: string[] = [first];
    for (let left = 60; left > 0; left--) {
      await page.waitForTimeout(3000);
      const now = await heading.innerText();
      if (now !== then.at(-1)) then.push(now);
      if (now.includes("still starting") || now.includes("back")) break;
    }
    check(
      "left alone, the page says that they're taking long",
      then.at(-1) !== first,
      then,
    );
    await four(
      "restarted-later",
      new URL(page.url()).pathname + new URL(page.url()).search,
    );
  }
  // One whose computer is off, as the page after the press has it: it isn't back, and its row says what it waits for.
  await page.goto(`${base}/agents/restarted?agent=harbor/reef-build&since=0`);
  const off = await page.locator("h1").innerText();
  const row = await page.locator(".said-list > li").innerText();
  check(
    "one whose computer is off isn't said to be back",
    off === "reef-build isn't back" && /waiting for laptop/i.test(row),
    { off, row },
  );
  await four(
    "restarted-off",
    "/agents/restarted?agent=harbor/reef-build&since=0",
  );
  // Some back and one not: which is which has to be seen at a glance.
  const some = `/agents/restarted?${["team-pages", "reef-build", "agent-page"].map((a) => `agent=harbor/${a}`).join("&")}&since=0`;
  await page.goto(base + some);
  const each = await page.locator(".sr-since").allInnerTexts();
  check(
    "each row says first whether that one is back",
    each.length === 3 &&
      each.includes("Running again") &&
      each.includes("Not back"),
    each,
  );
  await four("restarted-some", some);
  await four("none", "/agents/needs?need=stuck&why=disk-full");
}
