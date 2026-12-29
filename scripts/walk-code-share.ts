// How far a large project's code is, seen on its page while it really comes from GitHub (githost#1180): nothing is written
// into what's kept, which says "asking" until the code is here. A visitor who may not ask reads that it's on its way.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 LOOK_OUT=<folder> node scripts/look.ts --walk scripts/walk-code-share.ts
//
// FROM is a public project whose code takes minutes: a smaller one (git/git) has arrived within two looks.
import type { Locator } from "playwright-core";
import type { Walk } from "./look.ts";

export const minutes = 20;

const FROM = process.env["FROM"] ?? "kubernetes/kubernetes";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const safari = w.context.browser()?.browserType().name() === "webkit";
  const push = (what: Locator): Promise<void> =>
    safari ? what.tap() : what.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/new/import`);
  await page
    .getByLabel("Project on GitHub", { exact: true })
    .fill(`https://github.com/${FROM}`);
  await push(page.getByRole("button", { name: "Copy it here" }));
  await page.waitForURL((u) => /^\/[^/]+\/[^/]+\/import$/.test(u.pathname));
  const at = page.url();
  const began = Date.now();
  const heading = page.locator("#cc-h");
  /** Every heading the open page came to by itself, in order. */
  const said: string[] = [];
  const looked = new Set<string>();
  let front = "";
  for (;;) {
    const now =
      (await heading.count()) === 0
        ? ""
        : (await heading.innerText()).replaceAll(/\s+/g, " ");
    if (now === "") break;
    if (now !== said.at(-1)) {
      said.push(now);
      console.log(
        `${String(Math.round((Date.now() - began) / 1000))} s: ${now}`,
      );
    }
    const kind = now.replaceAll(/\d+%/g, "share");
    const share = Number(/(\d+)%/.exec(now)?.[1] ?? "0");
    if (!looked.has(kind) && (share === 0 || share > 9)) {
      looked.add(kind);
      const name = `share-${String(looked.size)}`;
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-390-${colorScheme}`, true);
        await page.setViewportSize({ width: 1440, height: 900 });
        await shot(`${name}-1440-${colorScheme}`);
        await page.setViewportSize({ width: 390, height: 844 });
      }
      await page.emulateMedia({ colorScheme: "light" });
      if (share > 9 && front === "") {
        const other = await w.context.newPage();
        await other.goto(at.replace(/\/import$/, ""));
        front = (await other.locator("#cc-h").innerText()).trim();
        await other.close();
      }
    }
    if (Date.now() - began > 12 * 60_000) break;
    await page.waitForTimeout(500);
  }
  const sharesOf = (words: RegExp): number[] =>
    said.flatMap((s) => {
      const share = words.exec(s)?.[1];
      return share === undefined ? [] : [Number(share)];
    });
  const arriving = sharesOf(/^(\d+)% of the code has arrived/);
  const checking = sharesOf(/^Checking the code: (\d+)%/);
  check("the open page's share moves by itself", arriving.length > 1, said);
  for (const [what, shares] of Object.entries({ arriving, checking }))
    check(
      `${what} never goes back`,
      shares.every((share, i) => i === 0 || share > (shares[i - 1] ?? 0)),
      shares,
    );
  check("the front page says it too", /\d+%/.test(front), front);
  await page.goto(at);
  check(
    "then the code is here",
    /The (code|project) is here/.test(await page.locator("main").innerText()),
    said.at(-1),
  );
}
