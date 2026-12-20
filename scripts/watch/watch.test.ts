import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type Config,
  type Fetch,
  GitHub,
  BACKUP,
  SERVING,
  act,
  backupCheck,
  checks,
  lasted,
  marker,
  readSince,
  survey,
  watched,
} from "./watch.ts";

const REPO = "githost/githost";

/** An instance answering every check as it does when serving, except the names in `failing`. */
function instance(failing: Set<string>, asked: string[] = []): Fetch {
  return async (url) => {
    asked.push(url);
    const path = new URL(url).pathname;
    const name =
      path === "/"
        ? "web"
        : path.endsWith("/meta")
          ? "meta"
          : path.endsWith("info/refs")
            ? "git"
            : "repo";
    if (failing.has(name))
      return { status: 503, text: async () => "Service Unavailable" };
    const body =
      name === "web"
        ? "<!DOCTYPE html><html></html>"
        : name === "meta"
          ? JSON.stringify({ githost_version: "abc" })
          : name === "repo"
            ? JSON.stringify({ full_name: REPO })
            : "001e# service=git-upload-pack\n0000";
    return { status: 200, text: async () => body };
  };
}

const quick = (fetchFn: Fetch, base = "https://githost.ai") =>
  survey({
    fetch: fetchFn,
    base,
    checks: checks(REPO),
    tries: 3,
    retryMs: 0,
    timeoutMs: 1000,
    sleep: async () => {},
    now: () => 0,
  });

void describe("survey", () => {
  void it("passes an instance that serves", async () => {
    const r = await quick(instance(new Set()));
    assert.deepEqual(
      r.map((x) => [x.name, x.ok]),
      [
        ["web", true],
        ["meta", true],
        ["repo", true],
        ["git", true],
      ],
    );
  });

  void it("fails what fails three times, and asks only the failing check again", async () => {
    const asked: string[] = [];
    const r = await quick(instance(new Set(["repo"]), asked));
    assert.deepEqual(
      r.filter((x) => !x.ok).map((x) => [x.name, x.detail]),
      [["repo", "HTTP 503"]],
    );
    assert.equal(asked.length, 4 + 2);
  });

  void it("passes a check that fails once and then answers", async () => {
    let n = 0;
    const flaky: Fetch = async (url, init) =>
      new URL(url).pathname === "/" && n++ === 0
        ? { status: 502, text: async () => "" }
        : instance(new Set())(url, init);
    assert.ok((await quick(flaky)).every((x) => x.ok));
  });

  void it("fails a 200 that isn't the instance (a parked domain, an error page)", async () => {
    const parked: Fetch = async () => ({
      status: 200,
      text: async () => "<html>This domain is for sale</html>",
    });
    const r = await quick(parked);
    assert.deepEqual(
      r.filter((x) => !x.ok).map((x) => x.name),
      ["meta", "repo", "git"],
    );
  });

  void it("fails no answer, and says so", async () => {
    const dead: Fetch = async () => {
      const e = new Error("timed out");
      e.name = "TimeoutError";
      throw e;
    };
    const r = await quick(dead);
    assert.ok(r.every((x) => !x.ok && x.detail === "no answer in 1 s"));
  });
});

void describe("marker and window", () => {
  void it("reads back what it wrote, and nothing from a body without one", () => {
    assert.equal(
      readSince(`text\n${marker("2026-12-17T17:56:00.000Z")}`),
      "2026-12-17T17:56:00.000Z",
    );
    assert.equal(readSince(null), undefined);
    assert.equal(readSince("an issue someone else wrote"), undefined);
  });

  void it("says how long", () => {
    assert.equal(
      lasted("2026-12-17T17:56:00Z", "2026-12-17T18:22:00Z"),
      "26 min",
    );
    assert.equal(
      lasted("2026-12-17T17:00:00Z", "2026-12-17T19:05:00Z"),
      "2 h 5 min",
    );
  });
});

