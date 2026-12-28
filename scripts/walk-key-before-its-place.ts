// Somebody on a phone follows their agent's link to where a key goes, with the key on their clipboard, and the repository
// has no such environment yet (githost#1111): they're asked to add it before there's a box, and one press brings them back
// to the form with the name still filled in.
//
//   LOOK_PHONE=1 node scripts/look.ts --walk scripts/walk-key-before-its-place.ts
import type { Walk } from "./look.ts";

const REPO = "harbor/bake-sale";
const FORM = `/${REPO}/settings/environments/production/secrets/new?name=CLOUDFLARE_API_TOKEN`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const made = await fetch(`${base}/api/v3/orgs/harbor/repos`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "bake-sale", auto_init: true }),
  });
  check("a repository for the site", made.status === 201, made.status);
  const both = async (name: string): Promise<void> => {
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    await page.setViewportSize({ width: 390, height: 844 });
  };

  await page.goto(base + FORM);
  await page.getByRole("heading", { name: "First, add production" }).waitFor();
  const value = page.locator("#secret-value");
  check("there's no box to lose a key in", (await value.count()) === 0);
  await both("nowhere");

  await page.getByRole("button", { name: "Add production" }).click();
  await value.waitFor();
  check(
    "back at the form, its name is still filled in",
    (await page.locator("#secret-name").inputValue()) ===
      "CLOUDFLARE_API_TOKEN",
  );
  await both("back");

  // The whole ref, refs/heads/main, once stood here: a rule no branch ever meets.
  const rule = await fetch(
    `${base}/api/v3/repos/${REPO}/environments/production/deployment-branch-policies`,
    { headers: { authorization: `Bearer ${seed.token}` } },
  );
  const text = await rule.text();
  check("only main can use it", text.includes('"name":"main"'), text);

  await value.fill("made-up-for-a-walk");
  await page.getByRole("button", { name: "Add secret" }).click();
  await page.getByText("CLOUDFLARE_API_TOKEN").first().waitFor();
  check(
    "the key is saved",
    new URL(page.url()).searchParams.get("did") === "added",
    page.url(),
  );
  await both("saved");
}
