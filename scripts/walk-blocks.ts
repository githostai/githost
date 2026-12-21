// Blocked users, a person's and an organization's (githost/githost#363), as mara on the seeded team
// (scripts/look.ts --walk): her own list and harbor's, blocking someone by login, an organization refused,
// a member of harbor refused with why and what was typed kept, and unblocking. Only made-up people and
// organizations.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const shots = async (name: string): Promise<void> => {
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await shot(`${name}-${String(width)}-${theme}`, true);
      }
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const block = async (login: string): Promise<string> => {
    await page.getByLabel(/Their login/).fill(login);
    await page.getByRole("button", { name: "Block", exact: true }).click();
    await page.waitForLoadState();
    return await page.locator("main").innerText();
  };

  // Two people beside mara: theo, who has nothing here, and ines, a member of harbor.
  const put = async (path: string, body: unknown): Promise<void> => {
    const r = await fetch(base + path, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${path}: ${String(r.status)}`);
  };
  await put("/api/admin/accounts/theo", { token: false });
  await put("/api/admin/accounts/ines", { token: false });
  await put("/api/admin/orgs/harbor/members/ines", { role: "member" });

  for (const [here, name] of [
    ["/settings/blocked_users", "mine"],
    ["/orgs/harbor/settings/blocked_users", "harbor"],
  ] as const) {
    await page.goto(base + here);
    await page.waitForLoadState();
    const empty = await page.locator("main").innerText();
    check(
      `${name}: the page opens, saying what a block does`,
      empty.includes("can still read whatever they could read before"),
      empty.slice(0, 400),
    );
    await shots(`blocks-${name}-empty`);
    const org = await block("harbor");
    check(
      `${name}: an organization is refused, and its name stays typed`,
      org.includes("harbor is an organization: block the people in it") &&
        (await page.getByLabel(/Their login/).inputValue()) === "harbor",
      org.slice(0, 400),
    );
    await page.goto(base + here);
    const done = await block("theo");
    check(
      `${name}: blocking someone lists them`,
      done.includes("Blocked theo") &&
        (await page.getByRole("button", { name: /Unblock/ }).count()) === 1,
      done.slice(0, 400),
    );
    await shots(`blocks-${name}-blocked`);
    if (name === "harbor") {
      const member = await block("ines");
      check(
        `harbor: a member is refused, with why, and her name stays typed`,
        member.includes("remove them first, then block them") &&
          (await page.getByLabel(/Their login/).inputValue()) === "ines",
        member.slice(0, 400),
      );
      await shots("blocks-harbor-refused");
    }
    await page.goto(base + here);
    await page
      .getByRole("button", { name: /Unblock/ })
      .first()
      .click();
    await page.waitForLoadState();
    const after = await page.locator("main").innerText();
    check(
      `${name}: unblocking empties the list`,
      after.includes("Unblocked theo") && after.includes("Nobody is blocked"),
      after.slice(0, 400),
    );
  }
}
