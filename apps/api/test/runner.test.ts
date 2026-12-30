// The runner protocol at api (src/runner/runner-protocol.ts): the credential verified at its
// owner's Account and refused or shed before anything else, each call on to the runner's queue or
// the agent's Account on the runner's seal, main's wire on the way back, and the input checked and
// bounded before it crosses.
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Credential from "@githost/auth/credential";
import {
  fakeWorld,
  runnerSeal,
  type Answer,
  type FakeWorld,
  type Sent,
} from "./fakes.ts";
import { contentDigest } from "@githost/lib/content-digest";
import { updateOf } from "@githost/lib/runner-versions";
import { call, stated } from "./http.ts";

const OWNER = 9;
/** Who added it: not its owner, as an organization's isn't. */
const ADDER = 12;
const RUNNER = "rn-1";
/** The seal auth answers its credential with: made for each test, as one lasts a minute. */
let SEAL = "";
beforeEach(async () => {
  SEAL = await runnerSeal(RUNNER, OWNER);
});
const CREDENTIAL = Credential.mint("n", OWNER);
const AUTH = "Bearer " + CREDENTIAL;
const JOB = "0123456789abcdef";

/** An Account that verifies CREDENTIAL (and nothing else) and answers a session's token and appends. */
function account(extra?: (s: Sent) => Answer | undefined) {
  return (s: Sent): Answer | undefined => {
    if (s.method === "POST" && s.path === "/runner/verify")
      return s.authorization === AUTH
        ? {
            status: 200,
            body: {
              seal: SEAL,
              runner: RUNNER,
              ownerId: OWNER,
              createdBy: ADDER,
            },
          }
        : {
            status: 401,
            body: { type: "bad_credentials", message: "Bad credentials" },
          };
    return extra?.(s);
  };
}

/** What reached the queue and the agent's Account, past the verify. */
const past = (sent: readonly Sent[]) =>
  sent
    .filter((s) => !(s.to === "account" && s.path === "/runner/verify"))
    .map((s) => [s.to, s.method, s.path, s.authorization]);

describe("a devcontainer.json as it is on the machine", () => {
  const read = async (body: unknown, auth = AUTH) => {
    const w = fakeWorld({ account: account() });
    const r = await call(w, "POST", "/api/runner/devcontainer", { auth, body });
    expect(past(w.sent)).toEqual([]);
    return r;
  };
  const path = ".devcontainer/devcontainer.json";

  it("is read as githost reads one, for a runner and nobody else", async () => {
    const text = '{ // fixed\n "postCreateCommand": "pnpm install", }';
    const r = await read({ path, text });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      devcontainer: {
        path,
        commit: "",
        recovery: false,
        postCreateCommand: "pnpm install",
      },
    });
    const other = "Bearer " + Credential.mint("n", OWNER);
    expect((await read({ path, text }, other)).status).toBe(401);
  });

  it("says why one can't be applied, and refuses a path that isn't one", async () => {
    const broken = await read({ path, text: "{" });
    expect(broken.body).toMatchObject({ devcontainer: { recovery: true } });
    expect((await read({ path: "../x", text: "{}" })).status).toBe(400);
    expect((await read({ path })).status).toBe(400);
  });
});

describe("the runner protocol's credential", () => {
  it("refuses none, a malformed one and one auth refuses with 401, charging the address for the bad ones", async () => {
    const w = fakeWorld({ account: account() });
    const none = await call(w, "POST", "/api/runner/jobs/take", { body: {} });
    expect(none.status).toBe(401);
    expect(none.body).toEqual({ error: "a runner credential is required" });
    expect(w.anon.keys).toEqual([]);
    const odd = await call(w, "POST", "/api/runner/jobs/take", {
      auth: "Bearer not-a-runner",
      body: {},
    });
    expect(odd.status).toBe(401);
    const bad = await call(w, "POST", "/api/runner/jobs/take", {
      auth: "Bearer " + Credential.mint("n", OWNER),
      body: {},
    });
    expect(bad.status).toBe(401);
    expect(bad.body).toEqual({ error: "bad runner credential" });
    expect(w.verify.keys.length).toBe(2);
    // Nothing reached a queue.
    expect(w.sent.filter((s) => s.to === "runner-queue")).toEqual([]);
  });

  it("answers 429 once the address is past its limit", async () => {
    const w = fakeWorld({ account: account(), verifyAllow: 1 });
    const bad = { auth: "Bearer " + Credential.mint("n", OWNER), body: {} };
    expect((await call(w, "POST", "/api/runner/report", bad)).status).toBe(401);
    expect((await call(w, "POST", "/api/runner/report", bad)).status).toBe(429);
  });

  it("doesn't charge the address for a credential that verifies", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: () => ({ status: 200, body: { job: null } }),
    });
    const r = await call(w, "POST", "/api/runner/jobs/take", {
      auth: AUTH,
      body: { wait: 0 },
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ job: null });
    expect(w.anon.keys).toEqual([]);
    expect(past(w.sent)).toEqual([
      ["runner-queue", "POST", "/jobs/take", "Bearer " + SEAL],
    ]);
    expect(w.sent.find((s) => s.to === "runner-queue")?.name).toBe(
      "r" + RUNNER,
    );
  });
});

