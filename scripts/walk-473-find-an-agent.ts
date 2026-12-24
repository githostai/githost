// Finding one of somebody's many agents where they manage them (githost/githost#473), and what each may do there
// (githost/githost#404), for `node scripts/look.ts --walk scripts/walk-473-find-an-agent.ts`, signed in as mara: sixty
// agents of hers, two with a role on every repository, the rest added to one or a few, six of them revoked. Only made-up
// people and repositories.
import type { Walk } from "./look.ts";

export const minutes = 20;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const send = async (path: string, body: unknown): Promise<void> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    // So many acts at once: go on when githost says a person may.
    if (r.status === 429) {
      await r.body?.cancel();
      await new Promise((go) => setTimeout(go, 20_000));
      return send(path, body);
    }
    if (!r.ok)
      throw new Error(`${path}: ${String(r.status)} ${await r.text()}`);
    await r.body?.cancel();
  };
  const repos = ["tide-log", "tide-map", "tide-notes"];
  for (const name of repos)
    await send("/user/repos", { name, private: true, auto_init: true });
  const names =
    "auk bittern coot curlew dipper dunlin eider fulmar gannet godwit grebe heron ibis jacana kestrel kite knot lapwing merlin murre osprey petrel pintail pipit plover puffin rail redshank ruff scoter shag skua smew snipe stilt teal tern turnstone whimbrel wigeon auk-map auk-log box-trial-1 box-trial-2 box-trial-9 box-trial-10 coot-map curlew-log docs-map docs-log eider-map heron-log kite-map kite-log knot-map merlin-log plover-map rail-log ruff-map snipe-log".split(
      " ",
    );
  for (const [i, name] of names.entries())
    await send("/user/agents", {
      name,
      ...(name === "kite"
        ? { repositories: "all", role: "admin" }
        : name === "snipe"
          ? { repositories: "all", role: "write" }
          : {
              repositories: repos.slice(0, 1 + (i % 3)).map((r) => `mara/${r}`),
              role: i % 4 === 0 ? "read" : "write",
            }),
    });
  const gone = [
    "box-trial-1",
    "box-trial-2",
    "coot",
    "docs-log",
    "shag",
    "teal",
  ];
  for (const name of gone) await send(`/agents/mara/${name}/revoke`, {});
  const here = `${base}/settings/agents`;
  const text = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.goto(here);
      await shot(`agents-${String(width)}-${colorScheme}`);
      await shot(`agents-whole-${String(width)}-${colorScheme}`, true);
      const over = await page.evaluate(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`fits ${String(width)}`, Number(over) <= 0, over);
    }
  const main = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  check(
    "those with a role on every repository say so, and are named",
    main.includes("Admin in every repository") &&
      main.includes("Write in every repository") &&
      main.includes("kite has Admin in every repository, and snipe has Write."),
    main.slice(0, 900),
  );
  // Said of all of them, on a page that has neither.
  await page.getByRole("link", { name: "Next" }).click();
  await page.waitForURL(/after=/);
  const second = await text();
  check(
    "the next page says the same of every repository",
    second.includes(
      "kite has Admin in every repository, and snipe has Write.",
    ) && !second.includes("mara/kite "),
    second.slice(0, 600),
  );
  // By a part of its name, with Enter, wherever in the list it is.
  const box = page
    .getByRole("searchbox", { name: "Find an agent by name" })
    .last();
  await box.fill("trial 9");
  await box.press("Enter");
  await page.waitForURL(/name=trial/);
  check(
    "trial 9 finds box-trial-9",
    (await text()).includes("1 agent with “trial 9” in its name"),
    (await text()).slice(0, 600),
  );
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${here}?name=box`);
    await shot(`found-${String(width)}`);
    await page.goto(`${here}?name=zebra`);
    await shot(`none-${String(width)}`);
    await page.goto(`${here}?state=revoked`);
    await shot(`revoked-${String(width)}`);
    await page.goto(`${here}?name=co`);
    await shot(`starts-first-${String(width)}`);
  }
  const names2 = await page
    .locator("#agents-h ~ * .set-name, .set-rows .set-name")
    .allInnerTexts();
  check(
    "those that start so come first",
    names2[0] === "mara/coot-map",
    names2,
  );
  // Restored from what the box found, it's shown there again, no longer revoked.
  await page.goto(`${here}?name=shag`);
  await page.getByRole("link", { name: "Restore mara/shag" }).click();
  await shot("restore-asks");
  await page.getByRole("button", { name: "Restore mara/shag" }).click();
  await page.getByText("mara/shag is restored.").waitFor();
  await page
    .getByRole("link", { name: "Revoke mara/shag" })
    .waitFor({ timeout: 5_000 })
    .catch(() => undefined);
  await shot("restored");
  check(
    "restored where it was found",
    page.url().includes("name=shag") &&
      (await page.getByRole("link", { name: "Revoke mara/shag" }).count()) ===
        1,
    page.url(),
  );
  await page.goto(here);
  await page
    .getByRole("link", { name: "Admin in every repository" })
    .first()
    .click();
  await page
    .getByRole("link", { name: /^Take away….* on every repository$/ })
    .waitFor();
  check("it leads to where that's taken away", true, page.url());
  await shot("where-changed");
}
