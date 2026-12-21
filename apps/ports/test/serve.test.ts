// An app's address, request by request (src/serve.ts), against stand-ins for auth and the machine: who is
// sent to githost, who is refused, and what an app and a browser each get to see.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatAppMachine } from "@githost/lib/app-address";
import { HttpError } from "@githost/lib/http-error";
import { Grants, type PortsDeps, serve } from "../src/serve.ts";

const APPS = "apps.example";
const HERE = "https://m9ix-5173.apps.example";
const PASS = "__Host-githost_app";
const STATE = "__Host-githost_app_state";
const NOW = 1_800_000_000_000;

const PAGE = {
  "sec-fetch-site": "none",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
  "sec-fetch-user": "?1",
};
const OWN = {
  "sec-fetch-site": "same-origin",
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
};

/** The machine as the stand-ins write it: an agent's id, or a codespace's name. */
const machineOf = (at: Parameters<typeof formatAppMachine>[0]): string =>
  "agentId" in at ? String(at.agentId) : formatAppMachine(at);

const refusedBy = (status: number): never => {
  throw new HttpError({ status, message: "no" });
};

interface World {
  readonly deps: PortsDeps;
  readonly grants: Grants;
  readonly asked: string[];
  /** Each time auth was about to be asked about a pass or a code, charged to the address. */
  readonly charged: string[];
  readonly machine: Request[];
}

function world(over: Partial<PortsDeps> = {}): World {
  const asked: string[] = [];
  const charged: string[] = [];
  const machine: Request[] = [];
  return {
    asked,
    charged,
    machine,
    grants: new Grants(),
    deps: {
      apps: APPS,
      githost: "https://githost.example",
      admit: async () => {
        charged.push(asked.length === 0 ? "first" : "later");
        return true;
      },
      takePass: async (at, code, state) => {
        asked.push(`pass ${machineOf(at)} ${String(at.port)} ${code} ${state}`);
        return { pass: "p1", path: "/a?b=1", expiresAt: NOW + 3_600_000 };
      },
      grant: async (at, pass) => {
        asked.push(`grant ${machineOf(at)} ${String(at.port)} ${pass}`);
        return { grant: "g1", runnerId: "r1", exp: NOW + 60_000 };
      },
      machine: async (_, request) => {
        machine.push(request);
        return new Response("app");
      },
      watch: (body) => body,
      relay: () => new Response("relayed"),
      ...over,
    },
  };
}

const ask = (
  w: World,
  path: string,
  headers: Record<string, string>,
  init: RequestInit = {},
  now = NOW,
): Promise<Response> =>
  serve(new Request(HERE + path, { ...init, headers }), w.deps, w.grants, now);

const withPass = { cookie: `${PASS}=p1` };

void describe("a browser with no pass", () => {
  void it("going to a page is sent to githost, its state's hash with it and the state kept here", async () => {
    const res = await ask(world(), "/a?b=1", PAGE);
    assert.equal(res.status, 303);
    const to = new URL(res.headers.get("location") ?? "");
    assert.equal(to.origin + to.pathname, "https://githost.example/-/port");
    assert.equal(to.searchParams.get("at"), "m9ix-5173");
    assert.equal(to.searchParams.get("to"), "/a?b=1");
    const cookie = res.headers.get("set-cookie") ?? "";
    assert.match(cookie, /^__Host-githost_app_state=[0-9a-f]{64}; Path=\/; /);
    assert.match(cookie, /HttpOnly; SameSite=Lax; Secure$/);
    const kept = /=([0-9a-f]{64})/.exec(cookie)?.[1] ?? "";
    assert.notEqual(to.searchParams.get("state"), kept);
  });

  void it("keeps the state it has, so two tabs opened at once both come back", async () => {
    const state = "a".repeat(64);
    const res = await ask(world(), "/", {
      ...PAGE,
      cookie: `${STATE}=${state}`,
    });
    assert.match(res.headers.get("set-cookie") ?? "", new RegExp(state));
  });

  void it("asking for anything else is refused, and the machine never asked", async () => {
    const w = world();
    assert.equal((await ask(w, "/x.js", OWN)).status, 401);
    assert.deepEqual(w.machine, []);
    assert.deepEqual(w.asked, []);
  });
});

