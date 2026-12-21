// `node --test tests/data/client.test.ts`: scripts/data.ts's client and export against a local server that
// misbehaves as a real one can: an answer that never comes, a body cut off partway or changed on the way.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mock, test } from "node:test";
import { client, exportRepo, verifyExport } from "../../scripts/data.ts";

/** A server that answers the nth request to it with `answer(n, body)`, and what each request carried. */
async function serve(
  answer: (n: number, body: Buffer, res: ServerResponse) => void,
): Promise<{
  base: string;
  seen: { method: string; body: Buffer }[];
  close: () => Promise<void>;
}> {
  const seen: { method: string; body: Buffer }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const body = Buffer.concat(parts);
      seen.push({ method: req.method ?? "", body });
      answer(seen.length, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

void test("a paced client begins at most its number of requests a second, however many are asked at once", async () => {
  const s = await serve((_n, _body, res) => res.writeHead(200).end("{}"));
  try {
    const ten = async (c: ReturnType<typeof client>): Promise<number> => {
      const t0 = Date.now();
      await Promise.all(
        Array.from({ length: 10 }, () => c.json("GET", "/api/instance")),
      );
      return Date.now() - t0;
    };
    // 20 a second: one each 50 ms, so the tenth can't begin until 450 ms after the first. (Timed
    // here, where they begin: a server sees them as its connections let them in.)
    const paced = await ten(client(s.base, "t", 60_000, 20));
    assert.ok(paced >= 450, `ten done in ${String(paced)} ms`);
    // Unpaced, the same ten don't wait for each other.
    assert.ok((await ten(client(s.base, "t"))) < paced);
    assert.equal(s.seen.length, 20);
  } finally {
    await s.close();
  }
});

void test("a POST that never answers isn't sent twice: it fails", async () => {
  const s = await serve(() => undefined);
  try {
    await assert.rejects(
      client(s.base, "t", 200).req("POST", "/api/admin/repos", {
        body: {},
      }),
    );
    assert.equal(s.seen.length, 1);
  } finally {
    await s.close();
  }
});

void test("a body that stops coming fails in time rather than hanging", async () => {
  const s = await serve((_n, _body, res) => {
    res.writeHead(200, { "content-length": "100" });
    res.write("only part of it"); // and never the rest
  });
  try {
    const t0 = Date.now();
    const r = await client(s.base, "t", 300).req(
      "GET",
      "/export/x/object?path=p",
    );
    await assert.rejects(r.arrayBuffer());
    assert.ok(Date.now() - t0 < 5_000, "failed within the quiet limit");
  } finally {
    await s.close();
  }
});

void test("a body that keeps coming isn't cut off, however long it takes", async () => {
  const s = await serve((_n, _body, res) => {
    res.writeHead(200, { "content-length": "6" });
    let n = 0;
    const tick = setInterval(() => {
      res.write("x");
      if (++n === 6) {
        clearInterval(tick);
        res.end();
      }
    }, 150);
  });
  try {
    // 900 ms in all, past the 300 ms limit, but never 300 ms without a byte.
    const r = await client(s.base, "t", 300).req(
      "GET",
      "/export/x/object?path=p",
    );
    assert.equal(await r.text(), "xxxxxx");
  } finally {
    await s.close();
  }
});

void test("an export stopped midway drops its export before it exits", async () => {
  // On 2026-12-16 a run that died while downloading githost/program's packs left its export open,
  // and its snapshot's triggers failed every write to the repository once a deploy added a column.
  const seen: string[] = [];
  let downloading: () => void = () => {};
  const started = new Promise<void>((r) => (downloading = r));
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      const url = `${req.method ?? ""} ${req.url ?? ""}`;
      seen.push(url);
      if (req.method === "POST")
        res.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({
            id: "x",
            packs: [{ key: "p.pack", bytes: 1_000_000 }],
            tables: [],
            prefixes: [],
          }),
        );
      else if (req.method === "DELETE") res.writeHead(204).end();
      else {
        // The pack download: a few bytes, then nothing more, as a big pack mid-stream.
        res.writeHead(200).write("PACK");
        downloading();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), "data-stop-"));
  try {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../../scripts/data.ts", import.meta.url)),
        "export",
        "o/n",
        join(dir, "out"),
      ],
      {
        env: {
          ...process.env,
          GITHOST_URL: `http://127.0.0.1:${String(port)}`,
          GITHOST_TOKEN: "t",
        },
        stdio: "ignore",
      },
    );
    const exited = new Promise<number | null>((r) =>
      child.on("exit", (code) => r(code)),
    );
    await started;
    child.kill("SIGTERM");
    assert.equal(await exited, 143, "exits as SIGTERM would");
    assert.ok(
      seen.includes("DELETE /api/repos/o/n/export/x"),
      `the export was dropped: ${seen.join(", ")}`,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a pack that keeps coming short fails its export, and the export is dropped", async () => {
  // A pack collected under its download (the snapshot's hold lapsed) ends the stream early; verify
  // would catch it only after the whole export. The manifest says each pack's length.
  const seen: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      seen.push(`${req.method ?? ""} ${req.url ?? ""}`);
      if (req.method === "POST")
        res.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({
            id: "x",
            packs: [{ key: "p.pack", bytes: 10 }],
            tables: [],
            prefixes: [],
          }),
        );
      else if (req.method === "DELETE") res.writeHead(204).end();
      else res.writeHead(200).end("PACK");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), "data-short-"));
  try {
    await assert.rejects(
      exportRepo(
        client(`http://127.0.0.1:${String(port)}`, "t"),
        "o/n",
        join(dir, "out"),
      ),
      /packs\/p\.pack: 4 bytes came, the export lists 10/,
    );
    assert.ok(seen.includes("DELETE /api/repos/o/n/export/x"), seen.join(", "));
    assert.equal(seen.filter((x) => x.includes("/object?")).length, 4);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a pack, a table's page and an object cut off partway are each read again, and the export is whole", async () => {
  // What a deploy does to a run: the object sending a body restarts under it.
  const body = Buffer.from("PACK and what follows it");
  const pack = Buffer.concat([body, createHash("sha1").update(body).digest()]);
  const page = JSON.stringify({ rows: [[1, "a"]], next: null, people: [] });
  const asked = new Map<string, number>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      const url = req.url ?? "";
      const n = (asked.get(url) ?? 0) + 1;
      asked.set(url, n);
      const json = (v: unknown, status = 200) =>
        res
          .writeHead(status, { "content-type": "application/json" })
          .end(typeof v === "string" ? v : JSON.stringify(v));
      /** Its length stated, half of it sent, and the connection dropped: the first time it's asked for. */
      const cut = (whole: Buffer) => {
        res.writeHead(200, { "content-length": String(whole.length) });
        if (n > 1) return res.end(whole);
        return res.write(whole.subarray(0, whole.length >> 1), () =>
          setTimeout(() => res.destroy(), 20),
        );
      };
      if (req.method === "POST")
        json(
          {
            id: "x",
            packs: [{ key: "p.pack", bytes: pack.length }],
            tables: [{ name: "issues", columns: ["id", "title"], rows: 1 }],
            prefixes: [{}],
          },
          201,
        );
      else if (req.method === "DELETE") res.writeHead(204).end();
      else if (url.includes("object?path=packs")) cut(pack);
      else if (url.includes("object?path=")) cut(Buffer.from("a whole log"));
      else if (url.includes("/tables/")) cut(Buffer.from(page));
      else if (url.includes("/objects?"))
        // An answer from in front of githost, once.
        if (n === 1) res.writeHead(502).end("bad gateway");
        else json({ objects: [{ path: "ci/log" }], cursor: null });
      else
        json({
          collaborators: [],
          teams: [],
          invitations: [],
          next: null,
          unnamed: [],
          agents: [],
        });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), "data-cut-"));
  try {
    const out = join(dir, "out");
    const progressed = await exportRepo(
      client(`http://127.0.0.1:${String(port)}`, "t"),
      "o/n",
      out,
    );
    assert.equal(
      progressed.damaged,
      undefined,
      "the pack's own sum is the last try's",
    );
    assert.deepEqual(
      progressed.objects.map((o) => o.size),
      [pack.length, "a whole log".length],
    );
    assert.equal(progressed.tables["issues"]?.rows, 1);
    assert.deepEqual(await verifyExport(out), []);
    const tries = (part: string) =>
      [...asked].filter(([u]) => u.includes(part)).map(([, n]) => n);
    assert.deepEqual(tries("object?path=packs"), [2]);
    assert.deepEqual(tries("/tables/"), [2]);
    assert.deepEqual(tries("/objects?"), [2]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("an export dropped mid-run (a deploy's upgrade) is tried once more on a fresh one, and only that", async () => {
  // export-upgrade drops a snapshot a deploy outlived; its next read answers 404 "no such export".
  // The fresh export here then fails another way (a short pack), which shows it was really tried,
  // and that another failure isn't tried again.
  const seen: string[] = [];
  let posts = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      const url = req.url ?? "";
      seen.push(`${req.method ?? ""} ${url}`);
      if (req.method === "POST") {
        posts++;
        res.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({
            id: posts === 1 ? "first" : "second",
            packs: [{ key: "p.pack", bytes: 10 }],
            tables: [],
            prefixes: [],
          }),
        );
      } else if (req.method === "DELETE") res.writeHead(404).end();
      else if (url.includes("/export/first/"))
        res.writeHead(404, { "content-type": "application/json" }).end(
          JSON.stringify({
            type: "not-found",
            message: "no such export: it may have expired",
          }),
        );
      else res.writeHead(200).end("PACK");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), "data-fresh-"));
  const c = client(`http://127.0.0.1:${String(port)}`, "t");
  try {
    await assert.rejects(
      exportRepo(c, "o/n", join(dir, "out")),
      /4 bytes came, the export lists 10/,
    );
    assert.equal(posts, 2);
    // Both exports are let go; the dropped one's DELETE answers 404, which is fine.
    for (const id of ["first", "second"])
      assert.ok(
        seen.includes(`DELETE /api/repos/o/n/export/${id}`),
        seen.join(", "),
      );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a body that isn't JSON says which call answered it, and how", async () => {
  // githost.ai 2026-12-17 03:21: an export's manifest arrived missing its start, and the error
  // named neither the call nor the answer.
  const s = await serve((_n, _b, res) => {
    res
      .writeHead(201, { "content-type": "application/json" })
      .end('ory builds its own when a clone asks"}');
  });
  try {
    await assert.rejects(
      client(s.base, "t").json("POST", "/api/repos/o/n/export"),
      (e: Error) => {
        assert.match(
          e.message,
          /^POST \/api\/repos\/o\/n\/export → 201, 38 bytes/,
        );
        assert.match(e.message, /content-length (38|unset)/);
        assert.match(e.message, /: SyntaxError$/);
        // Never the page's own text.
        assert.ok(!e.message.includes("ory builds"));
        return true;
      },
    );
  } finally {
    await s.close();
  }
});

