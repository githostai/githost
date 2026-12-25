// The list of every key and secret saved in an organization, on githost.ai (githost#1072): one name saved in four
// places, found from the list and from search, then its delete question; and beside it, what somebody loses with a
// lower base permission. In stages, since its member accepts from another account:
//
//   a  makes the organization and saves the name (its owner)     c  lowers the base permission (its owner)
//   b  accepts the invitation (the member's stand-in)             d  deletes the organization (its owner)
//
//   WALK_ORG=walk-<release>-<letters> WALK_STAGE=a node scripts/live.ts --stand-in <account> scripts/walk-saved-names-live.ts
import type { LiveWalk } from "./live.ts";
import { sealValue } from "../apps/repo/src/ci/secret-seal.ts";
const ORG = process.env["WALK_ORG"] ?? "";
const STAGE = process.env["WALK_STAGE"] ?? "";
const REPO = `${ORG}/tides`;
const NAME = "WALK_TIDE_TOKEN";
const field = (v: unknown, k: string): unknown => Reflect.get(Object(v), k);
export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  page.setDefaultTimeout(30_000);
  if (!/^walk-[0-9]+-[a-z0-9]+$/.test(ORG)) throw new Error("no name");
  const text = async () =>
    (await page.locator("main").innerText()).replaceAll(/\s+/g, " ");
  const four = async (name: string, full = true) => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, full);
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
  const open = async (path: string) => {
    const t = Date.now();
    const r = await page.goto(base + path);
    check(`opens ${path.replaceAll(ORG, "ORG")}`, r?.status() === 200, [
      r?.status(),
      Date.now() - t,
    ]);
  };
  const secret = async (at: string, more: Record<string, unknown> = {}) => {
    const k = (await api("GET", `${at}/public-key`)).body;
    const r = await api("PUT", `${at}/${NAME}`, {
      encrypted_value: sealValue("not-a-real-token", String(field(k, "key"))),
      key_id: field(k, "key_id"),
      ...more,
    });
    check("a secret is saved", r.status < 300, r.status);
  };
  if (STAGE === "a") {
    step("makes an organization, a repository, a key's name in four places");
    await page.goto(`${base}/organizations/new`);
    await page.fill("#org-login", ORG);
    await page.getByRole("button", { name: "Create organization" }).click();
    await page.waitForURL((u) => u.pathname !== "/organizations/new");
    const r = await api("POST", `/orgs/${ORG}/repos`, {
      name: "tides",
      private: true,
      auto_init: true,
    });
    check("the repository is made", r.status === 201, r.status);
    await secret(`/orgs/${ORG}/actions/secrets`, { visibility: "all" });
    await secret(`/repos/${REPO}/actions/secrets`);
    await secret(`/repos/${REPO}/codespaces/secrets`);
    check(
      "an environment",
      (await api("PUT", `/repos/${REPO}/environments/production`, {})).status <
        300,
    );
    await secret(`/repos/${REPO}/environments/production/secrets`);
    await page.waitForTimeout(5000);
    step("the list, from Keys, and by name");
    await open(`/orgs/${ORG}/settings/saved`);
    check("all", (await text()).includes(NAME), (await text()).slice(-900));
    await four("saved");
    await page.getByLabel("Find by name").fill("walk_tide");
    await page.keyboard.press("Enter");
    await page.waitForURL(/find=/);
    const hrefs: string[] = [];
    for (const a of await page.locator(".sv-places a").all())
      hrefs.push((await a.getAttribute("href")) ?? "");
    check("four places", hrefs.length === 4, hrefs.length);
    for (const h of new Set(hrefs)) {
      const at = await page.goto(new URL(h, base).href);
      check(
        "the place has it",
        at?.status() === 200 &&
          (await page.locator("main").innerText()).includes(NAME),
        new URL(h, base).pathname.replaceAll(ORG, "ORG"),
      );
    }
    await open(`/orgs/${ORG}/settings/saved?find=zebra`);
    check("none", true, (await text()).slice(-400));
    await open("/settings/saved");
    check("mine", true, (await text()).slice(-500));
    step("from search");
    await open(`/search?q=${NAME}`);
    check("said", true, await page.locator(".sr-none").innerText());
    await four("search");
    await page.locator(".sr-none a", { hasText: ORG }).first().click();
    await page.waitForURL(/settings\/saved/);
    check(
      "search leads to the name",
      (await page.locator(".sv-name").allInnerTexts()).join() === NAME,
      (await page.locator(".sv-name").allInnerTexts()).join(),
    );
    step("the question before a delete");
    await open(
      `/${REPO}/settings/secrets/actions?confirm=delete&name=${NAME}#delete`,
    );
    check(
      "it says it was saved just now",
      / ago|just now|minute/.test(await text()),
      (await page.locator("#delete").innerText()).replaceAll(/\s+/g, " "),
    );
    await four("delete");
    step("invites a member, and somebody from outside to the repository");
    const m = await api("PUT", `/orgs/${ORG}/memberships/tides-stand-in`, {
      role: "member",
    });
    check("a member is invited", m.status === 200, [
      m.status,
      field(m.body, "state"),
    ]);
    await open(`/${REPO}/settings/access?add=1`);
    check(
      "the form says who gets it at once",
      /at once/.test(await page.locator("#grant-login-hint").innerText()),
      await page.locator("#grant-login-hint").innerText(),
    );
    check(
      "it opens on Read",
      await page
        .locator("form:has(#grant-login) input[value=pull]")
        .isChecked(),
    );
    await page.fill("#grant-login", "walk-stand-in");
    await page.waitForTimeout(1500);
    await page
      .locator(
        "form:has(#grant-login) button[type=submit], form:has(#grant-login) button[value=add]",
      )
      .first()
      .click();
    await page.waitForURL(/done=/);
    check(
      "invited, with where to accept",
      (await text()).includes("/invitations"),
      (await page.locator("main .flash").first().innerText())
        .replaceAll(/\s+/g, " ")
        .replaceAll(ORG, "ORG"),
    );
    await four("invited");
  }
  if (STAGE === "b") {
    step("accepts");
    const r = await api("PATCH", `/user/memberships/orgs/${ORG}`, {
      state: "active",
    });
    check("a member now", r.status === 200, [r.status, field(r.body, "state")]);
    const s = await page.goto(`${base}/${REPO}`);
    check("the base permission lets them in, or not", true, s?.status());
    for (const p of [
      `/orgs/${ORG}/settings/saved`,
      `/orgs/${ORG}/settings/member-privileges`,
    ])
      check(
        "an owner's page is nobody else's",
        (await page.goto(base + p))?.status() === 404,
      );
  }
  if (STAGE === "c") {
    const P = `/orgs/${ORG}/settings/member-privileges`;
    const pick = async (role: string) => {
      await open(P);
      await page.selectOption("#base-role", role);
      await page.locator("form:has(#base-role) button").click();
      await page.waitForURL(/confirm=|done=/);
    };
    step("lowering what every member gets, while the member has nothing else");
    await open(P);
    check("now", true, await page.locator("#base-role").inputValue());
    if ((await page.locator("#base-role").inputValue()) !== "read")
      await pick("read");
    await pick("none");
    check(
      "names who loses everything",
      /Lose every repository that isn't public: tides-stand-in/.test(
        await text(),
      ),
      (await text()).slice(-1100),
    );
    await four("base-asked");
    step("gives the member the repository");
    await open(`/${REPO}/settings/access?add=1`);
    await page.fill("#grant-login", "tides-stand-in");
    await page.waitForTimeout(1500);
    await page
      .locator(
        "form:has(#grant-login) button[type=submit], form:has(#grant-login) button[value=add]",
      )
      .first()
      .click();
    await page.waitForURL(/done=/);
    check(
      "at once",
      /can now reach/.test(await text()),
      (await page.locator("main .flash").first().innerText()).replaceAll(
        /\s+/g,
        " ",
      ),
    );
    await four("member-added");
    await pick("none");
    check(
      "now nobody loses one",
      /Nobody loses a repository/.test(await text()),
      (await text()).slice(-900),
    );
    await page.getByRole("button", { name: "Lower it to No access" }).click();
    await page.waitForURL(/done=/);
    check(
      "done, with the list again",
      /Nobody lost a repository/.test(await text()),
      (await text()).slice(-900),
    );
    await four("base-done");
  }
  if (STAGE === "d") {
    step("deletes the organization");
    await page.goto(`${base}/orgs/${ORG}/settings`);
    await page.getByRole("link", { name: `Delete ${ORG}…` }).click();
    await page.waitForLoadState("load");
    if ((await page.locator("#verify").count()) > 0)
      await page.fill("#verify", ORG);
    await page.getByRole("button", { name: `Delete ${ORG}` }).click();
    await page.waitForURL((u) => !u.pathname.startsWith(`/orgs/${ORG}/`));
    const gone = await api("GET", `/orgs/${ORG}`);
    check("the organization is deleted", gone.status === 404, gone.status);
  }
}
