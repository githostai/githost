// ContainerEgress (agent-egress.ts): what an agent's container reaches at gateway.internal. The
// engine Worker built as it deploys and run in Miniflare, its egress called as the interception calls
// it, with whose container it is in its props. One server stands in for githost's public origin and
// another for Claude's API; no real key is used anywhere.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { resolve } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { Miniflare } from "miniflare";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { sealBox } from "@githost/lib/sealed-box";
import { makeKeys } from "../../../config/keys.ts";
import { workerOptions } from "../../../scripts/workers.ts";
import { secretContext } from "../src/agent-githost.ts";
import { builtWorker } from "./built-worker.ts";
import { RUNNER_ROUTES } from "../../api/src/routes.ts";
import { askedAt } from "../../api/test/fixtures/engine-calls.ts";
import { headersOf, held } from "./judged.ts";

const DIR = resolve(import.meta.dirname, "..");
const keys = makeKeys();
const KEYS_PRIVATE_KEYS = keys.shared["KEYS_PRIVATE_KEYS"] ?? "";
const KEYS_PUBLIC_KEYS = keys.shared["KEYS_PUBLIC_KEYS"] ?? "";
const KEY = "sk-ant-stand-in-key";
const MINE = { runnerId: "runner-a", ownerId: 101, agentId: 7 };
/** A person's own codespace. */
const OWN = { runnerId: "runner-c", ownerId: 101, codespace: "harbor-x7" };
const OTHER = { runnerId: "runner-b", ownerId: 102, agentId: 8 };

/** api's answer naming the owner's codespace secret, sealed as repo seals it. */
async function signs(
  value: string,
  name: "ANTHROPIC_API_KEY" | "CLAUDE_CODE_OAUTH_TOKEN" = "ANTHROPIC_API_KEY",
  more: object = {},
): Promise<Answering> {
  const box = await sealBox(
    KEYS_PUBLIC_KEYS,
    secretContext(MINE.ownerId, name),
    value,
  );
  return {
    status: 200,
    body: JSON.stringify({
      may: true,
      ownerId: MINE.ownerId,
      name,
      box,
      ...more,
    }),
  };
}

interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
}
interface Answering {
  status: number;
  body: string;
  /** Its content-type; text/plain when unsaid. */
  type?: string;
}
const asked: Seen[] = [];
const claude: Seen[] = [];
/** What githost says to "may it spend", and what Claude's stand-in answers. */
let spend: Answering = { status: 200, body: "{}" };
let says: Answering = { status: 200, body: "hello" };
/** What githost says to what a call used. */
let takes: Answering = { status: 200, body: "answer" };
let servers: Server[] = [];
let mf: Miniflare;

async function standIn(
  seen: Seen[],
  answer: (path: string) => Answering,
  judge?: typeof held,
): Promise<string> {
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const path = req.url ?? "";
      judge?.(req.method ?? "", path, headersOf(req));
      seen.push({
        method: req.method ?? "",
        path,
        headers: req.headers,
        body: Buffer.concat(parts).toString("utf8"),
      });
      const { status, body, type } = answer(path);
      res.writeHead(status, { "content-type": type ?? "text/plain" }).end(body);
    });
  });
  servers = [...servers, server];
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const a = server.address();
  assert.ok(typeof a === "object" && a !== null);
  return `http://127.0.0.1:${String(a.port)}`;
}

/** Everything the engine wrote to its log, as workerd hands it on. */
const logged: string[] = [];
let githostAt = "";
let claudeAt = "";

/** The engine Worker. */
async function engineOf(): Promise<Miniflare> {
  const built = await builtWorker(DIR);
  const ring = keys.service.engine;
  assert.ok(ring !== undefined);
  const egress = (of?: typeof MINE | typeof OWN, boot = true) => ({
    type: "worker" as const,
    worker: built.config.name,
    exportName: "ContainerEgress",
    props:
      of === undefined
        ? {}
        : boot
          ? { of, boot: "11111111-1111-4111-8111-111111111111" }
          : { of },
  });
  const engine = new Miniflare({
    workers: [
      {
        config: {
          name: "container",
          compatibilityDate: built.config.compatibilityDate,
          env: {
            Mine: egress(MINE),
            Other: egress(OTHER),
            Own: egress(OWN),
            Unnamed: egress(),
            // A container started before starts had a boot, its intercept carried over a deploy as it was.
            Older: egress(MINE, false),
          },
          manifest: {
            mainModule: "container.js",
            modules: {
              "container.js": {
                type: "esm",
                contents: `export default {
                  async fetch(req, env) {
                    const { to, url, init } = await req.json();
                    const res = await env[to].fetch(url, { ...init, redirect: "manual" });
                    return Response.json({ status: res.status, body: await res.text(), headers: Object.fromEntries(res.headers) });
                  },
                };`,
              },
            },
          },
        },
      },
      workerOptions(built, {
        SERVICE_KEYS: ring,
        SERVICE_PUBLIC_KEYS: keys.servicePublic,
        PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
        KEYS_PRIVATE_KEYS,
        CLAUDE_API: claudeAt,
        RUNNER_GATEWAY: githostAt,
        RUNNER_SECRET: "s".repeat(40),
      }),
    ],
    cf: false,
    enableDevRegistry: false,
    handleStructuredLogs: ({ message }) => {
      logged.push(message);
    },
  });
  await engine.ready;
  return engine;
}

