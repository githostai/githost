// Whether a repository's setup runs unasked in a person's own codespace, and why the form's box starts off
// (githost/githost#569, #883), for `node scripts/look.ts --walk scripts/walk-codespace-setup.ts /codespaces`, signed
// in as mara on the seeded team. Only made-up people and repositories.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const says = async (what: string, re: RegExp): Promise<void> => {
    const text = await main();
    check(what, re.test(text), text.slice(0, 900));
  };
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

  // A codespace on a fork of her organization's repository runs its setup unasked. On a private one her agent made
  // for itself it's off, and the form says why before she makes it, until she gives somebody a role there (#883).
  const rest = async (
    method: string,
    path: string,
    body: object,
    token = seed.token,
  ): Promise<unknown> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`${method} ${path}`, r.ok, r.status);
    return r.status === 204 ? null : await r.json();
  };
  const setupOn = async (): Promise<boolean> =>
    await page.locator("[name=setup]").isChecked();
  await rest("POST", "/api/v3/repos/harbor/host/forks", { name: "host-fork" });
  await page.goto(`${base}/codespaces/new?repo=mara%2Fhost-fork&ref=main`);
  check("a fork of her organization's: its setup is on", await setupOn());
  const maker = await rest("POST", "/api/v3/user/agents", { name: "plover" });
  await rest(
    "POST",
    "/api/v3/user/repos",
    { name: "plover-notes", private: true, auto_init: true },
    String(Reflect.get(Object(maker), "token")),
  );
  const its = `${base}/codespaces/new?repo=mara%2Fplover-notes&ref=main`;
  await page.goto(its);
  check("one her agent made: its setup is off", !(await setupOn()));
  await says(
    "the form says why",
    /An agent of yours made mara\/plover-notes, and you haven't given anybody a role there yet\. They run only if you tick this\./,
  );
  await four("an-agents-own");
  await rest("PUT", "/api/v3/repos/mara/plover-notes/collaborators/ines", {
    permission: "pull",
  });
  await rest("POST", "/api/v3/user/agents", { name: "tern" });
  await page.goto(its);
  check(
    "ines invited and not in yet: it's still the agent's own",
    !(await setupOn()),
  );
  await rest(
    "PUT",
    "/api/v3/repos/mara/plover-notes/collaborators/mara%2Ftern",
    { permission: "push" },
  );
  await page.goto(its);
  check("once somebody has a role there, it's on", await setupOn());
}