describe("the runner protocol's calls", () => {
  it("takes once without a wait, and with one asks the channel a bounded number of times", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === "/jobs/take"
          ? { status: 200, body: { job: null } }
          : undefined,
    });
    const r = await call(w, "POST", "/api/runner/jobs/take", {
      auth: AUTH,
      body: { wait: 1 },
    });
    expect(r.body).toEqual({ job: null });
    // The fake queue answers no socket: the take answers null at once, after one channel ask.
    expect(past(w.sent).map((x) => x[2])).toEqual(["/jobs/take", "/channel"]);
    for (const wait of [-1, "5", true])
      expect(
        (
          await call(w, "POST", "/api/runner/jobs/take", {
            auth: AUTH,
            body: { wait },
          })
        ).status,
      ).toBe(422);
  });

  it("acks a job with only what the protocol names, bounded", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === `/jobs/${JOB}/ack`
          ? {
              status: 200,
              body: { job: { id: JOB, kind: "start", state: "done" } },
            }
          : undefined,
    });
    expect(
      (
        await call(w, "POST", "/api/runner/jobs/nope/ack", {
          auth: AUTH,
          body: { ok: true },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(w, "POST", `/api/runner/jobs/${JOB}/ack`, {
          auth: AUTH,
          body: {},
        })
      ).status,
    ).toBe(422);
    const r = await call(w, "POST", `/api/runner/jobs/${JOB}/ack`, {
      auth: AUTH,
      body: {
        ok: false,
        error: "x".repeat(2001),
        why: "lost",
        extra: "dropped",
        kept: Array.from({ length: 60 }, (_, i) => ({
          repo: "o/r" + String(i),
          result: "nothing",
          notes: ["a", "b", "c", "d"],
        })),
      },
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ job: { id: JOB, kind: "start", state: "done" } });
    const sent = w.sent.find((s) => s.path === `/jobs/${JOB}/ack`);
    const body = sent?.body;
    expect(body).toMatchObject({ ok: false, why: "lost" });
    expect(body).not.toHaveProperty("error");
    expect(body).not.toHaveProperty("extra");
    const kept: unknown = Reflect.get(Object(body), "kept");
    expect(kept).toHaveLength(50);
    expect(kept).toContainEqual({
      repo: "o/r0",
      result: "nothing",
      notes: ["a", "b", "c"],
    });
    expect(kept).not.toContainEqual(expect.objectContaining({ repo: "o/r50" }));
  });

  it("passes on a save that failed and what a renewal ended, and logs a report's warnings", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === `/jobs/${JOB}/ack`
          ? {
              status: 200,
              body: { job: { id: JOB, kind: "stop", state: "done" } },
            }
          : s.path === "/report"
            ? { status: 200, body: { stop: [], unknown: [] } }
            : undefined,
    });
    const acked = async (body: unknown): Promise<unknown> => {
      const r = await call(w, "POST", `/api/runner/jobs/${JOB}/ack`, {
        auth: AUTH,
        body,
      });
      expect(r.status).toBe(200);
      return w.sent.findLast((s) => s.path === `/jobs/${JOB}/ack`)?.body;
    };
    expect(
      await acked({ ok: true, saved: false, save_failed: "f".repeat(600) }),
    ).toMatchObject({ saved: false, save_failed: "f".repeat(500) });
    expect(
      await acked({
        ok: false,
        ended: {
          ok: true,
          kept: [{ repo: "r", left_out: 2, again: "a.bin couldn't be read" }],
        },
      }),
    ).toMatchObject({
      ended: {
        kind: "ended",
        kept: [{ repo: "r", left_out: 2, again: true }],
      },
    });
    expect(await acked({ ok: false, ended: null })).toMatchObject({
      ended: { kind: "not-here" },
    });
    expect(await acked({ ok: false, ended: { ok: false } })).not.toHaveProperty(
      "ended",
    );
    const warned = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const r = await call(w, "POST", "/api/runner/report", {
      auth: AUTH,
      body: { sessions: [], folders: [], warnings: ["a save failed", 7] },
    });
    expect(r.status).toBe(200);
    expect(warned.mock.calls.map((c): unknown => c[1])).toEqual([
      ["a save failed"],
    ]);
    warned.mockRestore();
  });

  it("passes on whether a session's Remote Control link is live", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === "/report"
          ? { status: 200, body: { stop: [], unknown: [] } }
          : undefined,
    });
    const link = { live: false, since: 1_000, cause: "disconnected" };
    const r = await call(w, "POST", "/api/runner/report", {
      auth: AUTH,
      body: {
        sessions: [
          {
            session: "s-1",
            agent: "ann",
            state: "running",
            remote_control_link: link,
          },
        ],
        folders: [],
      },
    });
    expect(r.status).toBe(200);
    expect(w.sent.find((s) => s.path === "/report")?.body).toMatchObject({
      sessions: [{ remote_control_link: link }],
    });
  });

  it("passes on what the computer runs, dropping a field that isn't a version", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === "/report"
          ? { status: 200, body: { stop: [], unknown: [] } }
          : undefined,
    });
    const r = await call(w, "POST", "/api/runner/report", {
      auth: AUTH,
      body: {
        sessions: [],
        folders: [],
        versions: { running: "0.1.0", installed: "0.2.0", claude: "<b>" },
        machine: { state: "ShuttingDown", since: 5, idle_timeout_minutes: 30 },
        claude_signed_in: false,
        disk_total: 9e9,
        disk_largest: [{ path: "~/harbor/target", bytes: 5e9 }, { bytes: 5 }],
      },
    });
    expect(r.status).toBe(200);
    expect(w.sent.find((s) => s.path === "/report")?.body).toEqual(
      expect.objectContaining({
        versions: { running: "0.1.0", installed: "0.2.0" },
        machine: { state: "ShuttingDown", idle_timeout_minutes: 30 },
        claude_signed_in: false,
        disk_total: 9e9,
        disk_largest: [{ path: "~/harbor/target", bytes: 5e9 }],
      }),
    );
  });

  it("passes on how the last update went, as the queue reads it, and none that can't be read", async () => {
    const made = { at: 7, from: "0.9.13", to: "0.9.14", by_itself: true };
    const failed = { at: 8, from: "0.9.13", failed: "No room on the disk" };
    for (const [said, heard] of [
      [made, made],
      [failed, failed],
      [{ ...made, from: "<b>" }, undefined],
    ]) {
      const w = fakeWorld({
        account: account(),
        runnerQueue: (s) =>
          s.path === "/report"
            ? { status: 200, body: { stop: [], unknown: [] } }
            : undefined,
      });
      const r = await call(w, "POST", "/api/runner/report", {
        auth: AUTH,
        body: { sessions: [], folders: [], update: said },
      });
      expect(r.status).toBe(200);
      const sent = w.sent.find((s) => s.path === "/report")?.body;
      expect(Reflect.get(Object(sent), "update")).toEqual(heard);
      // Read once more by the queue, it says the same.
      expect(updateOf(heard)).toEqual(heard);
    }
  });

  it("passes on the question Claude Code has open in a session, and no word of one that can't be read", async () => {
    const asking = { for: "permission prompt", since: 1_700_000_000_000 };
    for (const [said, heard] of [
      [asking, asking],
      [{ for: "", since: "now" }, undefined],
    ]) {
      const w = fakeWorld({
        account: account(),
        runnerQueue: (s) =>
          s.path === "/report"
            ? { status: 200, body: { stop: [], unknown: [] } }
            : undefined,
      });
      const r = await call(w, "POST", "/api/runner/report", {
        auth: AUTH,
        body: {
          sessions: [
            {
              session: "s1",
              agent: "ann/scout",
              state: "running",
              asking: said,
            },
          ],
          folders: [],
        },
      });
      expect(r.status).toBe(200);
      const sent = w.sent.find((s) => s.path === "/report")?.body;
      expect(sent).toMatchObject({ sessions: [{ session: "s1" }] });
      const sessions: unknown = Reflect.get(Object(sent), "sessions");
      const session: unknown = Reflect.get(Object(sessions), 0);
      expect(Reflect.get(Object(session), "asking")).toEqual(heard);
    }
  });

  it("passes on what a codespace never pushed, and that nothing is known of it once it's up", async () => {
    const unpushed = {
      at: 1_700_000_000_000,
      clones: [
        {
          path: "site",
          repository: "ann/site",
          own: true,
          branch: "main",
          commits: 1,
          behind: 0,
          files: 1,
          stashes: 0,
          unsure: false,
        },
      ],
      more: 0,
      unread: 0,
      cut: false,
    };
    for (const said of [unpushed, null]) {
      const w = fakeWorld({
        account: account(),
        runnerQueue: (s) =>
          s.path === "/report"
            ? { status: 200, body: { stop: [], unknown: [] } }
            : undefined,
      });
      const r = await call(w, "POST", "/api/runner/report", {
        auth: AUTH,
        body: {
          sessions: [],
          folders: [],
          unpushed: said,
          agent_folders: { folders: [], more: 3 },
          // Who may read them is never the computer's to say.
          added_by: 77,
        },
      });
      expect(r.status).toBe(200);
      expect(w.sent.find((s) => s.path === "/report")?.body).toMatchObject({
        unpushed: said,
        agent_folders: { folders: [], more: 3 },
        added_by: ADDER,
      });
    }
  });

  it("names the repository a kept branch went to, from the URL its runner pushed to", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === `/jobs/${JOB}/ack`
          ? {
              status: 200,
              body: { job: { id: JOB, kind: "stop", state: "done" } },
            }
          : undefined,
    });
    const r = await call(w, "POST", `/api/runner/jobs/${JOB}/ack`, {
      auth: AUTH,
      body: {
        ok: true,
        kept: [
          {
            repo: ".",
            url: "https://githost.example/ann/site.git",
            result: "kept",
            ref: "ended/ann/20261216T052041Z",
            sha: "a".repeat(40),
          },
          {
            repo: "tools",
            url: "https://githost.example/githost/ann/tools.git",
            result: "nothing",
          },
          { repo: "plain", url: "not a url", result: "failed" },
          { repo: "bare", url: "https://githost.example/", result: "failed" },
        ],
      },
    });
    expect(r.status).toBe(200);
    const body = w.sent.find((s) => s.path === `/jobs/${JOB}/ack`)?.body;
    expect(Reflect.get(Object(body), "kept")).toEqual([
      {
        repo: ".",
        repository: "ann/site",
        ref: "ended/ann/20261216T052041Z",
        sha: "a".repeat(40),
      },
      { repo: "tools", repository: "githost/ann/tools", result: "nothing" },
      { repo: "plain", result: "failed" },
      { repo: "bare", result: "failed" },
    ]);
  });

  it("passes on the cause a runner names, where the causes table has it, with a state, a report and a job's answer", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === "/report"
          ? { status: 200, body: { stop: [], unknown: [] } }
          : s.path === "/sessions/s-1/state"
            ? { status: 204, body: null }
            : undefined,
    });
    const why =
      "its last turn failed: It hasn't answered since it was last started";
    await call(w, "POST", "/api/runner/sessions/s-1/state", {
      auth: AUTH,
      body: { state: "asleep", why, status: "waiting", cause: "unanswered" },
    });
    expect(w.sent.at(-1)).toMatchObject({
      path: "/sessions/s-1/state",
      body: { state: "asleep", why, cause: "unanswered" },
    });
    // A machine stopped under its turn: its cut, and its cause.
    await call(w, "POST", "/api/runner/sessions/s-1/state", {
      auth: AUTH,
      body: { state: "asleep", cause: "machine-stopped" },
    });
    expect(w.sent.at(-1)).toMatchObject({
      body: { cut: "machine-stopped", cause: "machine-stopped" },
    });
    // One the table doesn't have is no cause.
    await call(w, "POST", "/api/runner/sessions/s-1/state", {
      auth: AUTH,
      body: { state: "asleep", why, cause: "no-such-cause" },
    });
    expect(Reflect.get(Object(w.sent.at(-1)?.body), "cause")).toBeUndefined();
    await call(w, "POST", "/api/runner/report", {
      auth: AUTH,
      body: {
        sessions: [
          {
            session: "s-1",
            agent: "o/a",
            state: "ended",
            why: "its disk filled up",
            cause: "disk-full",
          },
        ],
        folders: [],
      },
    });
    expect(w.sent.at(-1)).toMatchObject({
      path: "/report",
      body: { sessions: [{ session: "s-1", cause: "disk-full" }] },
    });
  });

  it("refuses a report past its caps before the queue, and a session's state but running or asleep", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: (s) =>
        s.path === "/report"
          ? { status: 200, body: { stop: ["s-2"], unknown: [] } }
          : s.path === "/sessions/s-1/state"
            ? { status: 204, body: null }
            : undefined,
    });
    const many = Array.from({ length: 201 }, (_, i) => ({
      session: "s" + String(i),
      agent: "o/a",
      state: "running",
    }));
    expect(
      (
        await call(w, "POST", "/api/runner/report", {
          auth: AUTH,
          body: { sessions: many },
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await call(w, "POST", "/api/runner/report", {
          auth: AUTH,
          body: { sessions: [{ session: "s-1", agent: "o/a", state: "gone" }] },
        })
      ).status,
    ).toBe(422);
    expect(w.sent.filter((s) => s.to === "runner-queue")).toEqual([]);
    const r = await call(w, "POST", "/api/runner/report", {
      auth: AUTH,
      body: {
        sessions: [{ session: "s-1", agent: "o/a", state: "running" }],
        folders: [],
      },
    });
    expect(r.body).toEqual({ stop: ["s-2"], unknown: [] });
    expect(
      (
        await call(w, "POST", "/api/runner/sessions/s-1/state", {
          auth: AUTH,
          body: { state: "ended" },
        })
      ).status,
    ).toBe(422);
    const st = await call(w, "POST", "/api/runner/sessions/s-1/state", {
      auth: AUTH,
      body: { state: "asleep" },
    });
    expect(st.status).toBe(200);
    expect(w.sent.at(-1)).toMatchObject({
      to: "runner-queue",
      method: "PUT",
      path: "/sessions/s-1/state",
      body: { state: "asleep" },
    });
  });

  it("mints a session's token at its agent, on the runner's seal, and refuses one that ended", async () => {
    let refused: string | null = null;
    const w = fakeWorld({
      account: account((s) =>
        s.path === "/session/token?session=s-1"
          ? refused === null
            ? { status: 200, body: { token: "ghs_x", expiresAt: 3_600_500 } }
            : { status: 200, body: { refused } }
          : undefined,
      ),
      runnerQueue: (s) =>
        s.path === "/sessions/s-1/agent"
          ? { status: 200, body: { agentId: 2 ** 40 + 5 } }
          : undefined,
    });
    const r = await call(w, "POST", "/api/runner/sessions/s-1/token", {
      auth: AUTH,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ token: "ghs_x", expires_at: 3600 });
    expect(past(w.sent)).toEqual([
      ["runner-queue", "GET", "/sessions/s-1/agent", "Bearer " + SEAL],
      ["account", "GET", "/session/token?session=s-1", "Bearer " + SEAL],
    ]);
    refused = "ended";
    expect(
      (await call(w, "POST", "/api/runner/sessions/s-1/token", { auth: AUTH }))
        .status,
    ).toBe(409);
    refused = "no-session";
    expect(
      (await call(w, "POST", "/api/runner/sessions/s-1/token", { auth: AUTH }))
        .status,
    ).toBe(404);
    // A session not on this runner's queue: 404, and its agent is never asked.
    const n = w.sent.length;
    expect(
      (await call(w, "POST", "/api/runner/sessions/s-9/token", { auth: AUTH }))
        .status,
    ).toBe(404);
    expect(w.sent.slice(n).map((s) => s.to)).toEqual([
      "account",
      "runner-queue",
    ]);
  });

  it("appends a transcript at its end, refusing an append past 4 MiB before any call", async () => {
    let appended: Answer = { status: 200, body: { bytes: 3, final: false } };
    const w = fakeWorld({
      account: account((s) =>
        s.method === "POST" && s.path.startsWith("/transcripts/s-1?")
          ? appended
          : undefined,
      ),
      runnerQueue: (s) =>
        s.path === "/sessions/s-1/agent"
          ? { status: 200, body: { agentId: 2 ** 40 + 5 } }
          : undefined,
    });
    const path = "/api/runner/sessions/s-1/transcript";
    const r = await call(w, "PUT", path + "?offset=0", {
      auth: AUTH,
      raw: "a\n\n",
      headers: await stated("a\n\n"),
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ bytes: 3, final: false });
    expect(w.sent.at(-1)?.path).toBe("/transcripts/s-1?start=0");
    expect((await call(w, "PUT", path, { auth: AUTH, raw: "x" })).status).toBe(
      422,
    );
    const n = w.sent.length;
    const big = await call(w, "PUT", path + "?offset=0", {
      auth: AUTH,
      raw: "x".repeat(4 * 1024 * 1024 + 1),
    });
    expect(big.status).toBe(413);
    expect(w.sent.slice(n).map((s) => s.to)).toEqual(["account"]);
    appended = { status: 200, body: { have: 7 } };
    const behind = await call(w, "PUT", path + "?offset=3", {
      auth: AUTH,
      raw: "x",
      headers: await stated("x"),
    });
    expect(behind.status).toBe(409);
    expect(behind.body).toMatchObject({ have: 7 });
    appended = { status: 200, body: { refused: "closed" } };
    const closed = await call(w, "PUT", path + "?offset=7&final=1", {
      auth: AUTH,
      raw: "",
      headers: await stated(""),
    });
    expect(closed.status).toBe(409);
    expect(closed.body).toMatchObject({ final: true });
    expect(w.sent.at(-1)?.path).toBe("/transcripts/s-1?start=7&final=true");
  });

  it("keeps an append only when it's the one its sender hashed, and refuses one that states no hash", async () => {
    const w = fakeWorld({
      account: account((s) =>
        s.method === "POST" && s.path.startsWith("/transcripts/s-1?")
          ? { status: 200, body: { bytes: 3, final: false } }
          : undefined,
      ),
      runnerQueue: (s) =>
        s.path === "/sessions/s-1/agent"
          ? { status: 200, body: { agentId: 2 ** 40 + 5 } }
          : undefined,
    });
    const append = (raw: string, digest?: string) =>
      call(w, "PUT", "/api/runner/sessions/s-1/transcript?offset=0", {
        auth: AUTH,
        raw,
        ...(digest === undefined
          ? {}
          : { headers: { "Content-Digest": digest } }),
      });
    const kept = () =>
      w.sent.filter((s) => s.path.startsWith("/transcripts/")).length;
    // printf 'abc' | shasum -a 256
    const ABC =
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect((await append("abc", contentDigest(ABC))).status).toBe(200);
    const unstated = await append("abc");
    expect(unstated.status).toBe(400);
    expect(JSON.stringify(unstated.body)).toContain("Content-Digest");
    expect(kept()).toBe(1);
    const changed = await append("acb", contentDigest(ABC));
    expect(changed.status).toBe(422);
    // githostd sends a piece again by these words (runner.rs).
    expect(JSON.stringify(changed.body)).toContain("the body arrived changed");
    expect(JSON.stringify(changed.body)).toContain(ABC);
    expect((await append("abc", "sha-256=:nothing:")).status).toBe(400);
    expect(kept()).toBe(1);
  });

  it("says where its sessions find MCP, a host apart from the API's", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: () => ({
        status: 200,
        body: {
          runner: {
            runnerId: RUNNER,
            ownerId: OWNER,
            createdBy: ADDER,
            ownerType: "User",
            name: "box",
            kind: "local",
            capacity: 2,
            agentId: null,
          },
          sessions: [],
          openJobs: 0,
          workflowRepos: [],
        },
      }),
    });
    const r = await call(w, "GET", "/api/runner", { auth: AUTH });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      mcp_url: "http://mcp.localhost:7800/mcp",
      open_jobs: 0,
    });
  });

  it("says since when a container's agent shouldn't be running, asked at the agent with the runner's seal", async () => {
    const ends = {
      revokedAt: null,
      retiredAt: null,
      stoppedAt: 4,
      spentAt: 5,
      remoteControl: false,
      remoteControlBy: null,
    };
    const w = fakeWorld({
      account: account((s) =>
        s.path === "/session/ends" ? { status: 200, body: ends } : undefined,
      ),
      runnerQueue: () => ({
        status: 200,
        body: {
          runner: {
            runnerId: RUNNER,
            ownerId: OWNER,
            createdBy: ADDER,
            ownerType: "User",
            name: "ann",
            kind: "container",
            capacity: 1,
            agentId: 2 ** 40 + 5,
          },
          sessions: [],
          openJobs: 0,
          workflowRepos: [],
        },
      }),
    });
    const r = await call(w, "GET", "/api/runner", { auth: AUTH });
    expect(r.body).toMatchObject({
      ends: { revoked_at: null, retired_at: null, stopped_at: 4, spent_at: 5 },
    });
    expect(past(w.sent).at(-1)).toEqual([
      "account",
      "GET",
      "/session/ends",
      "Bearer " + SEAL,
    ]);
  });

  it("passes on why a session sleeps, and not why one runs", async () => {
    const w = fakeWorld({
      account: account(),
      runnerQueue: () => ({ status: 204, body: null }),
    });
    for (const state of ["asleep", "running"])
      await call(w, "POST", "/api/runner/sessions/s-1/state", {
        auth: AUTH,
        body: { state, why: "API Error: 400" },
      });
    expect(
      w.sent.filter((s) => s.to === "runner-queue").map((s) => s.body),
    ).toEqual([
      { state: "asleep", why: "API Error: 400" },
      { state: "running" },
    ]);
  });

  it("answers 404 for a path or method the protocol doesn't serve", async () => {
    const w = fakeWorld({ account: account() });
    for (const [m, p] of [
      ["PUT", "/api/runner"],
      ["GET", "/api/runner/jobs/take"],
      ["POST", "/api/runner/nope"],
    ] as const)
      expect((await call(w, m, p, { auth: AUTH })).status).toBe(404);
  });
});

