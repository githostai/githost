// What somebody finds after they've removed a leaked key (githost/githost#1072), on newcomer-leaked.ts's team: the question's
// own address once the secret is gone, the page once every agent's machine is off, and one person looked up from a
// key's history.
//
//   SEED_MORNING=1 SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-leaked-after.ts
import { DatabaseSync } from "node:sqlite";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Walk } from "./look.ts";
import { leaked } from "./newcomer-leaked.ts";
export const minutes = 14;
const S = "/orgs/harbor/settings/secrets/codespaces";
const N = "CLOUDFLARE_API_TOKEN";
const databases = (f: string): string[] =>
  readdirSync(f, { recursive: true, encoding: "utf8" })
    .filter((x) => x.endsWith(".sqlite"))
    .map((x) => join(f, x));
export default async function walk(w: Walk): Promise<void> {
  const { page, base, check, shot } = w;
  const text = async () =>
    (await page.locator("main").innerText()).replaceAll(/\s+/g, " ");
  const four = async (name: string) => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = Number(
          await page.evaluate(
            "document.documentElement.scrollWidth - innerWidth",
          ),
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  await leaked(w);
  await page.goto(`${base}/orgs/harbor/settings/keys/1`);
  await four("history-link");
  await page.getByRole("link", { name: "See this key's history" }).click();
  await page.waitForURL(/key=/);
  await page.goto(`${page.url()}&by=tomas`);
  let t = await text();
  check(
    "tomas changed nothing about it",
    /tomas changed nothing about that key\./.test(t),
    t.slice(300, 1500),
  );
  await four("log-person");
  await page.getByRole("link", { name: "Show all tomas changed" }).click();
  await page.waitForLoadState("load");
  t = await text();
  check(
    "everything tomas changed",
    !/that key/.test(t) && /Only what tomas changed/.test(t),
    page.url() + t.slice(300, 1500),
  );
  await page.goto(`${base}${S}?confirm=delete&name=${N}`);
  await page
    .locator('button[name="action"][value="delete"]:visible')
    .first()
    .click();
  await page.waitForURL((u) => u.searchParams.get("did") === "deleted");
  await page.goto(`${base}${S}?confirm=delete&name=${N}`);
  t = await text();
  check(
    "the question's address says it",
    t.includes("Deleted in the last day") && !page.url().includes("?"),
    page.url(),
  );
  await four("still-named");
  await page.getByText("Why is an agent still named?").click();
  check(
    "and says why one still is",
    (await text()).includes("A renewed agent's machine stays on"),
  );
  await shot("why-named", true);
  await w.whileDown((state) => {
    let n = 0;
    for (const file of databases(join(state, "workers", "do"))) {
      const db = new DatabaseSync(file);
      if (
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_listing'")
          .get() !== undefined
      )
        n += Number(
          db
            .prepare(
              "UPDATE agent_listing SET machine_state = 'Shutdown', machine_since = ? WHERE machine_size IS NOT NULL AND machine_state <> 'Shutdown'",
            )
            .run(Date.now()).changes,
        );
      db.close();
    }
    console.log("machines off", n);
  });
  await page.goto(`${base}${S}`);
  t = await text();
  check(
    "nobody is left",
    /and you're finished\..*No agent is left to end\. None of harbor's agents that could have it is on one of githost's machines now/.test(
      t,
    ),
    t.slice(400, 1800),
  );
  check(
    "those that were on are still named, to be asked about files",
    /Those that were on: (?:harbor\/[\w-]+(?:, )?){6}\./.test(t),
    t.slice(400, 2600),
  );
  await four("nobody-left");
}
