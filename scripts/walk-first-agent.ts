// A newcomer's first agent, all in the browser (githost#157): ines, with nothing on a running githost, makes a
// repository and an agent from Home, then goes back there before the agent has been started. Only made-up people.
//
//   node scripts/look.ts --walk scripts/walk-first-agent.ts
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check, context } = w;
  const admin = async (
    method: string,
    path: string,
    token: string,
    body: unknown,
  ): Promise<string> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path}: ${String(r.status)}`);
    return text;
  };
  const words = async (): Promise<string> =>
    (await page.locator("main").first().innerText())
      .replace(/\s+/g, " ")
      .replaceAll("’", "'");
  /** Home once it says `want`, 30 seconds at most: what's written reaches the lists a moment later. */
  const homeSays = async (what: string, want: RegExp): Promise<void> => {
    const until = Date.now() + 30_000;
    let saw = "";
    do {
      await page.goto(`${base}/`);
      saw = await words();
      if (want.test(saw)) break;
      await page.waitForTimeout(1_000);
    } while (Date.now() < until);
    check(what, want.test(saw), saw.slice(0, 700));
  };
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

  await admin("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link: unknown = JSON.parse(
    await admin("POST", "/api/admin/signin/links", seed.session, {
      login: "ines",
    }),
  );
  const url =
    typeof link === "object" && link !== null && "url" in link
      ? String(link.url)
      : "";
  const ines = await signInByLink(base, url, "ines", "ines");
  await context.addCookies([
    { name: "githost_session", value: ines.session, url: base },
  ]);

  await homeSays(
    "with nothing at all, the steps to get started",
    /Get started/,
  );
  await page
    .locator("main")
    .getByRole("link", { name: "New repository" })
    .click();
  await page.getByLabel("Repository name").fill("tide-tables");
  await page.getByRole("button", { name: "Create repository" }).click();
  await page.waitForURL(/\/ines\/tide-tables$/);

  await homeSays("then an agent is offered", /tide-tables.*Start an agent/);
  await page.locator("main").getByRole("link", { name: "New agent" }).click();
  await page.waitForURL(/\/settings\/agents/);
  const where = await page.locator('input[name="repo"]').first().inputValue();
  check(
    "New agent has their one repository in the form",
    where === "ines/tide-tables",
    where,
  );
  await page.locator("#agent-login").fill("tide-reader");
  await page.getByRole("button", { name: "Create agent" }).click();
  await page.waitForURL(/\/agents\/ines\/tide-reader/);

  await homeSays(
    "Home says githost hasn't started the agent, and leads to what it should do",
    /^githost hasn't started tide-reader yet\. .*githost hasn't started it yet\. Say what it should do/,
  );
  await shots("first-agent");
  await page
    .getByRole("link", { name: /^Say what it should do\s*: tide-reader/ })
    .click();
  await page.waitForURL(/start=1/);
  check(
    "the press opens the box that asks",
    (await words()).includes("What should it do?"),
  );

  // What it needs, before anything is written or sent (githost#870).
  const form = page.locator("form[data-start-form]");
  const ways = form.locator("[data-sf-ways]");
  const offered = await ways.getByRole("link").allInnerTexts();
  check(
    "it says what the agent needs, and offers their own computer, a codespace and an API key",
    (await ways.innerText()).startsWith(
      "tide-reader needs a way to use Claude before it can start.",
    ) &&
      offered.join() === "Connect a computer,Make a codespace,Add an API key",
    offered,
  );
  const start = form.getByRole("button", { name: /^Start/ });
  check("Start waits until there's a way", await start.isDisabled());
  await shots("ways");

  await page.goto(`${base}/agents/ines/tide-reader`);
  const before = await words();
  check(
    "its page says the same, and its box says what's written is kept",
    /tide-reader needs a way to use Claude before it can start\. Your own computer/.test(
      before,
    ) &&
      before.includes(
        "What you write is kept. Once that's set up, press Start.",
      ),
    before.slice(0, 900),
  );
  await shots("page-no-way");

  await page.goto(`${base}/notifications/new`);
  await page.locator("#note-new-to").fill("tide-reader");
  await page.locator("#note-new-text").fill("Which harbors have tables?");
  await page.locator("main").getByRole("button", { name: "Send" }).click();
  await page.waitForURL(/\/agents\/ines\/tide-reader\?done=/);
  check(
    "a message reaches it by its short name",
    (await words()).includes("Which harbors have tables?"),
  );
  const sent = await words();
  check(
    "and its page says what the message waits for",
    sent.includes(
      "Not read yet. It needs a way to use Claude before it can start.",
    ),
    sent.slice(0, 900),
  );
  await shots("sent-no-way");
  // Why it wasn't started is told a moment later, in Notifications.
  let told = "";
  const until = Date.now() + 30_000;
  do {
    await page.goto(`${base}/notifications`);
    told = await words();
    if (told.includes("needs a way to use Claude")) break;
    await page.waitForTimeout(1_000);
  } while (Date.now() < until);
  check(
    "Notifications says why it hasn't started, with each way to give it that",
    /ines\/tide-reader needs a way to use Claude before it can start\. That can be your own computer/.test(
      told,
    ),
    told.slice(0, 900),
  );
  await shots("told-no-way");

  // The key saved in a page beside this one, which notices and keeps what was typed.
  await page.goto(`${base}/agents/ines/tide-reader?tab=sessions&start=1`);
  await page.locator("#start-message").fill("List the harbors with tables.");
  const [beside] = await Promise.all([
    context.waitForEvent("page"),
    ways.getByRole("link", { name: "Add an API key" }).click(),
  ]);
  await beside.waitForLoadState("load");
  await beside
    .locator("#secret-value")
    .fill("sk-ant-stand-in-" + "w".repeat(40));
  await beside.getByRole("button", { name: "Add secret" }).click();
  await beside.waitForLoadState("load");
  const saved = (await beside.locator("main").first().innerText()).replace(
    /\s+/g,
    " ",
  );
  check(
    "the key is saved",
    /ANTHROPIC_API_KEY/.test(saved),
    saved.slice(0, 500),
  );
  await beside.close();
  // A headless page is never hidden, so it's told that it's looked at again.
  await page.evaluate('document.dispatchEvent(new Event("visibilitychange"))');
  await ways.waitFor({ state: "detached", timeout: 20_000 }).catch(() => null);
  const now = await words();
  check(
    "back here, there's a way: what was typed is still there, and Start can be pressed",
    now.includes(
      "There's a way to run it now. Press Start when you're ready.",
    ) &&
      (await page.locator("#start-message").inputValue()) ===
        "List the harbors with tables." &&
      (await start.isEnabled()),
    now.slice(0, 900),
  );
  await shots("way-found");
}
