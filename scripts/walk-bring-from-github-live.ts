// A walk of githost.ai for githost/githost#1180: a test account brings a public project from GitHub at /new/import, on a
// phone's screen, with no GitHub token. It says what the page said and when, and compares each branch and tag with GitHub's,
// and each file that its default branch keeps in Git LFS with its SHA-256 (githost/githost#1193).
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-bring-from-github-live.ts
//
// FROM=<owner/name> is what it brings, sindresorhus/yocto-queue unless you say. The repository here is private, since what
// comes is other people's conversations, and is deleted at the end, which ends its copy too. One whose code didn't come is
// left, with its name printed. WAIT is how many minutes it may take, 20 unless you say. It prints githost's own words, and
// nobody else's.
// - CODE_ONLY=1 stops the copy once the code is here: a project with thousands of pull requests would use up an hour of
//   what GitHub gives githost.
// - SHARE=1, for a project of a gigabyte or so, wants the page to say how much of the code has arrived, more than once.
// - OLDER=1 then asks for the files in Git LFS that only older commits use, and wants every one of the project's here. Each
//   download counts against what GitHub gives the project's owner, so choose a project with a few small ones.
// - LEAVE=1 leaves the copy to go on by itself once the code is here. HERE=<that repository> looks at it later, and deletes
//   it once all of it came.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { LiveWalk } from "./live.ts";

const run = promisify(execFile);
const FROM = process.env["FROM"] ?? "sindresorhus/yocto-queue";
const CODE_ONLY = process.env["CODE_ONLY"] === "1";
const OLDER = process.env["OLDER"] === "1";
const LEAVE = process.env["LEAVE"] === "1";
const SHARE = process.env["SHARE"] === "1";
const WAIT = Number(process.env["WAIT"] ?? "20");
/** Free room this asks for before it begins, in bytes: excalidraw's code is about 115 MB. */
const ROOM = 250_000_000;
export const minutes = WAIT + 10;

/** `key` of an answer, if it has it. */
const at = (body: unknown, key: string): unknown =>
  typeof body === "object" && body !== null
    ? Reflect.get(body, key)
    : undefined;

function field(body: unknown, key: string): string {
  const v = at(body, key);
  if (typeof v === "string" || typeof v === "number") return String(v);
  throw new Error("no " + key);
}

/** The headers a Git LFS answer names for a file. */
const headersOf = (named: unknown): Record<string, string> =>
  typeof named === "object" && named !== null
    ? Object.fromEntries(
        Object.keys(named).map((k) => [k, String(at(named, k))]),
      )
    : {};

/** Each branch and tag `git ls-remote` listed, with what it's at. */
const refsIn = (listed: string): Map<string, string> =>
  new Map(
    listed.split("\n").flatMap((line): [string, string][] => {
      const [oid = "", ref = ""] = line.split("\t");
      return /^refs\/(heads|tags)\//.test(ref) && !ref.endsWith("^{}")
        ? [[ref, oid]]
        : [];
    }),
  );

