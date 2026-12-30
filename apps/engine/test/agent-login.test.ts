// A person's claude.ai login at login.internal (agent-login.ts): their REMOTE_CONTROL_CREDENTIALS_JSON codespace
// secret, opened only here (KEYS_PRIVATE_KEYS) and sealed back only here (KEYS_PUBLIC_KEYS), bound to that person's
// secret; the wire githostd speaks (runner-box's #116) unchanged. githost is a fake that answers as api's
// /api/runner/claude-login routes do.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openBox, sealBox } from "@githost/lib/sealed-box";
import { makeKeys } from "../../../config/keys.ts";
import type * as AgentGithost from "../src/agent-githost.ts";
import { login, LOGIN_HOST } from "../src/agent-login.ts";
import { held } from "./judged.ts";

const KEYS = makeKeys();
const KEYS_PRIVATE_KEYS = KEYS.shared["KEYS_PRIVATE_KEYS"] ?? "";
const KEYS_PUBLIC_KEYS = KEYS.shared["KEYS_PUBLIC_KEYS"] ?? "";
const SERVICE_KEYS = KEYS.service.engine ?? "";

/** Made up, never a real login. */
const PAIR = {
  accessToken: "sk-ant-oat01-stand-in-ann-1",
  refreshToken: "sk-ant-ort01-stand-in-refresh",
  expiresAt: Date.now() + 3_600_000,
  scopes: ["user:inference", "user:profile"],
};
const FRESH = {
  ...PAIR,
  accessToken: "sk-ant-oat01-stand-in-ann-2",
  refreshToken: "sk-ant-ort01-stand-in-fresh",
  expiresAt: Date.now() + 8 * 3_600_000,
};
/** Another Claude account's. */
const OTHER = { ...FRESH, accessToken: "sk-ant-oat01-stand-in-ben-1" };
const ANN = "account-ann";
const OF: AgentGithost.Of = { runnerId: "rr1", ownerId: 7, agentId: 9 };
/** The person the agent answers to, whose secret the login is. */
const PERSON = 5;
const CONTEXT = "codespace-secret a5 REMOTE_CONTROL_CREDENTIALS_JSON";
const BOOT = "11111111-1111-4111-8111-111111111111";

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/** Claude's API's answer about a token, in the shape Claude Code 2.1.348 reads: the name in it is its account's. */
function profileOf(request: Request): Response {
  const token = request.headers.get("authorization") ?? "";
  const name = /^Bearer sk-ant-oat01-stand-in-([a-z]+)-/.exec(token)?.[1];
  return name === undefined
    ? Response.json({ type: "error" }, { status: 401 })
    : Response.json({ account: { uuid: "account-" + name } });
}

/**
 * A githost that answers `reply` to every call, and keeps what it was sent; `profile` answers for Claude's API, and
 * `asked` keeps each token it was asked about.
 */
function githostOf(
  reply: (sent: Sent, n: number) => unknown,
  profile: (request: Request) => Response = profileOf,
): {
  githost: AgentGithost.Githost;
  sent: Sent[];
  asked: string[];
} {
  const sent: Sent[] = [];
  const asked: string[] = [];
  return {
    sent,
    asked,
    githost: {
      origin: "https://githost.test",
      serviceKeys: SERVICE_KEYS,
      claudeApi: "https://claude.test",
      keys: { open: KEYS_PRIVATE_KEYS, seal: KEYS_PUBLIC_KEYS },
      send: async (request) => {
        if (request.url === "https://claude.test/api/oauth/profile") {
          asked.push(request.headers.get("authorization") ?? "");
          return profile(request);
        }
        held(request.method, request.url, (name) => request.headers.get(name));
        const text = await request.text();
        const call: Sent = {
          method: request.method,
          path: new URL(request.url).pathname,
          body: text === "" ? null : JSON.parse(text),
        };
        sent.push(call);
        const body = await reply(call, sent.length);
        return body === null
          ? new Response(null, { status: 204 })
          : Response.json(body);
      },
    },
  };
}

/** What goes on after an answer, for a test to wait for. */
let after: Promise<unknown>[] = [];
/** Whom the machine was made to open for alone, in order. */
let holds: number[] = [];
/** Whose sign-in is in the machine. */
let lender: number | undefined;
/** Somebody else has been in the machine. */
let entered = false;

