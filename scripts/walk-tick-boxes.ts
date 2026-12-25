// A box in a pull request's or an issue's description ticks where it's pressed, for whoever may edit the description
// (githost#1078): in place, on the line that was pressed, over whatever somebody else wrote meanwhile.
//
//   node scripts/look.ts --walk scripts/walk-tick-boxes.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 12;
const AGENT = "tide-tables";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const api = async <T>(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3/repos/harbor/host/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        accept: "application/vnd.github.full+json",
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${text}`);
    return JSON.parse(text) as T;
  };
  const four = async (name: string, on: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(300);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await page.locator(on).first().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  const until = async (name: string, ok: () => Promise<boolean>) => {
    let came = false;
    for (let i = 0; i < 40 && !came; i++) {
      came = await ok();
      if (!came) await page.waitForTimeout(250);
    }
    check(name, came);
  };
  const boxes = page.locator("#issue-body .tick");
  const on = async (i: number): Promise<boolean> =>
    (await boxes.nth(i).getAttribute("aria-checked")) === "true";

  // An issue: two lines that say the same, one in a list's list, one in a quote, and one that's only code.
  const body = [
    "Before the season:",
    "",
    "- [ ] Paint the hull",
    "  - [ ] Sand it first, with [the fine paper](https://example.com/paper)",
    "- [x] Order `rope`",
    "",
    "For the second boat:",
    "",
    "- [ ] Paint the hull",
    "",
    "> - [ ] Ask Maja for the *winch*",
    "",
    "```",
    "- [ ] not a box",
    "```",
  ].join("\n");
  const made = await api<{ number: number }>("issues", "POST", {
    title: "Get both boats ready",
    body,
  });
  const its = `issues/${String(made.number)}`;
  const at = `${base}/harbor/host/${its}`;
  const said = async (): Promise<string> =>
    (await api<{ body: string }>(its)).body;
  await api(`${its}/comments`, "POST", {
    body: "What I've got so far:\n\n- [x] Two brushes\n- [ ] Primer",
  });
  await page.goto(at);
  check(
    "each box can be pressed",
    (await boxes.count()) === 5,
    await boxes.count(),
  );
  await four("issue", "#issue-body");
  const again = boxes.nth(3);
  await again.scrollIntoViewIfNeeded();
  const top = await page.evaluate<number>("scrollY");
  await again.click();
  const second = body.replace("boat:\n\n- [ ] Paint", "boat:\n\n- [x] Paint");
  await until(
    "the one that was pressed is ticked, not the other that says the same",
    async () => (await said()) === second,
  );
  check("and shows it", (await on(3)) && !(await on(0)));
  check(
    "the page stays where it was",
    page.url() === at && (await page.evaluate<number>("scrollY")) === top,
    page.url(),
  );
  await boxes.nth(1).focus();
  await page.keyboard.press("Space");
  await until("the keyboard ticks one", async () =>
    (await said()).includes("- [x] Sand it first"),
  );
  const winch = page.locator("#issue-body label", { hasText: "winch" });
  await winch.locator("em").click();
  await until("its words tick it", async () =>
    (await said()).includes("> - [x] Ask Maja"),
  );
  await boxes.nth(2).click();
  await until("a second kind of press takes a tick back", async () =>
    (await said()).includes("- [ ] Order `rope`"),
  );
  await four("ticked", "#issue-body");
  const html = (await api<{ body_html: string }>(its)).body_html;
  check(
    "the API's HTML says nothing of the lines",
    !html.includes("githost:"),
    html,
  );

  // Somebody writes the description again while this page is open: a line that moved is found, one that's gone isn't.
  await page.goto(at);
  await api(its, "PATCH", {
    body: `Moved down.\n\n${(await said()).replace("Order `rope`", "Order `chain`")}`,
  });
  await boxes.nth(1).click();
  await until("a line that moved is ticked where it is now", async () => {
    const now = await said();
    return now.startsWith("Moved down.") && now.includes("- [ ] Sand it first");
  });
  await page.goto(at);
  await page.evaluate(
    "document.querySelectorAll('#issue-body .tick')[2].setAttribute('value', 'on:4:Order `rope`')",
  );
  const before = await said();
  await boxes.nth(2).click();
  await page.getByText("so nothing was ticked").waitFor();
  check("a line that's gone ticks nothing", (await said()) === before);
  await shot("refused-390");

  // A pull request: the same line is by the merge button, and the two go together.
  const opened = await tool(
    team,
    await sessionToken(team, AGENT),
    "open_pull_request",
    {
      repo: "harbor/host",
      head: "agents/tide-tables",
      base: "main",
      title: "The tide table reads in the harbor's own zone",
      body: "High water is said in the harbor's time, wherever it's read.",
      before_merge: ["Press both headings on the old till"],
      reviewers: ["mara"],
    },
  );
  await page.goto(`${base}/harbor/host/pull/${String(opened["number"])}`);
  await page.locator("#merge .asks-b").waitFor();
  await boxes.first().click();
  await until(
    "ticked in the description, it's ticked over the merge button",
    async () =>
      (await on(0)) &&
      (await page.locator("#merge .asks-b").getAttribute("aria-checked")) ===
        "true",
  );
  await four("pull", "#issue-body");
  await page.locator("#merge .asks-b").click();
  await until(
    "and taken back there, it's open in both",
    async () => !(await on(0)),
  );
}
