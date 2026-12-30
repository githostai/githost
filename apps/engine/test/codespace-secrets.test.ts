// A container start's codespace secrets (codespace-secrets.ts): what the engine asks api, what it opens, what
// it leaves out, and that no value reaches a log.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { sealBox } from "@githost/lib/sealed-box";
import { makeKeys, x25519Ring } from "../../../config/keys.ts";
import type * as AgentGithost from "../src/agent-githost.ts";
import { agentStart } from "../src/agent-start.ts";
import * as CodespaceSecrets from "../src/codespace-secrets.ts";
import * as ContainerLife from "../src/container-life.ts";
import { held } from "./judged.ts";

const keys = makeKeys();
const ring = x25519Ring("k1");
const OPENS = JSON.stringify(ring.ring);
const PUBLIC = JSON.stringify(ring.public);
const OF: AgentGithost.Of = { runnerId: "runner-a", ownerId: 101, agentId: 7 };
const ORIGIN = "https://githost.example";
const ELSEWHERE = new Set(["githost.example", "api.anthropic.com"]);

/** A person's own codespace. */
const OWN: AgentGithost.CodespaceOf = {
  runnerId: "runner-c",
  ownerId: 101,
  codespace: "harbor-x7",
};

interface Asked {
  readonly codespace: string | null;
  readonly method: string;
  readonly path: string;
  readonly owner: string | null;
}

function githostWith(answer: () => Response | Promise<Response>): {
  githost: AgentGithost.Githost;
  asked: Asked[];
} {
  const asked: Asked[] = [];
  const engine = keys.service.engine;
  assert.ok(engine !== undefined);
  return {
    asked,
    githost: {
      origin: ORIGIN,
      serviceKeys: engine,
      claudeApi: "",
      keys: { open: undefined, seal: "" },
      send: async (request) => {
        held(request.method, request.url, (name) => request.headers.get(name));
        const url = new URL(request.url);
        asked.push({
          method: request.method,
          path: url.pathname,
          owner: request.headers.get("x-githost-owner"),
          codespace: request.headers.get("x-githost-codespace"),
        });
        return await answer();
      },
    },
  };
}

const sealed = (scope: string, name: string, value: string): Promise<string> =>
  sealBox(PUBLIC, CodespaceSecrets.boxContext(scope, name), value);

async function entry(
  name: string,
  scope: string,
  value: string,
  level = "repository",
): Promise<Record<string, unknown>> {
  return {
    name,
    level,
    scope,
    box: await sealed(scope, name, value),
    standIn: null,
  };
}

const answered = (
  secrets: unknown[],
  remoteControl = false,
  saved: unknown[] = [],
): Response =>
  Response.json({
    secrets,
    keys: saved,
    left: [],
    repoId: 12,
    more: false,
    remoteControl,
  });

/** A saved key as api lists it. */
const savedKey = (key: string, name: string, hosts: readonly string[]) => ({
  key,
  name,
  hosts,
  shape: { prefix: "npm_", length: 40, alphabet: "base62" },
});

/** Every line logged while `run` runs, as text. */
let logged: string[] = [];
const originals = { log: console.log, error: console.error };
beforeEach(() => {
  logged = [];
  const keep = (...parts: unknown[]): void => {
    logged.push(parts.map((p) => String(p)).join(" "));
  };
  console.log = keep;
  console.error = keep;
});
afterEach(() => {
  console.log = originals.log;
  console.error = originals.error;
});

