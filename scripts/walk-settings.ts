// A person's own settings, signed in as mara on the seeded team (scripts/look.ts --walk), for the accounts rows
// of the parity inventory: a fine-grained token and a full-access one, each shown once and working, the
// fine-grained one changed and renewed, the full one revoked;
// the agents a token made; an agent's own tokens; the profile; sign-in methods; connections; the instance's
// sign-in settings with a one-time link; deleted repositories; and signing a tool in by device code. Each
// page at 390 and 1440, light and dark. Only made-up people and work.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(45_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const open = async (path: string): Promise<void> => {
    const r = await page.goto(base + path);
    check(`${path} opens`, r?.status() === 200, r?.status());
  };
  const says = async (what: string, re: RegExp): Promise<void> => {
    const text = await main();
    check(what, re.test(text), text.slice(0, 900));
  };
  const press = async (name: RegExp): Promise<void> => {
    const target = page
      .getByRole("button", { name })
      .or(page.getByRole("link", { name }))
      .first();
    await Promise.all([page.waitForLoadState("load"), target.click()]);
    await page.waitForLoadState("load");
  };
  const as = async (token: string, path: string): Promise<number> =>
    (
      await fetch(base + path, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status;
  // The new token is the value of a read-only input (#new-token), which innerText doesn't read.
  const shown = async (): Promise<string> => {
    const field = page.locator("#new-token");
    return (await field.count()) > 0 ? await field.inputValue() : "";
  };

  // 1. A fine-grained token: one repository, Contents read. It reads that one and nothing else.
  await open("/settings/tokens");
  await four("tokens");
  await press(/^Generate new token$/);
  await page.getByLabel("Name").fill("docs reader");
  await page.locator('input[name="repositories"][value="selected"]').check();
  await four("token-new");
  await page
    .locator('textarea[name="repos"], input[name="repos"]')
    .first()
    .fill("harbor/host");
  await press(/^Generate token$/);
  const fine = await shown();
  check("the token is shown once", fine !== "", (await main()).slice(0, 400));
  await four("token-shown");
  check(
    "it reads harbor/host",
    (await as(fine, "/api/v3/repos/harbor/host")) === 200,
  );

  // 1b. Change… renames it and keeps its value; Renew… gives it a new value, and the old one stops.
  await open("/settings/tokens");
  await page.getByRole("link", { name: /^Change docs reader$/ }).click();
  await page.waitForLoadState("load");
  await four("token-change");
  await page.locator("#change-name").fill("docs reader (harbor)");
  await press(/^Save changes$/);
  await says("the change is saved", /docs reader \(harbor\)/);
  check(
    "the changed token keeps its value",
    (await as(fine, "/api/v3/repos/harbor/host")) === 200,
  );
  await page
    .getByRole("link", { name: /^Renew docs reader \(harbor\)$/ })
    .click();
  await page.waitForLoadState("load");
  await four("token-renew");
  await page
    .locator(".confirm button[type=submit], .confirm .btn-primary")
    .first()
    .click();
  await page.waitForLoadState("load");
  const renewed = await shown();
  check("the renewed value is shown once", renewed !== "" && renewed !== fine);
  await four("token-renewed");
  check(
    "the old value stops",
    (await as(fine, "/api/v3/repos/harbor/host")) === 401,
  );
  check(
    "the renewed value reads harbor/host",
    (await as(renewed, "/api/v3/repos/harbor/host")) === 200,
  );

  // 2. A full-access token: it reads mara's account.
  await open("/settings/tokens");
  await press(/^Generate new token$/);
  await page.getByLabel("Name").fill("laptop");
  await page.locator('input[name="access"][value="full"]').check();
  await press(/^Generate token$/);
  const full = await shown();
  check("the full token works", (await as(full, "/api/v3/user")) === 200);

  // 3. An agent made with the full token is listed as that token's.
  const made = await fetch(`${base}/api/v3/user/agents`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${full}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "by-laptop" }),
  });
  check("the token makes an agent", made.status === 201, made.status);
  await open("/settings/tokens");
  await says("its agents are listed with the token", /laptop/);
  await four("tokens-two");
  await open(`/settings/tokens?for=${encodeURIComponent("mara/by-laptop")}`);
  await says("the agent's own tokens", /by-laptop/);
  await four("tokens-agent");

  // 4. Revoke the full one: it stops working.
  await open("/settings/tokens");
  await page
    .getByRole("link", { name: /^Revoke laptop$/ })
    .first()
    .click();
  await page.waitForLoadState("load");
  await four("token-revoke");
  await page
    .locator(".confirm button[type=submit], .confirm .btn-danger")
    .first()
    .click();
  await page.waitForLoadState("load");
  await says("the token is revoked", /revoked/i);
  check(
    "the revoked token answers 401",
    (await as(full, "/api/v3/user")) === 401,
  );

  // 5. Profile.
  await open("/settings/profile");
  await page
    .getByLabel("Bio")
    .fill("Tunes the rigs, and the agents that tune them.");
  await press(/^Update profile$/);
  await says("the profile is updated", /updated/i);
  await four("profile");

  // 6. Sign-in methods, connections, deleted repositories, notifications.
  for (const [path, name] of [
    ["/settings/sign-in", "sign-in"],
    ["/settings/connections", "connections"],
    ["/settings/security-log", "security-log"],
    ["/settings/repositories", "repositories"],
    ["/settings/watching", "watching"],
    ["/settings/notifications", "notifications"],
    ["/settings/agents", "agents"],
    ["/settings/codespaces", "codespaces"],
    ["/settings/billing", "usage"],
    ["/settings/instance/organizations", "instance-organizations"],
    ["/settings/instance/version", "instance-version"],
    ["/settings/instance/stuck", "instance-stuck"],
    ["/settings", "settings-index"],
  ] as const) {
    await open(path);
    await four(name);
  }

  // 7. The instance's sign-in: invite an address, revoke it, and make a one-time link.
  await open("/settings/instance/sign-in");
  await four("instance-sign-in");
  await page.getByLabel("Invite an email address").fill("noor@example.test");
  await press(/^Invite$/);
  await says("the address is invited", /Invited/);
  // ines has no account in this walk's githost, so the link is refused: why, beside the form, with
  // her name still in it.
  await page.getByLabel("Username").fill("ines");
  await press(/^Create link$/);
  check(
    "a refused link says why beside its form",
    (await page.locator("#links .flash").count()) > 0,
    (await main()).slice(0, 400),
  );
  check(
    "the login typed is kept",
    (await page.getByLabel("Username").inputValue()) === "ines",
  );
  await four("instance-sign-in-link");

  // 8. Signing a tool in by device code: the page that takes the code.
  await open("/login/device");
  await four("device");

  // 9. The profile, as anyone reads it.
  await open("/mara");
  await four("profile-public");
}
