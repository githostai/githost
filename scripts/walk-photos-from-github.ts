// A real project whose photos GitHub keeps in Git LFS, copied from its page on a phone (githost#1193): the project is here
// with nothing left on GitHub, and a photo opens. Nothing is written into what's kept.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 LOOK_OUT=<folder> node scripts/look.ts --walk scripts/walk-photos-from-github.ts
//
// It downloads the photos on its owner's monthly allowance at GitHub, so FROM is a small one: three photos, 0.3 MB.
import type { Locator } from "playwright-core";
import type { Walk } from "./look.ts";

export const minutes = 8;

const FROM = process.env["FROM"] ?? "jimthoburn/github-lfs-example";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const safari = w.context.browser()?.browserType().name() === "webkit";
  const push = (what: Locator): Promise<void> =>
    safari ? what.tap() : what.click();
  const main = page.locator("main");
  const words = async (): Promise<string> =>
    (await main.innerText()).replaceAll(/\s+/g, " ").trim();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/new/import`);
  await page
    .getByLabel("Project on GitHub", { exact: true })
    .fill(`https://github.com/${FROM}`);
  await push(page.getByRole("button", { name: "Copy it here" }));
  await page.waitForURL((u) => /^\/[^/]+\/[^/]+\/import$/.test(u.pathname));
  const at = page.url();
  const name = new URL(at).pathname.split("/").slice(1, 3).join("/");
  const began = Date.now();
  // The open page follows by itself; what it says on the way is printed, as each may last only a moment.
  let last = "";
  while (Date.now() - began < 5 * 60_000) {
    const now = (await main.locator("h1, h2").allInnerTexts()).join(" | ");
    if (now !== last)
      console.log(
        `${String(Math.round((Date.now() - began) / 1000))} s: ${now}`,
      );
    last = now;
    if (/Copied from GitHub|stopped/.test(now)) break;
    await page.waitForTimeout(300);
  }
  await page.goto(at);
  const done = await words();
  check(
    "the project is here, whole",
    /Copied from GitHub/.test(done) &&
      /The project is here/.test(done) &&
      !/without|Only on GitHub|What didn't come/.test(done),
    done.slice(0, 1200),
  );
  await shot("photos-real-390-light", true);

  const answer = await fetch(
    `${base}/api/v3/repos/${name}/git/trees/HEAD?recursive=1`,
    { headers: { authorization: `Bearer ${seed.token}` } },
  );
  const tree: unknown = await answer.json();
  const entries: unknown =
    typeof tree === "object" && tree !== null
      ? Reflect.get(tree, "tree")
      : undefined;
  const photo = (Array.isArray(entries) ? (entries as unknown[]) : [])
    .map((e) =>
      typeof e === "object" && e !== null ? String(Reflect.get(e, "path")) : "",
    )
    .find((path) => /\.(jpe?g|png|gif)$/i.test(path));
  check("it has a photo", photo !== undefined, { status: answer.status });
  if (photo === undefined) return;
  await page.goto(
    `${base}/${name}/blob/HEAD/${photo.split("/").map(encodeURIComponent).join("/")}`,
  );
  await page.waitForTimeout(3_000);
  const wide = await page.evaluate<number>(
    "Math.max(0, ...[...document.querySelectorAll('main img')].map((i) => i.naturalWidth))",
  );
  await shot("photo-real-390-light", true);
  check("and the photo itself opens", wide > 200, { photo, wide });
}
