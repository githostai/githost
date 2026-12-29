// An agent's sessions over REST through api (src/rest/sessions-ops.ts): auth's session routes at
// the agent's Account on the caller's seal, main's shapes back, people by login; a route naming a
// session acts only when it is the live one.
import { describe, expect, it } from "vitest";
import { agentAccount } from "./agent-fakes.ts";
import { fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";
import { causeOut } from "../src/rest/sessions-ops.ts";
import { NO_SUCH_RUNNER, SESSION, sessionAccount } from "./session-fakes.ts";

const AGENT = "/api/v3/users/mona/scout/sessions";
const world = () => fakeWorld({ account: sessionAccount });
const toAccount = (w: ReturnType<typeof world>) =>
  w.sent
    .filter((s) => s.to === "account" && s.path !== "/rate/charge")
    .map((s) => [s.method, s.path]);

describe("REST v3 agent sessions", () => {
  it("lists the sessions in main's shape, people by login, Link to the next page", async () => {
    const w = world();
    const r = await call(w, "GET", AGENT + "?per_page=1", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      state: "asleep",
      session: SESSION,
      // What the caller wrote couldn't start it (githost#1117); this token doesn't read why.
      not_started: {
        at: "1970-01-01T00:00:05Z",
        why: null,
        withheld: true,
        waits_for: "budget",
      },
      sessions: [
        {
          id: SESSION,
          agent: "mona/scout",
          started_by: "mona",
          goal_set_by: "mona",
          reported_usage: {
            models: [
              {
                model: "m",
                uncached_input_tokens: 6,
                cached_input_tokens: 5,
                output_tokens: 3,
              },
            ],
          },
        },
      ],
    });
    expect(r.headers.get("link")).toContain("before=1000");
    expect(toAccount(w)).toEqual([["GET", "/session/list?limit=1"]]);
  });

  it("reads one session by id, as the list shows it; 404 for one it hasn't", async () => {
    const w = world();
    const r = await call(w, "GET", AGENT + "/" + SESSION, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      id: SESSION,
      agent: "mona/scout",
      started_by: "mona",
      reported_usage: { activity: "idle" },
      // Asleep: it ran under Remote Control, and its link goes nowhere now (#412).
      remote_control: true,
      remote_control_url: null,
      event: null,
      triggering_actor: null,
      rule: null,
    });
    expect(toAccount(w)).toEqual([["GET", "/session/" + SESSION]]);
    const other = SESSION.slice(0, -1) + (SESSION.endsWith("0") ? "1" : "0");
    const none = await call(w, "GET", AGENT + "/" + other, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(none.status).toBe(404);
  });

  it("the agent's login in one segment reaches the same", async () => {
    const w = world();
    const r = await call(w, "GET", "/api/v3/users/mona%2Fscout/sessions", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it("starts, resuming unless fresh; a bad goal is refused before any call", async () => {
    const w = world();
    const r = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { goal: { repo: "acceptance/pin", number: 3 }, message: "hi" },
    });
    // Recorded, its runner's job still to queue.
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body).toMatchObject({
      state: "starting",
      agent: "mona/scout",
      pending: ["runner"],
    });
    expect(w.sent.find((s) => s.path === "/session")?.body).toEqual({
      runner: null,
      goal: { repo: "acceptance/pin", number: 3 },
      message: "hi",
      fresh: false,
      resume: true,
    });
    const bad = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { goal: { repo: "nope" } },
    });
    expect(bad.status).toBe(422);
    const badSize = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { size: "huge" },
    });
    expect(badSize.status).toBe(422);
    const badImage = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { image: "safari" },
    });
    expect(badImage.status).toBe(422);
    expect(toAccount(w)).toEqual([["POST", "/session"]]);
    // The same start asked again answers the session it started.
    const again = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { message: "same" },
    });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ state: "starting", pending: [] });
  });

  it("starts on githost's own container or a computer by name, and passes on auth's refusal of one it doesn't know", async () => {
    const w = world();
    const r = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { runner: "githost" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(w.sent.find((s) => s.path === "/session")?.body).toMatchObject({
      runner: "githost",
    });
    const named = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { runner: "Studio laptop" },
    });
    expect(named.status, JSON.stringify(named.body)).toBe(202);
    expect(
      w.sent.filter((s) => s.path === "/session").at(-1)?.body,
    ).toMatchObject({ runner: "Studio laptop" });
    // Only auth knows the owner's computers: its answer is the caller's, words and all.
    const unknown = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { runner: NO_SUCH_RUNNER },
    });
    expect(unknown.status).toBe(422);
    expect(JSON.stringify(unknown.body)).toContain(
      "There's no runner of this agent's owner by that id or name",
    );
    // What can't be a name is refused before any call.
    const asked = toAccount(w).length;
    for (const runner of [" ", "a\nb", "x".repeat(101)]) {
      const bad = await call(w, "POST", AGENT, {
        auth: "Bearer " + w.accounts.person.token,
        body: { runner },
      });
      expect(bad.status, JSON.stringify(runner)).toBe(422);
    }
    expect(toAccount(w)).toHaveLength(asked);
  });

  it("says which codespace a start that names no runner wakes; nothing for the same start asked again (#852)", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "POST", AGENT, { auth, body: { message: "go" } });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({
      place: "codespace",
      waits: "offline",
      on: {
        name: "harbor",
        codespace: {
          name: "harbor-0123456789abcdef",
          asleep: true,
          signed_in: true,
        },
        others: [{ name: "study", place: "computer" }],
      },
    });
    const again = await call(w, "POST", AGENT, {
      auth,
      body: { message: "same" },
    });
    expect(again.body).toMatchObject({ on: null });
  });

  it("passes a size and an image on to the start", async () => {
    const w = world();
    const r = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { size: "standard-4", image: "web" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(w.sent.find((s) => s.path === "/session")?.body).toMatchObject({
      size: "standard-4",
      image: "web",
    });
  });

  it("passes a model and an effort on to a start and a renew, null with them, and refuses what isn't a name", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const bad = await call(w, "POST", AGENT, { auth, body: { effort: 3 } });
    expect(bad.status).toBe(422);
    const body = { model: null, effort: "high" };
    for (const path of [AGENT, `${AGENT}/${SESSION}/renew`]) {
      const r = await call(w, "POST", path, { auth, body });
      expect(r.status, JSON.stringify(r.body)).toBe(202);
    }
    expect(
      w.sent.filter((s) => s.path === "/session" && s.method === "POST"),
    ).toMatchObject([{ body }, { body }]);
  });

  it("passes remote_control on to the start, and refuses one that isn't true or false", async () => {
    const w = world();
    const bad = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { remote_control: "yes" },
    });
    expect(bad.status).toBe(422);
    const r = await call(w, "POST", AGENT, {
      auth: "Bearer " + w.accounts.person.token,
      body: { remote_control: true },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(w.sent.find((s) => s.path === "/session")?.body).toMatchObject({
      remoteControl: true,
    });
  });

  it("refuses a field it doesn't know, before anything starts or ends", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const agent = AGENT.replace(/\/sessions$/, "");
    const asked: readonly (readonly [string, string, object])[] = [
      ["POST", AGENT, { message: "go", keep: true }],
      ["POST", `${AGENT}/${SESSION}/renew`, { keep_conversation: true }],
      ["PATCH", `${AGENT}/${SESSION}`, { goal: null, resume: true }],
      ["POST", `${AGENT}/${SESSION}/cancel`, { push_first: true }],
      ["POST", `${AGENT}/${SESSION}/wake`, { message: "are you there?" }],
      ["PUT", `${agent}/suspended`, { why: "enough" }],
      ["PUT", "/api/v3/user/suspended_agents", { everyone_below: true }],
      ["PUT", `${agent}/budget`, { budget_usd: 5, was_usd: 1, until: "now" }],
      ["POST", `${agent}/retire`, { hand_to: "mona/other" }],
    ];
    for (const [method, path, body] of asked) {
      const r = await call(w, method, path, { auth, body });
      expect(r.status, path).toBe(422);
      expect(JSON.stringify(r.body), path).toMatch(
        /unknown field|isn't a field here/,
      );
    }
    expect(toAccount(w)).toEqual([]);
  });

  it("acts on a named session only when it is the live one", async () => {
    const w = world();
    const other = "f".repeat(20);
    for (const act of ["cancel", "wake", "renew"]) {
      const r = await call(w, "POST", `${AGENT}/${other}/${act}`, {
        auth: "Bearer " + w.accounts.person.token,
      });
      expect(r.status, act).toBe(404);
    }
    expect(toAccount(w)).toEqual([
      ["GET", "/session"],
      ["GET", "/session"],
      ["GET", "/session"],
    ]);
  });

  it("cancels with its Remote Control off, which stays off, and only off (#412)", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const on = await call(w, "POST", `${AGENT}/${SESSION}/cancel`, {
      auth,
      body: { remote_control: true },
    });
    expect(on.status).toBe(422);
    const off = await call(w, "POST", `${AGENT}/${SESSION}/cancel`, {
      auth,
      body: { remote_control: false },
    });
    expect(off.status).toBe(202);
    expect(off.body).toEqual({ id: SESSION, state: "stopping" });
    expect(toAccount(w)).toEqual([
      ["GET", "/session"],
      ["DELETE", "/session?remoteControl=off"],
    ]);
  });

  it("cancels, wakes, renews and sets the goal of the live session", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const stop = await call(w, "POST", `${AGENT}/${SESSION}/cancel`, { auth });
    expect(stop.status).toBe(202);
    expect(stop.body).toEqual({ id: SESSION, state: "stopping" });
    const wake = await call(w, "POST", `${AGENT}/${SESSION}/wake`, { auth });
    expect(wake.status).toBe(202);
    const renew = await call(w, "POST", `${AGENT}/${SESSION}/renew`, {
      auth,
      body: { message: "again" },
    });
    expect(renew.status).toBe(202);
    const goal = await call(w, "PATCH", `${AGENT}/${SESSION}`, {
      auth,
      body: { goal: null },
    });
    expect(goal.status).toBe(200);
    expect(goal.body).toMatchObject({ goal_version: 1, waking: true });
    expect(toAccount(w)).toEqual([
      ["GET", "/session"],
      ["DELETE", "/session"],
      ["GET", "/session"],
      ["POST", "/session/wake"],
      ["GET", "/session"],
      ["POST", "/session"],
      ["GET", "/session"],
      ["PUT", "/session/goal"],
    ]);
    expect(
      w.sent.filter((s) => s.path === "/session" && s.method === "POST")[0]
        ?.body,
    ).toMatchObject({ fresh: true, resume: false, message: "again" });
  });

  it("reads a transcript page, Link to the rest", async () => {
    const w = world();
    const r = await call(w, "GET", `${AGENT}/${SESSION}/transcript`, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-githost-transcript-complete")).toBe("false");
    expect(r.headers.get("link")).toContain("offset=16");
    const bad = await call(
      w,
      "GET",
      `${AGENT}/${SESSION}/transcript?offset=x`,
      {
        auth: "Bearer " + w.accounts.person.token,
      },
    );
    expect(bad.status).toBe(422);
  });

  it("answers the conversation in rows, and what a subagent did, on one call to auth", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const at = `${AGENT}/${SESSION}/conversation`;
    const r = await call(w, "GET", at, { auth });
    expect([r.status, r.body]).toEqual([
      200,
      {
        session: SESSION,
        rows: [],
        earlier: null,
        later: { from: 16, more: false },
        complete: false,
      },
    ]);
    expect(toAccount(w).at(-1)).toEqual([
      "GET",
      `/transcripts/${SESSION}?latest=1`,
    ]);
    const did = await call(w, "GET", at + "?subagent=toolu_1", { auth });
    expect(did.status).toBe(200);
    expect(toAccount(w).at(-1)).toEqual([
      "GET",
      `/transcripts/${SESSION}/subagents/toolu_1`,
    ]);
    for (const q of ["?from=x", "?at=noon", "?before=1&open=2", "?find=a"])
      expect((await call(w, "GET", at + q, { auth })).status, q).toBe(422);
  });

  it("downloads the whole transcript byte for byte once it's assembled, and says to wait until then (program#390)", async () => {
    const w = world();
    const r = await call(w, "GET", `${AGENT}/${SESSION}/transcript.jsonl`, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(200);
    expect(r.body).toBe('{"type":"user"}\n{"type":"assistant"}\n');
    expect(r.headers.get("content-disposition")).toBe(
      `attachment; filename="${SESSION}.jsonl"`,
    );
    expect(r.headers.get("x-githost-transcript-now")).toBe("37");
    expect(r.headers.get("x-githost-transcript-complete")).toBe("true");
    expect(toAccount(w).at(-1)).toEqual([
      "GET",
      `/transcripts/${SESSION}/whole`,
    ]);
    const waiting = fakeWorld({
      account: (s) =>
        s.path === `/transcripts/${SESSION}/whole`
          ? {
              status: 202,
              body: { ready: false, done: 5242880, of: 12582912, failed: null },
            }
          : sessionAccount(s),
    });
    const later = await call(
      waiting,
      "GET",
      `${AGENT}/${SESSION}/transcript.jsonl`,
      { auth: "Bearer " + waiting.accounts.person.token },
    );
    expect(later.status).toBe(202);
    expect(later.headers.get("retry-after")).toBe("3");
    expect(later.body).toMatchObject({ done: 5242880, of: 12582912 });
  });

  it("says what its agent changed and hasn't pushed, and when its computer last looked (program#474)", async () => {
    const clones = [
      {
        path: "shop",
        branch: "agents/prices",
        commits: 1,
        total: 1,
        unsure: false,
        files: [
          {
            path: "a.ts",
            was: null,
            added: 3,
            deleted: 1,
            gone: false,
            new: false,
          },
        ],
      },
    ];
    const says = (at: number | null) =>
      fakeWorld({
        account: (s) =>
          s.path === `/transcripts/${SESSION}/changes`
            ? { status: 200, body: { at, clones: at === null ? [] : clones } }
            : sessionAccount(s),
      });
    const ask = async (w: ReturnType<typeof world>) =>
      await call(w, "GET", `${AGENT}/${SESSION}/changes`, {
        auth: "Bearer " + w.accounts.person.token,
      });
    const seen = await ask(says(Date.UTC(2026, 11, 20)));
    expect(seen.status).toBe(200);
    expect(seen.body).toEqual({ seen_at: "2026-12-20T00:00:00Z", clones });
    expect((await ask(says(null))).body).toEqual({ seen_at: null, clones: [] });
  });

  it("opens the download to no one without a credential, whatever key the URL carries", async () => {
    const w = world();
    const r = await call(
      w,
      "GET",
      `${AGENT}/${SESSION}/transcript.jsonl?key=k-1`,
    );
    expect(r.status).toBe(401);
    expect(toAccount(w)).toEqual([]);
  });

  it("takes the agent's usage report in main's terms, as auth's", async () => {
    const w = world();
    const r = await call(w, "POST", `/api/v3/user/sessions/${SESSION}/usage`, {
      auth: "Bearer " + w.accounts.agent.token,
      body: {
        turns: [
          {
            turn: "w-RITER_0123.1",
            state: "idle",
            at: "2026-12-15T00:00:00Z",
            usage: [
              {
                model: "m",
                input_tokens: 7,
                long_prompts: { input_tokens: 5, cache_read_input_tokens: 0 },
              },
            ],
          },
        ],
      },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      exhausted: false,
      budget: { budget_usd: 5, spent_usd: 1 },
    });
    expect(w.sent.find((s) => s.path === "/session/usage")?.body).toEqual({
      session: SESSION,
      turns: [
        {
          turn: "w-RITER_0123.1",
          state: "idle",
          at: Date.parse("2026-12-15T00:00:00Z"),
          usage: [
            {
              model: "m",
              input: 7,
              output: 0,
              cacheCreation: 0,
              cacheRead: 0,
              cacheCreation1h: 0,
              long: {
                input: 5,
                output: 0,
                cacheCreation: 0,
                cacheRead: 0,
                cacheCreation1h: 0,
              },
            },
          ],
        },
      ],
    });
  });

  it("says how fast the agent is spending, and whether its money is low, not since when (githost#911)", async () => {
    const w = fakeWorld({ account: agentAccount });
    const r = await call(w, "GET", "/api/v3/users/mona/scout/budget", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      pace: { usd_per_hour: 2, usd_last_day: 9.5 },
      low: true,
    });
    expect(r.body).not.toHaveProperty("low_since");
    // Who it came from, and whose budget it spends from.
    const mona: unknown = expect.any(String);
    expect(Reflect.get(Object(r.body), "funded_by")).toEqual([
      { by: mona, usd: 3 },
      { by: null, usd: 2 },
    ]);
    expect(Reflect.get(Object(r.body), "spends_from")).toEqual(mona);
    // $3.50 left at $9.50 a day is a little under nine hours.
    const out: unknown = Reflect.get(Object(r.body), "runs_out_at");
    const hours = (Date.parse(String(out)) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(8.7);
    expect(hours).toBeLessThan(8.9);
  });

  it("gives what the agent spent on each goal, and what it spent with none as not said", async () => {
    const w = fakeWorld({ account: agentAccount });
    const r = await call(
      w,
      "GET",
      "/api/v3/users/mona/scout/usage/goals?per_page=5",
      { auth: "Bearer " + w.accounts.person.token },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(w.sent.some((s) => s.path === "/usage/goals?limit=5")).toBe(true);
    expect(r.body).toEqual({
      goals: [
        {
          goal: "acceptance/pin#3",
          spent_usd: 1.25,
          first_at: "2026-12-14T00:00:00Z",
          last_at: "2026-12-15T00:00:00Z",
        },
      ],
      others_usd: 0,
      not_said_usd: 0.5,
      total_usd: 1.75,
    });
  });

  it("gives the agent's use by day and model, its tokens by what they cost", async () => {
    const w = fakeWorld({ account: agentAccount });
    const r = await call(w, "GET", "/api/v3/users/mona/scout/usage?days=7", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(w.sent.some((s) => s.path === "/usage/days?days=7")).toBe(true);
    expect(r.body).toEqual({
      days: [
        {
          day: "2026-12-14",
          spent_usd: 1.5,
          models: [
            {
              model: "claude-opus-5-5",
              uncached_input_tokens: 40,
              cached_input_tokens: 40,
              output_tokens: 20,
            },
          ],
        },
      ],
    });
    const bad = await call(w, "GET", "/api/v3/users/mona/scout/usage?days=0", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(bad.status).toBe(422);
  });

  it("reads a retired agent as it was left, and writes to it never", async () => {
    const w = world();
    const gone = "/api/v3/users/mona/gone";
    const auth = "Bearer " + w.accounts.person.token;
    const listed = await call(w, "GET", gone + "/sessions", { auth });
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const b = fakeWorld({ account: agentAccount });
    const budget = await call(b, "GET", gone + "/budget", {
      auth: "Bearer " + b.accounts.person.token,
    });
    expect(budget.status, JSON.stringify(budget.body)).toBe(200);
    const started = await call(w, "POST", gone + "/sessions", {
      auth,
      body: { goal: { repo: "acceptance/pin", number: 3 }, message: "hi" },
    });
    expect(started.status).toBe(404);
  });

  it("refuses a stranger and an unknown agent", async () => {
    const w = world();
    expect((await call(w, "GET", AGENT, {})).status).toBe(401);
    const r = await call(w, "GET", "/api/v3/users/mona/nobody/sessions", {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect(r.status).toBe(404);
  });
});

describe("what started a session, in a workflow run's names", () => {
  const by = { accountId: 101, login: "mona" };
  const repo = { repoId: 978, name: "mona/site" };
  it("an assignment is GitHub's issues (or pull_request) event, by the assigner, with no rule", () => {
    expect(causeOut({ kind: "assignment", repo, issue: 7, by })).toEqual({
      event: "issues",
      triggering_actor: "mona",
      rule: null,
    });
    expect(
      causeOut({ kind: "assignment", repo, issue: 7, pull: true, by }).event,
    ).toBe("pull_request");
  });

  it("a start by hand has all three null", () => {
    expect(causeOut(null)).toEqual({
      event: null,
      triggering_actor: null,
      rule: null,
    });
  });
});
