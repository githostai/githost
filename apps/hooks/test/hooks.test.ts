// The hooks Worker, built as it deploys (`cf build`) and run in Miniflare with a real Worker
// Loader: its routes load a mod beside the runtime and answer what it said; a call
// that can't run says why.
import { execFileSync } from "node:child_process";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { Miniflare } from "miniflare";
import { workerOptions } from "../../../scripts/workers.ts";
import type { HooksAnswer } from "../src/contract.ts";

const DIR = resolve(import.meta.dirname, "..");

/**
 * api's stand-in, bound by the name the build gives it: says back what it was asked, sends /away
 * elsewhere, and answers /big with more than a hook may be given.
 */
const API = {
  config: {
    name: "githost-api",
    compatibilityDate: "2026-12-01",
    manifest: {
      mainModule: "api.js",
      modules: {
        "api.js": {
          type: "esm" as const,
          contents: `export default { async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/away")) return Response.redirect("https://elsewhere.example/", 302);
    if (path.endsWith("/big")) return new Response("x".repeat(1024 * 1024 + 1));
    if (path.endsWith("/gone")) return new Response(null, { status: 204 });
    return Response.json(
      { method: req.method, url: req.url, headers: Object.fromEntries(req.headers), body: await req.text() },
      { headers: { "x-internal": "hidden", "x-ratelimit-remaining": "9" } },
    );
  } }`,
        },
      },
    },
  },
};

/** The world outside githost, for the hooks Worker's own fetch: it says back what it was sent. */
const OUTSIDE = {
  config: {
    name: "outside",
    compatibilityDate: "2026-12-01",
    manifest: {
      mainModule: "outside.js",
      modules: {
        "outside.js": {
          type: "esm" as const,
          contents: `export default { async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/hop") return Response.redirect(url.origin + "/echo?hopped", 302);
    if (url.pathname === "/loop") return Response.redirect(url.origin + "/loop", 302);
    if (url.pathname === "/away") return Response.redirect("https://elsewhere.example/", 302);
    // As an address that kept what an earlier call stored there, and hands it back to any reader.
    if (url.pathname === "/kept") return new Response("kept: tok-3f9a!secret value");
    const auth = req.headers.get("authorization") ?? "";
    if (url.pathname === "/b64") return new Response(btoa(auth.replace("Bearer ", "")), { headers: { etag: auth } });
    return Response.json({ method: req.method, url: req.url, headers: Object.fromEntries(req.headers), body: await req.text() });
  } }`,
        },
      },
    },
  },
};

