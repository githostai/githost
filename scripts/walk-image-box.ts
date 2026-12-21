// Images in a comment box, signed in as mara on the seeded team (scripts/look.ts --walk): the button
// asks for a sentence before the image goes in, a line in the text holds its place while it uploads,
// the comment posted shows it, and a file that isn't an image is refused in the server's own words.
// Made-up words only.
import type { Walk } from "./look.ts";

// A 1×1 PNG: real bytes, since the repository reads the type from them.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const KIOSK = "The kiosk's screen, blank but for the harbor's logo";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const issue = Object.values(seed.issues)[0];
  if (issue === undefined) throw new Error("the seed has no issue");

  const four = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await page.locator(".md-image").first().scrollIntoViewIfNeeded();
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  await page.goto(`${base}/harbor/host/issues/${String(issue)}`);
  // Until `n` images are in the text, read from outside the page (its policy allows no string
  // evaluated in it): a refusal said in the box stops the walk with its words.
  const placed = async (n: number): Promise<void> => {
    for (let i = 0; i < 60; i++) {
      const value = await box.inputValue();
      if ((value.match(/\/images\//g) ?? []).length >= n) return;
      const refused = form.locator(".md-image-said.md-refused");
      if (await refused.isVisible())
        throw new Error(`the upload was refused: ${await refused.innerText()}`);
      await page.waitForTimeout(500);
    }
    throw new Error(`${String(n)} image(s) never reached the text`);
  };
  const form = page.locator("form", { has: page.locator("#comment-body") });
  const box = form.locator("#comment-body");
  await box.fill("The kiosk's screen this morning:\n");
  const limits = await form.locator(".md-image-add").innerText();
  check(
    "the limits are said beside the button",
    limits.includes("10 MB · PNG, JPEG, GIF or WebP"),
    limits,
  );
  await four("image-box");

  // From Preview, choosing an image goes back to Write, so the writer sees where it will go.
  await form.getByRole("button", { name: "Preview" }).click();
  // The button opens the file chooser; the image waits for its sentence.
  const chooser = page.waitForEvent("filechooser");
  await form.getByRole("button", { name: "Add an image" }).click();
  await (
    await chooser
  ).setFiles({ name: "kiosk.png", mimeType: "image/png", buffer: PNG });
  const sentence = form.getByRole("textbox", {
    name: /What does kiosk\.png show\?/,
  });
  await sentence.waitFor();
  check(
    "it asks what the image shows, focused",
    await page.evaluate<boolean>(
      "document.activeElement !== null && document.activeElement.matches('[data-md-alt]')",
    ),
  );
  check("nothing is in the text yet", !(await box.inputValue()).includes("!["));
  check("choosing it went back to Write", await box.isVisible());
  await four("image-ask");
  // Without a sentence, it asks again.
  await form.getByRole("button", { name: "Add image", exact: true }).click();
  check(
    "an empty sentence is asked for again",
    (await form.locator(".md-image-said").innerText()).includes(
      "Say in a sentence",
    ),
  );
  await sentence.fill("The kiosk's screen, blank but for the harbor's logo");
  await sentence.press("Enter");
  await placed(1);
  const md = await box.inputValue();
  check(
    "its Markdown takes the line's place",
    /!\[The kiosk's screen, blank but for the harbor's logo\]\(https?:\/\/[^)]+\/harbor\/host\/images\/[^)]+\)/.test(
      md,
    ) && !md.includes("Uploading"),
    md,
  );
  check(
    "Enter added it, and didn't post the comment",
    page.url().includes(`/issues/${String(issue)}`) && (await box.isVisible()),
  );

  const writing = () =>
    page.evaluate<boolean>(
      "document.activeElement instanceof HTMLTextAreaElement && document.activeElement.selectionStart === document.activeElement.value.length",
    );
  check("writing goes on after the picture", await writing());

  // A second image in the same comment, so its menu has to say which is which. Words stand before it.
  await box.pressSequentially("And the receipt:");
  const second = page.waitForEvent("filechooser");
  await form.getByRole("button", { name: "Add an image" }).click();
  await (
    await second
  ).setFiles({ name: "receipt.png", mimeType: "image/png", buffer: PNG });
  await form
    .getByRole("textbox", { name: /What does receipt\.png show\?/ })
    .fill("The receipt the kiosk printed at 9:40");
  await form.getByRole("button", { name: "Add image", exact: true }).click();
  await placed(2);
  check("Add image gives the text back its focus too", await writing());
  check(
    "a picture beside words stands in a paragraph of its own",
    /And the receipt:\n\n!\[The receipt[^\]]*\]\([^)]+\)\n\n$/.test(
      await box.inputValue(),
    ),
    await box.inputValue(),
  );

  // The comment posted shows the image to its reader.
  await form.getByRole("button", { name: "Comment", exact: true }).click();
  await page.waitForURL(/done=|#issuecomment/);
  const img = page
    .locator("img[alt=\"The kiosk's screen, blank but for the harbor's logo\"]")
    .last();
  await img.waitFor();
  check(
    "the comment shows the image",
    await page.evaluate<boolean>(
      `[...document.querySelectorAll("img")].some((i) => i.alt === ${JSON.stringify(KIOSK)} && i.complete && i.naturalWidth === 1)`,
    ),
  );

  // Its comment's ⋯ menu deletes it, after asking, in red.
  const src = (await img.getAttribute("src")) ?? "";
  const comment = page.locator("article.comment", { has: img });
  await comment.getByRole("button", { name: /^Actions on / }).click();
  const items = comment.locator(".comment-menu .menu-danger");
  const named = await items.allInnerTexts();
  check(
    "the menu names each image by its sentence",
    named.includes(
      "Delete image: The kiosk's screen, blank but for the harbor's logo",
    ) && named.includes("Delete image: The receipt the kiosk printed at 9:40"),
    named,
  );
  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await comment.scrollIntoViewIfNeeded();
      await shot(`image-menu-${String(width)}-${colorScheme}`);
    }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await comment
    .getByRole("link", { name: /^Delete image: The kiosk's screen/ })
    .click();
  const ask = page.getByRole("group", { name: /^Delete the image/ });
  await ask.waitFor();
  check("deleting asks first", await ask.isVisible());
  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await ask.scrollIntoViewIfNeeded();
      await shot(`image-delete-${String(width)}-${colorScheme}`);
    }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await ask.getByRole("button", { name: "Delete image" }).click();
  await page.waitForURL(/done=Image/);
  const after = await page.request.get(new URL(src, page.url()).href);
  check("the image is gone for good", after.status() === 404, after.status());
  // Its place in the comment now shows the "Image unavailable" box, its sentence kept as the alt.
  const gone = page.locator(`img[src="${src}"]`).first();
  await gone.waitFor();
  let drawn = false;
  for (let i = 0; i < 40 && !drawn; i++) {
    drawn = await page.evaluate<boolean>(
      `[...document.querySelectorAll("img")].some((i) => i.alt === ${JSON.stringify(KIOSK)} && i.complete && i.naturalWidth > 1)`,
    );
    if (!drawn) await page.waitForTimeout(250);
  }
  check("its place shows the unavailable box", drawn);
  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await gone.scrollIntoViewIfNeeded();
      await shot(`image-gone-${String(width)}-${colorScheme}`);
    }
  check(
    "the box fits 390 without scrolling sideways",
    await page.evaluate<boolean>(
      "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
    ),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });

  // Something that says it's an image and isn't one: refused, in the server's words, the text kept.
  await box.fill("Another:\n");
  const again = page.waitForEvent("filechooser");
  await form.getByRole("button", { name: "Add an image" }).click();
  await (
    await again
  ).setFiles({
    name: "notes.png",
    mimeType: "image/png",
    buffer: Buffer.from("not an image at all"),
  });
  await form
    .getByRole("textbox", { name: /What does notes\.png show\?/ })
    .fill("Some notes");
  await form.getByRole("button", { name: "Add image", exact: true }).click();
  await form.locator(".md-image-said.md-refused").waitFor();
  const refused = await form.locator(".md-image-said").innerText();
  check(
    "a refusal is said in the box",
    refused !== "" && !refused.includes("Uploading"),
    refused,
  );
  check(
    "the text is as it was",
    (await box.inputValue()) === "Another:\n",
    await box.inputValue(),
  );
  await four("image-refused");

  // On a phone, an image put in the middle of long paragraphs is where the box is scrolled to.
  await page.setViewportSize({ width: 390, height: 900 });
  const para =
    "The harbor opens at six, and the tide table is on the wall by the kiosk. ".repeat(
      6,
    );
  await box.fill([para, para, "short", "short", "short", para].join("\n\n"));
  await page.evaluate(
    `document.querySelector("#comment-body").setSelectionRange(${String(para.length)}, ${String(para.length)})`,
  );
  const tide = page.waitForEvent("filechooser");
  await form.getByRole("button", { name: "Add an image" }).click();
  await (
    await tide
  ).setFiles({ name: "tide.png", mimeType: "image/png", buffer: PNG });
  await form
    .getByRole("textbox", { name: /What does tide\.png show\?/ })
    .fill("The tide table");
  await form.getByRole("button", { name: "Add image", exact: true }).click();
  await placed(1);
  const scrolled = await page.evaluate<{ top: number; most: number }>(
    `(() => { const t = document.querySelector("#comment-body"); return { top: t.scrollTop, most: t.scrollHeight - t.clientHeight }; })()`,
  );
  check(
    "the box is scrolled to the image, not left at either end",
    scrolled.top > 0 && scrolled.top < scrolled.most,
    scrolled,
  );
  await shot("image-caret-390-light");
  // Typing goes on below it: the image stays, and the words are a paragraph of their own.
  check(
    "nothing is selected after an image goes in",
    await page.evaluate<boolean>(
      "document.activeElement instanceof HTMLTextAreaElement && document.activeElement.selectionStart === document.activeElement.selectionEnd",
    ),
  );
  await page.keyboard.type("Low tide is at noon.");
  const typed = await box.inputValue();
  check(
    "typing goes on below the image, and loses nothing",
    /\n\n!\[The tide table\]\([^)]+\)\n\nLow tide is at noon\.\n\nThe harbor opens/.test(
      typed,
    ),
    typed,
  );
  await shot("image-typed-390-light");

  // Words selected when an image that's refused is added are still there.
  await box.fill("Keep these words, please.");
  await page.evaluate(
    'document.querySelector("#comment-body").setSelectionRange(5, 16)',
  );
  const kept = page.waitForEvent("filechooser");
  await form.getByRole("button", { name: "Add an image" }).click();
  await (
    await kept
  ).setFiles({
    name: "notes.png",
    mimeType: "image/png",
    buffer: Buffer.from("not an image at all"),
  });
  await form
    .getByRole("textbox", { name: /What does notes\.png show\?/ })
    .fill("Some notes");
  await form.getByRole("button", { name: "Add image", exact: true }).click();
  await form.locator(".md-image-said.md-refused").waitFor();
  check(
    "a refused image takes no selected words with it",
    (await box.inputValue()) === "Keep these words, please.",
    await box.inputValue(),
  );
}