void describe("CodespaceSecrets.oneSaved, a key given to an agent at work", () => {
  const ASKED = { id: "a5.7", name: "SHIP_KEY" };
  const one = async (
    names: Readonly<Record<string, string>>,
    answer: unknown,
    status = 200,
  ) => {
    const { githost, asked } = githostWith(() =>
      Response.json(answer, { status }),
    );
    const got = await CodespaceSecrets.oneSaved(
      githost,
      OWN,
      "s-1",
      ASKED,
      { repoId: 12, names },
      ELSEWHERE,
    );
    return { got, asked: asked.length };
  };
  const key = savedKey("a5.7", "SHIP_KEY", ["api.example.com"]);

  void it("is set where it works, when githost says it's the agent's", async () => {
    const { got } = await one({}, { key, kept: false });
    assert.deepEqual(got, { ...key, repoId: 12 });
    assert.equal((await one({}, { key: null, kept: false })).got, "not-given");
    // Never another than the one it was asked about.
    for (const other of [
      { ...key, key: "a5.8" },
      { ...key, name: "OTHER" },
    ])
      assert.equal(
        (await one({}, { key: other, kept: false })).got,
        "not-given",
      );
    const [taken] = ELSEWHERE;
    assert.equal(
      (await one({}, { key: { ...key, hosts: [taken] }, kept: false })).got,
      "no-host",
    );
    await assert.rejects(one({}, {}, 503));
  });

  void it("takes the name only of a key that's no longer the agent's", async () => {
    const had = { SHIP_KEY: "r12.3" };
    assert.equal((await one(had, { key, kept: true })).got, "name-taken");
    assert.notEqual((await one(had, { key, kept: false })).got, "name-taken");
    // The one it has, asked for again: its stand-in is made again, as the answer that time may have been lost.
    const same = await one({ SHIP_KEY: key.key }, { key, kept: false });
    assert.deepEqual(same.got, { ...key, repoId: 12 });
    // A plain secret, or one held back, keeps its name until the next start, and nobody is asked.
    for (const set of ["", "a101:SHIP_KEY"])
      assert.deepEqual(await one({ SHIP_KEY: set }, { key, kept: false }), {
        got: "name-taken",
        asked: 0,
      });
  });
});

void describe("CodespaceSecrets.forAgent", () => {
  const withLeft = (
    secrets: unknown[],
    left: unknown[],
    saved: unknown[] = [],
  ): Response =>
    Response.json({
      secrets,
      left,
      keys: saved,
      repoId: 12,
      more: false,
      remoteControl: false,
    });

  /** A codespace whose key door takes none. */
  const none = async () => ({});

  void it("has a held-back one as the stand-in the codespace makes for it, and names one it can't", async () => {
    const held = (name: string) => ({
      name,
      scope: "a101",
      level: "user",
      box: null,
      standIn: {
        secret: "a101:" + name,
        where: { hosts: ["api.example.com"] },
        shape: { prefix: "", length: 40, alphabet: "base62" },
      },
    });
    const { githost } = githostWith(() =>
      withLeft([held("API"), held("NO_ROOM"), held("NODE_OPTIONS")], []),
    );
    const asked: string[][] = [];
    assert.deepEqual(
      await CodespaceSecrets.forAgent(
        githost,
        OWN,
        "s-1",
        OPENS,
        ELSEWHERE,
        async (h) => {
          asked.push(h.map((k) => k.key));
          return { API: "a-stand-in" };
        },
      ),
      {
        secrets: { API: "a-stand-in" },
        zone: null,
        standIns: [{ name: "API", hosts: ["api.example.com"] }],
        left: [
          { name: "NODE_OPTIONS", why: "unreadable" },
          { name: "NO_ROOM", why: "held-back" },
        ],
      },
    );
    assert.deepEqual(asked, [["a101:API", "a101:NO_ROOM"]]);
  });

  void it("has its saved keys with them, in one call, and names each it can't have with why", async () => {
    const plain = await entry("NPM_TOKEN", "a101", "a-plain-one", "user");
    const { githost } = githostWith(() =>
      withLeft(
        [plain],
        [],
        [
          savedKey("r12.1", "NPM_TOKEN", ["registry.npmjs.org"]),
          savedKey("a5.2", "NO_ROOM", ["api.example.com"]),
          savedKey("a5.3", "CLAUDE", ["API.anthropic.com"]),
        ],
      ),
    );
    const held: (readonly [string, number | null | undefined])[] = [];
    let calls = 0;
    assert.deepEqual(
      await CodespaceSecrets.forAgent(
        githost,
        OWN,
        "s-1",
        OPENS,
        ELSEWHERE,
        async (h) => {
          calls += 1;
          held.push(...h.map((k) => [k.key, k.repoId] as const));
          return { NPM_TOKEN: "a-stand-in" };
        },
      ),
      {
        // The saved key has the name, and the secret's value goes nowhere.
        secrets: { NPM_TOKEN: "a-stand-in" },
        zone: null,
        standIns: [{ name: "NPM_TOKEN", hosts: ["registry.npmjs.org"] }],
        left: [
          { name: "CLAUDE", why: "no-host" },
          { name: "NO_ROOM", why: "too-many" },
        ],
      },
    );
    assert.equal(calls, 1);
    assert.deepEqual(held, [
      ["r12.1", 12],
      ["a5.2", 12],
    ]);
  });

  void it("opens an agent's own, asked for by its session, and names what it isn't given with why", async () => {
    const left = [
      { name: "NPM_TOKEN", why: "no-write" },
      { name: "ORG", why: "other-owner" },
    ];
    const one = await entry("DB_URL", "a101", "postgres://v", "user");
    const wrong = { ...one, name: "MOVED" };
    const { githost, asked } = githostWith(() =>
      withLeft(
        [one, wrong, { ...one, name: "NODE_EXTRA_CA_CERTS" }],
        [...left, 7],
      ),
    );
    assert.deepEqual(
      await CodespaceSecrets.forAgent(
        githost,
        OWN,
        "s-1",
        OPENS,
        ELSEWHERE,
        none,
      ),
      {
        secrets: { DB_URL: "postgres://v" },
        zone: null,
        standIns: [],
        left: [
          ...left,
          { name: "MOVED", why: "unreadable" },
          { name: "NODE_EXTRA_CA_CERTS", why: "unreadable" },
        ],
      },
    );
    assert.deepEqual(asked, [
      {
        method: "POST",
        path: "/api/runner/secrets",
        owner: "101",
        codespace: "runner-c",
      },
    ]);
    assert.equal(logged.length, 1);
    assert.match(logged[0] ?? "", /MOVED NODE_EXTRA_CA_CERTS$/);
    assert.ok(!logged.join("").includes("postgres://v"));
  });

  void it("fails rather than answer none: githost's refusal as it is, anything else to be tried again", async () => {
    for (const [answer, status] of [
      [() => Response.json({}, { status: 409 }), 409],
      [() => Response.json({}, { status: 500 }), 503],
      [() => new Response("not JSON"), 503],
      [() => Promise.reject(new Error("away")), 503],
    ] as const) {
      const { githost } = githostWith(answer);
      await assert.rejects(
        CodespaceSecrets.forAgent(githost, OWN, "s-1", OPENS, ELSEWHERE, none),
        { status, type: "secrets-unread" },
      );
    }
  });

  void it("refuses an answer that doesn't say what the agent isn't given, at a session and at a start", async () => {
    const mine = await entry("MINE", "a101", "persons-own", "user");
    const { githost } = githostWith(() =>
      Response.json({
        secrets: [mine],
        keys: [],
        repoId: 12,
        more: false,
        remoteControl: false,
      }),
    );
    await assert.rejects(
      CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE),
      /couldn't be read/,
    );
    await assert.rejects(
      CodespaceSecrets.forAgent(githost, OWN, "s-1", OPENS, ELSEWHERE, none),
      { status: 503, type: "secrets-unread" },
    );
  });
});