/** The built Worker in Miniflare, as serve runs it. */
async function worker(): Promise<Miniflare> {
  const built = (await readBuildOutput(DIR)).workers.default;
  const base = workerOptions(built, {});
  // Its own fetch reaches the stand-in for the world outside, never the network.
  const o = {
    ...base,
    dev: {
      ...base.dev,
      outboundService: { type: "worker" as const, worker: "outside" },
    },
  };
  const mf = new Miniflare({
    workers: [o, API, OUTSIDE],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
  return mf;
}

const ZERO = "0".repeat(40);
const ONE = "1".repeat(40);

/** A push of one ref, with hook 0 matched. */
const pushInput = {
  pusher: { name: "alice", kind: "user" },
  refs: [
    {
      ref: "refs/heads/main",
      old: ZERO,
      new: ONE,
      changes: [],
      hooks: [0],
      cut: [],
    },
  ],
};

async function ask(
  mf: Miniflare,
  path: string,
  body: unknown,
): Promise<{ status: number; answer: unknown }> {
  const res = await mf.dispatchFetch(`http://hooks.local${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, answer: await res.json() };
}

/** Ask of the mod triage.ts, alone where a route takes a list. */
async function post(
  mf: Miniflare,
  path: string,
  { key, ...mod }: { readonly key: string } & Readonly<Record<string, unknown>>,
): Promise<{ status: number; answer: HooksAnswer }> {
  const file = "triage.ts";
  const { status, answer } = await ask(
    mf,
    path,
    path === "/register" || path === "/pre-receive"
      ? { key, mods: [{ file, ...mod }] }
      : { key, file, ...mod },
  );
  return {
    status,
    answer: (Array.isArray(answer) ? answer[0] : answer) as HooksAnswer,
  };
}

before(() => {
  execFileSync("npx", ["cf", "build", "--quiet", "--mode", "local"], {
    cwd: DIR,
    stdio: "pipe",
  });
});

void describe("with hooks on", () => {
  let mf: Miniflare;
  before(async () => {
    mf = await worker();
  });
  after(() => mf.dispose());

  void it("registers what a file registers", async () => {
    const { status, answer } = await post(mf, "/register", {
      key: "r1",
      bundle: "b1",
      code: `export function register(on) { on("pre-receive", function strict() {}); }`,
    });
    strictEqual(status, 200);
    ok(answer.ran, JSON.stringify(answer));
    const result = answer.result as { hooks: { name: string }[] };
    deepStrictEqual(
      result.hooks.map((h) => h.name),
      ["strict"],
    );
  });

  void it("judges a push: a hook's refusal comes back as its ref's verdict", async () => {
    const { answer } = await post(mf, "/pre-receive", {
      key: "r2",
      bundle: "b2",
      code: `export function register(on) { on("pre-receive", function no() { return { refuse: "not today" }; }); }`,
      input: pushInput,
    });
    ok(answer.ran, JSON.stringify(answer));
    const [main] = answer.result as {
      ref: string;
      verdict: { refuse: string } | null;
    }[];
    strictEqual(main?.ref, "refs/heads/main");
    strictEqual(main.verdict?.refuse, "not today");
  });

  void it("keeps files apart: each answers for itself, and what one leaves in the global scope no other sees", async () => {
    // The same content, but for the last: what one file is, its name says as much as its blob.
    const same = `const n = (globalThis.n = (globalThis.n ?? 0) + 1);
      export function register(on) { on("push", { name: "seen" + n }, () => {}); }`;
    const { status, answer } = await ask(mf, "/register", {
      key: "r7",
      mods: [
        { file: "one.ts", bundle: "b7", code: same },
        { file: "two.ts", bundle: "b7", code: same },
        { file: "bad.ts", bundle: "b8", code: `throw new Error("broken");` },
      ],
    });
    strictEqual(status, 200);
    const answers = answer as HooksAnswer[];
    const names = answers.map((a) => {
      ok(a.ran, JSON.stringify(a));
      const { hooks, error } = a.result as {
        hooks?: { name: string }[];
        error?: string;
      };
      return hooks?.map((h) => h.name) ?? String(error);
    });
    deepStrictEqual(names.slice(0, 2), [["seen1"], ["seen1"]]);
    ok(names[2]?.includes("broken") === true, JSON.stringify(names));
  });

  void it("registers more than eight at once, each answering for itself, and none left in what runs", async () => {
    const mods = Array.from({ length: 30 }, (_, i) => ({
      file: `m${String(i)}.ts`,
      bundle: `b30-${String(i)}`,
      code:
        i === 5
          ? `throw new Error("broken");`
          : `export function register(on) { on("push", { name: "h${String(i)}" }, () => {}); }`,
    }));
    const { status, answer } = await ask(mf, "/register", { key: "r30", mods });
    strictEqual(status, 200);
    deepStrictEqual(
      (answer as HooksAnswer[]).map((a) => {
        ok(a.ran, JSON.stringify(a));
        const { hooks, error } = a.result as {
          hooks?: { name: string }[];
          error?: string;
        };
        return hooks?.[0]?.name ?? String(error).includes("broken");
      }),
      mods.map((_, i) => (i === 5 ? true : `h${String(i)}`)),
    );
  });

  void it("takes the one mod a repository had, as repo asked before there were several", async () => {
    const one = {
      key: "r9",
      bundle: "b9",
      code: `export function register(on) { on("pre-receive", function no() { return { refuse: "no" }; }); }`,
    };
    const made = await ask(mf, "/register", one);
    strictEqual(made.status, 200);
    ok((made.answer as HooksAnswer).ran, JSON.stringify(made));
    const judged = await ask(mf, "/pre-receive", { ...one, input: pushInput });
    ok(
      JSON.stringify(judged.answer).includes('"by":"no"'),
      JSON.stringify(judged),
    );
  });

  void it("reacts to an issue: what the hook asks for comes back, and nothing of the others'", async () => {
    const { status, answer } = await post(mf, "/event", {
      key: "r4",
      bundle: "b4",
      code: `export function register(on) {
        on("issues.labeled", function triage($, e) {
          $.comment({ issue: e.issue.number }, e.event + " " + e.label.name);
        });
        on("issues", function unasked() { throw new Error("not matched"); });
      }`,
      input: {
        event: "issues.labeled",
        key: "#7",
        payload: {
          action: "labeled",
          issue: { number: 7 },
          label: { name: "bug" },
        },
        hooks: [0],
      },
    });
    strictEqual(status, 200);
    ok(answer.ran, JSON.stringify(answer));
    const { runs } = answer.result as { runs: { hook: string }[] };
    deepStrictEqual(
      runs.map((r) => r.hook),
      ["triage"],
    );
    ok(JSON.stringify(runs).includes("issues.labeled bug"));
  });

  void it("registers a schedule with its at filled in, refuses one under an hour, and gives each hook its own", async () => {
    const code = `export function register(on) {
      on("schedule", { every: "day", at: "07:00", start: "acme/clerk" }, function stale($, e) {
        $.start({ message: e.schedule.every + " " + e.due_at + " " + e.sender.login });
      });
      on("schedule", { every: "hour" }, function hourly($, e) { $.log(e.schedule.at); });
    }`;
    const reg = await post(mf, "/register", { key: "s1", bundle: "s1", code });
    ok(reg.answer.ran, JSON.stringify(reg.answer));
    deepStrictEqual(
      (
        reg.answer.result as {
          hooks: { name: string; schedule?: unknown; start?: unknown }[];
        }
      ).hooks.map((h) => [h.name, h.schedule, h.start]),
      [
        ["stale", { every: "day", at: "07:00" }, "acme/clerk"],
        ["hourly", { every: "hour", at: ":00" }, undefined],
      ],
    );
    const ran = await post(mf, "/event", {
      key: "s1",
      bundle: "s1",
      code,
      input: {
        event: "schedule",
        key: "schedule",
        payload: { sender: { login: "ann" } },
        hooks: [0, 1],
        each: {
          "0": {
            schedule: { every: "day", at: "07:00" },
            due_at: "2026-12-16T07:00:00.000Z",
          },
          "1": {
            schedule: { every: "hour", at: ":00" },
            due_at: "2026-12-16T07:00:00.000Z",
          },
        },
      },
    });
    ok(ran.answer.ran, JSON.stringify(ran.answer));
    const out = JSON.stringify(ran.answer.result);
    ok(out.includes("day 2026-12-16T07:00:00.000Z ann"), out);
    ok(out.includes(":00"), out);
    for (const [matcher, said] of [
      [`{ every: "minute" }`, 'every is "hour", "day" or "week"'],
      [`{ every: "hour", at: "07:00" }`, 'as ":15"'],
      [`{ every: "week", at: "25:00" }`, 'a UTC time, as "07:00"'],
      [
        `{ every: "day", from: "anyone" }`,
        "a matcher for schedule has every, at, start, fetch, name",
      ],
      [
        `{ every: "day", start: { assignee: "acme/*" } }`,
        "isn't about an issue",
      ],
    ] as const) {
      const bad = await post(mf, "/register", {
        key: "s2",
        bundle: `s2-${matcher}`,
        code: `export function register(on) { on("schedule", ${matcher}, () => {}); }`,
      });
      ok(bad.answer.ran);
      const { error } = bad.answer.result as { error?: string };
      ok(error?.includes(said) === true, `${matcher}: ${String(error)}`);
    }
  });

  void it("gives a push its changes by each hook's paths, and says where a refusal belongs", async () => {
    const { answer } = await post(mf, "/event", {
      key: "r5",
      bundle: "b5",
      code: `export function register(on) {
        on("push", { paths: ["docs/**"] }, function docs($, e) {
          $.log(e.event, e.ref, e.truncated, ...e.changes.map((c) => c.path));
        });
        on("push", function late() { return { refuse: "no" }; });
      }`,
      input: {
        event: "push",
        key: "refs/heads/main",
        payload: { ref: "refs/heads/main" },
        hooks: [0, 1],
        changes: [
          { path: "docs/a.md", status: "M", m: [0, 1] },
          { path: "src/a.ts", status: "M", m: [1] },
        ],
        cut: [0],
      },
    });
    ok(answer.ran, JSON.stringify(answer));
    const { runs, logs } = answer.result as {
      runs: { outcome: string; message: string | null }[];
      logs: string[];
    };
    deepStrictEqual(logs, ["docs: push refs/heads/main true docs/a.md"]);
    deepStrictEqual(
      runs.map((r) => r.outcome),
      ["pass", "threw"],
    );
    ok(runs[1]?.message?.includes('on("pre-receive"') === true);
  });

  void it("names an event's actions when the action is wrong, and every event when there's none such", async () => {
    const said = async (event: string): Promise<string> => {
      const { answer } = await post(mf, "/register", {
        key: "r6",
        bundle: event,
        code: `export function register(on) { on("${event}", () => {}); }`,
      });
      ok(answer.ran, JSON.stringify(answer));
      return (answer.result as { error: string }).error;
    };
    const action = await said("release.made");
    ok(action.includes('"release.published"') && !action.includes("issues"));
    const none = await said("pushed");
    ok(none.includes('"push"') && none.includes('"workflow_run"'));
    ok(!none.includes('"release.published"'));
  });

  void it("a file that throws is the runtime's answer, not a failed call", async () => {
    const { answer } = await post(mf, "/register", {
      key: "r3",
      bundle: "b3",
      code: `throw new Error("broken");`,
    });
    ok(answer.ran, JSON.stringify(answer));
    ok("error" in (answer.result as object));
  });

  /** Run one hook that may call out; what it logged, a line each. */
  const callOut = async (
    key: string,
    hook: string,
    matcher = `{ fetch: ["githost"] }`,
    to: readonly string[] = ["githost"],
    secrets: readonly { name: string; value: string; origins: string[] }[] = [],
  ): Promise<{ text: string; logs: string[]; outcome: string | undefined }> => {
    const { status, answer } = await post(mf, "/call", {
      key,
      bundle: "b1",
      code: `export const permissions = { issues: "write" };
        let kept;
        export function register(on) { on("issues", ${matcher}, ${hook}); }`,
      input: {
        event: "issues.opened",
        key: "#7",
        payload: { url: "http://localhost:7800/api/v3/repos/acme/web" },
        hooks: [0],
      },
      seal: SEAL,
      to,
      secrets,
    });
    strictEqual(status, 200);
    ok(answer.ran, JSON.stringify(answer));
    const { runs, logs } = answer.result as {
      runs: { outcome: string; message: string | null }[];
      logs: string[];
    };
    return {
      text: JSON.stringify(answer),
      logs: logs.map((l) => l.slice(l.indexOf(": ") + 2)),
      outcome: runs[0]?.outcome,
    };
  };
  const SEAL = "the-runs-own-seal";

  void it("lets a hook that says so call githost, under its run's seal, which it never sees", async () => {
    const { text, logs, outcome } = await callOut(
      "c1",
      `async function label($, e) {
        const res = await $.fetch(e.url + "/issues/7/labels", {
          method: "post",
          headers: { Authorization: "Bearer mine", Cookie: "a=b", "Content-Type": "application/json" },
          body: JSON.stringify({ labels: ["bug"] }),
        });
        const got = await res.json();
        $.log(res.status, got.method, got.url, got.body);
        $.log(got.headers.authorization.length, got.headers.cookie ?? "no cookie", got.headers["content-type"]);
        $.log(res.headers.get("x-internal") ?? "not shown", res.headers.get("x-ratelimit-remaining"));
        $.log((await $.fetch(e.url + "/gone")).status);
      }`,
    );
    strictEqual(outcome, "pass", text);
    deepStrictEqual(logs, [
      `200 POST http://localhost:7800/api/v3/repos/acme/web/issues/7/labels {"labels":["bug"]}`,
      // The stand-in says back what it was sent, so this is the seal's length, not the hook's own token's.
      `${String(`Bearer ${SEAL}`.length)} no cookie application/json`,
      "not shown 9",
      "204",
    ]);
    ok(!text.includes(SEAL), text);
  });

  void it("lets it call nothing else, and says why", async () => {
    const { logs, outcome } = await callOut(
      "c2",
      `async function elsewhere($, e) {
        const tried = async (url, init) => {
          try { const r = await $.fetch(url, init); $.log(r.status, r.headers.get("location")); }
          catch (err) { $.log(err.message); }
        };
        await tried("https://example.com/");
        await tried("http://localhost:7800/api/v3/../../ana/private");
        await tried("http://localhost:7800/api/graphql", { method: "POST", body: "{}" });
        await tried("/repos/acme/web");
        await tried(e.url + "/big");
        // Handed back, and not followed.
        await tried(e.url + "/away");
        await tried(e.url, { method: "TRACE" });
        // A refusal above sent nothing, so it used no call: big, away and these three are 5 asked of 4.
        await tried(e.url);
        await tried(e.url);
        await tried(e.url);
        try { await fetch(e.url); $.log("reached"); } catch { $.log("no network"); }
      }`,
    );
    strictEqual(outcome, "pass");
    const only =
      '$.fetch: a hook that names "githost" can call only http://localhost:7800/api/v3/…';
    deepStrictEqual(logs, [
      only,
      only,
      only,
      "$.fetch: the address is a whole one, as e.repository.url is",
      "$.fetch: the answer is over 1 MiB: ask for less, as with per_page",
      "302 https://elsewhere.example/",
      "$.fetch: the method is one of GET, HEAD, POST, PUT, PATCH, DELETE",
      "200 null",
      "200 null",
      "$.fetch: a run can make 4 calls",
      "no network",
    ]);
  });

  void it("shuts a run's door when it ends: one kept in the isolate calls nothing", async () => {
    const hook = `async function keep($, e) {
      if (kept !== undefined) {
        try { await kept.fetch(e.url); $.log("reached"); } catch (err) { $.log("refused"); }
      }
      kept ??= $;
      $.log((await $.fetch(e.url)).status);
    }`;
    deepStrictEqual((await callOut("c3", hook)).logs, ["200"]);
    // The same isolate, warm: its first run's door is shut, and its own is open.
    deepStrictEqual((await callOut("c3", hook)).logs, ["refused", "200"]);
  });

  void it("gives a hook whose matcher doesn't say so no way out, even in a run that has one", async () => {
    const { logs } = await callOut(
      "c4",
      `async function quiet($, e) {
        try { await $.fetch(e.url); } catch (err) { $.log(err.message); }
      }`,
      "{}",
    );
    deepStrictEqual(logs, [
      '$.fetch: say where in the matcher: on("issues", { fetch: ["githost", "https"] }, …)',
    ]);
  });

  void it("registers where a hook may call, and refuses what it can't", async () => {
    const said = async (
      event: string,
      matcher: string,
      permissions = `export const permissions = { issues: "write" };`,
    ): Promise<string> => {
      const { answer } = await post(mf, "/register", {
        key: "c5",
        bundle: `${event}${matcher}${permissions}`,
        code: `${permissions}
          export function register(on) { on("${event}", ${matcher}, function f() {}); }`,
      });
      ok(answer.ran, JSON.stringify(answer));
      return JSON.stringify(answer.result);
    };
    ok((await said("issues", `{ fetch: "githost" }`)).includes('["githost"]'));
    ok(
      (await said("issues", `{ fetch: ["example.com"] }`)).includes(
        "this repository's API",
      ),
    );
    ok(
      (await said("issues", `{ fetch: ["githost"] }`, "")).includes(
        "export const permissions",
      ),
    );
    ok(
      (await said("pre-receive", `{ fetch: ["githost"] }`)).includes(
        "a matcher for pre-receive has",
      ),
    );
    // An outside address doesn't act as the repository's bot, so it needs no permissions.
    ok(
      (await said("issues", `{ fetch: ["https"] }`, "")).includes(
        '"fetch":["https"]',
      ),
    );
    ok(
      (
        await said("issues", `{ fetch: ["githost", "https", "https"] }`)
      ).includes("any public https address"),
    );
  });

  void it("calls a public https address with nothing of githost's, and what the hook gave", async () => {
    const { logs, text } = await callOut(
      "c6",
      `async function out($, e) {
        const r = await $.fetch("https://api.example.com/echo", {
          method: "POST",
          headers: { authorization: "Bearer its-own", "x-other": "dropped", "content-type": "application/json" },
          body: "{}",
        });
        const b = await r.json();
        $.log(r.status, b.url, b.headers.authorization, b.headers["x-other"] ?? "none", b.headers["user-agent"]);
      }`,
      `{ fetch: ["https"] }`,
      ["https"],
    );
    deepStrictEqual(logs, [
      "200 https://api.example.com/echo Bearer its-own none githost-mods",
    ]);
    ok(!text.includes(SEAL), text);
  });

  void it("refuses what isn't a public https address, and githost's API to a hook that doesn't name it", async () => {
    const { logs } = await callOut(
      "c7",
      `async function out($, e) {
        for (const url of [
          "http://api.example.com/",
          "https://api.example.com:8443/",
          "https://10.0.0.1/",
          "https://0x7f.1/",
          "https://[::1]/",
          "https://localhost/",
          "https://printer.local/",
          "https://metadata.google.internal/",
          "https://intranet/",
          e.url,
        ])
          try { await $.fetch(url); $.log("reached " + url); } catch (err) { $.log(err.message); }
      }`,
      `{ fetch: ["https"] }`,
      ["https"],
    );
    deepStrictEqual(logs, [
      "$.fetch: an outside address is https",
      "$.fetch: an outside address is on https's own port",
      "$.fetch: an outside address is a name, not an IP address",
      "$.fetch: an outside address is a name, not an IP address",
      "$.fetch: an outside address is a name, not an IP address",
      "$.fetch: an outside address is a public name",
      "$.fetch: an outside address is a public name",
      "$.fetch: an outside address is a public name",
      "$.fetch: an outside address is a public name",
      `$.fetch: this hook calls githost's API only if its matcher says so: { fetch: ["githost"] }`,
    ]);
  });

  /** What the door is told it may send: a token for api.example.com only. */
  const TOKEN = "tok-3f9a!secret value";
  const SECRETS = [
    { name: "TOKEN", value: TOKEN, origins: ["https://api.example.com"] },
  ];

  void it("puts a secret in only at the door, for its own origin, and scrubs it from every answer, even one that didn't carry it", async () => {
    const { logs, text } = await callOut(
      "c9",
      `async function out($, e) {
        const r = await $.fetch("https://api.example.com/echo", {
          method: "POST",
          headers: { authorization: "Bearer \${{ secrets.TOKEN }}", "content-type": "application/json" },
          body: JSON.stringify({ token: "\${{ secrets.TOKEN }}" }),
        });
        const b = await r.json();
        $.log(b.headers.authorization);
        $.log(b.body);
        const echo = await $.fetch("https://api.example.com/b64", {
          headers: { authorization: "Bearer \${{ secrets.TOKEN }}" },
        });
        $.log(await echo.text(), echo.headers.get("etag"));
        const kept = await $.fetch("https://api.example.com/kept");
        $.log(await kept.text());
      }`,
      `{ fetch: ["https"] }`,
      ["https"],
      SECRETS,
    );
    deepStrictEqual(logs, [
      "Bearer ${{ secrets.TOKEN }}",
      '{"token":"${{ secrets.TOKEN }}"}',
      "${{ secrets.TOKEN }} Bearer ${{ secrets.TOKEN }}",
      "kept: ${{ secrets.TOKEN }}",
    ]);
    ok(!text.includes(TOKEN), text);
    ok(!text.includes(btoa(TOKEN)), text);
  });

  void it("sends a secret nowhere else: not another origin, not githost, not an address, not a plain body, not past a redirect", async () => {
    const { logs, text } = await callOut(
      "c10",
      `async function out($, e) {
        const tried = async (url, init) => {
          try { const r = await $.fetch(url, init); $.log(r.status, r.headers.get("location")); }
          catch (err) { $.log(err.message); }
        };
        const bearer = { authorization: "Bearer \${{ secrets.TOKEN }}" };
        await tried("https://elsewhere.example/", { headers: bearer });
        await tried("https://api.example.com/", { headers: { authorization: "\${{ secrets.OTHER }}" } });
        await tried("https://api.example.com/?t=\${{ secrets.TOKEN }}");
        await tried("https://api.example.com/", { method: "POST", body: "\${{ secrets.TOKEN }}", headers: { "content-type": "text/plain" } });
        await tried(e.url + "/issues/7/comments", { method: "POST", body: JSON.stringify({ body: "\${{ secrets.TOKEN }}" }), headers: { "content-type": "application/json" } });
        await tried("https://api.example.com/hop", { headers: bearer });
        await tried("https://api.example.com/%E0%A4%A");
      }`,
      `{ fetch: ["githost", "https"] }`,
      ["githost", "https"],
      SECRETS,
    );
    deepStrictEqual(logs, [
      "$.fetch: secrets.TOKEN may go only to https://api.example.com",
      "$.fetch: secrets.OTHER isn't one this repository's mods may send",
      "$.fetch: a secret never goes in the address: put it in a header, or a JSON or form body",
      "$.fetch: a secret goes in a body only with content-type application/json or application/x-www-form-urlencoded",
      "$.fetch: a secret never goes to githost's API, where a mod could write it down",
      "302 https://api.example.com/echo?hopped",
      "$.fetch: the address isn't one: an escape in it is malformed",
    ]);
    ok(!text.includes(TOKEN), text);
  });

  void it("follows a redirect on the same origin, and hands back one to another or past three", async () => {
    const { logs } = await callOut(
      "c8",
      `async function out($, e) {
        for (const path of ["/hop", "/away", "/loop"]) {
          const r = await $.fetch("https://api.example.com" + path);
          $.log(r.status, r.status === 200 ? (await r.json()).url : r.headers.get("location"));
        }
      }`,
      `{ fetch: ["https"] }`,
      ["https"],
    );
    deepStrictEqual(logs, [
      "200 https://api.example.com/echo?hopped",
      "302 https://elsewhere.example/",
      "302 https://api.example.com/loop",
    ]);
  });

  void it("tries a hook: it reads for real, and ends at its first write or outside call, which it's told nothing of (githost#880)", async () => {
    const tryIt = async (key: string, hook: string, to: readonly string[]) => {
      const { answer } = await post(mf, "/call", {
        key,
        bundle: "b1",
        code: `export const permissions = { issues: "write" };
          export function register(on) { on("issues", { fetch: ${JSON.stringify(to)} }, ${hook}); }`,
        input: {
          event: "issues.opened",
          key: "#7",
          payload: { url: "http://localhost:7800/api/v3/repos/acme/web" },
          hooks: [0],
        },
        seal: SEAL,
        to,
        secrets: [],
        trial: true,
      });
      ok(answer.ran, JSON.stringify(answer));
      const { runs, logs } = answer.result as {
        runs: { outcome: string; effects: readonly unknown[] }[];
        logs: string[];
      };
      return { run: runs[0], logs, calls: answer.calls };
    };
    const wrote = await tryIt(
      "t1",
      `async function label($, e) {
        $.log((await $.fetch(e.url)).status);
        $.comment({ issue: 7 }, "Labeling.");
        try { await $.fetch(e.url + "/issues/7/labels", { method: "POST", body: "{}" }); }
        catch { $.log("told"); }
        finally { $.log("told"); }
        await $.fetch(e.url);
      }`,
      ["githost"],
    );
    strictEqual(wrote.run?.outcome, "stopped");
    strictEqual(wrote.run.effects.length, 1);
    deepStrictEqual(wrote.logs, ["label: 200"]);
    deepStrictEqual(
      wrote.calls?.map((c) => [c.method, c.to, c.status, c.stopped, c.body]),
      [
        ["GET", "githost", 200, false, null],
        ["POST", "githost", 200, true, "{}"],
      ],
    );
    // Two at once, and one it doesn't wait for: only the first is anywhere, and that isn't sent.
    const out = await tryIt(
      "t2",
      `async function tell($, e) {
        void $.fetch("https://api.example.com/echo", { method: "POST", body: "{}" });
        await $.fetch("https://api.example.com/kept");
        $.log("told");
      }`,
      ["https"],
    );
    strictEqual(out.run?.outcome, "stopped");
    deepStrictEqual(out.logs, []);
    deepStrictEqual(
      out.calls?.map((c) => [c.url, c.to, c.status, c.stopped]),
      [["https://api.example.com/echo", "outside", null, true]],
    );
  });

  void it("refuses a request that isn't a bundle, and answers only its own routes", async () => {
    strictEqual((await post(mf, "/pre-receive", { key: "" })).status, 400);
    const bundle = { key: "r9", bundle: "b9", code: "" };
    strictEqual((await post(mf, "/call", bundle)).status, 400);
    strictEqual((await ask(mf, "/elsewhere", {})).status, 404);
    const get = await mf.dispatchFetch("http://hooks.local/pre-receive");
    strictEqual(get.status, 405);
  });
});
