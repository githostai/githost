// Somebody with sixty agents finds one by name and takes its access away, on a deployed githost, with a clock on it
// (githost#401): from the organization's agents, from a repository's Collaborators, and by the search.
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-one-of-many-live.ts
//
// It makes an organization of its own, named walk-many-…, and deletes it at the end with all that's in it. The clock is
// the pages' and the presses', with none of the time a person takes to read, so it also counts the presses and how far
// down the page each thing to press is.
import type { LiveWalk } from "./live.ts";

const ORG = `walk-many-${Date.now().toString(36)}`;
const COUNT = 60;
const nameOf = (i: number): string => `keeper-${String(i).padStart(2, "0")}`;
const REPO = `${ORG}/tide-tables`;

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const words = async (): Promise<string> =>
    (await main.innerText()).replace(/\s+/g, " ");
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`);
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

  let from = 0;
  let presses = 0;
  const start = async (path: string): Promise<void> => {
    presses = 0;
    from = Date.now();
    await page.goto(base + path);
  };
  /** Presses a link or button by its whole name, and says how far down it was, in screens of 900. */
  const press = async (role: "link" | "button", name: string) => {
    const it = main.getByRole(role, { name, exact: true }).first();
    const box = await it.boundingBox();
    const y = (box?.y ?? 0) + Number(await page.evaluate("scrollY"));
    await it.click();
    await page.waitForLoadState("load");
    presses += 1;
    console.log(`     ${name}: ${(y / 900).toFixed(1)} screens down`);
  };
  const stop = (what: string): void => {
    console.log(
      `time ${what}: ${((Date.now() - from) / 1000).toFixed(1)} s, ${String(presses)} presses`,
    );
  };

  let made = false;
  try {
    step("makes the organization, its repository and sixty agents");
    const org = await api("POST", "/user/orgs", { login: ORG });
    if (org.status !== 201) {
      // Only the page makes one, as a person would.
      await page.goto(`${base}/organizations/new`);
      await page.fill("#org-login", ORG);
      await press("button", "Create organization");
      await page.waitForURL((u) => u.pathname !== "/organizations/new");
    }
    made = (await api("GET", `/orgs/${ORG}`)).status === 200;
    check("the organization is made", made);
    if (!made) return;
    const repo = await api("POST", `/orgs/${ORG}/repos`, {
      name: "tide-tables",
      private: true,
      auto_init: true,
    });
    check("the repository is made", repo.status === 201, repo.status);
    for (let i = 1; i <= COUNT; i += 1) {
      const r = await api("POST", `/orgs/${ORG}/agents`, {
        name: nameOf(i),
        repositories: [REPO],
        role: "write",
        token: false,
      });
      if (r.status !== 201) {
        check(`${nameOf(i)} is made`, false, r.status);
        return;
      }
    }

    step("finds one in the organization's agents and revokes it");
    const first = `${ORG}/${nameOf(57)}`;
    await start(`/orgs/${ORG}/settings/agents`);
    await four("agents-first");
    // The pictures aren't part of the time.
    await start(`/orgs/${ORG}/settings/agents`);
    const box = main.getByLabel("Find an agent by name");
    check("it offers finding an agent by name", (await box.count()) === 1);
    if ((await box.count()) === 1) {
      await box.fill(nameOf(57));
      await press("button", "Find");
    } else await press("link", "Next");
    await press("link", `Revoke ${first}`);
    await press("button", `Revoke ${first}`);
    stop("in Settings › Agents, to revoked");
    await four("agents-revoked");
    const off = await api("GET", `/orgs/${ORG}/agents?per_page=100`);
    const all: unknown[] = Array.isArray(off.body) ? off.body : [];
    check(
      "githost says it's revoked",
      all.some(
        (a) =>
          Reflect.get(Object(a), "login") === first &&
          Reflect.get(Object(a), "revoked") === true,
      ),
      off.status,
    );

    step("finds one in the repository's Collaborators and removes it");
    const second = `${ORG}/${nameOf(41)}`;
    await start(`/${REPO}/settings/access`);
    await four("access-first");
    await start(`/${REPO}/settings/access`);
    const find = main.getByLabel("Find by login");
    check("it offers finding by name", (await find.count()) === 1);
    if ((await find.count()) === 1) {
      await find.fill(nameOf(41));
      await press("button", "Find");
    }
    await press("link", `Remove ${second}'s access`);
    await four("access-asks");
    await press("button", `Remove ${second}`);
    stop("in Collaborators, to removed (four pictures are in it)");
    const left = await api(
      "GET",
      `/repos/${REPO}/collaborators/${encodeURIComponent(second)}`,
    );
    check(
      "it's no collaborator anymore",
      left.status === 404,
      `${String(left.status)} ${(await words()).slice(0, 200)}`,
    );
    await four("access-removed");

    step("finds one by the search at the top");
    const third = `${ORG}/${nameOf(23)}`;
    await page.goto(
      `${base}/search?q=${encodeURIComponent(nameOf(23))}&type=users`,
    );
    const hit = page
      .getByRole("link", { name: new RegExp(nameOf(23)) })
      .first();
    check("search finds it", (await hit.count()) > 0);
    await four("search");
    await page.goto(`${base}/agents/${third}`);
    await four("agent");
    await start(`/agents/${third}`);
    await main.locator("summary", { hasText: "More" }).first().click();
    presses += 1;
    await press("link", "Revoke…");
    await four("agent-asks");
    await press("button", "Revoke keeper-23");
    stop("on its page, to revoked (four pictures are in it)");
    await four("agent-revoked");
  } finally {
    step("deletes the organization");
    if (made) {
      await page.goto(`${base}/orgs/${ORG}/settings`);
      await press("link", `Delete ${ORG}…`);
      if ((await page.locator("#verify").count()) > 0)
        await page.fill("#verify", ORG);
      await press("button", `Delete ${ORG}`);
      await page.waitForURL((u) => !u.pathname.startsWith(`/orgs/${ORG}/`));
      const gone = await api("GET", `/orgs/${ORG}`);
      check("the organization is deleted", gone.status === 404, gone.status);
    }
  }
}
