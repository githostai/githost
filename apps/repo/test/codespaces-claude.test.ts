// Claude's two paths in an account's keys object (codespaces-claude-ops.ts), in the Workers runtime: the owner's
// runtime credential (CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY), and the lease on a person's
// REMOTE_CONTROL_CREDENTIALS_JSON: given once per (boot, version), one holder, reseeded once to the holder when the
// person sets it anew, written back only by the holder and only while the version holds, and gone when deleted. Only
// api's claim reaches them. Every value is made up.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { openBox } from "@githost/lib/sealed-box";
import type * as Codespaces from "../src/codespaces/codespaces.ts";
import type * as CodespacesClaude from "../src/codespaces/codespaces-claude.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { sealValue } from "../src/ci/secret-seal.ts";

let next = 9700;
const fresh = (): number => (next += 1);

const LOGIN = "REMOTE_CONTROL_CREDENTIALS_JSON";
const BOOT_1 = "11111111-1111-4111-8111-111111111111";
const BOOT_2 = "22222222-2222-4222-8222-222222222222";
const AGENT = 77;
/** The ask for a person's agent, whose credential goes wherever it works. */
const ASK = { agentId: AGENT, at: "anywhere" } as const;

async function call<T>(
  name: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await env.KeysDomain.getByName(name).fetch(
    "https://keys.local/codespaces" + path,
    {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  const text = await res.text();
  return {
    status: res.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

const api = (): Promise<string> =>
  testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "codespaces-claude", anonymous: true },
  });

const auth = (
  id: number,
  purpose: "codespaces" | "codespaces-user" = "codespaces",
): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, for: id },
  });

/** What each write of person `id`'s secrets says, as auth sends it for them signed in: who makes it. */
const writer = (id: number): Codespaces.Write => ({
  actor: {
    by: { kind: "user", id, owner: null, chain: [] },
    through: { kind: "signed-in", id: null, session: null },
    login: "u" + String(id),
  },
  home: null,
});

/** `value` as a PUT to keys object `name` carries it: sealed to that level's public key, as `gh` seals it. */
async function sealedAt(
  name: string,
  token: string,
  value: string,
): Promise<{ encrypted: string; keyId: string }> {
  const k = await call<{ keyId: string; key: string }>(
    name,
    token,
    "GET",
    "/public-key",
  );
  const encrypted = sealValue(value, k.body.key);
  if (encrypted === undefined) throw new Error("no public key");
  return { encrypted, keyId: k.body.keyId };
}

/** A person's account object, and a way to set and delete its secrets as auth would. */
async function person() {
  const id = fresh();
  const name = "a" + String(id);
  const token = await auth(id);
  return {
    id,
    name,
    set: async (secret: string, value: string) =>
      await call(name, token, "PUT", "/secrets/" + secret, {
        ...writer(id),
        value: await sealedAt(name, token, value),
      }),
    remove: async (secret: string) =>
      await call(name, token, "DELETE", "/secrets/" + secret, writer(id)),
  };
}

const claude = async <T>(name: string, path: string, body: unknown) =>
  await call<T>(name, await api(), "POST", "/claude" + path, body);

const ask = (name: string, boot: string) =>
  claude<CodespacesClaude.LoginGiven>(name, "/login/ask", {
    agentId: AGENT,
    boot,
  });

const hold = (
  name: string,
  generation: number,
  put: { box: string; expiresAt: number } | null = null,
  boot = BOOT_1,
  more: { readonly read?: true; readonly noting?: true } = {},
) =>
  claude<CodespacesClaude.LoginHeld>(name, "/login/hold", {
    agentId: AGENT,
    boot,
    generation,
    put,
    ...more,
  });

const opened = (id: number, name: string, box: string) =>
  openBox(
    TEST_KEYS.boxPrivate,
    "codespace-secret a" + String(id) + " " + name,
    box,
  );

