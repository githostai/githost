// A commit whose syntax colors aren't ready when its page is made (githost#796): the page shows its lines plain, then colors
// them where they are. The answer with the colors is held here until the plain page has been looked at.
//   node scripts/look.ts --walk scripts/walk-late-colors.ts
import type { Walk } from "./look.ts";

export const minutes = 5;

const REPO = "harbor/host";

/** What the diff shows: how many colored pieces, what each cell says, and where each row is. */
interface State {
  readonly spans: number;
  /** The line marked as colored already, while it's still there. */
  readonly marked: number;
  /** Lines with words and no color. */
  readonly bare: number;
  readonly text: readonly string[];
  readonly tops: readonly number[];
}
/** Run in the page, as text: a script here has no DOM types. */
const STATE = `({
  spans: document.querySelectorAll(".file td span[class^='t-']").length,
  marked: document.querySelectorAll("[data-was]").length,
  bare: [...document.querySelectorAll(".file tr:not(.hunk) td:last-child")].filter((c) => /[a-z]/.test(c.textContent) && c.querySelector("span") === null).length,
  text: [...document.querySelectorAll(".file td")].map((c) => c.textContent),
  tops: [...document.querySelectorAll(".file tr")].map((r) => r.getBoundingClientRect().top + scrollY),
})`;
/** Each line's colored HTML, as the page has it: only the words' classes, so two pages of one commit compare. */
const LINES = `[...document.querySelectorAll(".file tr:not(.hunk) td:last-child")].map((c) =>
  c.querySelector("[data-was]") !== null ? null : [...c.querySelectorAll("span[class^='t-']")].map((s) => s.className + " " + s.textContent).join("|"))`;
/** Marks one plain line as colored already. */
const MARK = `(() => {
  const cell = [...document.querySelectorAll(".file tr:not(.hunk) td:last-child")].find((c) => c.textContent !== "" && c.querySelector("span") === null);
  const span = document.createElement("span");
  span.className = "t-k";
  span.dataset.was = "";
  span.textContent = cell.textContent;
  cell.replaceChildren(span);
})()`;
/** A row's HTML without its colors. */
const plain = (row: string): string =>
  row.replaceAll(
    /<span class="t-[a-z]"[^>]*>([^<]*(?:<wbr>[^<]*)*)<\/span>/g,
    "$1",
  );

export default async function walk(w: Walk): Promise<void> {
  const { base, check, page, seed, shot } = w;
  const commits = (await (
    await fetch(`${base}/api/v3/repos/${REPO}/commits?per_page=30`, {
      headers: { authorization: `Bearer ${seed.token}` },
    })
  ).json()) as { readonly sha: string }[];
  const looked: { readonly sha: string; readonly late: boolean }[] = [];
  const views = [
    [1440, "light", ""],
    [390, "dark", ""],
    [1440, "dark", "?diff=split"],
    [390, "light", "?diff=split"],
  ] as const;
  for (const { sha } of commits) {
    const view = views[looked.filter((l) => l.late).length];
    if (view === undefined) break;
    const [width, colorScheme, query] = view;
    let open = (): void => undefined;
    const held = new Promise<void>((done) => {
      open = done;
    });
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme });
    // The last answer comes as one whose wait ran out does: with some colors still missing.
    const short = looked.filter((l) => l.late).length === views.length - 1;
    let asked = 0;
    let colored: readonly (string | null)[] = [];
    await page.route("**/colors*", async (r) => {
      asked++;
      await held;
      if (!short) return r.continue();
      const answer = await r.fetch();
      const [first = "", ...rest] = (await answer.text()).split("</tr>");
      await r.fulfill({
        response: answer,
        body: [
          first,
          ...rest.map((row, i) => (i % 2 === 0 ? row : plain(row))),
        ].join("</tr>"),
      });
    });
    await page.goto(`${base}/${REPO}/commit/${sha}${query}`);
    const diff = page.locator("[data-colors]");
    const late = (await diff.count()) > 0;
    looked.push({ sha, late });
    if (late) {
      const state = (): Promise<State> => page.evaluate<State>(STATE);
      const name = `${String(width)}-${colorScheme}${query === "" ? "" : "-split"}`;
      // One line has its colors already, as on a page where some were ready: it's left as it is.
      await page.evaluate(MARK);
      // The diff at the top, so the pictures show it on a phone too.
      await page.evaluate(`document.querySelector(".file").scrollIntoView()`);
      const before = await state();
      await shot(`plain-${name}`);
      const answered = page.waitForResponse((r) => r.url().includes("/colors"));
      open();
      await answered;
      await page.waitForTimeout(500);
      const after = await state();
      colored = await page.evaluate<readonly (string | null)[]>(LINES);
      // The last view's answer is cut by this walk: every other row of it is left plain on purpose.
      await shot(`${short ? "half-missing" : "colored"}-${name}`);
      check(
        `${sha.slice(0, 7)} ${name}: ${String(before.spans)} colored pieces, then ${String(after.spans)}`,
        after.spans > before.spans,
      );
      check(
        `${name}: a line that had its colors kept them`,
        after.marked === 1,
      );
      check(
        `${name}: ${String(after.bare)} lines still plain${short ? ", some never colored" : ""}`,
        !short || after.bare > 0,
      );
      if (short) await page.waitForTimeout(6_000);
      check(`${name}: asked for its colors ${String(asked)} time`, asked === 1);
      check(
        `${sha.slice(0, 7)} ${name}: every line says what it said`,
        JSON.stringify(after.text) === JSON.stringify(before.text),
      );
      const moved = after.tops.filter(
        (t, i) => Math.abs(t - (before.tops[i] ?? t)) > 0.5,
      ).length;
      check(
        `${sha.slice(0, 7)} ${name}: ${String(moved)} of ${String(after.tops.length)} rows moved`,
        moved === 0,
      );
    }
    open();
    await page.unroute("**/colors*");
    if (late) {
      // The same commit again, its colors ready from the start: a line colored late is colored the same.
      const name = `${String(width)}-${colorScheme}${query === "" ? "" : "-split"}`;
      await page.goto(`${base}/${REPO}/commit/${sha}${query}`);
      check(
        `${name}: opened again, it comes with its colors`,
        (await page.locator("[data-colors]").count()) === 0,
      );
      await page.evaluate(`document.querySelector(".file").scrollIntoView()`);
      await shot(`on-time-${name}`);
      const onTime = await page.evaluate<readonly string[]>(LINES);
      const differ = colored.flatMap((c, i) =>
        c === null || c === onTime[i] || (short && c === "")
          ? []
          : [{ line: i, late: c, onTime: onTime[i] }],
      );
      check(
        `${name}: ${String(colored.length)} lines colored late as they are on time`,
        differ.length === 0 && colored.length === onTime.length,
        JSON.stringify(differ.slice(0, 3)),
      );
    }
  }
  check(
    `${String(looked.filter((l) => l.late).length)} of ${String(looked.length)} commits came without all their colors`,
    looked.filter((l) => l.late).length === views.length,
  );
}
