// An agent says that its goal is done and gives nothing that shows it, as real ones do (githost#1114): above Done and Not
// yet, its page says what it did since it was asked, and leads there. Nothing, one push, two, and a pull request.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-nothing-shown.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 15;
const AGENT = "tide-tables";
const LOGIN = `harbor/${AGENT}`;
const REPO = "harbor/host";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const line = page.locator("#goal .goal-call", { hasText: "how to check it" });
  const says = async (): Promise<string> => {
    await page.goto(`${base}/agents/${LOGIN}`);
    await line.waitFor();
    return (await line.innerText()).replace(/\s+/g, " ");
  };
  const ask = async (sentence: string, issue?: object): Promise<void> => {
    const r = await fetch(`${base}/api/v3/users/${LOGIN}/goal`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sentence,
        ...(issue === undefined ? {} : { issue }),
      }),
    });
    check(`asked: ${sentence}`, r.ok, r.status);
  };
  const push = (n: number, branch: string): Promise<unknown> =>
    tool(team, token, "commit_files", {
      repo: REPO,
      branch,
      ...(branch === "main" ? {} : { from: "main" }),
      message: `The tide page says less (${String(n)})`,
      edits: [{ path: `less-${String(n)}.md`, base: null, content: "Less.\n" }],
    });
  const done = (): Promise<unknown> =>
    tool(team, token, "goal_done", { evidence: [] });
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await page
          .locator("#goal")
          .evaluate("el => el.scrollIntoView({ block: 'center' })");
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };

  // Asked only to find something out, on an issue, it has pushed nothing: its answer may be there.
  const TITLE = "Which berths flood at spring tide?";
  const { number } = await tool(team, token, "open_issue", {
    repo: REPO,
    title: TITLE,
    body: "Go by last winter's log.",
  });
  await ask(`${REPO}#${String(number)}`, {
    repository: REPO,
    number: Number(number),
  });
  await done();
  const found = await says();
  check(
    "nothing pushed, on an issue: it leads there",
    found.endsWith(`It may have said more on ${TITLE}`),
    found,
  );
  await four("on-an-issue");
  await ask("Make our tide page shorter.");
  await done();
  // Its message in Notifications, a moment later, leads to the goal, where there's something to look at.
  const see = page.locator(
    'a[aria-label^="See its goal"][aria-label*="tide page shorter"]',
  );
  for (let i = 0; i < 20; i++) {
    await page.goto(`${base}/notifications`);
    if ((await see.count()) > 0) break;
    await page.waitForTimeout(1_000);
  }
  // Folded under its sender's name.
  await page
    .locator(".nt-sender > details", { has: see })
    .locator("> summary")
    .click();
  await see.waitFor();
  const titles = (
    await page
      .locator(".nt-sender", { has: see })
      .locator(".n-title")
      .allInnerTexts()
  ).join(" | ");
  check(
    "a goal that's an issue is told by its title",
    titles.includes(`is done: ${TITLE}`) && !titles.includes(`${REPO}#`),
    titles,
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await see.scrollIntoViewIfNeeded();
      await shot(`message-${String(width)}-${colorScheme}`);
    }
  // Putting the other message away answers nothing: the goal it's in still waits.
  const row = page.locator(".nt-row", { has: see });
  check(
    "its message is put away, not done",
    (await row.getByRole("button", { name: /^Done/ }).count()) === 0 &&
      (await row.getByRole("button", { name: /^Put away/ }).count()) === 1,
  );
  const goal = (await see.getAttribute("href")) ?? "";
  await row.getByRole("button", { name: /^Put away/ }).click();
  await page.getByText("is off your list").waitFor();
  await shot("put-away");
  await page.goto(`${base}${goal}`);
  check("its message leads to its goal", new URL(page.url()).hash === "#goal");
  const nothing = await says();
  check(
    "nothing since: it says no more",
    nothing.endsWith("how to check it."),
    nothing,
  );
  await push(1, "main");
  const one = await says();
  check(
    "one push",
    /After you asked, it pushed to main .* what it/.test(one),
    one,
  );
  const link = line.getByRole("link", { name: "See what it changed" });
  check(
    "leads to its commit",
    /\/commit\/[0-9a-f]{40}$/.test((await link.getAttribute("href")) ?? ""),
  );
  await four("one-push");
  await push(2, "main");
  await says();
  await link.click();
  await page.waitForURL(/\/compare\?/);
  await page.getByText("less-1.md").first().waitFor();
  check(
    "two lead to all they changed",
    (await page.getByText("less-2.md").count()) > 0,
    new URL(page.url()).pathname,
  );
  await shot("two-changed");

  await ask("Say when the ferry is late.");
  await done();
  const again = await says();
  check(
    "a new goal: what it pushed before isn't said",
    again.endsWith("how to check it."),
    again,
  );
  // Whoever sends it back sees whether the agent has read that.
  const open = page.locator("#goal details", { hasText: "Not yet…" });
  await open.locator("> summary").click();
  await open.locator("textarea").fill("Say it above the times, please.");
  await open.getByRole("button", { name: "Send it back" }).click();
  const goalSays = async (): Promise<string> =>
    (await page.locator("#goal").innerText()).replace(/\s+/g, " ");
  await page.getByText("You said not yet").waitFor();
  const sentBack = await goalSays();
  check(
    "sent back: not read yet",
    /You said not yet .*Not read yet/.test(sentBack),
    sentBack,
  );
  await four("sent-back");
  let read = "";
  for (let i = 0; i < 20 && !read.includes("read that"); i++) {
    const { delivery } = await tool(team, token, "take_delivery", { wait: 5 });
    if (typeof delivery === "object" && delivery !== null) {
      const id: unknown = Reflect.get(delivery, "id");
      await tool(team, token, "ack_delivery", { id });
    }
    await page.goto(`${base}/agents/${LOGIN}`);
    read = await goalSays();
  }
  check(
    "sent back: then it has read it",
    /You said not yet .*tide-tables read that/.test(read),
    read,
  );
  await four("read-that");

  await ask("Say when the ferry is late, in minutes.");
  await done();
  await push(3, "less-3");
  await tool(team, token, "open_pull_request", {
    repo: REPO,
    head: "less-3",
    base: "main",
    title: "The ferry's delays are said",
    body: "They stand above the times.",
  });
  // Its pull requests are listed a moment after they're opened: until then it's the push that made this one.
  const began = Date.now();
  let pull = await says();
  while (!pull.includes("it opened") && Date.now() - began < 20_000) {
    await page.waitForTimeout(500);
    pull = await says();
  }
  console.log(
    `the pull request is named after ${String(Date.now() - began)} ms`,
  );
  check(
    "a pull request",
    /it opened The ferry's delays are said .*It isn't merged yet\.$/.test(pull),
    pull,
  );
  await four("pull");
}