before(async () => {
  githostAt = await standIn(
    asked,
    (path) =>
      path === "/api/runner/claude"
        ? spend
        : path === "/api/runner/claude/used"
          ? takes
          : { status: 200, body: "answer" },
    held,
  );
  claudeAt = await standIn(claude, () => says);
  mf = await engineOf();
});

after(async () => {
  await mf.dispose();
  for (const server of servers) await new Promise((ok) => server.close(ok));
});

beforeEach(async () => {
  asked.length = 0;
  logged.length = 0;
  claude.length = 0;
  says = { status: 200, body: "hello" };
  takes = { status: 200, body: "answer" };
  spend = await signs(KEY);
});

/** The headers of the last call's answer. */
let lastHeaders = new Headers();

async function call(
  method: string,
  path: string,
  init: { headers?: Record<string, string>; body?: string } = {},
  to = "Mine",
  on: Miniflare = mf,
): Promise<Answering> {
  const res = await on.dispatchFetch("http://container/", {
    method: "POST",
    body: JSON.stringify({
      to,
      url: path.startsWith("http") ? path : `http://gateway.internal${path}`,
      init: { method, ...init },
    }),
  });
  const v: unknown = await res.json();
  const status: unknown = Reflect.get(Object(v), "status");
  const body: unknown = Reflect.get(Object(v), "body");
  const headers: unknown = Reflect.get(Object(v), "headers");
  assert.ok(typeof status === "number" && typeof body === "string");
  lastHeaders = new Headers(
    typeof headers === "object" && headers !== null
      ? Object.entries(headers).map(([k, x]) => [k, String(x)])
      : [],
  );
  return { status, body };
}

/** Whom a call's claim acts for, checked as auth checks it. */
async function claimOn(
  seen: Seen | undefined,
  purpose = "container",
): Promise<unknown> {
  const opened = await getAuthClaims(
    new Request("https://auth/", {
      headers: { authorization: seen?.headers.authorization ?? "" },
    }),
    {
      keys: await importIssuerKeys(keys.principalPublic, keys.servicePublic),
      self: "auth",
    },
  );
  return requireService(opened, { iss: ["engine"], purpose }).acting;
}

const CLAIM = { kind: "for", id: MINE.agentId };
const SENT = {
  headers: {
    authorization: "Bearer added-outside",
    "x-api-key": "added-outside",
    "x-githost-owner": String(OTHER.ownerId),
    cookie: "a=b",
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
  },
  body: "{}",
};

