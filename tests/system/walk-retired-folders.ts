// A walk, not a test: the folders retired agents left in a person's codespace, from githostd's look at them to the
// codespace's settings, where that person deletes one (githost/githost#778). In a real container, with a stand-in for
// the model.
//
//   npx playwright-core install --with-deps chromium &&
//     docker build --target agent -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-retired-folders.ts      (Linux, away.ts)
//
// drafter leaves a file outside any repository and one in its clone it never committed; tidy leaves nothing; late is
// retired while the codespace sleeps. WALK_PICTURES=1 prints the settings page on the way, as walk-app.ts does.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromium } from "playwright-core";
import { servePort } from "../port.ts";
import { standIn } from "../runner/container/stand-in.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

/** This checkout, as its containers are labeled: another's walk may be running beside this one. */
const ROOT = join(import.meta.dirname, "../..");
/** This machine, from a container: on Linux it shares this one's network (agent-container-host.ts). */
const MACHINE =
  process.platform === "linux" ? "127.0.0.1" : "host.docker.internal";
const PERSON = "rhea";
const REPO = `${PERSON}/garden`;
const HOME = "/home/agent"; // paths-ok: the image's own user
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

let failed = false;
const check = (what: string, ok: boolean, got: unknown = ""): void => {
  if (!ok) failed = true;
  console.log(
    `${ok ? "ok    " : "FAILED"} ${what}: ${(typeof got === "string" ? got : JSON.stringify(got)).slice(0, 1500)}`,
  );
};
const field = (v: unknown, ...keys: readonly (string | number)[]): unknown => {
  let at: unknown = v;
  for (const k of keys)
    at = typeof at === "object" && at !== null ? Reflect.get(at, k) : undefined;
  return at;
};
async function until<T>(
  what: string,
  f: () => T | undefined | Promise<T | undefined>,
  seconds = 180,
): Promise<T> {
  const began = Date.now();
  while (Date.now() - began < seconds * 1000) {
    const v = await f();
    if (v !== undefined) {
      console.log(
        `       ${what}, after ${String(Math.round((Date.now() - began) / 1000))} s`,
      );
      return v;
    }
    await sleep(1000);
  }
  throw new Error("never: " + what);
}

const model = createServer((req, res) => {
  void standIn.handle(req, res, (req.url ?? "/").split("?")[0] ?? "/");
});
await new Promise<void>((ok) => model.listen(0, "0.0.0.0", ok));

const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => said.push(l));
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    said.push(l);
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});

