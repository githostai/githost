// An agent's budget, said once, for `node scripts/look.ts --walk scripts/walk-budget.ts /settings/agents`, signed
// in as mara on the seeded team: a computer of hers joined, an agent made, its start form with githost chosen
// (who Anthropic bills, and the Claude API key line) and with her computer chosen (only where it stops), the
// start, and the Sessions tab's Budget after it. The computer's side is the HTTP calls githost-runner makes to
// join (docs/api/runners.md). Only made-up people and computers.
import { randomBytes } from "node:crypto";
import type { Walk } from "./look.ts";

type J = Record<string, unknown>;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(45_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const says = async (what: string, re: RegExp): Promise<void> => {
    const text = await main();
    check(what, re.test(text), text.slice(0, 900));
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
  const computer = async (path: string, body: unknown): Promise<J> => {
    const r = await fetch(new URL(path, base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const t = await r.text();
    check(`${path} answers`, r.ok, `${String(r.status)} ${t}`);
    return t === "" ? {} : (JSON.parse(t) as J);
  };

  // 1. A computer of hers, joined as githost-runner joins: the code, its yes there, Add this computer here.
  const NAME = "studio";
  await page.goto(`${base}/settings/runners`);
  await page.getByRole("button", { name: /^Add a computer$/ }).click();
  await page.waitForSelector("#join-command");
  const command = await page.locator("#join-command").innerText();
  const code = /([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})/.exec(command)?.[1];
  const waitAt = await page
    .locator("[data-join-wait]")
    .getAttribute("data-join-wait");
  if (code === undefined || waitAt === null) throw new Error("no code shown");
  const secret = randomBytes(32).toString("hex");
  const offer = await computer("/api/runner/join", {
    code,
    secret,
    name: NAME,
    system: "macOS 26.1 (arm64)",
    capacity: null,
  });
  const join = String(offer["join"]);
  await computer("/api/runner/join/answer", { join, secret, yes: true });
  await page.goto(new URL(waitAt, base).href);
  await page.getByRole("button", { name: /^Add this computer$/ }).click();
  await page.waitForLoadState("load");
  await says("it's added", new RegExp(`${NAME} is added`));
  await computer("/api/runner/join/collect", { join, secret });

  // 2. An agent made: the step after Create, githost chosen.
  await page.goto(`${base}/settings/agents?new=1`);
  await page.locator("#agent-login").fill("tender");
  await page.locator("#agent-repo-1").fill("harbor/host");
  await page.locator('button[value="create"]').click();
  await page.waitForLoadState("load");
  await says("it's made", /tender is made/);
  const githost = page
    .locator('input[type="radio"][name="where"][data-githost]')
    .first();
  if ((await githost.count()) > 0) await githost.check();
  await says("githost says who Anthropic bills", /Anthropic bills/);
  await four("on-githost");

  // 3. Her computer chosen: only where it stops, and no Claude API key line.
  await page
    .locator('input[type="radio"][name="where"]:not([data-githost])')
    .first()
    .check();
  const keyLines = await page.locator("[data-sf-githost]:visible").count();
  check("no Claude API key line on a computer", keyLines === 0, keyLines);
  await says("it says where it stops", /It stops once what it uses comes to/);
  await four("on-computer");

  // 4. Started there, and the Sessions tab's Budget after it.
  await page
    .locator("#start-message")
    .first()
    .fill("Tidy the README's install steps.");
  await page.getByRole("button", { name: /^Start/ }).click();
  await page.waitForLoadState("load");
  await says("it started", /Tidy the README/);
  await says(
    "it says it asked studio, and what it waits for",
    /Asked studio to start it\. Waiting for you to start studio: wake it or turn it on. If it stays offline, open a terminal there and run githost-runner\. The agent starts by itself then, even days from now, and is told when it was asked\./,
  );
  await four("started");
  await page.goto(`${base}/agents/mara/tender?tab=sessions`);
  await says("its budget is named", /Budget/);
  await four("sessions-tab");
}
