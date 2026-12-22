// A page says its reader's time zone to their account (lib/local-times.ts keepZone) as they open it, when the one
// the account keeps is another, and never by itself afterward.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { keepZone } from "../src/lib/local-times.ts";

const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const ELSEWHERE = HERE === "Asia/Kathmandu" ? "UTC" : "Asia/Kathmandu";
const were = {
  document: Object.getOwnPropertyDescriptor(globalThis, "document"),
  fetch: globalThis.fetch,
};

/** What a page says as it's opened: its account keeps `kept` (undefined: nobody is signed in), in a tab that's `seen`. */
function opened(kept: string | undefined, seen = true): unknown[] {
  const said: unknown[] = [];
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      visibilityState: seen ? "visible" : "hidden",
      querySelector: () => (kept === undefined ? null : { content: kept }),
    },
  });
  globalThis.fetch = (url, init) => {
    said.push([url, init?.method, JSON.parse(String(init?.body))]);
    return Promise.resolve(new Response(null, { status: 204 }));
  };
  keepZone();
  return said;
}

afterEach(() => {
  globalThis.fetch = were.fetch;
  if (were.document === undefined)
    Reflect.deleteProperty(globalThis, "document");
  else Object.defineProperty(globalThis, "document", were.document);
});

void test("a page opened in another zone than the account keeps says it, once", () => {
  const says = [["/-/zone", "POST", { zone: HERE }]];
  assert.deepEqual(opened(ELSEWHERE), says);
  // No page had said.
  assert.deepEqual(opened(""), says);
});

void test("nothing is said where nothing changed, nobody is signed in, or nobody is looking", () => {
  assert.deepEqual(opened(HERE), []);
  assert.deepEqual(opened(undefined), []);
  // As a browser brings back yesterday's tabs, on a laptop left at home.
  assert.deepEqual(opened(ELSEWHERE, false), []);
});

void test("a page left open says nothing when the account's zone changes under it", async () => {
  const said = opened(HERE);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(said, []);
});
