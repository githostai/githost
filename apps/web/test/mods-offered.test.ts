// The mods a repository is offered (githost#881): each file reads whole, tells whoever adds it, and a trial's answer
// is put in words that say nothing it didn't.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { Trial } from "@githost/repo/pushhooks";
import {
  codeFor,
  readOffered,
  wouldHave,
} from "../src/lib/repo/mods-offered.ts";
import { opensWith } from "../src/lib/repo/mods-words.ts";

const DIR = new URL("../src/content/mods/", import.meta.url);

void test("every offered mod says what it does, what it writes and when to leave it out, and its code is whole", () => {
  const names = readdirSync(DIR).filter((f) => f.endsWith(".md"));
  assert.ok(names.length >= 2);
  const all = names.map((f) =>
    readOffered(f.slice(0, -3), readFileSync(new URL(f, DIR), "utf8")),
  );
  for (const m of all) {
    for (const said of [m.title, m.does, m.writes, m.skip])
      assert.match(said, /^[A-Z][^"]+$/, m.id);
    assert.notEqual(m.example.text, "");
    // Added, it's called on the page's list what it's called on its card.
    assert.equal(opensWith(m.code).title, m.title);
    assert.match(m.code, /export function register\(on\)/);
    assert.ok(!codeFor(m, "mona").includes("your-login"), m.id);
  }
  assert.equal(new Set(all.map((m) => m.order)).size, all.length);
  assert.ok(
    all.some((m) => codeFor(m, "mona").includes('const TELL = "mona"')),
  );
  assert.throws(() => readOffered("x", "---\ntitle: A\n---\n"), /x\.md/);
});

type Tried = Trial["hooks"][number];
const tried = (over: Partial<Tried>): Trial => ({
  file: { name: "a.ts", from: "code", permissions: {} },
  answers: "mona",
  on: {
    event: "schedule",
    id: null,
    from: "schedule",
    at: 1,
    by: null,
    writes: null,
    number: null,
    title: null,
  },
  payload: {},
  hooks: [
    {
      hook: "a/a",
      event: "schedule",
      ran: true,
      why: null,
      outcome: "pass",
      message: null,
      logs: [],
      ms: 1,
      comments: [],
      notices: [],
      start: null,
      calls: [],
      ...over,
    },
  ],
});

void test("a trial says whom it would tell, what it would open, and that it found nothing", () => {
  assert.deepEqual(wouldHave(tried({}), "mona"), {
    did: [],
    more: false,
    failed: null,
  });
  assert.deepEqual(
    wouldHave(
      tried({
        notices: [
          {
            to: ["mona", "ana"],
            text: "No answer: #4",
            key: "k",
            unheard: [],
            unchecked: [],
          },
        ],
      }),
      "mona",
    ).did,
    [{ what: "Notifies you, ana", text: "No answer: #4", markdown: false }],
  );
  const opens = wouldHave(
    tried({
      outcome: "stopped",
      calls: [
        {
          method: "GET",
          url: "https://githost.ai/api/v3/repos/a/b/issues?x=1",
          to: "githost",
          body: null,
          status: 200,
          message: null,
          stopped: false,
        },
        {
          method: "POST",
          url: "https://githost.ai/api/v3/repos/a/b/issues",
          to: "githost",
          body: '{"title":"What landed","body":"- #1"}',
          status: null,
          message: null,
          stopped: true,
        },
      ],
    }),
    "mona",
  );
  assert.deepEqual(opens, {
    did: [
      { what: "Opens the issue “What landed”", text: "- #1", markdown: true },
    ],
    more: true,
    failed: null,
  });
  const failed = tried({
    outcome: "threw",
    message: "threw: githost answered 422",
    calls: [
      {
        method: "GET",
        url: "https://githost.ai/x",
        to: "githost",
        body: null,
        status: 422,
        message: "since must be an ISO 8601 time",
        stopped: false,
      },
    ],
  });
  assert.deepEqual(wouldHave(failed, "mona"), {
    did: [],
    more: false,
    failed:
      "githost answered 422, to GET https://githost.ai/x: since must be an ISO 8601 time",
  });
  assert.equal(
    wouldHave(tried({ outcome: "timeout", message: "timed out." }), "mona")
      .failed,
    "timed out.",
  );
});
