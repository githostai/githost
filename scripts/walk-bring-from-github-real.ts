// Projects brought from the real GitHub on a phone's screen (githost/githost#1180), both halves together: the address
// typed, the page followed until the copy ends, the branches here compared with GitHub's, and the notice read.
//
//   LOOK_OUT=<folder> node scripts/look.ts --walk scripts/walk-bring-from-github-real.ts
//
// Where the network is reached through a proxy, serve it with scripts/github-relay.ts beside it, whose header says how.
//
// FROM names them, `owner/name` and commas: small public ones, since GitHub answers whoever sends no token 60 requests
// an hour, and a copy asks about 15 and one more for each pull request.
//
// With GITHUB_WALK_TOKEN, a token that only reads, the form is given it for each, and it's looked for afterwards in all
// that githost keeps. ENDS names one more project, whose token is ended as its copy goes on: only a token that may end
// itself, as a check run's own may (.github/workflows/bring.yml). ENDS_AT=lists ends it once the code is here, while the
// rest is read; otherwise it ends at once, before the code.
// LIMIT names one more, begun with no token however the others were: GitHub answers an address 60 requests an hour then,
// so a project with more pull requests than that meets the limit. The copy isn't waited for past it, unless
// PAST_LIMIT=true: then the page is left open until it goes on by itself, up to an hour later, and ends. Name one that
// needs fewer than 120 requests, or it waits twice.
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Walk } from "./look.ts";

