// An agent waits for another, which is stopped, and its person answers in the other's place (githost#1148): what its
// page says once they've written, once it has read that, and once it's done. No model runs.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-settled.ts
import type { Walk } from "./look.ts";
import {
  finishStop,
  hear,
  sessionToken,
  tool,
  turn,
  type Team,
} from "./play-agent.ts";

export const minutes = 12;
const WAITS = "tide-tables";
const OTHER = "floor-queue";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const put = async (what: string, body: object) => {
    const r = await fetch(`${base}/api/v3/users/harbor/${what}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`PUT ${what}`, r.ok, r.status);
  };
  /** All its header says, once that has settled: word of a turn reaches its home a moment later. */
  const says = async (name: string): Promise<string> => {
    await page.waitForTimeout(4_000);
    await page.goto(`${base}/agents/harbor/${WAITS}`);
    const head = await page.evaluate<string>(
      "document.querySelector('.ah-state')?.closest('header, section, .ah')?.innerText ?? document.querySelector('main').innerText.slice(0, 600)",
    );
    const said = head.replace(/\s+/g, " ");
    console.log(`${name}: ${said}`);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await shot(`${name}-${String(width)}`);
    }
    return said;
  };

  const mine = await sessionToken(team, WAITS);
  const theirs = await sessionToken(team, OTHER);
  await put(`${WAITS}/goal`, {
    sentence: "Put next year's tides on the page.",
  });
  await hear(team, mine);
  await turn(team, mine, WAITS, "working");
  await tool(team, mine, "send", {
    to: `harbor/${OTHER}`,
    text: "One page for each month, or one for the year?",
    asks: true,
  });
  await turn(team, mine, WAITS, "over");
  await hear(team, theirs);
  await turn(team, theirs, OTHER, "over");
  await put(`${OTHER}/suspended`, {});
  await finishStop(team, OTHER);
  const FALSE = "won't move until somebody starts it";
  const waits = await says("1-waits");
  check(
    "it says what it takes, and what was asked",
    waits.includes(FALSE) && waits.includes("One page for each month"),
    waits,
  );

  await page.locator("textarea").first().fill("One for the year.");
  await page.getByRole("button", { name: "Send", exact: true }).first().click();
  const written = await says("2-written");
  check(
    "she has written: nobody is told to start the other",
    !written.includes(FALSE) &&
      written.includes(`You've written to ${WAITS} since`),
    written,
  );
  await hear(team, mine);
  await turn(team, mine, WAITS, "working");
  const works = await says("3-at-work-on-it");
  check("at work, it waits for nobody", !works.includes(OTHER), works);
  await turn(team, mine, WAITS, "over");
  const again = await says("4-rests-again");
  check(
    "read, and nothing taken back: nobody is told to start the other",
    !again.includes(FALSE) &&
      again.includes(`You've written to ${WAITS} since`),
    again,
  );
  await turn(team, mine, WAITS, "working");
  await tool(team, mine, "goal_done", {
    evidence: [],
  });
  await turn(team, mine, WAITS, "over");
  const done = await says("5-says-its-done");
  check(
    "done, it needs nobody started",
    !done.includes(FALSE) && !done.includes(OTHER),
    done,
  );
  const listed = async (path: string): Promise<string> => {
    await page.goto(`${base}${path}`);
    // What more waits for her is behind a press.
    await page.evaluate(
      "document.querySelectorAll('main details').forEach((d) => { d.open = true; })",
    );
    await shot(`5-on${path.replaceAll("/", "-")}`, true);
    const all = await page.evaluate<string>(
      "document.querySelector('main').innerText",
    );
    return all.replace(/\s+/g, " ");
  };
  const home = await listed("/");
  const waiting = home.lastIndexOf("Waiting for you");
  check(
    "Home doesn't say it waits for the other",
    !home.includes(`${WAITS} is waiting for`),
    home.slice(0, waiting),
  );
  check(
    "Home has it under what waits for her",
    home.slice(waiting).includes(WAITS),
    home.slice(waiting, waiting + 3_000),
  );
  const agents = await listed("/agents");
  const its = agents.slice(agents.indexOf(`${WAITS} `)).slice(0, 300);
  // The heading its row comes under, as somebody going down the page reads it.
  const under = await page.evaluate<string>(
    `(() => {
      const row = [...document.querySelectorAll("main a")].find((a) => a.textContent.trim() === "${WAITS}" && a.closest("li, article") !== null);
      const before = [...document.querySelectorAll("main h2, main h3")].filter(
        (h) => row !== undefined && (h.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && !h.closest("li, article"),
      );
      return before.at(-1)?.textContent.trim() ?? "";
    })()`,
  );
  check(
    "the list has it under what waits for her, and for no answer",
    under.startsWith("Waiting for you") &&
      its.slice(WAITS.length).includes("Waiting for you") &&
      its.includes("It says its goal is done") &&
      !its.includes("waiting for an answer"),
    `${under}: ${its}`,
  );
  await turn(team, mine, WAITS, "working");
  await tool(team, mine, "send", {
    to: `harbor/${OTHER}`,
    text: "Mara settled it: one for the year.",
    asks: false,
  });
  await turn(team, mine, WAITS, "over");
  const back = await says("6-taken-back");
  check(
    "taken back, it waits for the other no more",
    !back.includes(OTHER),
    back,
  );
}
