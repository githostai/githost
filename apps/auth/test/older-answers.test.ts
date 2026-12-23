// What each client answers when the object it asked is still on the version before this one, as some are for
// a few minutes after a deploy: a field that version didn't send is filled in where the answer is read, so no
// page or tool meets it missing.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AccountAccess } from "../src/client.ts";
import * as ClaudeClient from "../src/claude/claude-client.ts";
import * as CodespaceClient from "../src/codespace/codespace-client.ts";
import * as GoalClient from "../src/goal/goal-client.ts";
import * as MachineClient from "../src/machine/machine-client.ts";
import * as PageClient from "../src/page/page-client.ts";
import * as RunnerClient from "../src/runner/runner-client.ts";
import * as SessionClient from "../src/session/session-client.ts";

/** An Account that answers every call with `answer`. */
const answering = (answer: unknown): AccountAccess => ({
  AccountDomain: {
    getByName: () => ({
      fetch: () => {
        const res = Response.json(answer);
        return Promise.resolve({
          ok: res.ok,
          status: res.status,
          headers: res.headers,
          json: <T>() => res.json() as Promise<T>,
          text: () => res.text(),
        });
      },
    }),
  },
  token: undefined,
});
const ref = { accountId: 1 };
/** A page part its viewer may not read. */
const closed = { refused: 403 };
/** A goal and a codespace as deploy 57 sent them, cut to what's asked about here. */
const goal = { goal: { sentence: "Build it", started: true }, met: null };
const codespace = { name: "wren", signedIn: true, save: null };

void describe("an Account on the version before", () => {
  void it("has its goal's reading not known", async () => {
    const read = await GoalClient.getGoal(answering(goal), ref);
    assert.deepEqual(read.goal, { ...goal.goal, heard: null });
    const page = await PageClient.getPage(
      answering({ goal: { value: goal }, sessions: closed }),
      ref,
      {
        sessions: 1,
        ledger: 1,
        tokens: false,
        spentSince: null,
      },
    );
    assert.deepEqual(page.goal, {
      value: { ...goal, goal: { ...goal.goal, heard: null } },
    });
  });

  void it("keeps what this version sends, no goal and a refusal included", async () => {
    const heard = { ...goal, goal: { ...goal.goal, heard: { at: 5 } } };
    assert.deepEqual(await GoalClient.getGoal(answering(heard), ref), heard);
    const none = { goal: null, met: null };
    assert.deepEqual(await GoalClient.getGoal(answering(none), ref), none);
    const refused = { goal: closed, sessions: closed };
    assert.deepEqual(
      await PageClient.getPage(answering(refused), ref, {
        sessions: 1,
        ledger: 1,
        tokens: false,
        spentSince: null,
      }),
      refused,
    );
  });

  void it("has an agent work where its goal is", async () => {
    const start = { personId: 1, chain: [], repo: "mona/site" };
    assert.deepEqual(await SessionClient.getStartOf(answering(start), ref), {
      ...start,
      worksFor: "mona/site",
    });
    const done = { ...start, repo: null, worksFor: "mona/site" };
    assert.deepEqual(
      await SessionClient.getStartOf(answering(done), ref),
      done,
    );
    const none = { ...start, worksFor: null };
    assert.deepEqual(
      await SessionClient.getStartOf(answering(none), ref),
      none,
    );
  });

  void it("gives a start its secrets by where its goal is", async () => {
    const start = { agentId: 7, repo: "mona/site" };
    const whole = { ...start, worksFor: "mona/site" };
    assert.deepEqual(
      await RunnerClient.startSecrets(answering(start), ref),
      whole,
    );
    const secrets = (answer: unknown) =>
      CodespaceClient.agentSecrets(answering({ start: answer }), ref, "wren", {
        agentId: 7,
        session: "one",
      });
    assert.deepEqual(await secrets(start), whole);
    assert.equal(await secrets(null), null);
  });

  void it("lets an agent call Claude as the version before did", async () => {
    const may = { may: true, ownerId: 1, agentId: 7 };
    assert.deepEqual(await ClaudeClient.spend(answering(may), ref), {
      ...may,
      ownerType: "User",
    });
    const org = { ...may, ownerType: "Organization" };
    assert.deepEqual(await ClaudeClient.spend(answering(org), ref), org);
  });

  void it("doesn't say whether its sleeping agent's computer is offline", async () => {
    const list = { sessions: [], lost: null };
    const whole = { ...list, offline: null };
    const q = { before: null, limit: 1 };
    assert.deepEqual(
      await SessionClient.listSessions(answering(list), ref, q),
      whole,
    );
    const sent = { ...list, offline: { computer: "laptop", since: 5 } };
    assert.deepEqual(
      await SessionClient.listSessions(answering(sent), ref, q),
      sent,
    );
    const page = await PageClient.getPage(
      answering({ goal: closed, sessions: { value: list } }),
      ref,
      { sessions: 1, ledger: 1, tokens: false, spentSince: null },
    );
    assert.deepEqual(page.sessions, { value: whole });
  });

  void it("has nothing unsaved to say of its codespaces", async () => {
    const whole = { ...codespace, unsaved: null };
    assert.deepEqual(
      await CodespaceClient.get(answering(codespace), ref, "wren"),
      whole,
    );
    const page = await CodespaceClient.list(
      answering({ codespaces: [codespace], next: null }),
      ref,
      { limit: 10, repoId: null, waiting: false, after: null },
    );
    assert.deepEqual(page.codespaces, [whole]);
    // Deploy 58 says nothing of files too large to save (githost#904).
    const save = { failed: null, unkept: ["acme/atlas"] };
    assert.deepEqual(
      await CodespaceClient.get(answering({ ...codespace, save }), ref, "wren"),
      { ...whole, save: { ...save, left: null } },
    );
  });

  void it("doesn't know which agents were used on a computer", async () => {
    const older = { machineId: "one", name: "studio", answer: "unasked" };
    const known = { ...older, used: [{ agentId: 7, at: 5 }], usedAll: true };
    const list = await MachineClient.listMachines(
      answering({ machines: [older, known] }),
      ref,
    );
    assert.deepEqual(list.machines, [
      { ...older, used: [], usedAll: false },
      known,
    ]);
    assert.deepEqual(
      await MachineClient.answerMachine(answering(older), ref, "one", {
        answer: "machine",
        earlier: false,
        pictures: false,
        subagents: false,
      }),
      { ...older, used: [], usedAll: false },
    );
  });

  void it("isn't said to be unheard or to have asked, for a comment box", async () => {
    const reach = { state: "running", taking: true };
    assert.deepEqual(await SessionClient.getReach(answering(reach), ref), {
      ...reach,
      unheardAt: null,
      asks: false,
    });
  });
});
