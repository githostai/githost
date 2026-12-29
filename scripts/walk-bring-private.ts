// A private project brought from GitHub by the form, on a phone (githost#1180), from a made-up GitHub on loopback that
// shows it only to whoever sends its token, its code included: no token, a wrong one, the right one, and one that stops
// working partway with another in its place. Then who can see it here, where the token went, and that it's gone.
//
//   GITHOST_GITHUB_API=http://127.0.0.1:7831 GITHOST_GITHUB=http://127.0.0.1:7831 SEED_TRIALS=0 SEED_TAIL=0 \
//     SEED_TRANSCRIPT=20 LOOK_OUT=<folder> node scripts/look.ts [--webkit] --walk scripts/walk-bring-private.ts
//
// It isn't GitHub: what a real token may do there, and how GitHub refuses one, it only plays.
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { Locator } from "playwright-core";
import type { Walk } from "./look.ts";

const run = promisify(execFile);
export const minutes = 12;
const PHONE = { width: 390, height: 844 };
/** Made here each time, so none is written down. */
const madeUp = (): string =>
  ["github", "pat", randomBytes(24).toString("hex")].join("_");
const RIGHT = madeUp();
const NEXT = madeUp();
const WRONG = madeUp();
const octocat = { id: 583231, login: "octocat" };
const issues = [
  "Reader loses its place after a reload",
  "Say which station a reading came from",
].map((title, i) => ({
  number: i + 1,
  title,
  body: "It happens on a phone.",
  user: octocat,
  state: "open",
  labels: [],
  assignees: [],
  reactions: { total_count: 0 },
  created_at: new Date(Date.UTC(2026, 2, 1 + i)).toISOString(),
  updated_at: new Date(Date.UTC(2026, 2, 1 + i)).toISOString(),
}));

interface Asked {
  readonly what: string;
  /** The token sent with it, however it was sent. */
  readonly token: string | undefined;
}

/** The token in a request: as the API takes it, or as git sends a password. */
function tokenOf(req: IncomingMessage): string | undefined {
  const [how, value = ""] = (req.headers.authorization ?? "").split(" ");
  if (how?.toLowerCase() === "bearer") return value;
  if (how?.toLowerCase() !== "basic") return undefined;
  return Buffer.from(value, "base64").toString("utf8").split(":")[1];
}

/** git's own server, as a web server runs it. */
function gitAnswers(
  root: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const git = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      REQUEST_METHOD: req.method ?? "GET",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"] ?? ""),
      GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  req.pipe(git.stdin);
  const out: Buffer[] = [];
  git.stdout.on("data", (d: Buffer) => out.push(d));
  git.on("close", () => {
    const all = Buffer.concat(out);
    const end = all.indexOf("\r\n\r\n");
    let status = 200;
    for (const line of all.subarray(0, end).toString("utf8").split("\r\n")) {
      const at = line.indexOf(":");
      const [name, value] = [line.slice(0, at), line.slice(at + 1).trim()];
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
      else res.setHeader(name, value);
    }
    res.writeHead(status);
    res.end(all.subarray(end + 4));
  });
}

/** Private ones: whole; a token that ends; one that lacks permissions; one that ends sooner; issues turned off; a list not shown. */
const PROJECTS: readonly string[] = [
  "harbor-notes",
  "harbor-plans",
  "harbor-locked",
  "harbor-drafts",
  "harbor-quiet",
  "harbor-shy",
];

/** The private projects, each with three commits, two branches and a tag each, in `root`. */
function projects(root: string): void {
  const work = join(root, "work");
  mkdirSync(join(root, "tides"), { recursive: true });
  const git = (...args: string[]): void => {
    execFileSync(
      "git",
      [
        "-c",
        "user.name=octocat",
        "-c",
        "user.email=octocat@example.com",
        "-C",
        work,
        ...args,
      ],
      { stdio: "ignore" },
    );
  };
  mkdirSync(work);
  git("init", "-q", "-b", "main");
  for (const [file, text] of [
    ["README.md", "# Harbor notes\n\nWhat the harbors told us.\n"],
    ["stations.csv", "station,height\nnorth,2.1\n"],
    ["read.ts", "export const read = (): number => 2.1;\n"],
  ] as const) {
    writeFileSync(join(work, file), text);
    git("add", ".");
    git("commit", "-qm", `Add ${file}`);
  }
  git("tag", "v1");
  git("branch", "southern-harbors", "HEAD~1");
  for (const name of PROJECTS)
    execFileSync(
      "git",
      ["clone", "-q", "--bare", work, join(root, "tides", `${name}.git`)],
      { stdio: "ignore" },
    );
}