void describe("back from githost", () => {
  const open = "/.githost/open?code=c1";

  void it("trades the code and its state for a pass, and goes on to where it was going", async () => {
    const w = world();
    const res = await ask(w, open, { ...PAGE, cookie: `${STATE}=s1` });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/a?b=1");
    assert.equal(
      w.asked[0],
      "pass 12345 5173 c1 s1".replace(
        "12345",
        String(Number.parseInt("9ix", 36)),
      ),
    );
    assert.match(
      res.headers.get("set-cookie") ?? "",
      /^__Host-githost_app=p1; Path=\/; Max-Age=3600; HttpOnly; SameSite=Lax; Secure$/,
    );
  });

  void it("without the browser's own state, the code isn't used and the browser isn't sent round again", async () => {
    const w = world();
    const res = await ask(w, open, PAGE);
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("location"), null);
    assert.match(await res.text(), /keep a cookie this page needs/);
    assert.deepEqual(w.asked, []);
  });

  void it("with a code or a grant refused, ends in a page", async () => {
    for (const over of [
      { takePass: async () => refusedBy(404) },
      { grant: async () => refusedBy(404) },
    ]) {
      const res = await ask(world(over), open, {
        ...PAGE,
        cookie: `${STATE}=s1`,
      });
      assert.equal(res.status, 404);
      assert.equal(res.headers.get("set-cookie"), null);
    }
  });

  void it("isn't opened by a page's own request or a frame", async () => {
    const w = world();
    const cookie = `${STATE}=s1`;
    assert.equal((await ask(w, open, { ...OWN, cookie })).status, 404);
    const frame = {
      ...PAGE,
      "sec-fetch-site": "cross-site",
      "sec-fetch-dest": "iframe",
      cookie,
    };
    assert.equal((await ask(w, open, frame)).status, 403);
    assert.deepEqual(w.asked, []);
  });

  void it("goes nowhere but this address, whatever path comes back", async () => {
    for (const path of [
      "//evil.example",
      "/\\evil.example",
      "https://evil.example",
    ]) {
      const w = world({
        takePass: async () => ({ pass: "p1", path, expiresAt: NOW + 1000 }),
      });
      const res = await ask(w, open, { ...PAGE, cookie: `${STATE}=s1` });
      assert.equal(res.headers.get("location"), "/");
    }
  });
});

