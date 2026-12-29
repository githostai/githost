// A page of GitHub asked for as githost's own app (src/github/github-page-ops.ts), with a GitHub that the test
// answers for. What must never happen: the secret going anywhere but api.github.com, and githost asking on after GitHub
// said to stop, since people sign in with the same app.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as GithubPageOps from "../../src/github/github-page-ops.ts";

const PAGE =
  "https://api.github.com/repos/mona/hello/issues?state=all&per_page=100";
const [MINA, OMAR] = [101, 102];
/** The app's secret, and the ID and secret as they're sent. */
const SECRET = "fixture-github-secret";
const BASIC = btoa("fixture-github-client:" + SECRET);
/** What GitHub answers, and every request it was sent. */
let answer: () => Response;
let asked: Request[] = [];
/** Each test counts apart. */
let test = 0;

const page = (left = 4_500): Response =>
  Response.json([{ number: 1 }], {
    headers: {
      link: '<https://api.github.com/repositories/7/issues?page=2>; rel="next"',
      "x-ratelimit-remaining": String(left),
      "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1800),
      "set-cookie": "theirs=1",
    },
  });

/** This test's own counts. */
const limits = (): typeof env.LimitDomain => ({
  getByName: (key) => env.LimitDomain.getByName(`test-${String(test)}/${key}`),
});

const ask = (
  accountId = MINA,
  url = PAGE,
  vars: Partial<typeof env> = {},
): Promise<Response> =>
  GithubPageOps.readPage(
    { ...env, LimitDomain: limits(), ...vars },
    url,
    accountId,
  );

const statusOf = (res: Response): string | null =>
  res.headers.get("x-github-status");

const secondsOf = (res: Response): number =>
  Number(res.headers.get("retry-after"));

/** Whether anybody's copy is let through now, without GitHub being asked where it isn't. */
async function stoppedFor(accountId: number): Promise<number | undefined> {
  const before = asked.length;
  answer = page;
  const res = await ask(accountId);
  if (statusOf(res) === "200") return undefined;
  expect(statusOf(res)).toBe("429");
  expect(asked).toHaveLength(before);
  return secondsOf(res);
}

