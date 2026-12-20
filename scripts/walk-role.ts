// Starts agents in a role from the browser, signed in as mara on the seeded team (scripts/look.ts --walk):
// the start form offers the roles in the issue's repository, its model line follows the one picked, a role
// that can't be read is refused with what was typed kept, and a repository with no roles folder adds nothing.
// Then the model and effort picked by hand, on New agent, Start and Renew. Only made-up people and work.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const main = (): Promise<string> => page.locator("main").innerText();
  const says = async (what: string, words: string): Promise<void> => {
    const text = await main();
    check(what, text.includes(words), text.slice(0, 2000));
  };
  const open = async (path: string): Promise<void> => {
    const r = await page.goto(base + path);
    check(`${path} opens`, r?.status() === 200, r?.status());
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
  const send = async (
    method: string,
    path: string,
    body: unknown,
  ): Promise<void> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${await r.text()}`,
      );
    await r.body?.cancel();
  };
  const said = (): Promise<string> =>
    page.locator("[data-ro-said]").first().innerText();
  /** What the Role field says is wrong, beside it: not words the model line may repeat. */
  const why = async (what: string): Promise<void> => {
    const now = await page.locator("#start-role-why").innerText();
    check(
      what,
      /roles\/night\.md asks for "very high" effort, which isn't a level\./.test(
        now,
      ),
      now,
    );
  };
  const line = async (what: string, words: string): Promise<void> => {
    const now = await said();
    check(what, now === words, now);
  };

  // Two agents of harbor's, each reaching its host, which has no roles folder yet, and its trials.
  for (const name of ["surveyor", "plotter"])
    await send("POST", "/api/v3/orgs/harbor/agents", {
      name,
      grant: {
        permissions: { contents: "write", issues: "write", agents: "write" },
        repositories: ["harbor/host", "harbor/trials"],
        budget_usd: 20,
      },
    });
  const form = "/agents/harbor/surveyor?tab=sessions&start=1";
  const role = page.getByLabel("Role", { exact: true });

  await open(form);
  check("no roles folder: no Role field", !(await role.isVisible()));
  check("and no word of roles", !/\brole\b/i.test(await main()));
  await four("start-no-roles");

  const files: Record<string, string> = {
    "program-lead":
      "---\nmodel: claude-sonnet-5-5\neffort: high\n---\n# Lead\n\nKeep the order of the work, and hand it down.\n",
    worker: "# Worker\n\nFinish one piece, and write down what you found.\n",
    night: "---\neffort: very high\n---\n# Night watch\n",
  };
  for (const [name, text] of Object.entries(files))
    await send("PUT", `/api/v3/repos/harbor/host/contents/roles/${name}.md`, {
      message: `Add the ${name} role`,
      content: Buffer.from(text).toString("base64"),
    });

  // Nothing is picked until mara picks: the same default as before.
  await open(form);
  check("the Role field shows", await role.isVisible());
  check("no role is picked", (await role.inputValue()) === "");
  const offered = await role.locator("option").allInnerTexts();
  check(
    "it lists the files by name",
    offered.join() === "No role,night,program-lead,worker",
    offered,
  );
  const plain = await said();
  await role.selectOption("program-lead");
  await line(
    "the line follows the role's file",
    "Sonnet 5.5, high effort, from its role",
  );
  await role.selectOption("worker");
  await line("a role that names nothing changes nothing", plain);

  // One that can't be read says so when picked, and the start is refused with everything kept.
  const what = "Chart the mooring lines, oldest first.";
  await page.getByLabel("What should it do?").fill(what);
  await page
    .getByLabel(/^Issue/)
    .fill(`harbor/host#${String(Object.values(seed.issues)[0])}`);
  await role.selectOption("night");
  await why("picked, it says why");
  await page.getByRole("button", { name: /^Start, up to/ }).click();
  await page.waitForLoadState();
  await why("refused, it says why");
  check(
    "and nothing started",
    new URL(page.url()).pathname === "/agents/harbor/surveyor",
    page.url(),
  );
  check(
    "what was typed is kept",
    (await page.getByLabel("What should it do?").inputValue()) === what,
  );
  check("the role is kept", (await role.inputValue()) === "night");
  await four("start-role-refused");

  await role.selectOption("program-lead");
  await line(
    "after a refusal the line still follows",
    "Sonnet 5.5, high effort, from its role",
  );
  await four("start-role");

  // Its roles can come from another repository; one without any says so.
  await page.locator(".rf-from > summary .rf-c").click();
  const program = page.getByLabel("Repository its role is in");
  await program.fill("harbor/trials");
  await program.blur();
  await page.getByText("harbor/trials has no roles folder.").waitFor();
  await four("start-role-elsewhere");
  await program.fill("harbor/host");
  await program.blur();
  await role.locator('option[value="program-lead"]').waitFor({
    state: "attached",
  });
  await role.selectOption("program-lead");

  await page.getByRole("button", { name: /^Start, up to/ }).click();
  await page.waitForLoadState();
  await page.goto(`${base}/agents/harbor/surveyor?tab=sessions`);
  await page.locator('a[href*="/surveyor/sessions/"]').first().click();
  await page.waitForLoadState();
  await page.getByText("Details", { exact: true }).click();
  await says("the session runs on its role's model", "Sonnet 5.5, high effort");
  await says("and says its role", "program-lead");
  await four("session-in-role");
  // Its page says the role beside its goal, linked to the file it was read from.
  await open("/agents/harbor/surveyor");
  const inRole = page.locator(".role-line a");
  check(
    "its page says its role",
    (await inRole.innerText()) === "program-lead",
  );
  await four("agent-in-role");
  await inRole.click();
  await page.waitForLoadState();
  await says("the link opens the role's file", "Keep the order of the work");

  // A goal in a repository with roles brings them in as it's typed. And picks by hand go before the role's.
  await open("/agents/harbor/plotter?tab=sessions&start=1");
  await role.selectOption("program-lead");
  await page.locator("details[data-ro] > summary").click();
  await page.locator("#start-model").selectOption("claude-haiku-5-5");
  await page.locator("#start-effort").selectOption("low");
  await line("the line says the picks", "Haiku 5.5, low effort");
  await role.selectOption("worker");
  await line("and keeps them as the role changes", "Haiku 5.5, low effort");
  await four("start-model-picked");
  await page.getByRole("button", { name: /^Start, up to/ }).click();
  await page.waitForLoadState();
  await page.goto(`${base}/agents/harbor/plotter?tab=sessions`);
  await page.locator('a[href*="/plotter/sessions/"]').first().click();
  await page.waitForLoadState();
  await page.getByText("Details", { exact: true }).click();
  await says("the session runs on the picks", "Haiku 5.5, low effort");

  // Renew, with a model and effort picked by hand; what it gets with nothing picked is said first.
  await open("/agents/harbor/lead?tab=sessions&confirm=renew");
  await line("renew says what it gets", "Opus 5.5, medium effort");
  await page.locator("details[data-ro] > summary").click();
  await page.locator("#renew-model").selectOption("claude-sonnet-5-5");
  await page.locator("#renew-effort").selectOption("high");
  await line("renew's line says the picks", "Sonnet 5.5, high effort");
  await four("renew-model-picked");
  await page.getByRole("button", { name: "Renew", exact: true }).click();
  await page.waitForLoadState();
  await says("it's renewed", "Renewed.");
  await page.goto(`${base}/agents/harbor/lead?tab=sessions`);
  await page.locator('a[href*="/lead/sessions/"]').first().click();
  await page.waitForLoadState();
  await page.getByText("Details", { exact: true }).click();
  await says("on the picks", "Sonnet 5.5, high effort");

  // New agent, kept for its first start.
  await open("/settings/agents?new=1");
  await page.getByLabel("Login").fill("sounder");
  await line("new says what it gets", "Opus 5.5, medium effort");
  await page.locator("details[data-ro] > summary").click();
  const unpicked = page.getByText(
    "This is what your agents get unless you choose.",
  );
  check("it says that's what agents get", await unpicked.isVisible());
  await page.locator("#agent-model").selectOption("claude-haiku-5-5");
  check("and no longer once a model is picked", !(await unpicked.isVisible()));
  await page.locator("#agent-effort").selectOption("high");
  await four("new-agent-model-picked");
  await page.getByRole("button", { name: "Create agent" }).click();
  await page.waitForLoadState();
  await open("/agents/mara/sounder?tab=sessions&start=1");
  // With no computer of mara's own connected there's nowhere to start it, and so no line.
  if ((await page.locator("[data-ro-said]").count()) > 0)
    await line("its start keeps the choice", "Haiku 5.5, high effort");
}
