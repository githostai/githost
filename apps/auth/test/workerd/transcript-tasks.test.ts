// What an agent's subagents are on (githost/githost#884): told from its conversation as it comes, said to whoever
// reads that, and never for one that has ended.
import { reads } from "@githost/directory/d1";
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import type * as Session from "../../src/session/session.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as TasksSql from "../../src/transcript/transcript-tasks-sql.ts";
import * as Transcript from "../../src/transcript/transcript.ts";
import * as SubagentsSql from "../../src/transcript/transcript-subagents-sql.ts";
import * as TranscriptOps from "../../src/transcript/transcript-ops.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  makeWorld,
  principalSeal,
  runnerSeal,
  setChain,
  setMembers,
  storeRunner,
} from "./replay.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";
import { turnId } from "../../../../packages/lib/test/turn-id.ts";

const AGENT = ACCOUNTS.agent;
const REF = { accountId: AGENT, session: "s1" };
const START = Date.now() - 60_000;

const stub = () =>
  env.AccountDomain.getByName(Account.objectName({ accountId: AGENT }));

function inAgent<R>(run: (context: Account.Context) => R): Promise<R> {
  return runInDurableObject(stub(), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    return run(context);
  });
}

/** The agent's session on the person's runner r1, running since `START`. */
function seedSession(context: Account.Context): void {
  const ref = { accountId: AGENT, id: "s1" };
  SessionSql.insert(
    context.sql,
    {
      ...ref,
      runner: "r1",
      runnerOwnerId: ACCOUNTS.person,
      startedBy: ACCOUNTS.person,
      goal: null,
      message: null,
      renews: null,
      resumes: null,
      metered: false,
      place: "computer",
    },
    START,
  );
  SessionSql.move(context.sql, ref, "running", START, {});
}

const line = (type: string, seconds: number, rest: object): string =>
  JSON.stringify({
    type,
    timestamp: new Date(START + seconds * 1000).toISOString(),
    ...rest,
  }) + "\n";
const uses = (at: number, id: string, name: string, input: object): string =>
  line("assistant", at, {
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
const starts = (at: number, id: string, description: string): string =>
  uses(at, id, "Agent", { description, prompt: "All of it, at length." });
const answers = (at: number, id: string, text: string): string =>
  line("user", at, {
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content: [{ type: "text", text }],
        },
      ],
    },
  });
const launched = (at: number, id: string, task: string): string =>
  answers(
    at,
    id,
    `Async agent launched successfully.\nagentId: ${task} (internal ID)\nThe agent is working in the background.`,
  );
const over = (id: string, status: string | null): string =>
  `<task-notification>\n<task-id>t</task-id>\n<tool-use-id>${id}</tool-use-id>\n` +
  (status === null ? "" : `<status>${status}</status>\n`) +
  "<summary>Agent finished</summary>\n</task-notification>";

let to = 0;
async function write(text: string): Promise<void> {
  const response = await stub().fetch(
    `https://auth/transcripts/s1?start=${String(to)}`,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await runnerSeal("r1", "person")),
      },
      body: text,
    },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  to += new TextEncoder().encode(text).length;
}

async function tasks(
  as: "person" | "agent" | "admin" = "person",
  token: "session" | "fine-grained" = "session",
): Promise<Session.Tasks | null> {
  const response = await stub().fetch("https://auth/session/list", {
    headers: { Authorization: "Bearer " + (await principalSeal(as, token)) },
  });
  expect(response.status).toBe(200);
  return (await response.json<Session.List>()).tasks;
}
const words = async (): Promise<readonly string[]> =>
  ((await tasks())?.longest ?? []).map((t) => t.words);
const kept = (): Promise<number> =>
  inAgent((c) => TasksSql.selectAll(c.sql, REF).length);

