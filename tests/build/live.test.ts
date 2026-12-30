// scripts/live.ts: a walk of a deployed githost prints none of the secrets it holds, however it fails, and signs out
// and ends its token whatever happens to it. Each case runs the script against a stand-in githost with made-up
// secrets, makes one thing fail, and looks for every secret in all that was printed. Needs a Chrome, as look.ts does.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { masked } from "../../scripts/live-secrets.ts";
import { SEEN } from "../../scripts/live.ts";

const LIVE = join(import.meta.dirname, "../../scripts/live.ts");
const made = (what: string): string =>
  `${what}${randomBytes(12).toString("hex")}`;

/** Every secret of one case. Nothing printed may hold any of them. */
interface Secrets {
  admin: string;
  token: string;
  cookie: string;
  code: string;
  body: string;
  answer: string;
  endpoint: string;
  proxy: string;
}
let secret: Secrets;
/** What the stand-in githost has been asked, and what it holds. */
let asked: string[] = [];
let signedIn = false;
let tokenLives = false;
let note = "";
/** What this case breaks. */
let broken: "link" | "code" | "sign-out" | undefined;
let server: Server;
let origin = "";
let folder = "";

const read = async (request: IncomingMessage): Promise<string> => {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
};

before(async () => {
  folder = mkdtempSync(join(tmpdir(), "live-test-"));
  server = createServer((request, response) => {
    void (async () => {
      const text = await read(request);
      const url = new URL(request.url ?? "/", "http://stand-in");
      const act = `${request.method ?? ""} ${url.pathname}`;
      asked.push(act);
      const bearer = request.headers.authorization?.slice("Bearer ".length);
      const inBrowser =
        signedIn && (request.headers.cookie ?? "").includes(secret.cookie);
      const json = (status: number, body: unknown): void => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      const page = (html: string, headers = {}): void => {
        response.writeHead(200, { "content-type": "text/html", ...headers });
        response.end(`<!doctype html><title>t</title><h1>${html}</h1>`);
      };
      const go = (to: string, headers = {}): void => {
        response.writeHead(303, { location: to, ...headers });
        response.end();
      };
      const known =
        bearer === secret.admin || (tokenLives && bearer === secret.token);
      if (url.pathname.startsWith("/api/") && !known)
        json(401, { message: secret.answer });
      else if (act === "POST /api/v3/admin/users/new-stand-in/authorizations") {
        ({ note } = JSON.parse(text) as { note: string });
        tokenLives = true;
        json(201, { token: secret.token });
      } else if (act === "GET /api/v3/user/tokens")
        json(200, [
          { id: 6, name: "somebody else's" },
          { id: 7, name: note },
        ]);
      else if (act === "DELETE /api/v3/user/tokens/7") {
        tokenLives = false;
        response.writeHead(204).end();
      } else if (act === "POST /api/v3/user/web-session")
        if (broken === "link") json(500, { message: secret.answer });
        else json(201, { url: `${origin}/signin/session?code=${secret.code}` });
      else if (act === "GET /signin/session")
        if (broken === "code") request.socket.destroy();
        else {
          signedIn = true;
          go("/robots.txt", {
            "set-cookie": `githost_session=${secret.cookie}; Path=/; HttpOnly`,
          });
        }
      else if (act === "POST /signin/out") {
        // As githost does: only from its own pages.
        if (request.headers.origin === origin && broken !== "sign-out")
          signedIn = false;
        go("/");
      } else if (url.pathname === "/to-home") go("/on-to-home");
      else if (url.pathname === "/on-to-home") go("/");
      else if (url.pathname === "/breaks") request.socket.destroy();
      else if (url.pathname.startsWith("/api/")) json(200, {});
      else if (act === "GET /settings/profile" && !inBrowser)
        go("/signin?next=%2Fsettings%2Fprofile");
      else page("A page");
    })();
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
after(() => {
  server.close();
  server.closeAllConnections();
  rmSync(folder, { recursive: true, force: true });
});
beforeEach(() => {
  secret = {
    admin: made("adm-"),
    token: made("tok-"),
    cookie: made("coo-"),
    code: made("cod-"),
    body: made("bod-"),
    answer: made("ans-"),
    endpoint: made("end-"),
    proxy: made("pro-"),
  };
  asked = [];
  signedIn = false;
  tokenLives = false;
  broken = undefined;
});

interface Ran {
  code: number | null;
  signal: string | null;
  out: string;
}
let last: Ran;
/** Runs live.ts on a walk with this body, and waits until nothing holds its output: its live-end.ts too. */
async function live(
  body: string,
  extra: Record<string, string> = {},
  args: string[] = [],
): Promise<Ran> {
  const walk = join(folder, `walk-${randomBytes(4).toString("hex")}.ts`);
  writeFileSync(
    walk,
    `export default async function walk({ page, context, base, step, check, shot, api }) {\n${body}\n}\n`,
  );
  const child = spawn(process.execPath, [LIVE, ...args, walk], {
    env: {
      ...process.env,
      GITHOST_WALK_TOKEN: secret.admin,
      GITHOST_WALK_ORIGIN: origin,
      SECRET: secret.body,
      LOOK_OUT: join(folder, "pictures"),
      ...extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      out += String(chunk);
    });
  last = await new Promise((done) =>
    child.on("close", (code, signal) => {
      done({ code, signal, out });
    }),
  );
  return last;
}
/** The same walk, and whoever read what it printed goes after the first lines, as `| head` does. */
async function cutShort(body: string): Promise<number | null> {
  const walk = join(folder, `walk-${randomBytes(4).toString("hex")}.ts`);
  writeFileSync(
    walk,
    `export default async function walk({ step }) {\n${body}\n}\n`,
  );
  const child = spawn(process.execPath, [LIVE, walk], {
    env: {
      ...process.env,
      GITHOST_WALK_TOKEN: secret.admin,
      GITHOST_WALK_ORIGIN: origin,
      LOOK_OUT: join(folder, "pictures"),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const reader = child.stdout;
  let out = "";
  reader.on("data", (chunk) => {
    out += String(chunk);
    if (out.includes("signed in")) reader.destroy();
  });
  const code = await new Promise<number | null>((done) =>
    child.on("exit", done),
  );
  last = { code, signal: null, out };
  return code;
}
/** Whatever a case was about, it printed no secret. */
afterEach(() => {
  for (const [what, value] of Object.entries(secret) as [string, string][])
    assert.ok(!last.out.includes(value), `it printed the ${what}`);
});
const signedOut = (): void => {
  assert.equal(signedIn, false, "still signed in");
  assert.match(last.out, /ok {3}signed out, and checked/);
};

void describe("a walk of a deployed githost", () => {
  void it(
    "signs out and ends when whoever read its output has gone",
    { timeout: 60_000 },
    async () => {
      const code = await cutShort(`
        for (let i = 0; i < 200; i++) {
          console.log("line", i);
          await new Promise((next) => setTimeout(next, 5));
        }`);
      assert.equal(signedIn, false, "still signed in");
      assert.equal(code, 0);
    },
  );

  void it("runs signed in, keeps its picture, and signs out", async () => {
    const { code, out } = await live(`
      step("opens a page");
      await page.goto(base + "/settings/profile");
      check("signed in", new URL(page.url()).pathname === "/settings/profile");
      await shot("a-page");
      check("the API", (await api("GET", "/user")).status === 200);`);
    assert.equal(code, 0, out);
    assert.match(out, /ok {3}signed in/);
    assert.deepEqual(readdirSync(join(folder, "pictures")), ["a-page.png"]);
    signedOut();
  });

  void it("as a test account, makes one token and ends only that one", async () => {
    const { code, out } = await live(`await page.goto(base + "/");`, {}, [
      "--stand-in",
      "new-stand-in",
    ]);
    assert.equal(code, 0, out);
    signedOut();
    assert.equal(tokenLives, false);
    assert.match(out, /the token made for this ended, and checked/);
    assert.deepEqual(
      asked.filter((a) => a.startsWith("DELETE")),
      ["DELETE /api/v3/user/tokens/7"],
    );
    assert.ok(asked.includes("PATCH /api/v3/user/tokens/7"), "a day long");
  });

  void it("says where it failed, and none of Playwright's words", async () => {
    const { code, out } = await live(`
      await page.goto(base + "/settings/profile");
      step("sends a form");
      await page.request.post(base + "/breaks", { headers: { "x-key": process.env.SECRET }, data: process.env.SECRET });`);
    assert.equal(code, 1);
    assert.match(
      out,
      /FAIL the walk stopped at "sends a form": .*line 5; the page was \/settings\/profile, 200/,
    );
    assert.doesNotMatch(out, /Call log|x-key|user-agent/i);
    signedOut();
  });

  void it("names the step that failed, and not the cleaning up after it", async () => {
    const { out } = await live(`
      const open = async (path) => { await page.goto(base + path); };
      step("opens a page");
      try {
        await open("/settings/profile");
        step("opens another");
        await open("/breaks");
      } finally {
        step("cleans up");
        await api("GET", "/user");
      }`);
    assert.match(out, /stopped at "opens another"/);
    signedOut();
  });

  void it("a walk that runs out of time on a page that answers nothing still takes away what it made", async () => {
    const { code, out } = await live(
      `
      await page.goto(base + "/settings/profile");
      step("waits for a page that's stuck");
      try {
        await page.evaluate("for (;;);");
      } finally {
        await api("DELETE", "/repos/somebody/made-by-the-walk");
      }`,
      { LIVE_MINUTES: "0.05" },
    );
    assert.equal(code, 1);
    assert.match(
      out,
      /FAIL the walk stopped at "waits for a page that's stuck": not done after 0\.05 minutes/,
    );
    assert.ok(
      asked.includes("DELETE /api/v3/repos/somebody/made-by-the-walk"),
      out,
    );
    signedOut();
  });

  void it("a picture that never comes fails by name, and says whether the page still answers", async () => {
    const { code, out } = await live(
      `
      await page.goto(base + "/settings/profile");
      await page.evaluate("setTimeout(() => { for (;;); }, 0)");
      step("takes a picture");
      await shot("stuck");`,
      { LIVE_PICTURE_SECONDS: "3" },
    );
    assert.equal(code, 1);
    assert.match(
      out,
      /FAIL the walk stopped at "takes a picture": the picture "stuck" wasn't done after 3 seconds, and the page answers nothing at all/,
    );
    signedOut();
  });

  void it("masks what a walk prints itself, an error of route.fetch's included", async () => {
    const { out } = await live(`
      let caught;
      await context.route("**/fetched", async (route) => {
        await route.fetch({ url: base + "/breaks" }).catch((e) => { caught = e; });
        await route.abort();
      });
      await page.goto(base + "/fetched").catch(() => undefined);
      console.log("caught", caught);
      console.error(String((await context.cookies())[0].value));
      check("cookies", true, await context.cookies());`);
    assert.match(out, /caught/);
    assert.match(out, /githost_session/);
    signedOut();
  });

  void it("signs out when something nobody awaited fails", async () => {
    const { code, out } = await live(`
      void Promise.reject(new Error(process.env.SECRET));
      await new Promise((r) => setTimeout(r, 60_000));`);
    assert.equal(code, 1);
    assert.match(out, /FAIL something nobody awaited failed: Error/);
    signedOut();
  });

  for (const signal of ["SIGTERM", "SIGKILL"])
    void it(`signs out and ends its token on ${signal}`, async () => {
      const { out } = await live(
        `process.kill(process.pid, "${signal}"); await new Promise((r) => setTimeout(r, 60_000));`,
        {},
        ["--stand-in", "new-stand-in"],
      );
      signedOut();
      assert.equal(tokenLives, false, out);
    });

  void it("fails when it's still signed in after signing out", async () => {
    broken = "sign-out";
    const { code, out } = await live("", { LIVE_ENDS_MS: "1000" });
    assert.equal(code, 1);
    assert.match(out, /FAIL NOT signed out/);
  });

  void it("a refused sign-in link says only its status", async () => {
    broken = "link";
    const { code, out } = await live("");
    assert.equal(code, 1);
    assert.match(out, /making the sign-in link answered 500/);
  });

  void it("a sign-in link that fails to open isn't printed", async () => {
    broken = "code";
    const { code, out } = await live("");
    assert.equal(code, 1);
    assert.match(out, /opening the sign-in link failed: .*ERR_/);
    assert.doesNotMatch(out, /signin\/session/);
  });

  void it("a browser that can't be reached isn't named", async () => {
    const { code, out } = await live("", {
      PROGRAM_BROWSER: `ws://127.0.0.1:1/${secret.endpoint}`,
    });
    assert.equal(code, 1);
    assert.match(out, /FAIL stopped before a walk/);
  });

  void it("goes through the machine's proxy, and never prints its password", async () => {
    let through = 0;
    const proxy = createServer((_, response) => {
      through++;
      response.writeHead(502).end(secret.answer);
    });
    proxy.on("connect", (_, socket) => {
      through++;
      socket.end("HTTP/1.1 407 No\r\n\r\n");
    });
    await new Promise<void>((up) => proxy.listen(0, "127.0.0.1", up));
    const at = `http://me:${secret.proxy}@127.0.0.1:${String((proxy.address() as AddressInfo).port)}`;
    const { code } = await live(
      "",
      {
        GITHOST_WALK_ORIGIN: "http://githost.invalid",
        HTTP_PROXY: at,
        http_proxy: at,
        NO_PROXY: "",
        no_proxy: "",
      },
      ["--stand-in", "new-stand-in"],
    );
    proxy.close();
    assert.equal(code, 1);
    assert.ok(through > 0, "it didn't use the proxy");
  });

  void it("won't open somebody's own Home, and a test account's is fine", async () => {
    const { code, out } = await live(`await page.goto(base + "/");`);
    assert.equal(code, 1);
    assert.match(out, /marks things as seen/);
    assert.ok(!asked.includes("GET /"));
    for (const path of ["/", "/notifications", "/changelog", "/issues"])
      assert.match(path, SEEN);
    for (const path of ["/ada/app/issues/1", "/settings/notifications"])
      assert.doesNotMatch(path, SEEN);
  });

  void it("never asks for somebody's own Home where a redirect, a form or a link leads there", async () => {
    const { code, out } = await live(`
      for (const how of ["page", "form", "link"]) {
        await page.goto(base + "/settings/profile");
        await page.evaluate((how) => {
          document.body.innerHTML = how === "form"
            ? '<form method="post" action="/to-home"><button>go</button></form>'
            : '<a href="/to-home"><button>go</button></a>';
        }, how);
        if (how === "page") await page.goto(base + "/to-home").catch(() => undefined);
        else await page.click("button", { noWaitAfter: true });
        // Chrome puts its own page in the refused one's place a moment later: gone on from sooner, it refuses the next.
        for (let i = 0; i < 300 && !page.url().startsWith("chrome-error:"); i++) await page.waitForTimeout(50);
        check(how, true);
      }
      await page.goto(base + "/settings/profile?after");
      check("still walks on", new URL(page.url()).pathname === "/settings/profile");
      await api("GET", "/notifications?all=true");`);
    assert.equal(code, 1);
    assert.match(out, /ok {3}still walks on/);
    assert.match(out, /stopped at .*somebody's own to read/);
    assert.equal(asked.filter((a) => a.endsWith("/on-to-home")).length, 3);
    assert.ok(!asked.includes("GET /"), "githost was asked for Home");
    assert.ok(!asked.includes("GET /api/v3/notifications"));
    signedOut();
  });

  void it("masks the shape of a secret nobody named", () => {
    const value = made("x");
    const cookie = { name: "__Host-githost_session", value };
    for (const text of [
      `ghp_${value}.1.22`,
      `github_pat_${value}`,
      `sk-ant-oat01-${value}`,
      JSON.stringify([cookie]),
      inspect(cookie),
      inspect([{ ...cookie, domain: "githost.ai", path: "/", secure: true }]),
      `cookie: a=b; githost_session=${value}; c=d`,
      `Authorization: Bearer ${value}`,
      `{"authorization":"Basic ${value}"}`,
      `https://githost.ai/signin/session?code=${value}`,
      `https://githost.ai/signin/link?code=${value}`,
      inspect(["authorization", `Bearer ${value}`]),
      `wss://127.0.0.1/${value}`,
      `http://me:${value}@proxy.example:80`,
    ])
      assert.ok(!masked(text).includes(value), text.replace(value, "…"));
  });
});
