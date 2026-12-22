// The row of an agent that asked you something, through its life, on the team seeded with SEED_MORNING=1
// (githost/githost#666, #681, #730): it quotes the question on Home and the Agents list, keeps the words once the
// question has been read, and until the ask ends. Here that's never: an ask ends when its agent goes on, and a
// seeded agent never wakes. Also that an agent's page and the list agree on
// when it said its goal was done.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-asking-row.ts
import type { Walk } from "./look.ts";

/** Words from the seed's two questions (scripts/seed-team.ts, `coming`). */
const LEDGER = "Which day does a month's spend close on";
const SCHEMA = "Has floor-schema's change been merged yet?";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  const words = async (path: string): Promise<string> => {
    await page.goto(base + path);
    await page.waitForTimeout(800);
    return (await page.locator("main").first().innerText())
      .replace(/\s+/g, " ")
      .replaceAll("’", "'")
      .trim();
  };
  const around = (text: string, what: string): string => {
    const at = text.indexOf(what);
    return at < 0
      ? `not there; the page starts: ${text.slice(0, 300)}`
      : text.slice(Math.max(0, at - 160), at + 260);
  };
  const views = async (name: string, path: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
        await page.emulateMedia({ colorScheme });
        await words(path);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  // Asked, and not read yet.
  let list = await words("/agents");
  check(
    "the list quotes ledger-check's question",
    list.includes(LEDGER),
    around(list, LEDGER),
  );
  check(
    "and schema-follow's, which never posted a status",
    list.includes(SCHEMA),
    around(list, SCHEMA),
  );
  // Home's row of an agent she leads herself, which isn't Ready for you: that lets a question go once it's read.
  const homeRow = async (): Promise<string> => {
    await words("/");
    const rows = await page.locator(".hl-agent").allInnerTexts();
    return (
      rows.find((r) => r.includes("ledger-check")) ??
      `no row; Home's are: ${rows.join(" | ").slice(0, 400)}`
    ).replace(/\s+/g, " ");
  };
  let home = await homeRow();
  check("Home's row of it quotes it", home.includes(LEDGER), home);
  await views("list-asked", "/agents");
  await views("home-asked", "/");

  // The list and the page say the same about when agents-routes called its goal done.
  check(
    "agents-routes on the list",
    list.includes("agents-routes"),
    around(list, "agents-routes"),
  );
  const its = await words("/agents/harbor/agents-routes");
  check(
    "agents-routes on its page",
    its.includes("Waiting for you"),
    its.slice(0, 500),
  );
  await shot("agents-routes", true);

  // One she leads says its goal is done: Home asks for her word as it does for a question, and left open it lets go
  // of it once she's answered somewhere else (githost#388, #746).
  const LEAD = "harbor/lead";
  const goal = async (
    method: string,
    path: string,
    token: string,
    body: object,
  ): Promise<string> => {
    const r = await fetch(`${base}/api/v3/users/${LEAD}/goal${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return `${String(r.status)} ${(await r.text()).slice(0, 300)}`;
  };
  const DONE = "waits for your Done or Not yet";
  const leadRow = page.locator(".hl-agent", {
    has: page.locator(`.hl-name[title="${LEAD}"]`),
  });
  const setIt = await goal("PUT", "", seed.token, {
    sentence: "The agents pages say what needs mara, first",
  });
  const claimed = await goal("POST", "/claim", seed.agents[LEAD] ?? "", {});
  await page.waitForTimeout(5_000);
  await words("/");
  const leads = (await leadRow.innerText()).replace(/\s+/g, " ");
  check("Home asks for her word on lead's goal", leads.includes(DONE), {
    leads,
    setIt,
    claimed,
  });
  await views("home-done", "/");
  await words("/");
  const said = await goal("POST", "/calls", seed.token, {
    verdict: "done",
    reason: "They do.",
  });
  const gone = await leadRow
    .filter({ hasNotText: DONE })
    .waitFor({ timeout: 60_000 })
    .then(
      () => true,
      () => false,
    );
  check("left open, Home lets go of it once she's answered", gone, said);
  await shot("home-done-answered", true);

  // Read, and not answered: she opens it from Notifications, which marks it read. The issue's page doesn't.
  const issue = seed.issues["hosted"];
  if (issue === undefined) throw new Error("the seed has no `hosted` issue");
  const threads = (await fetch(`${base}/api/v3/notifications`, {
    headers: { authorization: `Bearer ${seed.token}` },
  }).then((r) => r.json())) as { id: string; subject: { title: string } }[];
  const thread = threads.find(
    (t) => t.subject.title === "Run agents in the cloud",
  );
  if (thread === undefined) throw new Error("no notification of the question");
  await page.goto(`${base}/notifications/${encodeURIComponent(thread.id)}`);
  await page.waitForTimeout(1_500);
  check(
    "it opens the issue",
    page.url().includes(`/issues/${String(issue)}`),
    page.url().replace(base, ""),
  );
  const ready = await fetch(`${base}/api/v3/user/ready`, {
    headers: { authorization: `Bearer ${seed.token}` },
  }).then((r) => r.text());
  check(
    "and read, it's still ready for her until she answers (githost#793)",
    ready.includes(LEDGER),
  );
  list = await words("/agents");
  check(
    "read, the question stays on its row",
    list.includes(LEDGER),
    around(list, LEDGER),
  );
  home = await homeRow();
  check("and on Home's", home.includes(LEDGER), home);
  await views("home-read", "/");
  await views("list-read", "/agents");

  // Answered, on the issue it asked on.
  const answer = await fetch(
    `${base}/api/v3/repos/harbor/host/issues/${String(issue)}/comments`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        body: "@harbor/ledger-check The month's last day. The ledger's notes are right.",
      }),
    },
  );
  check("mara answers", answer.status === 201, answer.status);
  await page.waitForTimeout(5_000);
  list = await words("/agents");
  check(
    "ledger-check's row, once answered",
    true,
    around(list, "ledger-check"),
  );
  check(
    "the other question stays",
    list.includes(SCHEMA),
    around(list, SCHEMA),
  );
  await shot("list-answered", true);

  // Asked in a message, and answered from its row (githost#730): that question is read, and one sent since the
  // box was drawn isn't.
  const CLOUD = "harbor/runner-cloud";
  const FUND = "Shall I fund it?";
  const SINCE = "One more thing: the race's test is on the branch.";
  // Messages have a list of their own: GitHub's /notifications leaves them out.
  const unread = async (): Promise<string> =>
    fetch(`${base}/api/v3/user/notices?per_page=100`, {
      headers: { authorization: `Bearer ${seed.token}` },
    }).then((r) => r.text());
  const until = async (met: () => Promise<boolean>): Promise<boolean> => {
    for (let n = 0; n < 30; n++) {
      if (await met()) return true;
      await page.waitForTimeout(2_000);
    }
    return false;
  };
  list = await words("/agents");
  check(
    "the list quotes what runner-cloud asked in a message",
    list.includes(FUND),
    around(list, "runner-cloud"),
  );
  const before = await unread();
  check(
    "and it's unread",
    before.includes("runner-pool can finish on another $20"),
  );
  const row = page.locator(`[data-agent="${CLOUD}"]`);
  await row.getByRole("link", { name: /^Answer/ }).click();
  const box = row.locator("[data-row-box] textarea");
  await box.waitFor();
  await shot("list-answering");
  const sent = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.agents[CLOUD] ?? ""}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "send", arguments: { to: "mara", text: SINCE } },
    }),
  });
  check(
    "it sends another meanwhile, unread too",
    sent.ok && (await until(async () => (await unread()).includes(SINCE))),
    sent.status,
  );
  await box.fill("Yes, $20 and no more.");
  await row.getByRole("button", { name: /^Send/ }).click();
  check(
    "answered from its row, the question is read",
    await until(
      async () =>
        !(await unread()).includes("runner-pool can finish on another $20"),
    ),
  );
  check("and the newer one isn't", (await unread()).includes(SINCE));
  await words("/agents");
  await shot("list-answered-there", true);
}