describe("the runtime credential", () => {
  it("tells auth whether one is kept for an agent, never the box, and api nothing there", async () => {
    const p = await person();
    const claim = (id: number) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose: "codespaces-claude", for: id },
      });
    const kept = async (token: string) =>
      await call(p.name, token, "POST", "/claude/kept", ASK);
    expect((await kept(await claim(p.id))).body).toEqual({ kept: false });
    await p.set("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-made-up");
    expect((await kept(await claim(p.id))).body).toEqual({
      kept: true,
      name: "CLAUDE_CODE_OAUTH_TOKEN",
    });
    // Another account's claim, or api's, isn't for it; nor is auth's for anything that answers a box.
    expect([401, 403]).toContain((await kept(await claim(fresh()))).status);
    expect([401, 403]).toContain((await kept(await api())).status);
    for (const path of ["/runtime", "/login/ask", "/login/hold"])
      expect([401, 403]).toContain(
        (
          await call(p.name, await claim(p.id), "POST", "/claude" + path, {
            agentId: AGENT,
          })
        ).status,
      );
  });

  it("is CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY, else none, and only api's claim reads it", async () => {
    const p = await person();
    expect((await claude(p.name, "/runtime", ASK)).body).toEqual({
      runtime: null,
    });
    await p.set("ANTHROPIC_API_KEY", "sk-ant-api03-made-up");
    const key = await claude<CodespacesClaude.Runtime>(p.name, "/runtime", ASK);
    expect(key.body.runtime?.name).toBe("ANTHROPIC_API_KEY");
    expect(
      await opened(p.id, "ANTHROPIC_API_KEY", key.body.runtime?.box ?? ""),
    ).toBe("sk-ant-api03-made-up");
    await p.set("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-made-up");
    const token = await claude<CodespacesClaude.Runtime>(
      p.name,
      "/runtime",
      ASK,
    );
    expect(token.body.runtime?.name).toBe("CLAUDE_CODE_OAUTH_TOKEN");
    // auth's claim for the account, or api's for a start, never reads it.
    const byAuth = await call(
      p.name,
      await auth(p.id),
      "POST",
      "/claude/runtime",
      {},
    );
    expect([401, 403]).toContain(byAuth.status);
    // Nor at a repository's level.
    const atRepo = await call(
      "r" + String(fresh()),
      await api(),
      "POST",
      "/claude/runtime",
      {},
    );
    expect(atRepo.status).toBe(403);
  });

  it("is only of those chosen for the agent, read afresh each time", async () => {
    const p = await person();
    const token = await auth(p.id, "codespaces-user");
    // A value goes sealed to the person's key, as gh sends it.
    const put = async (
      secret: string,
      body: { value?: { value: string } } & Record<string, unknown>,
    ) => {
      const sealed =
        body.value === undefined
          ? body
          : { ...body, value: await sealedAt(p.name, token, body.value.value) };
      expect([200, 201, 204]).toContain(
        (
          await call(p.name, token, "PUT", "/secrets/" + secret, {
            ...writer(p.id),
            ...sealed,
          })
        ).status,
      );
    };
    const of = async (agentId: number) =>
      (
        await claude<CodespacesClaude.Runtime>(p.name, "/runtime", {
          agentId,
          at: "anywhere",
        })
      ).body;
    await put("CLAUDE_CODE_OAUTH_TOKEN", {
      value: { value: "sk-ant-oat01-made-up" },
    });
    // For all their agents, until the person says otherwise.
    expect((await of(AGENT)).runtime?.name).toBe("CLAUDE_CODE_OAUTH_TOKEN");
    await put("CLAUDE_CODE_OAUTH_TOKEN", {
      agents: "selected",
      selectedAgents: [AGENT + 1],
    });
    expect(await of(AGENT)).toEqual({
      runtime: null,
      notChosen: "CLAUDE_CODE_OAUTH_TOKEN",
    });
    expect((await of(AGENT + 1)).runtime?.name).toBe("CLAUDE_CODE_OAUTH_TOKEN");
    // It's always asked for one agent, and where it works is one of what's known.
    for (const body of [{}, { agentId: AGENT, at: "here" }])
      expect((await claude(p.name, "/runtime", body)).status).toBe(400);
    // The other name, where that one is for the agent.
    await put("ANTHROPIC_API_KEY", {
      value: { value: "sk-ant-api03-made-up" },
    });
    expect((await of(AGENT)).runtime?.name).toBe("ANTHROPIC_API_KEY");
  });
});

