// Adding a repository to an organization's own agent from its page (githost/githost#665), for
// `node scripts/look.ts --walk scripts/walk-665-add-repo.ts /agents`, signed in as mara, who owns harbor on the
// seeded team: an agent of harbor's made to work in harbor/host; under What it may do, Add a repository…; a name
// harbor has no repository by, refused beside its box; then harbor/books, added, and its Repositories tab lists it.
// Then taken away: the confirmation in place, then its role there removed, and gone from its Repositories tab. Last,
// ines, who can push to harbor/trials and doesn't administer it, takes it away from her own agent on its Repositories tab, and adds it
// to another of hers to read, then to write (#894).
// Only made-up people and repositories.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed, context } = w;
  page.setDefaultTimeout(45_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const says = async (what: string, re: RegExp): Promise<void> => {
    const text = await main();
    check(what, re.test(text), text.slice(0, 1200));
  };
  /** As `says`, for a role just given: its person's own list hears of it a moment after the form answers. */
  const saysSoon = async (what: string, re: RegExp): Promise<void> => {
    for (let i = 0; i < 20 && !re.test(await main()); i++) {
      await page.waitForTimeout(500);
      await page.reload();
    }
    await says(what, re);
  };
  const four = (name: string): Promise<void> => fourOf("#may-h", name);
  const fourOf = async (at: string, name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.locator(at).scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  // 1. harbor's agent, made to work in harbor/host alone.
  await page.goto(`${base}/orgs/harbor/settings/agents?new=1`);
  await page.locator("#agent-login").fill("wren");
  await page.locator("#agent-repo-1").fill("harbor/host");
  await page.locator('button[value="create"]').click();
  await page.waitForLoadState("load");
  await page.goto(`${base}/agents/harbor/wren`);
  await says(
    "what write lets it do is said",
    /Works in the repositories below\. Can change any file, workflow files and hooks included\./,
  );
  const open = page.getByRole("link", {
    name: "Add a repository… to where wren works",
  });
  check("it offers to add a repository", (await open.count()) === 1);
  await four("offered");

  // 2. The form, and a name harbor has no repository by: said beside its box, nothing added.
  await open.click();
  await page.waitForLoadState("load");
  const box = page.locator("#add-repo-1");
  check(
    "the box has the focus",
    (await page.evaluate("document.activeElement?.id")) === "add-repo-1",
  );
  await four("form");
  await box.fill("harbor/nowhere");
  await page.locator('button[value="add-repos"]').click();
  await page.waitForLoadState("load");
  await says(
    "the refusal says why",
    /harbor has no repository by that name that you can see/,
  );
  check(
    "the box keeps what was typed",
    (await page.locator("#add-repo-1").inputValue()) === "harbor/nowhere",
  );
  await four("refused");

  // 3. One it can have: added, and its Repositories tab lists it.
  await page.locator("#add-repo-1").fill("harbor/books");
  await page.locator('button[value="add-repos"]').click();
  await page.waitForLoadState("load");
  await says("it says what was added", /wren now has Write in harbor\/books\./);
  check("the form is closed", (await page.locator("#add-repo").count()) === 0);
  await four("added");
  await page.goto(`${base}/agents/harbor/wren?tab=repositories`);
  await says("its Repositories tab lists harbor/books", /harbor\/books/);

  // A saved key of that repository's, for wren.
  await page.goto(
    `${base}/harbor/books/settings/keys/new?agent=${encodeURIComponent("harbor/wren")}`,
  );
  await page.fill("#key-name", "MAPS_KEY");
  await page.fill("#key-key", "not-a-real-key-1");
  await page.fill("#key-hosts", "maps.example.com");
  await page.locator("[name=requests]").fill("GET /v1/tiles");
  await page.getByRole("button", { name: /^Save$/ }).click();
  await page.waitForLoadState("load");
  await page.getByRole("button", { name: /^Give the key$/ }).click();
  await page.waitForURL("**/settings/keys/*");

  // 4. Taken away again, after a confirmation that says what it loses.
  await page.goto(`${base}/agents/harbor/wren`);
  const away = page.getByRole("link", {
    name: "Take away… harbor/books from wren",
  });
  check("it offers to take harbor/books away", (await away.count()) === 1);
  await away.click();
  await page.waitForLoadState("load");
  await says(
    "the confirmation says what it loses",
    /Take harbor\/books away from wren\? wren can't work there from its next request\..*It loses MAPS_KEY, which it had only there\./,
  );
  await four("take-away");
  await page.getByRole("button", { name: "Take harbor/books away" }).click();
  await page.waitForLoadState("load");
  await says(
    "it's taken away",
    /wren has no role in harbor\/books now\. Add it again/,
  );
  check(
    "harbor/books isn't offered anymore",
    (await page
      .getByRole("link", { name: "Take away… harbor/books from wren" })
      .count()) === 0,
  );
  await says(
    "and that it can't use its key there",
    /MAPS_KEY in harbor\/books It can't use this one: it has no role there now\./,
  );
  await four("taken-away");
  await page.getByRole("link", { name: "Add it again" }).click();
  await page.waitForLoadState("load");
  check(
    "Add it again opens the form with harbor/books in it",
    (await page.locator("#add-repo-1").inputValue()) === "harbor/books",
  );
  await says(
    "and says which key it would have back",
    /Added there, it can use MAPS_KEY in harbor\/books, given to it earlier\./,
  );
  await four("add-again");
  await page.goto(`${base}/agents/harbor/wren?tab=repositories`);
  const listed = await main();
  check(
    "its Repositories tab no longer lists harbor/books",
    !/harbor\/books/.test(listed),
    listed.slice(0, 400),
  );
  // And added again: it has the key back, which nobody gave it again, so the page says that.
  await page.goto(`${base}/agents/harbor/wren?add=1&repo=harbor%2Fbooks`);
  await page.locator('button[value="add-repos"]').click();
  await page.waitForLoadState("load");
  const back =
    /wren now has Write in harbor\/books\. It can use MAPS_KEY in harbor\/books, given to it earlier\./;
  await says("added again, it says which key it has back", back);
  check(
    "and the key is no longer marked",
    !/It can't use this one/.test(await main()),
  );
  await page.evaluate("scrollTo(0, 0)");
  await shot("added-again", true);

  // 5. Its own person, who isn't an administrator of the repository, takes it away too.
  const send = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? null : JSON.parse(text);
  };
  await send("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = (await send("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  })) as { url: string };
  const ines = await signInByLink(base, link.url, "ines", "ines");
  await send("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "member",
  });
  await send("POST", "/api/v3/orgs/harbor/teams", seed.token, { name: "tide" });
  await send(
    "PUT",
    "/api/v3/orgs/harbor/teams/tide/memberships/ines",
    seed.token,
    {
      role: "member",
    },
  );
  await send(
    "PUT",
    "/api/v3/orgs/harbor/teams/tide/repos/harbor/trials",
    seed.token,
    {
      permission: "push",
    },
  );
  await context.clearCookies();
  await context.addCookies([
    { name: "githost_session", value: ines.session, url: base },
  ]);
  await page.goto(`${base}/settings/agents?new=1`);
  await page.locator("#agent-login").fill("kit");
  await page.locator("#agent-repo-1").fill("harbor/trials");
  await page.locator('button[value="create"]').click();
  await page.waitForLoadState("load");
  await page.goto(`${base}/agents/ines/kit`);
  const hers = page.getByRole("link", {
    name: "Take away… harbor/trials from kit",
  });
  check(
    "ines is offered to take harbor/trials away from kit",
    (await hers.count()) === 1,
    await main(),
  );
  if ((await hers.count()) === 1) {
    // On its Repositories tab, and asked there (githost#902). Her own list hears of it from harbor's a moment later:
    // the page after the press must not show what it says is gone.
    await page.goto(`${base}/agents/ines/kit?tab=repositories`);
    await hers.click();
    await page.waitForLoadState("load");
    await fourOf("#take-away", "tab-asks");
    await page.getByRole("button", { name: "Take harbor/trials away" }).click();
    await page.waitForLoadState("load");
    check(
      "the answer comes back to the Repositories tab",
      page.url().includes("tab=repositories"),
      page.url(),
    );
    check("harbor/trials isn't listed under it", (await hers.count()) === 0);
    await fourOf("#repos-h", "tab-taken");
    await says(
      "its own person, not an administrator there, takes it away",
      /kit has no role in harbor\/trials now\. Add it again/,
    );

    // She changes her mind: it was she who took it off, so she may add it again (githost#898).
    await page.getByRole("link", { name: "Add it again" }).click();
    await page.waitForLoadState("load");
    await page.locator('button[value="add-repos"]').click();
    await page.waitForLoadState("load");
    await saysSoon(
      "she adds it to kit again",
      /harbor\/trials Write Take away/,
    );

    // 6. She adds the same repository to another agent of hers, to read alone (githost#894): she has no
    // Collaborators page there.
    await page.goto(`${base}/settings/agents?new=1`);
    await page.locator("#agent-login").fill("tern");
    await page.locator('button[value="create"]').click();
    await page.waitForLoadState("load");
    const settings = await page.goto(`${base}/harbor/trials/settings/access`);
    check(
      "harbor/trials has no Collaborators page for ines",
      settings?.status() === 404,
      settings?.status(),
    );
    await page.goto(`${base}/agents/ines/tern?add=1`);
    check(
      "write is chosen to begin with",
      await page.locator('input[name="gives"][value="write"]').isChecked(),
    );
    await page.locator("#add-repo-1").fill("harbor/nowhere");
    await page.locator('input[name="gives"][value="read"]').check();
    await page.locator('button[value="add-repos"]').click();
    await page.waitForLoadState("load");
    check(
      "a refusal keeps the role chosen",
      await page.locator('input[name="gives"][value="read"]').isChecked(),
    );
    await four("role-kept");
    await page.locator("#add-repo-1").fill("harbor/trials");
    await page.locator('button[value="add-repos"]').click();
    await page.waitForLoadState("load");
    await saysSoon(
      "tern reads there, and no more",
      /harbor\/trials Read Take away/,
    );
    await page.goto(`${base}/agents/ines/tern?add=1`);
    await page.locator("#add-repo-1").fill("harbor/trials");
    await page.locator('button[value="add-repos"]').click();
    await page.waitForLoadState("load");
    await saysSoon(
      "named again, its role changes",
      /harbor\/trials Write Take away/,
    );
  }
}
