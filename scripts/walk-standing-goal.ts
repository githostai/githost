// An agent pushes a commit that names no request, under a goal it has had for three days: the goal is one line to press,
// where one set for this work would stand open (githost/githost#1130). On the phone in Safari's engine, where
// $PROGRAM_WEBKIT is set.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-standing-goal.ts
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Page, webkit } from "playwright-core";
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 8;
const AGENT = "tide-tables";
const REPO = "harbor/host";
const DAYS = 3;
const DAY = 86_400_000;
const WORDS = "Look after the harbor's pages";
const BRIEF = "Whatever people write in about, see to it.";

export default async function walk(w: Walk): Promise<void> {
  const { base, seed, check } = w;
  const set = await fetch(
    `${base}/api/v3/users/${encodeURIComponent(`harbor/${AGENT}`)}/goal`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sentence: WORDS, body: BRIEF }),
    },
  );
  check("its goal is set", set.ok, set.status);
  let moved = 0;
  await w.whileDown((state) => {
    for (const file of readdirSync(state, {
      recursive: true,
      encoding: "utf8",
    })) {
      const path = join(state, file);
      if (!file.endsWith(".sqlite") || !existsSync(path)) continue;
      const db = new DatabaseSync(path);
      try {
        const has = db
          .prepare("SELECT 1 FROM sqlite_master WHERE name = 'GoalAct'")
          .get();
        if (has === undefined) continue;
        moved += Number(
          db
            .prepare(
              "UPDATE GoalAct SET at = at - ? WHERE kind = 'set' AND instr(said, ?) > 0",
            )
            .run(DAYS * DAY, WORDS).changes,
        );
      } finally {
        db.close();
      }
    }
  });
  check("one goal is three days older", moved === 1, moved);

  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const made = await tool(
    team,
    await sessionToken(team, AGENT),
    "commit_files",
    {
      repo: REPO,
      branch: "main",
      message: "The buoy's light is green",
      edits: [
        {
          path: `buoy-${String(Date.now())}.html`,
          content: "<h1>The buoy</h1>\n<p>Its light is green.</p>\n",
          base: null,
        },
      ],
    },
  );
  const oid = String(made["commit"]);

  const look = async (page: Page, at: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const) {
      const as = `${at}-${colorScheme}`;
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/${REPO}/commit/${oid}`);
      const line = page.locator("details.standing > summary");
      check(
        `${as}: the goal is a line that says how old it was`,
        (await line.innerText()).trim() ===
          `What ${AGENT} was asked for, ${String(DAYS)} days before this` &&
          !(await page.getByText(BRIEF).isVisible()),
        await line.innerText(),
      );
      check(
        `${as}: the page is named by the commit`,
        (await page.locator("h1.ch-title").innerText()) ===
          "The buoy's light is green",
      );
      await w.shot(`standing-${as}`, true, page);
      await (at === "phone" ? line.tap() : line.click());
      check(
        `${as}: and it opens on the whole of it`,
        (await page.getByText(WORDS).first().isVisible()) &&
          (await page.getByText(BRIEF).isVisible()),
      );
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${as}: the page fits`, over <= 0, over);
      await w.shot(`standing-open-${as}`, true, page);
    }
  };
  const endpoint = process.env["PROGRAM_WEBKIT"];
  const safari =
    endpoint === undefined ? undefined : await webkit.connect(endpoint);
  try {
    const context = await (safari ?? w.context.browser())?.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });
    if (context === undefined) throw new Error("no browser for the phone");
    await context.addCookies([
      { name: "githost_session", value: seed.session, url: base },
    ]);
    const phone = await context.newPage();
    phone.setDefaultTimeout(60_000);
    await look(phone, "phone");
    await context.close();
  } finally {
    await safari?.close();
  }
  w.page.setDefaultTimeout(60_000);
  await w.page.setViewportSize({ width: 1440, height: 900 });
  await look(w.page, "desk");
}