let token = "";
let session = "";
async function rest(
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(`${BASE}/api/v3${path}`, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 600)}`,
    );
  return text === "" ? null : JSON.parse(text);
}

const containers = (): readonly string[] =>
  execFileSync(
    "docker",
    ["ps", "-q", "--filter", `label=githost.agent-containers=${ROOT}`],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter((id) => id !== "");
const inside = (script: string, user = "agent"): string => {
  for (let tries = 0; ; tries++)
    try {
      return execFileSync(
        "docker",
        ["exec", "-u", user, containers()[0] ?? "", "bash", "-c", script],
        { encoding: "utf8", stdio: "pipe" },
      ).trim();
    } catch (e) {
      // It's paused for a moment whenever its disk is saved.
      if (tries === 60 || !String(e).includes("is paused")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
};

try {
  if (!ready) throw new Error("serve exited before ready");
  ({ token, session } = await claimFirstAdminSession(BASE, code, PERSON));
  const repo = await rest("POST", "/user/repos", {
    name: "garden",
    private: true,
    auto_init: true,
  });
  const created = await rest("POST", "/user/codespaces", {
    repository_id: field(repo, "id"),
    ref: "main",
    machine: "standard-1",
  });
  const name = String(field(created, "name"));
  const reaches = (state: string): Promise<true> =>
    until(
      `the codespace is ${state}`,
      async () =>
        field(await rest("GET", `/user/codespaces/${name}`), "state") === state
          ? true
          : undefined,
      600,
    );
  await reaches("Available");
  const settle = (): void => {
    const settings = JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: `http://${MACHINE}:${String((model.address() as AddressInfo).port)}`,
      },
      permissions: { allow: ["Bash(echo:*)"] },
    });
    // Anthropic itself is out of reach: it would refuse the made-up sign-in, and that reads as nobody signed in.
    inside(
      `mkdir -p /etc/claude-code && printf %s '${settings}' > /etc/claude-code/managed-settings.json && ` +
        "echo '127.0.0.1 api.anthropic.com platform.claude.com claude.ai console.anthropic.com statsig.anthropic.com' >> /etc/hosts",
      "root",
    );
  };
  settle();
  const signIn = JSON.stringify({
    claudeAiOauth: {
      accessToken: "made-up-access",
      refreshToken: "made-up-refresh",
      expiresAt: Date.now() + 8 * 3600_000,
      scopes: ["user:inference", "user:profile"],
      subscriptionType: "max",
    },
  });
  inside(
    `umask 077; printf %s '${signIn}' > ${HOME}/.claude/.credentials.json`,
  );

  // ---- the page ----
  const at = `/codespaces/${name}/settings`;
  const cookie = `githost_session=${session}`;
  const words = async (query = ""): Promise<string> =>
    (await (await fetch(BASE + at + query, { headers: { cookie } })).text())
      .replaceAll("&#39;", "'")
      .replace(/<(script|style|svg)[\s\S]*?<\/\1>/g, " ");
  const said1 = (html: string): string => {
    const from = html.indexOf('id="rf-h"');
    return from < 0
      ? ""
      : html
          .slice(from, html.indexOf("</section>", from))
          .replace(/<[^>]*>/g, " ")
          .replace(/\s+/g, " ");
  };
  /** One agent's row, as words; undefined for none. */
  const rowOf = (html: string, agent: string): string | undefined => {
    const from = html.indexOf(`id="folder-${PERSON}/${agent}"`);
    return from < 0
      ? undefined
      : html
          .slice(from, html.indexOf("</li>", from))
          .replace(/^[\s\S]*?<\/a>/, "")
          .replace(/<[^>]*>/g, " ")
          .replace(/\s+/g, " ")
          .trim();
  };
  const row = (agent: string, like: RegExp, seconds = 180): Promise<string> =>
    until(
      `${agent}'s row says ${String(like)}`,
      async () => {
        const r = rowOf(await words(), agent);
        return r !== undefined && like.test(r) ? r : undefined;
      },
      seconds,
    );
  const looked = async (agent: string): Promise<string> =>
    /name="looked" value="(\d+)"/.exec(
      await words(`?folder=${PERSON}/${agent}`),
    )?.[1] ?? "";
  const press = async (
    action: Readonly<Record<string, string>>,
  ): Promise<string> => {
    const res = await fetch(BASE + at, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, origin: BASE },
      body: new URLSearchParams(action),
    });
    return decodeURIComponent(
      (res.headers.get("location") ?? `no redirect: ${String(res.status)}`)
        .replace(at, "")
        .replaceAll("+", " "),
    );
  };
  const picture = async (called: string, query = ""): Promise<void> => {
    if (process.env.WALK_PICTURES !== "1") return;
    const devtools = process.env.PROGRAM_BROWSER;
    const browser = await (devtools === undefined
      ? chromium.launch()
      : chromium.connectOverCDP(devtools));
    for (const [width, colorScheme] of [
      [1440, "light"],
      [390, "dark"],
    ] as const) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme,
      });
      await context.addCookies([
        { name: "githost_session", value: session, url: BASE },
      ]);
      const page = await context.newPage();
      await page.goto(BASE + at + query);
      const image = (
        await page.screenshot({ type: "jpeg", quality: 70, fullPage: true })
      ).toString("base64");
      const parts = image.match(/.{1,8000}/g) ?? [];
      for (const [i, part] of parts.entries())
        console.log(
          `picture ${called}-${String(width)} ${String(i + 1)}/${String(parts.length)} ${part}`,
        );
      await context.close();
    }
    await browser.close();
  };

  // ---- three agents, each done with its first turn ----
  const folders: Record<string, string> = {};
  for (const agent of ["drafter", "tidy", "late"]) {
    await rest("POST", "/user/agents", {
      name: agent,
      repositories: [REPO],
      role: "write",
    });
    const sessions = `/users/${encodeURIComponent(`${PERSON}/${agent}`)}/sessions`;
    await rest("POST", sessions, {
      runner: name,
      repos: [REPO],
      message: "RUN echo ready",
    });
    folders[agent] = await until(`${agent}'s clone`, () => {
      const git = inside(
        `find ${HOME} -type d -path '*${agent}*/garden/.git' 2>/dev/null | head -1`,
      );
      return git === "" ? undefined : git.replace(/\/garden\/\.git$/, "");
    });
    // On a Mac the container reaches this machine by another name than its clones', and githostd pushes only to githost.
    if (MACHINE !== "127.0.0.1")
      inside(
        `sed -i s/127.0.0.1/${MACHINE}/ ${folders[agent] ?? ""}/garden/.git/config`,
      );
    await until(`${agent}'s first turn is over`, async () =>
      field(await rest("GET", sessions), "sessions", 0, "state") === "asleep"
        ? true
        : undefined,
    );
  }
  const { drafter = "", tidy = "", late = "" } = folders;
  console.log("       folders", JSON.stringify(folders));
  inside(
    `echo plan > ${drafter}/plan.md; echo more > ${drafter}/garden/unsaved.txt; echo late > ${late}/garden/unsaved.txt`,
  );

  // ---- retired while it's up ----
  for (const agent of ["drafter", "tidy"])
    await rest(
      "POST",
      `/users/${encodeURIComponent(`${PERSON}/${agent}`)}/retire`,
    );
  check(
    "drafter's row names its loose file, and where its unpushed work was saved",
    true,
    await row("drafter", /plan\.md.*|saved there, on ended\//),
  );
  const both = await row("drafter", /saved there, on ended\//);
  check("both at once", /plan\.md/.test(both), both);
  const nothing = await row("tidy", /Nothing found that's only here/);
  check("tidy's says that nothing was found", true, nothing);
  check(
    "late, which isn't retired, has no row",
    rowOf(await words(), "late") === undefined,
  );
  await picture("rows");
  await picture("ask", `?folder=${PERSON}/drafter`);

  // ---- deleted as it was seen ----
  const gone = await press({
    action: "clear",
    agent: `${PERSON}/tidy`,
    looked: await looked("tidy"),
  });
  check("tidy's folder is deleted", gone.includes("is deleted"), gone);
  check(
    "it's gone from the disk, and drafter's isn't",
    inside(`ls -d ${tidy} ${drafter} 2>/dev/null || true`) === drafter,
  );
  await until("the page without tidy", async () =>
    rowOf(await words(), "tidy") === undefined ? true : undefined,
  );

  // ---- changed since it was seen ----
  const old = await looked("drafter");
  inside(`echo new > ${drafter}/new.md`);
  const refused = await press({
    action: "clear",
    agent: `${PERSON}/drafter`,
    looked: old,
  });
  check(
    "drafter's, changed since, is refused and asked about again",
    refused.includes(`was=${old}`),
    refused,
  );
  check("and it's still there", inside(`ls ${drafter}`).includes("new.md"));
  await row("drafter", /new\.md/);
  const again = await words(`?folder=${PERSON}/drafter&was=${old}`);
  check(
    "the second question says what changed since",
    again.includes("Here is what githost found since") &&
      again.includes("new.md"),
    said1(again),
  );
  await picture("again", `?folder=${PERSON}/drafter&was=${old}`);

  // ---- retired while it sleeps ----
  await rest("POST", `/user/codespaces/${name}/stop`);
  await reaches("Shutdown");
  await rest("POST", `/users/${encodeURIComponent(`${PERSON}/late`)}/retire`);
  const asleep = await words();
  check(
    "asleep, one Start stands above the list and nothing offers Delete",
    /value="start"/.test(asleep) && !asleep.includes("'s folder…"),
    said1(asleep),
  );
  await until(
    "late's row, asleep",
    async () => (rowOf(await words(), "late") === undefined ? undefined : true),
    60,
  ).then(
    async () => {
      const r = rowOf(await words(), "late") ?? "";
      check(
        "late's says its work is saved at the next start",
        r.includes("githost saves what late hadn't pushed"),
        r,
      );
    },
    () => {
      check("late's row, while the codespace sleeps", false, "it has none");
    },
  );
  await picture("asleep");
  console.log("       Start:", await press({ action: "start" }));
  await reaches("Available");
  check(
    "once it's up, late's work is saved and its row says where",
    true,
    await row("late", /saved there, on ended\//, 420),
  );
  const last = await press({
    action: "clear",
    agent: `${PERSON}/drafter`,
    looked: await looked("drafter"),
  });
  check("drafter's folder goes too", last.includes("is deleted"), last);
} catch (e) {
  failed = true;
  console.log(`FAILED ${String(e)}`);
  console.log("--- serve, last lines ---\n" + said.slice(-60).join("\n"));
  const [id] = containers();
  if (id !== undefined)
    try {
      console.log(
        execFileSync("docker", ["logs", "--tail", "60", id], {
          encoding: "utf8",
        }),
      );
      console.log(
        inside(
          `grep -h '"retire\\|kept\\|ended' ${HOME}/.githost-runner/records.jsonl | tail -c 6000`,
        ),
      );
    } catch (error) {
      console.log("couldn't look inside: " + String(error));
    }
} finally {
  serve.kill("SIGTERM");
  await new Promise((r) => serve.once("exit", r));
  for (const id of containers())
    execFileSync("docker", ["rm", "-f", "-v", id], { stdio: "ignore" });
  await idp.close();
  model.close();
}
console.log(failed ? "\nwalk: FAILED" : "\nwalk: passed");
process.exit(failed ? 1 : 0);
