// Usually an agent's goal is still open when its pull request is merged (githost#1038): the page says that the agent is
// told and goes on, and the open card turns into "its goal is done" once the agent has said so. One that was stopped is
// said to be, with what gets it going, before the merge and after.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-merge-goal-open.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 15;
const AGENT = "tide-tables";
const LOGIN = `harbor/${AGENT}`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    check(`${method} ${path}`, r.ok, r.status);
  };
  const setGoal = (sentence: string): Promise<void> =>
    api("PUT", `/users/${LOGIN}/goal`, { sentence });
  // As most goals are set: an issue, and no words of its own.
  const TITLE = "High water is said in the harbor's own time";
  const issue = await fetch(`${base}/api/v3/repos/harbor/host/issues`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ title: TITLE }),
  });
  const { number } = (await issue.json()) as { number: number };
  await api("PUT", `/users/${LOGIN}/goal`, {
    sentence: `harbor/host#${String(number)}`,
    issue: { repository: "harbor/host", number },
  });
  const token = await sessionToken(team, AGENT);
  const pull = async (name: string, title: string): Promise<string> => {
    await tool(team, token, "commit_files", {
      repo: "harbor/host",
      branch: name,
      from: "main",
      message: title,
      edits: [{ path: `${name}.md`, base: null, content: `${title}.\n` }],
    });
    const made = await tool(team, token, "open_pull_request", {
      repo: "harbor/host",
      head: name,
      base: "main",
      title,
      body: title,
      reviewers: ["mara"],
    });
    return String(made["number"]);
  };
  const flat = (text: string): string => text.replace(/\s+/g, " ");
  const four = async (name: string, on: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await page.locator(on).first().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  const at = (n: string): string => `${base}/harbor/host/pull/${n}`;
  const go = page.locator("#merge .mb-go + .hint");
  const card = page.locator(".mb-told");
  const says = async (
    name: string,
    where: typeof card,
    words: string,
  ): Promise<void> => {
    const line = where.filter({ hasText: words });
    const came = await line.waitFor({ timeout: 90_000 }).then(
      () => true,
      () => false,
    );
    check(
      name,
      came,
      (await where.count()) === 0 ? "nothing" : flat(await where.innerText()),
    );
  };
  const merge = async (n: string): Promise<void> => {
    await page.goto(at(n));
    await page.locator("#merge .btn-merge").click();
    await page.locator(".merge-box.merged").waitFor();
  };

  const first = await pull("own-zone", "The tide table reads in its own zone");
  await page.goto(at(first));
  await page.locator("#merge .btn-merge").waitFor();
  await says(
    "by the button: the agent is told, and goes on",
    go,
    `${AGENT} is told, and finishes what's left or says it's done.`,
  );
  await four("goes-on", "#merge .mb-go");
  await merge(first);
  await says(
    "the card, at once: it's told, and goes on",
    card,
    `${AGENT} is told that you merged this. It finishes what's left, or says it's done.`,
  );
  check(
    "and where to say that something's missing",
    (
      (await card
        .getByRole("link", { name: `Tell ${AGENT}` })
        .getAttribute("href")) ?? ""
    ).endsWith("#write-text"),
  );
  check(
    "it doesn't say that mara is finished: githost can't know",
    !(await card.innerText()).includes("anything more"),
  );
  await four("going-on", ".mb-told");

  await tool(team, token, "goal_done", {
    evidence: [{ kind: "pull_request", ref: `harbor/host#${first}` }],
  });
  await says(
    "it says it's done with this alone: the open card says so by itself",
    card,
    `You merged this, so ${AGENT}'s goal is done: “${TITLE}”`,
  );
  check(
    "with Not yet",
    (await card.locator("summary", { hasText: "Not yet…" }).count()) === 1,
  );
  await four("turned", ".mb-told");

  await setGoal("The harbor's pages say when the tide turns");
  await page.goto(at(first));
  await page.locator(".merge-box.merged").waitFor();
  check("a goal set since: it says nothing", (await card.count()) === 0);
  const second = await pull("turns", "The tide's turn is on the page");
  const third = await pull("piers", "The piers are listed");
  await merge(second);
  await tool(team, token, "goal_done", {
    evidence: [
      { kind: "pull_request", ref: `harbor/host#${second}` },
      { kind: "pull_request", ref: `harbor/host#${third}` },
    ],
  });
  await says(
    "it gives more than this: the open card says that it asks mara",
    card,
    `${AGENT} says its goal is done, and asks you whether it is. Answer it`,
  );
  await four("asks", ".mb-told");

  await setGoal("The piers are listed by name");
  await api("PUT", `/users/${LOGIN}/suspended`, {});
  await page.goto(at(third));
  await page.locator("#merge .btn-merge").waitFor();
  await says(
    "stopped: said by the button, with what gets it going",
    go,
    `${AGENT} is stopped. Once you start it again, ${AGENT} can finish what's left, or say it's done.`,
  );
  await four("stopped-before", "#merge .mb-go");
  await merge(third);
  await says("and on the card", card, `${AGENT} is stopped.`);
  await four("stopped-after", ".mb-told");

  await api("DELETE", `/users/${LOGIN}/suspended`);
  await api("POST", `/users/${encodeURIComponent(LOGIN)}/retire`, {});
  await page.goto(at(third));
  await page.locator(".merge-box.merged").waitFor();
  check(
    "retired: the card says nothing of it",
    (await card.count()) === 0,
    (await card.count()) === 0 ? "" : flat(await card.innerText()),
  );
}