async function turnEnds(more: object = {}): Promise<void> {
  const response = await stub().fetch("https://auth/session/usage", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + (await principalSeal("agent", "session")),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      session: "s1",
      turns: [
        {
          turn: turnId(crypto.randomUUID()),
          state: "idle",
          at: Date.now(),
          usage: [],
          ...more,
        },
      ],
    }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

describe("an agent's subagents at work", () => {
  beforeEach(async () => {
    to = 0;
    await makeWorld(SESSION_FIXTURES.start);
    await storeRunner("person", false);
    await inAgent((c) => {
      seedSession(c);
    });
  });

  it("are said from the call that starts each until its answer, the longest first", async () => {
    expect(await tasks()).toBeNull();
    await write(starts(1, "c1", "Try the\n wikis page"));
    await write(starts(2, "c2", "Try the issues page"));
    expect(await tasks()).toEqual({
      count: 2,
      longest: [
        { callId: "c1", words: "Try the wikis page", at: START + 1000 },
        { callId: "c2", words: "Try the issues page", at: START + 2000 },
      ],
    });
    await write(answers(3, "c1", "It works."));
    expect(await words()).toEqual(["Try the issues page"]);
    // Whole in one append, or a tool that starts none: nothing to say.
    await write(starts(4, "c3", "Quick") + answers(5, "c3", "Done."));
    await write(uses(6, "c4", "Bash", { description: "Run the tests" }));
    await write(answers(7, "c2", "It works too."));
    expect(await tasks()).toBeNull();
    expect(await kept()).toBe(0);
  });

  it("in the background, go on past the answer to Claude Code's word that one is over", async () => {
    await write(
      starts(1, "c1", "One") +
        starts(1, "c2", "Two") +
        starts(1, "c3", "Three"),
    );
    await write(
      launched(2, "c1", "a1") +
        launched(2, "c2", "a2") +
        launched(2, "c3", "a3"),
    );
    expect(await words()).toEqual(["One", "Two", "Three"]);
    // How one is going isn't its end.
    await write(line("user", 3, { message: { content: over("c1", null) } }));
    expect(await words()).toHaveLength(3);
    await write(
      line("user", 4, { message: { content: over("c1", "completed") } }),
    );
    // Told in the middle of a turn.
    await write(
      line("attachment", 5, {
        attachment: { type: "queued_command", prompt: over("c2", "failed") },
      }),
    );
    expect(await words()).toEqual(["Three"]);
    // Stopped by the agent.
    await write(uses(6, "c9", "TaskStop", { task_id: "a3" }));
    expect(await tasks()).toBeNull();
  });

  it("are over once a turn ends with none running, or what one did has come", async () => {
    await write(starts(1, "c1", "One") + starts(1, "c2", "Two"));
    await turnEnds({ waits: "started", started: { count: 2, kind: "helper" } });
    expect(await words()).toEqual(["One", "Two"]);
    // Even where its session has as many as githost keeps.
    await inAgent((c) => {
      for (let i = 0; i < Transcript.MAX_SUBAGENTS; i++)
        SubagentsSql.put(
          c.sql,
          REF,
          "other_" + String(i),
          { objectKey: "k" + String(i), state: "finished", bytes: 1 },
          Date.now(),
        );
    });
    await stub().fetch(
      "https://auth/transcripts/s1/subagents/c1?state=finished",
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + (await runnerSeal("r1", "person")),
        },
        body: line("assistant", 3, { message: { content: "Done." } }),
      },
    );
    expect(await words()).toEqual(["Two"]);
    // Only a command still runs.
    await turnEnds({
      waits: "started",
      started: { count: 1, kind: "command" },
    });
    expect(await kept()).toBe(0);
    await write(starts(4, "c5", "Five"));
    await turnEnds();
    expect(await kept()).toBe(0);
  });

  it("are over with the process that ran them, and with their session", async () => {
    await write(starts(1, "c1", "One"));
    await inAgent((c) => {
      c.sql.exec("UPDATE Session SET state = 'asleep'");
    });
    expect(await tasks()).toBeNull();
    await inAgent((c) => {
      c.sql.exec("UPDATE Session SET state = 'running', since = ?", Date.now());
    });
    expect(await tasks()).toBeNull();
    await inAgent((c) => {
      TranscriptOps.sessionEnded(c, "s1", Date.now());
    });
    expect(await kept()).toBe(0);
  });

  it("are told only to whoever reads its conversation", async () => {
    await write(starts(1, "c1", "One"));
    expect(await tasks("agent")).toMatchObject({ count: 1 });
    expect(await tasks("person", "fine-grained")).toBeNull();
    await setChain("agent", ["admin", "person"]);
    await setMembers("person", [], ["admin"]);
    expect(await tasks("admin")).toMatchObject({ count: 1 });
    // Above it only since after the conversation began: a helper started later is in that one all the same.
    await inAgent((c) => {
      c.sql.exec(
        "INSERT INTO ChainSince (accountId, since) VALUES (?, ?)",
        AGENT,
        JSON.stringify([
          [ACCOUNTS.admin, START + 5000],
          [ACCOUNTS.person, 0],
        ]),
      );
    });
    await write(starts(10, "c2", "Two"));
    expect(await tasks("admin")).toBeNull();
    expect(await tasks()).toMatchObject({ count: 2 });
  });

  it("cost an append a row or so each", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => "c" + String(i));
    const rows = await countRowsAt("agent");
    for (const text of [
      ids.map((id) => starts(1, id, "Page " + id)),
      ids.map((id) => launched(2, id, "a" + id)),
      ids.map((id) =>
        line("user", 3, { message: { content: over(id, "completed") } }),
      ),
    ]) {
      await write(text.join(""));
      expectWithinRoute("POST /transcripts/:session", rows(), ids.length);
    }
    expect(await kept()).toBe(0);
    // Left behind and ended by a turn.
    await write(ids.map((id) => starts(4, id, "Page " + id)).join(""));
    rows();
    await turnEnds();
    expectWithinRoute("POST /session/usage", rows(), ids.length);
    expect(await kept()).toBe(0);
  });

  it("name five and count the rest, and are held to fifty", async () => {
    let text = "";
    for (let i = 0; i < 120; i++)
      text += starts(1 + i / 10, "c" + String(i), "Page " + String(i));
    await write(text);
    const now = await tasks();
    expect(now?.count).toBe(50);
    expect(now?.longest.map((t) => t.words)).toEqual(
      [0, 1, 2, 3, 4].map((n) => "Page " + String(n)),
    );
  });
});
