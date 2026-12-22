// The browsers a person is signed in on (githost/githost#762), walked on a served githost signed in as mara on
// the seeded team (scripts/look.ts --walk): on Settings › Sign-in methods she finds this browser first, a laptop
// and a script's browser, both opened by her token, in one row for it. Inside, she signs the laptop out: its next
// page asks it to sign in, while this browser, her token and the script's go on. Then she signs this one out from the same list.
import type { Walk } from "./look.ts";

const HERE = "/settings/sign-in";
const LAPTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const COOKIE = /^(?:__Host-)?githost_session$/;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const browser = page.context().browser();
  if (browser === null) throw new Error("the walk needs its browser");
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
  /** A link her full-access token makes, opened in a browser of its own. */
  const byToken = async (userAgent: string) => {
    const r = await fetch(`${base}/api/v3/user/web-session`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ next: HERE }),
    });
    const { url } = (await r.json()) as { url: string };
    const context = await browser.newContext({ userAgent });
    const p = await context.newPage();
    await p.goto(url);
    await p.waitForURL(new RegExp(HERE));
    return { context, page: p };
  };
  const section = page.locator("#browsers");
  const rows = section.locator("li");

  // 1. A laptop, and a script's browser. Both by her token here: the team's own sign-in is the page's.
  const laptop = await byToken(LAPTOP);
  const script = await byToken("walk-script/1.0");
  await page.goto(base + HERE);
  const first = await rows.first().innerText();
  check("this browser is first", /This browser/.test(first), first);
  check(
    "one browser is this one",
    (await section.getByText("This browser", { exact: true }).count()) === 1,
  );
  const tokens = await section.innerText();
  check("one row for the token", /2 browsers/.test(tokens), tokens);
  check(
    "it can be revoked from here",
    (await section
      .getByRole("link", { name: /^Revoke the token / })
      .count()) === 1,
  );
  await four("browsers");
  await section.getByRole("link", { name: "2 browsers" }).click();
  await page.waitForURL(/[?&]by=/);
  const said = await section.innerText();
  check("the laptop by name", /Chrome on Windows/.test(said), said);
  check("a use this recent", /In the last hour/.test(said), said);
  check("the script by name", /A program \(walk-script\)/.test(said), said);
  await four("browsers-of-a-token");

  // 2. Sign the laptop out, from here: nothing else ends.
  await rows
    .filter({ hasText: "Chrome on Windows" })
    .getByRole("button", { name: /^Sign out of Chrome on Windows, signed in/ })
    .click();
  await page.waitForURL(/done=/);
  check(
    "she's still at the token's browsers",
    /[?&]by=/.test(page.url()),
    page.url(),
  );
  const after = await page.locator("main").innerText();
  check(
    "it says what it did",
    /Signed out of Chrome on Windows\. It stops within a minute\./.test(after),
    after.slice(0, 300),
  );
  check(
    "the laptop is gone from the list",
    (await rows.filter({ hasText: "Chrome on Windows" }).count()) === 0,
  );
  await four("browsers-after");
  let landed = "";
  for (let i = 0; i < 14 && !landed.includes("/signin"); i++) {
    await laptop.page.goto(base + HERE);
    landed = laptop.page.url();
    if (!landed.includes("/signin")) await page.waitForTimeout(5_000);
  }
  check("the laptop is asked to sign in", landed.includes("/signin"), landed);
  await script.page.goto(base + HERE);
  check(
    "the other browser goes on",
    script.page.url().endsWith(HERE),
    script.page.url(),
  );
  const token = await fetch(`${base}/api/v3/user`, {
    headers: { authorization: `Bearer ${seed.token}` },
  });
  check("her token goes on", token.status === 200, token.status);

  // 3. The security log says it, without which browser or where.
  await page.goto(`${base}/settings/security-log`);
  const log = await page.locator("main").innerText();
  check(
    "the security log has it",
    /signed out one of (?:your|her|their) browsers/i.test(log),
    log.slice(0, 600),
  );
  check("the log keeps no browser", !/Windows|walk-script/.test(log));

  // 4. This browser's own Sign out is the ordinary one.
  await page.goto(base + HERE);
  await section
    .getByRole("button", { name: "Sign out of this browser" })
    .click();
  await page.waitForLoadState();
  const cookies = await page.context().cookies();
  check(
    "this browser is signed out",
    !cookies.some((c) => COOKIE.test(c.name) && c.value !== ""),
    page.url(),
  );
  await laptop.context.close();
  await script.context.close();
}