const refsIn = (text: string): string =>
  text
    .split("\n")
    .filter((l) => /\trefs\/(heads|tags)\//.test(l) && !l.endsWith("^{}"))
    .toSorted()
    .join("\n");

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check, context } = w;
  const at = process.env["GITHOST_GITHUB_API"];
  if (at === undefined || process.env["GITHOST_GITHUB"] !== at)
    throw new Error(
      "GITHOST_GITHUB_API and GITHOST_GITHUB both say where the made-up GitHub is",
    );
  const root = mkdtempSync(join(tmpdir(), "made-up-github-"));
  projects(root);
  const asked: Asked[] = [];
  /** The projects whose first token has ended. */
  const over1 = new Set<string>();
  /** What was asked with the first token, of each project. */
  const withFirst = new Map<string, string[]>();
  const github = createServer((req, res) => {
    const url = new URL(req.url ?? "/", at);
    const token = tokenOf(req);
    asked.push({ what: `${req.method ?? ""} ${url.pathname}`, token });
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const [, api, name = "", list] =
      /^(\/repos)?\/tides\/([^/]+?)(?:\.git)?(?:\/(.+))?$/.exec(url.pathname) ??
      [];
    const what = api === undefined ? "code" : (list ?? "itself");
    const before = withFirst.get(name) ?? [];
    if (token === RIGHT) withFirst.set(name, [...before, what]);
    // The first token ends partway through harbor-plans, once its code has come, and before harbor-drafts' copy begins,
    // once the form's four questions are answered.
    const over =
      (name === "harbor-plans" &&
        what === "issues" &&
        before.includes("code")) ||
      (name === "harbor-drafts" && before.length >= 4) ||
      over1.has(name);
    if (over && token === RIGHT) over1.add(name);
    const taken = token === NEXT || (token === RIGHT && !over);
    if (token !== undefined && !taken)
      return send(401, { message: "Bad credentials" });
    if (token === undefined || !PROJECTS.includes(name)) {
      if (api === undefined)
        res.setHeader("www-authenticate", 'Basic realm="GitHub"');
      return send(api === undefined ? 401 : 404, { message: "Not Found" });
    }
    if (api === undefined) return gitAnswers(root, url, req, res);
    // harbor-locked's first token was made without two of its permissions, and GitHub says so. harbor-shy's lacks one, and
    // GitHub answers as if there were none, which could be anything.
    const parts = /^(issues|pulls)(\/|$)/.exec(list ?? "")?.[1];
    if (token === RIGHT && name === "harbor-locked" && parts !== undefined)
      return send(403, {
        message: "Resource not accessible by personal access token",
      });
    if (token === RIGHT && name === "harbor-shy" && parts === "pulls")
      return send(404, { message: "Not Found" });
    // Nobody can read issues that are turned off, whatever their token.
    if (name === "harbor-quiet" && parts === "issues")
      return send(410, { message: "Issues are disabled for this repo" });
    if (list === undefined)
      return send(200, {
        full_name: `tides/${name}`,
        private: true,
        size: 12,
        default_branch: "main",
        description: "What the harbors told us",
        homepage: "",
        topics: [],
      });
    if (list === "releases/latest") return send(404, {});
    const newest = url.searchParams.get("direction") === "desc";
    send(200, list !== "issues" ? [] : newest ? issues.slice(-1) : issues);
  });
  await new Promise<void>((ready) =>
    github.listen(Number(new URL(at).port), "127.0.0.1", ready),
  );

  page.setDefaultTimeout(45_000);
  const safari = context.browser()?.browserType().name() === "webkit";
  const push = (what: Locator): Promise<void> =>
    safari ? what.tap() : what.click();
  const four = async (name: string): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const size of [{ width: 1440, height: 900 }, PHONE]) {
        await page.emulateMedia({ colorScheme });
        await page.setViewportSize(size);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(size.width)}`, over <= 0, over);
        await shot(`${name}-${String(size.width)}-${colorScheme}`, true);
      }
    await page.emulateMedia({ colorScheme: "light" });
  };
  const words = async (): Promise<string> =>
    (await page.locator("main").innerText())
      .replace(/\s+/g, " ")
      .replaceAll("’", "'");
  const project = page.getByLabel("Project on GitHub", { exact: true });
  const field = page.getByLabel("GitHub token", { exact: true });
  const press = page.getByRole("button", { name: "Copy it here" });
  /** The copy's page once it has ended, whichever way: it follows the copy by itself. */
  const ended = async (title: string): Promise<void> => {
    await page
      .getByRole("heading", { level: 1, name: title })
      .waitFor({ timeout: 180_000 })
      .catch(() => undefined);
    const text = await words();
    check(`it ends as "${title}"`, text.includes(title), text.slice(0, 900));
  };

  try {
    await page.setViewportSize(PHONE);
    await page.goto(`${base}/new/import`);
    await project.fill("https://github.com/tides/harbor-notes");
    await push(press);
    await page.getByText(/GitHub shows nobody a project/).waitFor();
    await push(page.getByText("Is it private on GitHub?", { exact: true }));
    check("without a token, it says where one goes", await field.isVisible());
    await four("1-no-token");
    await page.setViewportSize(PHONE);
    await field.fill(WRONG);
    await push(press);
    await field.and(page.locator("[aria-invalid=true]")).waitFor();
    check(
      "a wrong token is refused and not written back",
      (await field.inputValue()) === "",
      (await words()).slice(0, 700),
    );
    await four("2-wrong-token");
    await page.setViewportSize(PHONE);
    await field.fill(RIGHT);
    await push(press);
    await page.waitForURL(/\/harbor-notes\/import$/);
    const mine = new URL(page.url()).pathname.replace(/\/import$/, "");
    await ended("Copied from GitHub");
    await four("3-done");

    // All of it, and for nobody else.
    const here = async (path: string, token?: string): Promise<Response> =>
      fetch(
        base + path,
        token === undefined
          ? {}
          : { headers: { authorization: `Bearer ${token}` } },
      );
    const [there, came] = await Promise.all([
      run("git", ["ls-remote", join(root, "tides", "harbor-notes.git")]),
      run("git", [
        "ls-remote",
        `${base.replace("://", `://mara:${seed.token}@`)}${mine}.git`,
      ]),
    ]);
    check(
      "every branch and tag is here, each where GitHub has it",
      refsIn(there.stdout).split("\n").length === 3 &&
        refsIn(there.stdout) === refsIn(came.stdout),
      refsIn(came.stdout),
    );
    const got = (await (
      await here(`/api/v3/repos${mine}/issues`, seed.token)
    ).json()) as { title: string }[];
    check(
      "its two issues are here",
      issues.every((i) => got.some((g) => g.title === i.title)),
      got.map((g) => g.title),
    );
    const repo = (await (
      await here(`/api/v3/repos${mine}`, seed.token)
    ).json()) as { private: boolean };
    check("it's private here, with nothing chosen", repo.private);
    const strangers = await Promise.all(
      [
        mine,
        `${mine}/import`,
        `${mine}.git/info/refs?service=git-upload-pack`,
      ].map(async (p) => (await here(p)).status),
    );
    check(
      "nobody signed out sees it, its copy's page or its code",
      strangers.every((s) => s === 404 || s === 401),
      strangers,
    );

    // Partway: the first token stops working once the code is here and the issues are asked for.
    await page.setViewportSize(PHONE);
    await page.goto(`${base}/new/import`);
    await project.fill("https://github.com/tides/harbor-plans");
    await push(page.getByText("Is it private on GitHub?", { exact: true }));
    await field.fill(RIGHT);
    await push(press);
    await page.waitForURL(/\/harbor-plans\/import$/);
    await field.waitFor({ timeout: 180_000 });
    check(
      "stopped, it says the token is why, and takes another",
      /token/i.test(
        (await page.locator("h1").last().innerText()) + (await words()),
      ) && (await field.isVisible()),
      (await words()).slice(0, 900),
    );
    await four("4-token-stopped");
    await page.setViewportSize(PHONE);
    const before = asked.length;
    await field.fill(NEXT);
    await push(page.locator('button[name="action"][value="start"]'));
    await ended("Copied from GitHub");
    check(
      "it goes on with the new token alone",
      asked.slice(before).every((a) => a.token === NEXT),
      asked
        .slice(before)
        .filter((a) => a.token !== NEXT)
        .map((a) => a.what),
    );
    await four("5-went-on");

    /** The form filled in for `name` with `token`, and pressed. */
    const bring = async (name: string, token: string): Promise<void> => {
      await page.setViewportSize(PHONE);
      await page.goto(`${base}/new/import`);
      await project.fill(`https://github.com/tides/${name}`);
      await push(page.getByText("Is it private on GitHub?", { exact: true }));
      await field.fill(token);
      await push(press);
    };
    const goOn = page.locator('button[name="action"][value="start"]');
    const owner = mine.split("/")[1] ?? "";

    // A token that shows the project and not its issues or pull requests: said on the form, before anything is made.
    await bring("harbor-locked", RIGHT);
    await page
      .getByText(/can read the code, but not the issues or pull requests/)
      .waitFor();
    check(
      "a token that lacks permissions leaves nothing behind",
      (await here(`/api/v3/repos/${owner}/harbor-locked`, seed.token))
        .status === 404,
    );
    await four("6-token-lacks");
    await page.setViewportSize(PHONE);
    await field.fill(NEXT);
    await push(press);
    await page.waitForURL(/\/harbor-locked\/import$/);
    await ended("Copied from GitHub");

    // A token that ends between the form's questions and the copy's start.
    await bring("harbor-drafts", RIGHT);
    await page.waitForURL(/\/harbor-drafts\/import\?/);
    check(
      "a token that ended as it was sent: the page says why, and takes another",
      (await words()).includes("The copy didn't begin.") &&
        (await field.isVisible()),
      (await words()).slice(0, 900),
    );
    await four("7-not-begun");
    await page.setViewportSize(PHONE);
    await field.fill(NEXT);
    await push(goOn);
    await ended("Copied from GitHub");

    // Issues turned off there aren't the token's doing.
    await bring("harbor-quiet", RIGHT);
    await page.waitForURL(/\/harbor-quiet\/import$/);
    await ended("Copied from GitHub");

    // Pull requests that GitHub answers for as if there were none: it goes as far as it can, and says where it stopped.
    await bring("harbor-shy", RIGHT);
    await page.waitForURL(/\/harbor-shy\/import$/);
    await ended("The copy from GitHub stopped");
    check(
      "it names what GitHub didn't show",
      (await words()).includes(
        "GitHub doesn't show githost the pull requests.",
      ),
      (await words()).slice(0, 900),
    );
    check(
      "and that the code came, before what didn't",
      (await words()).includes(
        "The code. None of the issues or pull requests yet.",
      ),
    );
    await four("8-list-not-shown");
    await page.setViewportSize(PHONE);
    await field.fill(NEXT);
    await push(goOn);
    await ended("Copied from GitHub");

    // Where the tokens went, and that they're gone.
    const code = asked.filter((a) => !a.what.includes(" /repos/"));
    check(
      "code was asked for by those two addresses of each project alone, each time with a token",
      code.length > 0 &&
        code.every(
          (a) =>
            a.token !== undefined &&
            /^(GET \/tides\/harbor-[a-z]+\.git\/info\/refs|POST \/tides\/harbor-[a-z]+\.git\/git-upload-pack)$/.test(
              a.what,
            ),
        ),
      [
        ...new Set(
          code.map(
            (a) =>
              `${a.what} ${a.token === undefined ? "without" : "with"} a token`,
          ),
        ),
      ],
    );
    let rows: unknown[] = [];
    let found: string[] = [];
    await w.whileDown((state) => {
      const files = readdirSync(state, { recursive: true, encoding: "utf8" })
        .map((f) => join(state, f))
        .filter((f) => statSync(f).isFile());
      found = files.filter((f) => {
        const bytes = readFileSync(f);
        return [RIGHT, NEXT, WRONG].some((t) => bytes.includes(t));
      });
      rows = files
        .filter((f) => f.endsWith(".sqlite"))
        .flatMap((f) => {
          const db = new DatabaseSync(f);
          try {
            return db
              .prepare(
                "SELECT 1 FROM sqlite_master WHERE name = 'github_import'",
              )
              .get() === undefined
              ? []
              : db
                  .prepare(
                    "SELECT repository, state, token IS NULL AS gone FROM github_import",
                  )
                  .all();
          } finally {
            db.close();
          }
        });
    });
    check(
      "no token is written anywhere in what githost keeps",
      found.length === 0,
      found,
    );
    check(
      "and the sealed one went when its copy ended",
      rows.length === PROJECTS.length &&
        rows.every(
          (r) =>
            typeof r === "object" && r !== null && "gone" in r && r.gone === 1,
        ),
      rows,
    );
  } finally {
    github.closeAllConnections();
    github.close();
    rmSync(root, { recursive: true, force: true });
  }
}
