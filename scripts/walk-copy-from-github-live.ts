// A walk of githost.ai for githost/githost#605: a test account moves a small public repository here from GitHub by the
// guide's commands, then has Copy from GitHub bring its issues and pull requests, with no GitHub token.
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-copy-from-github-live.ts
//
// FROM=<owner/name> is what it copies, sindresorhus/yocto-queue unless you say. It makes one private repository, since what
// it brings is other people's conversations, and one token to push with, and deletes both. With LEAVE=1 a copy that
// isn't done in WAIT minutes (12 unless you say) is left to go on, and its repository's name printed; HERE=<that name>
// looks at it later, and deletes it once it's done. It prints counts and times, and never what anybody wrote.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { LiveWalk } from "./live.ts";

const run = promisify(execFile);
const FROM = process.env["FROM"] ?? "sindresorhus/yocto-queue";
const LEAVE = process.env["LEAVE"] === "1";
const WAIT = Number(process.env["WAIT"] ?? "12");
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

export default async function walk({
  page,
  base,
  step,
  check,
  shot,
  api,
}: LiveWalk): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "copy-walk-"));
  let repo = process.env["HERE"];
  let key: string | undefined;
  let keep = false;
  try {
    if (repo === undefined) {
      step("makes a private repository");
      const made = await api("POST", "/user/repos", {
        name: "walk-60-copy-" + Date.now().toString(36),
        private: true,
      });
      check("the repository is made", made.status === 201, made.status);
      repo = field(made.body, "full_name");
      // Said at once: if this is killed, nothing here deletes it, and deleting it ends the copy too.
      console.log(`  delete it by hand if this is cut off: ${repo}`);
    }

    step("makes a token to push and read with");
    const token = await api("POST", "/user/tokens", {
      name: "copy walk",
      permissions: {
        contents: "write",
        workflows: "write",
        issues: "read",
        pull_requests: "read",
      },
      repositories: [repo],
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    key = field(token.body, "id");
    const secret = field(token.body, "token");

    const standing = async (): Promise<unknown> => {
      const r = await fetch(`${base}/api/repos/${repo ?? ""}/github-import`, {
        headers: { authorization: `Bearer ${secret}` },
      });
      if (!r.ok) throw new Error("how it stands: " + String(r.status));
      return r.json();
    };
    const said = (s: unknown): string =>
      JSON.stringify({
        state: at(s, "state"),
        list: at(s, "list"),
        waiting: typeof at(s, "waitUntil") === "number",
        stopped: at(s, "stopped"),
        came: at(s, "came"),
        reviewed: at(s, "reviewed"),
      });

    const importPage = `${base}/${repo}/import`;
    if (process.env["HERE"] === undefined) {
      step("moves its branches and tags here");
      // git asks the helper for the password, so the token is in no argument and no file.
      const config = join(dir, "gitconfig");
      await writeFile(
        config,
        '[credential]\n\thelper = "!f() { echo username=x; echo \\"password=$COPY_WALK_TOKEN\\"; }; f"\n',
      );
      const git = async (...args: string[]): Promise<void> => {
        try {
          await run("git", args, {
            cwd: dir,
            maxBuffer: 1 << 28,
            env: {
              ...process.env,
              GIT_CONFIG_GLOBAL: config,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_TERMINAL_PROMPT: "0",
              COPY_WALK_TOKEN: secret,
            },
          });
        } catch {
          // Its words may hold the request, so only the command is told.
          throw new Error(`git ${args[0] ?? ""} failed`);
        }
      };
      await git(
        "clone",
        "-q",
        "--mirror",
        `https://github.com/${FROM}.git`,
        "it",
      );
      await git(
        "-C",
        "it",
        "push",
        "-q",
        `${base}/${repo}.git`,
        "refs/heads/*:refs/heads/*",
        "refs/tags/*:refs/tags/*",
      );

      step("starts the copy on the page");
      await page.goto(importPage);
      await shot("1-before", true);
      await page.fill("#gi-repo", FROM);
      await page.click("button[value=start]");
      await page
        .getByRole("heading", { name: /Reading|Waiting|What came/ })
        .first()
        .waitFor({ timeout: 60_000 });
      await shot("2-started", true);
    }

    step("leaves the page, and waits for the copy");
    // As somebody would with a long one. It's told apart from the page by what the API says meanwhile.
    await page.goto("about:blank");
    const back = async (name: string): Promise<void> => {
      await page.goto(importPage);
      await shot(name, true);
      await page.goto("about:blank");
    };
    const seen = new Set<string>();
    const once = async (name: string, when: boolean): Promise<void> => {
      if (!when || seen.has(name)) return;
      seen.add(name);
      await back(name);
    };
    const from = Date.now();
    let last = "";
    let s = await standing();
    for (;;) {
      const now = said(s);
      if (now !== last)
        console.log(
          `  ${String(Math.round((Date.now() - from) / 1000))} s ${now}`,
        );
      last = now;
      if (at(s, "state") !== "running" || Date.now() - from > WAIT * 60_000)
        break;
      await once("2-back-after-a-while", Date.now() - from > 45_000);
      await once(
        "2-waiting-for-github",
        typeof at(s, "waitUntil") === "number",
      );
      await once("2-reading-reviews", Number(at(s, "reviewed")) > 20);
      await new Promise((d) => setTimeout(d, 5000));
      s = await standing();
    }
    await page.goto(importPage);
    await shot("3-how-it-went", true);
    if (at(s, "state") === "running" && LEAVE) {
      keep = true;
      console.log(`  still copying, and left to: HERE=${repo}`);
      return;
    }
    check("it's done", at(s, "state") === "done", at(s, "state"));
    console.log("  what didn't come:", JSON.stringify(at(s, "missed")));
    const started = at(s, "startedAt");
    const ended = at(s, "endedAt");
    if (typeof started === "number" && typeof ended === "number")
      console.log(
        `  it took ${String(Math.round((ended - started) / 1000))} s`,
      );

    step("reads what came");
    const listed = await api(
      "GET",
      `/repos/${repo}/issues?state=all&per_page=100`,
    );
    const all: readonly unknown[] = Array.isArray(listed.body)
      ? listed.body
      : [];
    check("the list has some", all.length > 0, all.length);
    check(
      "each is by somebody on GitHub, on the day they wrote it",
      all.every(
        (i) =>
          at(at(i, "user"), "type") === "Mannequin" &&
          Date.parse(field(i, "created_at")) < Date.now() - 3_600_000,
      ),
    );
    await page.goto(`${base}/${repo}`);
    await shot("4-front", true);
    await page.goto(`${base}/${repo}/issues?q=is%3Aissue`);
    await shot("5-issues", true);
    await page.goto(`${base}/${repo}/pulls?q=is%3Apr`);
    await shot("6-pulls", true);
    const most = (pull: boolean): string | undefined => {
      const of = all
        .filter((i) => (at(i, "pull_request") !== undefined) === pull)
        .toSorted(
          (a, b) => Number(at(b, "comments")) - Number(at(a, "comments")),
        );
      return of[0] === undefined ? undefined : field(of[0], "number");
    };
    const issue = most(false);
    const pull = most(true);
    if (issue !== undefined) {
      await page.goto(`${base}/${repo}/issues/${issue}`);
      await shot("7-issue", true);
    }
    if (pull !== undefined) {
      await page.goto(`${base}/${repo}/pull/${pull}`);
      await shot("8-pull", true);
    }
    await page.goto(`${base}/${repo}/releases`);
    await shot("10-releases", true);
    // Every page with somebody's pictures on it: how many there are, and how many didn't load. githost
    // draws a box of 150 by 22 for one it couldn't get (image-proxy/serve.ts).
    const broken: string[] = [];
    let pictures = 0;
    for (const i of all.slice(0, 40)) {
      if (!/!\[|<img/.test(String(at(i, "body")))) continue;
      const kind = at(i, "pull_request") === undefined ? "issues" : "pull";
      await page.goto(`${base}/${repo}/${kind}/${field(i, "number")}`);
      await page.waitForTimeout(3000);
      const [n, bad] = await page.evaluate<[number, number]>(
        "(() => { const all = [...document.querySelectorAll('.markdown img, .md img, article img')]; return [all.length, all.filter((x) => x.complete && (x.naturalWidth === 0 || (x.naturalWidth === 150 && x.naturalHeight === 22))).length]; })()",
      );
      pictures += n;
      if (bad > 0) {
        broken.push(`#${field(i, "number")}`);
        if (broken.length === 1) await shot("11-picture-missing", true);
      }
    }
    console.log(
      `  pictures: ${String(pictures)}; missing on ${broken.length === 0 ? "none" : broken.join(", ")}`,
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(importPage);
    await shot("9-phone", true);
  } finally {
    step("deletes what it made");
    await rm(dir, { recursive: true, force: true });
    if (key !== undefined) await api("DELETE", `/user/tokens/${key}`);
    if (repo !== undefined && !keep) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
  }
}
