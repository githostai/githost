// A way into a machine lasts as long as what opened it, and as long as its person may be there
// (src/session/shell-relay.ts, program#474): terminals from a page, gh's tunnel, and what follows a machine, in a
// codespace of one's own and in an agent's.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import * as QueueSql from "@githost/lib/queue-sql";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import type * as Codespace from "../../src/codespace/codespace.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { ALARM_BUDGETS } from "../../src/routes.ts";
import * as RelayActor from "../../src/session/relay-actor.ts";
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

function hold(res: Pick<Response, "status" | "webSocket">): Held {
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
  // A tunnel's machine has two seconds to say why first.
  await vi.waitFor(() => expect(held.closed()).toEqual(said(shut)), {
    timeout: 4_000,
  });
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

/** `ms` on in `account`'s object, its queue run for what came due by then. */
async function later(account: Named, ms: number): Promise<void> {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + ms);
  await runDurableObjectAlarm(stubOf(account));
}

/** Whether `account`'s object has another asking queued. */
const asksAgain = (account: Named): Promise<boolean> =>
  runInDurableObject(stubOf(account), (_i, { storage }) =>
    QueueSql.pending(storage.sql, "relay/ask"),
  );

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

  it("asks every minute whether what opened it stands, and closes it once it doesn't", async () => {
    await world();
    const session = await rawToken("stranger", "session", "stranger");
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
    await later("agent", MINUTE);
    await isOpen(terminal);
    await call("stranger", "DELETE", "/sessions/current", session);
    await later("agent", MINUTE);
    await isShut(terminal, ShellRelay.CREDENTIAL_ENDED);
    await isOpen(mine);
    expect(
      (await page("agent", "/machine/shell", "stranger", session)).status,
    ).toBe(403);
  });

  it("closes them at the next asking as their person leaves the organization", async () => {
    await world();
    const terminal = hold(
      await page(
        "agent",
        "/machine/shell",
        "stranger",
        await rawToken("stranger", "session", "stranger"),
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
    await later("agent", MINUTE);
    await isOpen(terminal);
    await isOpen(ssh);
    await setMembers("person", [], []);
    await later("agent", MINUTE);
    await isShut(terminal, ShellRelay.NOT_YOURS);
    await isShut(ssh, ShellRelay.NOT_YOURS);
  });

  it("asks for as long as one is open, however long, and no more once none is", async () => {
    await world();
    const session = await rawToken("person", "session", "person");
    const terminal = hold(
      await page("agent", "/machine/shell", "person", session),
    );
    // Longer than one request's calls would last, at one an asking.
    for (let i = 0; i < ALARM_BUDGETS.AccountDomain + 10; i++)
      await later("agent", MINUTE);
    await isOpen(terminal);
    expect(await asksAgain("agent")).toBe(true);
    await call("person", "DELETE", "/sessions/current", session);
    await later("agent", MINUTE);
    await isShut(terminal, ShellRelay.CREDENTIAL_ENDED);
    expect(await asksAgain("agent")).toBe(false);
  });

  it("closes gh's tunnel as its token is revoked, and a terminal once the machine is no longer theirs to open", async () => {
    await world();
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
    await later("agent", MINUTE);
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
    await later("agent", MINUTE);
    await isShut(terminal, ShellRelay.CREDENTIAL_ENDED);
  });
});

