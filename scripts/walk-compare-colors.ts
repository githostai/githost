// A comparison of many files whose syntax colors aren't ready when its page is made: the page shows every line plain, then
// colors them where they are. A long file, folded until it's asked for, gets its colors the same way, and with
// JavaScript off the page is plain and whole. The answer with the colors is held here until the plain page has been looked at.
//   node scripts/look.ts --walk scripts/walk-compare-colors.ts
import type { Page } from "playwright-core";
import type { Walk } from "./look.ts";

export const minutes = 6;

const REPO = "harbor/host";
const FILES = 40;
/** How many a page opens with: the rest link to theirs. */
const OPEN = 30;
const LONG = "colors/long.ts";

/** What the diff shows. Run in the page, as text: a script here has no DOM types. */
interface State {
  /** Files with their lines on the page. */
  readonly files: number;
  readonly spans: number;
  readonly text: readonly string[];
  readonly tops: readonly number[];
}
const STATE = `({
  files: document.querySelectorAll(".file table.code").length,
  spans: document.querySelectorAll(".file td span[class^='t-']").length,
  text: [...document.querySelectorAll(".file td")].map((c) => c.textContent),
  tops: [...document.querySelectorAll(".file tr")].map((r) => r.getBoundingClientRect().top + scrollY),
})`;
const LONG_SPANS = `document.querySelectorAll('.file[data-path="${LONG}"] td span[class^="t-"]').length`;

const source = (n: number, lines: number): string =>
  Array.from(
    { length: lines },
    (_, i) =>
      `export const value_${String(n)}_${String(i)}: string = "number ${String(i)}"; // line ${String(i)}\n`,
  ).join("");

export default async function walk(w: Walk): Promise<void> {
  const { base, check, context, page, seed, shot } = w;
  const api = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const res = await fetch(`${base}/api/v3/repos/${REPO}${path}`, {
      method,
      headers: { authorization: `Bearer ${seed.token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok)
      throw new Error(
        `${method} ${path}: ${String(res.status)} ${await res.text()}`,
      );
    return res.json();
  };
  const [tip] = (await api("GET", "/commits?per_page=1")) as {
    readonly sha: string;
  }[];
  const sha = tip?.sha ?? "";
  await api("POST", "/git/refs", { ref: "refs/heads/colors", sha });
  const files = [
    ...Array.from({ length: FILES }, (_, n) => ({
      path: `colors/file-${String(n).padStart(2, "0")}.ts`,
      text: source(n, 12),
    })),
    { path: LONG, text: source(99, 600) },
  ];
  for (const f of files)
    await api("PUT", `/contents/${f.path}`, {
      message: `Add ${f.path}`,
      content: Buffer.from(f.text).toString("base64"),
      branch: "colors",
    });
  const at = `${base}/${REPO}/compare?base=${sha}&head=colors`;

  // With JavaScript off, first: a page that doesn't wait starts no coloring either, so the next is as cold.
  const off = await context.browser()?.newContext({
    javaScriptEnabled: false,
    storageState: await context.storageState(),
    viewport: { width: 1440, height: 900 },
  });
  if (off === undefined) throw new Error("no browser");
  const still: Page = await off.newPage();
  await still.goto(at);
  const shown = await still.locator(".file table.code").count();
  const linked = await still.locator("a[data-load-diff]").count();
  check(
    `JavaScript off: ${String(shown)} files show their lines, and ${String(linked)} link to theirs`,
    shown >= OPEN && shown + linked === FILES + 1,
  );
  const lines = await still
    .locator(
      '.file[data-path="colors/file-00.ts"] table.code > tbody > tr:not(.hunk)',
    )
    .count();
  check(`JavaScript off: ${String(lines)} lines in the first`, lines === 12);
  // The long file's own page, by its link. No picture: one waits for the page's own scripts.
  const folded = still.locator(`a[data-load-diff="${LONG}"]`);
  if ((await folded.count()) > 0) {
    await still.goto(
      new URL((await folded.getAttribute("href")) ?? "", base).href,
    );
    const long = await still
      .locator(`.file[data-path="${LONG}"] table.code > tbody > tr:not(.hunk)`)
      .count();
    check(
      `JavaScript off: the long file's ${String(long)} lines`,
      long === 600,
    );
  }
  await off.close();

  for (const [width, colorScheme, query] of [
    [1440, "light", ""],
    [390, "dark", "&diff=split"],
  ] as const) {
    const name = `${String(width)}-${colorScheme}`;
    let open = (): void => undefined;
    const held = new Promise<void>((done) => {
      open = done;
    });
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme });
    const asked: string[] = [];
    await page.route("**/compare-colors?*", async (r) => {
      asked.push(new URL(r.request().url()).search);
      await held;
      await r.continue();
    });
    const began = Date.now();
    await page.goto(`${at}${query}`, { waitUntil: "domcontentloaded" });
    const took = Date.now() - began;
    if ((await page.locator("[data-colors]").count()) === 0) {
      // Every file's colors were made ready by the view before.
      check(`${name}: opened again, it comes with its colors`, width !== 1440);
      await page.evaluate(
        `document.querySelector("#files-h").scrollIntoView()`,
      );
      await shot(`on-time-${name}`);
      await page.unroute("**/compare-colors?*");
      continue;
    }
    await page.evaluate(`document.querySelector("#files-h").scrollIntoView()`);
    const before = await page.evaluate<State>(STATE);
    await shot(`plain-${name}`);
    const answered = page.waitForResponse((r) =>
      r.url().includes("/compare-colors?"),
    );
    open();
    await answered;
    await page.waitForTimeout(700);
    const after = await page.evaluate<State>(STATE);
    await shot(`colored-${name}`);
    check(
      `${name}: here in ${String(took)} ms with ${String(before.files)} files and ${String(before.spans)} colored pieces, then ${String(after.spans)}`,
      before.files >= OPEN && after.spans > before.spans,
    );
    if (after.files === before.files) {
      check(
        `${name}: every line says what it said`,
        JSON.stringify(after.text) === JSON.stringify(before.text),
      );
      const moved = after.tops.filter(
        (t, i) => Math.abs(t - (before.tops[i] ?? t)) > 0.5,
      ).length;
      check(`${name}: ${String(moved)} rows moved`, moved === 0);
    }
    const link = page.locator(`a[data-load-diff="${LONG}"]`);
    if ((await link.count()) > 0) {
      await link.click();
      await page
        .locator(`.file[data-path="${LONG}"] td span[class^="t-"]`)
        .first()
        .waitFor({ timeout: 15_000 });
      check(
        `${name}: the long file, asked for, has ${String(await page.evaluate<number>(LONG_SPANS))} colored pieces; colors asked for: ${asked.map((q) => (q.includes("file=") ? "one file" : "the page")).join(", ")}`,
        true,
      );
      await page.evaluate(
        `document.querySelector('.file[data-path="${LONG}"]').scrollIntoView()`,
      );
      await shot(`long-${name}`);
    } else
      check(
        `${name}: the long file loaded by itself`,
        asked.length >= 1,
        asked,
      );
    await page.unroute("**/compare-colors?*");
  }
}
