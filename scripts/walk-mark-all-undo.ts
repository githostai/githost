// Notifications: "Mark all read", taken back with Undo (githost/githost#157). What was unread is unread again, and as
// many lines wait on their reader as before. mara's Inbox in the seed has mentions, messages and news.
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  await page.goto(base + "/notifications");
  const lines = async () => ({
    ready: await page.locator(".nt-ready > ul > li").count(),
    unread: await page.locator(".nt-row.unread").count(),
    // When each was asked, so nothing comes back as "just now".
    now: await page
      .locator(".nt-ready .n-meta", { hasText: "just now" })
      .count(),
  });
  const before = await lines();
  check("something is unread to begin with", before.unread > 0);
  await shot("before");
  await page.getByRole("button", { name: "Mark all read" }).click();
  await page.waitForURL(/done=/);
  await page.waitForTimeout(500);
  await shot("read");
  check("nothing is unread", (await lines()).unread === 0);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.waitForURL(/unread\+again/);
  await page.waitForTimeout(500);
  await shot("undone");
  const after = await lines();
  check(
    "all of it is back as it was",
    after.ready === before.ready && after.unread === before.unread,
  );
  check("and says when it was asked", after.now <= before.now);
  check(
    "there's nothing more to undo",
    (await page.getByRole("button", { name: "Undo", exact: true }).count()) ===
      0,
  );
}
