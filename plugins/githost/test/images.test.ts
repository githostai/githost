// An image an agent names by its file reaches githost as its bytes, in the same call as its comment
// (githost#482): withImageFiles reads each `path` from the disk, checks its size and its first bytes,
// and sends `content_base64` in its place.
//
//   node --test plugins/githost/test/images.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  IMAGE_TOOLS,
  type Hook,
  withRun,
  MAX_IMAGE_FILES_BYTES,
  namesImageFile,
  register,
  sendWithImages,
  withImageFiles,
} from "../hooks/register.ts";
import { bareHost } from "./stub.ts";

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2,
]);
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

/** A disk of `files`, recording each read. */
function disk(files: Record<string, Uint8Array | number>) {
  const reads: { path: string; length?: number | undefined }[] = [];
  return {
    reads,
    fs: {
      stat: async (path: string) => {
        const f = files[path];
        if (f === undefined) throw new Error("ENOENT");
        return { size: typeof f === "number" ? f : f.length };
      },
      read: async (
        path: string,
        o: { as: "bytes"; offset?: number; length?: number },
      ) => {
        reads.push({ path, length: o.length });
        const f = files[path];
        if (!(f instanceof Uint8Array)) throw new Error("ENOENT");
        const part = f.subarray(
          o.offset ?? 0,
          (o.offset ?? 0) + (o.length ?? f.length),
        );
        return { base64: b64(part) };
      },
    },
  };
}

void test("the tools that take `images` are the ones an image's file may be named to (githost#980)", () => {
  // apps/mcp's test holds the same list of the tools whose schema has `images`.
  assert.deepEqual(IMAGE_TOOLS, [
    "mcp__githost__comment",
    "mcp__githost__edit_comment",
    "mcp__githost__open_issue",
    "mcp__githost__open_pull_request",
    "mcp__githost__update_issue",
    "mcp__githost__update_pull_request",
  ]);
});

void test("a path becomes the file's bytes, with its alt; an image given as bytes and the rest pass as they came", async () => {
  const d = disk({ "/w/shot.png": PNG });
  const input = {
    repo: "o/r",
    number: 1,
    markdown: "![x](image:1)",
    images: [
      { path: "/w/shot.png", alt: "The page" },
      { content_base64: "AAAA", alt: "Given" },
    ],
  };
  const sent = await withImageFiles(d, input);
  assert.deepEqual(sent, {
    input: {
      ...input,
      images: [
        { alt: "The page", content_base64: b64(PNG) },
        { content_base64: "AAAA", alt: "Given" },
      ],
    },
  });
  // Its head first, then the whole of it.
  assert.deepEqual(d.reads, [
    { path: "/w/shot.png", length: 12 },
    { path: "/w/shot.png", length: PNG.length + 1 },
  ]);
});

void test("a list sent as text, by a session that began before the tool took one, is read as the list", async () => {
  const d = disk({ "/w/shot.png": PNG });
  const images = JSON.stringify([{ path: "/w/shot.png", alt: "The page" }]);
  assert.deepEqual(await withImageFiles(d, { markdown: "x", images }), {
    input: {
      markdown: "x",
      images: [{ alt: "The page", content_base64: b64(PNG) }],
    },
  });
  const words = { markdown: "x", images: "not a list" };
  assert.deepEqual(await withImageFiles(d, words), { input: words });
});

void test("a call with no image files is answered as it came, reading nothing", async () => {
  const d = disk({});
  const input = { markdown: "hi", images: [{ content_base64: "AAAA" }] };
  assert.deepEqual(await withImageFiles(d, input), { input });
  assert.deepEqual(await withImageFiles(d, { markdown: "hi" }), {
    input: { markdown: "hi" },
  });
  assert.deepEqual(d.reads, []);
});

void test("a file that isn't an image is refused after its first bytes, and never sent", async () => {
  const d = disk({
    "/w/.env": new TextEncoder().encode("TOKEN=secret\n"),
  });
  const sent = await withImageFiles(d, { images: [{ path: "/w/.env" }] });
  assert.ok(
    "deny" in sent && sent.deny.includes("isn't a PNG, JPEG, GIF or WebP"),
  );
  assert.deepEqual(d.reads, [{ path: "/w/.env", length: 12 }]);
});

void test("a missing file, and images past the request's room, are refused with what to do", async () => {
  const missing = await withImageFiles(disk({}), {
    images: [{ path: "/no.png" }],
  });
  assert.ok("deny" in missing && missing.deny.includes("absolute path"));
  const d = disk({ "/a.png": MAX_IMAGE_FILES_BYTES - 10, "/b.png": 20 });
  const big = await withImageFiles(d, {
    images: [{ path: "/a.png" }, { path: "/b.png" }],
  });
  assert.ok("deny" in big && big.deny.includes("REST API"));
});