void describe("another page's requests, pass and all", () => {
  const cases: Readonly<Record<string, [Record<string, string>, RequestInit]>> =
    {
      "a form post": [
        { ...PAGE, "sec-fetch-site": "same-site" },
        { method: "POST" },
      ],
      "a frame": [
        { ...PAGE, "sec-fetch-site": "same-site", "sec-fetch-dest": "iframe" },
        {},
      ],
      "a script's request": [{ ...OWN, "sec-fetch-site": "same-site" }, {}],
      "a request from another site": [
        { ...OWN, "sec-fetch-site": "cross-site" },
        {},
      ],
      "a request that doesn't say": [{}, {}],
      "a live connection": [
        { upgrade: "websocket", origin: "https://m9iy-5173.apps.example" },
        {},
      ],
      "a live connection from this machine's other port": [
        { upgrade: "websocket", origin: "https://m9ix-3000.apps.example" },
        {},
      ],
      "a live connection that doesn't say": [{ upgrade: "websocket" }, {}],
    };
  for (const [name, [headers, init]] of Object.entries(cases))
    void it(`refuses ${name}, and asks nobody`, async () => {
      const w = world();
      const res = await ask(w, "/", { ...headers, ...withPass }, init);
      assert.equal(res.status, 403);
      assert.deepEqual(w.machine, []);
      assert.deepEqual(w.asked, []);
    });

  void it("tells a browser sent here by another page why in a page, and a script in plain words", async () => {
    const posted = await ask(
      world(),
      "/",
      { ...PAGE, "sec-fetch-site": "same-site", ...withPass },
      { method: "POST" },
    );
    assert.match(posted.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(await posted.text(), /from its own pages only/);
    const fetched = await ask(world(), "/", {
      ...OWN,
      "sec-fetch-site": "same-site",
      ...withPass,
    });
    assert.match(fetched.headers.get("content-type") ?? "", /^text\/plain/);
  });

  void it("lets a link from anywhere open the page", async () => {
    const res = await ask(world(), "/", {
      ...PAGE,
      "sec-fetch-site": "cross-site",
      ...withPass,
    });
    assert.equal(await res.text(), "app");
  });

  void it("lets its own live connection through, with the protocol the app chose", async () => {
    const said: (string | null)[] = [];
    const w = world({
      machine: async () => {
        const res = new Response(null, {
          headers: { "sec-websocket-protocol": "vite-hmr" },
        });
        Object.defineProperty(res, "status", { value: 101 });
        return res;
      },
      relay: (_, headers) => {
        said.push(headers.get("sec-websocket-protocol"));
        return new Response("relayed");
      },
    });
    const res = await ask(w, "/", {
      upgrade: "websocket",
      origin: HERE,
      ...withPass,
    });
    assert.equal(await res.text(), "relayed");
    assert.deepEqual(said, ["vite-hmr"]);
  });
});

void describe("a pass", () => {
  void it("asks for a grant once a minute, not once a request", async () => {
    const w = world();
    for (let i = 0; i < 20; i++) await ask(w, "/x.js", { ...OWN, ...withPass });
    assert.equal(w.asked.length, 1);
    assert.equal(w.machine.length, 20);
    await ask(w, "/x.js", { ...OWN, ...withPass }, {}, NOW + 60_000);
    assert.equal(w.asked.length, 2);
  });

  void it("that no longer stands sends a page back to githost, and refuses the rest", async () => {
    const w = world({ grant: async () => refusedBy(404) });
    const page = await ask(w, "/", { ...PAGE, ...withPass });
    assert.match(
      page.headers.get("location") ?? "",
      /^https:\/\/githost\.example\/-\/port\?/,
    );
    assert.equal((await ask(w, "/x.js", { ...OWN, ...withPass })).status, 401);
  });

  void it("to a sleeping machine says so to githost, which won't send it straight back", async () => {
    for (const over of [
      { grant: async () => refusedBy(409) },
      {
        machine: async () =>
          new Response("", {
            status: 409,
            headers: { "x-githost-app": "asleep" },
          }),
      },
    ]) {
      const res = await ask(world(over), "/", { ...PAGE, ...withPass });
      assert.match(res.headers.get("location") ?? "", /&why=asleep$/);
    }
  });

  void it("counts a page somebody opened as a visit, and nothing the page does by itself", async () => {
    const w = world();
    await ask(w, "/", { ...PAGE, ...withPass });
    await ask(w, "/x.js", { ...OWN, ...withPass });
    const { "sec-fetch-user": _, ...reload } = PAGE;
    await ask(w, "/", { ...reload, ...withPass });
    assert.deepEqual(
      w.machine.map((r) => r.headers.get("x-githost-visit")),
      ["1", null, null],
    );
  });
});

void describe("what the app is told", () => {
  void it("is a visit to localhost, the same all the way through, and nothing of githost's", async () => {
    const w = world();
    await ask(w, "/a?b=1", {
      ...OWN,
      origin: HERE,
      referer: `${HERE}/form?c=d`,
      cookie: `mine=1; ${PASS}=p1; ${STATE}=s1; other=2`,
      "x-githost-grant": "forged",
      "x-forwarded-host": "elsewhere.example",
      "x-forwarded-for": "1.2.3.4",
      "cf-connecting-ip": "1.2.3.4",
      authorization: "Bearer app",
    });
    const [sent] = w.machine;
    assert.ok(sent !== undefined);
    assert.equal(new URL(sent.url).pathname, "/port/a");
    assert.equal(sent.headers.get("cookie"), "mine=1; other=2");
    assert.equal(sent.headers.get("x-githost-grant"), "g1");
    assert.equal(sent.headers.get("x-forwarded-for"), null);
    assert.equal(sent.headers.get("cf-connecting-ip"), null);
    // Django, Next.js and Rails each refuse a form when these disagree.
    assert.equal(sent.headers.get("x-forwarded-host"), null);
    assert.equal(sent.headers.get("x-forwarded-proto"), null);
    assert.equal(sent.headers.get("referer"), "http://localhost:5173/form?c=d");
    assert.equal(sent.headers.get("authorization"), "Bearer app");
    assert.equal(sent.headers.get("origin"), "http://localhost:5173");
  });
});

void describe("what the browser gets back", () => {
  const answer = async (headers: [string, string][]): Promise<Headers> => {
    const w = world({ machine: async () => new Response("", { headers }) });
    return (await ask(w, "/", { ...OWN, ...withPass })).headers;
  };

  void it("keeps the app's cookies at this address, and lets it set none of githost's", async () => {
    const headers = await answer([
      ["set-cookie", "a=1; Domain=apps.example; Path=/"],
      ["set-cookie", `${PASS}=stolen; Path=/`],
      ["set-cookie", "githost_app=stolen"],
    ]);
    assert.deepEqual(headers.getSetCookie(), ["a=1; Path=/"]);
  });

  void it("takes the app's own localhost addresses to the ones a browser reaches", async () => {
    for (const [from, to] of [
      ["http://localhost:5173/login?x=1", HERE + "/login?x=1"],
      ["http://127.0.0.1:3000", "https://m9ix-3000.apps.example"],
      ["/login", "/login"],
      ["https://localhost.evil.example/", "https://localhost.evil.example/"],
      ["https://example.com/", "https://example.com/"],
    ] as const)
      assert.equal((await answer([["location", from]])).get("location"), to);
  });

  void it("is kept by no cache but the browser's, and can't sign the person out", async () => {
    const headers = await answer([
      ["cache-control", "public, max-age=60, s-maxage=600"],
      ["clear-site-data", '"cookies"'],
    ]);
    assert.equal(headers.get("cache-control"), "private, max-age=60");
    assert.equal(headers.get("clear-site-data"), null);
    assert.equal(headers.get("origin-agent-cluster"), "?1");
  });

  void it("is a page that waits for the app while nothing listens", async () => {
    const w = world({
      machine: async () =>
        new Response("", { status: 502, headers: { "x-githost-app": "none" } }),
    });
    const page = await ask(w, "/", { ...PAGE, ...withPass });
    assert.equal(page.status, 502);
    assert.match(await page.text(), /Nothing is running on port 5173 yet/);
    const own = await ask(w, "/", { ...OWN, ...withPass });
    assert.equal(own.headers.get("x-githost-app"), "none");
  });
});

void it("answers nothing at any other host, or where no apps are served", async () => {
  for (const [host, apps] of [
    ["apps.example", APPS],
    ["evil-5173.apps.example", APPS],
    ["m9ix-0.apps.example", APPS],
    ["m9ix-99999.apps.example", APPS],
    ["m9ix-5173.apps.example", ""],
  ] as const) {
    const w = world({ apps });
    const req = new Request(`https://${host}/`, {
      headers: { ...PAGE, ...withPass },
    });
    assert.equal((await serve(req, w.deps, w.grants, NOW)).status, 404);
    assert.deepEqual(w.asked, []);
  }
});

void describe("passes and codes nobody here holds", () => {
  const over = (): World => world({ admit: async () => false });

  void it("are turned away once the address has sent too many, before auth is asked", async () => {
    const w = over();
    const res = await ask(w, "/", { ...PAGE, ...withPass });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "60");
    assert.match(await res.text(), /Too many tries from your network/);
    const own = await ask(w, "/x.js", { ...OWN, ...withPass });
    assert.equal(own.status, 429);
    assert.equal(own.headers.get("retry-after"), "60");
    assert.deepEqual(w.asked, []);
    assert.deepEqual(w.machine, []);
  });

  void it("and so are codes, before one is used", async () => {
    const w = over();
    const res = await ask(w, "/.githost/open?code=c1", {
      ...PAGE,
      cookie: `${STATE}=s1`,
    });
    assert.equal(res.status, 429);
    assert.deepEqual(w.asked, []);
  });

  void it("a pass whose grant is kept here is never charged, and a code is charged once for it and its grant", async () => {
    const w = world();
    await ask(w, "/.githost/open?code=c1", { ...PAGE, cookie: `${STATE}=s1` });
    // Charged before the code was taken, and not again for its grant.
    assert.deepEqual(w.charged, ["first"]);
    assert.deepEqual(
      w.asked.map((a) => a.split(" ")[0]),
      ["pass", "grant"],
    );
    await ask(w, "/", { ...PAGE, ...withPass });
    await ask(w, "/x.js", { ...OWN, ...withPass });
    assert.equal(w.charged.length, 1);
  });

  void it("a grant run out is charged again when it's asked for", async () => {
    const w = world();
    await ask(w, "/", { ...PAGE, ...withPass });
    await ask(w, "/", { ...PAGE, ...withPass }, {}, NOW + 60_000);
    assert.equal(w.charged.length, 2);
  });
});

