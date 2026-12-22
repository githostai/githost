// A way into a machine lasts as long as what opened it, and as long as its person may be there
// (src/session/shell-relay.ts, program#474): terminals from a page, gh's tunnel, and what follows a machine, in a
// codespace of one's own and in an agent's.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import type * as Codespace from "../../src/codespace/codespace.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as ShellRelay from "../../src/session/shell-relay.ts";
import { ACCOUNTS, type Account as Named } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  TOKEN,
  construct,
  keeps,
  makeWorld,
  principalSeal,
  rawToken,
  serviceSeal,
  setChain,
  setMembers,
  storeToken,
  stubOf,
  tokenSeal,
} from "./replay.ts";

const MINUTE = 60_000;

afterEach(() => {
  vi.useRealTimers();
});

/** A WebSocket the test holds: what it was sent, and how it was closed. */
interface Held {
  readonly say: (text: string) => void;
  readonly heard: string[];
  readonly closed: () => readonly [number, string] | null;
}

function hold(res: Response): Held {
  const ws = res.webSocket;
  if (res.status !== 101 || ws === null)
    throw new Error("not opened: " + String(res.status));
  const heard: string[] = [];
  let closed: readonly [number, string] | null = null;
  ws.accept();
  ws.addEventListener("message", (e) => heard.push(String(e.data)));
  ws.addEventListener("close", (e) => {
    closed = [e.code, e.reason];
  });
  return { say: (text) => ws.send(text), heard, closed: () => closed };
}

const said = (shut: {
  readonly code: number;
  readonly reason: string;
}): readonly [number, string] => [shut.code, shut.reason];

const isOpen = async (held: Held): Promise<void> => {
  const word = crypto.randomUUID();
  held.say(word);
  await vi.waitFor(() => expect(held.heard).toContain(word));
  expect(held.closed()).toBeNull();
};
const isShut = async (
  held: Held,
  shut: { readonly code: number; readonly reason: string },
): Promise<void> => {
  await vi.waitFor(() => expect(held.closed()).toEqual(said(shut)));
};

async function dial(
  account: Named,
  path: string,
  headers: Readonly<Record<string, string>>,
): Promise<Response> {
  return await stubOf(account).fetch("https://auth" + path, {
    headers: { Upgrade: "websocket", ...headers },
  });
}

