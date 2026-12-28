// Two agents wait for a computer that's off, and it's removed: Home, the list of those agents and Settings › Computers say which
// computer, what ended it, and what to do, and no button leads to a page that's gone (githost/githost#1156). Then a codespace made
// for agents, on a phone, is opened at the terminal, where Claude's sign-in is; served without containers, only its address is looked at.
//
//   SEED_MORNING=1 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-computer-gone.ts
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";

export const minutes = 15;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(45_000);
  const send = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<string> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const text = await r.text();
    check(`${method} ${path}`, r.ok, r.ok ? r.status : text.slice(0, 300));
    return text;
  };
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (name: string): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(300);
        await shot(`gone-${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}, ${colorScheme}`, over <= 0, over);
      }
    await page.setViewportSize({ width: 390, height: 844 });
  };

  const laptop = await joinComputer(base, {
    session: seed.session,
    name: "mara-old-laptop",
  });
  for (const name of ["gull-hours", "gull-prices"]) {
    await send("POST", "/user/agents", { name, budget_usd: 5 });
    await send("POST", `/users/mara/${name}/sessions`, {
      runner: laptop.id,
      goal: { text: `The ${name} are right` },
    });
  }
  await page.goto(`${base}/settings/runners/${laptop.id}?confirm=remove`);
  await page.locator('button[value="remove"]').last().click();
  await page.waitForTimeout(1_500);

  await page.goto(`${base}/agents/needs?need=stuck&why=computer-removed`);
  await page.waitForTimeout(800);
  const said = await main();
  console.log(`GONE ${said.slice(0, 700)}`);
  check(
    "the computer is named, with who removed it",
    said.includes("You removed mara-old-laptop from githost."),
    said.slice(0, 400),
  );
  check(
    "it doesn't say to put it right",
    !said.includes("Put the computer right"),
  );
  await four("agents");
  await page.getByRole("link", { name: "Add a computer" }).click();
  await page.waitForLoadState("load");
  const list = await main();
  check(
    "the button leads to where one is added, and says who removed the old one",
    /Add a computer/.test(list) && /mara-old-laptop Removed by you/.test(list),
    list.slice(0, 900),
  );
  await four("computers");
  await page.goto(`${base}/`);
  await page.waitForTimeout(800);
  const home = await main();
  check(
    "Home says that turning it on won't help",
    home.includes("turning it on won't bring"),
    home.slice(0, 700),
  );
  await four("home");

  await page.goto(`${base}/codespaces/new?agents=1`);
  await page.locator("form[data-cn] button[type=submit]").click();
  await page.waitForURL(/\/codespaces\/(?!new)/);
  check(
    "a codespace for agents opens at its terminal",
    new URL(page.url()).searchParams.get("view") === "terminal",
    page.url(),
  );
}