void describe("CodespaceSecrets.forStart", () => {
  void it("asks nothing and adds nothing without KEYS_PRIVATE_KEYS", async () => {
    const { githost, asked } = githostWith(() => answered([]));
    for (const opens of [undefined, "", "  "]) {
      const got = await CodespaceSecrets.forStart(
        githost,
        OF,
        opens,
        ELSEWHERE,
      );
      assert.deepEqual(got.env, {});
    }
    assert.equal(asked.length, 0);
  });

  void it("has an agent's saved keys first, each with where it works, and a name once", async () => {
    const same = await entry("NPM_TOKEN", "a101", "made-up-plain", "user");
    const { githost } = githostWith(() =>
      answered([same], false, [
        savedKey("a5.2", "NPM_TOKEN", ["registry.npmjs.org"]),
        savedKey("a5.3", "OURS", ["githost.example"]),
        savedKey("a5.4", "MORE", ["api.example.com", "api.anthropic.com"]),
      ]),
    );
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE);
    assert.deepEqual(got.env, {});
    assert.equal(got.userOf, null);
    assert.deepEqual(
      got.held.map((k) => [k.key, k.hosts, k.repoId]),
      [
        ["a5.2", ["registry.npmjs.org"], 12],
        ["a5.4", ["api.example.com"], 12],
      ],
    );
    assert.deepEqual(got.left, [{ name: "OURS", why: "no-host" }]);
    // One there was no room for is named, and all are when no stand-in could be made.
    const named = (made: Parameters<typeof CodespaceSecrets.naming>[1]) =>
      CodespaceSecrets.naming(got, made).left.slice(1);
    assert.deepEqual(named({ env: { MORE: "x" }, hosts: new Map() }), [
      { name: "NPM_TOKEN", why: "too-many" },
    ]);
    assert.deepEqual(named(undefined), [
      { name: "NPM_TOKEN", why: "held-back" },
      { name: "MORE", why: "held-back" },
    ]);
  });

  void it("asks an api that doesn't list keys again, rather than start without them unsaid", async () => {
    const { githost } = githostWith(() =>
      Response.json({ secrets: [], left: [], remoteControl: false }),
    );
    await assert.rejects(
      CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE),
      (error: unknown) =>
        error instanceof ContainerLife.StartRefused && !error.final,
    );
    // A person's own codespace has none to list.
    const own = await CodespaceSecrets.forStart(githost, OWN, OPENS, ELSEWHERE);
    assert.deepEqual(own.left, []);
  });

  void it("asks as a person's own codespace for theirs", async () => {
    const mine = await entry("MINE", "a101", "v", "user");
    const { githost, asked } = githostWith(() => answered([mine]));
    const got = await CodespaceSecrets.forStart(githost, OWN, OPENS, ELSEWHERE);
    assert.deepEqual(got.env, { MINE: "v", GITHOST_SECRET_ENV: "MINE" });
    assert.deepEqual(asked, [
      {
        method: "POST",
        path: "/api/runner/secrets",
        owner: "101",
        codespace: "runner-c",
      },
    ]);
  });

  void it("asks api once, as the container, and puts each opened value in env, named in GITHOST_SECRET_ENV", async () => {
    const secrets = [
      await entry("API_TOKEN", "r12", "made-up-repo-value"),
      await entry("ORG_THING", "a200", "made-up-org-value", "organization"),
    ];
    const { githost, asked } = githostWith(() => answered(secrets));
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE);
    assert.deepEqual(asked, [
      {
        method: "POST",
        path: "/api/runner/secrets",
        owner: "101",
        codespace: null,
      },
    ]);
    assert.deepEqual(got.env, {
      API_TOKEN: "made-up-repo-value",
      ORG_THING: "made-up-org-value",
      GITHOST_SECRET_ENV: "API_TOKEN ORG_THING",
    });
    assert.deepEqual(got.secretNames, ["API_TOKEN", "ORG_THING"]);
    assert.equal(got.userOf, null);
  });

  void it("says whose user secrets it holds, only once one of theirs opens", async () => {
    const mine = await entry("MINE", "a101", "made-up-user-value", "user");
    const { githost } = githostWith(() => answered([mine]));
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE);
    assert.equal(got.userOf, 101);
    const moved = { ...mine, scope: "a102" };
    const none = await CodespaceSecrets.forStart(
      githostWith(() => answered([moved])).githost,
      OF,
      OPENS,
      ELSEWHERE,
    );
    assert.equal(none.userOf, null);
  });

  void it("opens a box only for the scope and name it was sealed for", async () => {
    const moved = {
      ...(await entry("API_TOKEN", "r12", "made-up-value")),
      scope: "r13",
    };
    const renamed = {
      ...(await entry("API_TOKEN", "r12", "made-up-value")),
      name: "OTHER",
    };
    const { githost } = githostWith(() => answered([moved, renamed]));
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE);
    assert.deepEqual(got.env, {});
  });

  void it("gives a held-back secret as a stand-in toward its hosts, never its value, and leaves out one it can't make", async () => {
    const SHAPE = { prefix: "npm_", length: 40, alphabet: "base62" };
    const held = {
      name: "NPM_TOKEN",
      level: "user",
      scope: "a101",
      box: null,
      standIn: {
        secret: "a101:NPM_TOKEN",
        where: {
          hosts: ["registry.npmjs.org"],
          headers: [{ header: "authorization", how: "bearer" }],
          calls: null,
        },
        shape: SHAPE,
      },
    };
    // Even a box beside a stand-in is never opened into env.
    const boxed = {
      ...held,
      name: "BOXED",
      box: await sealed("a101", "BOXED", "made-up-boxed-value"),
      standIn: { ...held.standIn, secret: "a101:BOXED" },
    };
    // No shape it can make a stand-in of: neither value nor stand-in.
    const shapeless = {
      ...held,
      name: "SHAPELESS",
      standIn: { secret: "a101:SHAPELESS", where: held.standIn.where },
    };
    const { githost } = githostWith(() => answered([held, boxed, shapeless]));
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE);
    assert.deepEqual(got.env, {});
    assert.deepEqual(
      got.held.map((h) => [h.key, h.name, h.hosts]),
      [
        ["a101:NPM_TOKEN", "NPM_TOKEN", ["registry.npmjs.org"]],
        ["a101:BOXED", "BOXED", ["registry.npmjs.org"]],
      ],
    );
    // It holds a way to use a person's secret: it opens for that person alone.
    assert.equal(got.userOf, 101);
    assert.ok(!logged.join("\n").includes("made-up-boxed-value"));
  });

  void it("leaves ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN out under Remote Control, and only then", async () => {
    const secrets = [
      await entry("ANTHROPIC_API_KEY", "a101", "sk-ant-made-up", "user"),
      await entry("ANTHROPIC_AUTH_TOKEN", "a101", "made-up-bearer", "user"),
      await entry(
        "CLAUDE_CODE_OAUTH_TOKEN",
        "a101",
        "sk-ant-oat01-made-up",
        "user",
      ),
    ];
    const on = await CodespaceSecrets.forStart(
      githostWith(() => answered(secrets, true)).githost,
      OF,
      OPENS,
      ELSEWHERE,
    );
    assert.deepEqual(Object.keys(on.env).sort(), [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "GITHOST_SECRET_ENV",
    ]);
    const off = await CodespaceSecrets.forStart(
      githostWith(() => answered(secrets, false)).githost,
      OF,
      OPENS,
      ELSEWHERE,
    );
    assert.equal(off.secretNames.length, 3);
  });

  void it("leaves out a name programs read for something else, the three standard Claude names aside", async () => {
    const secrets = [
      await entry("LD_PRELOAD", "r12", "/tmp/made-up.so"),
      await entry("GITHOST_URL", "r12", "https://made-up.example"),
      await entry("ANTHROPIC_BASE_URL", "r12", "https://made-up.example"),
      await entry("CLAUDE_CONFIG_DIR", "r12", "/tmp/made-up"),
      await entry("CLAUDE_ENV_FILE", "r12", "/tmp/made-up"),
      await entry("GITHOSTD_TOKEN", "r12", "made-up"),
      await entry("GITHOST_PASS_ENV", "r12", "LD_PRELOAD"),
      await entry("GITHOST_SECRET_ENV", "r12", "PATH"),
      await entry("NODE_EXTRA_CA_CERTS", "r12", "/tmp/made-up.pem"),
      await entry("REQUESTS_CA_BUNDLE", "r12", "/tmp/made-up.pem"),
      await entry("BAD-NAME", "r12", "made-up"),
      await entry("1ST", "r12", "made-up"),
      await entry("WITH SPACE", "r12", "made-up"),
    ];
    const { githost } = githostWith(() => answered(secrets));
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE);
    assert.deepEqual(got.env, {});
    const all = logged.join("\n");
    for (const name of [
      "CLAUDE_ENV_FILE",
      "GITHOSTD_TOKEN",
      "NODE_EXTRA_CA_CERTS",
      "BAD-NAME",
    ])
      assert.ok(all.includes(name), name);
    assert.doesNotMatch(all, /made-up/);
  });

  void it("doesn't start without them when they can't be read, and logs no value (githost#712)", async () => {
    const secrets = [await entry("API_TOKEN", "r12", "made-up-secret-value")];
    // Refused: asked again it would be refused again. Not answered: asked again, it may be.
    for (const [status, final] of [
      [404, true],
      [502, false],
    ] as const)
      await assert.rejects(
        CodespaceSecrets.forStart(
          githostWith(() => new Response("no", { status })).githost,
          OF,
          OPENS,
          ELSEWHERE,
        ),
        (error: unknown) =>
          error instanceof ContainerLife.StartRefused &&
          error.reason === "secrets-unread" &&
          error.final === final,
      );
    // And a start that leaves secrets out names them, never their values.
    const { githost } = githostWith(() =>
      answered([{ ...secrets[0], scope: "r99" }], true),
    );
    await CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE);
    const all = logged.join("\n");
    assert.match(all, /API_TOKEN/);
    assert.doesNotMatch(all, /made-up-secret-value/);
  });
});

