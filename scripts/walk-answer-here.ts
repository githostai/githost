// Judging what an agent put straight on main, and saying so on the page it's judged on (githost/githost#1142): Done… and
// Not yet… come after what changed, only while the agent waits for an answer to the goal it pushed under.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-answer-here.ts
import { createHash } from "node:crypto";
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 12;
const AGENT = "tide-tables";
const LOGIN = `harbor/${AGENT}`;
const REPO = "harbor/host";
const LOST = "Children under 12 wear a life jacket for the whole trip.";
const RULES = ["Bring the boat back by six.", LOST, "Dogs are welcome."];
const pageOf = (rules: readonly string[]): string =>
  `<!doctype html><title>Boats</title>\n<h1>Boats</h1>\n<ul>\n${rules.map((r) => `  <li>${r}</li>\n`).join("")}</ul>\n`;
const blobOf = (text: string): string =>
  createHash("sha1")
    .update(`blob ${String(Buffer.byteLength(text))}\0${text}`)
    .digest("hex");

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const api = async (
    method: string,
    path: string,
    body: object,
  ): Promise<unknown> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`${method} ${path}`, r.ok, r.status);
    return r.json();
  };
  const ask = async (title: string, body: string): Promise<number> =>
    Number(
      Reflect.get(
        Object(await api("POST", `/repos/${REPO}/issues`, { title, body })),
        "number",
      ),
    );
  const setGoal = (number: number): Promise<unknown> =>
    api("PUT", `/users/${LOGIN}/goal`, {
      sentence: `${REPO}#${String(number)}`,
      issue: { repository: REPO, number },
    });
  const commit = async (
    message: string,
    path: string,
    content: string,
    was: string | null,
  ): Promise<string> => {
    const made = await tool(team, token, "commit_files", {
      repo: REPO,
      branch: "main",
      message,
      edits: [{ path, content, base: was === null ? null : blobOf(was) }],
    });
    return String(made["commit"]);
  };
  const seen = async (oid: string): Promise<string> => {
    await page.goto(`${base}/${REPO}/commit/${oid}`);
    return (await page.locator("main").innerText()).replace(/\s+/g, " ");
  };

  await commit("The boats page", "hire/boats.html", pageOf(RULES), null);
  const wanted = await ask(
    "Put the opening hours on the boats page",
    "People keep ringing to ask when we're open. We open at 9 and close at 6.",
  );
  await setGoal(wanted);
  const oid = await commit(
    "Opening hours on the boats page",
    "hire/boats.html",
    pageOf([
      "We open at 9 and close at 6.",
      ...RULES.filter((r) => r !== LOST),
    ]),
    pageOf(RULES),
  );
  const working = await seen(oid);
  check(
    "while it works, nothing asks for an answer, and a word to it is offered",
    !working.includes("Is this done?") &&
      working.includes(`Is something wrong? Tell ${AGENT}`),
    working.slice(0, 1_200),
  );

  await tool(team, token, "goal_done", { evidence: [] });
  const waits = await seen(oid);
  check(
    "once it says it's done, Done and Not yet are the only ways to answer",
    waits.includes("Is this done?") && !waits.includes("Is something wrong?"),
    waits.slice(0, 1_200),
  );
  check(
    "and they come after what's gone, and before the files",
    waits.lastIndexOf(LOST) < waits.indexOf("Is this done?") &&
      waits.indexOf("Is this done?") < waits.indexOf("As the host recorded"),
  );
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/${REPO}/commit/${oid}`);
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`fits ${String(width)}`, over <= 0, over);
      await shot(`top-${String(width)}-${colorScheme}`);
      await shot(`whole-${String(width)}-${colorScheme}`, true);
    }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(`${base}/${REPO}/commit/${oid}`);
  await page.getByRole("link", { name: "your answer" }).click();
  await page.waitForTimeout(500);
  await shot("led-there-390");
  const say = async (what: string, words: string, send: string) => {
    const form = page.locator("details.gf-open", { hasText: what }).first();
    await form.locator("summary").click();
    await form.locator("textarea").fill(words);
    await shot(`${what === "Done…" ? "done" : "not-yet"}-open-390`);
    await form.getByRole("button", { name: send }).click();
    await page.waitForURL(/answered=/);
  };
  await say("Not yet…", "The rule about life jackets is gone.", "Send it back");
  await shot("not-yet-said-390", true);
  const back = await seen(oid);
  check(
    "sent back, nothing waits, and a word to it is offered again",
    !back.includes("Is this done?") && back.includes("Is something wrong?"),
  );

  await tool(team, token, "goal_done", { evidence: [] });
  check(
    "said again, it's asked again",
    (await seen(oid)).includes("Is this done?"),
  );
  await say("Done…", "The hours are there.", "Mark the goal met");
  await shot("done-said-390", true);
  check(
    "answered, it's asked no more",
    !(await seen(oid)).includes("Is this done?"),
  );

  // Its next goal waits: this page isn't about that one.
  const next = await ask("Put the prices on the boats page", "Per hour.");
  await setGoal(next);
  await tool(team, token, "goal_done", { evidence: [] });
  check(
    "another goal of its waits, and this page says nothing of it",
    !(await seen(oid)).includes("Is this done?"),
  );
}
