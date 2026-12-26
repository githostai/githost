// Words under somebody's name that somebody else changed say so, and by whom (githost#1101). A ticked box doesn't.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-last-edited.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 10;
const AGENT = "tide-tables";
const REPO = "harbor/host";
const ASKED =
  "Put the winter hours on the front page.\n\n- [ ] The hours\n- [ ] The prices";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const head = async (id: string): Promise<string> =>
    (await page.locator(`#${id} .comment-head`).innerText()).replace(
      /\s+/g,
      " ",
    );

  await page.goto(`${base}/${REPO}/issues/new?blank=1`);
  await page.locator('[name="title"]').fill("Winter hours");
  await page.locator('[name="body"]').fill(ASKED);
  await page.locator("form.new-issue button[type=submit]").first().click();
  await page.waitForURL(/\/issues\/\d+/);
  const issue = page.url().replace(/[?#].*/, "");
  const number = Number(issue.split("/").at(-1));
  check(
    "as first written, it says nothing of an edit",
    !(await head("issue-body")).includes("edited"),
    await head("issue-body"),
  );

  const ticked = ASKED.replace("[ ] The hours", "[x] The hours");
  await tool(team, token, "update_issue", {
    repo: REPO,
    number,
    markdown: ticked,
  });
  await page.goto(issue);
  check(
    "an agent that ticks a box hasn't edited it",
    !(await head("issue-body")).includes("edited"),
    await head("issue-body"),
  );

  await tool(team, token, "update_issue", {
    repo: REPO,
    number,
    markdown: ticked.replace("front page", "hire page"),
  });
  const read = await tool(team, token, "issue", { repo: REPO, number });
  check(
    "an agent reads who changed it",
    JSON.stringify(read).includes(`"edited_by":"harbor/${AGENT}"`),
    JSON.stringify(read).slice(0, 600),
  );
  const said = await tool(team, token, "comment", {
    repo: REPO,
    number,
    markdown: "You can now see the hours.",
  });
  await tool(team, token, "edit_comment", {
    repo: REPO,
    comment: said["id"],
    markdown: "You can now see the winter hours.",
  });
  const comment = `issuecomment-${String(said["id"])}`;
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      const as = `${String(width)}-${colorScheme}`;
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(issue);
      const says = await head("issue-body");
      check(
        `${as}: her request says that her agent edited it, and when`,
        / · edited by tide-tables just now/.test(says),
        says,
      );
      const own = await head(comment);
      check(
        `${as}: the agent's own edit is only an edit`,
        own.includes("· edited") && !own.includes("edited by"),
        own,
      );
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${as}: the page fits`, over <= 0, over);
      await shot(`edited-${as}`);
    }
  await tool(team, token, "commit_files", {
    repo: REPO,
    branch: "agents/hours",
    from: "main",
    message: "The hours",
    edits: [{ path: "hours.md", base: null, content: "10 to 4\n" }],
  });
  const made = await tool(team, token, "open_pull_request", {
    repo: REPO,
    head: "agents/hours",
    base: "main",
    title: "The hours",
    body: "The hours.",
  });
  const pull = `${base}/${REPO}/pull/${String(made["number"])}`;
  await page.goto(`${pull}?edit=1`);
  await page.locator('textarea[name="body"]').first().fill("The winter hours.");
  await page
    .getByRole("button", { name: /^(Save|Update)/ })
    .first()
    .click();
  await page.waitForLoadState("load");
  await page.goto(pull);
  check(
    "a pull request's description says it too, and that it was her",
    (await head("issue-body")).includes("edited by you just now"),
    await head("issue-body"),
  );
  await page.goto(issue);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#issue-body .comment-edited a").first().click();
  await page.waitForLoadState("load");
  check(
    "it leads to what it said before",
    (await page.locator("main").innerText()).includes("front page"),
    page.url(),
  );
  await shot("history-390");
}
