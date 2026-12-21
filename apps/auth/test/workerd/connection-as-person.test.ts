// A person's connection at an Account is its person (githost#583): what they may do signed in, it may
// do, on its own seal and in a front's claim acting on it, and nothing is refused for being a
// connection. What takes a browser the person signed in to is access-making's to open with a token's.
import { beforeEach, describe, expect, it } from "vitest";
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

describe("a person's connection at an Account", () => {
  beforeEach(async () => {
    await makeWorld(ACCOUNT_FIXTURES.theAccountItselfSeesEverything);
    await construct("agent");
  });

  it("starts an agent and is charged for its requests, as its person", async () => {
    const chat = await principalSeal("person", "session", true);
    const person = await principalSeal("person", "session");
    const start = (bearer: string) =>
      ask("agent", bearer, "POST", "/session", {});
    const asPerson = await start(person);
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

  it("does what its person does: reads, goals, stopping and starting again, their own account", async () => {
    const chat = await principalSeal("person", "session", true);
    const inMcp = await serviceSeal("mcp", "session", { on: chat });
    for (const [bearer, at, method, path, body] of [
      [chat, "person", "GET", "/agents"],
      [chat, "person", "GET", "/tokens"],
      [chat, "person", "GET", "/runners"],
      [chat, "agent", "GET", "/tree"],
      [chat, "agent", "GET", "/grant"],
      [chat, "agent", "GET", "/page"],
      [chat, "agent", "GET", "/session/list"],
      [chat, "agent", "PUT", "/goal", { goal: { sentence: "Birds" } }],
      [
        inMcp,
        "agent",
        "POST",
        "/goal/calls",
        { verdict: "not_yet", reason: "No photos." },
      ],
      [chat, "agent", "PUT", "/stop", { why: "Enough." }],
      [chat, "agent", "DELETE", "/stop"],
      [chat, "agent", "PUT", "/session/model", { model: "opus" }],
      [chat, "person", "PATCH", "/", { name: "Someone" }],
    ] as const) {
      const a = await ask(at, bearer, method, path, body);
      expect(a.status, method + " " + path).toBeLessThan(300);
    }
  });

  it("is its person where the person themselves is asked for; an agent goes on to the act's own checks", async () => {
    const path = "/places/" + String(ACCOUNTS.agent);
    const chat = await principalSeal("person", "session", true);
    const person = await principalSeal("person", "session");
    for (const [method, p, body] of [
      ["GET", "/joins/x", undefined],
      ["PUT", path, { place: "githost" }],
    ] as const)
      expect(
        await ask("person", chat, method, p, body),
        method + " " + p,
      ).toEqual(await ask("person", person, method, p, body));
    const agent = await principalSeal("agent", "full");
    expect(
      (await ask("person", agent, "PUT", path, { place: "githost" })).type,
    ).not.toBe(CLOSED.type);
  });
});
