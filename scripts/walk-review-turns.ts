// `node scripts/look.ts --walk scripts/walk-review-turns.ts`: a pull request that's back with whoever asked for changes
// says how they were answered, in words alone or with commits, and Review opens its conversation (githost#157).
// Made-up words only.
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

const REPO = "harbor/slips";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const send = async <T>(
    method: string,
    path: string,
    body?: unknown,
    token = seed.token,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  const lead = seed.agents["harbor/lead"];
  await send("POST", "/orgs/harbor/repos", {
    name: "slips",
    private: true,
    auto_init: true,
  });
  await send(
    "PUT",
    `/repos/${REPO}/collaborators/${encodeURIComponent("harbor/lead")}`,
    { permission: "push" },
  );
  const main = await send<{ object: { sha: string } }>(
    "GET",
    `/repos/${REPO}/git/ref/heads/main`,
  );
  await send(
    "POST",
    `/repos/${REPO}/git/refs`,
    { ref: "refs/heads/rope", sha: main.object.sha },
    lead,
  );
  const put = (path: string) =>
    send(
      "PUT",
      `/repos/${REPO}/contents/${path}`,
      {
        message: `Add ${path}`,
        content: Buffer.from("Ten fathoms.\n").toString("base64"),
        branch: "rope",
      },
      lead,
    );
  await put("rope.md");
  const pull = await send<{ number: number }>(
    "POST",
    `/repos/${REPO}/pulls`,
    {
      title: "New rope for the south slip",
      // Something to do first, which the box mustn't ask for while it isn't their turn.
      body: "The old one has frayed.\n\n## Before you merge\n\n- [ ] Pull on it\n",
      head: "rope",
      base: "main",
    },
    lead,
  );
  const its = `/repos/${REPO}/pulls/${String(pull.number)}`;
  const at = `/${REPO}/pull/${String(pull.number)}`;
  await send(
    "POST",
    `${its}/requested_reviewers`,
    { reviewers: ["mara"] },
    lead,
  );

  // Asked for a review, its one button on Home leads to what the change is for.
  const review = page
    .locator(`a[href^="${at}"]`, { hasText: "Review" })
    .first();
  for (let i = 0; i < 15; i++) {
    await page.goto(`${base}/notifications`);
    if ((await review.count()) > 0) break;
    await page.waitForTimeout(2000);
  }
  await review.click();
  await page.waitForLoadState();
  check(
    "Review opens the conversation",
    new URL(page.url()).pathname === at,
    page.url(),
  );
  check(
    "which says what the change is for",
    (await page.locator("main").innerText()).includes("The old one has frayed"),
  );

  await send("POST", `${its}/reviews`, {
    event: "REQUEST_CHANGES",
    body: "Please splice it, not knot it.",
  });
  const said = async (name: string, words: string) => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + at);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    const text = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    check(`${name}: it says so`, text.includes(words), text.slice(0, 400));
  };
  // The merge box, further down, says the same as the top of the page (githost#1038).
  const box = async (name: string, words: string, tone: string) => {
    await page.goto(base + at);
    const merge = page.locator("#merge");
    const text = (await merge.innerText()).replace(/\s+/g, " ");
    check(`${name}: the merge box says so`, text.includes(words), text);
    check(
      `${name}: in its color`,
      (await merge.getAttribute("class"))?.includes(tone) === true,
    );
    // The mark beside it, on a wide screen.
    const mark = await page
      .locator(".station-icon")
      .first()
      .getAttribute("class");
    check(
      `${name}: and the mark beside it says no only while it's turned down`,
      mark?.includes("tone-danger") === name.startsWith("asked"),
      mark,
    );
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await merge.scrollIntoViewIfNeeded();
        await shot(`${name}-box-${String(width)}-${colorScheme}`);
      }
  };
  const ruled = (count: number | null) =>
    send("PUT", `/repos/${REPO}/branches/main/protection`, {
      required_status_checks: null,
      enforce_admins: true,
      required_pull_request_reviews:
        count === null ? null : { required_approving_review_count: count },
      restrictions: null,
    });
  await box("asked", "Changes requested", "mb-wait");
  await ruled(1);
  await box("asked-ruled", "Merging waits for new commits", "mb-bad");
  await put("splice.md");
  // Pushed before it had read what was asked: what's new can't be the answer.
  await said(
    "unread",
    "lead has pushed, but hasn't read what you asked for yet. lead still gets your request, so you needn't ask again.",
  );
  await ruled(null);
  await box(
    "unread",
    "lead has pushed, but hasn't read what you asked for yet lead still gets your request, so you needn't ask again. See what's new meanwhile.",
    "mb-idle",
  );
  check(
    "Merge is there, and doesn't stand out",
    (await page.locator("#merge .btn-merge").count()) === 0 &&
      (await page
        .locator("#merge button", { hasText: "Merge into main" })
        .count()) === 1,
  );
  // With the page left open, it looks at the pull request itself, which is hearing what was said there (githost#1065).
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  await tool(team, await sessionToken(team, "lead"), "issue", {
    repo: REPO,
    number: pull.number,
  });
  // Its color stays quiet: no check and nobody else has said yes to it here (githost#1099).
  await page.locator("#merge .btn-merge").waitFor();
  check(
    "once lead has read it, the open page says it's their turn",
    (await page.locator("#merge .mb-title").innerText()).includes(
      "lead has pushed since you asked for changes",
    ) &&
      (await page.locator("main").innerText()).includes(
        "lead has pushed since you asked for changes. If it's right",
      ),
    await page.locator("#merge").innerText(),
  );
  await ruled(1);
  await said("pushed", "lead has pushed since you asked for changes.");
  await box(
    "pushed-ruled",
    "New commits since you asked for changes Merging waits for you to review it again.",
    "mb-wait",
  );
  await ruled(null);
  await box(
    "pushed",
    "lead has pushed since you asked for changes See what's new. If it's right, merge it. If it isn't, say what to change.",
    "mb-idle",
  );
  check(
    "beside their name, it isn't said as if it stood",
    /asked for changes earlier/.test(
      await page.locator("[data-live-part=reviewers]").innerText(),
    ),
  );
  check(
    "Merge is the button that stands out",
    (await page.locator("#merge .btn-merge").count()) === 1,
  );
  const news = page.locator("#merge a", { hasText: "See what's new" });
  check(
    "and leads to what's new",
    (await news.getAttribute("href"))?.includes("/compare?") === true,
    await news.getAttribute("href"),
  );
  await send("POST", `${its}/reviews`, {
    event: "REQUEST_CHANGES",
    body: "Still a knot.",
  });
  const reply = await send<{ id: number }>(
    "POST",
    `/repos/${REPO}/issues/${String(pull.number)}/comments`,
    { body: "A knot is quicker to redo at sea. Is that all right?" },
    lead,
  );
  // Enough after it that the reply is well down the page.
  for (let i = 0; i < 6; i++)
    await send(
      "POST",
      `/repos/${REPO}/issues/${String(pull.number)}/comments`,
      { body: `Rope ${String(i + 1)} is measured.` },
      lead,
    );
  await said(
    "words",
    "lead replied about the changes you asked for, and has pushed nothing new.",
  );
  await page.getByRole("link", { name: "lead replied" }).click();
  await page.waitForTimeout(500);
  const top = await page.evaluate<number>(
    `document.getElementById("issuecomment-${String(reply.id)}").getBoundingClientRect().top`,
  );
  check("its link shows the reply", top > -1 && top < 700, top);
  await shot("reply-shown");
  await put("whipping.md");
  await said(
    "both",
    "lead replied about the changes you asked for, and has pushed since.",
  );

  // Merged by whoever asked: their request is still said, and no longer reads as if it stood.
  await page.goto(base + at);
  await page.locator("#merge .btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();
  const reviewers = page.locator("[data-live-part=reviewers]");
  const theirs = (await reviewers.innerText()).replace(/\s+/g, " ");
  check(
    "after the merge, it says they asked and then merged it",
    theirs.includes("asked for changes, then merged it"),
    theirs,
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await reviewers.scrollIntoViewIfNeeded();
      await shot(`merged-${String(width)}-${colorScheme}`);
    }
}
