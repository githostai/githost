// A commit pushed by its own author says "Authored by"; any other says what the commit claims.
//
//   node scripts/look.ts --walk scripts/walk-authored-by.ts
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const commit = async (
    path: string,
    author?: { name: string; email: string },
  ): Promise<string> => {
    const r = await fetch(`${base}/api/v3/repos/harbor/host/contents/${path}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: `Add ${path}`,
        content: btoa("High water at six.\n"),
        ...(author === undefined ? {} : { author }),
      }),
    });
    if (!r.ok) throw new Error(`${path}: ${String(r.status)}`);
    const made = (await r.json()) as { commit: { sha: string } };
    return made.commit.sha;
  };
  const line = async (sha: string): Promise<string> => {
    await page.goto(`${base}/harbor/host/commit/${sha}`);
    const all = page.locator(".ch-who");
    return (await all.innerText()).replaceAll(/\s+/g, " ").trim();
  };
  const own = await commit("tides-own.md");
  const other = await commit("tides-other.md", {
    name: "mara",
    email: "mara@example.com",
  });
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
    "one that only uses her name says what it claims",
    claimed.startsWith("As the commit claims: authored by"),
    claimed,
  );
  await shot("claimed-390-dark");
}
