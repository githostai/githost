// Home used signed in on the seeded team: a walk for scripts/look.ts. It makes the Project "Harbor launch"
// (harbor-launch.ts, beside this; the seed has none), waits for the day's spend to be summed, times Home against
// /agents, takes the pictures at 1440 and 390 in light and dark, and follows every link on the page.
//
// Commit this and harbor-launch.ts as scripts/ on a throwaway commit of your branch, then
//   node $CARGO_HOME/../look.ts --mine --walk scripts/home-walk.ts
import { spawnSync } from "node:child_process";
import type { Walk } from "./look.ts";

export default async function walk({
  page,
  context,
  base,
  shot,
  check,
}: Walk): Promise<void> {
  const session =
    (await context.cookies()).find((c) => c.name === "githost_session")
      ?.value ?? "";
  const made = spawnSync(process.execPath, ["scripts/harbor-launch.ts", base], {
    env: { ...process.env, SESSION: session },
    encoding: "utf8",
  });
  check(
    "Harbor launch is made",
    made.status === 0,
    (made.stdout + made.stderr).trim().slice(0, 600),
  );

  // Home's own sum of the day's spend runs every 5 minutes.
  const spend = async (): Promise<string> =>
    await page
      .locator("section[aria-labelledby=spend-h]")
      .innerText()
      .catch(() => "no spend section");
  await page.goto(`${base}/`);
  for (let i = 0; i < 12 && !/\$(?!0\.00)\d/.test(await spend()); i++) {
    await page.waitForTimeout(30_000);
    await page.reload();
  }
  check(
    "the day's spend is summed",
    /\$(?!0\.00)\d/.test(await spend()),
    await spend(),
  );

  for (const path of ["/", "/agents"]) {
    const ms: number[] = [];
    let calls = "";
    for (let i = 0; i < 12; i++) {
      const at = performance.now();
      const r = await page.request.get(base + path);
      ms.push(Math.round(performance.now() - at));
      calls = r.headers()["x-githost-web-subrequests"] ?? "?";
    }
    const sorted = [...ms].sort((a, b) => a - b);
    check(
      `${path} answers in under a second (median ${String(sorted[6])} ms, ${calls} calls)`,
      (sorted[6] ?? 9999) < 1000,
      ms.join(" "),
    );
  }

  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const)
    for (const colorScheme of ["light", "dark"] as const) {
      const v = `${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/`);
      await shot(`home-${v}-first`);
      await shot(`home-${v}`, true);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`Home fits at ${v}`, over <= 0, over);
      if (colorScheme === "dark") continue;
      await page.goto(`${base}/?ready=all`);
      await shot(`ready-all-${v}`, true);
      await page.goto(`${base}/agents`);
      await shot(`agents-${v}`);
    }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${base}/agents`);
  console.log(
    `/agents says:\n${(await page.locator("main").innerText()).slice(0, 3000)}`,
  );
  await page.goto(`${base}/`);
  console.log(`Home says:\n${await page.locator("main").innerText()}`);
  const hrefs = await page.evaluate<string[]>(
    "[...new Set([...document.querySelectorAll('main a[href]')].map((a) => a.href))]",
  );
  for (const href of hrefs.filter((h) => h.startsWith(base))) {
    const r = await page.request.get(href);
    check(`${String(r.status())} ${href.slice(base.length)}`, r.ok());
  }

  // Caught up: the words go, and nothing else does.
  await page.getByRole("button", { name: "I'm caught up" }).click();
  await page.waitForLoadState();
  if (new URL(page.url()).pathname !== "/") await page.goto(`${base}/`);
  check(
    "caught up, Home says nothing is new from the agents",
    (await page.locator("main").innerText()).includes(
      "Nothing new from your agents",
    ),
    await page.locator(".hm-head").innerText(),
  );
  await shot("home-1440-light-caught-up", true);
}
