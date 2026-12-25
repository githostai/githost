// A mod's own page (githost#881), as somebody it has just stopped comes to it: what it told them first, then who put it
// there and how to be rid of it, then what else it refused, with since when. Then a mod that refuses nothing, and a
// stranger's view, who isn't told what it said, to whom or where.
//
//   node scripts/look.ts --walk scripts/walk-mod-page.ts
import { readFileSync } from "node:fs";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const mods = `${base}/harbor/host/mods`;
  const four = async (name: string, on = page): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await on.setViewportSize({ width, height: 900 });
        await on.emulateMedia({ colorScheme });
        const wide = await on.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`, true, on);
      }
  };
  const text = async (sel: string, on = page): Promise<string> =>
    (await on.locator(sel).innerText()).replace(/\s+/g, " ");
  /** Commits a migration that drops a table and doesn't say where its rows went, which migrations.ts refuses. */
  const drop = async (
    token: string,
    n: number,
    branch: string,
  ): Promise<void> => {
    const put = await fetch(
      `${base}/api/v3/repos/harbor/host/contents/migrations/00${String(n)}-drop.sql`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          message: `Drop table ${String(n)}`,
          branch,
          content: Buffer.from(`DROP TABLE old_${String(n)};\n`).toString(
            "base64",
          ),
        }),
      },
    );
    check(
      `migration ${String(n)} is refused`,
      put.status >= 400,
      await put.text(),
    );
  };

  // Before it has refused anything.
  await page.goto(`${mods}/migrations`);
  console.log("before: " + (await text(".alone")));
  check(
    "nobody is told of a push it never refused",
    (await page.locator(".alone-yours").count()) === 0,
  );
  await shot("none-1440-light", true);

  const lead = seed.agents["harbor/lead"];
  if (lead === undefined) throw new Error("the lead has no token");
  await drop(seed.token, 21, "main");
  await page.goto(`${mods}/migrations`);
  const only = await text("[aria-labelledby=refused]");
  check(
    "with yours alone, it says nothing else was refused",
    only.includes("Nothing else since") && !only.includes("in all"),
    only,
  );
  await shot("only-yours-1440-light", true);
  await drop(lead, 22, "main");
  await drop(lead, 23, "main");
  await drop(seed.token, 24, "main");

  // From the list, by the mod's name.
  await page.goto(mods);
  await page
    .locator('.mod-file a.item-title[href$="/mods/migrations"]')
    .click();
  await page.waitForURL(`${mods}/migrations`);
  const yours = await text(".alone-yours");
  console.log("after: " + (await text(".alone")));
  check(
    "what it told you comes first, about your latest push, whole",
    yours.includes("refused your change") && yours.includes("0024-drop.sql"),
    yours,
  );
  const top = (await page.locator(".alone-yours").boundingBox())?.y ?? 9999;
  check("it's on the first screen", top < 600, top);
  const rest = await text("[aria-labelledby=refused]");
  check(
    "the others are listed, and counted with since when",
    rest.includes("4 pushes in all since") && rest.includes("0023-drop.sql"),
    rest,
  );
  await four("refused");

  await page.locator(".alone-acts a", { hasText: "Take out" }).click();
  await page.locator("#take-out").waitFor();
  const asks = await text("#take-out");
  check(
    "taking it out says it's for everybody",
    asks.includes("everybody"),
    asks,
  );
  await shot("take-out-1440", true);

  // Refused in the website's own editor: who set it up and its page are said there, and that page opens beside it.
  const SQL = "DROP TABLE old_25;\n";
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/harbor/host/edit?ref=main&new=1&path=migrations`);
  await page.locator("#fe-name").fill("0025-drop.sql");
  await page.locator("#fe-content").fill(SQL);
  await page.locator("[data-commit-go]").click();
  await page.locator(".flash-danger").waitFor();
  const refusal = await text(".flash-danger");
  check(
    "the editor says what was wrong, and who set the mod up",
    refusal.includes("drops data") && refusal.includes("set this mod up"),
    refusal,
  );
  await shot("editor-refused-390");
  const seeMod = async () => {
    const [mod] = await Promise.all([
      page.context().waitForEvent("page"),
      page
        .locator(".flash-danger")
        .getByRole("link", { name: "See what it does" })
        .click(),
    ]);
    await mod.waitForLoadState();
    return mod;
  };
  const besideEditor = await seeMod();
  check(
    "the mod's page opens beside it, with what it told them",
    /refused your change[^]*0025-drop\.sql/.test(
      await text(".alone-yours", besideEditor),
    ),
  );
  await besideEditor.setViewportSize({ width: 390, height: 844 });
  await shot("beside-the-editor-390", true, besideEditor);
  await besideEditor.close();
  check(
    "and the editor still has the refusal, the text and the name",
    (await text(".flash-danger")) === refusal &&
      (await page.locator("#fe-content").inputValue()) === SQL &&
      (await page.locator("#fe-name").inputValue()) === "0025-drop.sql",
  );
  // Refused as an upload: the mod's page opens beside it, so the chosen file stays.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/harbor/host/upload?ref=main&path=migrations`);
  await page.locator("#up-files").setInputFiles({
    name: "0026-drop.sql",
    mimeType: "text/plain",
    buffer: Buffer.from("DROP TABLE old_26;\n"),
  });
  await page.locator("[data-commit-go]").click();
  await page.locator(".flash-danger", { hasText: "0026-drop.sql" }).waitFor();
  await shot("upload-refused-390", true);
  const beside = await seeMod();
  check(
    "from a refused upload, the mod's page opens beside it",
    /0026-drop\.sql/.test(await text(".alone-yours", beside)),
  );
  await beside.close();
  check(
    "and the file is still chosen, ready to commit",
    (await text("[data-file-chooser]")).includes("0026-drop.sql") &&
      (await page.locator("[data-commit-go]").isEnabled()),
  );

  // A ready-made mod says more: its lines, its list and what to type each stand by themselves.
  const offered = readFileSync(
    new URL("../apps/web/src/content/mods/no-home-paths.md", import.meta.url),
    "utf8",
  );
  const MOD = /^```ts\n([^]*?)^```/m.exec(offered)?.[1] ?? "";
  const added = await fetch(
    `${base}/api/v3/repos/harbor/host/contents/.githost/mods/no-home-paths.ts`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: "Keep computers' paths out",
        branch: "main",
        content: Buffer.from(MOD).toString("base64"),
      }),
    },
  );
  check("a mod that says more is added", added.ok, await added.text());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/harbor/host/edit?ref=main&new=1&path=notes`);
  await page.locator("#fe-name").fill("where.md");
  const at = (...folders: string[]): string => folders.join("/");
  const wrong = `# Where things are

