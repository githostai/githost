// The front page of a repository where nothing was pushed, and githost saved what somebody hadn't pushed (githost/githost#954),
// for `node scripts/look.ts --walk scripts/walk-saved-front.ts`, signed in as mara: an empty one says how to start; with
// an agent's saved work the work leads, its files open, and main starts from it. A public one's stranger sees none of it.
// Only made-up people and repositories.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed, context } = w;
  page.setDefaultTimeout(45_000);
  const words = async (of: Page = page): Promise<string> =>
    (await of.locator("main").innerText())
      .replace(/\s+/g, " ")
      .replaceAll("’", "'");
  const four = async (name: string, of: Page = page): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await of.setViewportSize({ width, height: width < 600 ? 844 : 900 });
        await of.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true, of);
        const over = await of.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await of.setViewportSize({ width: 1440, height: 900 });
    await of.emulateMedia({ colorScheme: "light" });
  };
  const make = async (name: string, priv: boolean): Promise<void> => {
    const r = await fetch(`${base}/api/v3/user/repos`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name, private: priv }),
    });
    if (!r.ok) throw new Error(`making ${name}: ${String(r.status)}`);
  };
  const folder = mkdtempSync(join(tmpdir(), "saved-front-"));
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.name=mara", "-c", "user.email=mara@example.com", ...args],
      { cwd: folder, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  git("init", "-q", "-b", "main");
  writeFileSync(
    join(folder, "README.md"),
    "# Tide tables\n\nHigh water, by harbor.\n",
  );
  writeFileSync(join(folder, "tides.csv"), "harbor,high\nquay,06:12\n");
  git("add", ".");
  git("commit", "-qm", "What lead had not pushed");
  const auth = Buffer.from(`mara:${seed.token}`).toString("base64");
  const save = (repo: string, branch: string): void => {
    git(
      "-c",
      `http.extraHeader=Authorization: Basic ${auth}`,
      "push",
      "-q",
      `${base}/mara/${repo}.git`,
      `HEAD:refs/heads/${branch}`,
    );
  };

  await make("tide-tables", true);
  await page.goto(`${base}/mara/tide-tables`);
  const before = await words();
  check(
    "an empty one offers a README",
    /Start with a README/.test(before),
    before,
  );
  await four("empty");

  save("tide-tables", "ended/harbor/lead/20261222T080000Z");
  await page.goto(`${base}/mara/tide-tables`);
  const after = await words();
  check(
    "saved work leads, then how to start",
    /Work that was never pushed is saved here.*lead.*See the files.*Start main from them.*Or start with your own.*Push the first commit/.test(
      after,
    ),
    after,
  );
  check("nothing sounds broken", !/There's no branch named/.test(after), after);
  await four("saved");
  save("tide-tables", "ended/ines/20261223T090000Z");
  await page.goto(`${base}/mara/tide-tables/tree`);
  const code = await words();
  check(
    "Code says the same",
    /Work that was never pushed is saved here.*ines.*lead/.test(code),
    code,
  );
  await four("saved-two");

  await page
    .getByRole("link", { name: "See the files harbor/lead left" })
    .click();
  await page.waitForLoadState("load");
  const files = await words();
  check(
    "its files open",
    /tides\.csv/.test(files) && /High water, by harbor/.test(files),
    files.slice(0, 800),
  );
  await shot("files", true);
  await page.goBack();
  await page
    .getByRole("link", { name: "Start main from what harbor/lead left" })
    .click();
  await page.waitForLoadState("load");
  await shot("start-main", true);
  await page.getByRole("button", { name: "Create branch" }).click();
  await page.waitForLoadState("load");
  await page.goto(`${base}/mara/tide-tables`);
  const started = await words();
  check(
    "main has started from it",
    /High water, by harbor/.test(started) && !/never pushed/.test(started),
    started.slice(0, 800),
  );
  await shot("started", true);

  await make("tide-public", false);
  save("tide-public", "ended/harbor/lead/20261222T080000Z");
  const browser = context.browser();
  if (browser === null) throw new Error("no browser");
  const out = await browser.newContext();
  const stranger = await out.newPage();
  await stranger.goto(`${base}/mara/tide-public`);
  const seen = await words(stranger);
  check(
    "a stranger sees an empty repository, and no saved work",
    /No commits yet/.test(seen) &&
      !/saved|harbor\/lead|no branch named/i.test(seen),
    seen,
  );
  await four("stranger", stranger);
  await out.close();
}