describe("a computer removing itself", () => {
  /** An Account that verifies CREDENTIAL and lets it leave once, as auth's revoke does. */
  function leaving() {
    let left = false;
    const refused = {
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    };
    return (s: Sent): Answer | undefined => {
      if (s.path !== "/runner/verify" && s.path !== "/runner/leave")
        return undefined;
      if (s.authorization !== AUTH || left) return refused;
      if (s.path === "/runner/verify")
        return {
          status: 200,
          body: {
            seal: SEAL,
            runner: RUNNER,
            ownerId: OWNER,
            createdBy: ADDER,
          },
        };
      left = true;
      return { status: 204, body: null };
    };
  }

  it("answers 204 after auth's leave on its credential and its queue's revoke on its seal, then 401", async () => {
    const w = fakeWorld({
      account: leaving(),
      runnerQueue: (s) =>
        s.path === "/revoke" ? { status: 204, body: null } : undefined,
    });
    const r = await call(w, "DELETE", "/api/runner", { auth: AUTH });
    expect(r.status).toBe(204);
    expect(
      w.sent.map((s) => [s.to, s.method, s.path, s.name, s.authorization]),
    ).toEqual([
      ["account", "POST", "/runner/verify", "a" + String(OWNER), AUTH],
      ["account", "POST", "/runner/leave", "a" + String(OWNER), AUTH],
      ["runner-queue", "POST", "/revoke", "r" + RUNNER, "Bearer " + SEAL],
    ]);
    expect(w.verify.keys).toEqual([]);
    const again = await call(w, "DELETE", "/api/runner", { auth: AUTH });
    expect(again.status).toBe(401);
    expect(again.body).toEqual({ error: "bad runner credential" });
    expect(w.verify.keys.length).toBe(1);
    expect(w.sent.filter((s) => s.path === "/revoke")).toHaveLength(1);
  });

  it("reads no runner id from the request: the queue revoked is the one verify named", async () => {
    const w = fakeWorld({
      account: leaving(),
      runnerQueue: (s) =>
        s.path === "/revoke" ? { status: 204, body: null } : undefined,
    });
    const r = await call(w, "DELETE", "/api/runner", {
      auth: AUTH,
      body: { id: "rn-2", runner: "rn-2" },
    });
    expect(r.status).toBe(204);
    expect(
      w.sent.filter((s) => s.to === "runner-queue").map((s) => s.name),
    ).toEqual(["r" + RUNNER]);
    expect(w.sent.find((s) => s.path === "/runner/leave")?.body).toBeNull();
  });

  it("refuses a credential auth refuses, charging the address and revoking nothing", async () => {
    const w = fakeWorld({ account: leaving() });
    const off = Credential.mint("n", OWNER);
    const r = await call(w, "DELETE", "/api/runner", { auth: "Bearer " + off });
    expect(r.status).toBe(401);
    expect(w.verify.keys.length).toBe(1);
    expect(w.sent.filter((s) => s.path === "/runner/leave")).toEqual([]);
    expect(w.sent.filter((s) => s.to === "runner-queue")).toEqual([]);
  });

  it("charges the address and revokes no queue when auth refuses the leave itself", async () => {
    const w = fakeWorld({
      account: (s) =>
        s.path === "/runner/leave"
          ? {
              status: 401,
              body: { type: "bad_credentials", message: "Bad credentials" },
            }
          : account()(s),
    });
    const r = await call(w, "DELETE", "/api/runner", { auth: AUTH });
    expect(r.status).toBe(401);
    expect(w.verify.keys.length).toBe(1);
    expect(w.sent.filter((s) => s.to === "runner-queue")).toEqual([]);
  });

  it("answers 404 for an engine's claim: a container is its agent's", async () => {
    const w = fakeWorld({ account: leaving() });
    const r = await call(w, "DELETE", "/api/runner", {
      auth: "Bearer v1.claim",
      headers: { "x-githost-owner": String(OWNER) },
    });
    expect(r.status).toBe(404);
    expect(w.sent).toEqual([]);
  });
});

