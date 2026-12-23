// A page left open while githost is updated (githost/githost#867), signed in as mara on the seeded team: nothing is
// said while she reads, the new version is taken while the tab is in the background unless something's typed, and an
// update that fixes something harmful says so once, with Reload. The update is made up on the way to the browser: the
// page's answers say another version and another file, and its clock is moved on. Nothing in githost changes.
//
//   node scripts/look.ts --walk scripts/walk-updated.ts
import type { Route } from "playwright-core";
import type { Walk } from "./look.ts";

export const minutes = 15;

export default async function walk(w: Walk): Promise<void> {
  const { context, base, shot, check, seed } = w;
  const pull = `/harbor/host/pull/${String(seed.pulls.listing)}`;
  /** What the next answers say: another version, whether a file of the page's changed, and how many fixes. */
  let now = { version: "", changed: false, fixes: 0 };
  let file = "";
  let opened = 0;

  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  // A tab in the background, and back, by hand: a browser driven like this never hides one.
  await page.addInitScript(`{
    const away = () => sessionStorage.getItem("walk-away") === "1";
    Object.defineProperty(document, "hidden", { get: away });
    Object.defineProperty(document, "visibilityState", { get: () => (away() ? "hidden" : "visible") });
  }`);
  await page.clock.install();
  const answer = async (route: Route): Promise<void> => {
    try {
      const res = await route.fetch();
      let body = await res.text();
      if (now.version !== "")
        body = body.replace(
          /(name="githost-version" content=")[^"]*(" data-fixes=")[^"]*/,
          `$1${now.version}$2${String(now.fixes)}`,
        );
      if (now.changed) {
        file =
          /\/_astro\/Layout\.[\w-]{8}\.css/.exec(body)?.[0] ??
          /\/_astro\/[^"]+?\.[\w-]{8}\.css/.exec(body)?.[0] ??
          "";
        body = body.replaceAll(
          file,
          file.replace(/[\w-]{8}\.css$/, "AAAAAAAA.css"),
        );
      }
      await route.fulfill({ response: res, body });
    } catch (e) {
      console.log(`route: ${String(e).split("\n")[0] ?? ""}`);
    }
  };
  await page.route((u) => u.pathname === pull, answer);
  await page.route(
    (u) => u.pathname.endsWith(".AAAAAAAA.css"),
    (route) =>
      route.fulfill({ status: 200, contentType: "text/css", body: "" }),
  );
  page.on("request", (r) => {
    if (r.url().endsWith("/-/read/opened")) opened++;
  });

  const open = async (): Promise<void> => {
    now = { version: "", changed: false, fixes: 0 };
    await page.goto(base + pull);
    await page.evaluate("sessionStorage.clear(); window.walkSame = true;");
  };
  const same = (): Promise<boolean> =>
    page.evaluate<boolean>("window.walkSame === true");
  const turn = async (away: boolean): Promise<void> => {
    await page.evaluate(
      `sessionStorage.setItem("walk-away", "${away ? "1" : "0"}"); document.dispatchEvent(new Event("visibilitychange"));`,
    );
  };
  /** Minutes pass, with time for what they start to be answered. */
  const pass = async (minutes: number): Promise<void> => {
    for (let i = 0; i < minutes * 2; i++) {
      await page.clock.runFor(30_000);
      await page.waitForTimeout(150);
    }
    await page.waitForTimeout(700);
  };
  const said = page.getByText(/^githost was updated to fix a problem/);

  await open();
  const stamp = await page.evaluate<string>(
    `document.querySelector('meta[name="githost-version"]')?.getAttribute("content") ?? ""`,
  );
  check("the page says which githost drew it", stamp !== "", stamp);

  now = { version: "next-1", changed: true, fixes: 0 };
  await pass(8);
  check(
    "an update says nothing while the page is read",
    (await said.count()) === 0,
  );
  check("and doesn't reload it", await same());
  await turn(true);
  await page.clock.runFor(10_000);
  await turn(false);
  await pass(1);
  check("looking away for ten seconds changes nothing", await same());
  opened = 0;
  await turn(true);
  await pass(1);
  check("in the background, it takes the new version", !(await same()));
  check("and nothing is marked read meanwhile", opened === 0, opened);
  await page.evaluate("window.walkSame = true;");
  await pass(8);
  check("once", await same());

  await open();
  const box = page.locator("textarea:visible").last();
  await box.fill("Half a thought about the listing");
  now = { version: "next-2", changed: true, fixes: 0 };
  await pass(8);
  await turn(true);
  await pass(2);
  check(
    "with something typed, it stays as it is",
    (await same()) &&
      (await box.inputValue()) === "Half a thought about the listing",
  );
  await turn(false);

  await open();
  now = { version: "next-3", changed: false, fixes: 0 };
  await pass(8);
  await turn(true);
  await pass(2);
  check("an update that changed nothing here is let go", await same());
  await turn(false);

  await open();
  now = { version: "next-4", changed: true, fixes: 1 };
  await pass(3);
  check("a fix waits until the update is over", (await said.count()) === 0);
  await pass(5);
  await said.waitFor();
  check(
    "a fix for something harmful is said, once",
    (await said.count()) === 1,
  );
  check(
    "with nothing typed, it says nothing will be lost",
    /You won't lose anything here\.$/.test(await said.innerText()),
    await said.innerText(),
  );
  await pass(3);
  check("and not again", (await said.count()) === 1);
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.emulateMedia({ colorScheme });
      await page.evaluate("scrollTo(0, 0)");
      const wide = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`the words fit ${String(width)}`, wide <= 0, wide);
      await shot(`says-${String(width)}-${colorScheme}`, false, page);
    }
  now = { ...now, changed: false };
  await page.getByRole("button", { name: "Reload" }).click();
  await page.waitForLoadState("load");
  await pass(8);
  check(
    "Reload brings the new version, and it's quiet",
    !(await same()) && (await said.count()) === 0,
  );

  // Signed out in another tab: the page says so, with the way back to where they were, and goes on once they're in.
  await page.setViewportSize({ width: 1440, height: 900 });
  await open();
  const signedIn = await context.cookies();
  await context.clearCookies();
  await pass(1);
  const out = page.getByText(/^You're signed out, so this page isn't kept/);
  check("signed out elsewhere, the page says so", (await out.count()) === 1);
  const back = page.locator(".live-off a");
  check(
    "with the way back in to this page",
    (await back.getAttribute("href")) ===
      `/signin?next=${encodeURIComponent(pull)}`,
    await back.getAttribute("href"),
  );
  await back.focus();
  await pass(2);
  check(
    "said once, and the link keeps the focus",
    (await out.count()) === 1 &&
      (await page.evaluate<boolean>(
        `document.activeElement?.matches(".live-off a") === true`,
      )),
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.emulateMedia({ colorScheme });
      await page.evaluate("scrollTo(0, 0)");
      await shot(`out-${String(width)}-${colorScheme}`, false, page);
    }
  await context.addCookies(signedIn);
  await pass(2);
  check("signed in again elsewhere, it goes on", (await out.count()) === 0);
}
