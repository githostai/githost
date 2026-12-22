// GET /stop/standing: whether an agent may use its saved keys now, as its own account has it. The engine asks
// it, through api, before every batch of keyed requests a container makes (apps/api/src/runner/key-ops.ts).
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, principalSeal, serviceSeal, stubOf } from "./replay.ts";

const ask = async (
  bearer: string,
): Promise<{ status: number; body: unknown }> => {
  const response = await stubOf("agent").fetch("https://auth/stop/standing", {
    headers: { Authorization: "Bearer " + bearer },
  });
  return { status: response.status, body: await response.json() };
};

const engine = (agentId: number = ACCOUNTS.agent): Promise<string> =>
  serviceSeal("engine", "key", { for: agentId });

async function stop(method: "PUT" | "DELETE"): Promise<void> {
  const response = await stubOf("agent").fetch("https://auth/stop", {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
    },
  });
  await response.text();
  expect(response.status).toBeLessThan(300);
}

const set = (sql: string): Promise<void> =>
  runInDurableObject(stubOf("agent"), (_i, state) => {
    state.storage.sql.exec(sql);
  });

describe("whether an agent may use its keys", () => {
  it("holds from the agent's own rows: not while it's stopped, and not once it's retired or revoked", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const bearer = await engine();
    // With whose it is, which an account's key is judged by.
    const may = { may: true, homeId: ACCOUNTS.person };
    expect(await ask(bearer)).toEqual({ status: 200, body: may });
    await stop("PUT");
    expect((await ask(bearer)).body).toEqual({ may: false, why: "stopped" });
    await stop("DELETE");
    expect((await ask(bearer)).body).toEqual(may);
    await set("UPDATE Account SET retiredAt = 1");
    expect((await ask(bearer)).body).toEqual({ may: false, why: "agent" });
    await set("UPDATE Account SET retiredAt = NULL, revokedAt = 1");
    expect((await ask(bearer)).body).toEqual({ may: false, why: "agent" });
  });

  it("is answered to the engine's claim for that agent alone", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    expect((await ask(await engine(ACCOUNTS.person))).status).toBe(404);
    expect((await ask(await principalSeal("person", "session"))).status).toBe(
      403,
    );
    expect(
      (
        await ask(
          await serviceSeal("engine", "container", { for: ACCOUNTS.agent }),
        )
      ).status,
    ).toBe(403);
  });
});