void describe("a codespace of a person's own", () => {
  const OWN_HERE = "https://harbor-0123456789abcdef-3000.apps.example";
  const at = (w: World, path: string, headers: Record<string, string>) =>
    serve(new Request(OWN_HERE + path, { headers }), w.deps, w.grants, NOW);

  void it("is sent to githost by its own name, and asks for its grant by it", async () => {
    const w = world();
    const res = await at(w, "/", PAGE);
    const to = new URL(res.headers.get("location") ?? "");
    assert.equal(to.searchParams.get("at"), "harbor-0123456789abcdef-3000");
    assert.equal((await at(w, "/x.js", { ...OWN, ...withPass })).status, 200);
    assert.deepEqual(w.asked, ["grant harbor-0123456789abcdef 3000 p1"]);
    assert.equal(
      new URL(w.machine[0]?.url ?? "").href,
      OWN_HERE + "/port/x.js",
    );
  });

  void it("never uses a grant kept for another address, the same pass or not", async () => {
    const w = world();
    await ask(w, "/x.js", { ...OWN, ...withPass });
    await at(w, "/x.js", { ...OWN, ...withPass });
    assert.deepEqual(w.asked, [
      "grant " + String(Number.parseInt("9ix", 36)) + " 5173 p1",
      "grant harbor-0123456789abcdef 3000 p1",
    ]);
  });
});
