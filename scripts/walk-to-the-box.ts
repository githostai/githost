// "Comment" at the top of an issue that's yours puts the cursor in the box, so what you type next is kept (githost#157).
//
//   LOOK_PHONE=1 node scripts/look.ts --walk scripts/walk-to-the-box.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  await page.goto(
    `${base}/harbor/host/issues/${String(seed.issues["spendq"])}`,
  );
  await page.getByRole("link", { name: "Comment", exact: true }).click();
  await page.keyboard.type("Closes at midnight UTC.");
  const box = page.locator("#comment-body");
  const held = await box.inputValue();
  check("what's typed is in the box", held === "Closes at midnight UTC.", held);
  const heading = await page.getByText("Add a comment").boundingBox();
  check("its heading is in sight", (heading?.y ?? -1) >= 0, heading?.y);
  await shot("to-the-box");
  // Safari's engine needs the box focused by the press itself, which Chrome's own focus would hide: so with the link held back.
  const pressed = await page.evaluate<string>(`(() => {
    document.activeElement.blur();
    const link = document.querySelector('a[href="#comment-body"]');
    link.addEventListener("click", (e) => e.preventDefault(), { once: true });
    link.click();
    return document.activeElement.id;
  })()`);
  check("the press alone focuses the box", pressed === "comment-body", pressed);
}
