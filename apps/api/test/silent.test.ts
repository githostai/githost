// A request about a repository that isn't answering (rest/silent-http.ts, githost#787).
import { describe, expect, it } from "vitest";
import { nodeId } from "@githost/github-shapes/ids";
import { API_ROUTES } from "../src/routes.ts";
import { handleApiRequest } from "../src/service.ts";
import { type Answer, fakeWorld, field } from "./fakes.ts";
import { call } from "./http.ts";

const PIN = "/api/v3/repos/acceptance/pin";

/** One answer, where the repository is silent and its owner's Tenant says who reads it; undefined: silent too. */
async function ask(
  readable: boolean | undefined,
  method: "GET" | "POST",
  path: string,
  who: "person" | "nobody" = "person",
  publicRepos: readonly number[] = [],
) {
  const w = fakeWorld({
    publicRepos,
    repo: () => {
      throw new Error("Durable Object reset: https://repo/internal");
    },
    tenant: (s) => {
      if (s.path !== "/projects/standing") return undefined;
      if (readable === undefined) throw new Error("Durable Object reset");
      return {
        status: 200,
        body: {
          standing: "outside",
          cap: null,
          membersOnly: null,
          unasked: [],
          teams: [],
          readable: readable ? field(s.body, "repos") : [],
        },
      };
    },
  });
  const r = await call(w, method, path, {
    ...(who === "person" ? { auth: "Bearer " + w.accounts.person.token } : {}),
    ...(method === "POST" ? { body: { body: "Hello" } } : {}),
  });
  return {
    status: r.status,
    after: r.headers.get("retry-after"),
    text: JSON.stringify(r.body),
  };
}

/** A read of `path` of a repository that says nothing at all: its status, its answer, how long it took, and who was asked. */
async function quietly(
  path: string,
  {
    as,
    readable = false,
    method = "GET",
  }: { as?: "person"; readable?: boolean; method?: "GET" | "POST" } = {},
  publicRepos: readonly number[] = [],
) {
  const w = fakeWorld({
    publicRepos,
    repo: () => new Promise(() => undefined),
    tenant: (s) =>
      s.path === "/projects/standing"
        ? {
            status: 200,
            body: {
              standing: "outside",
              cap: null,
              membersOnly: null,
              unasked: [],
              teams: [],
              readable: readable ? field(s.body, "repos") : [],
            },
          }
        : undefined,
  });
  const began = Date.now();
  const r = await call(w, method, path, {
    ...(as === undefined ? {} : { auth: "Bearer " + w.accounts.person.token }),
    ...(method === "POST" ? { body: { body: "Hello" } } : {}),
  });
  return {
    status: r.status,
    text: JSON.stringify(r.body),
    ms: Date.now() - began,
    asked: w.sent
      .filter((s) => s.to !== "repo" && s.to !== "repo-service")
      .map((s) => s.to + " " + s.path)
      .toSorted(),
  };
}

describe("a read of a repository that says nothing", () => {
  const missing = "/api/v3/repos/acceptance/nowhere";
  for (const below of ["", "/issues/5", "/pulls", "/agents/now"])
    it(
      "signed out, is a missing name's in every step: GET …" + below,
      async () => {
        const none = await quietly(missing + below);
        const hidden = await quietly(PIN + below);
        expect([hidden.status, hidden.text]).toEqual([404, none.text]);
        expect(hidden.ms).toBeLessThan(2_000);
        expect(hidden.asked).toEqual(none.asked);
        expect(none.asked).toContain("facts public");
      },
    );

  it("signed in, is not found soon to somebody its owner's Tenant doesn't know, a write too, and waited for by a reader", async () => {
    for (const [method, path] of [
      ["GET", "/issues/5"],
      ["POST", "/issues/5/comments"],
    ] as const) {
      const hidden = await quietly(PIN + path, { as: "person", method });
      expect(hidden.status).toBe(404);
      expect(hidden.ms).toBeLessThan(3_000);
    }
    const reader = await quietly(PIN + "/issues/5", {
      as: "person",
      readable: true,
    });
    expect(reader.status).toBe(503);
    expect(reader.text).toContain("acceptance/pin isn't answering just now");
  }, 20_000);

  it("signed out, is waited for and named where it's public", async () => {
    const open = await quietly(PIN + "/issues/5", {}, [501]);
    expect(open.status).toBe(503);
    expect(open.text).toContain("acceptance/pin isn't answering just now");
  }, 20_000);
});

