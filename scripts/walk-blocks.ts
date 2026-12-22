// Blocked users, a person's and an organization's (githost/githost#363), as mara on the seeded team
// (scripts/look.ts --walk): her own list and harbor's, blocking someone by login, an organization refused,
// a member of harbor refused with why and what was typed kept, and unblocking. Only made-up people and
// organizations.
import { signInByLink } from "../tests/signin/claim.ts";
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
  const send = async (
    method: string,
    path: string,
    body: unknown,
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
    if (!r.ok) throw new Error(`${path}: ${String(r.status)}`);
    const text = await r.text();
    return text === "" ? undefined : (JSON.parse(text) as unknown);
  };
  const put = async (path: string, body: unknown): Promise<unknown> =>
    send("PUT", path, body);
  await put("/api/admin/accounts/theo", { token: false });
  await put("/api/admin/accounts/ines", { token: false });
  const link = (await send(
    "POST",
    "/api/admin/signin/links",
    { login: "ines" },
    seed.session,
  )) as { readonly url: string };
  const ines = await signInByLink(base, link.url, "ines", "ines");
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
      empty.includes("can still read what they could"),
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
        member.includes("ines is a member of harbor. Remove them first") &&
          (await page
            .getByRole("link", { name: "harbor's people" })
            .count()) === 1 &&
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

  // From where they are met (githost#740): ines comments in harbor/host, and mara blocks her from the comment's menu.
  const issue = `/harbor/host/issues/${String(seed.issues["floor"])}`;
  await send(
    "POST",
    `/api/v3/repos${issue}/comments`,
    { body: "I'd do this another way." },
    ines.token,
  );
  // And mara, through her token, does several things in a row: its name follows hers in each (components/Via.astro).
  await send("POST", `/api/v3/repos${issue}/comments`, {
    body: "Which way?",
  });
  await send("POST", `/api/v3/repos${issue}/labels`, { labels: ["bug"] });
  await send("POST", `/api/v3/repos${issue}/assignees`, {
    assignees: ["mara"],
  });
  await page.goto(base + issue);
  await shots("via-in-a-list");
  const menu = page.getByLabel("Actions on ines's comment");
  await menu.scrollIntoViewIfNeeded();
  await menu.click();
  const item = page.getByRole("link", { name: "Block ines…" });
  check("a comment's menu has Block", await item.isVisible());
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      if (!(await item.isVisible())) await menu.click();
      await menu.scrollIntoViewIfNeeded();
      await shot(`block-menu-${String(width)}-${theme}`);
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 900 });
  if (!(await item.isVisible())) await menu.click();
  await item.click();
  await page.waitForURL(/blocked_users/);
  check(
    "it leads to harbor's Blocked users, with ines filled in",
    page.url().includes("/orgs/harbor/settings/blocked_users") &&
      (await page.getByLabel(/Their login/).inputValue()) === "ines",
    page.url(),
  );
  await page.getByRole("button", { name: "Block", exact: true }).click();
  await page.getByRole("link", { name: "harbor's people" }).click();
  await page.waitForURL(/\/orgs\/harbor\/people/);
  await send("DELETE", "/api/v3/orgs/harbor/members/ines", {});
  await page.goto(base + issue);
  await menu.click();
  await item.click();
  await page.waitForURL(/blocked_users/);
  await page.getByRole("button", { name: "Block", exact: true }).click();
  await page.getByRole("button", { name: /Unblock/ }).waitFor();
  const blocked = await page.locator("main").innerText();
  check(
    "no longer a member, she's blocked",
    blocked.includes("Blocked ines"),
    blocked.slice(0, 300),
  );
  await page.goto(`${base}/orgs/harbor/settings/blocked_users?login=ines`);
  const already = await page.locator("main").innerText();
  check(
    "opened for her again, it says she's blocked already",
    already.includes("ines is blocked already"),
    already.slice(0, 500),
  );
  await shots("blocks-already");

  // And from her profile, on mara's own list.
  await page.goto(`${base}/ines`);
  await shots("block-profile");
  await page.getByRole("link", { name: "Block ines…" }).click();
  await page.waitForURL(/\/settings\/blocked_users/);
  check(
    "her profile leads to mara's own list, with ines filled in",
    (await page.getByLabel(/Their login/).inputValue()) === "ines",
    page.url(),
  );

  // (mara-work is the sign-in provider's one identity left over here.)
  // noor administers harbor/host and is a member of harbor, not an owner: the same menu leads to who can block there.
  await put("/api/admin/accounts/noor", { token: false });
  const noorLink = (await send(
    "POST",
    "/api/admin/signin/links",
    { login: "noor" },
    seed.session,
  )) as { readonly url: string };
  const noor = await signInByLink(base, noorLink.url, "noor", "mara-work");
  await put("/api/admin/orgs/harbor/members/noor", { role: "member" });
  await put("/api/v3/repos/harbor/host/collaborators/noor", {
    permission: "admin",
  });
  await page
    .context()
    .addCookies([{ name: "githost_session", value: noor.session, url: base }]);
  await page.goto(base + issue);
  await menu.click();
  await item.click();
  await page.waitForURL(/blocked_users/);
  const told = await page.locator("main").innerText();
  check(
    "an administrator who isn't an owner is told whom to ask",
    told.includes("Only harbor's owners can block someone") &&
      (await page
        .getByRole("button", { name: "Block", exact: true })
        .count()) === 0,
    told.slice(0, 400),
  );
  await shots("blocks-not-owner");
}