describe("a computer asking which githost-runner it may update to (githost#1182)", () => {
  const ASKS = { version: "0.9.13", target: "aarch64-apple-darwin.tar.gz" };
  const OFFER = { version: "0.9.14", sum: "0a".repeat(32) };
  const answering = (next: Answer) =>
    fakeWorld({
      account: account((s) =>
        s.path === "/runner/next-version" ? next : undefined,
      ),
    });
  const ask = (w: FakeWorld, body: object = ASKS) =>
    call(w, "POST", "/api/runner/next-version", { auth: AUTH, body });

  it("asks auth at its owner on its own credential, and passes on what it's told", async () => {
    const w = answering({ status: 200, body: OFFER });
    const r = await ask(w);
    expect([r.status, r.body]).toEqual([200, OFFER]);
    expect(w.sent.map((s) => [s.path, s.name, s.authorization])).toEqual([
      ["/runner/verify", "a" + String(OWNER), AUTH],
      ["/runner/next-version", "a" + String(OWNER), AUTH],
    ]);
    expect(w.sent.at(-1)?.body).toEqual(ASKS);
    expect((await ask(answering({ status: 204, body: null }))).status).toBe(
      204,
    );
  });

  it("leaves what else is in the body to auth, which refuses it", async () => {
    const w = answering({
      status: 422,
      body: { type: "invalid", message: "and nothing else" },
    });
    const more = { ...ASKS, runner: "rn-2" };
    expect((await ask(w, more)).status).toBe(422);
    expect(w.sent.at(-1)?.body).toEqual(more);
    expect(w.verify.keys).toEqual([]);
  });

  it("charges the address where auth refuses the credential", async () => {
    const w = answering({
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    });
    expect((await ask(w)).status).toBe(401);
    expect(w.verify.keys.length).toBe(1);
  });

  it("answers 404 for an engine's claim: a container is replaced, never updated", async () => {
    const w = answering({ status: 200, body: OFFER });
    const r = await call(w, "POST", "/api/runner/next-version", {
      auth: "Bearer v1.claim",
      headers: { "x-githost-owner": String(OWNER) },
      body: ASKS,
    });
    expect(r.status).toBe(404);
    expect(w.sent).toEqual([]);
  });
});

