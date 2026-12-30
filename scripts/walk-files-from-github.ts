// What a copy's page says of the files GitHub keeps in Git LFS (githost#1193): today's while they come, some that didn't, and
// the older ones, which one press brings. How each copy stands is written into its row with githost stopped, so this looks at
// the page's words and forms alone. That such files really come is walked with a real project.
//
//   GITHOST_GITHUB_API=http://127.0.0.1:7801 GITHOST_GITHUB=http://127.0.0.1:7801 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 \
//     LOOK_OUT=<folder> node scripts/look.ts --walk scripts/walk-files-from-github.ts
import { readdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Locator } from "playwright-core";
import type { Walk } from "./look.ts";
import { write, type State } from "./walk-bring-from-github.ts";

export const minutes = 20;

const MB = 1_000_000;
const of = (files: number, came: number, each = MB): object => ({
  files,
  bytes: files * each,
  came,
  cameBytes: came * each,
});
const none = { ...of(0, 0), wanted: false };
const code = { state: "here", step: "checking", bytes: 102 * MB };
const here = {
  branches: 3,
  tags: 2,
  submodules: 0,
  workflows: false,
  largeFiles: { count: 214, bytes: 214 * MB },
};
const kept = { most: 8, failed: 0, waited: 0, again: false, names: [] };
const done = {
  state: "done",
  came: { issues: 4, comments: 25 },
  pulls: 1,
  releases: 1,
};
const STATES: Readonly<Record<string, State>> = {
  "photos-coming": {
    row: {
      state: "running",
      files: {
        ...kept,
        state: "coming",
        today: of(214, 61),
        older: { ...of(1_310, 0), wanted: false },
        left: {},
      },
    },
    code,
    here,
  },
  "photos-older": {
    row: {
      ...done,
      files: {
        ...kept,
        state: "here",
        today: of(214, 214),
        older: { ...of(1_310, 0, 3 * MB), wanted: false },
        left: {},
      },
    },
    code,
    here,
  },
  "older-coming": {
    row: {
      ...done,
      state: "running",
      files: {
        ...kept,
        state: "coming",
        today: of(214, 214),
        older: { ...of(1_310, 402, 3 * MB), wanted: true },
        left: {},
      },
    },
    code,
    here,
  },
  "photos-missing": {
    row: {
      ...done,
      files: {
        ...kept,
        state: "missing",
        today: of(214, 207),
        older: none,
        left: {
          "no-room": { today: 5, older: 0 },
          gone: { today: 2, older: 0 },
        },
        names: ["photos/chia-seeds.jpg", "photos/oats.jpg", "video/open.mov"],
      },
    },
    code,
    here,
  },
};