describe("a repository that isn't answering", () => {
  it("is named to whoever reads it, with when to try again, and nothing of githost's insides", async () => {
    const read = await ask(true, "GET", PIN + "/issues/5");
    expect([read.status, read.after]).toEqual([503, "60"]);
    expect(read.text).toContain("acceptance/pin isn't answering just now");
    expect(read.text).not.toContain("look before you send it again");
    expect(read.text).not.toContain("https://repo");
    const wrote = await ask(true, "POST", PIN + "/issues/5/comments");
    expect(wrote.status).toBe(503);
    expect(wrote.text).toContain("look before you send it again");
  });

  it("is missing to anybody else, word for word", async () => {
    for (const who of ["person", "nobody"] as const) {
      const hidden = await ask(false, "GET", PIN + "/issues/5", who);
      const missing = await ask(
        false,
        "GET",
        "/api/v3/repos/acceptance/nowhere/issues/5",
        who,
      );
      expect(hidden.status).toBe(404);
      expect(hidden).toEqual(missing);
    }
  });

  it("reads the same signed out whether its owner's Tenant answers or not: missing, or by name if it's public", async () => {
    const at = PIN + "/issues/5";
    const missing = await ask(
      undefined,
      "GET",
      "/api/v3/repos/acceptance/nowhere/issues/5",
      "nobody",
    );
    expect(missing.status).toBe(404);
    expect(await ask(undefined, "GET", at, "nobody")).toEqual(missing);
    const open = await ask(undefined, "GET", at, "nobody", [501]);
    expect(open.status).toBe(503);
    expect(open.text).toContain("acceptance/pin isn't answering just now");
  });

  it("isn't named where its owner's Tenant is silent too", async () => {
    const r = await ask(undefined, "GET", PIN + "/issues/5");
    expect(r.status).toBe(503);
    expect(r.text).toContain("Part of githost isn't answering just now");
    expect(r.text).not.toContain("acceptance");
  });
});

describe("GraphQL, asked about a repository that isn't answering", () => {
  const VIEW =
    'query{repository(owner:"acceptance",name:"NAME"){issue(number:5){title}}}';
  const COMMENT = `mutation{addComment(input:{subjectId:"${nodeId("Issue", { owner: "acceptance", name: "pin", id: 501 }, 5)}",body:"Hello"}){clientMutationId}}`;
  /** One answer: `quiet`, a repository that says nothing at all; else one whose calls fail. */
  const graphql = async (
    query: string,
    readable: boolean,
    { quiet = false, opens = false } = {},
  ) => {
    const w = fakeWorld({
      repo: (s) => {
        if (opens && s.path === "/") return undefined;
        if (quiet) return new Promise(() => undefined);
        throw new Error("Durable Object reset: https://repo/internal");
      },
      tenant: (s) =>
        s.path === "/projects/standing"
          ? {
              status: 200,
              body: {
                standing: "outside",
                cap: null,
                membersOnly: null,
                unasked: [],
                teams: [],
                readable: readable ? field(s.body, "repos") : [],
              },
            }
          : undefined,
    });
    const began = Date.now();
    const r = await call(w, "POST", "/api/graphql", {
      auth: "Bearer " + w.accounts.person.token,
      body: { query },
    });
    return {
      status: r.status,
      text: JSON.stringify(r.body),
      ms: Date.now() - began,
    };
  };

  it("names it to whoever reads it, in the message gh prints", async () => {
    const r = await graphql(VIEW.replace("NAME", "pin"), true);
    expect(r.status).toBe(503);
    expect(r.text).toContain("acceptance/pin isn't answering just now");
    expect(r.text).not.toContain("look before you send it again");
    expect(r.text).not.toContain("https://repo");
  });

  it("answers anybody else as for a name nobody made, and as soon", async () => {
    const missing = await graphql(VIEW.replace("NAME", "nowhere"), false);
    expect(missing.text).toContain("NOT_FOUND");
    for (const quiet of [false, true]) {
      const hidden = await graphql(VIEW.replace("NAME", "pin"), false, {
        quiet,
      });
      expect(hidden.status).toBe(missing.status);
      expect(hidden.text.replaceAll("pin", "nowhere")).toBe(missing.text);
      expect(hidden.ms).toBeLessThan(3_000);
    }
  });

  it("answers the whole with it where only part went unanswered, and says a change may have gone through", async () => {
    const read = await graphql(VIEW.replace("NAME", "pin"), true, {
      opens: true,
    });
    expect(read.status).toBe(503);
    expect(read.text).toContain("acceptance/pin isn't answering just now");
    expect(read.text).not.toContain("look before you send it again");
    const wrote = await graphql(COMMENT, true, { opens: true });
    expect(wrote.status).toBe(503);
    expect(wrote.text).toContain("look before you send it again");
  });
});

/** `method path` by somebody who may know of the repository until what they ask is done there, which takes a while. */
async function endingSight(
  method: string,
  path: string,
  { answers = true, reader = true, body }: Ending = {},
) {
  let reads = reader;
  let done = 0;
  const work = async (): Promise<Answer> => {
    done += 1;
    reads = false;
    await new Promise((r) => setTimeout(r, 1_000));
    if (!answers) throw new Error("Durable Object reset");
    return method === "DELETE"
      ? { status: 204, body: null }
      : { status: 200, body: { role: "read", refs: null, paths: null } };
  };
  const w = fakeWorld({
    repo: (s) => (s.method === "GET" ? undefined : work()),
    tenant: (s) =>
      s.path === "/projects/standing"
        ? {
            status: 200,
            body: {
              standing: "outside",
              cap: null,
              membersOnly: null,
              unasked: [],
              teams: [],
              readable: reads ? field(s.body, "repos") : [],
            },
          }
        : s.method === "GET" || !s.path.startsWith("/reach/")
          ? undefined
          : work(),
  });
  const r = await call(w, method, path, {
    auth: "Bearer " + w.accounts.person.token,
    ...(body === undefined ? {} : { body }),
  });
  return { status: r.status, text: JSON.stringify(r.body), done };
}

