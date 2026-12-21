// The wiki paths githost#384 listed as "should work, untried", in harbor/host's wiki: a force push, REST's git
// trees for a wiki, a page deleted while someone is editing it, and an old version of a page whose image has
// since been deleted.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { Walk } from "./look.ts";

const WIKI = "harbor/host";
/** A 240x120 PNG in one color, large enough to see in a picture. */
const PNG = (() => {
  const [w, h] = [240, 120];
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.alloc(w * 3, Buffer.from([30, 110, 140])),
  ]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk(
      "IDAT",
      deflateSync(Buffer.concat(Array.from({ length: h }, () => row))),
    ),
    chunk("IEND", Buffer.alloc(0)),
  ]);
})();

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
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  const main = async () =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (name: string, path: string | undefined) => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        if (path !== undefined) await page.goto(`${base}${path}`);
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

  const home = await w.context.request.post(`${base}/${WIKI}/wiki/_new`, {
    headers: { origin: base },
    form: {
      name: "Home",
      content: "The harbor opens at six.\n",
      base: "",
      message: "",
      action: "save",
    },
  });
  check("the wiki's first page saves", home.ok(), home.status());

  const dir = mkdtempSync(join(tmpdir(), "wiki-"));
  try {
    git(dir, "clone", "-q", remote, "w");
    const c = join(dir, "w");
    const branch = git(c, "symbolic-ref", "--short", "HEAD");

    // An old version's images: a page with its chart, then the chart deleted.
    writeFileSync(join(c, "Chart.png"), PNG);
    writeFileSync(
      join(c, "Soundings.md"),
      "# Soundings\n\n![The depth chart](Chart.png)\n\nDepths at low water.\n",
    );
    git(c, "add", "-A");
    git(c, "commit", "-q", "-m", "Add the soundings and their chart");
    const withChart = git(c, "rev-parse", "HEAD");
    git(c, "push", "-q", "origin", "HEAD");
    unlinkSync(join(c, "Chart.png"));
    git(c, "commit", "-q", "-am", "Take the chart out");
    git(c, "push", "-q", "origin", "HEAD");
    await four("old-version-image", `/${WIKI}/wiki/Soundings/${withChart}`);
    const drawn = await page.evaluate<boolean>(
      "[...document.querySelectorAll('main img')].some((i) => i.alt === 'The depth chart' && i.complete && i.naturalWidth > 0)",
    );
    check("an old version shows the image it had", drawn, await main());

    // A wiki isn't a repository over REST, as on GitHub (apps/api/src/service.ts): git, the web and MCP read it.
    const trees = await w.context.request.get(
      `${base}/api/v3/repos/${WIKI}.wiki/git/trees/${branch}`,
      { headers: { authorization: `Bearer ${seed.token}` } },
    );
    check(
      "REST answers a wiki as no repository",
      trees.status() === 404,
      trees.status(),
    );

    // A force push: a page's history rewritten under it.
    writeFileSync(join(c, "Moorings.md"), "# Moorings\n\nBerth 4 is free.\n");
    git(c, "add", "-A");
    git(c, "commit", "-q", "-m", "Moorings: berth 4");
    git(c, "push", "-q", "origin", "HEAD");
    git(c, "reset", "-q", "--hard", "HEAD~1");
    writeFileSync(join(c, "Moorings.md"), "# Moorings\n\nBerth 7 is free.\n");
    git(c, "add", "-A");
    git(c, "commit", "-q", "-m", "Moorings: berth 7");
    git(c, "push", "-q", "--force", "origin", "HEAD");
    await page.goto(`${base}/${WIKI}/wiki/Moorings`);
    const moor = await main();
    check(
      "a force push is what the page reads",
      /Berth 7/.test(moor) && !/Berth 4/.test(moor),
      moor.slice(0, 600),
    );
    await four("force-pushed-history", `/${WIKI}/wiki/Moorings/_history`);
    const hist = await main();
    check(
      "the history is the pushed one",
      /berth 7/.test(hist) && !/berth 4/.test(hist),
      hist.slice(0, 800),
    );

    // Deleted while someone was editing it: the editor keeps the text and says so.
    await page.goto(`${base}/${WIKI}/wiki/Moorings/_edit`);
    const body = page.locator('textarea[name="content"]');
    await body.fill("# Moorings\n\nBerth 7 is taken. Berth 9 is free.\n");
    git(c, "rm", "-q", "Moorings.md");
    git(c, "commit", "-q", "-m", "Moorings are on the board now");
    git(c, "push", "-q", "origin", "HEAD");
    await page.getByRole("button", { name: "Save page" }).click();
    await page.waitForLoadState("load");
    const notice = await main();
    check(
      "the editor says who deleted the page meanwhile",
      /You deleted this page while you were writing/.test(notice),
      notice.slice(0, 800),
    );
    check(
      "the editor keeps what was written",
      /Berth 9 is free/.test(await body.inputValue()),
    );
    await four("deleted-while-writing", undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
