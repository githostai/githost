// lib/live-once.ts: a page's parts read again once, when a job's log hears that the job has ended.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { readPartsAgain } from "../src/lib/live-once.ts";

// The slice of jsdom this test uses (the package ships no types here).
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (
    html: string,
    options: { url: string },
  ) => { window: Window & typeof globalThis };
};

const page = (top: string, stranger = false): string =>
  `<body${stranger ? " data-stranger" : ""}><div data-live-page><div data-live-part="job">${top}</div><p id="log">line 1</p></div></body>`;
const settle = (): Promise<void> =>
  new Promise((done) => {
    setImmediate(done);
  });

/** A page that says the job runs, whose next reads answer `answers`, and what it asked. */
function shown(answers: (() => Response)[]): {
  top: () => string | null | undefined;
  asked: () => number;
} {
  const { window } = new JSDOM(page("Running"), {
    url: "https://githost.example/a/b/actions/jobs/1",
  });
  let asked = 0;
  Object.assign(globalThis, {
    window,
    document: window.document,
    location: window.location,
    DOMParser: window.DOMParser,
    HTMLTimeElement: window.HTMLTimeElement,
    fetch: () => {
      const answer = answers[asked];
      asked += 1;
      return answer === undefined
        ? Promise.reject(new Error("asked too often"))
        : Promise.resolve(answer());
    },
  });
  window.document.querySelector("#log")?.append(" and 2");
  return {
    top: () =>
      window.document.querySelector("[data-live-part=job]")?.textContent,
    asked: () => asked,
  };
}

void test("the part says what the page says now, and the log beside it stays as it is", async () => {
  const p = shown([() => new Response(page("Success"))]);
  readPartsAgain();
  await settle();
  assert.equal(p.top(), "Success");
  assert.equal(document.querySelector("#log")?.textContent, "line 1 and 2");
  assert.equal(p.asked(), 1);
});

void test("stopped before the answer comes, or signed out meanwhile, it writes nothing", async () => {
  const stopped = shown([() => new Response(page("Success"))]);
  readPartsAgain()();
  await settle();
  assert.equal(stopped.top(), "Running");
  const out = shown([() => new Response(page("Sign in", true))]);
  readPartsAgain();
  await settle();
  assert.equal(out.top(), "Running");
});

void test("refused, it asks again later, unless it's stopped", async () => {
  const p = shown([() => new Response("busy", { status: 503 })]);
  const stop = readPartsAgain();
  await settle();
  assert.equal(p.top(), "Running");
  assert.equal(p.asked(), 1);
  stop();
});