interface Ending {
  readonly answers?: boolean;
  readonly reader?: boolean;
  readonly body?: unknown;
}

describe("a request that ends what its own caller may know (githost#853)", () => {
  const ENDS = [
    ["DELETE", PIN, undefined],
    ["DELETE", PIN + "/collaborators/mona", undefined],
    ["PUT", PIN + "/collaborators/mona", { permission: "pull" }],
    ["POST", PIN + "/transfer", { new_owner: "mona" }],
  ] as const;
  for (const [method, path, body] of ENDS) {
    it(
      "answers what it did, however long it takes: " + method + " " + path,
      async () => {
        const r = await endingSight(method, path, { body });
        expect(r.done, r.text).toBeGreaterThan(0);
        expect(r.status, r.text).toBeLessThan(300);
      },
    );

    it(
      "does nothing for somebody who may not know of it: " +
        method +
        " " +
        path,
      async () => {
        const r = await endingSight(method, path, { body, reader: false });
        expect([r.status, r.done]).toEqual([404, 0]);
      },
    );
  }

  it("is still refused, not missing, to a stranger on a public repository, which anybody may know of", async () => {
    const w = fakeWorld({
      publicRepos: [501],
      repo: (s) =>
        s.method === "DELETE"
          ? { status: 403, body: { type: "forbidden", message: "admin only" } }
          : undefined,
      tenant: (s) =>
        s.path === "/projects/standing"
          ? {
              status: 200,
              body: {
                standing: "outside",
                cap: null,
                membersOnly: null,
                unasked: [],
                teams: [],
                // The Tenant counts a public one as read by anybody.
                readable: field(s.body, "repos"),
              },
            }
          : undefined,
    });
    const r = await call(w, "DELETE", PIN, {
      auth: "Bearer " + w.accounts.person.token,
    });
    expect([r.status, field(r.body, "message")]).toEqual([403, "admin only"]);
  });

  it("says it may have gone through where the repository stopped answering", async () => {
    const r = await endingSight("DELETE", PIN, { answers: false });
    expect(r.status).toBe(503);
    expect(r.text).toContain("look before you send it again");
  });
});

/** The answer to `method path` by somebody who reads nothing private here, its body arriving over `over` ms. */
async function sentSlowly(method: string, path: string, over: number) {
  const missing: Answer = {
    status: 404,
    body: { type: "not-found", message: "Not Found" },
  };
  const w = fakeWorld({
    repo: () => missing,
    tenant: (s) =>
      s.path === "/projects/standing"
        ? {
            status: 200,
            body: {
              standing: "outside",
              cap: null,
              membersOnly: null,
              unasked: [],
              teams: [],
              readable: [],
            },
          }
        : missing,
  });
  const [open, close] = ["{", "}"].map((c) => new TextEncoder().encode(c));
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      c.enqueue(open);
      await new Promise((r) => setTimeout(r, over));
      c.enqueue(close);
      c.close();
    },
  });
  const began = Date.now();
  const r = await handleApiRequest(
    new Request("http://localhost:7800" + path, {
      method,
      headers: {
        authorization: "Bearer " + w.accounts.person.token,
        "cf-connecting-ip": "203.0.113.7",
        "content-type": "application/json",
      },
      body,
    }),
    w.bindings,
    () => undefined,
  );
  return {
    said: String(r.status) + " " + (await r.text()),
    waited: Date.now() - began >= over,
  };
}

it("a body sent slowly gets one answer, as soon, for a repository its sender can't read and a name nothing has", async () => {
  const OVER = 2_500;
  const routes = API_ROUTES.filter(
    (r) =>
      r.path.startsWith("/api/v3/repos/:owner/:repo") && r.method !== "GET",
  );
  expect(routes.length).toBeGreaterThan(150);
  const differ: string[] = [];
  const compare = async (r: (typeof routes)[number]): Promise<void> => {
    const at = (name: string): string =>
      r.path
        .replace(":owner/:repo", "acceptance/" + name)
        .replace(/[:*](\w+)/g, (_, param: string) =>
          /number|_id$/.test(param) ? "5" : "x",
        );
    const [hidden, none] = await Promise.all([
      sentSlowly(r.method, at("pin"), OVER),
      sentSlowly(r.method, at("nowhere"), OVER),
    ]);
    if (hidden.said !== none.said || hidden.waited !== none.waited)
      differ.push(
        `${r.method} ${r.path}: ${JSON.stringify(hidden)}, ${JSON.stringify(none)}`,
      );
  };
  for (let i = 0; i < routes.length; i += 40)
    await Promise.all(routes.slice(i, i + 40).map(compare));
  expect(differ).toEqual([]);
}, 60_000);
