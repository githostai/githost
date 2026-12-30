// The way out to GitHub while a project's code is fetched (github-door.ts): the two calls it lets through, for the one
// project the repository names, and a token that goes to GitHub alone.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sealBox } from "@githost/lib/sealed-box";
import { makeKeys, x25519Ring } from "../../../config/keys.ts";
import * as GithubDoor from "../src/github-door.ts";
import { held } from "./judged.ts";

const TOKEN = "github_pat_made-up-0123456789";
const AT = { repoId: 12, jobId: "3f0c" };
const ring = x25519Ring("k1");
const LIST = "/mona/hello.git/info/refs?service=git-upload-pack";
const PACK = "/mona/hello.git/git-upload-pack";

const sealed = (at: GithubDoor.Props = AT): Promise<string> =>
  sealBox(JSON.stringify(ring.public), GithubDoor.boxContext(at), TOKEN);

async function through(
  method: string,
  path: string,
  o: {
    readonly answer?: GithubDoor.Answer | Error;
    readonly github?: Response;
    readonly headers?: Record<string, string>;
    readonly host?: string;
  } = {},
): Promise<{ sent: Request[]; response: Response }> {
  const sent: Request[] = [];
  const answer = o.answer ?? {
    may: true,
    repository: "mona/hello",
    box: null,
  };
  const response = await GithubDoor.githubDoor(
    new Request(`http://${o.host ?? "github.com"}${path}`, {
      method,
      ...(o.headers === undefined ? {} : { headers: o.headers }),
    }),
    {
      ...AT,
      ask: () =>
        answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve(answer),
      opens: JSON.stringify(ring.ring),
      send: (request) => {
        sent.push(request);
        return Promise.resolve(o.github ?? new Response("ok"));
      },
    },
  );
  return { sent, response };
}

void describe("the door to GitHub", () => {
  void it("lets a fetch's two calls through to github.com alone, with nothing of the caller's but git's own headers", async () => {
    const headers = {
      "git-protocol": "version=2",
      "user-agent": "git/githost-fetch",
      authorization: "Basic bWluZQ==",
      cookie: "a=b",
      "x-other": "no",
    };
    const list = await through("GET", LIST, { headers });
    assert.equal(list.sent[0]?.url, "https://github.com" + LIST);
    assert.equal(list.sent[0].redirect, "manual");
    assert.deepEqual(Object.fromEntries(list.sent[0].headers), {
      "accept-encoding": "identity",
      "git-protocol": "version=2",
      "user-agent": "git/githost-fetch",
    });
    const pack = await through("POST", PACK, { headers });
    assert.equal(pack.sent[0]?.url, "https://github.com" + PACK);
    assert.equal(await pack.response.text(), "ok");
  });

  void it("refuses every other call before GitHub is asked", async () => {
    for (const [method, path] of [
      ["GET", "/mona/other.git/info/refs?service=git-upload-pack"],
      ["GET", "/mona/hello.git/info/refs?service=git-receive-pack"],
      ["GET", "/mona/hello.git/info/refs"],
      ["GET", LIST + "&x=1"],
      ["POST", LIST],
      ["POST", "/mona/hello.git/git-receive-pack"],
      ["POST", PACK + "?x=1"],
      ["GET", PACK],
      ["PUT", PACK],
      ["GET", "/x/../mona/other.git/info/refs?service=git-upload-pack"],
      ["GET", "/mona/hello.git/%2e%2e/info/refs?service=git-upload-pack"],
      ["GET", "//evil.example" + LIST],
      ["GET", "/login/oauth/authorize"],
      ["GET", "/"],
    ] as const) {
      const { sent, response } = await through(method, path);
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.equal(sent.length, 0, `${method} ${path}`);
    }
    const elsewhere = await through("GET", LIST, { host: "api.github.com" });
    assert.equal(elsewhere.response.status, 403);
    assert.equal(elsewhere.sent.length, 0);
  });

  void it("asks the repository each time: refused once it says no, or names what isn't a project", async () => {
    const answers: GithubDoor.Answer[] = [
      { may: false },
      { may: true, repository: "mona/..", box: null },
      { may: true, repository: "mona/hello.git/../..", box: null },
      { may: true, repository: "hello", box: null },
    ];
    for (const answer of answers) {
      const { sent, response } = await through("POST", PACK, { answer });
      assert.equal(response.status, 403);
      assert.equal(sent.length, 0);
    }
    const lost = await through("POST", PACK, { answer: new Error("no") });
    assert.equal(lost.response.status, 503);
    assert.equal(lost.sent.length, 0);
  });

  void it("adds the token to the call, and sends nothing when it was sealed for another fetch", async () => {
    const answer = {
      may: true,
      repository: "mona/hello",
      box: await sealed(),
    } as const;
    const { sent, response } = await through("GET", LIST, { answer });
    assert.equal(
      sent[0]?.headers.get("authorization"),
      `Basic ${btoa("x-access-token:" + TOKEN)}`,
    );
    assert.equal(response.status, 200);
    for (const at of [
      { ...AT, repoId: 13 },
      { ...AT, jobId: "other" },
    ]) {
      const wrong = await through("GET", LIST, {
        answer: { ...answer, box: await sealed(at) },
      });
      assert.equal(wrong.response.status, 503);
      assert.equal(wrong.sent.length, 0);
    }
  });

  void it("follows no redirect, and hands back only its status and nothing GitHub said beside it", async () => {
    for (const status of [301, 302, 307, 401, 403, 404, 429, 500]) {
      const { sent, response } = await through("GET", LIST, {
        github: new Response(`it was ${TOKEN}`, {
          status,
          headers: {
            location: "https://evil.example/" + TOKEN,
            "www-authenticate": "Basic",
            "set-cookie": "a=b",
          },
        }),
      });
      assert.equal(sent.length, 1);
      assert.equal(response.status, status);
      assert.deepEqual([...response.headers], []);
      assert.equal(await response.text(), "");
    }
    const { response } = await through("GET", LIST, {
      github: new Response("refs", {
        headers: { "content-type": "application/x-git", "x-request": TOKEN },
      }),
    });
    assert.deepEqual(
      [...response.headers],
      [["content-type", "application/x-git"]],
    );
    assert.equal(await response.text(), "refs");
  });
});

void describe("asking the repository", () => {
  void it("goes to githost on a claim its route takes", async () => {
    const engine = makeKeys().service.engine;
    assert.ok(engine !== undefined);
    const bodies: unknown[] = [];
    const answer = await GithubDoor.ask(
      {
        origin: "https://githost.example",
        serviceKeys: engine,
        send: async (request) => {
          held(request.method, request.url, (name) =>
            request.headers.get(name),
          );
          bodies.push(await request.json());
          return Response.json({ may: false });
        },
      },
      { repoId: 12, jobId: "j1" },
    );
    assert.deepEqual(answer, { may: false });
    assert.deepEqual(bodies, [{ repoId: 12, jobId: "j1" }]);
  });
});