async function call(
  account: Named,
  method: string,
  path: string,
  bearer: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const res = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

const field = (value: unknown, name: string): string =>
  String(Reflect.get(Object(value), name));

/** `as`'s page opening `path` from the browser that holds `session`. */
const page = async (
  account: Named,
  path: string,
  as: Named,
  session: string,
): Promise<Response> =>
  await dial(account, path, {
    Authorization: "Bearer " + (await principalSeal(as, "session")),
    [Credential.SESSION_HEADER]: await Credential.hash(session),
  });

/** gh's tunnel at `path`, on the connect token its read at `read` gave. */
async function tunnel(
  account: Named,
  read: string,
  path: string,
  as: Named,
): Promise<Response> {
  const got = await call(account, "GET", read, await tokenSeal(as));
  expect(got.status, JSON.stringify(got.body)).toBe(200);
  return await dial(account, path, {
    Authorization:
      "Bearer " + (await serviceSeal("web", "tunnel", { anonymous: true })),
    "x-githost-tunnel": field(
      Reflect.get(Object(got.body), "tunnel"),
      "connect",
    ),
  });
}

const revokeToken = async (as: Named): Promise<void> => {
  const ended = await call(
    as,
    "DELETE",
    "/tokens/" + TOKEN,
    await principalSeal(as, "session"),
  );
  expect(ended.status, JSON.stringify(ended.body)).toBeLessThan(300);
};

/** Each relay's own clock, in `account`'s object, `ms` on. */
const later = (account: Named, ms: number): Promise<void> =>
  runInDurableObject(stubOf(account), async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

describe("in a codespace of one's own", () => {
  async function world(
    madeBy: "session" | "token" = "session",
  ): Promise<Codespace.Val> {
    await makeWorld(SESSION_FIXTURES.start);
    const made = await call(
      "person",
      "POST",
      "/codespaces",
      madeBy === "token"
        ? await tokenSeal("person")
        : await principalSeal("person", "session"),
      {
        displayName: "harbor",
        count: 1,
        repoId: null,
        ref: null,
        devcontainerPath: null,
        setup: false,
        size: "standard-1",
        idleMinutes: 30,
        retentionMinutes: 60,
        standingBy: false,
        key: null,
      } satisfies Codespace.Make,
    );
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const [one] = made.body as readonly Codespace.Val[];
    if (one === undefined) throw new Error("none made");
    return one;
  }
  const shell = async (c: Codespace.Val, session: string, op = "shell") =>
    await page(
      "person",
      `/codespaces/${c.name}/machine/${op}`,
      "person",
      session,
    );
  const gh = async (c: Codespace.Val) =>
    await tunnel(
      "person",
      `/codespaces/${c.name}?internal=1`,
      `/codespaces/relay?name=${c.name}`,
      "person",
    );
  const browser = (tokenId: string, expiresAt?: number): Promise<string> =>
    storeToken("person", "s", {
      full: true,
      revoked: false,
      tokenId,
      expiresAt,
    });

  it("closes everything in one as the token that made it is revoked, whatever opened it", async () => {
    const c = await world("token");
    const terminal = hold(await shell(c, await browser("one")));
    await isOpen(terminal);
    await revokeToken("person");
    await isShut(terminal, ShellRelay.NOT_YOURS);
  });

  it("closes what a browser opened as it signs out, and nothing else's", async () => {
    const c = await world();
    const [one, two] = [await browser("one"), await browser("two")];
    const terminal = hold(await shell(c, one));
    const watch = hold(await shell(c, one, "watch"));
    const other = hold(await shell(c, two));
    const ssh = hold(await gh(c));
    for (const held of [terminal, watch, other, ssh]) await isOpen(held);
    expect(
      (await call("person", "DELETE", "/sessions/current", one)).status,
    ).toBeLessThan(300);
    await isShut(terminal, ShellRelay.CREDENTIAL_ENDED);
    await isShut(watch, ShellRelay.CREDENTIAL_ENDED);
    await isOpen(other);
    await isOpen(ssh);
    // That browser opens nothing more.
    expect((await shell(c, one)).status).toBe(403);
  });

  it("closes what gh opened as its token is revoked, and nothing else's", async () => {
    const c = await world();
    const terminal = hold(await shell(c, await browser("one")));
    const ssh = hold(await gh(c));
    await isOpen(ssh);
    await revokeToken("person");
    await isShut(ssh, ShellRelay.CREDENTIAL_ENDED);
    await isOpen(terminal);
  });

  it("closes them all as every sign-in and token ends", async () => {
    const c = await world();
    const terminal = hold(await shell(c, await browser("one")));
    const ssh = hold(await gh(c));
    const ended = await call(
      "person",
      "DELETE",
      "/credentials",
      await principalSeal("person", "session"),
    );
    expect(ended.status, JSON.stringify(ended.body)).toBeLessThan(300);
    await isShut(terminal, ShellRelay.CREDENTIAL_ENDED);
    await isShut(ssh, ShellRelay.CREDENTIAL_ENDED);
  });

  it("closes as what opened it ends by the clock, with nothing typed", async () => {
    const c = await world();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const ends = Date.now() + 2 * MINUTE;
    const terminal = hold(await shell(c, await browser("one", ends)));
    const lasting = hold(await shell(c, await browser("two")));
    await later("person", MINUTE);
    expect(terminal.closed()).toBeNull();
    await later("person", 2 * MINUTE);
    vi.useRealTimers();
    await isShut(terminal, ShellRelay.CREDENTIAL_ENDED);
    await isOpen(lasting);
  });

  it("closes as its person's access to the repository ends, saying it's no longer theirs", async () => {
    const c = await world();
    const session = await browser("one");
    const terminal = hold(await shell(c, session));
    await runInDurableObject(stubOf("person"), (_i, { storage }) => {
      storage.sql.exec(
        "UPDATE Codespace SET repoId = 31, ref = 'main', repoOwnerId = 7",
      );
      CodespaceSql.setAccess(
        storage.sql,
        c.id,
        { may: false, ownerId: 7 },
        Date.now(),
      );
    });
    // Any call to the object is the end of what changed there.
    await call(
      "person",
      "GET",
      "/codespaces",
      await principalSeal("person", "session"),
    );
    await isShut(terminal, ShellRelay.NOT_YOURS);
  });

  it("closes as it's deleted", async () => {
    const c = await world();
    const terminal = hold(await shell(c, await browser("one")));
    const deleted = await call(
      "person",
      "POST",
      "/codespaces/delete",
      await principalSeal("person", "session"),
      { names: [c.name] },
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBeLessThan(300);
    await isShut(terminal, ShellRelay.NOT_YOURS);
  });

  it("opens only on what it can name, that's its person's and stands", async () => {
    const c = await world();
    const path = `/codespaces/${c.name}/machine/shell`;
    const refused = async (res: Response): Promise<unknown> => {
      expect(res.status).toBe(403);
      return Reflect.get(Object(await res.json()), "type");
    };
    expect(
      await refused(
        await dial("person", path, {
          Authorization: "Bearer " + (await principalSeal("person", "session")),
        }),
      ),
    ).toBe("token-required");
    // Someone else's browser, one that isn't there, and a token's text where a session's goes.
    await construct("stranger");
    const theirs = await rawToken("stranger", "session", "stranger");
    const personal = await rawToken("person", "personal", "person");
    for (const session of [theirs, "gho_none", personal])
      expect(await refused(await shell(c, session))).toBe("credential-ended");
    // A token presented itself names itself.
    const terminal = hold(
      await dial("person", path, {
        Authorization:
          "Bearer " +
          (await principalSeal(
            "person",
            "full",
            false,
            null,
            null,
            false,
            TOKEN,
          )),
      }),
    );
    await isOpen(terminal);
    await revokeToken("person");
    await isShut(terminal, ShellRelay.CREDENTIAL_ENDED);
  });
});

describe("in an agent's machine", () => {
  async function world(): Promise<void> {
    await makeWorld(SESSION_FIXTURES.start);
    expect((await construct("stranger")).status).toBe(201);
    await keeps(ACCOUNTS.person);
    const started = await call(
      "agent",
      "POST",
      "/session",
      await principalSeal("person", "session"),
      { goal: null, message: null, runner: null, fresh: false, resume: false },
    );
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    await runInDurableObject(stubOf("agent"), (_i, { storage }) => {
      storage.sql.exec("UPDATE Session SET state = 'running'");
    });
    await setChain("agent", ["stranger"]);
    await setMembers("person", [], ["stranger"]);
  }

  it("asks every five minutes whether what opened it stands, and closes it once it doesn't", async () => {
    await world();
    const session = await rawToken("stranger", "session", "stranger");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const terminal = hold(
      await page("agent", "/machine/shell", "stranger", session),
    );
    const mine = hold(
      await page(
        "agent",
        "/machine/shell",
        "person",
        await rawToken("person", "session", "person"),
      ),
    );
    await later("agent", 5 * MINUTE);
    await isOpen(terminal);
    await call("stranger", "DELETE", "/sessions/current", session);
    await later("agent", 5 * MINUTE);
    await isShut(terminal, ShellRelay.CREDENTIAL_ENDED);
    await isOpen(mine);
    expect(
      (await page("agent", "/machine/shell", "stranger", session)).status,
    ).toBe(403);
  });

  it("closes gh's tunnel as its token is revoked, and a terminal once the machine is no longer theirs to open", async () => {
    await world();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const ssh = hold(
      await tunnel(
        "agent",
        "/codespace?internal=1",
        "/codespace/relay",
        "person",
      ),
    );
    const terminal = hold(
      await page(
        "agent",
        "/machine/shell",
        "stranger",
        await rawToken("stranger", "session", "stranger"),
      ),
    );
    await isOpen(ssh);
    await revokeToken("person");
    // On the person's own Claude login now: nobody else's to open.
    await runInDurableObject(stubOf("agent"), (_i, { storage }) => {
      SessionSql.setRemoteControl(storage.sql, ACCOUNTS.agent, {
        by: ACCOUNTS.person,
        at: Date.now(),
      });
    });
    await later("agent", 5 * MINUTE);
    await isShut(ssh, ShellRelay.CREDENTIAL_ENDED);
    await isShut(terminal, ShellRelay.NOT_YOURS);
  });

  it("closes a terminal and a tunnel at once as their person is no longer above the agent", async () => {
    await world();
    const terminal = hold(
      await page(
        "agent",
        "/machine/shell",
        "stranger",
        await rawToken("stranger", "session", "stranger"),
      ),
    );
    const mine = hold(
      await page(
        "agent",
        "/machine/shell",
        "person",
        await rawToken("person", "session", "person"),
      ),
    );
    const ssh = hold(
      await tunnel(
        "agent",
        "/codespace?internal=1",
        "/codespace/relay",
        "stranger",
      ),
    );
    await isOpen(terminal);
    await isOpen(ssh);
    const adopted = await call(
      "agent",
      "PUT",
      "/creator",
      await principalSeal("person", "full"),
      { creatorId: ACCOUNTS.person },
    );
    expect(adopted.status, JSON.stringify(adopted.body)).toBe(200);
    await isShut(terminal, ShellRelay.NOT_YOURS);
    await isShut(ssh, ShellRelay.NOT_YOURS);
    await isOpen(mine);
  });
});

describe("with its person's Account gone", () => {
  it("nothing stands, and an agent's machine closes at the next asking", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    await keeps(ACCOUNTS.person);
    await construct("stranger");
    const started = await call(
      "agent",
      "POST",
      "/session",
      await principalSeal("person", "session"),
      { goal: null, message: null, runner: null, fresh: false, resume: false },
    );
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    await runInDurableObject(stubOf("agent"), (_i, { storage }) => {
      storage.sql.exec("UPDATE Session SET state = 'running'");
    });
    await setChain("agent", ["stranger"]);
    await setMembers("person", [], ["stranger"]);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const terminal = hold(
      await page(
        "agent",
        "/machine/shell",
        "stranger",
        await rawToken("stranger", "session", "stranger"),
      ),
    );
    await runInDurableObject(stubOf("stranger"), (_i, { storage }) => {
      storage.sql.exec("DELETE FROM Account");
    });
    await later("agent", 5 * MINUTE);
    await isShut(terminal, ShellRelay.CREDENTIAL_ENDED);
  });
});

describe("the relay itself", () => {
  /** One over a pair of this test's own, asked by `ask` every minute, in the person's object. */
  async function relayed(
    ask: () => ShellRelay.Answer | Promise<ShellRelay.Answer>,
    lasts: number | null,
  ): Promise<Held> {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    return hold(
      ShellRelay.relay(new WebSocketPair()[0], {
        ask,
        every: MINUTE,
        lasts,
        here: null,
        ended: () => undefined,
        protocol: undefined,
      }),
    );
  }

  it("stays open while nobody can say, and closes after five in a row", async () => {
    let down = true;
    const held = await relayed(() => {
      if (down) return Promise.reject(new Error("down"));
      return Promise.resolve(null);
    }, null);
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    down = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    down = true;
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(held.closed()).toBeNull();
    await vi.advanceTimersByTimeAsync(MINUTE);
    vi.useRealTimers();
    await isShut(held, ShellRelay.UNANSWERED);
  });

  it("closes at the longest it may last, saying to open it again", async () => {
    const held = await relayed(() => null, 3 * MINUTE);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(held.closed()).toBeNull();
    await vi.advanceTimersByTimeAsync(MINUTE);
    vi.useRealTimers();
    await isShut(held, ShellRelay.WEEK_OVER);
  });

  it("closes as it's made where its object's own rows say no already", async () => {
    const ask = vi.fn(() => null);
    const held = hold(
      ShellRelay.relay(new WebSocketPair()[0], {
        ask,
        every: MINUTE,
        lasts: null,
        here: { storage: {}, ask: () => ShellRelay.NOT_YOURS },
        ended: () => undefined,
        protocol: undefined,
      }),
    );
    await isShut(held, ShellRelay.NOT_YOURS);
    expect(ask).not.toHaveBeenCalled();
  });

  it("says why in as many bytes as a close may carry", () => {
    for (const { reason } of [
      ShellRelay.CREDENTIAL_ENDED,
      ShellRelay.NOT_YOURS,
      ShellRelay.UNANSWERED,
      ShellRelay.WEEK_OVER,
    ])
      expect(new TextEncoder().encode(reason).length).toBeLessThanOrEqual(123);
  });
});
