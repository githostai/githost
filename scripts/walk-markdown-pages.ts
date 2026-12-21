// A wiki page whose file ends .markdown (githost#384), in harbor/host's wiki: pushed with git as a wiki brought
// over from GitHub would be, then read, listed, edited, renamed and deleted on the page. After each step a
// clone of the wiki says what the file is called: an edit keeps .markdown, a rename keeps it under the new name.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Walk } from "./look.ts";

const WIKI = "harbor/host";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const remote = (() => {
    const u = new URL(`${base}/${WIKI}.wiki.git`);
    u.username = "x-access-token";
    u.password = seed.token;
    return u.toString();
  })();
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=mara", "-c", "user.email=mara@example.com", ...args],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  /** The wiki's files at its tip, from a fresh clone. */
  const files = (): string[] => {
    const dir = mkdtempSync(join(tmpdir(), "wiki-"));
    try {
      git(dir, "clone", "-q", remote, "w");
      return readdirSync(join(dir, "w")).filter((f) => f !== ".git");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const main = async () =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (name: string, path: string) => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(`${base}${path}`);
        check(
          `${name} fits ${String(width)}`,
          await page.evaluate<boolean>(
            "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
          ),
        );
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  // A wiki is made by its first page.
  const home = await w.context.request.post(`${base}/${WIKI}/wiki/_new`, {
    headers: { origin: base },
    form: { name: "Home", content: "The harbor opens at six.\n", base: "", message: "", action: "save" },
  });
  check("the wiki's first page saves", home.ok(), home.status());

  // Pushed with git, as a wiki brought over from GitHub is.
  const dir = mkdtempSync(join(tmpdir(), "wiki-"));
  try {
    git(dir, "clone", "-q", remote, "w");
    const w2 = join(dir, "w");
    writeFileSync(
      join(w2, "Tide-table.markdown"),
      "# High and low water\n\n| Day | High | Low |\n| --- | --- | --- |\n| Mon | 06:12 | 12:30 |\n| Tue | 06:58 | 13:15 |\n\nSee [[Home]] for the harbor's hours.\n",
    );
    git(w2, "add", "Tide-table.markdown");
    git(w2, "commit", "-q", "-m", "Add the tide table");
    git(w2, "push", "-q", "origin", "HEAD");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  check("the push is there", files().includes("Tide-table.markdown"), files());

  await four("markdown-page", `/${WIKI}/wiki/Tide-table`);
  const read = await main();
  check(
    "it reads as a page",
    /High and low water/.test(read) && /Mon 06:12 12:30/.test(read),
    read.slice(0, 600),
  );
  await page.goto(`${base}/${WIKI}/wiki/_pages`);
  const listed = await main();
  check(
    "the pages list has it",
    /Tide table/.test(listed),
    listed.slice(0, 1200),
  );

  // Edited on the page: the file keeps its ending.
  await page.goto(`${base}/${WIKI}/wiki/Tide-table/_edit`);
  const body = page.locator('textarea[name="content"]');
  // The textarea holds the text with CRLF line ends, as a browser sends it; a row is added after Tuesday's.
  await body.fill(
    (await body.inputValue()).replace(
      /(\| Tue \| 06:58 \| 13:15 \|)(\r?\n)/,
      "$1$2| Wed | 07:41 | 14:02 |$2",
    ),
  );
  await page.getByRole("button", { name: "Save page" }).click();
  await page.waitForURL(`${base}/${WIKI}/wiki/Tide-table**`);
  check("the edit shows", /Wed 07:41 14:02/.test(await main()));
  check(
    "an edit keeps .markdown",
    files().includes("Tide-table.markdown") &&
      !files().includes("Tide-table.md"),
    files(),
  );
  await four("markdown-edited", `/${WIKI}/wiki/Tide-table/_edit`);

  // Renamed: the new name keeps the ending.
  await page.goto(`${base}/${WIKI}/wiki/Tide-table/_edit`);
  await page.locator('input[name="name"]').fill("Tide tables");
  await page.getByRole("button", { name: "Save page" }).click();
  await page.waitForURL(`${base}/${WIKI}/wiki/Tide-tables**`);
  const after = files();
  check(
    "a rename keeps .markdown",
    after.includes("Tide-tables.markdown") &&
      !after.includes("Tide-table.markdown"),
    after,
  );
  await four("markdown-renamed", `/${WIKI}/wiki/Tide-tables`);
  check(
    "the old address leads to the new page",
    await (async () => {
      await page.goto(`${base}/${WIKI}/wiki/Tide-table`);
      return new URL(page.url()).pathname === `/${WIKI}/wiki/Tide-tables`;
    })(),
    page.url(),
  );

  // Deleted on the page.
  await page.goto(`${base}/${WIKI}/wiki/Tide-tables/_edit`);
  await page.getByRole("button", { name: /^Delete/ }).click();
  const confirm = page.getByRole("button", { name: /^Delete/ });
  if (
    (await confirm.count()) > 0 &&
    new URL(page.url()).pathname.endsWith("_edit")
  )
    await confirm.first().click();
  await page.waitForLoadState("load");
  check(
    "a delete takes the file",
    !files().some((f) => f.startsWith("Tide-tables")),
    files(),
  );
}
