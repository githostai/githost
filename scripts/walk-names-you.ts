// A long comment thanks a helper first and names a person only at its end (githost#1197): what their Home and their
// Notifications quote of it, and what Home's first line says while it's unread and once it's read. Made-up people, no model.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-names-you.ts
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

const REPO = "mara/garden";
const FOR_HER =
  "@ines, this is ready for you to look at. Merge it when you're happy.";

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const must = async (
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (r.status >= 300)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${text.slice(0, 300)}`,
      );
    return text === "" ? {} : { ...(JSON.parse(text) as object) };
  };
  const mara = seed.token;
  await must(mara, "POST", "/api/v3/user/repos", {
    name: "garden",
    auto_init: true,
    private: true,
  });
  await must(mara, "PUT", "/api/admin/accounts/ines", { token: false });
  const link = await must(seed.session, "POST", "/api/admin/signin/links", {
    login: "ines",
  });
  const ines = await signInByLink(base, String(link["url"]), "ines", "ines");
  const asked = await must(
    mara,
    "PUT",
    `/api/v3/repos/${REPO}/collaborators/ines`,
    { permission: "push" },
  );
  await must(
    ines.token,
    "PATCH",
    `/api/v3/user/repository_invitations/${String(asked["id"])}`,
  );
  const helper: Record<string, string> = {};
  for (const name of ["rake", "spade"])
    helper[name] = String(
      (
        await must(mara, "POST", "/api/v3/user/agents", {
          name,
          repositories: [REPO],
          role: "write",
        })
      )["token"],
    );
  const issue = await must(mara, "POST", `/api/v3/repos/${REPO}/issues`, {
    title: "Say when the garden opens",
    body: "The page doesn't say.",
  });
  await w.context.addCookies([
    { name: "githost_session", value: ines.session, url: base },
  ]);
  const home = async (): Promise<string> => {
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    return flat(await page.locator("main").innerText());
  };
  // The invitation and all else that a new account is told of, read first.
  await must(ines.token, "PUT", "/api/v3/notifications", { read: true });
  console.log(`Before: ${(await home()).slice(0, 500)}`);

  await must(
    helper["rake"] ?? "",
    "POST",
    `/api/v3/repos/${REPO}/issues/${String(issue["number"])}/comments`,
    {
      body: `@mara/spade, thank you: the page reads well. ${"It has what was asked for, and nothing else. ".repeat(6)}${FOR_HER}`,
    },
  );
  let said = await home();
  for (let i = 0; i < 20 && !said.includes("Merge it when"); i++) {
    await nap(2_000);
    said = await home();
  }
  console.log(`After: ${said.slice(0, 900)}`);
  check(
    "Home quotes the sentence that names her, and not the thanks",
    said.includes("Merge it when you're happy") &&
      !said.includes("the page reads well"),
    said.slice(0, 900),
  );
  check(
    "and doesn't say that nothing's waiting",
    !/Nothing's waiting for you/.test(said) && /haven't read/.test(said),
    said.slice(0, 300),
  );
  check(
    "it says who, and on what, which is the way there",
    /rake on Say when the garden opens/.test(said) &&
      (await page
        .locator(".mt")
        .getByRole("link", { name: "Say when the garden opens" })
        .count()) === 1,
    said.slice(0, 500),
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(300);
      await shot(`named-${String(width)}-${colorScheme}`, true);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`Home fits ${String(width)}`, over <= 0, over);
    }
  // A comment is listed there once a few seconds have brought no more to it.
  let listed = "";
  for (let i = 0; i < 15 && !listed.includes("Merge it when"); i++) {
    if (i > 0) await nap(2_000);
    await page.goto(`${base}/notifications`);
    listed = flat(await page.locator("main").innerText());
  }
  check(
    "Notifications quotes the same",
    listed.includes("Merge it when you're happy"),
    listed.slice(0, 700),
  );
  await shot("notifications-390", true);

  await page.goto(`${base}/${REPO}/issues/${String(issue["number"])}`);
  await page.waitForTimeout(3_000);
  said = await home();
  for (let i = 0; i < 10 && said.includes("haven't read"); i++) {
    await nap(2_000);
    said = await home();
  }
  check(
    "once she has read it, nothing's waiting",
    /Nothing's waiting for you/.test(said),
    said.slice(0, 500),
  );
  await shot("read-390", true);
}
