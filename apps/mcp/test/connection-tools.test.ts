// A person's connection is its person (githost#583): it calls the tools they'd use, an agent's
// own session's are unknown to it, and what it's told reads as said to a person.
import { describe, expect, it } from "vitest";
import {
  ALL_TOOLS,
  CONNECTOR_TOOLS,
  PLUGIN_TOOLS,
  SUPERVISOR_TOOLS,
  VIEW_TOOLS,
} from "../src/tools/tools.ts";
import { fakeWorld } from "./fakes.ts";
import { at, callTool, isRecord } from "./rpc.ts";

const properties = (t: (typeof ALL_TOOLS)[number]): readonly string[] => {
  const p = t.inputSchema["properties"];
  return isRecord(p) ? Object.keys(p) : [];
};

describe("what a person's connection can call", () => {
  it("is what its person does: a supervisor's tools included, and only an agent's own session's left out", async () => {
    const its = new Set(
      [...CONNECTOR_TOOLS, ...VIEW_TOOLS, ...PLUGIN_TOOLS].map((t) => t.name),
    );
    for (const name of [
      "set_access",
      "fund",
      "set_budget",
      "retire_agent",
      "unsuspend_agent",
      "commit_files",
      "open_pull_request",
      "save_wiki_page",
      "project_add_item",
    ])
      expect(its.has(name), name).toBe(true);
    const others = ALL_TOOLS.filter((t) => !its.has(t.name));
    expect(others.map((t) => t.name).toSorted()).toEqual(
      [
        "append_picture",
        "append_subagent",
        "append_transcript",
        "ask_for_key",
        "begin_session",
        "come_back",
        "compare",
        "delete_repository",
        "end_session",
        "goal_done",
        "keep_timers",
        "carry_question",
        "list_tree",
        "log",
        "read_file",
        "recheck_deliveries",
        "report_usage",
        "remove_status",
        "status",
        "status_since",
        "turn_end",
        "turn_rest",
      ].toSorted(),
    );
    const w = fakeWorld();
    for (const t of others) {
      const r = await callTool(w, w.accounts.connector.token, t.name, {});
      expect(at(r.body, "error", "code"), t.name).toBe(-32602);
    }
    expect(w.repoCalls()).toEqual([]);
  });

  it("starts an agent with everything an agent's start_agent takes", () => {
    const own = CONNECTOR_TOOLS.find((t) => t.name === "start_agent");
    const agents = SUPERVISOR_TOOLS.find((t) => t.name === "start_agent");
    if (own === undefined || agents === undefined) throw new Error("gone");
    expect(properties(own)).toEqual(properties(agents));
  });

  it("keeps its tool list a size a chat reads whole", () => {
    const listed = JSON.stringify(
      CONNECTOR_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    );
    console.log(
      "connector tools:",
      CONNECTOR_TOOLS.length,
      "listed in",
      listed.length,
      "bytes",
    );
    // 93 KB as the agents describe them; 52 KB cut to what a chat needs (githost#583).
    // 500 more for what create_repository starts a repository with (githost#767): four choices
    // people make in GitHub's form, each in a few words.
    // 900 more for reading what an agent asks to do (githost#841).
    // 700 more for trying a mod (githost#880), which somebody asks for in a chat before it's committed there.
    // 100 more for the branch an approval is for (githost#971), which approving needs.
    // 1,900 more for images in an issue, a pull request and an edit as in a comment (githost#980): a person's
    // own Claude Code writes those on this connection, and an image it couldn't give was posted broken.
    // 200 more for whom to ask to look at a pull request as it's opened (githost#1016): it was a second call.
    // 200 more for waiting until a commit is live (githost#1138): two fields of `watch`, in a few words.
    // 500 more for finding a word in an agent's conversation, and opening a row, a moment or what a subagent did
    // (githost#402): the whole log was the only way to read it, which no chat could hold.
    // 200 more for who can get into a repository (githost#1196): nothing here could say, and a person asks it in a chat.
    expect(listed.length).toBeLessThan(58_200);
  });
});

