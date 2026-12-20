// Write and Preview over the boxes a conversation is written in, signed in as mara on the seeded team
// (scripts/look.ts --walk): a comment, a new issue, a description being edited, and a suggestion on a
// line. Made-up words only.
import type { Walk } from "./look.ts";

const TEXT = `Seen again **this morning**, with the harbor kiosk offline:

1. Open the [board](https://example.com/board).
2. Press \`Retry\` twice.

> [!NOTE]
> The second press is what loses the order.

- [x] Reproduced
- [ ] Fixed, see #1

\`\`\`ts
const tries: number = 2;
\`\`\`
`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const issue = Object.values(seed.issues)[0];
  const pull = seed.pulls["listing"];
  if (issue === undefined || pull === undefined)
    throw new Error("the seed has no issue or no listing pull request");

  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  const preview = async (
    name: string,
    path: string,
    id: string,
    text: string | undefined,
    drawn: string,
  ): Promise<void> => {
    await page.goto(base + path);
    const box = page.locator(id);
    const form = page.locator("form", { has: page.locator(id) });
    if (text !== undefined) await box.fill(text);
    await box.scrollIntoViewIfNeeded();
    await shot(`${name}-write`);
    await form.getByRole("button", { name: "Preview", exact: true }).click();
    const shown = form.getByRole("region", { name: "Preview" });
    await shown.locator(drawn).first().waitFor();
    await shown.scrollIntoViewIfNeeded();
    await four(name);
    const kept = await box.inputValue();
    await form.getByRole("button", { name: "Write", exact: true }).click();
    check(`${name}: Write goes back`, await box.isVisible());
    check(
      `${name}: the text is kept`,
      text === undefined ||
        (kept === text && (await box.inputValue()) === text),
    );
  };

  await preview(
    "preview-new-issue",
    "/harbor/host/issues/new",
    "#body",
    TEXT,
    ".markdown ol",
  );
  await preview(
    "preview-comment",
    `/harbor/host/issues/${String(issue)}`,
    "#comment-body",
    TEXT,
    ".markdown ol",
  );
  await preview(
    "preview-edit",
    `/harbor/host/issues/${String(issue)}?edit=1`,
    "#edit-body",
    undefined,
    ".markdown",
  );

  // A line's comment starts as a suggestion of the line itself.
  await page.goto(`${base}/harbor/host/pull/${String(pull)}/files`);
  const line = await page
    .locator('a[href*="line="]')
    .last()
    .getAttribute("href");
  check("a line can be commented on", line !== null, line);
  if (line !== null)
    await preview(
      "preview-suggestion",
      new URL(line, page.url()).href.slice(base.length),
      "[id^=lc-]:is(textarea)",
      undefined,
      ".suggestion",
    );
}
