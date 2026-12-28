// On a phone, on a deployed githost: your own agent, working in an organization's repository, says what you asked it for in
// the list after an @ and is found by it (githost#1122). Then two agents wait for a computer that's off, it's removed, and
// their page says which one it was and what to do, down to a codespace that opens at its terminal (githost#1156).
//
//   GITHOST_WALK_TOKEN=… node scripts/live.ts --webkit --stand-in <login> scripts/walk-own-agent-and-gone-computer-live.ts
//
// Everything it makes is named gull-…, and goes at the end. No model runs.
import type { Locator } from "playwright-core";
import type { LiveWalk } from "./live.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 10;
const TAG = "gull";
// A retired agent keeps its name, so each run has names of its own.
const RUN = Date.now().toString(36);
const ORG = `${TAG}-${RUN}`;
const REPO = `${ORG}/tide-tables`;
const JOB = "Give every boat a picture on the boats page";
const PICTURES = `${TAG}-harbor-${RUN}`;
const WAITING: Record<string, string> = {
  [`${TAG}-hours-${RUN}`]: "Say when the ferry goes on Sundays",
  [`${TAG}-prices-${RUN}`]: "Put the new prices on the front page",
};
/** The rest of the team: some with a job, some with none, and names that say little, as a real team's do. */
const TEAM = 40;
const JOBS = [
  "Check the tide tables against last year's, and say on the issue where they differ by more than ten minutes",
  "Answer the harbor's mail",
  "Move the photos to the new gallery",
  undefined,
  "Find out why the picture of the jetty doesn't load on a phone, mend it, and look at the other pages for the same mistake",
];
const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (t: string): string => t.replace(/\s+/g, " ").trim();

