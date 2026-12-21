// People and organizations as their owner and a person invited to one meet them, signed in as mara on the
// seeded team (scripts/look.ts --walk), for the accounts rows of the parity inventory: make an organization,
// its description and what members get, invite ines and add an agent, ines answers, owner and member, a
// team with a member and a repository, the audit log, issue types, a repository deleted and restored, and a
// repository's access and people. Each page at 390 and 1440, light and dark. Only made-up people and work.
import type { Page } from "playwright-core";
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

type J = Record<string, unknown>;
const ORG = "lumen";

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const main = async (p: Page = page): Promise<string> =>
    (await p.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (name: string, p: Page = page): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await p.setViewportSize({ width, height: 900 });
        await p.emulateMedia({ colorScheme });
        if (p === page)
          await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = await p.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await p.setViewportSize({ width: 1440, height: 900 });
    await p.emulateMedia({ colorScheme: "light" });
  };
  const open = async (path: string, p: Page = page): Promise<void> => {
    const r = await p.goto(base + path);
    check(`${path} opens`, r?.status() === 200, r?.status());
  };
  const says = async (
    what: string,
    re: RegExp,
    p: Page = page,
  ): Promise<void> => {
    const text = await main(p);
    check(what, re.test(text), text.slice(0, 900));
  };
  const press = async (name: RegExp, p: Page = page): Promise<void> => {
    const target = p
      .getByRole("button", { name })
      .or(p.getByRole("link", { name }))
      .first();
    await Promise.all([p.waitForLoadState("load"), target.click()]);
    await p.waitForLoadState("load");
  };
  const api = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<{ status: number; body: J }> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const t = await r.text();
    let parsed: J = {};
    try {
      parsed = t === "" ? {} : (JSON.parse(t) as J);
    } catch {
      parsed = { text: t };
    }
    return { status: r.status, body: parsed };
  };

  // 1. A new organization, made on its form.
  await open("/organizations/new");
  await four("org-new");
  await page.getByLabel("Organization name").fill(ORG);
  await page.getByLabel(/Display name/).fill("Lumen Studio");
  await press(/^Create organization$/);
  await says("the organization is made, mara its owner", /Lumen Studio|lumen/);
  await four("org-page");
  await open("/orgs");
  await says("Your organizations lists it", /lumen/);
  await four("orgs-list");

  // 2. Its description, and what every member gets.
  await open(`/orgs/${ORG}/settings`);
  await page
    .locator('[name="description"]')
    .fill("Lighting rigs and the people who tune them.");
  await press(/^Save$/);
  await says("the description is saved", /saved/i);
  await four("org-settings");
  await open(`/orgs/${ORG}/settings/member-privileges`);
  await page.locator('[name="role"]').selectOption("write");
  await press(/^Save$/);
  await says("members get Write", /Write/);
  await four("org-member-privileges");

  // ines, signed in by a link a site administrator makes: her account exists before she is invited.
  await api("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await api("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const ines = await signInByLink(
    base,
    String(link.body["url"]),
    "ines",
    "ines",
  );

  // 3. People: invite ines, add mara's own agent (it joins at once).
  const agent = await api("POST", "/api/v3/user/agents", seed.token, {
    name: "lamplighter",
  });
  check("mara makes lamplighter", agent.status === 201, agent.status);
  await open(`/orgs/${ORG}/people`);
  await page.getByLabel("Login").fill("ines");
  await press(/^Invite$/);
  await says("ines is invited", /ines is invited/);
  await page.getByLabel("Login").fill("mara/lamplighter");
  await press(/^Invite$/);
  await says("the agent joins at once", /mara\/lamplighter is a member/);
  await four("org-people-invited");

  // 4. ines answers on her own: signed in by a link a site administrator makes.
  // The same page, with ines's session in place of mara's and mara's put back after: a second
  // browser context's page sits in the background, where a click can wait on a frame that never comes.
  const url = new URL(base);
  const as = async (value: string): Promise<void> => {
    await context.clearCookies({ name: "githost_session" });
    await context.addCookies([
      { name: "githost_session", value, domain: url.hostname, path: "/" },
    ]);
  };
  const maras = (await context.cookies(base)).find(
    (c) => c.name === "githost_session",
  );
  if (maras === undefined) throw new Error("mara has no session cookie");
  await as(ines.session);
  await open("/orgs");
  await says("ines sees the invitation under Invitations", /lumen/);
  await press(/^Answer/);
  await four("org-invitation");
  await press(/^Accept/);
  await says("ines is a member", /member of lumen|You're now a member/i);
  await as(maras.value);

  // 5. Owner and member: mara makes ines an owner, then a member again.
  await open(`/orgs/${ORG}/people`);
  await press(/^Make owner\W+ines$/);
  await says("ines is an owner", /ines is an owner of lumen/);
  await four("org-people-owners");
  await press(/^Make member\W+ines$/);
  await says("ines is a member again", /ines is a member of lumen/);

  // 6. A team: made, given a member and a repository, then a second one deleted.
  const repo = await api("POST", `/api/v3/orgs/${ORG}/repos`, seed.token, {
    name: "rigs",
    auto_init: true,
  });
  check("lumen/rigs is made", repo.status === 201, repo.status);
  await open(`/orgs/${ORG}/teams`);
  await four("org-teams-empty");
  await page.getByLabel("Name").fill("tuners");
  await press(/^Create team$/);
  await says("the team is made", /tuners/);
  await page.getByLabel(/login/i).first().fill("ines");
  await press(/^Add to team$/);
  await says("ines joins the team", /ines/);
  await page.locator("#team-repo").fill("rigs");
  await press(/^Add repository$/);
  await says("the team has rigs", /lumen\/rigs/);
  await four("org-team");
  // An owner takes a repository off the team, after a Confirm.
  await page
    .getByRole("link", { name: /^Remove (lumen\/)?rigs from tuners$/ })
    .click();
  await page.waitForLoadState("load");
  await four("org-team-repo-remove");
  await page.locator("#remove-team-repo button[type=submit]").first().click();
  await page.waitForLoadState("load");
  await says("rigs is off the team", /removed|no longer/i);
  await four("org-team-repo-removed");
  await open(`/orgs/${ORG}/teams`);
  await page.getByLabel("Name").fill("spare");
  await press(/^Create team$/);
  await press(/^Delete team/);
  await four("org-team-delete");
  await press(/^Delete the spare team$/);
  await says("the spare team is deleted", /spare deleted|deleted/i);

  // 7. Remove a member, then invite and cancel.
  await open(`/orgs/${ORG}/people`);
  await page.getByRole("link", { name: "Remove ines", exact: true }).click();
  await page.waitForLoadState("load");
  await four("org-people-remove");
  await page.locator("#remove-member button[type=submit]").first().click();
  await page.waitForLoadState("load");
  await says("ines is no longer a member", /no longer a member/);
  await page.getByLabel("Login").fill("ines");
  await press(/^Invite$/);
  await page
    .getByRole("link", { name: "Cancel ines's invitation", exact: true })
    .click();
  await page.waitForLoadState("load");
  await four("org-people-cancel");
  await press(/^Cancel the invitation$/);
  await says("the invitation is canceled", /canceled/);

  // 8. The audit log and issue types.
  await open(`/orgs/${ORG}/settings/audit-log`);
  // Read by mara, who did it: she's "you" in it.
  await says(
    "the audit log reads in sentences, its reader as you",
    /You invited ines .*You added yourself to lumen as an owner/,
  );
  await four("org-audit-log");
  await open(`/orgs/${ORG}/settings/issue-types`);
  await page.locator("#it-new-name").fill("Chore");
  await press(/^Add type$/);
  await says("Chore is a type", /Chore/);
  await four("org-issue-types");

  // 9. A repository deleted and restored from the organization's settings.
  await api("POST", `/api/v3/orgs/${ORG}/repos`, seed.token, {
    name: "scratch",
    auto_init: true,
  });
  const gone = await api("DELETE", `/api/v3/repos/${ORG}/scratch`, seed.token);
  check("lumen/scratch is deleted", gone.status === 204, gone.status);
  let listed = false;
  for (let i = 0; i < 15 && !listed; i++) {
    await open(`/orgs/${ORG}/settings/repositories`);
    listed = (await main()).includes("scratch");
    if (!listed) await page.waitForTimeout(2000);
  }
  check("the deleted repository is listed to restore", listed, await main());
  await four("org-deleted-repos");
  if (listed) {
    await page
      .getByRole("link", { name: `Restore ${ORG}/scratch`, exact: true })
      .click();
    await page.waitForLoadState("load");
    await four("org-restore");
    await page.locator("#restore button[type=submit]").first().click();
    await page.waitForLoadState("load");
    await says("scratch is restored", /restored/i);
  }

  // 10. A repository's access and people.
  await open(`/${ORG}/rigs/settings/access`);
  await four("repo-access");
  await open(`/${ORG}/rigs/people`);
  await four("repo-people");

  // 11. Signed out, the organization's page and a person's profile.
  const browser = context.browser();
  if (browser === null) throw new Error("no browser");
  const out = await browser.newContext();
  const outPage = await out.newPage();
  await open(`/${ORG}`, outPage);
  await open("/mara", outPage);
  await says("mara's profile reads signed out", /mara/, outPage);
  await out.close();
}
