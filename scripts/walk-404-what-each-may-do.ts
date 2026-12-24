// What each of somebody's agents may do, in the list of them (githost/githost#404), for
// `node scripts/look.ts --walk scripts/walk-404-what-each-may-do.ts`, signed in as mara: forty agents of hers, two with a
// role on every repository, the rest added to one or a few. Only made-up people and repositories.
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
    "auk bittern coot curlew dipper dunlin eider fulmar gannet godwit grebe heron ibis jacana kestrel kite knot lapwing merlin murre osprey petrel pintail pipit plover puffin rail redshank ruff scoter shag skua smew snipe stilt teal tern turnstone whimbrel wigeon".split(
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
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/settings/agents`);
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
