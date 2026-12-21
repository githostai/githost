// The keys object's codespaces and Claude routes, measured at two sizes (#220): a level with a few secrets
// and selections, and one at every cap (MAX_SECRETS secrets, one selected for MAX_SELECTED repositories and
// MAX_SELECTED_AGENTS agents, a batch at its most, and many starts remembered for the login). Each stays
// within what its route declares, its batches priced per item. Every value here is made up.
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { sealValue } from "../src/ci/secret-seal.ts";
import * as Codespaces from "../src/codespaces/codespaces.ts";
import { OBJECT_ROUTES, OBJECT_ROWS } from "../src/routes.ts";
import { TEST_KEYS } from "./keys.ts";
import { rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

let next = 9900;
const fresh = (): number => (next += 1);

const KEYS_BY_ISS = {
  auth: TEST_KEYS.authPrivate,
  repo: TEST_KEYS.repoPrivate,
  api: TEST_KEYS.apiPrivate,
} as const;

/** Who makes every write here. */
const ACTOR = {
  by: { kind: "user", id: 7, owner: null, chain: [] },
  through: { kind: "signed-in", id: null, session: null },
  login: "ines",
};

const claim = (
  iss: keyof typeof KEYS_BY_ISS,
  purpose: string,
  forId?: number,
): Promise<string> =>
  testSeal({
    iss,
    key: KEYS_BY_ISS[iss],
    sub:
      forId === undefined
        ? { kind: "service", purpose, anonymous: true }
        : { kind: "service", purpose, for: forId },
  });

async function call(
  name: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  // Every write of a secret says who makes it, and a repository's whose it is, as auth and Repo do.
  if (method !== "GET" && !/^\/(start|use|claude\/)/.test(path))
    body = {
      actor: ACTOR,
      ...(name.startsWith("r") ? { home: { tenantId: 7, generation: 0 } } : {}),
      ...(body as Record<string, unknown> | undefined),
    };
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
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

/** A value sealed to level `name`'s public key, as `gh` seals one. */
async function sealedAt(
  name: string,
  token: string,
  value: string,
): Promise<{ encrypted: string; keyId: string }> {
  const k = (await call(name, token, "GET", "/public-key")).body as {
    keyId: string;
    key: string;
  };
  const encrypted = sealValue(value, k.key);
  if (encrypted === undefined) throw new Error("no public key");
  return { encrypted, keyId: k.keyId };
}

const ids = (n: number, from: number): number[] =>
  Array.from({ length: n }, (_, i) => from + i);

const AGENT = 2 ** 40 + 21;
const LOGIN = "REMOTE_CONTROL_CREDENTIALS_JSON";
const BOOT = "33333333-3333-4333-8333-333333333333";
const DAY = 86_400_000;

interface Used {
  readonly read: number;
  readonly written: number;
  readonly status: number;
  /** The batch's items, for a route that prices them each. */
  readonly items: number;
}

/** Each route's cost at one size: `most` false for a few of everything, true for every cap. */
async function measured(most: boolean): Promise<Map<string, Used>> {
  const out = new Map<string, Used>();
  const secrets = most ? Codespaces.MAX_SECRETS - 3 : 2;
  const selected = most ? Codespaces.MAX_SELECTED : 2;
  const agents = most ? Codespaces.MAX_SELECTED_AGENTS : 2;
  const batch = (cap: number) => (most ? cap : 2);

  // A person's own account: its secrets, one (T) selected for many repositories and agents.
  const id = fresh();
  const name = "a" + String(id);
  const user = await claim("auth", "codespaces-user", id);
  const value = await sealedAt(name, user, "made-up-" + "v".repeat(24));
  for (let i = 0; i < secrets; i++)
    await call(name, user, "PUT", "/secrets/S" + String(i).padStart(3, "0"), {
      value,
      agents: "all",
    });
  const put = await call(name, user, "PUT", "/secrets/T", {
    value,
    selected: ids(selected, 1),
    selectedAgents: [AGENT, ...ids(agents - 1, 2 ** 40 + 100)],
  });
  expect(put.status, JSON.stringify(put.body)).toBe(201);
  for (const [secret, v] of [
    ["CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-made-up"],
    [LOGIN, '{"made":"up"}'],
  ] as const)
    await call(name, user, "PUT", "/secrets/" + secret, {
      value: await sealedAt(name, user, v),
    });
  // Starts the login was given: many gone silent past BOOTS_KEPT_MS, and many still remembered.
  const stub = env.KeysDomain.getByName(name);
  await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
    const now = Date.now();
    for (let i = 0; i < (most ? 400 : 2); i++)
      state.storage.sql.exec(
        "INSERT INTO codespaces_login_boots (boot, version, at) VALUES (?, 1, ?)",
        "old-" + String(i),
        now - 40 * DAY - i,
      );
    for (let i = 0; i < (most ? 400 : 2); i++)
      state.storage.sql.exec(
        "INSERT INTO codespaces_login_boots (boot, version, at) VALUES (?, 1, ?)",
        "live-" + String(i),
        now - DAY - i,
      );
  });

  const at = async (
    key: string,
    level: string,
    token: string,
    method: string,
    path: string,
    body?: unknown,
    items = 0,
  ) => {
    let status = 0;
    const used = await rowsOf(env.KeysDomain.getByName(level), async () => {
      status = (await call(level, token, method, path, body)).status;
    });
    out.set(key, { ...used, status, items });
  };

  const start = await claim("api", "codespaces-start", 1);
  const api = await claim("api", "codespaces-claude");
  const ask = { agentId: AGENT, boot: BOOT };
  const pageAt = most ? 900 : 0;
  await at("GET /codespaces/public-key", name, user, "GET", "/public-key");
  await at("GET /codespaces/secrets", name, user, "GET", "/secrets?limit=100");
  await at("GET /codespaces/secrets/:name", name, user, "GET", "/secrets/T");
  await at("POST /codespaces/start", name, start, "POST", "/start", {
    repoId: 1,
    private: true,
    agentId: AGENT,
  });
  await at(
    "GET /codespaces/secrets/:name/repositories",
    name,
    user,
    "GET",
    "/secrets/T/repositories?limit=100&offset=" + String(pageAt),
  );
  await at(
    "GET /codespaces/secrets/:name/agents",
    name,
    user,
    "GET",
    "/secrets/T/agents?limit=100&offset=" + String(pageAt),
  );
  await at(
    "GET /codespaces/agents/:agentId(\\d+)",
    name,
    user,
    "GET",
    "/agents/" + String(AGENT),
  );
  await at(
    "DELETE /codespaces/secrets/:name/repositories/:repoId(\\d+)",
    name,
    user,
    "DELETE",
    "/secrets/T/repositories/1",
  );
  await at(
    "PUT /codespaces/secrets/:name/repositories/:repoId(\\d+)",
    name,
    user,
    "PUT",
    "/secrets/T/repositories/1",
  );
  await at(
    "DELETE /codespaces/secrets/:name/agents/:agentId(\\d+)",
    name,
    user,
    "DELETE",
    "/secrets/T/agents/" + String(AGENT),
  );
  await at(
    "PUT /codespaces/secrets/:name/agents/:agentId(\\d+)",
    name,
    user,
    "PUT",
    "/secrets/T/agents/" + String(AGENT),
  );
  // A batch at its most, each replacing as many.
  const repos = ids(batch(Codespaces.MAX_SELECTED), 5000);
  await at(
    "PUT /codespaces/secrets/:name/repositories",
    name,
    user,
    "PUT",
    "/secrets/T/repositories",
    { repoIds: repos },
    repos.length,
  );
  const chosen = ids(batch(Codespaces.MAX_SELECTED_AGENTS), 2 ** 40 + 5000);
  await at(
    "PUT /codespaces/secrets/:name/agents",
    name,
    user,
    "PUT",
    "/secrets/T/agents",
    { agentIds: chosen },
    chosen.length,
  );
  const both = {
    selected: ids(batch(Codespaces.MAX_SELECTED), 9000),
    selectedAgents: ids(batch(Codespaces.MAX_SELECTED_AGENTS), 2 ** 40 + 9000),
  };
  await at(
    "PUT /codespaces/secrets/:name",
    name,
    user,
    "PUT",
    "/secrets/T",
    { value, ...both },
    both.selected.length + both.selectedAgents.length,
  );
  // Every secret given to a new agent: those for selected agents take it, those for all need nothing.
  for (let i = 0; i < secrets; i += 2)
    await call(name, user, "PUT", "/secrets/S" + String(i).padStart(3, "0"), {
      agents: "selected",
    });
  // One short of the most, so one more is taken: each name's agents are counted against it.
  await call(name, user, "PUT", "/secrets/T/agents", {
    agentIds: ids(agents - 1, 2 ** 40 + 5000),
  });
  const names = [
    "T",
    ...ids(secrets, 0).map((i) => "S" + String(i).padStart(3, "0")),
  ];
  await at(
    "POST /codespaces/agents/:agentId(\\d+)/select",
    name,
    user,
    "POST",
    "/agents/" + String(2 ** 40 + 77) + "/select",
    { names, makerId: null },
    names.length,
  );
  // A try that finishes making it replaces them all: with as many, then with none.
  for (const [what, again] of [
    ["again", names],
    ["none", []],
  ] as const)
    await at(
      "POST /codespaces/agents/:agentId(\\d+)/select " + what,
      name,
      user,
      "POST",
      "/agents/" + String(2 ** 40 + 77) + "/select",
      { names: again, makerId: null },
      again.length,
    );
  // The same by the agent making it, which has each looked up for itself first; then taken back from it with
  // all it gave: every agent a secret can be for, but the one that gives.
  await call(name, user, "PUT", "/secrets/T/agents", { agentIds: [AGENT] });
  for (const n of names)
    await call(name, user, "PUT", `/secrets/${n}/agents/${String(AGENT)}`);
  await at(
    "POST /codespaces/agents/:agentId(\\d+)/select by an agent",
    name,
    user,
    "POST",
    "/agents/" + String(2 ** 40 + 78) + "/select",
    { names, makerId: AGENT },
    names.length,
  );
  // Given as the agent's own makings gave them, under an act as every change is.
  await runInDurableObject(stub, (_i: unknown, state: DurableObjectState) => {
    AuditSql.act(
      state.storage,
      { actor: Audit.NOBODY, now: 1, homes: [] },
      () => {
        for (const given of ids(agents - 2, 2 ** 40 + 20_000))
          state.storage.sql.exec(
            "INSERT INTO codespaces_agent_givings (name, agent_id, giver_id) VALUES ('T', ?, ?)",
            given,
            AGENT,
          );
      },
    );
  });
  await at(
    "DELETE /codespaces/secrets/:name/agents/:agentId(\\d+) with what it gave",
    name,
    user,
    "DELETE",
    "/secrets/T/agents/" + String(AGENT),
    undefined,
    agents,
  );

  // Claude's: the runtime credential, and the login's lease from ask to refuse.
  await at(
    "POST /codespaces/claude/runtime",
    name,
    api,
    "POST",
    "/claude/runtime",
    {
      agentId: AGENT,
    },
  );
  await at(
    "POST /codespaces/claude/login/ask",
    name,
    api,
    "POST",
    "/claude/login/ask",
    ask,
  );
  await at(
    "POST /codespaces/claude/login/hold",
    name,
    api,
    "POST",
    "/claude/login/hold",
    {
      ...ask,
      generation: 1,
      put: null,
    },
  );
  await at(
    "POST /codespaces/claude/login/release",
    name,
    api,
    "POST",
    "/claude/login/release",
    ask,
  );
  await call(name, api, "POST", "/claude/login/ask", ask);
  await at(
    "POST /codespaces/claude/login/refuse",
    name,
    api,
    "POST",
    "/claude/login/refuse",
    {
      agentId: AGENT,
    },
  );

  await at(
    "DELETE /codespaces/secrets/:name",
    name,
    user,
    "DELETE",
    "/secrets/T",
  );

  // A repository's level: its export, a page at a time, and a restore of that page elsewhere.
  const src = fresh();
  const srcName = "r" + String(src);
  const repo = await claim("repo", "codespaces", src);
  const srcValue = await sealedAt(srcName, repo, "made-up-" + "r".repeat(24));
  for (let i = 0; i < (most ? Codespaces.MAX_SECRETS : 2); i++)
    await call(
      srcName,
      repo,
      "PUT",
      "/secrets/R" + String(i).padStart(3, "0"),
      {
        value: srcValue,
      },
    );
  let page: unknown = null;
  {
    let status = 0;
    const used = await rowsOf(env.KeysDomain.getByName(srcName), async () => {
      const r = await call(
        srcName,
        await claim("repo", "keys-export", src),
        "GET",
        "/export",
      );
      status = r.status;
      page = r.body;
    });
    out.set("GET /codespaces/export", { ...used, status, items: 0 });
  }
  const rows = (page as { rows: unknown[] }).rows;
  const dst = fresh();
  const dstName = "r" + String(dst);
  // The restored repository already at its most but for this page, so the restore checks the cap.
  const dstRepo = await claim("repo", "codespaces", dst);
  const dstValue = await sealedAt(
    dstName,
    dstRepo,
    "made-up-" + "d".repeat(24),
  );
  for (let i = 0; i < (most ? Codespaces.MAX_SECRETS - rows.length : 1); i++)
    await call(
      dstName,
      dstRepo,
      "PUT",
      "/secrets/D" + String(i).padStart(3, "0"),
      {
        value: dstValue,
      },
    );
  await at(
    "POST /codespaces/restore",
    dstName,
    await claim("repo", "keys-restore", dst),
    "POST",
    "/restore",
    { source: src, secrets: rows },
    rows.length,
  );
  return out;
}