/** RFC 9530's sha-256 Content-Digest of `body`. */
const digestOf = (body: string): string =>
  `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;

void test("a page that doesn't match its digest is fetched once more, and the second answer is the one read", async () => {
  // r112's commit_pushes page, 2026-12-17: its full length, and not JSON.
  const good = '{"columns":["oid"],"rows":[["cad0aeb895"]],"next":null}';
  const bad = good.replace('["cad0', "[ cad0");
  const s = await serve((n, _b, res) => {
    res
      .writeHead(200, {
        "content-type": "application/json",
        "content-digest": digestOf(good),
      })
      .end(n === 1 ? bad : good);
  });
  const said: string[] = [];
  const write = mock.method(process.stderr, "write", (line: string) => {
    said.push(line);
    return true;
  });
  try {
    assert.deepEqual(
      await client(s.base, "t").json("GET", "/api/repos/o/n/export/x/tables/t"),
      JSON.parse(good),
    );
  } finally {
    write.mock.restore();
    await s.close();
  }
  assert.equal(s.seen.length, 2);
  // Counts only: never the page's own bytes.
  assert.match(
    said[0] ?? "",
    /digest .{12}… sent, .{12}… arrived; fetching it again/,
  );
  assert.match(
    said[1] ?? "",
    new RegExp(
      `first differed from it at byte ${String(good.indexOf('["cad0') + 1)} of ${String(good.length)}`,
    ),
  );
  assert.ok(!said.join("").includes("cad0"));
});

void test("a page that misses its digest twice fails, and a start that misses it isn't asked again", async () => {
  const s = await serve((_n, _b, res) => {
    res
      .writeHead(200, {
        "content-type": "application/json",
        "content-digest": digestOf("{}"),
      })
      .end('{"a":1}');
  });
  const write = mock.method(process.stderr, "write", () => true);
  try {
    await assert.rejects(
      client(s.base, "t").json("GET", "/api/repos/o/n/export/x"),
      /digest .{12}… sent, .{12}… arrived$/,
    );
    assert.equal(s.seen.length, 2);
    await assert.rejects(
      client(s.base, "t").json("POST", "/api/repos/o/n/export"),
      /digest .* sent, .* arrived$/,
    );
    assert.equal(s.seen.length, 3);
  } finally {
    write.mock.restore();
    await s.close();
  }
});

void test("an answer that comes in pieces, a pause between, is read whole from its first byte", async () => {
  // 2026-12-17 03:21: an answer arrived missing its start. The client's own part in reading a body is
  // quiet()'s stall watch; this rules it out: a first chunk alone, a pause, then the rest.
  const manifest = JSON.stringify({
    id: "x",
    skipped: "a restored repository builds its own when a clone asks",
    pad: "y".repeat(200_000),
  });
  const s = await serve((_n, _b, res) => {
    res.writeHead(201, { "content-type": "application/json" });
    res.write(manifest.slice(0, 1));
    setTimeout(() => {
      res.write(manifest.slice(1, 40));
      setTimeout(() => res.end(manifest.slice(40)), 300);
    }, 300);
  });
  try {
    const got = await client(s.base, "t").json<{ id: string; pad: string }>(
      "POST",
      "/api/repos/o/n/export",
    );
    assert.equal(got.id, "x");
    assert.equal(got.pad.length, 200_000);
  } finally {
    await s.close();
  }
});

void test("an export whose start arrived changed drops what it started and starts once more; a second change fails it", async () => {
  // program-history, 2026-12-17: the export's POST answered its full length with other bytes.
  const manifest = (id: string): string =>
    JSON.stringify({
      id,
      packs: [{ key: "p.pack", bytes: 10 }],
      tables: [],
      prefixes: [],
    });
  const seen: string[] = [];
  let posts = 0;
  let changes = 1;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      seen.push(`${req.method ?? ""} ${req.url ?? ""}`);
      if (req.method === "POST") {
        posts++;
        const good = manifest(`e${String(posts)}`);
        // Changed and still parsing, so its id is read and the export dropped; changed twice, it no
        // longer parses, and its id isn't trusted.
        const sent =
          posts > changes
            ? good
            : posts === 1
              ? good.replace('"prefixes"', '"prefixez"')
              : "X" + good.slice(1);
        res
          .writeHead(201, {
            "content-type": "application/json",
            "content-digest": digestOf(good),
          })
          .end(sent);
      } else if (req.method === "DELETE") res.writeHead(204).end();
      // A short pack ends the fresh export's run where this test sees it was really started.
      else res.writeHead(200).end("PACK");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), "data-start-"));
  const c = client(`http://127.0.0.1:${String(port)}`, "t");
  const said: string[] = [];
  const write = mock.method(process.stderr, "write", (line: string) => {
    said.push(line);
    return true;
  });
  try {
    await assert.rejects(
      exportRepo(c, "o/n", join(dir, "out")),
      /4 bytes came, the export lists 10/,
    );
    assert.equal(posts, 2);
    assert.ok(
      seen.includes("DELETE /api/repos/o/n/export/e1"),
      seen.join(", "),
    );
    assert.ok(
      said.some((l) =>
        /its export's start arrived changed \(dropped\); once more on a fresh one/.test(
          l,
        ),
      ),
      said.join(""),
    );
    // Twice changed: the repository fails, and no third start.
    posts = 0;
    changes = 2;
    await assert.rejects(
      exportRepo(c, "o/n", join(dir, "out2")),
      /digest .* sent, .* arrived$/,
    );
    assert.equal(posts, 2);
  } finally {
    write.mock.restore();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Bytes git would take for a pack's: `body`, then the SHA-1 of it. */
const pack = (body: string): Buffer =>
  Buffer.concat([Buffer.from(body), createHash("sha1").update(body).digest()]);

void test("a pack damaged on the server is kept as it came, and named", async () => {
  const good = pack("pack one");
  const bad = pack("pack two");
  bad[2] = 0;
  const packs: Record<string, Buffer> = { "1-a.pack": good, "2-b.pack": bad };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "", "http://x");
    req.resume();
    req.on("end", () => {
      if (req.method === "POST")
        res.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({
            id: "x",
            packs: Object.entries(packs).map(([key, b]) => ({
              key,
              bytes: b.length,
            })),
            tables: [],
            prefixes: [],
          }),
        );
      else if (req.method === "DELETE") res.writeHead(204).end();
      else if (url.pathname.endsWith("/object"))
        res
          .writeHead(200)
          .end(packs[(url.searchParams.get("path") ?? "").slice(6)]);
      else
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            collaborators: [],
            teams: [],
            invitations: [],
            agents: [],
            unnamed: [],
            next: null,
          }),
        );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const dir = mkdtempSync(join(tmpdir(), "data-damaged-"));
  const write = mock.method(process.stderr, "write", () => true);
  try {
    const out = join(dir, "out");
    const contents = await exportRepo(
      client(`http://127.0.0.1:${String(port)}`, "t"),
      "o/n",
      out,
    );
    assert.deepEqual(contents.damaged, ["packs/2-b.pack"]);
    assert.deepEqual(await verifyExport(out), []);
  } finally {
    write.mock.restore();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
