// An organization's Claude API key and which of its agents can use it: its form says so as the choice changes, an agent
// that works in none of the repositories chosen says what to do, and it starts by itself once the key is for all of
// them. Walked on a served githost with mara, who owns kelp. Only made-up people, organizations and keys.
//
//   node scripts/look.ts --walk scripts/walk-org-key.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  const call = async (
    method: string,
    path: string,
    token: string,
    body: unknown,
  ): Promise<unknown> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? null : (JSON.parse(text) as unknown);
  };
  const words = async (): Promise<string> =>
    (await page.locator("main").first().innerText())
      .replace(/\s+/g, " ")
      .replaceAll("’", "'");
  const shots = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.emulateMedia({ colorScheme });
        await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };

  await call("POST", "/api/v3/admin/organizations", seed.token, {
    login: "kelp",
  });
  for (const name of ["beds", "urchins"])
    await call("POST", "/api/v3/orgs/kelp/repos", seed.token, {
      name,
      private: true,
      auto_init: true,
    });
  await call("POST", "/api/v3/orgs/kelp/agents", seed.token, {
    name: "diver",
    repositories: ["kelp/urchins"],
    role: "write",
  });
  const secrets = `${base}/orgs/kelp/settings/secrets/codespaces`;

  await page.goto(
    `${secrets}/new?name=ANTHROPIC_API_KEY&held=1&hosts=api.anthropic.com`,
  );
  const all = await words();
  check(
    "a new key starts as every agent's",
    all.includes("All of kelp's agents can use this key, wherever they work."),
    all.slice(0, 900),
  );
  await shots("org-key-new");
  await page.getByText("Change who can use it").click();
  await page.locator('input[name="visibility"][value="selected"]').check();
  await page.getByLabel("kelp/beds").check();
  const some = await words();
  check(
    "and says which agents work in the repositories chosen",
    some.includes("kelp's agents that work in a repository you chose can use"),
    some.slice(0, 1500),
  );
  await shots("org-key-chosen");
  await page.locator("#secret-value").fill("sk-ant-stand-in-" + "w".repeat(40));
  await page.getByRole("button", { name: /^(Add secret|Save)/ }).click();
  await page.waitForLoadState("load");

  // The agent works in kelp/urchins, which the key isn't for.
  await page.goto(`${base}/agents/kelp/diver?tab=sessions&start=1`);
  const form = await words();
  check(
    "the start form says the key is for some repositories",
    form.includes("if it works in a repository that's for"),
    form.slice(0, 1200),
  );
  await shots("org-key-start");
  await page
    .getByLabel("What should it do?")
    .fill("Count the urchins, and say where there are most.");
  await page.getByRole("button", { name: /^Start/ }).click();
  await page.waitForLoadState("load");
  const pressed = await words();
  check(
    "a start it can't run on says why",
    pressed.includes("works in none of the repositories"),
    pressed.slice(0, 1500),
  );
  await shots("org-key-pressed");
  await page.goto(`${base}/agents/kelp/diver`);
  const waits = await words();
  check(
    "its page says what to do",
    waits.includes("diver can't use kelp's Claude credential yet.") &&
      waits.includes("Give diver a goal in one of them, or choose more.") &&
      !waits.includes("Sending this starts it."),
    waits.slice(0, 1200),
  );
  await shots("org-key-waits");

  await page.goto(`${secrets}/ANTHROPIC_API_KEY`);
  await page.locator('input[name="visibility"][value="all"]').check();
  await shots("org-key-edit");
  await page.getByRole("button", { name: "Update secret" }).click();
  await page.waitForLoadState("load");
  let begun = "";
  const started = /(is )?(starting|running|working|started)/i;
  for (let i = 0; i < 40; i++) {
    await page.goto(`${base}/agents/kelp/diver?tab=sessions`);
    begun = await words();
    if (started.test(begun)) break;
    await page.waitForTimeout(1_000);
  }
  check(
    "it starts by itself once the key is for all of them",
    started.test(begun),
    begun.slice(0, 1200),
  );
  await shots("org-key-started");
}
