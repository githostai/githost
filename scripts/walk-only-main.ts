// Letting only main put a site online, as somebody does who follows their agent's steps on a phone (githost#1128): the
// environment, the one branch with the choice that asks for it, and the secret a link names. Then who may use an
// organization's codespaces, which said Done the same way.
//
//   node scripts/look.ts --walk scripts/walk-only-main.ts
import type { Walk } from "./look.ts";

export const minutes = 10;
const REPO = "harbor/bake-sale";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const api = (method: string, path: string, body?: object) =>
    fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const made = await api("POST", "/orgs/harbor/repos", {
    name: "bake-sale",
    auto_init: true,
  });
  check("a repository for the site", made.status === 201, made.status);
  const four = async (name: string, at: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
        await page.emulateMedia({ colorScheme });
        await page
          .locator(at)
          .first()
          .evaluate("el => el.scrollIntoView({ block: 'center' })");
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };

  const list = `/${REPO}/settings/environments`;
  await page.goto(base + list);
  check(
    "the first one is offered as production, filled in",
    (await page.locator("#env-new").inputValue()) === "production",
  );
  await four("list", "#env-new");
  await page.getByRole("button", { name: "Add environment" }).click();
  const here = `${list}/production`;
  await page.waitForURL((u) => u.pathname === here);

  const name = page.locator("#env-first");
  const choose = page.locator("#env-refs");
  const save = page.locator('button[value="refs"]');
  check("no name is asked for at first", !(await name.isVisible()));
  await choose.selectOption("patterns");
  check("the choice asks for the name at once", await name.isVisible());
  await four("chosen", "#env-refs");

  const rules = async (): Promise<unknown> => {
    const r = await api("GET", `/repos/${REPO}/environments/production`);
    return Reflect.get(Object(await r.json()), "deployment_branch_policy");
  };
  await save.click();
  await page.getByText("Nothing is saved yet").waitFor();
  check("with no name, nothing is saved", (await rules()) === null);
  check(
    "and it doesn't say Done",
    (await page.getByText("Done.").count()) === 0,
  );
  await page.locator("#env-first:focus").waitFor();
  check(
    "the choice stays, and the box has the focus",
    (await choose.inputValue()) === "patterns",
  );
  await four("unnamed", "#env-first");

  await name.fill("main");
  await save.click();
  await page.getByText("Only main can deploy to production.").waitFor();
  await four("done", '[role="status"], .flash');
  check("no first name is asked for again", (await name.count()) === 0);
  await page.locator("#env-pattern").fill("v*");
  await page.locator('[name="type"]').last().selectOption("tag");
  await page.locator('button[value="add-ref"]').click();
  await page.getByText("v* can deploy to production.").waitFor();
  await four("two", "#env-pattern");

  // A link from the agent brings the secret's name, never a value.
  await page.goto(`${base}${here}/secrets/new?name=CLOUDFLARE_API_TOKEN`);
  check(
    "a link names the secret",
    (await page.locator("#secret-name").inputValue()) ===
      "CLOUDFLARE_API_TOKEN",
  );
  await four("secret", "#secret-name");

  // The other choice that can leave nothing able to deploy says so.
  await page.goto(base + here);
  await choose.selectOption("protected");
  await save.click();
  await page.getByText("None is protected yet").waitFor();
  await shot("protected");

  // The same fault on an organization's page: who may use codespaces, with nobody on the list.
  const codespaces = `${base}/orgs/harbor/settings/codespaces`;
  await page.goto(codespaces);
  const first = page.locator("#oc-first");
  check("nobody is asked for at first", !(await first.isVisible()));
  await page.locator('input[value="selected_members"]').check();
  check("the choice asks who's first", await first.isVisible());
  await page.locator('button[value="who"]').click();
  await page.getByText("Nothing is saved yet").waitFor();
  await four("nobody", "#oc-first");
  await page.goto(codespaces);
  check(
    "with nobody named, nothing is saved",
    !(await page.locator('input[value="selected_members"]').isChecked()),
  );
  await page.locator('input[value="selected_members"]').check();
  await first.fill("mara");
  await page.locator('button[value="who"]').click();
  await page.getByText("mara is on the list, and only people on it").waitFor();
  await four("somebody", "#chosen-h");

  // Three messages that say what's left. A host that can't be reached: nothing leaves this computer.
  const said = page.locator("main").first();
  const says = async (): Promise<string> =>
    (await said.innerText()).replace(/\s+/g, " ");
  await page.goto(`${base}/${REPO}/settings/mirror`);
  await page.fill("#mi-remote", "git.example.com/bake/sale");
  await page.fill("#mi-paste", "made-up-for-a-walk");
  await page.getByRole("button", { name: "Mirror it" }).click();
  await page
    .getByText(/^(Set up|Mirrored)/)
    .first()
    .waitFor();
  console.log("mirror, at first:", (await says()).slice(0, 500));
  await four("mirror-first", "main h1");
  await page.getByText("the first push failed").waitFor({ timeout: 120_000 });
  await four("mirror-failed", "main h1");

  await page.goto(`${base}/${REPO}/settings/actions`);
  await page
    .getByRole("button", { name: "Allow it if this is made public" })
    .click();
  await page.getByText("Nothing changes until").waitFor();
  await four("target", "main h1");

  await page.goto(`${base}/settings/codespaces/secrets/new?repo=${REPO}`);
  await page.fill("#secret-name", "BAKE_SALE_KEY");
  await page.fill("#secret-value", "made-up-for-a-walk");
  await page.getByRole("button", { name: /^Add secret/ }).click();
  await page.getByText("No agent is chosen").waitFor();
  await four("secret-no-agent", "main h1");
}