void describe("what an agent is told it isn't given", () => {
  const goal = { name: "DEPLOY_KEY", why: "goal", repo: "harbor/site" };

  void it("goes to its own container even when it's given none, with what couldn't be opened", async () => {
    const one = await entry("OLD", "a101", "v", "user");
    const { githost } = githostWith(() =>
      Response.json({
        secrets: [{ ...one, scope: "a102" }],
        left: [goal, 7],
        keys: [],
        repoId: null,
        more: false,
        remoteControl: false,
      }),
    );
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE);
    assert.deepEqual(CodespaceSecrets.atLaunch(got, {}).left, [
      goal,
      { name: "OLD", why: "unreadable" },
    ]);
    assert.deepEqual(got.env, {});
  });

  void it("adds nothing when there's none", async () => {
    const { githost } = githostWith(() => answered([]));
    const got = await CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE);
    assert.deepEqual(CodespaceSecrets.atLaunch(got, {}).left, []);
  });
});

void describe("a start with codespace secrets", () => {
  void it("names them and its keys' stand-ins in GITHOST_SECRET_ENV, never in GITHOST_PASS_ENV, and gives the same at a launch", async () => {
    const secrets = [
      await entry("API_TOKEN", "r12", "made-up-repo-value"),
      await entry("NPM_TOKEN", "r12", "made-up-real-npm"),
    ];
    const got = await CodespaceSecrets.forStart(
      githostWith(() => answered(secrets)).githost,
      OF,
      OPENS,
      ELSEWHERE,
    );
    const made = { NPM_TOKEN: "npm_stand-in", SSL_CERT_FILE: "/ca" };
    const start = agentStart(
      undefined,
      ORIGIN,
      "key",
      { SSL_CERT_FILE: "/ca" },
      undefined,
      CodespaceSecrets.ofAgent(got, made),
    );
    const env = start.env ?? {};
    assert.equal(env["API_TOKEN"], "made-up-repo-value");
    assert.equal(env["NPM_TOKEN"], "npm_stand-in");
    assert.equal(env["GITHOST_SECRET_ENV"], "API_TOKEN NPM_TOKEN");
    assert.equal(env["GITHOST_PASS_ENV"], "SSL_CERT_FILE");
    assert.deepEqual(CodespaceSecrets.atLaunch(got, made), {
      secrets: {
        API_TOKEN: "made-up-repo-value",
        NPM_TOKEN: "npm_stand-in",
      },
      left: [],
      zone: null,
      standIns: [],
    });
  });

  void it("are named as its person's in a codespace, stand-ins too, and never where an agent's are", () => {
    const env = CodespaceSecrets.ofPerson(
      {
        env: { MINE: "v", GITHOST_SECRET_ENV: "MINE" },
        secretNames: ["MINE"],
        userOf: 101,
        persons: ["MINE"],
        held: [],
        left: [],
        repoId: null,
        zone: null,
      },
      { env: { API: "stand-in", SSL_CERT_FILE: "/ca" }, hosts: new Map() },
    );
    assert.deepEqual(env, {
      MINE: "v",
      API: "stand-in",
      GITHOST_PERSONS_SECRET_ENV: "API MINE",
    });
    assert.deepEqual(
      CodespaceSecrets.ofPerson(CodespaceSecrets.NONE, {
        env: {},
        hosts: new Map(),
      }),
      {},
    );
  });

  void it("leaves its person's own out of a machine that can't take them in, and names them", async () => {
    const secrets = [
      await entry("API_TOKEN", "r12", "made-up-repo-value"),
      await entry("MINE", "a101", "made-up-own-value", "user"),
    ];
    const got = await CodespaceSecrets.forStart(
      githostWith(() => answered(secrets)).githost,
      OF,
      OPENS,
      ELSEWHERE,
    );
    assert.equal(got.userOf, 101);
    const without = CodespaceSecrets.withoutPersons(got);
    assert.equal(without.userOf, null);
    assert.deepEqual(CodespaceSecrets.atLaunch(without, {}), {
      secrets: { API_TOKEN: "made-up-repo-value" },
      left: [{ name: "MINE", why: "opened" }],
      zone: null,
      standIns: [],
    });
  });

  void it("says its owner's time zone as its session is launched, in either machine", async () => {
    const { githost } = githostWith(() =>
      Response.json({
        secrets: [],
        keys: [],
        left: [],
        repoId: null,
        more: false,
        remoteControl: false,
        zone: "Asia/Kathmandu",
      }),
    );
    const there = await CodespaceSecrets.forAgent(
      githost,
      OWN,
      "s-1",
      OPENS,
      ELSEWHERE,
      async () => ({}),
    );
    assert.equal(there.zone, "Asia/Kathmandu");
    const own = await CodespaceSecrets.forStart(githost, OF, OPENS, ELSEWHERE);
    assert.equal(CodespaceSecrets.atLaunch(own, {}).zone, "Asia/Kathmandu");
  });

  void it("adds nothing when there are none", () => {
    const start = agentStart(undefined, ORIGIN, "key", {}, undefined, {});
    const env = start.env ?? {};
    assert.equal(env["GITHOST_SECRET_ENV"], undefined);
    assert.equal(env["GITHOST_PASS_ENV"], undefined);
  });
});