/** Three older files for `project` to ask for. The files are always asked of github.com itself, which has no such project. */
function putOlder(state: string, project: string): void {
  for (const name of readdirSync(state, {
    recursive: true,
    encoding: "utf8",
  })) {
    if (!name.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(join(state, name));
    try {
      const has = db
        .prepare("SELECT 1 FROM sqlite_master WHERE name = 'github_files'")
        .get();
      if (
        has === undefined ||
        db
          .prepare("SELECT 1 FROM github_import WHERE repository = ?")
          .get(project) === undefined
      )
        continue;
      for (const n of [1, 2, 3])
        db.prepare(
          "INSERT INTO github_files (n, oid, bytes, today) VALUES (?, ?, ?, 0)",
        ).run(n, String(n).repeat(64), 3 * MB);
    } finally {
      db.close();
    }
  }
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  const at = process.env["GITHOST_GITHUB_API"];
  if (at === undefined || process.env["GITHOST_GITHUB"] !== at)
    throw new Error(
      "GITHOST_GITHUB_API and GITHOST_GITHUB both say where the made-up GitHub is",
    );
  // It has no code to give: each fetch ends at once.
  const github = createServer((req, res) => {
    const url = new URL(req.url ?? "/", at);
    const [, name = "", list] =
      /^\/repos\/tides\/([^/]+)(?:\/(.+))?$/.exec(url.pathname) ?? [];
    const isThere = name !== "" && list !== "releases/latest";
    res.writeHead(isThere ? 200 : 404, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        !isThere
          ? {}
          : list === undefined
            ? {
                full_name: `tides/${name}`,
                private: false,
                size: 99_000,
                description: "",
                homepage: "",
                topics: [],
              }
            : [],
      ),
    );
  });
  await new Promise<void>((up) =>
    github.listen(Number(new URL(at).port), "127.0.0.1", up),
  );
  try {
    page.setDefaultTimeout(60_000);
    const safari = w.context.browser()?.browserType().name() === "webkit";
    const push = (what: Locator): Promise<void> =>
      safari ? what.tap() : what.click();
    let owner = "";
    for (const name of Object.keys(STATES)) {
      await page.goto(`${base}/new/import`);
      await page
        .getByLabel("Project on GitHub", { exact: true })
        .fill(`https://github.com/tides/${name}`);
      await push(page.getByRole("button", { name: "Copy it here" }));
      await page.waitForURL(new RegExp(`/${name}/import$`));
      owner = new URL(page.url()).pathname.split("/")[1] ?? "";
      // Refused while its code is coming, and one that isn't fetched at its first try is tried again a minute later.
      let put = 0;
      for (let i = 0; put !== 201 && i < 150; i++) {
        put = (
          await fetch(
            `${base}/api/v3/repos/${owner}/${name}/contents/README.md`,
            {
              method: "PUT",
              headers: {
                authorization: `Bearer ${seed.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                message: "Add README.md",
                content: Buffer.from("# Tides\n").toString("base64"),
              }),
            },
          )
        ).status;
        if (put !== 201) await page.waitForTimeout(1_000);
      }
      check(`${name} has code`, put === 201, put);
    }
    let wrote: string[] = [];
    await w.whileDown((state) => {
      wrote = write(state, STATES);
      putOlder(state, "tides/photos-older");
    });
    check(
      "each copy has its state",
      wrote.length === Object.keys(STATES).length,
      wrote,
    );
    const says: Record<string, string> = {};
    for (const name of Object.keys(STATES)) {
      await page.goto(`${base}/${owner}/${name}/import`);
      says[name] = (await page.locator("main").innerText()).replaceAll(
        /\s+/g,
        " ",
      );
      for (const [width, colorScheme] of [
        [390, "light"],
        [390, "dark"],
        [1440, "light"],
        [1440, "dark"],
      ] as const) {
        await page.emulateMedia({ colorScheme });
        await page.setViewportSize({ width, height: 844 });
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    }
    const coming = says["photos-coming"] ?? "";
    check(
      "while they come: the code is here, and how many of its files",
      coming.includes("The code is here") &&
        coming.includes("61 of its 214 large files are here") &&
        !/older/.test(coming),
      coming,
    );
    const older = says["photos-older"] ?? "";
    check(
      "today's are in: the project is here, and the older ones are said before anybody deletes it there",
      /The project is here(?!, without)/.test(older) &&
        older.includes("1,310 older large files") &&
        older.includes("Bring them before you delete the project there"),
      older,
    );
    const olderComes = says["older-coming"] ?? "";
    check(
      "the older ones come, and the project is still here",
      olderComes.includes("Bringing its older large files") &&
        olderComes.includes("1,310 older large files are coming too"),
      olderComes,
    );
    const missing = says["photos-missing"] ?? "";
    check(
      "some didn't come: how many, why, and which",
      missing.includes("The project is here, without 7 of its files") &&
        missing.includes("photos/chia-seeds.jpg") &&
        missing.includes("GitHub no longer has them") &&
        missing.includes("Try again") &&
        missing.includes("5 large files it uses now") &&
        missing.includes("See your storage"),
      missing,
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/${owner}/photos-older/import`);
    await push(page.getByRole("button", { name: "Bring them too" }));
    const refused = page.getByText(/GitHub refused to give them/);
    for (let i = 0; i < 12 && (await refused.count()) === 0; i++) {
      await page.waitForTimeout(5_000);
      await page.reload();
    }
    const after = (await page.locator("main").innerText()).replaceAll(
      /\s+/g,
      " ",
    );
    check(
      "pressed, they're asked for, and a refusal says so with another try",
      after.includes("GitHub refused to give them") &&
        after.includes("Try again") &&
        !after.includes("Bring them too"),
      after,
    );
    await shot("older-refused-390", true);
  } finally {
    github.closeAllConnections();
    github.close();
  }
}
