// What people send while a repository doesn't answer (githost#787): a comment, a comment on a line, a reply, a review and a
// new issue, each posted once when it answers again, though the page sent it more than once and the first try was
// still on its way; a message to an agent, the same; a comment added to a pending review, that review, and a comment from a Project's panel, the same;
// one that's stopped, which never comes; words changed after they were
// posted; and a merge pressed twice, which merges once.
//   GITHOST_SILENCE=<a file to write> node scripts/look.ts --walk scripts/walk-send-once.ts
import { writeFileSync } from "node:fs";
import type { Walk } from "./look.ts";

export const minutes = 25;

const REPO = "harbor/host";

export default async function walk(w: Walk): Promise<void> {
  const { base, check, page, seed, shot } = w;
  const file = process.env.GITHOST_SILENCE;
  if (file === undefined || file === "")
    throw new Error("start this with GITHOST_SILENCE=<a file to write>");
  const silence = (...who: string[]): void => {
    writeFileSync(file, JSON.stringify(who));
  };
  silence();
  const api = async <T>(path: string, body?: unknown): Promise<T> =>
    (await (
      await fetch(`${base}/api/v3/repos/${REPO}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${seed.token}`,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    ).json()) as T;
  type Said = { readonly body: string };
  const repo = `RepoDomain r${String((await api<{ id: number }>("")).id)}`;
  const { number } = await api<{ number: number }>("/issues", {
    title: "Said once",
  });
  const issue = `${base}/${REPO}/issues/${String(number)}`;
  const pull = seed.pulls["listing"];
  if (pull === undefined) throw new Error("no pull request to comment on");
  const pullPage = `${base}/${REPO}/pull/${String(pull)}`;
  const count = async (path: string, words: string): Promise<number> =>
    (await api<Said[]>(path)).filter((c) => c.body.includes(words)).length;
  const four = async (name: string): Promise<void> => {
    for (const [width, colorScheme] of [
      [1440, "light"],
      [390, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await shot(`${name}-${String(width)}-${colorScheme}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const unsure = page.locator("[data-unsure]");
  /** Presses `name` with the repository silent, sees the page say it can't tell, then lets it answer. */
  const lost = async (name: string, how: string): Promise<void> => {
    silence(repo);
    const from = Date.now();
    await page.getByRole("button", { name, exact: true }).last().click();
    await unsure.waitFor({ timeout: 40_000 });
    const s = (Date.now() - from) / 1000;
    console.log(
      `SAID ${how}: after ${s.toFixed(1)} s: ${await page.locator("main").innerText()}`,
    );
    check(`${how}: said within 15 s`, s < 15, s);
  };
  const comes = async (how: string): Promise<void> => {
    silence();
    const from = Date.now();
    await page.waitForURL(/done=/, { timeout: 120_000 });
    console.log(
      `SAID ${how}: by itself ${String(Math.round((Date.now() - from) / 1000))} s after it answered, at ${page.url()}`,
    );
  };

  await page.goto(issue);
  await page.fill("#comment-body", "Once, please.");
  await lost("Comment", "a comment");
  await four("comment-unsure");
  await comes("a comment");
  check(
    "a comment is there once",
    (await count(`/issues/${String(number)}/comments`, "Once, please.")) === 1,
  );
  check(
    "and its box is empty",
    (await page.inputValue("#comment-body")) === "",
  );

  // A message to an agent whose inbox doesn't answer: left, its words are back in the box, and it goes once.
  const lead = `${base}/agents/harbor/lead`;
  const { id: leadId } = (await (
    await fetch(`${base}/api/v3/users/harbor%2Flead`, {
      headers: { authorization: `Bearer ${seed.token}` },
    })
  ).json()) as { id: number };
  const words = "Which pier is open on Sunday?";
  await page.goto(lead);
  await page.fill("#write-text", words);
  const box = page.locator('[data-write-form] input[name="sent_id"]');
  const leadSend = await box.inputValue();
  silence(`InboxDomain i${String(leadId)}`);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await unsure.waitFor({ timeout: 40_000 });
  const messageSaid = await page.locator("main").innerText();
  console.log(`SAID a message: ${messageSaid}`);
  check(
    "a message: it says sent, not posted, and that the words stay in the box",
    /whether this was sent/.test(messageSaid) &&
      /stay in the box/.test(messageSaid) &&
      !/post/i.test(messageSaid),
  );
  await four("message-unsure");
  silence();
  await page.goto(lead);
  check(
    "left, the words are back in the box, with their id",
    (await page.inputValue("#write-text")) === words &&
      (await box.inputValue()) === leadSend,
    await page.inputValue("#write-text"),
  );
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForURL(/done=/, { timeout: 60_000 });
  check(
    "and gone from it once sent",
    (await page.inputValue("#write-text")) === "",
  );
  await page.goto(`${lead}/messages`);
  const arrived = await page
    .locator("main")
    .getByText(words, { exact: true })
    .count();
  check("the message is there once", arrived === 1, arrived);
  await page.goto(issue);

  // Stopped while the first try is still on its way.
  await page.fill("#comment-body", "Never mind.");
  await lost("Comment", "one that's stopped");
  await page.getByRole("button", { name: "Don't post it" }).click();
  await page
    .getByRole("heading", { name: "Checking whether this was posted" })
    .waitFor({ timeout: 40_000 });
  await four("stopping");
  silence();
  await page
    .locator("h1", { hasText: "Not posted" })
    .or(page.getByText("This had already been posted."))
    .first()
    .waitFor({ timeout: 120_000 });
  const never = /Not posted/.test(await page.locator("h1").first().innerText());
  await page.waitForTimeout(3_000);
  const there = await count(
    `/issues/${String(number)}/comments`,
    "Never mind.",
  );
  console.log(
    `SAID stopped: not posted ${String(never)}, there ${String(there)}`,
  );
  check(
    "what it says of the one that was stopped is so",
    there === (never ? 0 : 1),
  );

  // Left, and sent from its box instead; then the words changed after they were posted.
  await page.goto(issue);
  await page.fill("#comment-body", "Tuesday.");
  await lost("Comment", "one whose words change");
  silence();
  await page.waitForTimeout(2_000);
  await page.goto(issue);
  check(
    "the words are still in the box",
    (await page.inputValue("#comment-body")) === "Tuesday.",
    await page.inputValue("#comment-body"),
  );
  const id = page.locator('form:has(#comment-body) input[name="sent_id"]');
  const used = await id.inputValue();
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.waitForURL(/done=/);
  check(
    "sent from there, it's there once",
    (await count(`/issues/${String(number)}/comments`, "Tuesday.")) === 1,
  );
  // The same send with other words, as from a tab whose answer never came.
  await page.goto(issue);
  await page.fill("#comment-body", "Wednesday.");
  await id.evaluate((field, was) => {
    Reflect.set(field, "value", was);
  }, used);
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page
    .getByRole("heading", { name: "Already posted" })
    .waitFor({ timeout: 40_000 });
  await four("already-posted");
  await page.getByRole("button", { name: "Replace what was posted" }).click();
  await page.waitForURL(/done=/);
  const all = await api<Said[]>(`/issues/${String(number)}/comments`);
  check(
    "the new words replaced the old",
    all.some((c) => c.body === "Wednesday.") &&
      !all.some((c) => c.body === "Tuesday."),
    all.map((c) => c.body),
  );

  // On a line, then a reply to it.
  await page.goto(`${pullPage}/files`);
  const line = await page
    .locator('a[href*="comment="], a[href*="line="]')
    .first()
    .getAttribute("href");
  await page.goto(new URL(line ?? "", page.url()).href);
  await page.locator(".line-form textarea").fill("Is this line needed?");
  await lost("Add single comment", "a comment on a line");
  await comes("a comment on a line");
  const on = `/pulls/${String(pull)}/comments`;
  check("it's there once", (await count(on, "Is this line needed?")) === 1);
  await page.goto(pullPage);
  const thread = page.locator(".thread", { hasText: "Is this line needed?" });
  const reply = thread.locator('form:has(input[value="reply"])');
  await thread.locator("details > summary").last().click();
  await reply.locator("textarea").fill("It is.");
  silence(repo);
  await reply.getByRole("button", { name: "Reply" }).click();
  await unsure.waitFor({ timeout: 40_000 });
  await comes("a reply");
  check("a reply is there once", (await count(on, "It is.")) === 1);

  // Into a pending review, which the first comment starts; then the review itself.
  type Drafts = { readonly state: string };
  const mine = async (): Promise<number> =>
    (await api<Drafts[]>(`/pulls/${String(pull)}/reviews`)).filter(
      (r) => r.state === "PENDING",
    ).length;
  const drafted = async (nth: number, words: string): Promise<void> => {
    await page.goto(`${pullPage}/files`);
    const href = await page
      .locator('a[href*="?line="], a[href*="&line="]')
      .nth(nth)
      .getAttribute("href");
    await page.goto(new URL(href ?? "", page.url()).href);
    await page.locator(".line-form textarea").fill(words);
  };
  await drafted(1, "Say why.");
  await lost("Start a review", "a comment that starts a review");
  await four("draft-unsure");
  await comes("a comment that starts a review");
  await four("draft-added");
  await drafted(2, "And here.");
  await lost("Add review comment", "a comment added to a review");
  await comes("a comment added to a review");
  check("one review is pending", (await mine()) === 1, await mine());
  await page.goto(pullPage);
  const finishing = page.locator(".review-form form.rf-form").first();
  const waits = await page
    .locator(".review-form .rf-pending", { hasText: "pending comments" })
    .first()
    .innerText();
  check("each is in it once", waits.startsWith("2 pending comments"), waits);
  await finishing
    .locator('input[name="event"][value="COMMENT"]')
    .check({ force: true });
  await finishing.locator('textarea[name="body"]').fill("Two small things.");
  silence(repo);
  await finishing.locator("button.rf-send").click();
  await unsure.waitFor({ timeout: 40_000 });
  await four("pending-review-unsure");
  await comes("a pending review");
  for (const words of ["Say why.", "And here."])
    check(
      `"${words}" is posted once`,
      (await count(on, words)) === 1,
      await count(on, words),
    );
  check(
    "the review is there once, and none is pending",
    (await count(`/pulls/${String(pull)}/reviews`, "Two small things.")) ===
      1 && (await mine()) === 0,
  );

  // From a Project's panel, whose page isn't the issue's.
  const project = async <T>(path: string, body: unknown): Promise<T> => {
    const r = await fetch(`${base}/api/v3/orgs/harbor/projectsV2${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const said = await r.text();
    if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${said}`);
    return JSON.parse(said) as T;
  };
  await page.goto(`${base}/orgs/harbor/projects`);
  await page.locator("summary", { hasText: "New project" }).first().click();
  await page.fill("#np-title", "Sent once");
  await page
    .locator('input[name="layout"][value="table"]')
    .check({ force: true });
  await page.getByRole("button", { name: "Create project" }).click();
  await page.waitForURL(/projects\/\d+/);
  const board = new URL(page.url()).pathname.replace(/\/views\/.*$/, "");
  const item = await project<{ id: number }>(
    `/${String(board.split("/").pop())}/items`,
    { type: "Issue", owner: "harbor", repo: "host", number },
  );
  const panel = `${base}${board}/views/1?pane=issue&itemId=${String(item.id)}`;
  await page.goto(panel);
  await page.fill("#pj-pane-comment", "From the panel.");
  await lost("Comment", "a comment from a Project's panel");
  await four("panel-unsure");
  await comes("a comment from a Project's panel");
  check(
    "it's there once, and the panel is open again",
    (await count(`/issues/${String(number)}/comments`, "From the panel.")) ===
      1 && page.url().includes("pane=issue"),
    page.url(),
  );
  await page.fill("#pj-pane-comment", "Not from the panel.");
  await lost("Comment", "one from the panel that's stopped");
  silence();
  await page.getByRole("button", { name: "Don't post it" }).click();
  await page
    .locator("h1", { hasText: "Not posted" })
    .or(page.getByText("This had already been posted."))
    .first()
    .waitFor({ timeout: 120_000 });
  const none = /Not posted/.test(await page.locator("h1").first().innerText());
  check(
    "what it says of that one is so",
    (await count(
      `/issues/${String(number)}/comments`,
      "Not from the panel.",
    )) === (none ? 0 : 1),
    none,
  );

  // A review with no words.
  const reviews = `/pulls/${String(pull)}/reviews`;
  const before = (await api<unknown[]>(reviews)).length;
  await page.goto(pullPage);
  await page
    .locator('input[name="event"][value="APPROVE"]')
    .first()
    .check({ force: true });
  await lost("Approve", "an approval with no words");
  await four("approval-unsure");
  await comes("an approval with no words");
  check(
    "it's there once",
    (await api<unknown[]>(reviews)).length === before + 1,
  );

  await page.goto(`${base}/${REPO}/issues/new`);
  if ((await page.locator("form.new-issue").count()) === 0)
    await page.goto(`${base}/${REPO}/issues/new?blank=1`);
  await page.locator('input[name="title"]').fill("Opened once");
  await page.locator('textarea[name="body"]').fill("While nothing answered.");
  silence(repo);
  await page.locator("form.new-issue button.btn-primary").last().click();
  await unsure.waitFor({ timeout: 40_000 });
  silence();
  await page.waitForURL(/\/issues\/\d+/, { timeout: 120_000 });
  const open = await api<{ title: string }[]>("/issues?per_page=50");
  check(
    "a new issue is opened once",
    open.filter((i) => i.title === "Opened once").length === 1,
  );

  // A merge, pressed again while nothing had answered the first.
  type Pull = {
    readonly merged: boolean;
    readonly base: { readonly ref: string };
  };
  const { base: into } = await api<Pull>(`/pulls/${String(pull)}`);
  const merges = async (): Promise<number> =>
    (
      await api<{ readonly type: string }[]>(
        `/activity?ref=refs/heads/${into.ref}&per_page=100`,
      )
    ).length;
  // In two tabs: a page can't be read or pressed again by a script while its form waits for an answer.
  const other = await page.context().newPage();
  const tabs = [page, other];
  for (const tab of tabs) await tab.goto(pullPage);
  const pushes = await merges();
  silence(repo);
  for (const tab of tabs) {
    await tab.locator("button.btn-merge").click({ noWaitAfter: true });
    await page.waitForTimeout(5_000);
  }
  silence();
  const told: string[] = [];
  for (const tab of tabs) {
    await tab.waitForURL(/(?:done|failed)=/, { timeout: 120_000 });
    const { searchParams } = new URL(tab.url());
    told.push(
      searchParams.get("done") ??
        `failed: ${String(searchParams.get("failed"))}`,
    );
  }
  check(
    "both are told it's merged, and one of them that it already was",
    told.every((t) => /merged into/i.test(t) && !t.startsWith("failed")) &&
      told.filter((t) => t.includes("already merged")).length === 1,
    told,
  );
  for (const [i, tab] of tabs.entries()) {
    const box = (await tab.locator("#merge").innerText()).replace(/\s+/g, " ");
    check(
      `tab ${String(i + 1)} shows it merged, and no refusal`,
      box.startsWith("Merged ") && !box.includes("Not done"),
      box,
    );
  }
  await other.close();
  await four("merged-twice-pressed");
  check(
    "a merge pressed twice merges",
    (await api<Pull>(`/pulls/${String(pull)}`)).merged,
  );
  const moved = (await merges()) - pushes;
  check("and its branch moved once", moved === 1, moved);

  // Merged by somebody else while this page was open, then pressed here: the box itself says who merged it and as what,
  // so the answer in the address isn't repeated above it.
  const write = async (
    method: string,
    path: string,
    body: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(`${base}/api/v3/repos/${REPO}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const said = await r.text();
    if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${said}`);
    return JSON.parse(said) as Record<string, unknown>;
  };
  const tip = await api<{ readonly object: { readonly sha: string } }>(
    `/git/ref/heads/${into.ref}`,
  );
  await write("POST", "/git/refs", {
    ref: "refs/heads/already",
    sha: tip.object.sha,
  });
  await write("PUT", "/contents/already.txt", {
    message: "Add already.txt",
    content: Buffer.from("already\n").toString("base64"),
    branch: "already",
  });
  const second = Number(
    (
      await write("POST", "/pulls", {
        title: "Merged while you looked",
        head: "already",
        base: into.ref,
      })
    )["number"],
  );
  await page.goto(`${base}/${REPO}/pull/${String(second)}`);
  const press = page.locator("#merge form[method=post] button[type=submit]", {
    hasText: /merge/i,
  });
  await press.first().waitFor();
  await write("PUT", `/pulls/${String(second)}/merge`, {});
  await press.first().click();
  await page.waitForURL(/(?:done|failed)=/, { timeout: 60_000 });
  const inBox = async (): Promise<string> =>
    (await page.locator("#merge").innerText()).replace(/\s+/g, " ");
  const first = await inBox();
  check(
    "merged by somebody else first: the box says it's merged and by whom, and nothing was refused",
    /^Merged .* merged this into /.test(first) && !first.includes("Not done"),
    first,
  );
  check(
    "and that sentence has the focus, as after a merge",
    (await page.evaluate(
      `document.activeElement?.matches("#merge .mb-merged") === true`,
    )) === true,
  );
  await four("merged-already");
}