describe("the relay itself", () => {
  type Ask = () => Promise<ShellRelay.Answer>;
  /** Both ends of each, held: one nothing holds may be collected, which closes it. */
  const ends: unknown[] = [];
  afterEach(() => {
    ends.length = 0;
  });
  /** One in the person's object, opened with `openedWith` and asked about by `ask`; how it was closed. */
  const relayed = (
    openedWith: string,
    ask: Ask,
    here: ShellRelay.Answer = null,
  ): Promise<Held["closed"]> =>
    runInDurableObject(stubOf("person"), (_i, { storage }) => {
      const machine = new WebSocketPair();
      const held = hold(
        ShellRelay.relay(machine[0], {
          storage,
          here: () => here,
          away: { openedWith, ask },
          ended: () => undefined,
          protocol: undefined,
        }),
      );
      ends.push(machine, held);
      return held.closed;
    });
  const goesOn = () => vi.fn<Ask>(() => Promise.resolve(null));

  it("stays open while nobody can say, and closes after fifteen minutes of it", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    let down = true;
    const closed = await relayed("one", () =>
      down ? Promise.reject(new Error("down")) : Promise.resolve(null),
    );
    for (let i = 0; i < 15; i++) await later("person", MINUTE);
    expect(closed()).toBeNull();
    down = false;
    await later("person", MINUTE);
    down = true;
    for (let i = 0; i < 15; i++) await later("person", MINUTE);
    expect(closed()).toBeNull();
    await later("person", MINUTE);
    await vi.waitFor(() =>
      expect(closed()).toEqual(said(ShellRelay.UNANSWERED)),
    );
  });

  it("asks once for all one sign-in opened, and closes all of it", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    let answer: ShellRelay.Answer = null;
    const ask = vi.fn<Ask>(() => Promise.resolve(answer));
    const other = goesOn();
    const one = await relayed("one", ask);
    const two = await relayed("one", ask);
    const three = await relayed("two", other);
    await later("person", MINUTE);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
    answer = ShellRelay.CREDENTIAL_ENDED;
    await later("person", MINUTE);
    await vi.waitFor(() => {
      expect(one()).toEqual(said(ShellRelay.CREDENTIAL_ENDED));
      expect(two()).toEqual(said(ShellRelay.CREDENTIAL_ENDED));
    });
    expect(three()).toBeNull();
  });

  it("asks about no more at a time than an alarm may, and about the rest at once after", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const cost = RelayActor.policies["relay/ask"].cost;
    expect(cost).toBeLessThan(ALARM_BUDGETS.AccountDomain);
    const asks = Array.from({ length: ShellRelay.ASKED_MOST + 3 }, goesOn);
    const closed: Held["closed"][] = [];
    for (const [i, ask] of asks.entries())
      closed.push(await relayed(String(i), ask));
    expect(closed.map((how) => how())).toEqual(asks.map(() => null));
    const asked = (): number =>
      asks.reduce((n, ask) => n + ask.mock.calls.length, 0);
    await later("person", MINUTE);
    // One alarm, or two where the first has no calls left for a second message.
    await later("person", 0);
    expect(asked()).toBe(asks.length);
    for (const ask of asks) expect(ask).toHaveBeenCalledTimes(1);
  });

  it("closes as it's made where its object's own rows say no already, and asks nobody", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const ask = goesOn();
    const closed = await relayed("one", ask, ShellRelay.NOT_YOURS);
    await vi.waitFor(() =>
      expect(closed()).toEqual(said(ShellRelay.NOT_YOURS)),
    );
    expect(await asksAgain("person")).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });

  /**
   * gh's tunnel in the person's object, both its ends held, closed by githost as soon as it's asked about. `door` is
   * the machine's end, `gh` the person's.
   */
  async function ended(): Promise<{
    readonly door: Held;
    readonly gh: Held;
    readonly say: (who: "door" | "gh", text: string) => Promise<void>;
    readonly machineCloses: () => Promise<void>;
  }> {
    await makeWorld(SESSION_FIXTURES.start);
    const inObject = <T>(run: () => T): Promise<T> =>
      runInDurableObject(stubOf("person"), run);
    const [door, gh, machine] = await runInDurableObject(
      stubOf("person"),
      (_i, { storage }) => {
        const pair = new WebSocketPair();
        const [relayed, end] = [pair[0], pair[1]];
        const opened = ShellRelay.relay(relayed, {
          storage,
          here: () => null,
          away: {
            openedWith: "one",
            ask: () => Promise.resolve(ShellRelay.CREDENTIAL_ENDED),
          },
          ended: () => undefined,
          protocol: "tunnel-relay-client",
        });
        return [
          hold({ status: 101, webSocket: end }),
          hold(opened),
          end,
        ] as const;
      },
    );
    await later("person", MINUTE);
    await vi.waitFor(() =>
      expect(door.heard).toEqual([
        JSON.stringify({ ending: ShellRelay.CREDENTIAL_ENDED.reason }),
      ]),
    );
    expect(gh.closed()).toBeNull();
    return {
      door,
      gh,
      say: (who, text) =>
        inObject(() => (who === "door" ? door : gh).say(text)),
      machineCloses: () => inObject(() => machine.close(1000, "said")),
    };
  }

  it("tells a tunnel's machine why, and passes on what it says until it closes", async () => {
    const { gh, say, machineCloses } = await ended();
    await say("door", "The token ended.");
    await vi.waitFor(() => expect(gh.heard).toEqual(["The token ended."]));
    await machineCloses();
    // Sooner than the two seconds it had.
    await vi.waitFor(
      () => expect(gh.closed()).toEqual(said(ShellRelay.CREDENTIAL_ENDED)),
      { timeout: 1_000 },
    );
  });

  it("passes nothing more of the person's to the machine once it's ending", async () => {
    const { door, gh, say } = await ended();
    await say("gh", "rm -rf work");
    await isShut(gh, ShellRelay.CREDENTIAL_ENDED);
    await isShut(door, ShellRelay.CREDENTIAL_ENDED);
    expect(door.heard).toHaveLength(1);
  });

  it("closes a tunnel two seconds on though its machine goes on talking", async () => {
    const { gh, say } = await ended();
    const since = performance.now();
    while (gh.closed() === null && performance.now() - since < 5_000) {
      await say("door", "more").catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(gh.closed()).toEqual(said(ShellRelay.CREDENTIAL_ENDED));
    expect(gh.heard.length).toBeGreaterThan(0);
  });

  it("says why in as many bytes as a close may carry", () => {
    for (const { reason } of [
      ShellRelay.CREDENTIAL_ENDED,
      ShellRelay.NOT_YOURS,
      ShellRelay.UNANSWERED,
    ])
      expect(new TextEncoder().encode(reason).length).toBeLessThanOrEqual(123);
  });
});
