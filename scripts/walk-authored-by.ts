// A commit pushed by its own author says "Authored by"; any other says what the commit claims.
//
//   node scripts/look.ts --walk scripts/walk-authored-by.ts
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  // Pushed with git under her name, from an address that isn't githost's.
  const repo = (await (await fetch(contents, { headers })).json()) as {
    clone_url: string;
  };
  const dir = mkdtempSync(join(tmpdir(), "authored-by-"));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  let other: string;
  try {
    const url = repo.clone_url.replace("://", `://mara:${seed.token}@`);
    git("clone", "-q", "--depth", "1", url, ".");
    const who = ["-c", "user.name=mara", "-c", "user.email=mara@example.com"];
    git(...who, "commit", "-q", "--allow-empty", "-m", "Check the tides");
    git("push", "-q", "origin", "HEAD");
    other = git("rev-parse", "HEAD");
  } catch {
    // Its own words hold the address, and so the token.
    throw new Error("git couldn't push the second commit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