void describe("ContainerEgress", () => {
  void it("passes the runner protocol on as this container's runner, whatever the call says it is", async () => {
    for (const [method, path] of [
      ["POST", "/api/runner/jobs/take"],
      ["POST", "/api/runner/jobs/j_1/ack"],
      ["POST", "/api/runner/report"],
      ["POST", "/api/runner/sessions/s-1/token"],
      ["PUT", "/api/runner/sessions/s-1/transcript"],
      ["PUT", "/api/runner/sessions/s-1/changes"],
      ["PUT", "/api/runner/sessions/s-1/apps"],
      [
        "PUT",
        "/api/runner/sessions/s-1/transcript/pictures/" + "ab".repeat(32),
      ],
      [
        "PUT",
        "/api/runner/sessions/s-1/transcript/subagents/toolu_1?state=finished",
      ],
    ] as const) {
      const r = await call(method, path, {
        ...SENT,
        headers: { ...SENT.headers, "content-digest": "sha-256=:stated:" },
      });
      assert.deepEqual(r, { status: 200, body: "answer" }, path);
      const last = asked.at(-1);
      assert.ok(last !== undefined);
      assert.deepEqual([last.method, last.path], [method, path]);
      assert.deepEqual(await claimOn(last), CLAIM);
      assert.equal(last.headers["x-githost-owner"], String(MINE.ownerId));
      // What its sender hashed goes on, for api to check the body by.
      assert.equal(last.headers["content-digest"], "sha-256=:stated:");
      assert.equal(last.headers.cookie, undefined);
      assert.equal(last.headers["x-api-key"], undefined);
    }
  });

  void it("passes on every call githost-runner makes, so a new one can't work on a computer and not here", async () => {
    const source = readFileSync(
      resolve(DIR, "../../crates/githostd/src/api.rs"),
      "utf8",
    );
    const paths = new Set(
      [...source.matchAll(/"(?:\{\})?(\/api\/runner\/[^"?: ]+)/g)].map((m) =>
        (m[1] ?? "").replaceAll(/\{\w*\}/g, "ab".repeat(32)),
      ),
    );
    assert.ok(paths.size >= 10, [...paths].join("\n"));
    for (const path of paths) {
      // Only a person's own computer joins githost, takes the jobs of a repository's workflows, or keeps its
      // githost-runner up to date by itself: a container is replaced instead.
      if (/^\/api\/runner\/(?:join|ci|next-version)(?:\/|$)/.test(path))
        continue;
      const answers: number[] = [];
      for (const method of ["GET", "POST", "PUT"])
        answers.push((await call(method, path, {}, "Own")).status);
      assert.ok(
        answers.includes(200),
        `${path}: no call to it is passed on (CODESPACE_CALLS)`,
      );
    }
  });

  void it("passes a picture on whole, at the largest one may be", async () => {
    const path =
      "/api/runner/sessions/s-1/transcript/pictures/" + "ab".repeat(32);
    // Different all the way along, so a piece lost, repeated or moved shows.
    const body = Array.from({ length: 4 * 1024 * 128 }, (_, i) =>
      String(i).padStart(8, "0"),
    ).join("");
    assert.equal(body.length, 4 * 1024 * 1024);
    for (const to of ["Mine", "Own"]) {
      const r = await call("PUT", path, { ...SENT, body }, to);
      assert.equal(r.status, 200);
      assert.ok(asked.at(-1)?.body === body, to);
    }
  });

  void it("serves a container started before starts had a boot, all but the sign-in", async () => {
    const r = await call("POST", "/api/runner/jobs/take", SENT, "Older");
    assert.deepEqual(r, { status: 200, body: "answer" });
    assert.deepEqual(await claimOn(asked.at(-1)), CLAIM);
    const login = await call(
      "GET",
      "http://login.internal/claude-login",
      {},
      "Older",
    );
    assert.equal(login.status, 404);
    assert.equal(
      (await call("POST", "/api/runner/report", {}, "Unnamed")).status,
      403,
    );
  });

  void it("answers nothing else: CI's calls, the key's own question, the API, git", async () => {
    for (const [method, path] of [
      ["POST", "/api/runner/claude"],
      ["POST", "/api/runner/claude/used"],
      ["POST", "/api/runner/ended"],
      ["POST", "/api/runner/limited"],
      ["POST", "/api/runner/report/../ended"],
      ["POST", "/api/runner/%65nded"],
      ["POST", "/api/runner/ci/dispatches/d/runs"],
      ["POST", "/api/runner/x/../claude"],
      ["POST", "/api/runner/%2e%2e/runner/claude"],
      ["POST", "/api/runner//claude"],
      ["DELETE", "/api/runner"],
      ["GET", "/api/v3/user/codespaces/secrets"],
      ["POST", "/acme/widgets/git-upload-pack"],
      ["GET", "/"],
      ["GET", "http://elsewhere.example/api/runner"],
    ] as const) {
      const r = await call(method, path);
      assert.equal(r.status, 404, `${method} ${path}`);
    }
    assert.equal(asked.length, 0);
    assert.equal((await call("GET", "/api/runner", {}, "Unnamed")).status, 403);
  });

  void it("calls Claude with the owner's key, asking githost each time, and the container never sees it", async () => {
    says = { status: 200, body: `you sent ${KEY}` };
    const r = await call("POST", "/claude/v1/messages?beta=true", SENT);
    assert.deepEqual(r, { status: 200, body: "you sent [hidden]" });
    assert.equal(asked.length, 1);
    assert.deepEqual(await claimOn(asked[0]), CLAIM);
    const sent = claude.at(-1);
    assert.ok(sent !== undefined);
    assert.equal(sent.path, "/v1/messages?beta=true");
    assert.equal(sent.headers["x-api-key"], KEY);
    assert.equal(sent.headers.authorization, undefined);
    assert.equal(sent.headers.cookie, undefined);
    assert.equal(sent.headers["x-githost-owner"], undefined);
    assert.equal(sent.headers["anthropic-version"], "2023-06-01");
    assert.equal(sent.body, "{}");
    await call("POST", "/claude/v1/messages", SENT);
    assert.equal(asked.length, 2);
  });

  void it("names a message call as it asks, sends its body as it came, and tells what it used to the budget that let it go", async () => {
    spend = await signs(KEY, undefined, { budgetId: OTHER.agentId });
    says = {
      status: 200,
      body: JSON.stringify({
        model: "claude-opus-5-5",
        usage: { input_tokens: 3, output_tokens: 4 },
      }),
      type: "application/json",
    };
    const body = JSON.stringify({
      model: "claude-opus-5-5",
      max_tokens: 8000,
      thinking: { type: "enabled", budget_tokens: 4000 },
      output_config: { effort: "high" },
      messages: [],
    });
    await call("POST", "/claude/v1/messages", { ...SENT, body });
    for (let i = 0; i < 100 && asked.length < 2; i++)
      await new Promise((ok) => setTimeout(ok, 20));
    assert.equal(claude.at(-1)?.body, body);
    const ask: unknown = JSON.parse(asked[0]?.body ?? "null");
    // The model and effort it asks for, which githost holds to what its session may use, on every call.
    assert.deepEqual(Object.keys(ask ?? {}), ["call", "model", "effort"]);
    assert.equal(Reflect.get(Object(ask), "model"), "claude-opus-5-5");
    assert.equal(Reflect.get(Object(ask), "effort"), "high");
    const told: unknown = JSON.parse(asked[1]?.body ?? "null");
    assert.equal(asked[1]?.path, "/api/runner/claude/used");
    assert.equal(
      Reflect.get(Object(told), "call"),
      Reflect.get(Object(ask), "call"),
    );
    assert.equal(Reflect.get(Object(told), "budgetId"), OTHER.agentId);
  });

  void it("counts a message it couldn't read at the most it asked for, and refuses one too big to read", async () => {
    spend = await signs(KEY);
    says = { status: 200, body: "{cut off", type: "application/json" };
    const body = JSON.stringify({
      model: "claude-opus-5-5",
      max_tokens: 500,
      speed: "fast",
    });
    await call("POST", "/claude/v1/messages", { ...SENT, body });
    for (let i = 0; i < 100 && asked.length < 2; i++)
      await new Promise((ok) => setTimeout(ok, 20));
    const tell = asked.at(1);
    assert.ok(tell !== undefined);
    assert.equal(tell.path, "/api/runner/claude/used");
    const told: unknown = JSON.parse(tell.body);
    assert.deepEqual(Reflect.get(Object(told), "usage"), {
      model: "claude-opus-5-5",
      input: 0,
      output: 500,
      cacheCreation: 0,
      cacheRead: 0,
      cacheCreation1h: 0,
      fast: true,
      us: false,
      searches: 0,
    });
    const big = await call("POST", "/claude/v1/messages", {
      ...SENT,
      headers: { ...SENT.headers, "content-length": String(40 * 1024 * 1024) },
      body,
    });
    assert.equal(big.status, 413);
    assert.equal(asked.length, 2);
  });

  void it("calls Claude with an administrator's subscription token as a bearer, and the container never sees it", async () => {
    const token = "sk-ant-oat01-stand-in-mine";
    spend = await signs(token, "CLAUDE_CODE_OAUTH_TOKEN");
    says = { status: 200, body: `you sent ${token}` };
    const r = await call("POST", "/claude/v1/messages", SENT);
    assert.deepEqual(r, { status: 200, body: "you sent [hidden]" });
    const sent = claude.at(-1);
    assert.ok(sent !== undefined);
    assert.equal(sent.headers.authorization, "Bearer " + token);
    assert.equal(sent.headers["x-api-key"], undefined);
  });

  void it("signs with the owner's own codespace secret, opened with the keys ring and bound to the owner and its name", async () => {
    const token = "sk-ant-oat01-stand-in-codespace";
    const secret = async (name: string, ownerId = MINE.ownerId) => ({
      status: 200,
      body: JSON.stringify({
        may: true,
        ownerId: MINE.ownerId,
        name,
        box: await sealBox(
          KEYS_PUBLIC_KEYS,
          "codespace-secret a" + String(ownerId) + " " + name,
          token + "\n",
        ),
      }),
    });
    spend = await secret("CLAUDE_CODE_OAUTH_TOKEN");
    says = { status: 200, body: "ok" };
    assert.deepEqual(await call("POST", "/claude/v1/messages", SENT), {
      status: 200,
      body: "ok",
    });
    assert.equal(claude.at(-1)?.headers.authorization, "Bearer " + token);
    // Another owner's secret, or another name's, doesn't open as this one.
    const before = claude.length;
    spend = await secret("CLAUDE_CODE_OAUTH_TOKEN", OTHER.ownerId);
    assert.equal((await call("POST", "/claude/v1/messages", SENT)).status, 400);
    spend = {
      ...(await secret("ANTHROPIC_API_KEY")),
    };
    spend = {
      status: 200,
      body: spend.body.replace("ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"),
    };
    assert.equal((await call("POST", "/claude/v1/messages", SENT)).status, 400);
    assert.equal(claude.length, before);
  });

  void it("counts what a call used from Claude's own answer, streamed, and tells githost once it ends", async () => {
    const event = (data: unknown): string =>
      "data: " + JSON.stringify(data) + "\n\n";
    const stream =
      event({
        type: "message_start",
        message: {
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 9,
            cache_read_input_tokens: 70,
            output_tokens: 1,
          },
        },
      }) +
      event({ type: "message_delta", usage: { output_tokens: 33 } }) +
      event({ type: "message_stop" });
    says = { status: 200, body: stream, type: "text/event-stream" };
    const r = await call("POST", "/claude/v1/messages", SENT);
    assert.deepEqual(r, { status: 200, body: stream });
    for (let i = 0; i < 100 && asked.length < 2; i++)
      await new Promise((ok) => setTimeout(ok, 20));
    assert.equal(asked.length, 2);
    const told = asked[1];
    assert.ok(told !== undefined);
    assert.deepEqual(
      [told.method, told.path],
      ["POST", "/api/runner/claude/used"],
    );
    assert.deepEqual(await claimOn(told), CLAIM);
    const body: unknown = JSON.parse(told.body);
    assert.equal(Reflect.get(Object(body), "agent"), MINE.agentId);
    assert.equal(typeof Reflect.get(Object(body), "call"), "string");
    assert.deepEqual(Reflect.get(Object(body), "usage"), {
      model: "claude-opus-5-5",
      input: 9,
      output: 33,
      cacheCreation: 0,
      cacheRead: 70,
      cacheCreation1h: 0,
      fast: false,
      us: false,
      searches: 0,
    });
  });

  void it("keeps what a call used while githost is away, and tells it again, numbered as it was, with the next", async () => {
    says = {
      status: 200,
      body: JSON.stringify({
        model: "claude-opus-5-5",
        usage: { input_tokens: 3, output_tokens: 4 },
      }),
      type: "application/json",
    };
    const told = async (n: number): Promise<readonly unknown[]> => {
      const all = (): readonly Seen[] =>
        asked.filter((a) => a.path === "/api/runner/claude/used");
      for (let i = 0; i < 100 && all().length < n; i++)
        await new Promise((ok) => setTimeout(ok, 20));
      return all().map((a): unknown => JSON.parse(a.body));
    };
    takes = { status: 503, body: "away" };
    await call("POST", "/claude/v1/messages", SENT);
    const [first] = await told(1);
    takes = { status: 200, body: "answer" };
    await call("POST", "/claude/v1/messages", SENT);
    const [, again, next] = await told(3);
    assert.deepEqual(again, first);
    const of = (v: unknown, name: string): unknown =>
      Reflect.get(Object(v), name);
    assert.match(String(of(first, "stream")), /^[0-9a-f-]{36}$/);
    assert.equal(of(next, "stream"), of(first, "stream"));
    assert.equal(of(next, "seq"), Number(of(first, "seq")) + 1);
    assert.notEqual(of(next, "call"), of(first, "call"));
  });

  void it("tells githost nothing of a call that used nothing: counting tokens, or a refusal", async () => {
    says = {
      status: 200,
      body: JSON.stringify({ input_tokens: 40 }),
      type: "application/json",
    };
    await call("POST", "/claude/v1/messages/count_tokens", SENT);
    says = {
      status: 429,
      body: JSON.stringify({
        type: "error",
        error: { type: "rate_limit_error" },
      }),
      type: "application/json",
    };
    await call("POST", "/claude/v1/messages", SENT);
    await new Promise((ok) => setTimeout(ok, 200));
    assert.deepEqual(
      asked.map((a) => a.path),
      ["/api/runner/claude", "/api/runner/claude"],
    );
  });

  void it("keeps the key from every other Claude route", async () => {
    for (const [method, path] of [
      ["POST", "/claude/v1/messages/batches"],
      ["GET", "/claude/v1/organizations/api_keys"],
      ["POST", "/claude/v1/files"],
      ["GET", "/claude/v1/messages"],
      ["POST", "/claude/v1/models/../messages/batches"],
      ["GET", "/claude/v1/models/%2e%2e%2ffiles"],
    ] as const) {
      const r = await call(method, path, method === "GET" ? {} : SENT);
      assert.equal(r.status, 404, path);
      assert.match(r.body, /"type":"error"/);
    }
    assert.equal(claude.length, 0);
    assert.equal(asked.length, 0);
  });

  void it("holds a key its owner limited to messages to them, and refuses the rest one by one", async () => {
    const place = {
      hosts: ["api.anthropic.com"],
      headers: [{ header: "x-api-key", how: "bare" }],
      calls: [{ name: "message", method: "POST", path: "/v1/messages" }],
    };
    const signed: unknown = JSON.parse((await signs(KEY)).body);
    spend = {
      status: 200,
      body: JSON.stringify({ ...Object(signed), place }),
    };
    const counted = await call(
      "POST",
      "/claude/v1/messages/count_tokens",
      SENT,
    );
    assert.equal(counted.status, 404);
    assert.match(counted.body, /limited to other calls/);
    assert.equal((await call("GET", "/claude/v1/models")).status, 404);
    assert.equal(claude.length, 0);
    assert.equal((await call("POST", "/claude/v1/messages", SENT)).status, 200);
    assert.deepEqual(
      claude.map((c) => c.path),
      ["/v1/messages"],
    );
  });

  void it("sends Claude no key in another service's form that's kept with no limits, and says why", async () => {
    spend = await signs("gateway-made-up-key");
    const r = await call("POST", "/claude/v1/messages", SENT);
    assert.equal(r.status, 400);
    assert.match(r.body, /no_key_error.*form of Anthropic's keys/);
    assert.doesNotMatch(r.body, /gateway-made-up-key/);
    assert.equal(claude.length, 0);
  });

  void it("says why when the agent may not spend, as Claude would say it, and asks to try again when githost is away", async () => {
    spend = {
      status: 200,
      body: JSON.stringify({
        may: false,
        why: "no-key",
        message: "Give a key",
      }),
    };
    assert.deepEqual(await call("POST", "/claude/v1/messages", SENT), {
      status: 400,
      body: JSON.stringify({
        type: "error",
        error: {
          type: "no_key_error",
          message: "This agent has no Claude secret it can use. Give a key",
        },
      }),
    });
    // So is a spent budget: the runner reads the cause from the type.
    spend = {
      status: 200,
      body: JSON.stringify({ may: false, why: "budget", message: "Spent" }),
    };
    assert.deepEqual(await call("POST", "/claude/v1/messages", SENT), {
      status: 400,
      body: JSON.stringify({
        type: "error",
        error: { type: "budget_exceeded_error", message: "Spent" },
      }),
    });
    // So is a model or effort its session may not use: the turn ends, and nothing is tried again.
    spend = {
      status: 200,
      body: JSON.stringify({
        may: false,
        why: "model",
        message: "This session may not call Claude on this",
      }),
    };
    assert.deepEqual(await call("POST", "/claude/v1/messages", SENT), {
      status: 400,
      body: JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "This session may not call Claude on this",
        },
      }),
    });
    for (const status of [401, 500]) {
      spend = { status, body: "no" };
      const r = await call("POST", "/claude/v1/messages", SENT);
      assert.equal(r.status, 503);
    }
    assert.equal(claude.length, 0);
  });

  void it("ends the turn when Anthropic refuses the key, in its words, and lets it retry what may pass", async () => {
    const refusal = '{"type":"error","error":{"message":"invalid x-api-key"}}';
    for (const [status, seen] of [
      [401, 400],
      [403, 400],
      [429, 429],
      [529, 529],
    ] as const) {
      says = { status, body: refusal };
      assert.deepEqual(await call("POST", "/claude/v1/messages", SENT), {
        status: seen,
        body: refusal,
      });
    }
  });

  void it("refuses the next call once the key is removed", async () => {
    assert.equal((await call("POST", "/claude/v1/messages", SENT)).status, 200);
    spend = {
      status: 200,
      body: JSON.stringify({ may: false, why: "no-key", message: "No key" }),
    };
    assert.equal((await call("POST", "/claude/v1/messages", SENT)).status, 400);
    assert.equal(claude.length, 1);
  });

  void it("sends nothing that could be a real key to anywhere but Anthropic, nor into an answer or the log", async () => {
    // Made up, but not plainly so; CLAUDE_API here is a stand-in.
    for (const key of [
      "sk-ant-api03-abc",
      "sk-ant-oat01-abc",
      "sk-ant-oat02-stand-in-",
      "standin-token",
    ]) {
      spend = await signs(
        key,
        key === "standin-token" ? "CLAUDE_CODE_OAUTH_TOKEN" : undefined,
      );
      const r = await call("POST", "/claude/v1/messages", SENT);
      assert.equal(r.status, 400, key);
      assert.match(r.body, /won't send a real key/);
      assert.ok(!r.body.includes(key));
      assert.ok(!logged.some((line) => line.includes(key)));
    }
    assert.equal(claude.length, 0);
  });

  void it("opens no secret sealed for another account", async () => {
    const r = await call("POST", "/claude/v1/messages", SENT, "Other");
    assert.equal(r.status, 400);
    assert.match(r.body, /set it again/);
    assert.equal(claude.length, 0);
  });

  void it("keeps each agent's folder under its own prefix", async () => {
    assert.equal((await call("GET", "/disk/manifest")).status, 404);
    const put = await call("PUT", "/disk/manifest", { body: "saved" });
    assert.equal(put.status, 204);
    assert.deepEqual(await call("GET", "/disk/manifest"), {
      status: 200,
      body: "saved",
    });
    assert.equal(
      (await call("GET", "/disk/manifest", {}, "Other")).status,
      404,
    );
    for (const path of [
      "/disk/../runner-a/manifest",
      "/disk/%2e%2e%2frunner-a%2fmanifest",
      "/disk/runner-a/manifest",
      "/disk/..",
    ])
      assert.equal((await call("GET", path, {}, "Other")).status, 404, path);
    // The list is of the agent's own names only, without its prefix.
    assert.deepEqual(JSON.parse((await call("GET", "/disk/")).body), {
      names: ["manifest"],
      cursor: null,
    });
    assert.deepEqual(
      JSON.parse((await call("GET", "/disk/", {}, "Other")).body),
      {
        names: [],
        cursor: null,
      },
    );
    assert.equal((await call("DELETE", "/disk/manifest")).status, 204);
    assert.equal((await call("GET", "/disk/manifest")).status, 404);
  });

  void it("takes a retired agent's download in pieces, finished once however often it's asked", async () => {
    const at = "/disk/left-1.zip/uploads";
    const begin = async (): Promise<string> => {
      const begun = await call("POST", at);
      assert.equal(begun.status, 201, begun.body);
      const { uploadId } = JSON.parse(begun.body) as { uploadId: string };
      return `${at}/${encodeURIComponent(uploadId)}`;
    };
    // R2 takes a piece that isn't the last from 5 MiB.
    const pieces = ["a".repeat(5 << 20), "the rest"];
    const up = await begin();
    const etags: string[] = [];
    for (const [i, body] of pieces.entries()) {
      const sent = await call("PUT", `${up}/${String(i + 1)}`, { body });
      assert.equal(sent.status, 200, sent.body);
      etags.push((JSON.parse(sent.body) as { etag: string }).etag);
    }
    assert.equal((await call("GET", "/disk/left-1.zip")).status, 404);
    const bytes = pieces.join("").length;
    const finish = { body: JSON.stringify({ etags, bytes }) };
    for (let asked = 0; asked < 2; asked++)
      assert.equal((await call("POST", `${up}/complete`, finish)).status, 204);
    assert.equal((await call("GET", "/disk/left-1.zip")).body, pieces.join(""));
    // Another's finish isn't taken for this one's.
    assert.notEqual(
      (await call("POST", `${up}/complete`, finish, "Other")).status,
      204,
    );
    assert.equal((await call("DELETE", await begin())).status, 204);
    // A person's codespace sends what only it has the same way, to a folder of its own (githost#925).
    const own = await call("POST", at, {}, "Own");
    assert.equal(own.status, 201, own.body);
    const { uploadId } = JSON.parse(own.body) as { uploadId: string };
    const theirs = `${at}/${encodeURIComponent(uploadId)}`;
    const only = await call("PUT", `${theirs}/1`, { body: "work" }, "Own");
    const { etag } = JSON.parse(only.body) as { etag: string };
    const done = { body: JSON.stringify({ etags: [etag], bytes: 4 }) };
    assert.equal(
      (await call("POST", `${theirs}/complete`, done, "Own")).status,
      204,
    );
    assert.equal(
      (await call("GET", "/disk/left-1.zip", {}, "Own")).body,
      "work",
    );
    assert.equal((await call("GET", "/disk/left-1.zip")).body, pieces.join(""));
    // Only the downloads go so: the memory's own objects are written whole.
    assert.equal((await call("POST", "/disk/manifest/uploads")).status, 404);
  });

  void it("keeps only what R2 got as the container hashed it, and answers the hash with a read", async () => {
    const saved = "a pack's bytes";
    const hash = createHash("sha256").update(saved).digest("hex");
    const wrong = createHash("sha256").update("other bytes").digest("hex");
    const damaged = await call("PUT", "/disk/pack-a", {
      body: saved,
      headers: { "x-githost-sha256": wrong },
    });
    assert.equal(damaged.status, 422, damaged.body);
    assert.equal((await call("GET", "/disk/pack-a")).status, 404);
    const bad = await call("PUT", "/disk/pack-a", {
      body: saved,
      headers: { "x-githost-sha256": "XYZ" },
    });
    assert.equal(bad.status, 400);
    const put = await call("PUT", "/disk/pack-a", {
      body: saved,
      headers: { "x-githost-sha256": hash },
    });
    assert.equal(put.status, 204, put.body);
    assert.equal((await call("GET", "/disk/pack-a")).body, saved);
    assert.equal(lastHeaders.get("x-githost-sha256"), hash);
    await call("DELETE", "/disk/pack-a");
  });

  void it("writes a manifest only over the version its writer last saw", async () => {
    const first = await call("PUT", "/disk/manifest", {
      body: "one",
      headers: { "if-none-match": "*" },
    });
    assert.equal(first.status, 204, first.body);
    const one = lastHeaders.get("etag");
    assert.ok(one !== null && one !== "");
    // A second writer that thought there was none loses, and nothing changes.
    const again = await call("PUT", "/disk/manifest", {
      body: "other",
      headers: { "if-none-match": "*" },
    });
    assert.equal(again.status, 412);
    const read = await call("GET", "/disk/manifest");
    assert.equal(read.body, "one");
    assert.equal(lastHeaders.get("etag"), one);
    const two = await call("PUT", "/disk/manifest", {
      body: "two",
      headers: { "if-match": one },
    });
    assert.equal(two.status, 204, two.body);
    // The writer still at the first version loses.
    const stale = await call("PUT", "/disk/manifest", {
      body: "stale",
      headers: { "if-match": one },
    });
    assert.equal(stale.status, 412);
    assert.equal((await call("GET", "/disk/manifest")).body, "two");
    await call("DELETE", "/disk/manifest");
  });

  void it("passes a person's codespace the runner protocol, as theirs, and nothing of an agent's", async () => {
    const r = await call(
      "POST",
      "/api/runner/report",
      {
        ...SENT,
        headers: { ...SENT.headers, "x-githost-codespace": "runner-z" },
      },
      "Own",
    );
    assert.deepEqual(r, { status: 200, body: "answer" });
    const last = asked.at(-1);
    assert.deepEqual(await claimOn(last, "codespace-machine"), {
      kind: "for",
      id: OWN.ownerId,
    });
    assert.equal(last?.headers["x-githost-owner"], String(OWN.ownerId));
    assert.equal(last.headers["x-githost-codespace"], OWN.runnerId);
    // What it's opened on, its devcontainer.json as it is now, and its terminal's credential are asked for by it
    // alone: an agent's container has no such calls.
    for (const [method, path] of [
      ["GET", "/api/runner/codespace"],
      ["POST", "/api/runner/devcontainer"],
      ["POST", "/api/runner/credential"],
    ] as const) {
      assert.equal(
        (await call(method, path, {}, "Own")).status,
        200,
        `${method} ${path}`,
      );
      asked.length = 0;
      assert.equal(
        (await call(method, path, {}, "Mine")).status,
        404,
        `${method} ${path}`,
      );
      assert.equal(asked.length, 0, `${method} ${path}`);
    }
    for (const [method, path] of [
      ["POST", "/claude/v1/messages"],
      ["GET", "http://login.internal/claude-login"],
      ["POST", "/api/runner/claude"],
      ["POST", "/api/runner/secrets"],
      ["POST", "/api/runner/ended"],
      ["DELETE", "/api/runner"],
      ["GET", "/api/v3/user"],
      ["POST", "/saved-disk/other"],
    ] as const)
      assert.equal(
        (await call(method, path, {}, "Own")).status,
        404,
        method + " " + path,
      );
    assert.equal(asked.length + claude.length, 0);
    // Its own disk's save, with no Container here to save: said so, and never as if it had been. An agent's
    // container has no such call.
    assert.equal((await call("GET", "/saved-disk", {}, "Own")).status, 405);
    assert.equal((await call("POST", "/saved-disk", {}, "Own")).status, 503);
    assert.equal((await call("POST", "/saved-disk", {}, "Mine")).status, 404);
    // Its agents' conversations are kept in a folder of its own: an agent's container finds nothing of it.
    assert.equal(
      (await call("PUT", "/disk/manifest", { body: "talk" }, "Own")).status,
      204,
    );
    assert.equal((await call("GET", "/disk/manifest", {}, "Own")).body, "talk");
    assert.notEqual(
      (await call("GET", "/disk/manifest", {}, "Mine")).body,
      "talk",
    );
    assert.equal(
      (await call("DELETE", "/disk/manifest", {}, "Own")).status,
      204,
    );
    // githost's own programs, as the machine image has them, and nothing else kept in that bucket.
    const set = "/machine-tools/" + "d".repeat(64);
    assert.equal((await call("GET", set, {}, "Own")).status, 404);
    await (
      await mf.getR2Bucket("folders", "githost-engine")
    ).put(`machine-tools/${"d".repeat(64)}.tar.gz`, "set");
    assert.equal((await call("GET", set, {}, "Own")).body, "set");
    assert.equal((await call("PUT", set, { body: "x" }, "Own")).status, 405);
    assert.equal((await call("GET", set, {}, "Mine")).status, 404);
    // Its answer to a keep of its work, passed on as theirs. Its object holds no codespace here to put to sleep,
    // and githost's answer stands. An agent's container has no such call.
    const kept = await call("POST", "/api/runner/keep/job-1", SENT, "Own");
    assert.deepEqual(kept, { status: 200, body: "answer" });
    assert.equal(asked.at(-1)?.headers["x-githost-codespace"], OWN.runnerId);
    assert.equal(
      (await call("GET", "/api/runner/keep/job-1", {}, "Own")).status,
      404,
    );
    assert.equal(
      (await call("POST", "/api/runner/keep/job-1", SENT, "Mine")).status,
      404,
    );
    asked.length = 0;
    // An agent's container names no codespace, whatever its call says.
    await call(
      "POST",
      "/api/runner/report",
      { headers: { "x-githost-codespace": OWN.runnerId } },
      "Mine",
    );
    assert.equal(asked[0]?.headers["x-githost-codespace"], undefined);
  });
});

void describe("a container's calls to githost", () => {
  void it("reach only routes that take its claim, of all those a runner has", async () => {
    // Each route api has for a runner, asked for by an agent's container and by a codespace. What gets through is held
    // to api's list of the engine's calls (judged.ts), so a call let through here that it doesn't name fails this file.
    const passed = async (to: "Mine" | "Own"): Promise<readonly string[]> => {
      asked.length = 0;
      for (const route of RUNNER_ROUTES.map((r) => r.method + " " + r.path)) {
        const { method, path } = askedAt(route);
        await call(method, path, method === "GET" ? {} : { body: "{}" }, to);
      }
      return asked.map((seen) => seen.method + " " + seen.path);
    };
    const mine = await passed("Mine");
    const own = await passed("Own");
    assert.ok(mine.includes("POST /api/runner/report"));
    assert.ok(!mine.includes("POST /api/runner/credential"));
    assert.ok(own.includes("POST /api/runner/credential"));
    assert.ok(own.includes("POST /api/runner/keep/s1"));
  });
});