describe("an organization's credential", () => {
  const TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
  const KEY = "ANTHROPIC_API_KEY";
  /** An organization's keys object, how its owner saves a secret there, and what it answers for an agent working `at`. */
  async function organization() {
    const id = fresh();
    const name = "a" + String(id);
    const token = await auth(id);
    return {
      save: async (secret: string, choice: object) => {
        const put = await call(name, token, "PUT", "/secrets/" + secret, {
          ...writer(id),
          value: await sealedAt(name, token, "sk-ant-made-up"),
          ...choice,
        });
        expect([200, 201, 204]).toContain(put.status);
      },
      at: async (at: CodespacesClaude.RuntimeAt) => {
        const { body } = await claude<CodespacesClaude.Runtime>(
          name,
          "/runtime",
          { agentId: AGENT, at },
        );
        const { runtime, ...why } = body;
        return runtime === null ? why : runtime.name;
      },
    };
  }
  const works = (id: number, isPrivate = false) => ({
    repo: { id, private: isPrivate },
  });

  it("is for an agent that works in a repository it's chosen for, and no other", async () => {
    const o = await organization();
    await o.save(KEY, { selected: [501] });
    expect(await o.at(works(501))).toBe(KEY);
    for (const at of [works(502), works(502, true), { repo: null }])
      expect(await o.at(at)).toEqual({ notHere: KEY });
    // Where it works wasn't worked out, so that's asked for.
    expect(await o.at("unsaid")).toEqual({ byRepo: KEY });
  });

  it("is for private repositories where that's the choice, and for every agent where it's all of them", async () => {
    const o = await organization();
    await o.save(KEY, { visibility: "private" });
    expect(await o.at(works(501, true))).toBe(KEY);
    expect(await o.at(works(501))).toEqual({ notHere: KEY });
    await o.save(KEY, { visibility: "all" });
    for (const at of [works(502), { repo: null }, "unsaid"] as const)
      expect(await o.at(at)).toBe(KEY);
  });

  it("gives way to the other name where that one is for the repository", async () => {
    const o = await organization();
    await o.save(TOKEN, { selected: [501] });
    await o.save(KEY, { visibility: "all" });
    expect(await o.at(works(501))).toBe(TOKEN);
    expect(await o.at(works(502))).toBe(KEY);
    // The first may be the one, so where it works still has to be worked out.
    expect(await o.at("unsaid")).toEqual({ byRepo: TOKEN });
  });
});

