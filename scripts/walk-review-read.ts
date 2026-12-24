// A review of an agent's pull request says under it whether the agent has read it, and changes as the agent does
// (githost#1028): one with words, and one that's only its verdict.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-review-read.ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Walk } from "./look.ts";
import { listen, sessionToken, tool, type Team } from "./play-agent.ts";

const AGENT = "tide-tables";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(90_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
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
      reviewers: ["mara"],
    },
  );
  const at = `${base}/harbor/host/pull/${String(opened["number"])}`;
  const pictures = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(500);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await page.locator(".comment-heard").last().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  const folder = mkdtempSync(join(tmpdir(), "review-read-"));
  await page.goto(at);
  for (const [name, verdict, words] of [
    ["changes", "REQUEST_CHANGES", "Say the zone beside the first time."],
    ["approved", "APPROVE", ""],
  ] as const) {
    const form = page.locator("form.review-form").first();
    await form.locator(`input[name="event"][value="${verdict}"]`).check();
    if (words !== "") await form.locator("textarea").first().fill(words);
    await form.locator('button[type="submit"]').last().click();
    const review = page
      .locator('article.comment[id^="pullrequestreview-"]')
      .last();
    await review.locator(".heard-not").waitFor();
    const said = async (): Promise<string> =>
      (await review.locator(".comment-heard").innerText()).replace(/\s+/g, " ");
    await page.waitForTimeout(2_000);
    check(
      `${name}: it says the agent hasn't read it`,
      (await said()).includes("tide-tables hasn't read it yet"),
      await said(),
    );
    await pictures(`${name}-1-unread`);
    const heard = { it: false };
    const hears = listen(team, folder, AGENT, () => heard.it);
    await review.locator(".heard-yes").waitFor();
    heard.it = true;
    check(
      `${name}: then that it did, without the page being opened again`,
      (await said()).includes("tide-tables read it") &&
        (await review.locator(".heard-not").count()) === 0,
      await said(),
    );
    await pictures(`${name}-2-read`);
    await hears;
  }
  // Merged while somebody else was still asked: nobody waits for their review any more (program#489).
  const api = async (method: string, path: string, body: unknown) => {
    const r = await fetch(`${base}/api/v3/repos/harbor/host/pulls/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok)
      throw new Error(`${path}: ${String(r.status)} ${await r.text()}`);
  };
  const n = String(opened["number"]);
  await api("POST", `${n}/requested_reviewers`, { reviewers: ["harbor/lead"] });
  const reviewers = page.locator('[aria-labelledby="side-reviewers"]');
  await page.goto(at);
  check(
    "open, it waits for the lead's review",
    (await reviewers.innerText()).includes("review requested"),
    await reviewers.innerText(),
  );
  await api("PUT", `${n}/merge`, {});
  await page.goto(at);
  const names = await reviewers.innerText();
  check(
    "merged, it waits for nobody's",
    names.includes("didn't review") &&
      names.includes("approved") &&
      !names.includes("requested"),
    names,
  );
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await reviewers.scrollIntoViewIfNeeded();
    await shot(`merged-${String(width)}`);
  }
}
