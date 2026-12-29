// Projects brought from the real GitHub on a phone's screen (githost/githost#1180), both halves together: the address
// typed, the page followed until the copy ends, the branches here compared with GitHub's, and the notice read.
//
//   LOOK_OUT=<folder> node scripts/look.ts --walk scripts/walk-bring-from-github-real.ts
//
// Where the network is reached through a proxy, serve it with scripts/github-relay.ts beside it, whose header says how.
//
// FROM names them, `owner/name` and commas: small public ones, since GitHub answers whoever sends no token 60 requests
// an hour, and a copy asks about 15 and one more for each pull request.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Walk } from "./look.ts";

const run = promisify(execFile);
const FROM = (
  process.env["FROM"] ??
  "sindresorhus/yocto-queue,jimthoburn/github-lfs-example"
).split(",");
/** A copy that hasn't ended by then is looked at as it stands. */
const WAIT_MS = 8 * 60_000;
export const minutes = 25;

/** Each branch and tag, with the commit or tag object it's at, one a line. */
const lines = (refs: readonly { ref: string; at: string }[]): string =>
  refs
    .map(({ ref, at }) => `${at} ${ref}`)
    .toSorted()
    .join("\n");

async function refsThere(from: string): Promise<string> {
  const { stdout } = await run(
    "git",
    ["ls-remote", `https://github.com/${from}.git`],
    { maxBuffer: 1 << 26 },
  );
  return lines(
    stdout.split("\n").flatMap((line) => {
      const [at = "", ref = ""] = line.split("\t");
      return /^refs\/(heads|tags)\//.test(ref) && !ref.endsWith("^{}")
        ? [{ ref, at }]
        : [];
    }),
  );
}

async function refsHere(
  base: string,
  token: string,
  name: string,
): Promise<string> {
  const refs: { ref: string; at: string }[] = [];
  for (const kind of ["heads", "tags"]) {
    const res = await fetch(
      `${base}/api/v3/repos/mara/${name}/git/matching-refs/${kind}/?per_page=100`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (!res.ok) throw new Error(`refs: ${String(res.status)}`);
    const got = (await res.json()) as {
      ref: string;
      object: { sha: string };
    }[];
    refs.push(...got.map((r) => ({ ref: r.ref, at: r.object.sha })));
  }
  return lines(refs);
}

export default async function walk({
  page,
  base,
  shot,
  check,
  seed,
}: Walk): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const from of FROM) {
    const name = from.split("/")[1] ?? from;
    await page.goto(`${base}/new/import`);
    await page
      .getByLabel("Project on GitHub", { exact: true })
      .fill(`https://github.com/${from}`);
    await page.getByRole("button", { name: "Copy it here" }).click();
    // GitHub is asked and the repository made first. The form's own address ends in /import too.
    await page.waitForURL(`${base}/mara/${name}/import`, { timeout: 90_000 });
    const began = Date.now();
    let seen = "";
    let title = "";
    while (Date.now() - began < WAIT_MS) {
      title = await page.locator("h1").last().innerText();
      const said = (await page.locator("h2").allInnerTexts())
        .slice(0, 3)
        .join(" | ");
      if (said !== seen) {
        seen = said;
        const after = Math.round((Date.now() - began) / 1000);
        console.log(`${name} after ${String(after)} s: ${title}: ${said}`);
        await shot(`${name}-at-${String(after)}`, true);
      }
      if (title !== "Copying from GitHub") break;
      // Left alone: the page follows the copy by itself, as it would for somebody who looks at it.
      await page.waitForTimeout(1000);
    }
    check(`${name} came`, title === "Copied from GitHub", title);
    check(
      `${name}'s page says what's true from now on, without a reload`,
      await page.locator("#gi-two").isVisible(),
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await shot(`${name}-done-wide`, true);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/mara/${name}`);
    await shot(`${name}-front`, true);
    const [there, here] = await Promise.all([
      refsThere(from),
      refsHere(base, seed.token, name),
    ]);
    check(
      `${name} has every branch and tag, each where GitHub has it`,
      there !== "" && there === here,
      `${String(there.split("\n").length)} there, ${String(here.split("\n").length)} here`,
    );
  }
  await page.goto(`${base}/notifications`);
  await shot("notices");
}
