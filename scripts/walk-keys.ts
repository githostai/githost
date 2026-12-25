// A person keeps a key for an agent of theirs, and an organization for an agent and a repository (Settings › Keys,
// githost/githost#757), as mara on the seeded team: from a link that names it and the agent, through who has it, taking it
// away, changing it, a nearer key of the same name, and removing it. Every key is made up, and nothing is sent.
//
//   node scripts/look.ts --walk scripts/walk-keys.ts

import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  /** Until the box holds `value`; a page's own policy refuses a script given as words, so it's asked again. */
  const holds = async (box: string, value: string): Promise<void> => {
    for (let i = 0; i < 100 && (await page.inputValue(box)) !== value; i++)
      await page.waitForTimeout(100);
    check(`${box} holds ${value}`, (await page.inputValue(box)) === value);
  };
  const main = async () =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (name: string) => {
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
  const open = async (path: string) => {
    const r = await page.goto(base + path);
    check(`${path} opens`, r?.status() === 200, r?.status());
  };
  const says = async (what: string, re: RegExp) => {
    const t = await main();
    check(what, re.test(t), t.slice(0, 1200));
  };
  const press = async (name: RegExp) => {
    const t = page
      .locator("main")
      .getByRole("button", { name })
      .or(page.locator("main").getByRole("link", { name }))
      .first();
    await t.click();
    await page.waitForLoadState("load");
    await page.waitForTimeout(400);
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, text: await r.text() };
  };
  const made = await api("POST", "/api/v3/user/agents", { name: "scout" });
  check("mara makes scout", made.status === 201, made.text.slice(0, 300));

  await open("/settings/keys");
  await says("nothing saved", /No keys yet/);
  check(
    "harbor's keys are a press away",
    (await page
      .locator('main a[href="/orgs/harbor/settings/keys"]')
      .innerText()) === "harbor's keys",
  );
  await four("me-empty");
  await open(
    "/settings/keys/new?" +
      new URLSearchParams([
        ["name", "TIDE_KEY"],
        ["host", "api.example.com"],
        ["request", "GET /v1/tides/**"],
        ["agent", "mara/scout"],
        ["about", "Reads the tide tables."],
      ]).toString(),
  );
  check(
    "a link never fills in where the key goes",
    (await page.inputValue("#key-hosts")) === "" &&
      (await page.locator("[name=requests]").inputValue()) === "" &&
      (await page.inputValue("#key-about")) === "",
  );
  await page.fill("#key-hosts", "api.example.com");
  await page.locator("[name=requests]").fill("GET /v1/tides/**");
  await page.fill("#key-about", "Reads the tide tables.");
  check(
    "the link chose scout",
    await page.getByRole("checkbox", { name: /mara\/scout/ }).isChecked(),
  );
  const passOn = page.getByRole("checkbox", { name: /use the key too$/ });
  check("scout may pass it on, unless mara says no", await passOn.isChecked());
  await page.fill("#key-key", "not-a-real-key-1");
  await four("me-new");
  await page.fill("#key-key", "not-a-real-key-1");
  await press(/^Save$/);
  await says(
    "saved, and scout has it",
    /Saved\. If mara\/scout is at work, it has the key within seconds and is told.*Message it/,
  );
  await four("me-key-saved");
  await press(/^Message mara\/scout$/);
  check(
    "the button opens the messages with scout",
    page.url().includes("/agents/mara/scout/messages"),
    page.url(),
  );
  check("with the box to write in", await page.locator("#write").isVisible());
  await open("/settings/keys");
  await says("the list names scout", /TIDE_KEY.*mara\/scout|TIDE_KEY.*scout/);
  await four("me-list");
  const key = "/settings/keys/1";
  await open(key);
  await press(/^Take away from mara\/scout/);
  await says("asks first", /Take TIDE_KEY from mara\/scout\?/);
  await four("me-take");
  await press(/^Take TIDE_KEY away$/);
  await says(
    "nobody has it now",
    /Nobody has it\. You took it from mara\/scout/,
  );
  await four("me-nobody");
  await press(/^Give it to an agent$/);
  await passOn.uncheck();
  await page.fill("#key-agent", "scout");
  await page.press("#key-agent", "Tab");
  await holds("#key-agent", "mara/scout");
  await press(/^See who could use/);
  await says("who can have it use the key", /mara/);
  check("what was unticked stays so", !(await passOn.isChecked()));
  await four("me-give");
  await press(/^Give the key$/);
  await says("given again", /Done\. If mara\/scout is at work, it has the key/);
  check(
    "scout may not pass it on now",
    !/May pass it on/.test(await main()),
    (await main()).slice(0, 1200),
  );
  await says("and it's said", /It may not let agents below it use the key\./);
  await open(`${key}?give=1&to=mara/scout`);
  check("given again, a no is still a no", !(await passOn.isChecked()));
  await open(key);
  await press(/^See who could use the key through mara\/scout$/);
  await says(
    "who can have it used is beside the one that has it",
    /Who can have mara\/scout use this key Whoever tells it what to do/,
  );
  await four("me-steers");
  await open(`${key}?edit=about`);
  await page.fill("#key-about", "Reads the tide tables for the harbor page.");
  await press(/^Save$/);
  await says("what it's for is changed", /for the harbor page/);
  await open(`${key}?edit=where`);
  await page.locator("[name=requests]").fill("GET /v1/tides/**\nGET /v1/moon");
  await page.fill("#key-key", "not-a-real-key-1");
  await press(/^Save$/);
  await says("where it may go is changed", /This is where it may go now/);
  await open(`${key}?edit=key`);
  await page.fill("#key-key", "not-a-real-key-2");
  await press(/^Replace it$/);
  await says("replaced", /Replaced\./);
  await press(/^See this key's history$/);
  await says(
    "its history is this key's alone, with what was changed",
    /TIDE_KEY/,
  );
  check(
    "and it's the log, for this key",
    /\/settings\/security-log\?key=a\d+\.1$/.test(page.url()),
    page.url(),
  );
  await four("me-key-history");
  await open("/settings/keys/new?name=TIDE_KEY");
  await page.fill("#key-hosts", "api.example.com");
  await page.locator("[name=requests]").fill("GET /v1/a");
  await page.fill("#key-key", "not-a-real-key-1");
  await press(/^Save$/);
  await says(
    "a name that's taken links to the key",
    /already a key called TIDE_KEY\. Open it/,
  );
  await shot("me-taken", true);

  const org = "/orgs/harbor/settings/keys";
  await open(org);
  await four("org-empty");
  await open(`${org}/new`);
  await page.fill("#key-name", "DEPLOY_TOKEN");
  await page.fill("#key-key", "not-a-real-key-3");
  await page.fill("#key-hosts", "deploy.example.com");
  // harbor has more agents than are listed, so a field finds any of them.
  await page.fill("#key-to", "lead");
  await page.press("#key-to", "Tab");
  await holds("#key-to", "harbor/lead");
  await page.getByText("Or any agent working in a repository").click();
  await page
    .getByRole("checkbox", { name: "harbor/host", exact: true })
    .check();
  await page.locator("[name=requests]").fill("POST /v1/deploys");
  await page.fill("#key-until", "2031-01-02");
  await four("org-new");
  await page.fill("#key-key", "not-a-real-key-3");
  await press(/^Save$/);
  await says(
    "saved for both",
    /harbor\/lead and agents working in harbor\/host can use it\. An agent named here/,
  );
  const ends = (await main()).match(/Until (Jan|January) 2, 2031/g) ?? [];
  check(
    "the agent's use and the repository's both end",
    ends.length === 2,
    ends.length,
  );
  await four("org-key-saved");
  // An agent's page names a key it has through a repository, and says it once where the agent was given it too.
  await open("/agents/harbor/box-trial-9");
  await says(
    "its page names the key it has while it works there",
    /DEPLOY_TOKEN harbor's, only while it works in harbor\/host/,
  );
  await four("agent-through");
  await open("/agents/harbor/lead");
  await says(
    "lead has it everywhere, said once",
    /DEPLOY_TOKEN harbor's, wherever it works(?!.*DEPLOY_TOKEN harbor's, only)/,
  );
  // A nearer key of the same name, for the same agent.
  await open("/harbor/host/settings/keys/new?agent=harbor/lead");
  await page.fill("#key-name", "DEPLOY_TOKEN");
  await page.fill("#key-key", "not-a-real-key-4");
  await page.fill("#key-hosts", "deploy.example.com");
  await page.locator("[name=requests]").fill("POST /v1/deploys");
  await press(/^Save$/);
  await press(/^Give the key$/);
  await page.waitForTimeout(1500);
  await open(`${org}/1`);
  await says(
    "says the nearer key is used",
    /In harbor\/host it uses that repository's DEPLOY_TOKEN, not this one/,
  );
  await four("org-key-instead");
  await press(/^Take away from agents in harbor\/host/);
  await four("org-take-repo");
  await press(/^Take DEPLOY_TOKEN away$/);
  await says("taken from the repository", /Taken away/);
  await press(/^Give it to another$/);
  await page.fill("#key-agent", "Any agent working in harbor/host");
  await press(/^See who could use the key$/);
  await says(
    "who can have it used in a repository",
    /Any agent that can write in harbor\/host can use the key while it works there/,
  );
  await four("org-give-repo");
  await press(/^Cancel$/);
  await open(`${org}/1?confirm=remove#danger`);
  await four("org-remove");
  await open(org);
  await four("org-list");
  await open(`${org}/1?confirm=remove`);
  await page.locator("main form button[value=remove]").first().click();
  await page.waitForLoadState("load");
  await says(
    "removed",
    /Removed\. githost has forgotten the DEPLOY_TOKEN saved here[,.] .* still works at .* until you end it there/,
  );
  await open("/settings/keys/77").catch(() => undefined);
  await says("a key that isn't there", /isn't here anymore/);

  // An agent asks for keys in its repository: one githost doesn't know, one whose address isn't the service's, and one
  // that names no requests.
  const asks = async (body: unknown, own = false) => {
    const at = own ? "/api/keys/asks" : "/api/repos/harbor/host/keys/asks";
    const r = await fetch(base + at, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.agents["harbor/lead"] ?? ""}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const t = await r.text();
    check("lead asks for a key", r.ok, t.slice(0, 300));
    const list = own ? org : "/harbor/host/settings/keys";
    return `${list}/asks/${/"id":(\d+)/.exec(t)?.[1] ?? "0"}`;
  };
  const bearer = [{ header: "authorization", how: "bearer" }];
  const unknown = await asks({
    name: "TIDE_TABLES_KEY",
    why: "To put today's tides on the harbor page.",
    where: {
      hosts: ["api.tides.example"],
      headers: [{ header: "x-api-key", how: "bare" }],
      calls: [{ name: "read the tides", method: "GET", path: "/v1/tides/**" }],
    },
  });
  await open(unknown);
  await says(
    "asks for the address",
    /asked for api\.tides\.example ?, and githost doesn't know that service/,
  );
  check(
    "the address is its person's to type",
    (await page.inputValue("#key-hosts")) === "",
  );
  await says(
    "what githost holds it to",
    /harbor\/lead asked to make only this request to the service, and githost refuses any other: GET \/v1\/tides\/\*\* ?\./,
  );
  await says(
    "who else it gives the use to",
    /harbor\/lead can use the key until you take it away, under Keys/,
  );
  await four("ask-unknown");
  await page.getByText("Change…", { exact: true }).click();
  await four("ask-unknown-open");
  const elsewhere = await asks({
    name: "CLOUDFLARE_API_TOKEN",
    why: "To clear the cache after a deploy.",
    where: {
      hosts: ["api.cloudflare.com.example.net"],
      headers: bearer,
      calls: null,
    },
  });
  await open(elsewhere);
  await says(
    "says it asked for any request",
    /asked to make any request to the service/,
  );
  check(
    "the service's own address is filled in",
    (await page.inputValue("#key-hosts")) === "api.cloudflare.com",
  );
  await four("ask-elsewhere");
  const changing = await asks({
    name: "NOTICE_BOARD_KEY",
    why: "To post the storm warning on the notice board.",
    where: {
      hosts: ["board.example.com"],
      headers: bearer,
      calls: [
        { name: "read the notices", method: "GET", path: "/v1/notices/**" },
        { name: "look at the notices", method: "POST", path: "/v1/notices" },
      ],
    },
  });
  await open(changing);
  await says(
    "githost says one can change things, whatever the agent calls it",
    /POST \/v1\/notices ?can change things there/,
  );
  await four("ask-changes");
  await open(unknown);
  await page.fill("#key-key", "not-a-real-key-5");
  await page.fill("#key-hosts", "api.tides.example");
  await press(/^Save the key and let/);
  await says("answered", /You let harbor\/lead use the key\./);
  await four("ask-given");
  await open(changing);
  // An agent's name can be 39 characters, and its owner's as long: the button has to hold both.
  await page.evaluate(
    `document.querySelector("button[value=answer]").textContent = "Save the key and let the-harbor-tide-tables/reads-the-tides-for-the-harbor-page use it"`,
  );
  await four("ask-long-name");
  await press(/^Don't give it…$/);
  await page.fill("#ask-because", "The notice board is posted by hand.");
  await four("ask-no");
  await press(/^Don't give it$/);
  await says(
    "a no, with why",
    /You said no\..*The notice board is posted by hand/,
  );
  await four("ask-declined");
  await page.getByRole("link", { name: "Save a key after all" }).click();
  await page.waitForLoadState("load");
  check(
    "a no can be taken back: a new key with its name and the agent filled in",
    (await page.locator("#key-name").inputValue()) === "NOTICE_BOARD_KEY" &&
      /its page asks whether harbor\/lead may use it/.test(
        await page.locator("main").innerText(),
      ),
    page.url(),
  );
  await open("/harbor/host/settings/keys");
  await four("repo-list-asks");
  // The same agent asks its organization, for a key to have wherever it works.
  const wide = await asks(
    {
      name: "MOON_KEY",
      why: "To put the moon on every harbor page.",
      where: {
        hosts: ["api.moon.example"],
        headers: bearer,
        calls: [{ name: "read the moon", method: "GET", path: "/v1/moon" }],
      },
      repository: "harbor/host",
    },
    true,
  );
  await open(org);
  await says("the organization's list has it", /asks for MOON_KEY/);
  await four("org-list-asks");
  await open(wide);
  await four("org-ask");
  await page.fill("#key-key", "not-a-real-key-6");
  await page.fill("#key-hosts", "api.moon.example");
  await press(/^Save the key and let/);
  await says(
    "answered for the organization",
    /You let harbor\/lead use the key\./,
  );
  // Lead passes it on to an agent below it, and it's taken from that one alone.
  const passed = await fetch(
    `${base}/api/keys/MOON_KEY/agents/${encodeURIComponent("harbor/team-pages")}`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.agents["harbor/lead"] ?? ""}`,
        "content-type": "application/json",
      },
      body: "{}",
    },
  );
  check("lead passes it on", passed.ok, (await passed.text()).slice(0, 300));
  await press(/^Open the key$/);
  await says(
    "the key names who it was passed on to",
    /harbor\/team-pages.*Passed on by harbor\/lead/,
  );
  await four("org-passed");
  await press(/^Take away from harbor\/team-pages/);
  await says(
    "says who keeps it",
    /Take MOON_KEY from harbor\/team-pages\?.*harbor\/lead keeps the key and can pass it to harbor\/team-pages again/,
  );
  await four("org-passed-take");
  await press(/^Take MOON_KEY away$/);
  const after = await main();
  check(
    "lead has it, and the other doesn't",
    /harbor\/lead/.test(after) && !/Passed on by/.test(after),
    after.slice(0, 1200),
  );
}
