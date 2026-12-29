// A newcomer's first agent, all in the browser (githost#157): ines, with nothing on a running githost, makes a
// repository and an agent from Home, then goes back there before the agent has been started. Only made-up people.
//
//   node scripts/look.ts --walk scripts/walk-first-agent.ts
import { randomBytes } from "node:crypto";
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
    "Home says the agent hasn't started, and leads to its page",
    /^tide-reader hasn't started yet\. .*It hasn't started, and may need something from you\. See what it needs/,
  );
  await shots("first-agent");
  await page
    .getByRole("link", { name: /^See what it needs\s*: tide-reader/ })
    .click();
  await page.waitForURL(/\/agents\/ines\/tide-reader/);
  await page.getByRole("link", { name: "Set one up" }).click();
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
    "it says what the agent needs, and offers a codespace, their own computer and an API key",
    (await ways.innerText()).startsWith(
      "tide-reader needs a way to use Claude before it can start.",
    ) &&
      offered.join() === "Make a codespace,Connect a computer,Add an API key",
    offered,
  );
  const start = form.getByRole("button", { name: /^Start/ });
  check("Start can be pressed already", await start.isEnabled());
  const hint = await form.locator("[data-sf-spend]").innerText();
  check(
    "the budget says who bills for each way, and that it's a limit",
    hint.includes("With an API key, Anthropic bills you") &&
      hint.includes("the agent stops after this much work"),
    hint,
  );
  await shots("ways");

  await page.goto(`${base}/agents/ines/tide-reader`);
  const before = await words();
  check(
    "its page says the same, and its box says what's written is kept",
    /tide-reader needs a way to use Claude before it can start\. A codespace/.test(
      before,
    ) &&
      before.includes(
        "Send this, and tide-reader starts by itself once that's set up.",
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
      "Not read yet. It starts by itself, and reads this, once it has a way to use Claude.",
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
    /tide-reader needs a way to use Claude before it can start\. That can be a codespace/.test(
      told,
    ),
    told.slice(0, 900),
  );
  await shots("told-no-way");

  // What it was sent waits, so its start form has nothing more to press.
  await page.goto(`${base}/agents/ines/tide-reader?tab=sessions&start=1`);
  const waiting = await words();
  check(
    "its start form says it starts by itself, with nothing left to press",
    waiting.includes("tide-reader starts as soon as it can use Claude.") &&
      (await start.count()) === 0,
    waiting.slice(0, 900),
  );
  await shots("waits");

  // One waits: each page that sets a way up names it, before the press.
  const names = async (
    what: string,
    path: string,
    want: RegExp,
    name: string,
  ): Promise<void> => {
    const until = Date.now() + 30_000;
    let saw = "";
    do {
      await page.goto(new URL(path, base).href);
      saw = await words();
      if (want.test(saw)) break;
      await page.waitForTimeout(1_000);
    } while (Date.now() < until);
    check(what, want.test(saw), saw.slice(0, 1500));
    await shots(name);
  };
  await names(
    "a new codespace names who starts once its person has signed in to Claude there",
    "/codespaces/new?agents=1",
    /tide-reader starts by itself once you've signed in to Claude there\./,
    "names-codespace",
  );
  await names(
    "a key's button says it starts the one agent that waits",
    "/settings/codespaces/secrets/new?name=ANTHROPIC_API_KEY&held=1&hosts=api.anthropic.com",
    /tide-reader starts by itself once a key for it is saved\..*Save and start tide-reader/,
    "names-key",
  );
  await page.getByText("Change who can use it").click();
  await page.locator('input[name="agents"][value="selected"]').check();
  check(
    "and doesn't while the key is for chosen agents and none is chosen",
    (await page.getByRole("button", { name: "Save key" }).count()) === 1,
  );
  await page
    .getByText("No agent can use this key until you choose one.")
    .waitFor();
  await page.getByRole("checkbox", { name: /tide-reader/ }).check();
  await page.getByText("The agent you chose can use this key.").waitFor();
  check(
    "and does again once that agent is among them",
    (await page
      .getByRole("button", { name: "Save and start tide-reader" })
      .count()) === 1,
  );
  await page.setViewportSize({ width: 390, height: 844 });
  const wide = await page.evaluate<number>(
    "document.documentElement.scrollWidth",
  );
  check("open, the form fits a phone", wide <= 390, wide);
  await shot("names-key-chosen-390", true);
  await page.setViewportSize({ width: 1440, height: 900 });
  // A computer, joined as githost-runner joins one, as far as the yes here; then it's turned away.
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
  const computer = async (path: string, body: unknown): Promise<unknown> => {
    const r = await fetch(new URL(path, base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${path}: ${String(r.status)}`);
    return text === "" ? null : JSON.parse(text);
  };
  const offer = await computer("/api/runner/join", {
    code,
    secret,
    name: "studio",
    system: "macOS 26.1 (arm64)",
    capacity: null,
  });
  const join =
    typeof offer === "object" && offer !== null && "join" in offer
      ? String(offer.join)
      : "";
  await computer("/api/runner/join/answer", { join, secret, yes: true });
  await names(
    "adding a computer names who starts once it's added",
    waitAt,
    /tide-reader starts by itself once this computer is added\./,
    "names-computer",
  );
  await page.getByRole("button", { name: "Not this computer" }).click();
  await page.waitForLoadState("load");

  // The ordinary form for a secret says it too, once the name typed is a Claude key's.
  await page.goto(`${base}/settings/codespaces/secrets/new`);
  const starts = page.getByText("tide-reader starts by itself once a key");
  const quiet = !(await starts.isVisible());
  await page.locator("#secret-name").pressSequentially("NPM_TOKEN");
  const other = !(await starts.isVisible());
  await page.locator("#secret-name").fill("");
  await page.locator("#secret-name").pressSequentially("ANTHROPIC_API_KEY");
  check(
    "a secret named as Claude's key names who starts, and another doesn't",
    quiet && other && (await starts.isVisible()),
    [quiet, other],
  );
  await shot("names-typed-1440", true);

  // A codespace made, and left before signing in to Claude there: the wait goes on, for whichever way comes first.
  await page.goto(`${base}/codespaces/new?agents=1`);
  await page
    .getByRole("button", { name: /create codespace/i })
    .first()
    .click();
  await page.waitForURL(/\/codespaces\/(?!new)/, { timeout: 60_000 });
  await names(
    "its page says where to sign in to Claude, and that another way will do",
    "/agents/ines/tide-reader",
    /tide-reader needs you to sign in to Claude in \S+\. Then it starts by itself, on what it was asked\. Your own computer or an Anthropic API key will do too\./,
    "sign-in",
  );
  await page.goto(`${base}/agents/ines/tide-reader?tab=sessions&start=1`);
  const left = await ways.getByRole("link").allInnerTexts();
  check(
    "and its start form offers that codespace, a computer and a key",
    left.length === 3 &&
      /^Open /.test(left[0] ?? "") &&
      !left.includes("Make a codespace"),
    left,
  );
  await shots("sign-in-ways");

  // A second one, started from the form itself before there's a way.
  await page.goto(`${base}/settings/agents?new=1`);
  await page.locator("#agent-login").fill("tide-keeper");
  await page.getByRole("button", { name: "Create agent" }).click();
  await page.waitForURL(/\/agents\/ines\/tide-keeper/);
  await page.locator("#start-message").fill("List the harbors with tables.");
  // An issue, a role and a model are offered before there's a way too, and go with it.
  await page.getByText("It can also take its work from an issue").click();
  await page.locator("#start-goal").fill("Say which harbors have tide tables.");
  await start.click();
  await page.waitForURL(/waits=1/);
  const pressed = await words();
  check(
    "Start, pressed before there's a way, says it starts as soon as there is one",
    pressed.includes("tide-keeper starts as soon as it can use Claude."),
    pressed.slice(0, 900),
  );
  check(
    "and shows what it was asked",
    pressed.includes(
      "What tide-keeper was asked Say which harbors have tide tables. List the harbors with tables.",
    ),
    pressed.slice(0, 900),
  );
  await shots("asked");

  // Home knows what it waits for, and that it's hers to give (githost#1194).
  const NO_WAY = /It can't start yet: it has no way to use Claude\./;
  const atHome = await context.newPage();
  const homeOf = async (want: (saw: string) => boolean): Promise<string> => {
    let saw = "";
    for (let i = 0; i < 30; i++) {
      await atHome.goto(`${base}/`);
      saw = (await atHome.locator("main").first().innerText())
        .replace(/\s+/g, " ")
        .replaceAll("’", "'");
      if (want(saw)) break;
      await atHome.waitForTimeout(1_000);
    }
    return saw;
  };
  // Its row says so first, and what its person has to do a moment later.
  const waitsAtHome = await homeOf(
    (saw) => NO_WAY.test(saw) && saw.includes("Set up Claude for tide-keeper"),
  );
  check(
    "Home says that it can't start yet, and what would let it",
    waitsAtHome.startsWith(
      "tide-keeper can't start yet: it has no way to use Claude.",
    ) &&
      waitsAtHome.includes("Then tide-keeper starts by itself.") &&
      waitsAtHome.includes("Set up Claude for tide-keeper") &&
      NO_WAY.test(waitsAtHome) &&
      !/can't go on|Start tide-keeper again/.test(waitsAtHome),
    waitsAtHome.slice(0, 1200),
  );
  // Its button opens where a way is given, not a page to look for it on.
  const gives = await atHome
    .getByRole("link", { name: /^Give it one/ })
    .first()
    .getAttribute("href")
    .catch(() => null);
  check(
    "and its button opens the ways to give it one",
    gives?.endsWith("?tab=sessions&start=1") === true,
    String(gives),
  );
  for (const width of [1440, 390]) {
    await atHome.setViewportSize({ width, height: width < 600 ? 844 : 900 });
    await shot(`home-no-way-${String(width)}`, true, atHome);
  }

  // The key saved in a page beside this one, which says who starts. Behind another page, a press never settles.
  await page.bringToFront();
  const [beside] = await Promise.all([
    context.waitForEvent("page"),
    ways.getByRole("link", { name: "Add an API key" }).click(),
  ]);
  await beside.waitForLoadState("load");
  const named = async (): Promise<string> =>
    (await beside.locator("main").first().innerText()).replace(/\s+/g, " ");
  // The start waits at the owner a moment after it was asked for.
  for (let i = 0; i < 20 && !/2 agents start/.test(await named()); i++) {
    await beside.waitForTimeout(1_000);
    await beside.reload();
  }
  const who = await named();
  check(
    "the key's form names who starts once it's saved, on what, and what each may spend",
    /2 agents start by themselves once a key for them is saved/.test(who) &&
      /tide-reader starts on what you asked/.test(who) &&
      /tide-keeper starts on what you asked.*It can spend \$20/.test(who),
    who.slice(0, 1500),
  );
  await shot("who-starts-1440-light", true, beside);
  await beside
    .locator("#secret-value")
    .fill("sk-ant-stand-in-" + "w".repeat(40));
  await beside.getByRole("button", { name: /^(Add secret|Save)/ }).click();
  await beside.waitForLoadState("load");
  const saved = await named();
  check(
    "the key is saved",
    /ANTHROPIC_API_KEY/.test(saved),
    saved.slice(0, 500),
  );
  await beside.close();
  // A headless page is never hidden, so it's told that it's looked at again.
  await page.evaluate('document.dispatchEvent(new Event("visibilitychange"))');
  await page
    .waitForURL((u) => !u.search.includes("start=1"), { timeout: 20_000 })
    .catch(() => null);
  const goesOn = await homeOf((saw) => !NO_WAY.test(saw));
  check(
    "and Home no longer says so once there's a key",
    !NO_WAY.test(goesOn),
    goesOn.slice(0, 1200),
  );
  await atHome.close();
  let begun = "";
  for (let i = 0; i < 30; i++) {
    await page.goto(`${base}/agents/ines/tide-keeper?tab=sessions`);
    begun = await words();
    if (/starting|running|working|started/i.test(begun)) break;
    await page.waitForTimeout(1_000);
  }
  check(
    "it starts by itself once the key is there",
    /starting|running|working|started/i.test(begun),
    begun.slice(0, 900),
  );
  await shots("started-by-itself");
}