describe("a credential limited to other hosts or calls", () => {
  const header = [{ header: "x-api-key", how: "bare" }];
  const at = (hosts: string[], calls: unknown = null) => ({
    hosts,
    headers: header,
    calls,
  });
  /** Set the person's secret, kept for `place`. */
  const kept = async (
    p: Awaited<ReturnType<typeof person>>,
    secret: string,
    place: unknown,
  ) => {
    const token = await auth(p.id, "codespaces-user");
    const put = await call(p.name, token, "PUT", "/secrets/" + secret, {
      ...writer(p.id),
      value: await sealedAt(p.name, token, "made-up-gateway-key"),
      place,
    });
    expect([200, 201, 204]).toContain(put.status);
  };
  const answers = async (p: { readonly id: number; readonly name: string }) => {
    const asAuth = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose: "codespaces-claude", for: p.id },
    });
    const of = ASK;
    return [
      (await claude<CodespacesClaude.Runtime>(p.name, "/runtime", of)).body,
      (await call(p.name, asAuth, "POST", "/claude/kept", of)).body,
    ];
  };

  it("is no credential to run an agent on, said by name, at a start and at a call", async () => {
    const p = await person();
    await kept(p, "ANTHROPIC_API_KEY", at(["gateway.example.com"]));
    const none = { elsewhere: "ANTHROPIC_API_KEY" };
    expect(await answers(p)).toEqual([
      { runtime: null, ...none },
      { kept: false, ...none },
    ]);
    // At Claude's own host, but for other calls.
    await kept(
      p,
      "ANTHROPIC_API_KEY",
      at(
        ["api.anthropic.com"],
        [{ name: "batch", method: "POST", path: "/v1/messages/batches" }],
      ),
    );
    expect((await answers(p))[1]).toEqual({ kept: false, ...none });
  });

  it("is passed over for one that may, whose place goes with it", async () => {
    const p = await person();
    await kept(p, "CLAUDE_CODE_OAUTH_TOKEN", at(["gateway.example.com"]));
    const messages = [
      { name: "message", method: "POST", path: "/v1/messages" },
    ];
    await kept(
      p,
      "ANTHROPIC_API_KEY",
      at(["api.anthropic.com", "gateway.example.com"], messages),
    );
    const [runtime, said] = await answers(p);
    expect(runtime).toMatchObject({
      runtime: { name: "ANTHROPIC_API_KEY", place: { calls: messages } },
    });
    expect(said).toEqual({ kept: true, name: "ANTHROPIC_API_KEY" });
  });
});