/** GitHub's issues and labels, in memory, behind the same REST paths the watch calls. */
function fakeGitHub() {
  const issues: {
    number: number;
    title: string;
    body: string;
    labels: string[];
    state: string;
    comments: string[];
  }[] = [];
  const labels = new Set<string>();
  const fetchFn = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const reply = (status: number, data: unknown) =>
      new Response(data === undefined ? "" : JSON.stringify(data), { status });
    const p = url.pathname.replace(`/repos/${REPO}`, "");
    const view = (i: (typeof issues)[number]) => ({
      number: i.number,
      body: i.body,
      html_url: `https://github.com/${REPO}/issues/${String(i.number)}`,
      labels: i.labels.map((name) => ({ name })),
    });
    if (method === "POST" && p === "/labels") {
      const name = String(body!["name"]);
      if (labels.has(name)) return reply(422, { message: "already_exists" });
      labels.add(name);
      return reply(201, { name });
    }
    if (method === "GET" && p === "/issues") {
      const label = url.searchParams.get("labels")!;
      return reply(
        200,
        issues
          .filter((i) => i.state === "open" && i.labels.includes(label))
          .map(view),
      );
    }
    if (method === "POST" && p === "/issues") {
      const ls = body!["labels"] as string[];
      if (!ls.every((l) => labels.has(l)))
        return reply(422, { message: "no such label" });
      const i = {
        number: issues.length + 1,
        title: String(body!["title"]),
        body: String(body!["body"]),
        labels: ls,
        state: "open",
        comments: [],
      };
      issues.push(i);
      return reply(201, view(i));
    }
    const m = /^\/issues\/(\d+)(\/comments)?$/.exec(p);
    const issue = m === null ? undefined : issues[Number(m[1]) - 1];
    if (issue !== undefined && method === "POST" && m![2] !== undefined) {
      issue.comments.push(String(body!["body"]));
      return reply(201, {});
    }
    if (issue !== undefined && method === "PATCH") {
      issue.state = String(body!["state"]);
      return reply(200, view(issue));
    }
    return reply(404, { message: `${method} ${url.pathname}` });
  }) as typeof fetch;
  return {
    issues,
    github: new GitHub("https://api.github.test", "t", fetchFn),
  };
}

const config = (github: GitHub, drill = false): Config => ({
  host: "https://githost.ai",
  reads: "githost/githost",
  drill,
  runUrl: "https://github.com/githostai/githost/actions/runs/1",
  github,
  repo: REPO,
});

