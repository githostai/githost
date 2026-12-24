// The settings nobody had used for real on a deployed githost (githost#916): a repository's General page, an
// organization's, Sign-in methods, a token near its end, and what the security log says of it all.
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-settings-live.ts
//
// A walk has ten minutes: WALK_FROM=token or organization starts further on. What it makes is named walk-settings…,
// and is gone at the end. It only looks at Sign-in methods: other walks may be signed in to the same account. A new
// token is never in a picture.
import type { LiveWalk } from "./live.ts";

const NAME = "walk-settings";
// One of its own each time: a deleted organization keeps its name for 90 days.
const ORG = `${NAME}-${Date.now().toString(36)}`;
const field = (body: unknown, key: string): string =>
  String(Reflect.get(Object(body), key));

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const both = async (name: string, whole = true): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, whole);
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
  const words = async (): Promise<string> =>
    (await main.innerText()).replace(/\s+/g, " ");
  const says = async (what: string, re: RegExp): Promise<void> =>
    check(what, re.test(await words()));
  const open = async (path: string): Promise<void> => {
    const r = await page.goto(base + path);
    check("the page opens", r?.status() === 200, r?.status());
  };
  const press = async (name: RegExp): Promise<void> => {
    await main
      .getByRole("button", { name })
      .or(main.getByRole("link", { name }))
      .first()
      .click();
    await page.waitForLoadState("load");
  };

  const login = field((await api("GET", "/user")).body, "login");
  let repo: string | undefined;
  let token = false;
  let org = false;
  try {
    if (process.env.WALK_FROM === undefined) {
      step("a repository's General page");
      const r = await api("POST", "/user/repos", {
        name: NAME,
        private: true,
        auto_init: true,
      });
      check("the repository is made", r.status === 201, r.status);
      if (r.status !== 201) return;
      repo = `${login}/${NAME}`;
      await open(`/${repo}/settings`);
      await both("repo-general");
      await page.fill("#about-description", "Tide tables for a made-up harbor");
      await page.fill("#about-topics", "tides harbor");
      await main
        .locator('form:has(#about-description) button[value="about"]')
        .click();
      await page.waitForLoadState("load");
      check(
        "the description is kept",
        (await page.inputValue("#about-description")).startsWith("Tide tables"),
      );
      await both("repo-saved");
      await page.fill("#repo-name", `${NAME}-renamed`);
      await press(/^Rename$/);
      repo = `${login}/${NAME}-renamed`;
      check(
        "it's at its new name",
        new URL(page.url()).pathname.startsWith(`/${repo}`),
      );
      await both("repo-renamed");
      await page.goto(`${base}/${login}/${NAME}`);
      check(
        "its old address leads there",
        new URL(page.url()).pathname === `/${repo}`,
      );
      await open(`/${repo}/settings`);
      await press(/^Change visibility/);
      await both("repo-visibility");
      await open(`/${repo}/settings`);
      await press(/^Archive this repository/);
      await press(new RegExp(`^Archive ${repo}`));
      await says("it's archived", /archived/i);
      await both("repo-archived");
      await press(/^Unarchive this repository/);
      await press(new RegExp(`^Unarchive ${repo}`));
      await press(/^Delete this repository/);
      await both("repo-delete");
      await page.fill("#verify", `${login}/${NAME}`);
      await press(new RegExp(`^Delete ${repo}`));
      await says("another name deletes nothing", /Nothing was deleted/);
      await page.fill("#verify", repo);
      await press(new RegExp(`^Delete ${repo}`));
      repo = undefined;
      await both("repo-deleted");
    }

    if (process.env.WALK_FROM !== "organization") {
      step("a token near its end");
      await open("/settings/tokens");
      const left = main.getByRole("link", {
        name: `Revoke ${NAME}`,
        exact: true,
      });
      if ((await left.count()) > 0) {
        await left.first().click();
        await press(new RegExp(`^Revoke .${NAME}`));
        check("one a stopped walk left is revoked", (await left.count()) === 0);
      }
      await open("/settings/tokens?new=1");
      await both("token-new");
      await page.fill("#token-name", NAME);
      await page.selectOption(
        "#token-expires",
        (await page
          .locator("#token-expires option")
          .first()
          .getAttribute("value")) ?? "",
      );
      await press(/^Generate token$/);
      token = true;
      await open("/settings/tokens");
      const row = main.locator("li, tr").filter({ hasText: NAME }).first();
      check(
        "it's in the list, with its end",
        /end|expire/i.test(await row.innerText()),
      );
      await both("tokens", false);
      await press(new RegExp(`^Renew ${NAME}`));
      await both("token-renew", false);
      await open("/settings/tokens");
      await press(new RegExp(`^Change ${NAME}`));
      await both("token-change");
      await open("/settings/tokens");
      await press(new RegExp(`^Revoke ${NAME}`));
      await both("token-revoke", false);
      await press(new RegExp(`^Revoke .${NAME}`));
      token = false;
      await open("/settings/tokens");
      check("it's gone", (await left.count()) === 0);

      step("Sign-in methods, only looked at");
      await open("/settings/sign-in");
      await both("sign-in");
    }

    step("an organization's General page");
    await open("/organizations/new");
    await page.fill("#org-login", ORG);
    await press(/^Create organization$/);
    // Its page once it's made; the form again, with why, when it isn't.
    await page
      .waitForURL((u) => u.pathname !== "/organizations/new", {
        timeout: 15_000,
      })
      .catch(() => undefined);
    org = (await api("GET", `/orgs/${ORG}`)).status === 200;
    check("the organization is made", org, org ? "" : await words());
    if (org) {
      await open(`/orgs/${ORG}/settings`);
      await both("org-general");
      await page.fill("#org-name", "The Harbor Office");
      await main.locator("form:has(#org-name) button").click();
      await page.waitForLoadState("load");
      await says("the name is saved", /The display name is saved/);
      await page.fill("#org-description", "A made-up harbor's office");
      await main.locator("form:has(#org-description) button").click();
      await page.waitForLoadState("load");
      await says("the description is saved", /The description is saved/);
      for (const at of ["member-privileges", "codespaces", "audit-log"]) {
        await open(`/orgs/${ORG}/settings/${at}`);
        await both(`org-${at}`);
      }
      await open(`/orgs/${ORG}/settings`);
      await press(new RegExp(`^Delete ${ORG}…`));
      await both("org-delete");
    }

    step("what the security log says of it");
    await open("/settings/security-log");
    await says("it has the token", new RegExp(NAME));
    await both("security-log");
  } finally {
    step("deletes what it made");
    if (token) {
      await open("/settings/tokens");
      await press(new RegExp(`^Revoke ${NAME}`));
      await press(new RegExp(`^Revoke .${NAME}`));
      await says("the token is revoked", /revoked/i);
    }
    if (repo !== undefined) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
    if (org) {
      await open(`/orgs/${ORG}/settings`);
      await press(new RegExp(`^Delete ${ORG}…`));
      if ((await page.locator("#verify").count()) > 0)
        await page.fill("#verify", ORG);
      await press(new RegExp(`^Delete ${ORG}$`));
      const left = await api("GET", `/orgs/${ORG}`);
      check("the organization is deleted", left.status === 404, left.status);
    }
  }
}
