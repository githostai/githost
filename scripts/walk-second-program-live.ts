// A second program in the same words as the first, on githost.ai, by somebody who already has an agent named `lead`
// (githost/githost#1093): neither the repository's name nor the lead's stops them, the page after Start names both, and the
// new lead is there on Home and in Agents. Then an agent that has never started and holds a saved key, where a message
// would start it on the person's own computer: what stands beside Send (githost/githost#1081). The computer is made up, so no
// machine is started and nobody pays.
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-second-program-live.ts
//
// What it makes is gone at the end.
import type { LiveWalk } from "./live.ts";
import { sessionToken, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 20;

const WORDS =
  "Neighbors reserve seats for the Harbor Choir's concert on January 16. There are 120 seats, and nobody may take more than 4.";
const STAMP = Date.now().toString(36);
const KEEPER = `walk-69-tides-${STAMP}`;
const KEY = "WALK_TIDE_KEY";
const field = (v: unknown, k: string): unknown => Reflect.get(Object(v), k);

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  page.setDefaultTimeout(60_000);
  const text = async (at = "main"): Promise<string> =>
    (await page.locator(at).first().innerText()).replaceAll(/\s+/g, " ");
  const four = async (name: string, at?: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
        await page.emulateMedia({ colorScheme });
        if (at !== undefined)
          await page
            .locator(at)
            .first()
            .evaluate("el => el.scrollIntoView({ block: 'center' })");
        await shot(`${name}-${String(width)}-${colorScheme}`, at === undefined);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const list = async (path: string, name: string): Promise<string[]> => {
    const { body } = await api("GET", path);
    return (Array.isArray(body) ? (body as unknown[]) : []).map((x) =>
      String(field(x, name)),
    );
  };
  const REPOS = "/user/repos?affiliation=owner&per_page=100";
  const AGENTS = "/user/agents?per_page=100";
  const me = String(field((await api("GET", "/user")).body, "login"));
  const before = new Set([
    ...(await list(REPOS, "full_name")),
    ...(await list(AGENTS, "login")),
  ]);
  console.log("there before:", [...before].join(", "));
  let key: string | undefined;

  step("adds a made-up computer");
  const computer = await playComputer(w, me, "jo-desk", 6);
  try {
    const start = async (n: string): Promise<void> => {
      step(`fills in the ${n} program's form`);
      await page.goto(`${base}/new/program`);
      check(
        `${n}: the form opens empty`,
        (await page.inputValue("#sp-words")) === "",
      );
      await page.locator("#sp-words").pressSequentially(WORDS, { delay: 5 });
      await page.waitForTimeout(3_000);
      const lead = await page.inputValue("#sp-lead");
      check(`${n}: the boxes`, true, [await page.inputValue("#sp-name"), lead]);
      await four(`${n}-form`, "#sp-lead");
      step(`presses Start for the ${n}`);
      await page.locator("[data-sp-go]").click();
      await page.waitForURL((u) => u.pathname !== "/new/program");
      await page
        .getByText(/Your lead:/)
        .first()
        .waitFor();
      check(
        `${n}: it went on without stopping`,
        (await page.getByRole("alert").count()) === 0,
      );
      check(
        `${n}: the next page`,
        (await text()).includes(lead),
        (await text()).slice(0, 400),
      );
      await four(`${n}-next`);
    };
    for (const n of ["first", "second"]) {
      const known = new Set(Object.keys(computer.team.sessions));
      await start(n);
      step(`the ${n} lead starts`);
      const lead = await computer.next(known);
      await turn(
        computer.team,
        await sessionToken(computer.team, lead),
        lead,
        "working",
      );
      // The page finds out by itself: a reload of ours could meet its own.
      await page.getByText(lead).first().waitFor();
      check(`${n}: the page once it runs`, true, (await text()).slice(0, 700));
      await four(`${n}-running`);
    }
    const made = (await list(AGENTS, "login")).filter((a) => !before.has(a));
    for (const [name, path] of [
      ["home", "/"],
      ["agents", "/agents"],
    ] as const) {
      step(`looks for the leads on ${name}`);
      await page.goto(base + path);
      const said = await text();
      for (const a of made)
        check(`${name} names ${a}`, said.includes(a.replace(/^.*\//, "")));
      console.log(said.slice(0, 1_200));
      await four(name);
    }

    step("an agent with a saved key, never started");
    const repo =
      (await list(REPOS, "full_name")).find((r) => !before.has(r)) ?? "";
    const a = await api("POST", "/user/agents", {
      name: KEEPER,
      repositories: [repo],
      role: "write",
      token: false,
    });
    check("the agent is made", a.status === 201, a.status);
    const agent = `${me}/${KEEPER}`;
    await page.goto(
      `${base}/settings/keys/new?${new URLSearchParams({ name: KEY, agent }).toString()}`,
    );
    await page.fill("#key-hosts", "api.example.com");
    await page.locator("[name=requests]").fill("GET /v1/tides/**");
    await page.fill("#key-key", "not-a-real-key-1");
    await page
      .locator("main")
      .getByRole("button", { name: /^Save$/ })
      .click();
    await page.waitForURL(/\/settings\/keys\/\d+/);
    key = new URL(page.url()).pathname;
    for (const [name, path] of [
      ["key-agent", `/agents/${agent}`],
      ["key-messages", `/agents/${agent}/messages`],
    ] as const) {
      await page.goto(base + path);
      const said = await text(".write-when");
      check(
        `${name}: beside Send`,
        /can't use its key WALK_TIDE_KEY/.test(said),
        said,
      );
      await four(name, "#write");
      await four(`${name}-whole`);
    }
    step("types to it, and then follows the line's link");
    const ask = "Fetch this week's tides and put them on the club's page.";
    await page.locator("#write-text").pressSequentially(ask);
    await page.locator(".write-when a").first().click();
    await page.locator("#start-message").waitFor();
    // The page's own script puts it there, a moment after the box.
    for (
      let i = 0;
      i < 20 && (await page.inputValue("#start-message")) === "";
      i++
    )
      await page.waitForTimeout(250);
    check(
      "what was typed came along",
      (await page.inputValue("#start-message")) === ask,
    );
    const picked = page.locator("input[name=where]:checked");
    const value = (await picked.count()) === 0 ? "" : await picked.inputValue();
    check("no computer is picked", ["", "githost"].includes(value), value);
    check("the start form", true, (await text()).slice(0, 1_500));
    await four("key-start");
  } finally {
    step("takes it all away");
    if (key !== undefined) {
      await page.goto(`${base}${key}?confirm=remove`);
      await page
        .locator("main")
        .getByRole("button", { name: new RegExp(`^Remove ${KEY}`) })
        .click();
      await page.waitForLoadState("load");
    }
    for (const a of await list(AGENTS, "login"))
      if (!before.has(a))
        check(
          `${a} is retired`,
          (await api("POST", `/users/${a}/retire`)).status < 300,
        );
    for (const r of await list(REPOS, "full_name"))
      if (!before.has(r) && r.startsWith(`${me}/`))
        check(
          `${r} is deleted`,
          (await api("DELETE", `/repos/${r}`)).status < 300,
        );
    await computer.remove();
  }
}
