// What a container start's codespace secrets are chosen by (src/runner/start-secrets-ops.ts, and GET
// /session/start-of at the agent): only the engine's claim for that agent's container asks, at its owner, and
// the answer is the agent's own as it is now (the person it answers to, its goal's repository, Remote Control),
// never what the caller says. A stopped, retired or other agent's start gets nothing.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as StopSql from "../../src/stop/stop-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  keeps,
  makeWorld,
  principalSeal,
  send,
  serviceSeal,
  stubOf,
} from "./replay.ts";

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  const made = await construct("stranger");
  if (made.status !== 201) throw new Error(await made.text());
  // A credential, so a start picks the agent's own container runner.
  await keeps(ACCOUNTS.person);
  const picked = await call(
    "person",
    await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
    "POST",
    "/runners/pick",
    { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
  );
  expect(picked.status).toBe(200);
  // Its session, open: what the start's answer reads its goal from.
  const started = await send(SESSION_FIXTURES.start);
  expect(started.status, JSON.stringify(started.body)).toBe(202);
}

async function call(
  at: "person" | "agent",
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf(at).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : (JSON.parse(text) as unknown),
  };
}

const ask = async (bearer?: string) =>
  await call(
    "person",
    bearer ??
      (await serviceSeal("engine", "container", { for: ACCOUNTS.agent })),
    "POST",
    "/runner/start-secrets",
  );

describe("POST /runner/start-secrets", () => {
  it("answers the agent's person, its goal's repository and Remote Control, read at the agent now", async () => {
    await world();
    const first = await ask();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toEqual({
      agentId: ACCOUNTS.agent,
      ownerId: ACCOUNTS.person,
      personId: ACCOUNTS.person,
      chain: [ACCOUNTS.person],
      repo: "mona/site",
      worksFor: "mona/site",
      remoteControl: false,
      remoteControlBy: null,
      zone: null,
    });
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      SessionSql.setRemoteControl(state.storage.sql, ACCOUNTS.agent, {
        by: ACCOUNTS.person,
        at: Date.now(),
      });
    });
    expect((await ask()).body).toMatchObject({
      remoteControl: true,
      remoteControlBy: ACCOUNTS.person,
    });
  });

  it("says the time zone its person's page last said, and keeps none that isn't one", async () => {
    await world();
    const says = async (
      zone: string,
      bearer: string,
      at: "person" | "agent" = "person",
    ) => (await call(at, bearer, "PUT", "/zone", { zone })).status;
    const own = await principalSeal("person", "session");
    const kept = async (): Promise<unknown> =>
      ((await ask()).body as { readonly zone: unknown }).zone;
    expect(await says("America/Los_Angeles", own)).toBe(204);
    expect(await kept()).toBe("America/Los_Angeles");
    // As the browser names it, though this runtime may have a newer name.
    expect(await says("Asia/Calcutta", own)).toBe(204);
    expect(await kept()).toBe("Asia/Calcutta");
    for (const not of ["", "Mars/Olympus", "../etc/passwd", "a".repeat(65)])
      expect(await says(not, own), not).toBe(422);
    expect(await says("UTC", await principalSeal("stranger", "session"))).toBe(
      403,
    );
    // An agent is in no zone of its own.
    expect(
      await says("UTC", await principalSeal("agent", "session"), "agent"),
    ).toBe(403);
    expect(await kept()).toBe("Asia/Calcutta");
    // Theirs to read, and nobody else's: an administrator reads the rest of the account.
    const read = async (as: "person" | "admin"): Promise<unknown> =>
      (await call("person", await principalSeal(as, "session"), "GET", "/"))
        .body;
    expect(await read("person")).toMatchObject({ zone: "Asia/Calcutta" });
    const theirs = await read("admin");
    expect(theirs).toMatchObject({ siteAdmin: false, zone: null });
  });

  it("is refused to anyone but the engine's claim for this account's own agent's container", async () => {
    await world();
    for (const bearer of [
      await principalSeal("person", "session"),
      await serviceSeal("engine", "key", { for: ACCOUNTS.agent }),
      await serviceSeal("api", "container", { for: ACCOUNTS.agent }),
      await serviceSeal("engine", "container", { for: ACCOUNTS.admin }),
    ])
      expect((await ask(bearer)).status).not.toBe(200);
  });

  it("gives nothing for a stopped or retired agent", async () => {
    await world();
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      StopSql.putMark(state.storage.sql, ACCOUNTS.agent, {
        at: 1,
        by: { id: ACCOUNTS.person, login: "mona", rank: "owner" },
        why: "test",
      });
    });
    expect((await ask()).status).toBe(404);
    await world();
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Account SET retiredAt = 1 WHERE accountId = ?",
        ACCOUNTS.agent,
      );
    });
    expect((await ask()).status).toBe(404);
  });

  it("GET /session/start-of answers only auth's own call for the agent's owner", async () => {
    await world();
    for (const bearer of [
      await serviceSeal("engine", "container", { for: ACCOUNTS.agent }),
      await serviceSeal("auth", "start-secrets", { for: ACCOUNTS.admin }),
      await serviceSeal("auth", "budget", { for: ACCOUNTS.person }),
    ])
      expect(
        (await call("agent", bearer, "GET", "/session/start-of")).status,
      ).not.toBe(200);
    const own = await call(
      "agent",
      await serviceSeal("auth", "start-secrets", { for: ACCOUNTS.person }),
      "GET",
      "/session/start-of",
    );
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({
      personId: ACCOUNTS.person,
      repo: "mona/site",
    });
  });
});
