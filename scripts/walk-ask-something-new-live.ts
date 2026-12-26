// Asking for something new from Home, by somebody who has two programs already (githost/githost#1107): the button after
// their agents, the same words in the + menu, and the page they lead to, which names the agents they have for whoever
// wants a change instead. The computer is made up, so no machine is started and nobody pays.
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-ask-something-new-live.ts
//
// What it makes is gone at the end.
import type { LiveWalk } from "./live.ts";
import { sessionToken, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 12;

const PROGRAMS = [
  "A web page where neighbors can reserve seats for the Harbor Choir's concert on January 16.",
  "A list of the choir's sheet music, so anybody can see what we own and who has borrowed it.",
];
const ASK = "Ask for something new";
const field = (v: unknown, k: string): unknown => Reflect.get(Object(v), k);

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  page.setDefaultTimeout(60_000);
  const text = async (at = "main"): Promise<string> =>
    (await page.locator(at).first().innerText()).replaceAll(/\s+/g, " ");
  const four = async (name: string, whole = true): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, whole);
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

  step("adds a made-up computer");
  const computer = await playComputer(w, me, "jo-desk", 6);
  try {
    for (const words of PROGRAMS) {
      step(`starts: ${words}`);
      await page.goto(`${base}/new/program`);
      await page.locator("#sp-words").pressSequentially(words, { delay: 5 });
      const lead = await page.inputValue("#sp-lead");
      await page.locator("[data-sp-go]").click();
      await page.waitForURL((u) => u.pathname !== "/new/program");
      for (let i = 0; i < 90 && !(lead in computer.team.sessions); i++)
        await page.waitForTimeout(1_000);
      check(`${lead} has started`, lead in computer.team.sessions);
      await turn(
        computer.team,
        await sessionToken(computer.team, lead),
        lead,
        "working",
      );
    }
    const made = (await list(AGENTS, "login")).filter((a) => !before.has(a));

    step("Home, and the + menu");
    await page.goto(base);
    const button = page.locator("main").getByRole("link", { name: ASK });
    check("Home has the button once", (await button.count()) === 1);
    await four("home");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page
        .locator("header")
        .getByRole("button", { name: /create|new/i })
        .first()
        .click();
      await shot(`menu-${String(width)}`, false);
      await page.keyboard.press("Escape");
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    step("presses it");
    await button.click();
    await page.waitForURL((u) => u.pathname === "/new/program");
    check("the page has its words", (await text("h1")) === ASK);
    const already = await text(".sp-already");
    for (const a of made)
      check(`it names ${a}`, already.includes(a.replace(/^.*\//, "")), already);
    check(
      "and what each was asked for",
      PROGRAMS.every((p) => already.includes(p.slice(0, 30))),
      already,
    );
    await four("form");
    await page.locator(".sp-already li a").first().click();
    await page.locator("#write-text").waitFor();
    check("its link leads to where to write", true, page.url());
  } finally {
    step("takes it all away");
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
