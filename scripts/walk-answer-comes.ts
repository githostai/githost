// An issue and a pull request left open show an agent's answer as it comes (githost#1007): that it read what was
// asked, then what it wrote, at the end of the conversation, with what somebody's writing left as it was.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-answer-comes.ts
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
  const token = await sessionToken(team, AGENT);
  const held = page.locator(".live-held button");
  const scrolled = async (): Promise<number> =>
    await page.evaluate<number>("scrollY");
  const answer = async (number: number, markdown: string): Promise<unknown> =>
    await tool(team, token, "comment", {
      repo: "harbor/host",
      number,
      markdown,
    });
  const folder = mkdtempSync(join(tmpdir(), "answer-comes-"));
  for (const [kind, number] of [
    ["issues", seed.issues["floor"]],
    ["pull", Object.values(seed.pulls)[0]],
  ] as const) {
    if (number === undefined) throw new Error(`no ${kind}`);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/harbor/host/${kind}/${String(number)}`);
    await page
      .locator("#comment-body")
      .fill(`@harbor/${AGENT} Which week is this for?`);
    await page.locator('.composer button[value="comment"]').click();
    const mine = page
      .locator("article.comment")
      .filter({ hasText: "Which week is this for?" });
    await mine.locator(".heard-not").waitFor();
    await page.waitForTimeout(2_000);
    await shot(`${kind}-1-asked`);
    // What it's sent is taken in as it comes, as githost's plugin does.
    const heard = { it: false };
    const hears = listen(team, folder, AGENT, () => heard.it);
    await mine.locator(".heard-yes").waitFor();
    heard.it = true;
    check(
      `${kind}: it says the agent read it, and no longer that it hasn't`,
      (await mine.locator(".heard-not").count()) === 0,
      await mine.locator(".comment-heard").innerText(),
    );
    // Answered while they write the next thing.
    const box = page.locator("#comment-body");
    await box.click();
    await box.pressSequentially("And could you");
    const top = (await box.boundingBox())?.y;
    await answer(number, "This week: Monday to Sunday.");
    const first = page
      .locator("article.comment")
      .filter({ hasText: "This week: Monday to Sunday." });
    await first.waitFor();
    check(
      `${kind}: what they write is kept, where it was`,
      (await box.inputValue()) === "And could you" &&
        Math.abs(((await box.boundingBox())?.y ?? 0) - (top ?? 0)) < 2,
      { top, now: await box.boundingBox() },
    );
    check(`${kind}: nothing is over the box`, !(await held.isVisible()));
    await shot(`${kind}-2-answered`);
    // Answered while they read further up.
    await box.fill("");
    await box.blur();
    await page.evaluate("scrollTo(0, 0)");
    await page.waitForTimeout(500);
    const y = await scrolled();
    await answer(number, "Next week's is made on Sunday.");
    await held.waitFor();
    check(
      `${kind}: further up, a button says who wrote`,
      (await held.innerText()) === `${AGENT} commented`,
      await held.innerText(),
    );
    check(`${kind}: and the page stays where it was`, (await scrolled()) === y);
    await shot(`${kind}-3-further-up`);
    await held.click();
    await held.waitFor({ state: "hidden" });
    await page.waitForTimeout(400);
    const second = page
      .locator("article.comment")
      .filter({ hasText: "Next week's is made on Sunday." });
    const led = await second.boundingBox();
    check(
      `${kind}: it leads there`,
      led !== null && led.y >= 0 && led.y + led.height <= 844,
      led,
    );
    await shot(`${kind}-4-led-there`);
    check(`${kind}: each is there once`, (await first.count()) === 1);
    await page.waitForTimeout(12_000);
    check(
      `${kind}: and still once`,
      (await first.count()) === 1 && (await second.count()) === 1,
    );
    const inbox = await page.request.get(`${base}/notifications`);
    check(
      `${kind}: seen here, it isn't news in Notifications`,
      !(await inbox.text()).includes("Next week's is made on Sunday."),
    );
    await hears;
    if (kind === "issues") {
      await tool(team, token, "update_issue", {
        repo: "harbor/host",
        number,
        state: "closed",
      }).then(
        async () => {
          await page
            .locator(".issue-header")
            .filter({ hasText: "Closed" })
            .waitFor();
          check("closed by the agent, the page says so", true);
        },
        (e: unknown) => {
          check("the agent closes it", false, String(e));
        },
      );
      await shot("issues-5-closed", true);
    }
  }
}
