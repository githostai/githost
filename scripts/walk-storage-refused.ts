// A push refused over storage, as the pusher sees it in their terminal and on the pages that mention it, walked on a
// served githost with plans small enough to cross (scripts/look.ts --walk, with GITHOST_PLANS as below). mara pushes to
// a new repository; on the Small plan a push bigger than what's left is refused by its size, and on the Tiny plan,
// already over, any push is refused before its pack is read. git's words are printed as SAID lines; Billing and the
// notifications are shot at 390 and 1440, light and dark. Only made-up people and work.
//   GITHOST_PLANS="$(node scripts/walk-storage-refused.ts --plans)" \
//     node scripts/look.ts --walk scripts/walk-storage-refused.ts /settings/billing
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Walk } from "./look.ts";

/** Plans small enough to cross: Free holds the seeded team, Small refuses a big push, Tiny any push. */
const PLANS = {
  default: "free",
  plans: Object.fromEntries(
    (
      [
        ["free", "Free", 1_000_000_000],
        ["small", "Small", 300_000],
        ["tiny", "Tiny", 1_000],
      ] as const
    ).map(([key, label, storage]) => [
      key,
      {
        label,
        limits: { ciMinutes: 3000, storage, repositories: 100, agents: 50 },
      },
    ]),
  ),
};
if (process.argv.includes("--plans")) console.log(JSON.stringify(PLANS));

const git = (
  dir: string,
  ...args: string[]
): Promise<{ code: number; stderr: string }> =>
  new Promise((done) => {
    execFile(
      "git",
      ["-c", "user.name=mara", "-c", "user.email=mara@example.com", ...args],
      { cwd: dir },
      (e, _out, stderr) => {
        done({ code: e === null ? 0 : 1, stderr });
      },
    );
  });

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const four = async (name: string, path: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + path);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const api = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<number> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    await r.text();
    return r.status;
  };
  const plan = (name: string) =>
    api("PUT", "/api/admin/accounts/mara/plan", { plan: name, reason: "walk" });

  check(
    "a repository to push to",
    (await api("POST", "/api/v3/user/repos", {
      name: "buoys",
      private: true,
    })) === 201,
  );
  const dir = mkdtempSync(join(tmpdir(), "storage-walk-"));
  const remote = `${base.replace("://", `://mara:${seed.token}@`)}/mara/buoys.git`;
  await git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "Buoy log\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-qm", "Start the buoy log");
  const first = await git(dir, "push", "-q", remote, "HEAD:main");
  check("a small push fits", first.code === 0, first.stderr);

  // Room for some, not for this: only its size says so.
  await plan("small");
  writeFileSync(join(dir, "survey.bin"), randomBytes(1_000_000));
  await git(dir, "add", ".");
  await git(dir, "commit", "-qm", "Add the survey");
  const big = await git(dir, "push", remote, "HEAD:main");
  console.log(`SAID too-big ${JSON.stringify(big.stderr)}`);
  check(
    "a push bigger than what's left is refused, and git says why",
    big.code !== 0 && /would add 1(\.0)? MB to mara's 1 kB/.test(big.stderr),
    big.stderr,
  );

  // Over already: refused before its pack is read. A few kB first, which Small takes, then Tiny.
  await git(dir, "reset", "-q", "--hard", "HEAD~1");
  writeFileSync(join(dir, "tides.bin"), randomBytes(20_000));
  await git(dir, "add", ".");
  await git(dir, "commit", "-qm", "Add the tide table");
  const fits = await git(dir, "push", "-q", remote, "HEAD:main");
  check("a push that fits what's left is taken", fits.code === 0, fits.stderr);
  await plan("tiny");
  writeFileSync(join(dir, "README.md"), "Buoy log\n\nNorth pier: lit.\n");
  await git(dir, "commit", "-qam", "Note the north pier");
  const over = await git(dir, "push", remote, "HEAD:main");
  console.log(`SAID over ${JSON.stringify(over.stderr)}`);
  check(
    "past the limit any push is refused, and git says what to do",
    over.code !== 0 && /pushes and uploads are refused/.test(over.stderr),
    over.stderr,
  );
  rmSync(dir, { recursive: true, force: true });

  await four("storage-billing", "/settings/billing");
  await four("storage-notifications", "/notifications");
  const text = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  console.log(`SAID notifications ${JSON.stringify(text.slice(0, 1500))}`);
  await page.goto(base + "/settings/billing");
  const bill = (await page.locator("main").innerText()).replace(/\s+/g, " ");
  console.log(`SAID billing ${JSON.stringify(bill.slice(0, 2000))}`);
}
