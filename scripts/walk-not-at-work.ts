// What the issues list and an issue say of an assigned agent that isn't at work (githost#907): one somebody stopped,
// and some that have done nothing here for days, among issues whose agents are at work. Only made-up agents and words.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Walk } from "./look.ts";

const REPO = "harbor/host";
const DAY = 86_400_000;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  const send = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  interface Issue {
    readonly number: number;
    readonly assignees: readonly {
      readonly login: string;
      readonly id: number;
    }[];
    readonly pull_request?: unknown;
  }
  const open = async (): Promise<Issue[]> =>
    (await send<Issue[]>("GET", `/repos/${REPO}/issues?per_page=100`)).filter(
      (i) => i.pull_request === undefined,
    );
  /** Whether an agent is at work in the story: calling one quiet would contradict its own page. */
  const working = async (login: string): Promise<boolean> => {
    const q = new URLSearchParams({ agent: login, repo: REPO });
    const r = await page.request.get(`${base}/-/read/reach?${q.toString()}`);
    return (
      r.ok() && ((await r.json()) as { state: string }).state === "working"
    );
  };
  // Some issues have nobody yet: four of the team take one each.
  const team: string[] = [];
  for (const login of Object.keys(seed.agents)) {
    if (team.length === 4) break;
    if (!(await working(login))) team.push(login);
  }
  const free = (await open()).filter((i) => i.assignees.length === 0);
  for (const [i, login] of team.entries())
    if (free[i] !== undefined)
      await send(
        "POST",
        `/repos/${REPO}/issues/${String(free[i].number)}/assignees`,
        {
          assignees: [login],
        },
      );
  const agents = [
    ...new Map(
      (await open()).flatMap((i) =>
        i.assignees
          .filter((a) => a.login.includes("/"))
          .map((a) => [a.login, a.id] as const),
      ),
    ),
  ];
  // As they stood before their assignments, which may since have set them working.
  const resting = agents.filter(([login]) => team.includes(login));
  const [stopped, week, days] = resting;
  if (stopped === undefined || week === undefined || days === undefined)
    throw new Error(
      `only ${String(resting.length)} resting agents have an open issue`,
    );
  // It says it's on its issue, and then it's stopped: the words stay, and shouldn't read as work in hand.
  const its = (await open()).find((i) =>
    i.assignees.some((x) => x.id === stopped[1]),
  );
  const said = await fetch(`${base}/api/v3/user/statuses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.agents[stopped[0]] ?? ""}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      text: `Finding out what this takes (${REPO}#${String(its?.number)}).`,
    }),
  });
  if (!said.ok) throw new Error(`its status: ${String(said.status)}`);
  await send("PUT", `/users/${encodeURIComponent(stopped[0])}/suspended`, {});
  await page.waitForTimeout(3000);
  await w.whileDown((state) => {
    const files = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? files(join(d, e.name))
          : e.name.endsWith(".sqlite")
            ? [join(d, e.name)]
            : [],
      );
    const objects = join(state, "workers", "do");
    if (!existsSync(objects)) throw new Error(`no ${objects}`);
    for (const f of files(objects)) {
      const db = new DatabaseSync(f);
      if (
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_acted'")
          .get() !== undefined
      )
        for (const [id, ago] of [
          [week[1], 9],
          [days[1], 2],
        ] as const)
          db.prepare("UPDATE agent_acted SET at = ? WHERE agent_id = ?").run(
            Date.now() - ago * DAY - 60_000,
            id,
          );
      db.close();
    }
  });
  const text = async (): Promise<string> =>
    (await page.locator("main").innerText()).replaceAll(/\s+/g, " ");
  const both = async (name: string, path: string): Promise<string> => {
    let said = "";
    for (const [width, height] of [
      [390, 844],
      [1440, 1000],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(`${base}${path}`);
      await page.waitForTimeout(1500);
      said = await text();
      await shot(`${name}-${String(width)}`);
      check(
        `${name} fits ${String(width)}`,
        Number(await page.evaluate("document.documentElement.scrollWidth")) <=
          width,
      );
    }
    return said;
  };
  const list = await both("list", `/${REPO}/issues`);
  check("the list says who is stopped", list.includes(" stopped"));
  check(
    "and who was last at work days ago",
    list.includes("last at work here 9 days ago") &&
      list.includes("last at work here 2 days ago"),
  );
  await page.getByText("Assignee", { exact: true }).first().click();
  await shot("menu-1440");
  const quiet = await both("quiet", `/${REPO}/issues?assignee=*quiet`);
  check(
    "the filter lists only those",
    quiet.includes("last at work here 9 days ago"),
  );
  const of = (id: number): Promise<number | undefined> =>
    open().then(
      (all) => all.find((i) => i.assignees.some((a) => a.id === id))?.number,
    );
  const one = await both(
    "issue",
    `/${REPO}/issues/${String(await of(week[1]))}`,
  );
  check(
    "the issue says it beside its assignee",
    one.includes("It was last at work here 9 days ago."),
  );
  const halted = await both(
    "stopped",
    `/${REPO}/issues/${String(await of(stopped[1]))}`,
  );
  check(
    "a stopped agent's issue says it beside its assignee",
    halted.includes("It is stopped."),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  const facts = page.locator(".issue-facts");
  check(
    "and under its title on a phone",
    (await facts.innerText()).includes(
      `${stopped[0].split("/")[1] ?? ""} (stopped)`,
    ),
    await facts.innerText(),
  );
  // What it last said names the issue: the line that quotes it says it's stopped too.
  const row = page.locator(".on-it-one", {
    has: page.getByText(stopped[0].split("/")[1] ?? "", { exact: true }),
  });
  check(
    "and beside what it last said",
    (await row.first().locator("summary").innerText()).includes("stopped"),
    await row.count(),
  );
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("stopped-390-dark");
  await page.emulateMedia({ colorScheme: "light" });
  // Asked whether to stop one, the question names the open issues it's still on.
  await page.goto(`${base}/agents/${week[0]}?confirm=stop`);
  await page.locator(".still-on").waitFor({ timeout: 15_000 });
  check(
    "the stop question names its open issues",
    (await text()).includes(`${week[0].split("/")[1] ?? ""} is assigned `),
  );
  await shot("stop-1440");
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("stop-390");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(`${base}/${REPO}/issues`);
  await page.waitForTimeout(1500);
  await shot("list-390-dark", true);
}