describe("what a person's codespace is opened on", () => {
  const opened = async (body: unknown, status = 200) => {
    const w = fakeWorld({
      account: account((s) =>
        s.path === "/codespaces/opened" ? { status, body } : undefined,
      ),
    });
    const r = await call(w, "GET", "/api/runner/codespace", { auth: AUTH });
    // Its person's Account, then the repository's name, and no more.
    expect(past(w.sent).slice(0, 1)).toEqual([
      ["account", "POST", "/codespaces/opened", "Bearer " + SEAL],
    ]);
    expect(past(w.sent).length).toBeLessThanOrEqual(2);
    return r;
  };
  const git = { name: "Mara", email: "7+mara@noreply.githost.example" };
  const said = {
    name: "harbor",
    page: "https://githost.example/codespaces/harbor-1x",
    login: "mara",
    git,
    refused: null,
    devcontainer: null,
  };

  it("names its repository, and says when that's gone", async () => {
    const fullName: unknown = expect.stringMatching(/^[^/]+\/[^/]+$/);
    const anyString: unknown = expect.any(String);
    const r = await opened({ ...said, on: { repoId: 501, ref: "weeks" } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      codespace: {
        ...said,
        repository: {
          name: fullName,
          ref: "weeks",
        },
      },
    });
    const gone = await opened({ ...said, on: { repoId: 9_999, ref: "main" } });
    expect(gone.body).toMatchObject({
      codespace: { repository: null, refused: anyString },
    });
    const none = await opened({ ...said, on: null });
    expect(none.body).toEqual({ codespace: { ...said, repository: null } });
  });

  it("is a 404 for any other runner", async () => {
    const r = await opened({ type: "not-found", message: "Not Found" }, 404);
    expect(r.status).toBe(404);
  });
});