const run = promisify(execFile);
const FROM = (
  process.env["FROM"] ??
  "sindresorhus/yocto-queue,jimthoburn/github-lfs-example"
).split(",");
const TOKEN = process.env["GITHUB_WALK_TOKEN"] ?? "";
const ENDS = process.env["ENDS"] ?? "";
const LIMIT = process.env["LIMIT"] ?? "";
const AT_LISTS = process.env["ENDS_AT"] === "lists";
/** Pages to see once they're here, such as `p-map/pull/48`, with commas between. */
const SEE = (process.env["SEE"] ?? "").split(",").filter((at) => at !== "");
/** A copy that hasn't ended by then is looked at as it stands. */
const WAIT_MS = 8 * 60_000;
/** An hour of GitHub's, with room for a copy to end after it. */
const HOUR_MS = 72 * 60_000;
const PAST_LIMIT = process.env["PAST_LIMIT"] === "true";
export const minutes = PAST_LIMIT ? 90 : 25;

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
  whileDown,
}: Walk): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  /** The form filled in for `from`, and pressed: its copy's page. */
  const bring = async (from: string, token = TOKEN): Promise<void> => {
    await page.goto(`${base}/new/import`);
    await page
      .getByLabel("Project on GitHub", { exact: true })
      .fill(`https://github.com/${from}`);
    if (token !== "") {
      await page.getByText("Is it private on GitHub?", { exact: true }).click();
      await page.getByLabel("GitHub token", { exact: true }).fill(token);
    }
    await page.getByRole("button", { name: "Copy it here" }).click();
    // GitHub is asked and the repository made first. The form's own address ends in /import too.
    await page.waitForURL(`${base}/mara/${from.split("/")[1] ?? from}/import`, {
      timeout: 90_000,
    });
  };
  for (const from of FROM) {
    const name = from.split("/")[1] ?? from;
    await bring(from);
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
    // What its page says of a review's conversations, for whoever asks for a project that has some.
    await page.goto(`${base}/mara/${name}/import`);
    const said = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    console.log(`${name}'s page: ${said.slice(0, 1500)}`);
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
  for (const at of SEE) {
    const res = await page.goto(`${base}/mara/${at}`);
    check(`${at} opens`, res?.status() === 200, res?.status());
    const said = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    console.log(`${at}: ${said.slice(0, 6000)}`);
    await shot(at.replaceAll("/", "-"), true);
  }
  if (TOKEN !== "" && ENDS !== "") {
    await bring(ENDS);
    if (AT_LISTS)
      await page
        .getByRole("heading", { name: "The code is here" })
        .waitFor({ timeout: WAIT_MS });
    const res = await fetch("https://api.github.com/installation/token", {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        accept: "application/vnd.github+json",
        "user-agent": "githost-walk",
      },
    });
    check("GitHub ended the token", res.status === 204, res.status);
    await page
      .getByRole("heading", { name: "The copy from GitHub stopped" })
      .waitFor({ timeout: WAIT_MS })
      .catch(() => undefined);
    const text = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    check(
      "a token that ends partway: the page says so, and takes another",
      text.includes("GitHub stopped accepting the token") &&
        (await page.getByLabel("GitHub token", { exact: true }).isVisible()),
      text.slice(0, 900),
    );
    if (AT_LISTS)
      check(
        "and that the code is here",
        text.includes("The code is here") &&
          text.includes("Going on brings them"),
        text.slice(0, 1500),
      );
    await shot("token-ended", true);
  }
  if (LIMIT !== "") {
    // A machine's address may be shared, and its hour used up by others. Asking what's left costs none of it.
    const res = await fetch("https://api.github.com/rate_limit", {
      headers: { "user-agent": "githost-walk" },
    });
    const { rate } = (await res.json()) as {
      rate: { limit: number; remaining: number; reset: number };
    };
    console.log(`left to this address: ${JSON.stringify(rate)}`);
    if (rate.remaining < 10)
      throw new Error("this address has used up its hour: run it again");
    await bring(LIMIT, "");
    const waits = page.getByRole("heading", { name: "Waiting for GitHub" });
    await waits.waitFor({ timeout: WAIT_MS }).catch(() => undefined);
    const said = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    check(
      "GitHub's own limit: the page says it waits, until when, and that it may again",
      (await waits.isVisible()) &&
        said.includes("Left alone, it goes on by itself") &&
        said.includes("may have to wait again"),
      said.slice(0, 1500),
    );
    await shot("limit", true);
    if (PAST_LIMIT) {
      const began = Date.now();
      const after = (): string =>
        `${String(Math.round((Date.now() - began) / 1000))} s`;
      // The page is only looked at, never loaded again: it follows by itself, or this fails.
      await waits
        .waitFor({ state: "detached", timeout: HOUR_MS })
        .catch(() => undefined);
      console.log(`past the limit, after ${after()}`);
      await shot("past-limit", true);
      const done = page.getByRole("heading", { name: "Copied from GitHub" });
      await done.waitFor({ timeout: WAIT_MS }).catch(() => undefined);
      const now = (await page.locator("main").innerText()).replace(/\s+/g, " ");
      check(
        "it went on by itself once GitHub answered again, and ended",
        await done.isVisible(),
        `${after()}: ${now.slice(0, 1500)}`,
      );
      await shot("past-limit-done", true);
    }
  }
  if (LIMIT !== "" && !PAST_LIMIT) {
    await page.goto(`${base}/mara/${LIMIT.split("/")[1] ?? LIMIT}`);
    await shot("limit-front");
    // The next project's form, with nothing left of the hour.
    await page.goto(`${base}/new/import`);
    await page
      .getByLabel("Project on GitHub", { exact: true })
      .fill("https://github.com/sindresorhus/p-map");
    await page.getByRole("button", { name: "Copy it here" }).click();
    await page.waitForLoadState("networkidle");
    console.log(
      `the form at the limit: ${(await page.locator("main").innerText()).replace(/\s+/g, " ").slice(0, 900)}`,
    );
    await shot("limit-form", true);
  }
  await page.goto(`${base}/notifications`);
  await shot("notices");
  if (TOKEN === "") return;
  // As it is, and as git sends it. Only the names of files are ever said.
  const forms = [
    TOKEN,
    Buffer.from(`x-access-token:${TOKEN}`).toString("base64"),
  ];
  let found: string[] = [];
  await whileDown((state) => {
    found = readdirSync(state, { recursive: true, encoding: "utf8" }).filter(
      (f) => {
        const file = join(state, f);
        if (!statSync(file).isFile()) return false;
        const bytes = readFileSync(file);
        return forms.some((form) => bytes.includes(form));
      },
    );
  });
  check(
    "the token is nowhere in what githost keeps",
    found.length === 0,
    found,
  );
}