export default async function walk({
  page,
  base,
  step,
  check,
  shot,
  api,
}: LiveWalk): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "bring-walk-"));
  const name = "walk-bring-" + Date.now().toString(36);
  let repo = process.env["HERE"];
  let key: string | undefined;
  let secret = "";
  let keep = false;
  try {
    if (repo !== undefined) {
      step("looks at a copy left to go on");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${base}/${repo}/import`);
      const heading = await page.locator("h1").last().innerText();
      // One that stopped before its end says why, and stays to be looked into.
      keep = heading !== "Copied from GitHub";
      const says = async (what: string): Promise<string> =>
        (await page.locator(what).allInnerTexts())
          .join(" ")
          .replace(/\s+/g, " ");
      // The sheets that name no issue: what's here, what it's reading or waits for, what came and what didn't.
      const sheets = ["gi-code", "gi-now", "gi-came", "gi-missed", "gi-only"];
      console.log(`  ${heading}`);
      for (const id of sheets)
        console.log(`  ${await says(`section[aria-labelledby="${id}"]`)}`);
      await shot("left", true);
      await page.goto(`${base}/notifications`);
      await shot("left-notifications", true);
      if (keep) console.log(`  not done, and left: HERE=${repo}`);
      return;
    }
    const refsAt = async (
      url: string,
      env: NodeJS.ProcessEnv,
    ): Promise<Map<string, string>> => {
      try {
        const { stdout } = await run("git", ["ls-remote", url], {
          maxBuffer: 1 << 28,
          env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_TERMINAL_PROMPT: "0",
            ...env,
          },
        });
        return refsIn(stdout);
      } catch {
        // Its words may hold the request.
        throw new Error("git ls-remote failed");
      }
    };
    const github = `https://github.com/${FROM}.git`;
    const before = await refsAt(github, {});

    step("looks for room");
    const plan = await api("GET", "/user/plan");
    check(
      "its plan is told, or githost has none",
      plan.status === 200 || plan.status === 404,
      plan.status,
    );
    const storage = at(plan.body, "storage");
    const until = at(storage, "refused_at_bytes");
    // A plan may have no limit, and a githost served without plans has none.
    const left =
      plan.status === 404 || until === null
        ? Infinity
        : Number(until) - Number(field(storage, "used_bytes"));
    console.log(`  room left: ${String(Math.floor(left / 1e6))} MB`);
    if (!(left >= ROOM)) {
      check("the account has room for it", false, left);
      return;
    }

    step("fills in the form, and presses");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/new/import`);
    await page.getByLabel("Project on GitHub", { exact: true }).fill(github);
    await page.getByText("Change its name here, or who can see it").click();
    await page.getByLabel(/^Name/).fill(name);
    await shot("1-form", true);
    const pressed = Date.now();
    const after = (): string =>
      `${String(Math.round((Date.now() - pressed) / 1000))} s`;
    repo = `${field((await api("GET", "/user")).body, "login")}/${name}`;
    // Said at once: if this is killed, nothing here deletes it.
    console.log(`  delete it by hand if this is cut off: ${repo}`);
    await page.getByRole("button", { name: "Copy it here" }).click();
    await page.waitForURL(`${base}/${repo}/import`, { timeout: 90_000 });
    const made = await api("GET", `/repos/${repo}`);
    check("it's private", at(made.body, "private") === true);
    console.log(
      `  ${after()} the copy's page opened; repository ${field(made.body, "id")}`,
    );

    step("follows the page, never loading it again");
    /** What it says of the code while that comes, and of the rest after it. */
    const now = page
      .locator("section.set-sheet")
      .filter({ has: page.locator("#cc-h, #gi-now") });
    const code = page.locator("#gi-code");
    const title = page.locator("h1").last();
    const compare = async (): Promise<void> => {
      const token = await api("POST", "/user/tokens", {
        name: "bring walk",
        permissions: {
          contents: "read",
          issues: "read",
          pull_requests: "read",
        },
        repositories: [repo],
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
      key = field(token.body, "id");
      // git asks the helper for the password, so the token is in no argument and no file.
      const config = join(dir, "gitconfig");
      await writeFile(
        config,
        '[credential]\n\thelper = "!f() { echo username=x; echo \\"password=$BRING_WALK_TOKEN\\"; }; f"\n',
      );
      secret = field(token.body, "token");
      // githost's own times, since the page is also as slow as this machine's way to it.
      const told = await fetch(
        `${base}/api/repos/${repo ?? ""}/github-import`,
        {
          headers: { authorization: `Bearer ${secret}` },
        },
      );
      check("how it stands is told", told.ok, told.status);
      if (told.ok) {
        const stands: unknown = await told.json();
        const began = Number(at(stands, "startedAt"));
        const came = at(stands, "code");
        const since = (ms: unknown): string =>
          typeof ms === "number"
            ? `${String(Math.round((ms - began) / 1000))} s`
            : "not yet";
        console.log(
          `  by githost's clock: listed ${since(at(at(came, "here"), "listedAt"))}, last heard of the code ${since(at(came, "heardAt"))}, ended ${since(at(stands, "endedAt"))}; ${String(at(came, "bytes"))} bytes, ${JSON.stringify(at(came, "objects"))}`,
        );
      }
      const [here, there] = await Promise.all([
        refsAt(`${base}/${repo ?? ""}.git`, {
          GIT_CONFIG_GLOBAL: config,
          BRING_WALK_TOKEN: secret,
        }),
        refsAt(github, {}),
      ]);
      // A busy project moves meanwhile: one is right where GitHub had it before the press or has it now.
      const wrong = [...new Set([...there.keys(), ...here.keys()])].filter(
        (ref) => {
          const oid = here.get(ref);
          return oid !== before.get(ref) && oid !== there.get(ref);
        },
      );
      check(
        "every branch and tag is where GitHub has it",
        here.size > 0 && wrong.length === 0,
        `${String(here.size)} here, ${String(there.size)} there, ${String(wrong.length)} wrong`,
      );
      console.log(`  ${String(here.size)} branches and tags compared`);
      // What a ref names may still lack something behind it: git reads the whole of a clone.
      const cloned = Date.now();
      try {
        const git = {
          maxBuffer: 1 << 28,
          env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: config,
            GIT_TERMINAL_PROMPT: "0",
            BRING_WALK_TOKEN: secret,
          },
        };
        const into = join(dir, "clone");
        const url = `${base}/${repo ?? ""}.git`;
        await run("git", ["clone", "-q", "--mirror", url, into], git);
        const took = Math.round((Date.now() - cloned) / 1000);
        await run("git", ["-C", into, "fsck", "--connectivity-only"], git);
        const { stdout } = await run(
          "git",
          ["-C", into, "count-objects", "-v"],
          git,
        );
        check("a whole clone of it is complete", true);
        console.log(
          `  cloned in ${String(took)} s: ${stdout.trim().replaceAll("\n", ", ")}`,
        );
      } catch {
        // Its words may hold the request.
        check("a whole clone of it is complete", false);
      }
    };
    /** The files in Git LFS that `commits` point to, each asked of githost as git-lfs does. */
    const compareFiles = async (
      whose: string,
      commits: readonly string[],
    ): Promise<void> => {
      const { stdout } = await run(
        "git",
        [
          "-C",
          join(dir, "clone"),
          "grep",
          "-h",
          "-E",
          "^(oid sha256:|size )",
          ...commits,
        ],
        { maxBuffer: 1 << 28 },
      ).catch(() => ({ stdout: "" }));
      const pointers = new Map(
        [...stdout.matchAll(/^oid sha256:([0-9a-f]{64})\nsize (\d+)$/gm)].map(
          ([, oid = "", size = ""]) => [oid, Number(size)] as const,
        ),
      );
      const stands: unknown = await (
        await fetch(`${base}/api/repos/${repo ?? ""}/github-import`, {
          headers: { authorization: `Bearer ${secret}` },
        })
      ).json();
      console.log(`  files in Git LFS: ${JSON.stringify(at(stands, "files"))}`);
      const asked = [...pointers].slice(0, 100);
      if (asked.length === 0) return;
      const batch = await fetch(
        `${base}/${repo ?? ""}.git/info/lfs/objects/batch`,
        {
          method: "POST",
          headers: {
            accept: "application/vnd.git-lfs+json",
            "content-type": "application/vnd.git-lfs+json",
            authorization: `Basic ${btoa(`x:${secret}`)}`,
          },
          body: JSON.stringify({
            operation: "download",
            transfers: ["basic"],
            objects: asked.map(([oid, size]) => ({ oid, size })),
          }),
        },
      );
      const objects = at(await batch.json(), "objects");
      let right = 0;
      for (const object of Array.isArray(objects) ? objects : []) {
        const download = at(at(object, "actions"), "download");
        const href = at(download, "href");
        if (typeof href !== "string") continue;
        const got = await fetch(href, {
          headers: {
            ...headersOf(at(download, "header")),
            // Where storage can't be read directly it's githost's own address, which git-lfs signs in to as well.
            ...(new URL(href).origin === new URL(base).origin
              ? { authorization: `Basic ${btoa(`x:${secret}`)}` }
              : {}),
          },
        });
        const hash = createHash("sha256");
        hash.update(new Uint8Array(await got.arrayBuffer()));
        if (hash.digest("hex") === at(object, "oid")) right++;
      }
      check(
        `each file ${whose} in Git LFS is here, and is what its pointer says`,
        right === asked.length,
        `${String(right)} of ${String(asked.length)}`,
      );
    };
    let last = "";
    let shares = 0;
    let compared = false;
    let pictured = 0;
    let heading = "";
    while (Date.now() - pressed < WAIT * 60_000) {
      heading = await title.innerText();
      const said = (await now.allInnerTexts()).join(" ").replace(/\s+/g, " ");
      const bar = page.locator("progress.cc-bar");
      const share =
        (await bar.count()) === 1 ? await bar.getAttribute("value") : null;
      if (share !== null) shares++;
      const line = `${heading}: ${said}${share === null ? "" : ` [bar ${share}]`}`;
      if (line !== last) {
        console.log(`  ${after()} ${line}`);
        last = line;
        if (Date.now() - pictured > 15_000) {
          pictured = Date.now();
          await shot(`2-at-${after().replace(" ", "")}`, true);
        }
      }
      if (!compared && (await code.isVisible())) {
        compared = true;
        console.log(`  ${after()} ${await code.innerText()}`);
        await shot("3-code-here", true);
        // Before the clone, which may take long enough to read a thousand pull requests meanwhile.
        if (CODE_ONLY) {
          await page.getByRole("button", { name: "Stop", exact: true }).click();
          await page.locator("#gi-now").waitFor({ state: "detached" });
          console.log(`  ${after()} stopped: ${await title.innerText()}`);
        }
        if (LEAVE) break;
        await compare();
        if (CODE_ONLY) break;
      }
      if (heading !== "Copying from GitHub") break;
      await page.waitForTimeout(1000);
    }
    check("its code came", compared, last);
    // Only a project large enough to be watched has one: a small one's code is here before the page asks again.
    if (SHARE)
      check(
        "the page said how much of the code had arrived",
        shares > 1,
        shares,
      );
    if (!CODE_ONLY && !LEAVE)
      check("it all came", heading === "Copied from GitHub", heading);
    if (compared && !CODE_ONLY && !LEAVE)
      await compareFiles("its default branch keeps", ["HEAD"]);
    if (compared && OLDER) {
      step("asks for the older large files");
      await page.reload();
      await shot("4-older-there", true);
      const press = page.getByRole("button", { name: "Bring them too" });
      const from = Date.now();
      await press.click();
      while (Date.now() - from < WAIT * 60_000) {
        heading = await title.innerText();
        if (heading === "Copied from GitHub" && (await press.count()) === 0)
          break;
        await page.waitForTimeout(1000);
      }
      console.log(
        `  ${String(Math.round((Date.now() - from) / 1000))} s after the press: ${heading}`,
      );
      await shot("4-older-here", true);
      const { stdout } = await run("git", [
        "-C",
        join(dir, "clone"),
        "rev-list",
        "--all",
      ]);
      await compareFiles("its whole history keeps", stdout.trim().split("\n"));
    }
    // What it says of a copy that failed is what there is to learn from it, so the repository stays then.
    keep = LEAVE || !compared;
    if (!compared)
      console.log(
        `  its page: ${(await page.locator("main").innerText()).replace(/\s+/g, " ").slice(0, 1500)}`,
      );
    await shot("4-how-it-went", true);
    const stands = await api("GET", `/repos/${repo}`);
    console.log(
      `  ${after()} ended; its size here: ${String(at(stands.body, "size"))} KB`,
    );
    await page.goto(`${base}/${repo}`);
    await shot("5-front", true);
  } finally {
    step("deletes what it made");
    await rm(dir, { recursive: true, force: true });
    if (key !== undefined) await api("DELETE", `/user/tokens/${key}`);
    if (repo !== undefined && keep) {
      console.log(
        `  it's kept, to be looked at with HERE=${repo}, which deletes it once all of it came`,
      );
    } else if (repo !== undefined) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
  }
}