- ${at("", "Users", "mona", "tides")}
- ${at("", "home", "mona", "tides")}/
- ${["C:", "Users", "mona", "tides"].join("\\")}
`;
  await page.locator("#fe-content").fill(wrong);
  await page.locator("[data-commit-go]").click();
  await page.locator(".flash-danger").waitFor();
  const long = page.locator(".flash-danger");
  check(
    "its ways to put it right are a list, with what to type as code",
    (await long.locator("li").count()) === 2 &&
      (await long.locator("li code").allInnerTexts()).includes(
        "<!-- paths-ok -->",
      ),
    await long.innerText(),
  );
  check(
    "it names every line",
    (await long.innerText()).includes("notes/where.md:3, 4, 5"),
  );
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await shot(`says-more-390-${colorScheme}`);
  }
  // Doing what it says, with the refusal still there to read.
  await page.locator("#fe-content").fill(
    wrong
      .split("\n")
      .map((line) => (line.startsWith("- ") ? "- ~/tides" : line))
      .join("\n"),
  );
  await page.locator("[data-commit-go]").click();
  await page.waitForURL(/\/blob/);
  check("and once that's done, it goes in", true, page.url());
  await page.goto(`${mods}/no-home-paths`);
  await shot("says-more-its-page-390", true);
  await page.goto(mods);
  await shot("says-more-its-row-390", true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${mods}/no-home-paths`);
  await shot("says-more-its-page-1440");

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${base}/harbor/host`);
    const front = await text("[aria-labelledby=mods-here-h]");
    check(
      `the front page says a mod can refuse a commit, at ${String(width)}`,
      front.includes("can refuse a commit or a push that changes migrations/"),
      front,
    );
    await page.locator("#mods-here-h").scrollIntoViewIfNeeded();
    await shot(`front-${String(width)}`);
  }

  // One of several hooks, which judges no push.
  await page.goto(`${mods}/pages`);
  check(
    "one that refuses nothing says nothing of refusals",
    (await page.locator("#refused").count()) === 0,
  );
  await four("pages");
  // One that's offered still is, until it's added; and no mod by that name is no page.
  await page.goto(`${mods}/no-large-files`);
  await page.locator(".offer-go").waitFor();
  const none = await page.goto(`${mods}/not-a-mod`);
  check("a name no mod has is not found", none?.status() === 404);

  // A stranger, once the repository is public.
  const open = await fetch(`${base}/api/v3/repos/harbor/host`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${seed.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ private: false }),
  });
  check("the repository is public", open.ok, await open.text());
  const browser = page.context().browser();
  if (browser === null) throw new Error("the walk needs its browser");
  const context = await browser.newContext();
  const stranger = await context.newPage();
  await stranger.goto(`${mods}/migrations`);
  const told = await text(".alone", stranger);
  console.log("a stranger reads: " + told);
  check(
    "a stranger learns that it refused, and not what, whose or where",
    told.includes("6 pushes in all") &&
      !/drop\.sql|drops data, so|harbor\/lead|to main/.test(told),
    told,
  );
  await four("stranger", stranger);
  await context.close();
}