void test("a file that grew, or stopped being an image, since its size was read is refused", async () => {
  const files: Record<string, Uint8Array> = { "/w/shot.png": PNG };
  const d = disk(files);
  const stat = d.fs.stat;
  d.fs.stat = async (path: string) => {
    const st = await stat(path);
    files["/w/shot.png"] = Uint8Array.from([...PNG, 9, 9, 9]);
    return st;
  };
  const sent = await withImageFiles(d, { images: [{ path: "/w/shot.png" }] });
  assert.ok("deny" in sent && sent.deny.includes("changed while"));
});

/** githost, answering every call with `answer` and keeping what it was sent. */
function githost(answer: {
  content: { type: string; text?: string }[];
  isError: boolean;
  structuredContent?: unknown;
}) {
  const calls: unknown[][] = [];
  return {
    calls,
    mcp: {
      call: async (...sent: [string, string, Record<string, unknown>?]) => {
        calls.push(sent);
        return answer;
      },
    },
  };
}

const CALL = {
  tool: "mcp__githost__comment",
  tool_use_id: "toolu_1",
  agentId: "a1",
  repo: "o/r",
  number: 1,
  markdown: "hi",
  images: [{ path: "/w/shot.png", alt: "The page" }],
};

void test("a file is read only once the call is allowed: before that, a comment passes with its file's name and nothing touched", async () => {
  const hooked: { event: string; handler: Hook }[] = [];
  register((event: string, matcher: unknown, handler?: Hook) => {
    if (
      handler !== undefined &&
      typeof matcher === "object" &&
      matcher !== null &&
      "tool" in matcher &&
      [matcher.tool].flat().includes(CALL.tool)
    )
      hooked.push({ event, handler });
  });
  // `tool.call` comes before whoever is asked says yes, and `tool.run` after.
  assert.deepEqual(hooked.map(({ event }) => event).sort(), [
    "tool.call",
    "tool.run",
  ]);
  const untouched = new Proxy(bareHost(), {
    get: (_t, key) =>
      assert.fail(`$.${String(key)} was used before the call was allowed`),
  });
  const passed: unknown[] = [];
  await hooked
    .find(({ event }) => event === "tool.call")
    ?.handler(untouched, CALL, (e) => {
      passed.push(e);
      return Promise.resolve();
    });
  assert.deepEqual(passed, [CALL]);
});

void test("a comment with a picture keeps the run it names (githost#127)", async () => {
  const g = githost({
    content: [{ type: "text", text: '{"id":7}' }],
    isError: false,
    structuredContent: { id: 7 },
  });
  const run = "0123456789abcdef0123";
  await sendWithImages(
    { ...disk({ "/w/shot.png": PNG }), mcp: g.mcp },
    withRun(CALL, run),
  );
  assert.deepEqual(g.calls, [
    [
      "githost",
      "comment",
      {
        repo: "o/r",
        number: 1,
        markdown: "hi",
        session: run,
        images: [{ alt: "The page", content_base64: b64(PNG) }],
      },
    ],
  ]);
});

void test("an allowed call goes to githost with the file's bytes and only the tool's own arguments", async () => {
  const g = githost({
    content: [{ type: "text", text: '{"id":7}' }],
    isError: false,
    structuredContent: { id: 7 },
  });
  const done = await sendWithImages(
    { ...disk({ "/w/shot.png": PNG }), mcp: g.mcp },
    CALL,
  );
  assert.deepEqual(g.calls, [
    [
      "githost",
      "comment",
      {
        repo: "o/r",
        number: 1,
        markdown: "hi",
        images: [{ alt: "The page", content_base64: b64(PNG) }],
      },
    ],
  ]);
  assert.deepEqual(done, {
    result: { id: 7 },
    content: [{ type: "text", text: '{"id":7}' }],
  });
});

void test("what githost refuses, a file that can't go, and no answer all reach the agent as an error", async () => {
  const no = githost({
    content: [{ type: "text", text: "no such issue" }],
    isError: true,
  });
  const d = disk({ "/w/shot.png": PNG });
  assert.deepEqual(await sendWithImages({ ...d, mcp: no.mcp }, CALL), {
    deny: "no such issue",
  });
  const missing = await sendWithImages({ ...disk({}), mcp: no.mcp }, CALL);
  assert.ok("deny" in missing && missing.deny.includes("can't be read"));
  assert.equal(no.calls.length, 1);
  const lost = await sendWithImages(
    {
      ...d,
      mcp: {
        call: async () => {
          throw new Error("connection closed");
        },
      },
    },
    CALL,
  );
  assert.ok("deny" in lost && lost.deny.includes("look before you send"));
});

void test("a call that names no file is left to Claude Code", () => {
  assert.equal(namesImageFile(CALL), true);
  assert.equal(
    namesImageFile({ ...CALL, images: [{ content_base64: "AAAA" }] }),
    false,
  );
  assert.equal(namesImageFile({ ...CALL, images: undefined }), false);
});