void describe("act", () => {
  const down = () => quick(instance(new Set(["repo", "git"])));
  const up = () => quick(instance(new Set()));

  void it("opens one outage issue, keeps it while it's down, closes it with the window", async () => {
    const gh = fakeGitHub();
    const cfg = config(gh.github);
    assert.equal(
      (await act(cfg, SERVING, await up(), "2026-12-17T17:50:00Z")).line,
      "up",
    );
    assert.equal(gh.issues.length, 0);

    const opened = await act(
      cfg,
      SERVING,
      await down(),
      "2026-12-17T17:56:00Z",
    );
    assert.equal(opened.state, "down");
    assert.equal(gh.issues.length, 1);
    assert.equal(gh.issues[0]!.title, "githost.ai isn't serving");
    assert.deepEqual(gh.issues[0]!.labels, ["outage"]);
    assert.match(gh.issues[0]!.body, /❌ \*\*repo\*\*/);

    assert.match(
      (await act(cfg, SERVING, await down(), "2026-12-17T18:01:00Z")).line,
      /^still outage, since 2026-12-17T17:56:00Z/,
    );
    assert.equal(gh.issues.length, 1);

    const closed = await act(cfg, SERVING, await up(), "2026-12-17T18:22:00Z");
    assert.match(closed.line, /^up again: closed/);
    assert.equal(gh.issues[0]!.state, "closed");
    assert.match(
      gh.issues[0]!.comments[0]!,
      /from 2026-12-17T17:56:00Z to 2026-12-17T18:22:00Z \(about 26 min/,
    );

    await act(cfg, SERVING, await down(), "2026-12-17T19:00:00Z");
    assert.equal(gh.issues.length, 2, "a new outage is a new issue");
  });

  void it("a drill opens an outage issue marked as a drill, and the ordinary watch closes it ten minutes on", async () => {
    const gh = fakeGitHub();
    const failing = await quick(
      async () => ({ status: 404, text: async () => "not found" }),
      "https://githost.ai/watch-drill",
    );
    await act(
      config(gh.github, true),
      SERVING,
      failing,
      "2026-12-17T20:00:00Z",
    );
    assert.equal(gh.issues[0]!.title, "[drill] githost.ai isn't serving");
    assert.deepEqual(gh.issues[0]!.labels, ["outage", "drill"]);
    assert.match(gh.issues[0]!.body, /^A drill:/);
    assert.equal(
      gh.issues[0]!.state,
      "open",
      "the drill's own run leaves it for the ordinary watch to close",
    );

    await act(config(gh.github), SERVING, await up(), "2026-12-17T20:09:59Z");
    assert.equal(
      gh.issues[0]!.state,
      "open",
      "long enough for whoever looks every five minutes",
    );
    await act(config(gh.github), SERVING, await up(), "2026-12-17T20:10:00Z");
    assert.equal(gh.issues[0]!.state, "closed");
    assert.match(gh.issues[0]!.comments[0]!, /^The drill is over/);
    assert.doesNotMatch(gh.issues[0]!.comments[0]!, /was down/);
  });

  void it("a real outage while a drill's issue is open closes the drill's and opens its own", async () => {
    const gh = fakeGitHub();
    const failing = await quick(
      async () => ({ status: 404, text: async () => "" }),
      "https://githost.ai/watch-drill",
    );
    await act(
      config(gh.github, true),
      SERVING,
      failing,
      "2026-12-17T20:00:00Z",
    );
    await act(config(gh.github), SERVING, await down(), "2026-12-17T20:05:00Z");
    assert.deepEqual(
      gh.issues.map((i) => [i.title, i.state]),
      [
        ["[drill] githost.ai isn't serving", "closed"],
        ["githost.ai isn't serving", "open"],
      ],
    );
  });
});

void describe("the backup's age", () => {
  const HOUR = 3_600_000;
  const NOW = Date.parse("2026-12-19T20:00:00Z");
  const judge = (status: number, body: unknown, hours = 13) =>
    backupCheck(hours, () => NOW).judge(status, JSON.stringify(body));

  void it("passes one within the limit, and fails one past it, saying how old", () => {
    assert.equal(judge(200, { at: NOW - 13 * HOUR }), undefined);
    assert.match(
      judge(200, { at: NOW - 13 * HOUR - 60_000 }) ?? "",
      /made 2026-12-19T06:59:00\.000Z, 13 h 1 min ago \(the limit is 13 h\)/,
    );
    assert.match(judge(200, { at: NOW - 60_000 }, 0) ?? "", /the limit is 0 h/);
  });

  void it("fails an instance with none, and an answer that doesn't say", () => {
    assert.equal(judge(200, { at: null }), "no backup has read back whole yet");
    assert.equal(judge(200, {}), "200, but no time of a backup");
    assert.equal(judge(404, {}), "HTTP 404");
  });

  void it("has an issue of its own beside an outage's, opened and closed", async () => {
    const gh = fakeGitHub();
    const cfg = config(gh.github);
    const seen = (ok: boolean) => [
      { name: "backup" as const, url: "u", ok, detail: "d" },
    ];
    await act(
      cfg,
      SERVING,
      await quick(instance(new Set(["repo"]))),
      "2026-12-19T10:00:00Z",
    );
    await act(cfg, BACKUP, seen(false), "2026-12-19T10:00:00Z");
    assert.deepEqual(
      gh.issues.map((i) => [i.title, i.labels]),
      [
        ["githost.ai isn't serving", ["outage"]],
        ["githost.ai has no recent good backup", ["backup"]],
      ],
    );
    await act(cfg, BACKUP, seen(true), "2026-12-19T12:00:00Z");
    assert.deepEqual(
      gh.issues.map((i) => i.state),
      ["open", "closed"],
    );
    assert.match(gh.issues[1]!.comments[0]!, /has a recent good backup again/);
  });

  void it("is drilled as a drill, and never says backups had stopped", async () => {
    const gh = fakeGitHub();
    const seen = (ok: boolean) => [
      { name: "backup" as const, url: "u", ok, detail: "d" },
    ];
    await act(
      config(gh.github, true),
      BACKUP,
      seen(false),
      "2026-12-19T10:00:00Z",
    );
    assert.deepEqual(gh.issues[0]!.labels, ["backup", "drill"]);
    assert.match(gh.issues[0]!.body, /^A drill:/);
    await act(config(gh.github), BACKUP, seen(true), "2026-12-19T10:10:00Z");
    assert.equal(gh.issues[0]!.state, "closed");
    assert.match(gh.issues[0]!.comments[0]!, /Backups hadn't stopped/);
  });
});

void describe("which instance a watch is for", () => {
  const theirs = {
    WATCH_HOST: "https://git.example.com",
    WATCH_REPO: "team/app",
  };
  void it("is githost.ai with nothing set only in githost's own mirror", () => {
    assert.deepEqual(watched("githostai/githost", {}), {
      host: "https://githost.ai",
      reads: "githost/githost",
    });
    assert.throws(() => watched("someone/githost", {}), /WATCH_HOST isn't set/);
  });
  void it("is what the variables say", () => {
    assert.deepEqual(watched("someone/githost", theirs), {
      host: "https://git.example.com",
      reads: "team/app",
    });
  });
  void it("is refused when one is missing, empty or mistyped, by name", () => {
    for (const [vars, said] of [
      [{ ...theirs, WATCH_REPO: undefined }, /WATCH_REPO isn't set/],
      [{ ...theirs, WATCH_REPO: "" }, /WATCH_REPO isn't set/],
      [{ ...theirs, WATCH_REPO: "app" }, /WATCH_REPO is "app"/],
      [{ ...theirs, WATCH_HOST: "git.example.com" }, /WATCH_HOST is "git/],
      [{ ...theirs, WATCH_HOST: "https://git.example.com/" }, /WATCH_HOST is/],
    ] as const)
      assert.throws(() => watched("someone/githost", vars), said);
  });
});
