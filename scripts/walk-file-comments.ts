// A comment on a whole file (githost#811), on Files changed and in the conversation: for a file with lines, and
// for those with none to choose, a picture, other binary data, a moved file and a diff too large to draw. A push
// inside the file leaves it, and one that takes the file out of the pull request makes it outdated.
// Only made-up people and words.
import type { Walk } from "./look.ts";

const REPO = "harbor/gauges";
// A 2 by 2 PNG.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGNk+M/AwMDAxMDAwMAAAA0GAQHk2JvYAAAAAElFTkSuQmCC";
const LONG = "docs/stations/north-harbor/calibration-notes-for-the-gauge.md";
const FILES = {
  binary: "assets/tide.bin",
  picture: "assets/tide.png",
  long: LONG,
  large: "data/readings.csv",
  moved: "docs/where-the-gauges-stand.md",
} as const;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const send = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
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
    return text === "" ? undefined : (JSON.parse(text) as unknown);
  };
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const shaOf = async (path: string, ref: string): Promise<string> =>
    (
      (await send("GET", `/repos/${REPO}/contents/${path}?ref=${ref}`)) as {
        readonly sha: string;
      }
    ).sha;
  const put = (path: string, content: string, branch: string, sha?: string) =>
    send("PUT", `/repos/${REPO}/contents/${path}`, {
      message: `Write ${path}`,
      content,
      branch,
      ...(sha === undefined ? {} : { sha }),
    });
  const remove = async (path: string, branch: string) =>
    send("DELETE", `/repos/${REPO}/contents/${path}`, {
      message: `Remove ${path}`,
      branch,
      sha: await shaOf(path, branch),
    });
  const looks = async (name: string, on: string): Promise<void> => {
    for (const [width, colorScheme] of [
      [1440, "light"],
      [1440, "dark"],
      [390, "light"],
      [390, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.locator(on).first().scrollIntoViewIfNeeded();
      check(
        `${name} fits ${String(width)}`,
        await page.evaluate<boolean>(
          "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
        ),
      );
      await shot(`${name}-${String(width)}-${colorScheme}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  await send("POST", "/orgs/harbor/repos", { name: "gauges", private: true });
  const where = b64(
    "# Where the gauges stand\n\nThe north one is on the pier.\nThe south one is by the lock.\n",
  );
  await put("README.md", b64("# gauges\n"), "main");
  await put("where.md", where, "main");
  const main = (await send("GET", `/repos/${REPO}/git/ref/heads/main`)) as {
    readonly object: { readonly sha: string };
  };
  await send("POST", `/repos/${REPO}/git/refs`, {
    ref: "refs/heads/north-gauge",
    sha: main.object.sha,
  });
  await put(
    FILES.binary,
    Buffer.from([0, 1, 2, 0, 255, 7]).toString("base64"),
    "north-gauge",
  );
  await put(FILES.picture, PNG, "north-gauge");
  await put(
    LONG,
    b64("# Calibration\n\nRead it at low water.\n"),
    "north-gauge",
  );
  await put(
    FILES.large,
    b64(
      Array.from(
        { length: 30_000 },
        (_, i) => `${String(i)},1.25,north\n`,
      ).join(""),
    ),
    "north-gauge",
  );
  await put(FILES.moved, where, "north-gauge");
  await remove("where.md", "north-gauge");
  const pull = (await send("POST", `/repos/${REPO}/pulls`, {
    title: "Add the north gauge",
    head: "north-gauge",
    base: "main",
  })) as { readonly number: number };
  const conversation = `${base}/${REPO}/pull/${String(pull.number)}`;
  const files = `${conversation}/files`;

  const section = (path: string) =>
    page
      .locator("section.file")
      .filter({ has: page.locator(`a[aria-label$=", ${path}"]`) });
  await page.goto(files);
  for (const [kind, path] of Object.entries(FILES))
    check(
      `${kind}: its head offers a comment on the whole file`,
      (await section(path).locator("a.fd-comment").count()) === 1,
    );
  check(
    "a picture isn't said to have no changes",
    (await section(FILES.picture).innerText()).includes(
      "Binary file not shown.",
    ),
  );
  await looks("files-before", `section.file:has(a[aria-label$=", ${LONG}"])`);

  const write = async (path: string, text: string): Promise<void> => {
    await page.goto(files);
    await section(path).locator("a.fd-comment").click();
    await page
      .getByLabel("Comment on the whole file", { exact: true })
      .fill(text);
    await page.getByRole("button", { name: "Add single comment" }).click();
    await page.getByText(text).first().waitFor();
  };
  await section(LONG).locator("a.fd-comment").click();
  const box = page.getByLabel("Comment on the whole file", { exact: true });
  await box.waitFor();
  check(
    "the box starts empty, with no suggestion",
    (await box.inputValue()) === "",
  );
  check(
    "it has the focus",
    await page.evaluate<boolean>(
      'document.activeElement?.matches(".line-form textarea") === true',
    ),
  );
  await looks("form", ".line-form");

  const SAID = {
    long: "This belongs with the station's own notes. Could it move there?",
    binary: "What reads this? I can't find it.",
    picture: "The north gauge is cut off at the right.",
    large: "A year of readings is a lot to keep here. Would a month do?",
    moved: "Good to have this in docs.",
  } as const;
  for (const kind of ["long", "binary", "picture", "large", "moved"] as const) {
    await write(FILES[kind], SAID[kind]);
    const words = await section(FILES[kind]).locator(".elsewhere").innerText();
    check(
      `${kind}: the comment is at the top of its file, on the whole file`,
      words.includes("On the whole file") && words.includes(SAID[kind]),
      words,
    );
  }
  await looks("files", ".elsewhere");
  await looks("moved", `section.file:has(a[aria-label$=", ${FILES.moved}"])`);

  // Into a review, seen by its author alone until it's sent.
  await page.goto(files);
  await section(LONG).locator("a.fd-comment").click();
  await page
    .getByLabel("Comment on the whole file", { exact: true })
    .fill("A second look: the title could name the station.");
  await page.getByRole("button", { name: "Start a review" }).click();
  await page.getByText("Added to your review").waitFor();
  const draft = await section(LONG).locator(".elsewhere").innerText();
  check("a draft on the file says Pending", draft.includes("Pending"), draft);
  await looks("draft", `section.file:has(a[aria-label$=", ${LONG}"])`);

  // A push inside the file, then one that takes another file out.
  await put(
    LONG,
    b64("# Calibration\n\nRead it at low water, twice.\n"),
    "north-gauge",
    await shaOf(LONG, "north-gauge"),
  );
  await remove(FILES.binary, "north-gauge");
  const card = (text: string) =>
    page.locator(".thread").filter({ hasText: text }).first();
  let gone = "";
  for (let i = 0; i < 30 && !gone.includes("outdated"); i++) {
    await page.goto(conversation);
    gone = await card(SAID.binary).innerText();
    if (!gone.includes("outdated")) await page.waitForTimeout(1000);
  }
  check(
    "a comment on a file taken out is outdated",
    gone.includes("outdated"),
    gone,
  );
  const kept = await card(SAID.long).innerText();
  check(
    "a comment on a file that changed is as it was",
    kept.includes("whole file") && !kept.includes("outdated"),
    kept,
  );
  const words = await page.locator("main").innerText();
  check(
    "the conversation says it's on a file",
    words.includes("commented on a file") &&
      !words.includes("commented on a line"),
  );
  await looks("conversation", ".conv-list .thread");
}
