// Somebody pushes halfway through a review (githost#850): the drafts stay on their lines, the one whose line
// changed says it's outdated, another line can still be added, and what's sent is on the right lines.
// Only made-up words.
import type { Walk } from "./look.ts";

const REPO = "harbor/tides";
const FILE = "gauge.md";

interface Line {
  readonly body: string;
  readonly line: number | null;
  readonly original_line: number | null;
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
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
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  const put = async (
    lines: readonly string[],
    branch: string,
    path = FILE,
  ): Promise<string> => {
    const at = await fetch(
      `${base}/api/v3/repos/${REPO}/contents/${path}?ref=${branch}`,
      { headers: { authorization: `Bearer ${seed.token}` } },
    );
    const sha =
      at.status === 200
        ? ((await at.json()) as { sha: string }).sha
        : undefined;
    const made = await send<{ commit: { sha: string } }>(
      "PUT",
      `/repos/${REPO}/contents/${path}`,
      {
        message: `Write ${path}`,
        content: Buffer.from(lines.join("\n") + "\n").toString("base64"),
        branch,
        ...(sha === undefined ? {} : { sha }),
      },
    );
    return made.commit.sha;
  };

  await send("POST", "/orgs/harbor/repos", { name: "tides", private: true });
  const first = await put(["Readings, by station."], "main", "README.md");
  await send("POST", `/repos/${REPO}/git/refs`, {
    ref: "refs/heads/south",
    sha: first,
  });
  const reading = (n: number): string => `Reading ${String(n)} at the gauge.`;
  const written = Array.from({ length: 12 }, (_, i) => reading(i + 1));
  const began = await put(written, "south");
  const { number } = await send<{ number: number }>(
    "POST",
    `/repos/${REPO}/pulls`,
    { title: "Read the south gauge", head: "south", base: "main" },
  );
  const files = `${base}/${REPO}/pull/${String(number)}/files`;
  const box = page.locator("form.line-form textarea[name=body]");
  const draft = async (
    line: number,
    words: string,
    button: string,
  ): Promise<void> => {
    await page.goto(`${files}?line=0:RIGHT:${String(line)}`);
    await box.fill(words);
    await page.getByRole("button", { name: button }).click();
    await page.getByText(/Added to your review|wasn't posted/).waitFor();
  };
  /** The diff's row right above the thread with these words; "above the file" when it's on no line. */
  const under = (words: string): Promise<string> =>
    page.evaluate<string>(
      `(() => { const t = [...document.querySelectorAll(".thread")].find((x) => x.textContent.includes(${JSON.stringify(words)})); if (t === undefined) return "not here"; let r = t.closest("tr")?.previousElementSibling; while (r?.classList.contains("note")) r = r.previousElementSibling; return r?.textContent.replace(/\\s+/g, " ").trim() ?? "above the file"; })()`,
    );
  const looks = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(files);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  await draft(3, "Which gauge is this?", "Start a review");
  await draft(8, "At low water?", "Add review comment");
  await looks("began");
  const moved = page.locator(".rf-moved[data-keep-moved]");
  check("nothing has changed since it began", !(await moved.isVisible()));

  // Halfway through: a line goes in above both, and the first one's line is rewritten.
  const pushed = await put(
    [
      "The south gauge.",
      ...written.map((l, i) => (i === 2 ? "Reading 3, at noon." : l)),
    ],
    "south",
  );
  await page.goto(files);
  // Said on both pages by the page itself: nothing was typed in the form for the browser to have kept.
  const since = `?pull=${String(number)}&onto=main&head=${pushed}&base=${began}`;
  for (const at of [`${base}/${REPO}/pull/${String(number)}`, files]) {
    await page.goto(at);
    const href = (await moved.locator("a").getAttribute("href")) ?? "";
    const words = await moved.innerText();
    check(
      `the review says it's of a newer commit than it began on, at ${new URL(at).pathname}`,
      (await moved.isVisible()) &&
        words.includes(pushed.slice(0, 8)) &&
        href.endsWith(`/compare${since}`),
      { words, href },
    );
  }
  const told = await page.locator(".rf-after").innerText();
  check(
    "mara, reviewing mara's own pull request, reads that the others are told",
    told === "Everyone else subscribed to this pull request is notified.",
    told,
  );
  await moved.locator("a").click();
  await page.waitForURL(/compare/);
  check(
    "See what's new shows the push alone",
    (await page.locator("main").innerText()).includes("Reading 3, at noon."),
  );
  await page.goto(files);
  const eighth = await under("At low water?");
  check(
    "the draft went down with its line",
    eighth.includes(reading(8)),
    eighth,
  );
  const third = await under("Which gauge is this?");
  check(
    "the one whose line changed is above the file",
    third === "above the file",
    third,
  );
  const said = await page
    .locator(".thread", { hasText: "Which gauge is this?" })
    .innerText();
  check(
    "and says it's outdated, and still pending",
    /outdated/.test(await page.locator(".elsewhere").innerText()) &&
      said.includes("Pending"),
    said,
  );

  // The review goes on: a line of the new diff.
  await draft(11, "And this one?", "Add review comment");
  const notice = await page.locator("main").innerText();
  check(
    "a line can still be added after the push",
    notice.includes("Added to your review: gauge.md:11"),
    notice.slice(0, 500),
  );
  await page.goto(files);
  const tenth = await under("And this one?");
  check("on the line it was written on", tenth.includes(reading(10)), tenth);
  await looks("pushed");

  await page.locator('.review-form input[value="COMMENT"]').check();
  await page.locator(".review-form .rf-send").click();
  await page.waitForLoadState("load");
  const read = (): Promise<Line[]> =>
    send<Line[]>("GET", `/repos/${REPO}/pulls/${String(number)}/comments`);
  let posted = await read();
  // The two from before the push are looked at a moment after they're sent.
  for (let n = 0; n < 30 && posted.some((c) => c.line === 8); n++) {
    await page.waitForTimeout(1000);
    posted = await read();
  }
  check(
    "sent, each is where the draft was",
    JSON.stringify(posted.map((c) => [c.body, c.line, c.original_line])) ===
      JSON.stringify([
        ["Which gauge is this?", null, 3],
        ["At low water?", 9, 8],
        ["And this one?", 11, 11],
      ]),
    posted.map((c) => [c.body, c.line, c.original_line]),
  );
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${base}/${REPO}/pull/${String(number)}`);
    const where = await page
      .locator(".thread", { hasText: "At low water?" })
      .locator(".thread-where")
      .innerText();
    check(
      `the conversation says where it was at ${String(width)}`,
      /gauge\.md:9\s+line 8 when written/.test(where.replace(/\s+/g, " ")),
      where,
    );
    await shot(`conversation-${String(width)}-light`, true);
  }
}
