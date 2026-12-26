// Somebody whose own agent asks them to look at its pull request is told what to do in one line, has one main button,
// and can say what to change from beside it (githost#1038).
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-look-then-merge.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 15;
const AGENT = "tide-tables";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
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
  const everywhere = async (name: string, on?: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        if (on === undefined)
          await shot(`${name}-${String(width)}-${colorScheme}`, true);
        else {
          await page.locator(on).first().scrollIntoViewIfNeeded();
          await shot(`${name}-${String(width)}-${colorScheme}`);
        }
      }
  };
  // At once, though githost may still be working out whether it merges.
  await page.goto(at);
  const next = page.locator(".next-line");
  const line = (await next.innerText()).replace(/\s+/g, " ");
  check(
    "the line says what they can do, in order",
    line.includes(
      "If it's right, merge it. If it isn't, say what to change.",
    ) && line.includes("Look at what changed"),
    line,
  );
  check("and nothing of reviews", !/review/i.test(line), line);
  const box = page.locator("#merge");
  await box.locator(".btn-merge").waitFor();
  check(
    "one main button, with Request changes beside it",
    (await box.locator(".btn-merge").count()) === 1 &&
      (await box.locator("[data-request-changes]").isVisible()),
  );
  check(
    "Approve is a press away",
    !(await page.locator('#review input[value="APPROVE"]').isVisible()),
  );
  const how = box.locator(".mb-how > summary");
  const lands = await how.innerText();
  check("what merging does is one line", /^\S.*\. Change…$/.test(lands), lands);
  check(
    "the ways to merge are folded",
    !(await box.locator('input[name="method"]').first().isVisible()),
  );
  await everywhere("asked");

  await how.click();
  await box.locator('input[value="squash"]').check();
  check(
    "the line follows the way chosen",
    (await how.innerText()).startsWith("Lands as one commit."),
    await how.innerText(),
  );
  await everywhere("ways", "#merge .mb-how");

  await box.locator("[data-request-changes]").click();
  check(
    "Request changes opens the answer, chosen",
    await page.locator('#review input[value="REQUEST_CHANGES"]').isChecked(),
  );
  check(
    "with the words to type next",
    await page.evaluate<boolean>(
      "document.activeElement?.matches('#review textarea[name=body]') === true",
    ),
  );
  const beside = page.locator("#review .rf-note-l").first();
  check(
    "the box says its words are needed",
    /required, to say what to change/.test(await beside.innerText()) &&
      !/optional/.test(await beside.innerText()),
    await beside.innerText(),
  );
  await everywhere("changes", "#review textarea[name=body]");

  await page.goto(`${at}/files`);
  const files = (await next.innerText()).replace(/\s+/g, " ");
  check("the changes say it too", files.includes("merge it."), files);
  await everywhere("files", ".next-line");
  // Read to the end, the same two answers wait there.
  const end = page.locator(".answers");
  check(
    "the end of the changes offers the same two answers",
    /If it's right, merge it\. If it isn't, say what to change\.\s+Merge…\s+Request changes/.test(
      await end.innerText(),
    ),
    await end.innerText(),
  );
  check(
    "and Approve is a press away there too",
    !(await page.locator('#review input[value="APPROVE"]').isVisible()),
  );
  await everywhere("end-of-files", ".answers");
  await end.locator("[data-request-changes]").click();
  check(
    "Request changes opens the answer there, chosen",
    await page.locator('#review input[value="REQUEST_CHANGES"]').isChecked(),
  );
  await everywhere("end-changes", "#review textarea[name=body]");
  await page.goto(`${at}/files`);
  await end.locator('a[href$="#merge"]').click();
  await page.waitForURL(/#merge$/);

  await page.locator("#merge .btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();
  const reviewers = await page
    .locator("[data-live-part=reviewers]")
    .textContent();
  check(
    "whoever merged it merged it",
    reviewers?.includes("merged it") === true &&
      !reviewers.includes("didn't review"),
    reviewers,
  );
  await everywhere("merged", ".merge-box.merged");

  // Where it changes one web page, the page itself is what they look at first; with two, each has its own link.
  const web = async (
    branch: string,
    title: string,
    paths: readonly string[],
  ): Promise<string> => {
    const token = await sessionToken(team, AGENT);
    await tool(team, token, "commit_files", {
      repo: "harbor/host",
      branch,
      from: "main",
      message: title,
      edits: paths.map((path) => ({
        path,
        base: null,
        content: `<!doctype html><title>Tides</title><h1>${path}</h1><p>High water at noon.</p>\n`,
      })),
    });
    const made = await tool(team, token, "open_pull_request", {
      repo: "harbor/host",
      head: branch,
      base: "main",
      title,
      body: "High water, on a page to print.",
      reviewers: ["mara"],
    });
    return `${base}/harbor/host/pull/${String(made["number"])}/files`;
  };
  const one = await web("agents/tide-page", "A page of high water", [
    "high-water.html",
    "high-water-notes.md",
  ]);
  await page.goto(one);
  const see = next.getByRole("link", { name: "See the page with its changes" });
  const says = (await next.innerText()).replace(/\s+/g, " ");
  check(
    "one web page: the line leads to it, names the other file, and still says what to do",
    (await see.count()) === 1 &&
      says.includes(
        "See the page with its changes, and look at the other file that changed.",
      ) &&
      says.includes(
        "If it's right, merge it. If it isn't, say what to change.",
      ),
    says,
  );
  await everywhere("one-page", ".next-line");
  await page.setViewportSize({ width: 390, height: 844 });
  await see.click();
  const heading = page.frameLocator("iframe").locator("h1");
  await heading.waitFor();
  check(
    "it runs, with its changes",
    (await heading.innerText()) === "high-water.html",
    await heading.innerText(),
  );
  const strip = (await page.locator(".rp-who").innerText()).replace(
    /\s+/g,
    " ",
  );
  check(
    "the line over it says which pull request it's from",
    /^Not a githost page With pull request #\d+'s changes, not in harbor\/host until merged\. Put here by /.test(
      strip,
    ),
    strip,
  );
  await shot("one-page-running");
  await page.locator("[data-back]").click();
  await page.waitForURL(/\/files$/);
  check("its arrow comes back to the changes", page.url() === one, page.url());

  await page.goto(
    await web("agents/tide-page-alone", "Only a page of high water", [
      "high-water-alone.html",
    ]),
  );
  const alone = (await next.innerText()).replace(/\s+/g, " ");
  check(
    "a page alone: nothing else to look at",
    alone.includes("See the page with its changes. If it's right, merge it."),
    alone,
  );

  await page.goto(
    await web("agents/tide-pages", "Two pages of high water", [
      "high-water-a.html",
      "high-water-b.html",
    ]),
  );
  const both = (await next.innerText()).replace(/\s+/g, " ");
  check(
    "two web pages: the line is as it was, and each has its link",
    both.includes("Look at what changed.") &&
      (await see.count()) === 0 &&
      (await page.getByRole("link", { name: /^See the page, / }).count()) === 2,
    both,
  );
}
