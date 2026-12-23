// A commit pushed by its own author says "Authored by"; any other says what the commit claims.
//
//   node scripts/look.ts --walk scripts/walk-authored-by.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const contents = `${base}/api/v3/repos/harbor/host`;
  const headers = {
    authorization: `Bearer ${seed.token}`,
    "content-type": "application/json",
  };
  const made = await fetch(`${contents}/contents/tides-own.md`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      message: "Add the tides",
      content: btoa("High water at six.\n"),
    }),
  });
  if (!made.ok) throw new Error(`the commit: ${String(made.status)}`);
  const own = ((await made.json()) as { commit: { sha: string } }).commit.sha;
  // The seed's history came by git, its authors at addresses that aren't githost's.
  const listed = await fetch(`${contents}/commits?per_page=100`, { headers });
  const other = (
    (await listed.json()) as {
      sha: string;
      commit: { author: { email: string } };
    }[]
  ).find((c) => !c.commit.author.email.includes("@noreply."))?.sha;
  if (other === undefined) throw new Error("no commit from elsewhere");
  const line = async (sha: string): Promise<string> => {
    await page.goto(`${base}/harbor/host/commit/${sha}`);
    const all = page.locator(".ch-who");
    return (await all.innerText()).replaceAll(/\s+/g, " ").trim();
  };
  const said = await line(own);
  check(
    "her own commit says who wrote it outright",
    said.startsWith("Authored by") && !said.includes("claims"),
    said,
  );
  for (const [size, width] of [
    ["1440", 1440],
    ["390", 390],
  ] as const) {
    await page.setViewportSize({ width, height: 700 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await shot(`own-${size}-${colorScheme}`);
    }
  }
  const claimed = await line(other);
  check(
    "one with an address from elsewhere says what it claims",
    claimed.startsWith("As the commit claims: authored by"),
    claimed,
  );
  await shot("claimed-390-dark");
}