/** A tap, as Safari's engine needs; a click where the window has no touch, as in a rehearsal in Chrome. */
const press = async (it: Locator): Promise<void> => {
  await it.tap().catch(async (e: unknown) => {
    if (!String(e).includes("does not support tap")) throw e;
    await it.click();
  });
};

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(45_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300) {
      check(`${method} ${path}`, false, r.status);
      throw new Error(`${method} ${path}: ${String(r.status)}`);
    }
    return r.body;
  };
  const main = async (): Promise<string> =>
    flat(await page.locator("main").innerText());
  const both = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${name} fits, ${colorScheme}`, over <= 0, over);
      await shot(`${name}-${colorScheme}`);
    }
    await page.emulateMedia({ colorScheme: "light" });
  };
  const me = String(field(await must("GET", "/user"), "login"));
  const agents: string[] = [];
  let made = false;
  let computer: PlayedComputer | undefined;
  let codespace: string | undefined;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    // WALK_ONLY=gone walks the removed computer alone.
    if (process.env["WALK_ONLY"] !== "gone") {
      step(
        "makes an organization, its repository, an issue and an agent of hers",
      );
      await page.goto(`${base}/organizations/new`);
      await page.fill("#org-login", ORG);
      await press(page.getByRole("button", { name: "Create organization" }));
      await page.waitForURL((u) => u.pathname !== "/organizations/new");
      made = true;
      await must("POST", `/orgs/${ORG}/repos`, {
        name: "tide-tables",
        private: true,
        auto_init: true,
      });
      const issue = await must("POST", `/repos/${REPO}/issues`, {
        title: "Two boats came in this week",
        body: "Heron and Little Auk are new. They need to go on the boats page.",
      });
      await must("POST", "/user/agents", {
        name: PICTURES,
        repositories: [REPO],
        role: "write",
        token: false,
      });
      agents.push(PICTURES);
      await must("PUT", `/users/${me}/${PICTURES}/goal`, { sentence: JOB });

      step("makes the team around it");
      // An account may make 80 changes a minute, and what takes all this away again needs room among them.
      for (let from = 0; from < TEAM; from += 8) {
        await Promise.all(
          Array.from({ length: 8 }, async (_, k) => {
            const i = from + k;
            const name = `${["tides", "mail", "web", "keeper", "jetty"][i % 5] ?? ""}-${String(i)}`;
            await must("POST", `/orgs/${ORG}/agents`, {
              name,
              repositories: [REPO],
              role: "write",
              token: false,
            });
            const sentence = JOBS[(i * 3) % JOBS.length];
            if (sentence !== undefined)
              await must("PUT", `/users/${ORG}%2F${name}/goal`, { sentence });
          }),
        );
        await page.waitForTimeout(13_000);
      }

      step("types an @ on the issue");
      await page.goto(
        `${base}/${REPO}/issues/${String(field(issue, "number"))}`,
      );
      const text = page.locator("[data-md-people] textarea").last();
      const list = page.locator(".suggest-first:not([hidden])");
      for (const word of ["@", "@picture", "@boat"]) {
        await text.fill("");
        await press(text);
        await page.keyboard.type(word, { delay: 30 });
        await list
          .waitFor({ state: "visible", timeout: 10_000 })
          .catch(() => undefined);
        await page.waitForTimeout(700);
        const said =
          (await list.count()) === 0 ? "" : flat(await list.innerText());
        // After a bare @, whoever's work changed last comes first, so on a team this size hers needn't be among them.
        if (word === "@")
          check(
            "after @, the team says what each was asked for",
            said.includes("You asked: "),
            said,
          );
        else
          check(
            `after ${word}, her own agent is found by what she asked it for`,
            said.includes(PICTURES) && said.includes(JOB),
            said,
          );
        await both(`at-${word.slice(1)}`);
      }
      await text.fill("");
    }

    step("starts two agents on a computer that's off, and removes it");
    computer = await playComputer(w, me, `${TAG}-old-laptop`);
    const id = computer.id;
    computer.drop();
    await page.waitForTimeout(3_000);
    for (const [name, goal] of Object.entries(WAITING)) {
      await must("POST", "/user/agents", { name, budget_usd: 5, token: false });
      agents.push(name);
      await must("POST", `/users/${me}%2F${name}/sessions`, {
        runner: id,
        goal: { text: goal },
      });
    }
    await page.goto(`${base}/settings/runners/${id}?confirm=remove`);
    await press(page.locator('button[value="remove"]').last());
    await page.waitForTimeout(2_500);
    computer = undefined;

    step("reads what became of them");
    // The computer's sessions end one after another once it's removed, so the page is read until it has them both.
    const removed = Date.now();
    let said = "";
    for (let i = 0; i < 30; i++) {
      await page.goto(`${base}/agents/needs?need=stuck&why=computer-removed`);
      await page.waitForTimeout(800);
      said = await main();
      if (Object.values(WAITING).every((goal) => said.includes(goal))) break;
      await page.waitForTimeout(2_000);
    }
    console.log(
      `the page had them after ${String(Math.round((Date.now() - removed) / 1000))} s`,
    );
    console.log(`GONE ${said.slice(0, 700)}`);
    check(
      "the computer is named, with who removed it",
      said.includes(`You removed ${TAG}-old-laptop from githost.`),
    );
    for (const [name, goal] of Object.entries(WAITING))
      check(`${name} says what it was asked for`, said.includes(goal));
    await both("gone-agents");
    await press(page.getByRole("link", { name: "Add a computer" }));
    await page.waitForURL((u) => u.pathname === "/settings/runners");
    const computers = await main();
    check(
      "the button leads to where one is added",
      computers.includes("Add a computer") &&
        computers.includes(`${TAG}-old-laptop`),
      computers.slice(0, 600),
    );
    await both("gone-computers");

    step("makes a codespace for agents");
    await page.goto(`${base}/codespaces/new?agents=1`);
    await page.waitForTimeout(1_500);
    await press(page.locator("form[data-cn] button[type=submit]"));
    await page.waitForURL(/\/codespaces\/(?!new)/);
    const at = new URL(page.url());
    codespace = at.pathname.split("/")[2];
    check(
      "it opens at its terminal",
      at.searchParams.get("view") === "terminal",
      at.search,
    );
    await page.waitForTimeout(30_000);
    await both("codespace");
  } finally {
    step("takes away what was made");
    if (codespace !== undefined) {
      const r = await api("DELETE", `/user/codespaces/${codespace}`);
      check("the codespace is deleted", r.status < 300, r.status);
    }
    for (const name of agents) {
      const r = await api("POST", `/users/${me}/${name}/retire`);
      check(`${name} is retired`, r.status < 300, r.status);
    }
    await computer?.remove();
    if (made) {
      await page.goto(`${base}/orgs/${ORG}/settings`);
      await press(page.getByRole("link", { name: `Delete ${ORG}…` }));
      const sure = page.getByRole("button", { name: `Delete ${ORG}` });
      await sure.waitFor();
      if ((await page.locator("#verify").count()) > 0)
        await page.fill("#verify", ORG);
      await press(sure);
      await page.waitForURL((u) => !u.pathname.startsWith(`/orgs/${ORG}/`));
      const gone = await api("GET", `/orgs/${ORG}`);
      check("the organization is deleted", gone.status === 404, gone.status);
    }
  }
}
