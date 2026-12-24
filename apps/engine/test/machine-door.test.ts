// The machine door's relay (machine-door.ts): what reaches githostd's door, and what comes back. A shell's
// WebSocket relay is seen live; these hold the parts a page could otherwise bend.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import {
  DOOR_HEADER,
  VISIT_IDLE_MS,
  Visits,
  allowed,
  doorUrl,
  isFor,
  isMachineOp,
  entered,
  mayBring,
  mayOpenHolding,
  newDoorKey,
  relay,
  used,
  type DoorPort,
} from "../src/machine-door.ts";

void describe("machine door", () => {
  void it("passes on every query name githostd's door reads", () => {
    const door = readFileSync(
      new URL("../../../crates/githostd/src/machine_door.rs", import.meta.url),
      "utf8",
    );
    const read = new Set(
      [...door.matchAll(/\.(?:param|on)\("([a-z_]+)"\)/g)].flatMap(([, name]) =>
        name === undefined ? [] : [name],
      ),
    );
    assert.ok(read.has("path") && read.has("loose"));
    for (const name of read)
      assert.equal(
        doorUrl("diff", new URLSearchParams({ [name]: "1" })),
        `http://door/diff?${name}=1`,
      );
  });

  void it("passes on only the door's own ops and query names", () => {
    assert.ok(
      isMachineOp("ls") &&
        isMachineOp("shell") &&
        isMachineOp("tunnel") &&
        isMachineOp("file") &&
        isMachineOp("ports") &&
        isMachineOp("watch") &&
        isMachineOp("follow") &&
        isMachineOp("view") &&
        isMachineOp("unpushed"),
    );
    assert.ok(!isMachineOp("rm") && !isMachineOp("../ls"));
    assert.ok(
      allowed("file", "PUT") &&
        allowed("commit", "PUT") &&
        !allowed("commit", "GET") &&
        allowed("clear", "PUT") &&
        !allowed("clear", "GET") &&
        !allowed("ls", "PUT") &&
        !allowed("file", "DELETE"),
    );
    assert.equal(
      doorUrl(
        "file",
        new URLSearchParams("path=a/b.md&offset=-10&agent=o/n&evil=1"),
      ),
      "http://door/file?path=a%2Fb.md&offset=-10",
    );
    assert.equal(
      doorUrl("lately", new URLSearchParams("")),
      "http://door/lately",
    );
    assert.equal(
      doorUrl("clear", new URLSearchParams("retired=o/n&looked=5&codespace=c")),
      "http://door/clear?retired=o%2Fn&looked=5",
    );
    assert.equal(
      doorUrl("view", new URLSearchParams("port=3000&path=/a?b&width=700&x=1")),
      "http://door/view?path=%2Fa%3Fb&port=3000&width=700",
    );
    // Whose work is followed, where agents share a machine.
    assert.equal(
      doorUrl("follow", new URLSearchParams("session=s-2&evil=1")),
      "http://door/follow?session=s-2",
    );
  });

  void it("hears when a codespace was last used, by its own clock, and says nothing it wasn't told", async () => {
    const saying = (answer: () => Promise<Response>) =>
      used({ port: { fetch: answer }, key: "k3y" }, () => 1_000_000);
    const said = (body: unknown) => () => Promise.resolve(Response.json(body));
    assert.deepEqual(await saying(said({ acted_secs: 90, stirred_secs: 2 })), {
      actAt: 910_000,
      signAt: 998_000,
    });
    assert.equal(await saying(said({ acted_secs: 90 })), undefined);
    assert.equal(
      await saying(() => Promise.resolve(new Response("no", { status: 404 }))),
      undefined,
    );
    assert.equal(
      await saying(() => Promise.reject(new Error("not listening"))),
      undefined,
    );
  });

  void it("passes on what a search asks, and hands over each file as it's found", async () => {
    assert.equal(
      doorUrl(
        "search",
        new URLSearchParams("agent=o/n&word=1&include=*.ts&page=p1&q=never"),
      ),
      "http://door/search?word=1&include=*.ts&page=p1",
    );
    let sought: string | null | undefined;
    let more: ((line: string | undefined) => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        more = (line) =>
          line === undefined
            ? c.close()
            : c.enqueue(new TextEncoder().encode(line));
      },
    });
    const visits = new Visits();
    const res = await relay(
      {
        async fetch(_url, passed) {
          sought = new Headers(passed?.headers).get("x-githost-find");
          return new Response(body);
        },
      },
      "k",
      "search",
      new Request("https://container/machine/search", {
        headers: { "x-githost-find": "a%20b" },
      }),
      visits,
      () => VISIT_IDLE_MS,
      () => new Response(null, { status: 500 }),
    );
    assert.ok(visits.under(VISIT_IDLE_MS));
    assert.equal(sought, "a%20b");
    const reader: ReadableStreamDefaultReader<Uint8Array> | undefined =
      res.body?.getReader();
    assert.ok(reader !== undefined);
    more?.('{"path":"a"}\n');
    const first = await reader.read();
    assert.equal(new TextDecoder().decode(first.value), '{"path":"a"}\n');
    more?.(undefined);
    assert.equal((await reader.read()).done, true);
  });

  void it("asks for the names again only as a list that may not have changed", async () => {
    let asked: string | null | undefined;
    const res = await relay(
      {
        async fetch(_url, passed) {
          asked = new Headers(passed?.headers).get("if-none-match");
          return new Response(null, { status: 304, headers: { etag: '"a"' } });
        },
      },
      "k",
      "names",
      new Request("https://container/machine/names", {
        headers: { "if-none-match": '"a"' },
      }),
      new Visits(),
      () => 1_000,
      () => new Response(null, { status: 500 }),
    );
    assert.equal(asked, '"a"');
    assert.deepEqual([res.status, res.headers.get("etag")], [304, '"a"']);
  });

  void it("says a door that doesn't answer is one, typed, and never a bare failure", async () => {
    const refused = new TypeError("Network connection lost.");
    for (const op of ["ports", "shell"] as const) {
      const failed = await relay(
        {
          fetch: () => Promise.reject(refused),
        },
        "k",
        op,
        new Request("https://container/machine/" + op),
        new Visits(),
        () => 1_000,
        () => new Response(null, { status: 500 }),
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(failed instanceof HttpError, op);
      assert.deepEqual([failed.status, failed.type], [503, "door-unanswered"]);
    }
  });

  void it("makes a fresh 256-bit key each time", () => {
    const a = newDoorKey();
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.notEqual(a, newDoorKey());
  });

  void it("sends the key, drops the caller's credentials, and passes back only the file's headers", async () => {
    let seen: { url: string; init: RequestInit | undefined } | undefined;
    const port: DoorPort = {
      async fetch(url, init) {
        seen = { url, init };
        return new Response("bytes", {
          headers: { "x-size": "5", "set-cookie": "a=b", "x-other": "1" },
        });
      },
    };
    const visits = new Visits();
    const res = await relay(
      port,
      "k",
      "file",
      new Request("https://container/machine/file?path=x", {
        headers: { authorization: "Bearer seal", cookie: "c=d" },
      }),
      visits,
      () => 1_000,
      () => new Response(null, { status: 500 }),
    );
    assert.equal(await res.text(), "bytes");
    assert.equal(res.headers.get("x-size"), "5");
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(res.headers.get("x-other"), null);
    const headers = new Headers(seen?.init?.headers);
    assert.equal(headers.get(DOOR_HEADER), "k");
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("cookie"), null);
    assert.equal(seen?.url, "http://door/file?path=x");
    assert.ok(visits.under(1_000 + VISIT_IDLE_MS - 1));
    assert.ok(!visits.under(1_000 + VISIT_IDLE_MS));
  });

  void it("counts no visit for what a page left open asks by itself", async () => {
    const visits = new Visits();
    const ask = async (
      op: "lately" | "ports" | "names" | "ls" | "draft",
      query = "",
      method = "GET",
    ): Promise<void> => {
      const res = await relay(
        { fetch: async () => new Response("{}") },
        "k",
        op,
        new Request("https://container/machine/" + op + query, { method }),
        visits,
        () => VISIT_IDLE_MS,
        () => new Response(null, { status: 500 }),
      );
      assert.equal(res.status, 200);
    };
    await ask("lately");
    await ask("ports");
    await ask("ls", "?auto=1");
    await ask("draft", "?auto=1", "PUT");
    await ask("names");
    assert.ok(!visits.under(VISIT_IDLE_MS));
    // Words sent after typing are what says somebody is writing there.
    await ask("draft", "", "PUT");
    assert.ok(visits.under(VISIT_IDLE_MS));
  });

  void it("counts a search as a visit, even one that says it asks by itself", async () => {
    const visits = new Visits();
    const res = await relay(
      { fetch: async () => new Response("{}") },
      "k",
      "search",
      new Request("https://container/machine/search?auto=1"),
      visits,
      () => VISIT_IDLE_MS,
      () => new Response(null, { status: 500 }),
    );
    assert.equal(res.status, 200);
    assert.ok(visits.under(VISIT_IDLE_MS));
  });

  void it("counts a commit as use until git ends, whether or not the page is still there", async () => {
    for (const stays of [true, false]) {
      const visits = new Visits();
      let git: ReadableStreamDefaultController<Uint8Array> | undefined;
      const printed = new ReadableStream<Uint8Array>({
        start: (c) => {
          git = c;
        },
      });
      const res = await relay(
        { fetch: async () => new Response(printed) },
        "k",
        "commit",
        new Request("https://container/machine/commit", { method: "PUT" }),
        visits,
        () => 0,
        () => new Response(null, { status: 500 }),
      );
      const said = stays ? res.text() : res.body?.cancel();
      assert.ok(visits.under(VISIT_IDLE_MS * 2), "a quiet hook, long after");
      git?.enqueue(new TextEncoder().encode("done"));
      git?.close();
      assert.equal(await said, stays ? "done" : undefined);
      assert.ok(!visits.under(VISIT_IDLE_MS * 2));
    }
  });

  void it("says whose terminal it is, and counts what's typed or printed but no page left open", async () => {
    const visits = new Visits();
    let sent: Headers | undefined;
    let url = "";
    let touch = (): void => undefined;
    const open = async (
      op: "shell" | "tunnel" | "watch" | "follow" | "view",
    ): Promise<() => void> => {
      let ended = (): void => undefined;
      // A 101 with a socket, which only a Worker's Response can be.
      const upgraded = Object.defineProperties(new Response(null), {
        status: { value: 101 },
        webSocket: { value: {} },
      });
      await relay(
        {
          async fetch(asked, init) {
            url = asked;
            sent = new Headers(init?.headers);
            return upgraded;
          },
        },
        "k",
        op,
        new Request(
          "https://container/machine/shell?terminal=a-1&as=s-1&by=9",
          {
            headers: {
              "x-githost-by": "7",
              "x-githost-zone": "Asia/Kathmandu",
            },
          },
        ),
        visits,
        () => VISIT_IDLE_MS,
        (_door, on) => {
          touch = on.touch;
          ended = on.ended;
          return new Response(null);
        },
      );
      return ended;
    };
    await open("watch");
    assert.equal(sent?.get("upgrade"), "websocket");
    // Following an agent is no visit either: it's what the agent does that keeps the machine up.
    await open("follow");
    assert.equal(sent.get("upgrade"), "websocket");
    assert.equal(sent.get("x-githost-by"), "7");
    // An app's pictures are nobody doing anything, however many come.
    await open("view");
    assert.equal(sent.get("upgrade"), "websocket");
    touch();
    assert.ok(!visits.under(VISIT_IDLE_MS));
    await open("shell");
    assert.equal(url, "http://door/shell?terminal=a-1&as=s-1");
    assert.equal(sent.get("x-githost-by"), "7");
    assert.equal(sent.get("x-githost-zone"), "Asia/Kathmandu");
    assert.ok(!visits.under(VISIT_IDLE_MS));
    touch();
    assert.ok(visits.under(VISIT_IDLE_MS));
    assert.ok(!visits.under(VISIT_IDLE_MS * 2));
    // An SSH connection holds the machine for as long as it's open.
    const ended = await open("tunnel");
    assert.ok(visits.under(VISIT_IDLE_MS * 9));
    ended();
    assert.ok(!visits.under(VISIT_IDLE_MS * 9));
  });

  void it("carries a file's digest both ways, and the door's refusal of a damaged one", async () => {
    const digest = "sha-256=:EUvRUfj7DFhkLSFw2krn18V5dyYKwsyJBTBsq2sqyrw=:";
    let sent: Headers | undefined;
    const call = (answer: Response, init: RequestInit): Promise<Response> =>
      relay(
        {
          async fetch(_url, passed) {
            sent = new Headers(passed?.headers);
            return answer;
          },
        },
        "k",
        "file",
        new Request("https://container/machine/file?path=x", init),
        new Visits(),
        () => 1_000,
        () => new Response(null, { status: 500 }),
      );
    const read = await call(
      new Response("234", { headers: { "content-digest": digest } }),
      {},
    );
    assert.equal(read.headers.get("content-digest"), digest);
    const refused = await call(
      Response.json({ type: "damaged" }, { status: 422 }),
      { method: "PUT", body: "2x4", headers: { "content-digest": digest } },
    );
    assert.equal(sent?.get("content-digest"), digest);
    assert.equal(refused.status, 422);
    assert.deepEqual(await refused.json(), { type: "damaged" });
  });

  void it("carries the tag a file is saved by, and its new one back", async () => {
    let sent: Headers | undefined;
    const res = await relay(
      {
        async fetch(_url, passed) {
          sent = new Headers(passed?.headers);
          return new Response("theirs", {
            status: 412,
            headers: { etag: '"now"' },
          });
        },
      },
      "k",
      "file",
      new Request("https://container/machine/file?path=x", {
        method: "PUT",
        body: "ours",
        headers: { "if-match": '"opened"' },
      }),
      new Visits(),
      () => 1_000,
      () => new Response(null, { status: 500 }),
    );
    assert.equal(sent?.get("if-match"), '"opened"');
    assert.equal(res.status, 412);
    assert.equal(res.headers.get("etag"), '"now"');
    assert.equal(await res.text(), "theirs");
  });

  void it("counts an open SSH connection as a visit however long it's quiet", () => {
    const visits = new Visits();
    visits.opened(0);
    assert.ok(visits.under(10 * VISIT_IDLE_MS));
    visits.closed(5);
    assert.ok(!visits.under(5 + VISIT_IDLE_MS));
  });

  void it("opens a machine holding a person's own secrets for that person alone", () => {
    // Holding none: whoever auth let in.
    assert.ok(mayOpenHolding(undefined, "8"));
    assert.ok(mayOpenHolding(undefined, null));
    // Holding person 7's: 7 only, said plainly.
    assert.ok(mayOpenHolding(7, "7"));
    for (const by of ["8", null, "", "07", "7.0", "-7", "7 ", "x"])
      assert.ok(!mayOpenHolding(7, by), String(by));
    // A record that isn't a person's id refuses everyone.
    assert.ok(!mayOpenHolding("7", "7"));
    assert.ok(!mayOpenHolding(null, "7"));
  });

  void it("lets a person's own secrets into a machine that's up only where nobody else has been, or has theirs", () => {
    // Nobody in, or only them, however often.
    assert.equal(entered(undefined, "7"), 7);
    assert.equal(entered(7, "7"), 7);
    assert.ok(mayBring(undefined, undefined, 7));
    assert.ok(mayBring(undefined, 7, 7));
    assert.ok(mayBring(7, 7, 7));
    // Somebody else, alone, before or after them, or nobody that can be told.
    for (const inside of [
      8,
      entered(8, "7"),
      entered(7, "8"),
      entered(7, null),
    ])
      assert.ok(!mayBring(undefined, inside, 7), String(inside));
    assert.equal(entered("several", "7"), "several");
    // Holding somebody else's, whoever has been in.
    assert.ok(!mayBring(8, undefined, 7));
    assert.ok(!mayBring("7", undefined, 7));
  });

  void it("opens a person's own codespace to them alone, whoever sealed the call", () => {
    const own = { runnerId: "r", ownerId: 101, codespace: "harbor-x7" };
    assert.ok(isFor(own, 101, "101"));
    // Someone else sealed for, someone else asking, and nobody named.
    for (const [acting, by] of [
      [102, "102"],
      [102, "101"],
      [101, "102"],
      [101, null],
      [101, ""],
      [101, "0101"],
      [101, "101 "],
    ] as const)
      assert.equal(isFor(own, acting, by), false, `${String(acting)} ${by}`);
    // An agent's is repo's to decide, who sealed it for the agent.
    const agents = { runnerId: "r", ownerId: 101, agentId: 7 };
    assert.ok(isFor(agents, 7, "102") && isFor(agents, 7, null));
    assert.equal(isFor(agents, 101, "101"), false);
  });
});
