// What a person's connection may ask an Account for (connector-open.ts), on its own seal and in a
// front's claim acting on it: what its tools do goes on to the act's own checks, and everything else
// is refused before them, a route added later too. The person signed in does all of it.
import type { Accepts } from "@githost/lib/route-table";
import { beforeEach, describe, expect, it } from "vitest";
import * as ConnectorOpen from "../../src/connector/connector-open.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import { ACCOUNT_FIXTURES } from "../fixtures/account.ts";
import { ACCOUNTS, type Account } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  serviceSeal,
  stubOf,
} from "./replay.ts";

interface Answer {
  readonly status: number;
  readonly type: unknown;
}

async function ask(
  at: Account,
  bearer: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const r = await stubOf(at).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  const answer: unknown = text === "" ? null : JSON.parse(text);
  return {
    status: r.status,
    type:
      typeof answer === "object" && answer !== null
        ? Reflect.get(answer, "type")
        : undefined,
  };
}

const CLOSED: Answer = { status: 403, type: "sign-in-required" };

/** The purpose mcp may claim at a route, if it takes one. */
const purposeAt = (accepts: readonly Accepts[]): string | undefined => {
  for (const a of accepts)
    if (a.kind === "service" && a.iss.includes("mcp")) return a.purpose;
  return undefined;
};

/** The routes a connection's seal could come to, by itself or in mcp's claim. */
const REACHABLE = ACCOUNT_ROUTES.filter(
  (r) =>
    r.accepts.some((a) => a.kind === "principal") ||
    purposeAt(r.accepts) !== undefined,
);

describe("a person's connection at an Account", () => {
  beforeEach(async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    await construct("agent");
  });

  it("is refused every route that isn't open to it, itself or in mcp's claim", async () => {
    const seal = await principalSeal("person", "session", true);
    const closed = REACHABLE.filter((r) => !ConnectorOpen.isOpen(r));
    // The filter found them: a table read wrong would check nothing.
    expect(closed.length).toBeGreaterThan(40);
    const wrong: string[] = [];
    for (const r of closed) {
      const path = r.path.replace(/:[a-zA-Z]+/g, "1");
      const purpose = purposeAt(r.accepts);
      const bearers = [
        ...(r.accepts.some((a) => a.kind === "principal") ? [seal] : []),
        ...(purpose === undefined
          ? []
          : [await serviceSeal("mcp", purpose, { on: seal })]),
      ];
      for (const bearer of bearers) {
        const a = await ask("person", bearer, r.method, path);
        if (a.status !== CLOSED.status || a.type !== CLOSED.type)
          wrong.push(`${r.method} ${r.path}: ${JSON.stringify(a)}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("names only routes there are", () => {
    const routes = ACCOUNT_ROUTES.map((r) => r.method + " " + r.path);
    expect(routes).toEqual(
      expect.arrayContaining([
        ...ConnectorOpen.OPEN_CHANGES,
        ...ConnectorOpen.CLOSED_READS,
      ]),
    );
  });

  it("starts an agent and is charged for its requests, as its person", async () => {
    const chat = await principalSeal("person", "session", true);
    const person = await principalSeal("person", "session");
    const start = (bearer: string) =>
      ask("agent", bearer, "POST", "/session", {});
    const asPerson = await start(person);
    expect(asPerson.type).not.toBe(CLOSED.type);
    expect(await start(chat)).toEqual(asPerson);
    expect(
      await start(await serviceSeal("mcp", "session", { on: chat })),
    ).toEqual(asPerson);
    // A charge gets as far as the credential its body names, which is none of this Account's.
    expect(
      await ask(
        "person",
        await serviceSeal("mcp", "rate", { on: chat }),
        "POST",
        "/rate/charge",
        {
          meter: { resource: "core", cost: 1 },
          credential: "0".repeat(64),
        },
      ),
    ).not.toMatchObject({ status: 403 });
  });

  it("reads how its person's agents stand", async () => {
    const chat = await principalSeal("person", "session", true);
    for (const [at, path] of [
      ["person", "/"],
      ["agent", "/"],
      ["person", "/agents"],
      ["agent", "/tree"],
      ["agent", "/goal"],
      ["agent", "/budget"],
      ["agent", "/session/list"],
    ] as const)
      expect((await ask(at, chat, "GET", path)).status, at + path).toBe(200);
  });

  it("leaves its person, signed in, all of it", async () => {
    const person = await principalSeal("person", "session");
    for (const [at, method, path, body] of [
      ["person", "GET", "/tokens"],
      ["person", "GET", "/runners"],
      ["agent", "GET", "/page"],
      ["person", "PATCH", "/", { name: "Someone" }],
      ["agent", "PUT", "/stop", { reason: "because" }],
      ["agent", "DELETE", "/stop"],
      ["agent", "PUT", "/session/model", { model: "opus" }],
    ] as const) {
      const a = await ask(at, person, method, path, body);
      expect(a.status, method + " " + path).toBeLessThan(300);
    }
  });

  it("isn't its person signed in, for what takes them; an agent goes on to the act's own checks", async () => {
    const path = "/places/" + String(ACCOUNTS.agent);
    const chat = await principalSeal("person", "session", true);
    expect(await ask("person", chat, "GET", "/joins/x")).toEqual(CLOSED);
    expect(
      await ask("person", chat, "PUT", path, { place: "githost" }),
    ).toEqual(CLOSED);
    const agent = await principalSeal("agent", "full");
    expect(
      (await ask("person", agent, "PUT", path, { place: "githost" })).type,
    ).not.toBe(CLOSED.type);
  });
});
