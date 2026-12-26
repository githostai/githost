// Typing an @ in a comment suggests whoever has a role in the repository (githost#1122): by touch in Safari's engine at a
// phone's size, where $PROGRAM_WEBKIT is set, and by keyboard in Chrome at a desk. Then the other boxes Markdown is written in.
//
//   SEED_MORNING=1 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-names-after-at.ts
import { type Page, webkit } from "playwright-core";
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 10;
const REPO = "harbor/host";
const AGENT = "tide-tables";
const LOGIN = `harbor/${AGENT}`;
const ASKED =
  "Say on the harbor's front page when the last ferry leaves in winter, and which quay it leaves from";
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

export default async function walk(w: Walk): Promise<void> {
  const { base, check, seed } = w;
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const goal = await fetch(
    `${base}/api/v3/users/${encodeURIComponent(LOGIN)}/goal`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sentence: ASKED }),
    },
  );
  check("the agent has its goal", goal.ok, goal.status);
  const branch = `agents/zone-${String(Date.now())}`;
  await tool(team, token, "commit_files", {
    repo: REPO,
    branch,
    from: "main",
    message: "Say high water in the harbor's own zone",
    edits: [
      {
        path: `${branch}.md`,
        base: null,
        content: "High water is said in the harbor's time.\n",
      },
    ],
  });
  const opened = await tool(team, token, "open_pull_request", {
    repo: REPO,
    head: branch,
    base: "main",
    title: "The tide table reads in the harbor's own zone",
    body: "High water is said in the harbor's time, wherever it's read.",
    reviewers: ["mara"],
  });
  const pull = `${base}/${REPO}/pull/${String(opened["number"])}`;

  const names = async (page: Page): Promise<string[]> =>
    (
      await page.locator(".suggest:visible > li .suggest-l").allInnerTexts()
    ).map(flat);
  const settled = async (page: Page): Promise<string[]> => {
    await page.locator(".suggest:visible > li").first().waitFor();
    // A press just after the list changes doesn't count (lib/suggest-list.ts).
    await page.waitForTimeout(500);
    return await names(page);
  };
  const fits = async (page: Page, what: string): Promise<void> => {
    const over = await page.evaluate<number>(
      "document.documentElement.scrollWidth - innerWidth",
    );
    check(`${what}: the page fits`, over <= 0, over);
    // Every row is where a finger would find it: nothing cuts the list off, or lies over it.
    const hidden = await page.evaluate<string[]>(`(() => {
      const list = [...document.querySelectorAll(".suggest")].find((l) => l.checkVisibility());
      const out = [];
      const box = list?.getBoundingClientRect();
      for (const li of list?.children ?? []) {
        const r = li.getBoundingClientRect();
        const y = r.top + r.height / 2;
        if (y > box.bottom || y > innerHeight) continue;
        const at = document.elementFromPoint(r.left + r.width / 2, y);
        if (!li.contains(at)) out.push(li.textContent.slice(0, 40));
      }
      return out;
    })()`);
    check(`${what}: each name can be pressed`, hidden.length === 0, hidden);
  };

  const endpoint = process.env["PROGRAM_WEBKIT"];
  if (endpoint !== undefined) {
    const safari = await webkit.connect(endpoint);
    try {
      const context = await safari.newContext({
        viewport: { width: 393, height: 659 },
        hasTouch: true,
        isMobile: true,
        deviceScaleFactor: 2,
      });
      await context.addCookies([
        { name: "githost_session", value: seed.session, url: base },
      ]);
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      const shot = (name: string): Promise<void> => w.shot(name, false, page);
      await page.goto(pull);
      const text = page.locator("#comment-body");
      await text.tap();
      await text.pressSequentially("@");
      const first = await settled(page);
      check(
        "phone: an @ alone suggests people and agents, the one whose work it is first",
        first[0]?.startsWith(LOGIN) === true && first.length > 1,
        first,
      );
      check(
        "phone: the writer isn't among them",
        !first.some((n) => n === "mara"),
        first,
      );
      await fits(page, "phone, an @");
      await shot("phone-at");
      await text.pressSequentially("tab");
      await page.waitForTimeout(700);
      const some = await settled(page);
      check(
        "phone: part of an agent's own name finds it",
        some.some((n) => n.startsWith(LOGIN)) &&
          some[0]?.includes("tab") === true,
        some,
      );
      // The job is what somebody remembers: a word of it finds whoever has it, and the row says so.
      await text.fill("");
      await text.pressSequentially("@ferr");
      await page.waitForTimeout(700);
      const job = await settled(page);
      const row = flat(
        await page.locator(".suggest:visible > li").first().innerText(),
      );
      check(
        "phone: a word of what an agent was asked for finds it, and its row says what that was",
        job.length === 1 &&
          job[0]?.startsWith(LOGIN) === true &&
          row.includes("You asked: Say on the harbor's front page"),
        [job, row],
      );
      await fits(page, "phone, a word of a goal");
      // Whoever sees no word of theirs in the row takes it for a wrong match, so the row starts near it.
      await text.fill("");
      await text.pressSequentially("@quay");
      await page.waitForTimeout(700);
      await settled(page);
      const late = flat(
        await page
          .locator(".suggest:visible .suggest-asked")
          .first()
          .innerText(),
      );
      check(
        "phone: a word late in the goal is in its row",
        late === "You asked: …in winter, and which quay it leaves from",
        late,
      );
      await shot("phone-late");
      await shot("phone-asked");
      await page.emulateMedia({ colorScheme: "dark" });
      await shot("phone-asked-dark");
      await page.emulateMedia({ colorScheme: "light" });
      await page
        .locator(".suggest:visible > li", { hasText: LOGIN })
        .first()
        .tap();
      check(
        "phone: a tap writes its whole name",
        (await text.inputValue()) === `@${LOGIN} `,
        await text.inputValue(),
      );
      check("phone: and the list goes", (await names(page)).length === 0);
      const reach = page.locator("form:has(#comment-body) .reach-told", {
        hasText: LOGIN,
      });
      await reach.waitFor();
      await text.pressSequentially("is this the zone you meant?");
      const near = await reach.boundingBox();
      check(
        "phone: the line that says who reads it is in sight",
        near !== null && near.y + near.height <= 659,
        near,
      );
      check(
        "phone: writing goes on after the name",
        (await text.inputValue()) === `@${LOGIN} is this the zone you meant?`,
        await text.inputValue(),
      );
      await shot("phone-taken");
      await context.close();
    } finally {
      await safari.close();
    }
  }

  const { page } = w;
  page.setDefaultTimeout(30_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(pull);
  const text = page.locator("#comment-body");
  await text.click();
  await page.keyboard.type("Hello @tide");
  await settled(page);
  await fits(page, "desk");
  await w.shot("desk-some");
  const chosen = page.locator('.suggest:visible > li[aria-selected="true"]');
  const firstOf = flat(await chosen.locator(".suggest-l").innerText());
  await page.keyboard.press("ArrowDown");
  const second = flat(await chosen.locator(".suggest-l").innerText());
  check("desk: the arrows choose the next", second !== firstOf, second);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  const took = await text.inputValue();
  check(
    "desk: Enter takes the first",
    took === `Hello @${firstOf} ` && firstOf.includes("tide"),
    took,
  );
  await page.keyboard.type("and mara@har");
  await page.waitForTimeout(700);
  check("desk: an email address asks nobody", (await names(page)).length === 0);
  await page.keyboard.type(" @ti");
  await settled(page);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  check(
    "desk: Escape closes the list and keeps the words, and Enter is a new line again",
    (await names(page)).length === 0 &&
      (await text.inputValue()).endsWith(" @ti\n"),
    await text.inputValue(),
  );

  // The other boxes keep a draft from one width to the next, so each name starts after a space: a line's comment, in the diff's table, and a new issue's description.
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${base}/${REPO}/issues/new`);
    const body = page.locator("textarea[name=body]").first();
    await body.click();
    await page.keyboard.type("One\n\nTwo @ti");
    const there = await settled(page);
    check(
      `new issue at ${String(width)}: it suggests`,
      there.length > 0,
      there,
    );
    await fits(page, `new issue at ${String(width)}`);
    await w.shot(`issue-${String(width)}`);
    await page.goto(`${pull}/files`);
    const line = page.locator('a[aria-label^="Comment on line"]').first();
    await line.focus();
    await page.keyboard.press("Enter");
    await page
      .locator(".line-form textarea[name=body]:visible")
      .first()
      .click();
    // It starts with a suggested change, and nobody is offered inside that.
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.press("ControlOrMeta+ArrowDown");
    await page.keyboard.type(" @ti");
    const inDiff = await settled(page);
    check(`a line at ${String(width)}: it suggests`, inDiff.length > 0, inDiff);
    await fits(page, `a line at ${String(width)}`);
    await w.shot(`line-${String(width)}`);
  }

  // A review's own words, and a reply in a thread, whose card cuts off what's past its edge.
  const api = async (method: string, path: string, body?: object) => {
    const r = await fetch(`${base}/api/v3/repos/${REPO}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    check(`${method} ${path}`, r.ok, r.status);
    return r.json();
  };
  const number = String(opened["number"]);
  const files = (await api("GET", `/pulls/${number}/files`)) as {
    filename: string;
  }[];
  const { head } = (await api("GET", `/pulls/${number}`)) as {
    head: { sha: string };
  };
  await api("POST", `/pulls/${number}/comments`, {
    body: "Is this the right file?",
    commit_id: head.sha,
    path: files[0]?.filename,
    subject_type: "file",
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(pull);
    // Open already where a draft was kept in it.
    if ((await page.locator(".thread-reply[open]").count()) === 0)
      await page.locator(".thread-reply > summary").first().click();
    await page.locator(".thread-reply textarea:visible").first().click();
    await page.keyboard.type(" @ti");
    const reply = await settled(page);
    check(`a reply at ${String(width)}: it suggests`, reply.length > 0, reply);
    await fits(page, `a reply at ${String(width)}`);
    await w.shot(`reply-${String(width)}`);
    await page.goto(`${pull}/files`);
    const review = page.locator(".review-form textarea[name=body]").first();
    await page.locator("[data-request-changes]:visible").first().click();
    await review.click();
    await page.keyboard.type(" @ti");
    const said = await settled(page);
    check(`a review at ${String(width)}: it suggests`, said.length > 0, said);
    await fits(page, `a review at ${String(width)}`);
    await page.emulateMedia({ colorScheme: "dark" });
    await w.shot(`review-${String(width)}-dark`);
    await page.emulateMedia({ colorScheme: "light" });
  }
}