describe("what a person's connection says of stopping, in their words", () => {
  const at0 = Date.now() - 3 * 60_000;
  const stopped = {
    stopped: { by: "mona", at: at0, why: "Enough" },
    session: { id: "0123456789abcdef0123", state: "stopping" },
  };

  it("says Stopped, that only they start it again, and on which page", async () => {
    const w = fakeWorld({
      account: (s) =>
        s.path === "/stop" && s.method === "PUT"
          ? { status: 200, body: stopped }
          : { status: 404, body: { type: "not-found", message: "no" } },
    });
    const r = await callTool(w, w.accounts.connector.token, "suspend_agent", {
      agent: "scout",
      reason: "Enough",
    });
    const text = String(at(r.body, "result", "content", 0, "text"));
    expect(text).toMatch(
      /^Stopped\. scout can change nothing on githost until you start it again, here or from its page: \S+\/agents\/mona\/scout/,
    );
    expect(text).toContain("What it was doing ends shortly.");
    // The words before the data, which keeps the wire's names.
    expect(text.split("\n{")[0]).not.toMatch(/suspend|runner/i);
  });

  it("says what time it is beside an answer that holds a time, and to nobody but a person", async () => {
    const answer = async (token: string, held: object): Promise<unknown[]> => {
      const w = fakeWorld({ account: () => ({ status: 200, body: held }) });
      const r = await callTool(
        w,
        token === "person"
          ? w.accounts.connector.token
          : w.accounts.agent.token,
        "suspend_agent",
        { agent: "scout", reason: "Enough" },
      );
      const content = at(r.body, "result", "content");
      return Array.isArray(content)
        ? content.map((c: unknown) => at(c, "text"))
        : [];
    };
    const [, now] = await answer("person", stopped);
    expect(String(now)).toMatch(
      /^It's \d{4}-\d\d-\d\dT\S+Z now\. .*how long ago/,
    );
    expect(await answer("agent", stopped)).toHaveLength(1);
  });

  it("answers a start of a stopped one with who stopped it, when, and the page, not a status", async () => {
    const w = fakeWorld({
      account: (s) =>
        s.path === "/session" && s.method === "POST"
          ? {
              status: 409,
              body: {
                type: "suspended",
                message:
                  "Suspended by mona at " +
                  new Date(at0).toISOString() +
                  ": lift it first, then start it",
              },
            }
          : { status: 404, body: { type: "not-found", message: "no" } },
    });
    const r = await callTool(w, w.accounts.connector.token, "start_agent", {
      agent: "scout",
    });
    expect(at(r.body, "result", "isError")).toBe(true);
    const text = String(at(r.body, "result", "content", 0, "text"));
    expect(text).toMatch(
      /^You stopped scout 3 minutes ago\. To start it again, lift the stop \(`unsuspend_agent`\) and then start it, or press Start it again on its page: \S+\/agents\/mona\/scout\n/,
    );
    expect(text).not.toMatch(/409|Z:/);
  });

  it("says where an agent it started went, and when that computer is off, where else it could go", async () => {
    const started = async (state: string, more: object): Promise<string> => {
      const w = fakeWorld({
        account: (s) =>
          s.path === "/session" && s.method === "POST"
            ? {
                status: 201,
                body: {
                  id: "s1",
                  state,
                  runner: "r1",
                  place: "githost",
                  resumes: null,
                  pending: [],
                  ...more,
                },
              }
            : { status: 404, body: { type: "not-found", message: "no" } },
      });
      const r = await callTool(w, w.accounts.connector.token, "start_agent", {
        agent: "scout",
      });
      expect(at(r.body, "result", "structuredContent")).not.toHaveProperty(
        "place",
      );
      const text =
        String(at(r.body, "result", "content", 0, "text")).split("\n{")[0] ??
        "";
      expect(at(r.body, "result", "structuredContent", "says")).toBe(text);
      return text;
    };
    expect(
      await started("running", {
        on: { kind: "githost", name: null, others: [] },
      }),
    ).toMatch(
      /^Started \S+\. It's in githost's own container, on the Claude credential they keep there\.$/,
    );
    expect(
      await started("running", {
        on: { kind: "computer", name: "studio", others: [] },
      }),
    ).toMatch(/It's on the computer studio, as the Claude signed in there\.$/);
    expect(
      await started("starting", {
        waits: "offline",
        on: { kind: "codespace", name: "harbor", others: [] },
      }),
    ).toMatch(/Tell them: "Waking harbor\. It starts by itself then\."$/);
    const waiting = await started("starting", {
      waits: "offline",
      on: {
        kind: "computer",
        name: "studio",
        others: [{ kind: "codespace", name: "harbor" }],
      },
    });
    expect(waiting).toMatch(/waits until it's back, however long that takes/);
    expect(waiting).not.toContain("ten minutes");
    expect(waiting).toMatch(
      /Tell them: "Waiting for studio to come back\. The agent starts by itself then, even days from now, and is told when it was asked\." Ask whether to wait or start it somewhere else now: their codespace harbor, or githost's own container/,
    );
    expect(waiting).toContain("an API key there is billed");
    expect(waiting).toMatch(/`cancel_session` first.*same goal and message/);
    const signIn = await started("starting", {
      waits: "sign-in",
      on: {
        kind: "codespace",
        name: "harbor",
        others: [{ kind: "codespace", name: "cove" }],
      },
    });
    expect(signIn).toContain(
      "Claude needs you to sign in, in harbor's terminal.",
    );
    expect(signIn).toContain("their codespace cove");
    // Where nobody is signed in to Claude, or that isn't known until it's up, the first answer says where to.
    const theirs = (signedIn: boolean | null, asleep: boolean) => ({
      on: {
        kind: "codespace",
        name: "harbor",
        codespace: { name: "harbor-1-x2", asleep, signedIn },
        others: [],
      },
    });
    const page = "/codespaces/harbor-1-x2";
    for (const [more, asleep] of [
      [{ waits: "offline" }, true],
      [{}, true],
      [{}, false],
      [{ waits: "sign-in" }, false],
    ] as const) {
      const none = await started("starting", {
        ...more,
        ...theirs(false, asleep),
      });
      expect(none).toContain("waits until they sign in there");
      expect(none).toContain(
        "Claude needs you to sign in, in harbor's terminal.",
      );
      expect(none).toContain(page);
      expect(none).not.toContain("ten minutes");
    }
    for (const last of [true, null]) {
      const waking = await started("starting", {
        waits: "offline",
        ...theirs(last, true),
      });
      expect(waking).toContain("Waking harbor. It starts by itself then.");
      expect(waking).toContain("only once it's up");
      expect(waking).toContain(page);
    }
    // Up, and it has never said: a new one, likely.
    const unsaid = await started("starting", theirs(null, false));
    expect(unsaid).toContain("starting in their codespace harbor");
    expect(unsaid).toContain(page);
    expect(unsaid).not.toMatch(/Waking|as the Claude signed in there/);
    // Full too, it says what they have to do and not only that it's full.
    expect(
      await started("starting", { waits: "full", ...theirs(false, false) }),
    ).toContain("Claude needs you to sign in, in harbor's terminal.");
    expect(await started("starting", theirs(true, false))).toContain(
      "as the Claude signed in there",
    );
    // They may have chosen their codespaces and nowhere else.
    expect(signIn).not.toContain("githost's own container");
    expect(signIn).not.toContain("as the Claude signed in there");
    expect(
      await started("starting", {
        waits: "not-standing-by",
        on: { kind: "codespace", name: "harbor", others: [] },
      }),
    ).toMatch(
      /press Let agents work here on its page\. It starts by itself then\."$/,
    );
    expect(
      await started("starting", {
        waits: "stopped",
        on: { kind: "codespace", name: "harbor", others: [] },
      }),
    ).toMatch(
      /Tell them: "harbor was put to sleep, so it waits for you there\./,
    );
  });

  it("keeps an agent to their codespaces when they say so once, and says when it couldn't", async () => {
    const start = async (
      runner: string,
      placed: number,
    ): Promise<{ text: string; kept: unknown[] }> => {
      const kept: unknown[] = [];
      const w = fakeWorld({
        account: (s) => {
          if (s.path === "/session" && s.method === "POST")
            return {
              status: 202,
              body: {
                id: "s1",
                state: "starting",
                runner: "r1",
                resumes: null,
                pending: [],
                on: { kind: "codespace", name: "harbor", others: [] },
              },
            };
          if (s.path.startsWith("/places/") && s.method === "PUT") {
            kept.push(s.body);
            return { status: placed, body: { type: "no", message: "no" } };
          }
          return { status: 404, body: { type: "not-found", message: "no" } };
        },
      });
      const r = await callTool(w, w.accounts.connector.token, "start_agent", {
        agent: "scout",
        runner,
      });
      return {
        text: String(at(r.body, "result", "content", 0, "text")),
        kept,
      };
    };
    const once = await start("codespaces", 200);
    expect(once.kept).toEqual([{ place: "codespaces", runner: null }]);
    expect(once.text).toContain("It's in their codespace harbor");
    expect(once.text).toContain("kept to their codespaces from now on");
    expect((await start("codespaces", 403)).text).toContain(
      "couldn't be kept for its next ones",
    );
    // One codespace by name is for that start alone.
    expect((await start("harbor", 200)).kept).toEqual([]);
  });
});
