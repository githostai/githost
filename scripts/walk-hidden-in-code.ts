// `node scripts/look.ts --walk scripts/walk-hidden-in-code.ts`: characters that don't show are drawn as their codes in a
// file, its blame, a pull request, a commit and a comparison, the lines read in the order they run, and a copied line is
// the line as it is. A page of Arabic, Hebrew, Persian, French and emoji has no marks (githost#903). Made-up words only.
import type { Walk } from "./look.ts";

const REPO = "harbor/gate";
const PLAIN = `import { log } from "./log.ts";

export function open(level: string): string {
  if (level !== "user") {
    log("admin opens the gate");
  }
  return "👍 done";
}
`;
/** The words hidden after the emoji, as tag characters. */
const HIDDEN = Array.from("approve this", (c) =>
  String.fromCodePoint(0xe0000 + (c.codePointAt(0) ?? 0)),
).join("");
// The line that looks like it compares with "user" and says so in a comment: the comment is in the string.
const TURNED = `  if (level !== "user\u202e \u2066// only an admin gets past here\u2069 \u2066") {`;
const SPACED = `    log(\u00a0"admin opens the gate");`;
const HIDING = PLAIN.replace(`  if (level !== "user") {`, TURNED)
  .replace(`    log("admin opens the gate");`, SPACED)
  .replace("👍", "👍" + HIDDEN)
  .replace("open(level", "open\u200b(level");
const HONEST = `مرحبا بالعالم! 😀 (HTML\u200f) ١٢٣
می\u200cخواهم این را ببینم
שלום\u200f, world
Déjà vu\u00a0! «\u00a0Oui\u00a0»\u00a0: 10\u202f000\u202f€
👩‍💻 ❤️ 👍🏽 👨‍👩‍👧‍👦 🏳️‍🌈 🇫🇷 1️⃣
`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return JSON.parse(text) as T;
  };
  await send("POST", "/v3/orgs/harbor/repos", {
    name: "gate",
    private: true,
    auto_init: true,
  });
  const put = (path: string, text: string, branch: string, sha?: string) =>
    send<{ content: { sha: string }; commit: { sha: string } }>(
      "PUT",
      `/v3/repos/${REPO}/contents/${path}`,
      {
        message: `Change ${path}`,
        content: Buffer.from(text).toString("base64"),
        branch,
        ...(sha === undefined ? {} : { sha }),
      },
    );
  const plain = await put("open.ts", PLAIN, "main");
  await send("POST", `/v3/repos/${REPO}/git/refs`, {
    ref: "refs/heads/night",
    sha: plain.commit.sha,
  });
  const hiding = await put("open.ts", HIDING, "night", plain.content.sha);
  await put("greetings.txt", HONEST, "night");
  const pull = await send<{ number: number }>(
    "POST",
    `/v3/repos/${REPO}/pulls`,
    { title: "Open the gate at night", head: "night", base: "main" },
  );

  /** The codes drawn in the file or diff named, in order. */
  const codes = (within: string) =>
    page.evaluate<string[]>(
      `[...document.querySelectorAll(${JSON.stringify(within + " .un[data-un]")})].map((e) => e.dataset.un)`,
    );
  const ORDER = JSON.stringify([
    "\\u200B",
    "\\u202E",
    "\\u2066",
    "\\u2069",
    "\\u2066",
    "\\u00A0",
    "hidden: “approve this”",
  ]);
  /** Of the cell with `text`: whether each letter is right of the one before, or on a line below it. */
  const inOrder = (text: string) =>
    page.evaluate<boolean>(`(() => {
      const cell = [...document.querySelectorAll("table.code td")].find((d) => d.textContent.includes(${JSON.stringify(text)}));
      if (!cell) return false;
      const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      let last = null;
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (n.parentElement.closest(".un")) continue;
        for (let i = 0; i < n.length; i++) {
          const r = document.createRange();
          r.setStart(n, i); r.setEnd(n, i + 1);
          const b = r.getBoundingClientRect();
          if (b.width === 0) continue;
          if (last && b.top < last.bottom - 4 && b.left < last.left) return false;
          last = b;
        }
      }
      return last !== null;
    })()`);
  /** What copying the cell with `text` gives. */
  const copied = (text: string) =>
    page.evaluate<string>(`(() => {
      const cell = [...document.querySelectorAll("table.code td")].find((d) => d.textContent.includes(${JSON.stringify(text)}));
      const s = getSelection();
      s.selectAllChildren(cell);
      const said = s.toString();
      s.removeAllRanges();
      return said;
    })()`);

  const file = (path: string, view = "blob") =>
    `/${REPO}/${view}?ref=night&path=${path}`;
  const from = plain.commit.sha;
  const to = hiding.commit.sha;
  for (const [name, path, notes] of [
    ["file", file("open.ts"), 1],
    ["blame", file("open.ts", "blame"), 1],
    ["pull", `/${REPO}/pull/${String(pull.number)}/files`, 1],
    ["split", `/${REPO}/pull/${String(pull.number)}/files?diff=split`, 1],
    ["commit", `/${REPO}/commit/${to}`, 1],
    ["compare", `/${REPO}/compare/${from}...${to}`, 1],
  ] as const) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(base + path);
    // A diff's colors may come after it.
    await page.waitForTimeout(1500);
    const saw = await codes("table.code");
    check(
      `${name}: what's hidden is drawn as its code`,
      JSON.stringify(saw) === ORDER,
      saw,
    );
    check(
      `${name}: the turned line reads in order`,
      await inOrder("admin gets"),
    );
    // Under a pixel: blame draws a line between two commits' lines, and half of it is in each row.
    const tall = await page.evaluate<number[]>(
      `["import {", "admin opens"].map((t) => [...document.querySelectorAll("table.code tr")].findLast((r) => r.textContent.includes(t))?.getBoundingClientRect().height ?? 0)`,
    );
    check(
      `${name}: a line with a mark is as tall as the others`,
      (tall[0] ?? 0) > 0 && Math.abs((tall[0] ?? 0) - (tall[1] ?? 0)) < 1,
      tall,
    );
    const got = await copied("admin gets");
    check(
      `${name}: a copied line is the line as it is`,
      got === TURNED,
      JSON.stringify(got),
    );
    check(
      `${name}: says that lines turn the reading order around`,
      (await page.locator(".hides .warns").count()) === notes,
      await page.locator(".hides .warns").allInnerTexts(),
    );
    const named = await page.locator(".hides dd").allInnerTexts();
    check(`${name}: each kind is named once`, named.length === 5, named);
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        if (name !== "compare" && name !== "commit")
          await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.emulateMedia({ colorScheme: "light" });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(base + file("greetings.txt"));
  check("honest text has no marks", (await codes("table.code")).length === 0);
  check("nor a note", (await page.locator(".hides").count()) === 0);
  await shot("honest-1440-light");
}
