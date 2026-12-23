// The secrets a person gives an agent as they make it, for `node scripts/look.ts --walk scripts/walk-agent-secrets.ts`:
// two secrets added in the browser, which seals them, one of them for every agent; New agent with the other
// ticked; a refused form that keeps what was typed; and the secret's own page naming the new agent. Then who gets a
// secret, as each level's list and form say it: agents, and people in their own codespaces.
import type { Walk } from "./look.ts";

export default async function walk({
  page,
  base,
  shot,
  check,
}: Walk): Promise<void> {
  page.setDefaultTimeout(20_000);
  const form = page.locator("#new");
  const open = async (): Promise<void> => {
    await page.goto(`${base}/settings/agents?new=1`);
  };
  await open();
  await shot("new-agent-before");

  const add = async (name: string, agents: "all" | "selected") => {
    await page.goto(`${base}/settings/codespaces/secrets/new`);
    await page.locator("#secret-name").fill(name);
    await page.locator("#secret-value").fill("made-up-" + "v".repeat(24));
    await page.locator(`input[name="agents"][value="${agents}"]`).check();
    await page.locator('button[name="action"][value="save"]').click();
    await page.waitForURL((url) => url.pathname === "/settings/codespaces");
  };
  // Beside each choice, when those agents get a secret kept for some repositories (githost/githost#755).
  for (const [width, colorScheme] of [
    [1440, "light"],
    [390, "dark"],
  ] as const) {
    await page.setViewportSize({ width, height: 1300 });
    await page.emulateMedia({ colorScheme });
    await page.goto(`${base}/settings/codespaces/secrets/new`);
    await page.locator("#secret-name").fill("DEPLOY_TOKEN");
    const box = page.locator(".secret-agents");
    await box.locator('input[name="agents"][value="selected"]').check();
    await box.scrollIntoViewIfNeeded();
    const words = await box.innerText();
    check(
      `each choice says when they get it, at ${String(width)}`,
      words.includes("when it works in a repository you chose") &&
        words.includes("if they can write in a repository you chose"),
      words,
    );
    await shot(`which-agents-${String(width)}-${colorScheme}`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(
    `${base}/settings/codespaces/secrets/new?name=ANTHROPIC_API_KEY`,
  );
  await page.getByText("Change who can use it").click();
  check(
    "a model login, which goes by its own rule, doesn't",
    !(await page.locator(".secret-agents").innerText()).includes(
      "a repository you chose",
    ),
  );
  await add("DEPLOY_TOKEN", "selected");
  await add("DATABASE_PASSWORD", "selected");
  await add("NPM_TOKEN", "all");

  await open();
  const words = await form.innerText();
  check(
    "offers those for selected agents, and names the one for all",
    (await form.locator('input[name="secret"]').count()) === 2 &&
      words.includes("NPM_TOKEN"),
    words,
  );
  const picked = form.locator('input[name="secret"][value="DEPLOY_TOKEN"]');

  // Refused for its login, a reserved one: what was typed and ticked is still there.
  await page.locator("#agent-login").fill("repos");
  await page.getByText("Give it a display name too").click();
  await page.locator("#agent-name").fill("Ships the site");
  await picked.check();
  await form.locator('button[value="create"]').click();
  await page.locator("#agent-login").fill("shipper");
  check("keeps the tick", await picked.isChecked());
  await shot("new-agent-picked");
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("new-agent-picked-390");
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("new-agent-picked-390-dark");
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1440, height: 900 });

  await form.locator('button[value="create"]').click();
  await page.waitForURL((url) => url.searchParams.get("made") === "1");
  await shot("made");
  for (const [name, has] of [
    ["DEPLOY_TOKEN", true],
    ["DATABASE_PASSWORD", false],
  ] as const) {
    await page.goto(`${base}/settings/codespaces/secrets/${name}/edit`);
    const box = page
      .locator(".secret-picks label", { hasText: "shipper" })
      .locator("input");
    check(
      `${name} is ${has ? "" : "not "}its`,
      (await box.isChecked()) === has,
    );
  }
  await page.goto(`${base}/orgs/harbor/settings/agents?new=1`);
  await shot("new-agent-organization");

  for (const [name, path, says] of [
    [
      "yours",
      "/settings/codespaces",
      /to your own codespaces there, in their terminals/,
    ],
    [
      "yours-new",
      "/settings/codespaces/secrets/new",
      /your own codespaces on those repositories have it/,
    ],
    [
      "yours-login",
      "/settings/codespaces/secrets/new?name=ANTHROPIC_API_KEY",
      /It isn't set in your own codespaces/,
    ],
    [
      "organization",
      "/orgs/harbor/settings/secrets/codespaces",
      /so do people who can, in their own codespaces/,
    ],
    [
      "organization-new",
      "/orgs/harbor/settings/secrets/codespaces/new",
      /everyone else who can write there/,
    ],
    [
      "repository",
      "/harbor/host/settings/secrets/codespaces",
      /so do people who can, in their own codespaces/,
    ],
    [
      "repository-new",
      "/harbor/host/settings/secrets/codespaces/new",
      /everyone else who can write there/,
    ],
  ] as const) {
    await page.goto(`${base}${path}`);
    if (name === "yours-login")
      await page.getByText("Change who can use it").click();
    const text = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    check(`${name} says who gets it`, says.test(text), text.slice(0, 1200));
    for (const [width, colorScheme] of [
      [1440, "light"],
      [390, "dark"],
      [1440, "dark"],
      [390, "light"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await shot(`${name}-${String(width)}-${colorScheme}`);
    }
  }
}