beforeEach(() => {
  test += 1;
  asked = [];
  answer = page;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    asked.push(new Request(url, init));
    return Promise.resolve(answer());
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("asking GitHub as the app", () => {
  it("sends the app's ID and secret to GitHub, and gives back the page and what a copy reads of its headers", async () => {
    const res = await ask();
    expect(asked).toHaveLength(1);
    expect(asked[0]?.url).toBe(PAGE);
    expect(asked[0]?.redirect).toBe("manual");
    expect(asked[0]?.headers.get("authorization")).toBe("Basic " + BASIC);
    expect(statusOf(res)).toBe("200");
    expect(res.headers.get("link")).toContain("page=2");
    expect(res.headers.get("x-ratelimit-remaining")).toBe("4500");
    expect(res.headers.has("set-cookie")).toBe(false);
    expect(await res.json()).toEqual([{ number: 1 }]);
  });

  it("asks for nothing that no copy reads", async () => {
    for (const url of [
      "",
      "https://api.github.com/user",
      "https://api.github.com/rate_limit",
      "https://api.github.com/repos/mona",
      "https://api.github.com/repos/mona/hello/contents/a",
      "https://api.github.com/repos/mona/hello/issues/../../../user",
      "https://api.github.com/repos/mona/hello/issues/%2e%2e/keys",
      "https://api.github.com.example.test/repos/mona/hello/issues",
      "https://a@api.github.com/repos/mona/hello/issues",
      "http://api.github.com/repos/mona/hello/issues",
      "https://github.com/repos/mona/hello/issues",
    ])
      await expect(ask(MINA, url), url).rejects.toMatchObject({ status: 422 });
    expect(asked).toHaveLength(0);
    for (const rest of [
      "",
      "/pulls/7/reviews?per_page=100",
      "/releases/latest",
    ])
      expect(
        statusOf(
          await ask(MINA, "https://api.github.com/repos/mona/hello" + rest),
        ),
      ).toBe("200");
  });

  it("has no app where people sign in at a GitHub Enterprise Server, or not with GitHub", async () => {
    for (const vars of [
      {
        AUTH_GITHUB_URL: "https://git.example.test",
        AUTH_GITHUB_API_URL: "https://git.example.test/api/v3",
      },
      { AUTH_GITHUB_URL: "https://git.example.test" },
      { AUTH_GITHUB_API_URL: "https://git.example.test/api/v3" },
      { GITHUB_CLIENT_SECRET: undefined },
    ])
      await expect(ask(MINA, PAGE, vars)).rejects.toMatchObject({
        status: 404,
        type: "no-app",
      });
    expect(asked).toHaveLength(0);
  });

  it("stops every copy when GitHub says to stop, for as long as it says", async () => {
    const reset = Math.floor(Date.now() / 1000) + 1800;
    for (const [said, least, most] of [
      [
        new Response("", {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(reset),
          },
        }),
        1700,
        1801,
      ],
      [
        new Response("", { status: 429, headers: { "retry-after": "120" } }),
        100,
        120,
      ],
      // For a minute where it doesn't say.
      [new Response("", { status: 429 }), 40, 60],
      [
        Response.json(
          { message: "You have exceeded a secondary rate limit." },
          { status: 403, headers: { "x-ratelimit-remaining": "4000" } },
        ),
        40,
        60,
      ],
    ] as const) {
      test += 1000;
      answer = () => said;
      const res = await ask(MINA);
      expect(statusOf(res)).toBe("429");
      expect(secondsOf(res)).toBeGreaterThan(least);
      expect(secondsOf(res)).toBeLessThanOrEqual(most);
      const other = await stoppedFor(OMAR);
      expect(other).toBeGreaterThan(least);
      expect(other).toBeLessThanOrEqual(most);
    }
  });

  it("stops while GitHub still has a fifth of the hour left, and gives the page it had", async () => {
    answer = () => page(1_000);
    await ask();
    expect(await stoppedFor(OMAR)).toBeUndefined();
    answer = () => page(999);
    const last = await ask();
    expect(statusOf(last)).toBe("200");
    expect(await last.json()).toEqual([{ number: 1 }]);
    expect(await stoppedFor(OMAR)).toBeGreaterThan(1700);
  });

  it("stops for an hour where GitHub doesn't accept the app, and never says it's somebody's token", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    answer = () => new Response("Bad credentials", { status: 401 });
    expect(statusOf(await ask())).toBe("429");
    expect(await stoppedFor(OMAR)).toBeGreaterThan(3500);
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(BASIC);
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it("stops for two hours at most, whatever GitHub says", async () => {
    for (const headers of [
      { "retry-after": "99999999" },
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "99999999999" },
    ]) {
      test += 1000;
      answer = () => new Response("", { status: 403, headers });
      expect(secondsOf(await ask())).toBe(7200);
      expect(await stoppedFor(OMAR)).toBeLessThanOrEqual(7200);
    }
  });

  it("logs when GitHub doesn't count them as an app's", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const says = (limit: string) => () =>
      Response.json([], { headers: { "x-ratelimit-limit": limit } });
    answer = says("5000");
    await ask();
    expect(error).not.toHaveBeenCalled();
    answer = says("60");
    await ask();
    expect(error).toHaveBeenCalledOnce();
    expect(String(error.mock.calls[0])).toContain("60 requests an hour");
    error.mockRestore();
  });

  it("goes on for the others where one repository isn't shown", async () => {
    for (const status of [301, 403, 404, 410, 451, 500]) {
      answer = () => new Response("{}", { status });
      const res = await ask();
      expect(statusOf(res)).toBe(String(status));
      expect(await res.text()).toBe("");
      expect(await stoppedFor(OMAR)).toBeUndefined();
    }
  });

  it("answers 502 where GitHub gives no answer", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("refused")));
    await expect(ask()).rejects.toMatchObject({ status: 502 });
  });

  it("gives an account a thousand an hour, and all of them four", async () => {
    const spend = async (
      key: string,
      name: "GithubCopyLimiter" | "GithubAppLimiter",
      n: number,
    ) => {
      const limit = limits().getByName(key);
      await Promise.all(Array.from({ length: n }, () => limit.charge(name)));
    };
    await spend(`github-copy:${String(MINA)}`, "GithubCopyLimiter", 1_000);
    expect(await stoppedFor(MINA)).toBe(300);
    expect(await stoppedFor(OMAR)).toBeUndefined();
    // Omar's was one of them.
    await spend("github-app", "GithubAppLimiter", 3_999);
    expect(await stoppedFor(OMAR)).toBe(300);
  });
});