const call = (
  githost: AgentGithost.Githost,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> =>
  login(
    new Request("http://" + LOGIN_HOST + path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    new URL("http://" + LOGIN_HOST + path),
    {
      of: OF,
      boot: BOOT,
      githost,
      holdsLoginOf: async (person) => {
        holds.push(person);
        return !entered;
      },
      loginOf: async () => lender,
      afterwards: (work) => {
        after.push(work);
      },
    },
  );

const field = (v: unknown, name: string): unknown =>
  Reflect.get(Object(v), name);

/** The secret as the person set it: `.credentials.json`'s text, sealed to their secret. */
const secretBox = (text = JSON.stringify({ claudeAiOauth: PAIR })) =>
  sealBox(KEYS_PUBLIC_KEYS, CONTEXT, text);

void describe("a person's login at login.internal", () => {
  void it("gives the pair from the person's secret to the start githost gives it to, opening it here", async () => {
    const box = await secretBox();
    const { githost, sent } = githostOf(() => ({
      kind: "given",
      box,
      generation: 3,
      until: 1,
      personId: PERSON,
    }));
    holds = [];
    const response = await call(githost, "GET", "/claude-login");
    assert.equal(response.status, 200);
    assert.deepEqual(holds, [PERSON], "its machine is theirs alone from here");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      claudeAiOauth: PAIR,
      generation: 3,
    });
    const [ask, ...more] = sent;
    assert.ok(ask !== undefined && more.length === 0);
    await Promise.all(after);
    assert.equal(ask.path, "/api/runner/claude-login");
    assert.deepEqual(ask.body, { boot: BOOT });
  });

  void it("takes a bare claudeAiOauth too, and refuses a box bound to another person's secret", async () => {
    const bare = await secretBox(JSON.stringify(PAIR));
    const one = githostOf(() => ({
      kind: "given",
      box: bare,
      generation: 1,
      until: 1,
      personId: PERSON,
    }));
    assert.equal((await call(one.githost, "GET", "/claude-login")).status, 200);
    const elsewhere = githostOf(() => ({
      kind: "given",
      box: bare,
      generation: 1,
      until: 1,
      personId: PERSON + 1,
    }));
    await assert.rejects(
      call(elsewhere.githost, "GET", "/claude-login"),
      (error: unknown) =>
        Reflect.get(Object(error), "status") === 502 &&
        !String(Reflect.get(Object(error), "message")).includes(
          PAIR.accessToken,
        ),
    );
  });

  void it("says only until when while held, and nothing to one that may not have it", async () => {
    const held = githostOf(() => ({ kind: "held", until: 123 }));
    holds = [];
    const busy = await call(held.githost, "GET", "/claude-login");
    assert.equal(busy.status, 409);
    assert.deepEqual(await busy.json(), { until: 123 });
    const refused = githostOf(() => ({ kind: "refused" }));
    assert.equal(
      (await call(refused.githost, "GET", "/claude-login")).status,
      404,
    );
    assert.deepEqual(holds, [], "nobody's sign-in went in");
  });

  void it("goes in no machine somebody else has been in, at its start or a renewal, and its lease is given back", async (t) => {
    entered = true;
    t.after(() => {
      entered = false;
    });
    const box = await secretBox();
    const answering = (kind: string) =>
      githostOf(({ method }) =>
        method === "DELETE"
          ? null
          : { kind, box, generation: 3, until: 1, personId: PERSON },
      );
    const first = answering("given");
    const refused = await call(first.githost, "GET", "/claude-login");
    assert.equal(refused.status, 421);
    assert.ok(!(await refused.text()).includes(PAIR.accessToken));
    for (const kind of ["held", "reseeded"]) {
      const { githost, sent } = answering(kind);
      const renewed = await call(githost, "POST", "/claude-login/lease", {
        generation: 3,
      });
      assert.equal(renewed.status, 409, kind);
      assert.deepEqual(await renewed.json(), { lost: true });
      assert.deepEqual(
        sent.map((s) => s.method),
        ["POST", "DELETE"],
      );
      assert.deepEqual(sent[1]?.body, { boot: BOOT, personId: PERSON });
    }
    assert.deepEqual(
      first.sent.map((s) => s.method),
      ["POST", "DELETE"],
    );
  });

  void it("answers a renewal as githostd reads it: 204, reseeded with the new pair, 409 lost, 410 gone, 404 refused", async () => {
    const renew = async (answer: unknown) =>
      await call(
        githostOf(() => answer).githost,
        "POST",
        "/claude-login/lease",
        { generation: 2 },
      );
    assert.equal(
      (await renew({ kind: "held", until: 1, kept: false, personId: PERSON }))
        .status,
      204,
    );
    const reseeded = await renew({
      kind: "reseeded",
      box: await secretBox(JSON.stringify({ claudeAiOauth: FRESH })),
      generation: 3,
      until: 1,
      personId: PERSON,
    });
    assert.equal(reseeded.status, 200);
    assert.deepEqual(await reseeded.json(), {
      claudeAiOauth: FRESH,
      generation: 3,
    });
    assert.equal((await renew({ kind: "lost" })).status, 409);
    assert.equal((await renew({ kind: "gone" })).status, 410);
    assert.equal((await renew({ kind: "refused" })).status, 404);
  });

  /** A refreshed pair put where `text` is kept: the answer, what was kept by it, and whose tokens were asked about. */
  const putOver = async (
    text: string,
    pair: unknown,
    profile?: (request: Request) => Response,
  ): Promise<{
    status: number;
    body: unknown;
    kept: unknown;
    expiresAt: unknown;
    asked: number;
  }> => {
    const box = await secretBox(text);
    const { githost, sent, asked } = githostOf(
      (s) =>
        s.method === "POST"
          ? { kind: "held", until: 1, kept: false, box, personId: PERSON }
          : { kind: "held", until: 1, kept: true, personId: PERSON },
      profile,
    );
    const response = await call(githost, "PUT", "/claude-login", {
      claudeAiOauth: pair,
      generation: 2,
    });
    const body = await response.text();
    const [renewal, put, ...more] = sent;
    assert.ok(renewal !== undefined && more.length === 0);
    assert.equal(renewal.path, "/api/runner/claude-login/lease");
    assert.equal(field(renewal.body, "read"), true);
    if (put !== undefined) {
      assert.equal(put.method, "PUT");
      assert.equal(field(put.body, "generation"), 2);
      assert.ok(!JSON.stringify(put.body).includes(FRESH.refreshToken));
    }
    const kept =
      put === undefined
        ? undefined
        : await openBox(
            KEYS_PRIVATE_KEYS,
            CONTEXT,
            String(field(put.body, "box")),
          );
    return {
      status: response.status,
      body: body === "" ? undefined : JSON.parse(body),
      kept: kept === undefined ? undefined : JSON.parse(kept),
      expiresAt: field(put?.body, "expiresAt"),
      asked: asked.length,
    };
  };
  const SET = JSON.stringify({ claudeAiOauth: PAIR });
  const KNOWN = JSON.stringify({ claudeAiOauth: PAIR, account: ANN });

  void it("writes a refreshed pair back sealed to the person's secret, after a renewal says whose it is", async () => {
    assert.deepEqual(await putOver(KNOWN, FRESH), {
      status: 204,
      body: undefined,
      kept: { claudeAiOauth: FRESH, account: ANN },
      expiresAt: FRESH.expiresAt,
      asked: 1,
    });
  });

  void it("replaces the stored sign-in only with the same account's", async () => {
    for (const text of [KNOWN, SET]) {
      const r = await putOver(text, OTHER);
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { kept: false });
      assert.equal(r.kept, undefined);
    }
    // One Claude's API doesn't take is nobody's.
    const r = await putOver(
      KNOWN,
      FRESH,
      () => new Response("", { status: 401 }),
    );
    assert.deepEqual([r.body, r.kept], [{ kept: false }, undefined]);
  });

  /** Claude's API answering `fresh` about the new pair and `before` about the kept one. */
  const statuses =
    (fresh: number, before: number) =>
    (request: Request): Response => {
      const token = request.headers.get("authorization") ?? "";
      const status = token.includes(FRESH.accessToken) ? fresh : before;
      return status === 200 ? profileOf(request) : new Response("", { status });
    };

  void it("takes a 400 for the new pair's own only while the kept pair is still answered", async (t) => {
    t.mock.method(console, "error", () => undefined);
    for (const before of [200, 401, 403])
      assert.equal(
        (await putOver(KNOWN, FRESH, statuses(400, before))).kept,
        undefined,
      );
    assert.deepEqual((await putOver(KNOWN, FRESH, statuses(400, 400))).kept, {
      claudeAiOauth: FRESH,
      account: ANN,
    });
    await assert.rejects(
      putOver(KNOWN, FRESH, statuses(400, 503)),
      (error: unknown) => field(error, "status") === 502,
    );
  });

  void it("tries again, rather than learn from the new pair, while the kept one can't be asked about", async () => {
    for (const status of [429, 503])
      await assert.rejects(
        putOver(SET, FRESH, statuses(200, status)),
        (error: unknown) => field(error, "status") === 502,
      );
  });

  void it("keeps a sign-in that may not be asked about going, unless the kept one may be, and logs a 403", async (t) => {
    const logged = t.mock.method(console, "error", () => undefined);
    const scopes = ["user:inference"];
    const forbidden = statuses(403, 200);
    const narrow = { ...PAIR, scopes };
    const { scopes: _, ...silent } = PAIR;
    for (const pair of [narrow, silent])
      assert.deepEqual(
        (
          await putOver(
            JSON.stringify({ claudeAiOauth: pair }),
            FRESH,
            forbidden,
          )
        ).kept,
        { claudeAiOauth: FRESH },
      );
    // What the new pair says of itself doesn't count.
    for (const text of [
      SET,
      KNOWN,
      JSON.stringify({ claudeAiOauth: narrow, account: ANN }),
    ])
      assert.equal(
        (await putOver(text, { ...FRESH, scopes }, forbidden)).kept,
        undefined,
      );
    assert.equal(logged.mock.callCount(), 5);
    assert.ok(String(logged.mock.calls[0]?.arguments[0]).includes("403"));
  });

  void it("takes a 403 for the new pair's own only while the kept pair is still answered", async (t) => {
    const logged = t.mock.method(console, "error", () => undefined);
    for (const before of [200, 400, 401])
      assert.equal(
        (await putOver(KNOWN, FRESH, statuses(403, before))).kept,
        undefined,
      );
    const turnedAway = () =>
      logged.mock.calls.filter((call) =>
        String(call.arguments[0]).includes("claude-login-turned-away"),
      ).length;
    assert.equal(turnedAway(), 0);
    // Both turned away, or the kept one answered in a way that can't be read: kept, under the account known before.
    for (const before of [403, 404])
      assert.deepEqual(
        (await putOver(KNOWN, FRESH, statuses(403, before))).kept,
        { claudeAiOauth: FRESH, account: ANN },
      );
    const scopes = ["user:profile"];
    const unknown = JSON.stringify({ claudeAiOauth: { ...PAIR, scopes } });
    assert.deepEqual((await putOver(unknown, FRESH, statuses(403, 403))).kept, {
      claudeAiOauth: FRESH,
    });
    assert.equal(turnedAway(), 3);
    for (const before of [429, 503])
      await assert.rejects(
        putOver(KNOWN, FRESH, statuses(403, before)),
        (error: unknown) => field(error, "status") === 502,
      );
  });

  void it("learns the account from the first live pair when the stored one no longer says", async () => {
    const stale = { ...PAIR, accessToken: "sk-ant-oat01-stand-in-9" };
    const r = await putOver(JSON.stringify({ claudeAiOauth: stale }), FRESH);
    assert.equal(r.status, 204);
    assert.deepEqual(r.kept, { claudeAiOauth: FRESH, account: ANN });
    assert.equal(r.asked, 2);
  });

  void it("has githostd try again while Claude's API is away", async () => {
    for (const profile of [
      () => new Response("", { status: 429 }),
      () => new Response("", { status: 529 }),
      () => {
        throw new TypeError("no network");
      },
    ])
      await assert.rejects(
        putOver(KNOWN, FRESH, profile),
        (error: unknown) => field(error, "status") === 502,
      );
  });

  void it("keeps a pair whose account it can't read, with the account known before, and logs it", async (t) => {
    const logged = t.mock.method(console, "error", () => undefined);
    for (const profile of [
      () => new Response("", { status: 404 }),
      () => Response.json({ profile: {} }),
      () => new Response("<html>"),
    ])
      assert.deepEqual((await putOver(KNOWN, FRESH, profile)).kept, {
        claudeAiOauth: FRESH,
        account: ANN,
      });
    assert.equal(logged.mock.callCount(), 3);
    for (const c of logged.mock.calls)
      assert.ok(!String(c.arguments[0]).includes("stand-in"));
  });

  void it("holds a pair to a day ahead, and a token to what a header carries", async () => {
    const far = { ...FRESH, expiresAt: Date.now() + 10 * 365 * 86_400_000 };
    const r = await putOver(KNOWN, far);
    const day = Date.now() + 24 * 3_600_000;
    assert.ok(typeof r.expiresAt === "number" && r.expiresAt <= day);
    assert.equal(
      field(field(r.kept, "claudeAiOauth"), "expiresAt"),
      r.expiresAt,
    );
    const { githost, sent } = githostOf(() => null);
    await assert.rejects(
      call(githost, "PUT", "/claude-login", {
        claudeAiOauth: { ...FRESH, accessToken: "two\nlines" },
        generation: 2,
      }),
      (error: unknown) => field(error, "status") === 400,
    );
    assert.equal(sent.length, 0);
  });

  void it("never asks a stand-in about a real sign-in", async (t) => {
    t.mock.method(console, "error", () => undefined);
    const r = await putOver(KNOWN, { ...FRESH, accessToken: "not-made-up" });
    assert.equal(r.asked, 0);
    assert.equal(r.status, 204);
  });

  void it("keeps beside a login just given which account it is, after the answer, and gives it whatever comes of that", async () => {
    const learned = async (
      text: string,
      profile?: (request: Request) => Response,
    ): Promise<unknown> => {
      after = [];
      const box = await secretBox(text);
      const { githost, sent } = githostOf(
        () => ({ kind: "given", box, generation: 3, until: 1, personId: 5 }),
        profile,
      );
      const response = await call(githost, "GET", "/claude-login");
      assert.deepEqual(await response.json(), {
        claudeAiOauth: PAIR,
        generation: 3,
      });
      await Promise.all(after);
      const put = sent[1];
      if (put === undefined) return undefined;
      assert.equal(put.method, "PUT");
      assert.equal(field(put.body, "generation"), 3);
      assert.equal(field(put.body, "noting"), true);
      return JSON.parse(
        (await openBox(
          KEYS_PRIVATE_KEYS,
          CONTEXT,
          String(field(put.body, "box")),
        )) ?? "",
      );
    };
    assert.deepEqual(await learned(SET), {
      claudeAiOauth: PAIR,
      account: ANN,
    });
    // Known already: nothing asked, nothing written.
    assert.equal(await learned(KNOWN), undefined);
    assert.equal(
      await learned(SET, () => {
        throw new TypeError("no network");
      }),
      undefined,
    );
  });

  void it("never writes back an old chain once its person set the login anew: the new pair instead", async () => {
    const { githost, sent } = githostOf(async () => ({
      kind: "reseeded",
      box: await secretBox(JSON.stringify({ claudeAiOauth: FRESH })),
      generation: 3,
      until: 1,
      personId: PERSON,
    }));
    const response = await call(githost, "PUT", "/claude-login", {
      claudeAiOauth: PAIR,
      generation: 2,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      claudeAiOauth: FRESH,
      generation: 3,
    });
    assert.equal(sent.length, 1);
  });

  void it("lets the lease go at the person whose login is in the machine, once it's refused, whoever the agent answers to", async (t) => {
    t.after(() => {
      lender = undefined;
    });
    lender = PERSON;
    const returned = {
      method: "DELETE",
      path: "/api/runner/claude-login/lease",
      body: { boot: BOOT, personId: PERSON },
    };
    const { githost, sent } = githostOf(({ method }) =>
      method === "DELETE" ? null : { kind: "refused" },
    );
    const renewed = await call(githost, "POST", "/claude-login/lease", {
      generation: 3,
    });
    assert.equal(renewed.status, 404);
    assert.deepEqual(sent[1], returned);
    const ended = await call(githost, "DELETE", "/claude-login/lease");
    assert.equal(ended.status, 204);
    assert.deepEqual(sent[2], returned);

    // The refusal is what takes the file out of the machine, so githost failing to hear the rest doesn't hold it up.
    const failing = githostOf(({ method }) => {
      if (method === "DELETE") throw new Error("away");
      return { kind: "refused" };
    });
    const still = await call(failing.githost, "POST", "/claude-login/lease", {
      generation: 3,
    });
    assert.equal(still.status, 404);
  });

  void it("lets the lease go in one call", async () => {
    const { githost, sent } = githostOf(() => null);
    const response = await call(githost, "DELETE", "/claude-login/lease");
    assert.equal(response.status, 204);
    assert.deepEqual(sent, [
      {
        method: "DELETE",
        path: "/api/runner/claude-login/lease",
        body: { boot: BOOT },
      },
    ]);
  });
});