describe("the login's lease", () => {
  it("gives the login once per container start, to one holder at a time", async () => {
    const p = await person();
    expect((await ask(p.name, BOOT_1)).body).toEqual({ kind: "none" });
    await p.set(
      LOGIN,
      '{"claudeAiOauth":{"accessToken":"a","refreshToken":"r","expiresAt":1}}',
    );
    const given = (await ask(p.name, BOOT_1)).body;
    expect(given).toMatchObject({ kind: "given", generation: 1 });
    // The same start again: nothing.
    expect((await ask(p.name, BOOT_1)).body).toEqual({ kind: "refused" });
    // Another start while it's held: until when.
    expect((await ask(p.name, BOOT_2)).body).toMatchObject({ kind: "held" });
    // Let go, the next start gets it.
    await claude(p.name, "/login/release", { agentId: AGENT, boot: BOOT_1 });
    expect((await ask(p.name, BOOT_2)).body).toMatchObject({ kind: "given" });
    // The old holder is lost.
    expect((await hold(p.name, 1)).body).toEqual({ kind: "lost" });
  });

  it("writes a later pair back into the secret, keeping its version, and never an earlier one", async () => {
    const p = await person();
    await p.set(LOGIN, "v1");
    await ask(p.name, BOOT_1);
    const kept = await hold(p.name, 1, {
      box: "b1.refreshed",
      expiresAt: 2_000,
    });
    expect(kept.body).toMatchObject({ kind: "held", kept: true });
    expect(kept.body).not.toHaveProperty("box");
    // Asked for, what's kept now comes with the renewal.
    expect(
      (await hold(p.name, 1, null, BOOT_1, { read: true })).body,
    ).toMatchObject({
      kind: "held",
      box: "b1.refreshed",
    });
    const older = await hold(p.name, 1, { box: "b1.older", expiresAt: 1_000 });
    expect(older.body).toMatchObject({ kind: "held", kept: false });
    const meta = await call<{ version: number }>(
      p.name,
      await auth(p.id),
      "GET",
      "/secrets/" + LOGIN,
    );
    expect(meta.body.version).toBe(1);
    // Another start can't write back.
    expect(
      (await hold(p.name, 1, { box: "b1.x", expiresAt: 9_000 }, BOOT_2)).body,
    ).toEqual({ kind: "lost" });
  });

  it("leaves a login set anew for its holder when something is only noted of the one before", async () => {
    const p = await person();
    await p.set(LOGIN, "v1");
    await ask(p.name, BOOT_1);
    const note = { box: "b1.noted", expiresAt: 2_000 };
    await p.set(LOGIN, "v2");
    expect(
      (await hold(p.name, 1, note, BOOT_1, { noting: true })).body,
    ).toMatchObject({ kind: "held", kept: false });
    // Its own next renewal is still given the new one.
    const next = (await hold(p.name, 1)).body;
    expect(next).toMatchObject({ kind: "reseeded", generation: 2 });
    if (next.kind !== "reseeded") throw new Error("not reseeded");
    expect(await opened(p.id, LOGIN, next.box)).toBe("v2");
    // Of the one it is, a note is kept.
    expect(
      (await hold(p.name, 2, note, BOOT_1, { noting: true })).body,
    ).toMatchObject({ kind: "held", kept: true });
    // Never over a pair written back since, whatever it says of when it expires.
    expect(
      (
        await hold(p.name, 2, { box: "b1.late", expiresAt: 9_000 }, BOOT_1, {
          noting: true,
        })
      ).body,
    ).toMatchObject({ kind: "held", kept: false });
  });

  it("gives a login set anew to the holder once, as reseeded, and never takes its old chain back", async () => {
    const p = await person();
    await p.set(LOGIN, "v1");
    await ask(p.name, BOOT_1);
    await p.set(LOGIN, "v2");
    const reseeded = (
      await hold(p.name, 1, { box: "b1.old", expiresAt: 9_000 })
    ).body;
    expect(reseeded).toMatchObject({ kind: "reseeded", generation: 2 });
    if (reseeded.kind !== "reseeded") throw new Error("not reseeded");
    expect(await opened(p.id, LOGIN, reseeded.box)).toBe("v2");
    expect((await hold(p.name, 2)).body).toMatchObject({ kind: "held" });
    // Asking as if it hadn't been given generation 2: someone else in its container. Lost, and let go.
    await p.set(LOGIN, "v3");
    expect((await hold(p.name, 2)).body).toMatchObject({ kind: "reseeded" });
    expect((await hold(p.name, 2)).body).toEqual({ kind: "lost", again: true });
    expect((await ask(p.name, BOOT_2)).body).toMatchObject({ kind: "given" });
  });

  it("says gone once the person deletes it, and lets an agent that may no longer hold it go", async () => {
    const p = await person();
    await p.set(LOGIN, "v1");
    await ask(p.name, BOOT_1);
    await claude(p.name, "/login/refuse", { agentId: AGENT });
    expect((await ask(p.name, BOOT_2)).body).toMatchObject({ kind: "given" });
    await p.remove(LOGIN);
    expect((await hold(p.name, 1, null, BOOT_2)).body).toEqual({
      kind: "gone",
    });
  });

  it("tells auth which agent holds it while the lease runs, and nobody else", async () => {
    const p = await person();
    const claim = (id: number) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose: "codespaces-claude", for: id },
      });
    const holder = async (token: string) =>
      await call<CodespacesClaude.LoginHolding>(
        p.name,
        token,
        "POST",
        "/claude/login/holder",
        {},
      );
    const mine = async () => (await holder(await claim(p.id))).body;
    expect(await mine()).toEqual({ kept: false, holder: null });
    await p.set(LOGIN, "made-up");
    expect(await mine()).toEqual({ kept: true, holder: null });
    const given = (await ask(p.name, BOOT_1)).body;
    if (given.kind !== "given") throw new Error(given.kind);
    expect(await mine()).toEqual({
      kept: true,
      holder: { agentId: AGENT, until: given.until },
    });
    // Taken from the agent: nobody holds it.
    await claude(p.name, "/login/refuse", { agentId: AGENT });
    expect(await mine()).toEqual({ kept: true, holder: null });
    expect([401, 403]).toContain((await holder(await claim(fresh()))).status);
    expect([401, 403]).toContain((await holder(await api())).status);
  });
});