describe("the keys object's codespaces routes, at a few and at every cap", () => {
  it(
    "holds each within what it declares, a batch priced per item",
    { timeout: 300_000 },
    async () => {
      const few = await measured(false);
      const most = await measured(true);
      const routes = OBJECT_ROUTES["KeysDomain"] ?? [];
      const floor = OBJECT_ROWS["KeysDomain"]?.request ?? {
        read: 0,
        written: 0,
      };
      const problems: string[] = [];
      for (const [key, f] of few) {
        const m = most.get(key);
        const [method = "", path = ""] = key.split(" ");
        const rows = routes.find(
          (r) => r.method === method && r.path === path,
        )?.rows;
        console.log(
          `${key}: ${String(f.read)} R / ${String(f.written)} W (${String(f.items)}), ${String(m?.read)} R / ${String(m?.written)} W (${String(m?.items)})`,
        );
        if (m === undefined || f.status >= 300 || m.status >= 300) {
          problems.push(
            `${key}: answered ${String(f.status)} and ${String(m?.status)}`,
          );
          continue;
        }
        if (rows === undefined) {
          problems.push(`${key}: declares no rows`);
          continue;
        }
        for (const u of [f, m]) {
          const n = Math.min(u.items, rows.each?.most ?? 0);
          const read = rows.read + floor.read + (rows.each?.read ?? 0) * n;
          const written =
            rows.written + floor.written + (rows.each?.written ?? 0) * n;
          if (u.read > read || u.written > written)
            problems.push(
              `${key}: ${String(u.read)} R / ${String(u.written)} W for ${String(u.items)} items, over ${String(read)} / ${String(written)}`,
            );
        }
      }
      expect(problems).toEqual([]);
    },
  );
});
