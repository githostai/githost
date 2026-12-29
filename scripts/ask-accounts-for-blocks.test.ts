// The one-time round that has each account's object start and tell the directory whom it blocks (githost#1176): it asks
// every person and organization, a page at a time, and stops at the first that githost fails to answer for.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";

/** 603 accounts, every fourth an agent; `u0001`'s object was never made, and `broken` answers 500. */
async function round(
  broken?: string,
  args: readonly string[] = [],
): Promise<{
  code: number;
  out: unknown;
  asked: string[];
}> {
  const names = Array.from({ length: 603 }, (_, i) => {
    const login = `u${String(i).padStart(4, "0")}`;
    return i % 4 === 3 ? `${login}/bot` : login;
  });
  const asked: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/api/admin/export/accounts") {
      const after = url.searchParams.get("after") ?? "";
      const page = names
        .filter((n) => n > after)
        .slice(0, Number(url.searchParams.get("limit")));
      res.end(
        JSON.stringify(
          page.map((name) => ({
            name,
            id: names.indexOf(name),
            type: name.includes("/") ? "Bot" : "User",
          })),
        ),
      );
      return;
    }
    const login =
      /^\/api\/admin\/accounts\/([^/]+)\/refused$/.exec(url.pathname)?.[1] ??
      "";
    asked.push(login);
    res.statusCode = login === "u0001" ? 404 : login === broken ? 500 : 200;
    res.setHeader("retry-after", "0");
    res.end("{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise((done) => {
      execFile(
        process.execPath,
        ["scripts/ask-accounts-for-blocks.ts", ...args],
        {
          env: {
            ...process.env,
            GITHOST_URL: `http://127.0.0.1:${String(port)}`,
            GITHOST_TOKEN: "made-up",
          },
        },
        (error, stdout) =>
          done({
            code: error === null ? 0 : 1,
            out: JSON.parse(stdout),
            asked,
          }),
      );
    });
  } finally {
    server.close();
  }
}

void describe("asking every account once", { concurrency: true }, () => {
  void it("asks every person and organization once, and no agent", async () => {
    const { code, out, asked } = await round();
    assert.equal(code, 0);
    assert.equal(asked.length, 453);
    assert.equal(new Set(asked).size, 453);
    assert.deepEqual(out, {
      answered: 452,
      agents: 150,
      others: 0,
      never_made: [1],
      last: 602,
      over: true,
    });
  });

  void it("stops at one that fails, without asking again, and says which", async () => {
    const { code, out, asked } = await round("u0600");
    assert.equal(code, 1);
    assert.deepEqual(asked.slice(-2), ["u0598", "u0600"]);
    assert.equal(asked.length, 451);
    assert.deepEqual(out, {
      answered: 449,
      agents: 150,
      others: 0,
      never_made: [1],
      stopped_at: 600,
      last: 598,
      over: false,
    });
  });

  void it("asks one account alone, and says when there's no such login", async () => {
    const one = await round(undefined, ["--only", "U0004"]);
    assert.deepEqual([one.code, one.asked], [0, ["u0004"]]);
    const none = await round(undefined, ["--only", "nobody"]);
    assert.deepEqual([none.code, none.asked], [1, []]);
  });
});
