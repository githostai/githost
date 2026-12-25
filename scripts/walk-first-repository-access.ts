// What somebody's first private repository says of who can open it (githost#388): that they've let nobody else in, then that the friend they
// invited hasn't accepted yet; and what each role lets that friend do, in words that need no git.
//
//   SEED_ACCESS=1 node scripts/look.ts --walk scripts/walk-first-repository-access.ts
import type { Walk } from "./look.ts";

export const as = "jo";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const card = async (): Promise<string> =>
    (
      await page
        .locator("section", { has: page.locator("#access-h") })
        .innerText()
    ).replaceAll(/\s+/g, " ");
  // As it is on a phone and on a computer, light and dark.
  const looks = async (name: string): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["dark", "light"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
  };
  await page.goto(`${base}/new`);
  await page.locator("#repo-name").fill("spring-concert");
  await page.getByRole("button", { name: "Create repository" }).click();
  await page.waitForURL(/\/jo\/spring-concert/);
  await page.goto(`${base}/jo/spring-concert`);
  const alone = await card();
  check(
    "a new private repository says its owner has let nobody else in",
    /You haven't given anybody else access\./.test(alone) &&
      !/Others|invited/.test(alone),
    alone,
  );
  await looks("alone");
  await page.goto(`${base}/jo/spring-concert/settings/access?add=1`);
  const roles = (await page.locator(".ac-roles").innerText()).replaceAll(
    /\s+/g,
    " ",
  );
  check(
    "the roles say who can change what's in it",
    /Read sees it and comments, but changes nothing in it/.test(roles) &&
      /Write also changes what's in it/.test(roles),
    roles,
  );
  await looks("roles");
  await page.locator("#grant-login").fill("ines");
  await page.locator('input[name="permission"][value="push"]').check();
  await page.locator('button[name="action"][value="add"]').click();
  await page.waitForURL(/invited=1/);
  await page.goto(`${base}/jo/spring-concert`);
  const asked = await card();
  check(
    "it says the friend hasn't accepted yet",
    /You haven't given anybody else access\. 1 invited, not accepted yet\./.test(
      asked,
    ),
    asked,
  );
  await looks("invited");
}
