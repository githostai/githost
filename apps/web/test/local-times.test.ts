// lib/local-times.ts: an open page's times, written again as time passes.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { keepTrue, localizeAll, regroup } from "../src/lib/local-times.ts";

// The slice of jsdom this test uses (the package ships no types here).
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => {
    window: { document: Document; HTMLTimeElement: typeof HTMLTimeElement };
  };
};

void test("a page left open says how long ago things are now, and doesn't read that aloud", (t) => {
  const start = Date.UTC(2026, 11, 22, 20);
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
  const said = `<time datetime="${new Date(start).toISOString()}" data-f="relative">just now</time>`;
  const { window } = new JSDOM(
    `<p id="plain">${said}</p><div aria-live="polite">${said}</div><time id="mine">just now</time>`,
  );
  Object.assign(globalThis, { HTMLTimeElement: window.HTMLTimeElement });
  const { document } = window;
  let hidden = false;
  Object.defineProperty(document, "hidden", { get: () => hidden });
  // Its spaces don't break.
  const texts = (): string[] =>
    [...document.querySelectorAll("time")].map((e) =>
      e.textContent.replaceAll("\u00a0", " "),
    );
  keepTrue(document);
  t.mock.timers.tick(3 * 60_000);
  // One githost didn't mark is somebody else's to keep.
  assert.deepEqual(texts(), ["3 minutes ago", "3 minutes ago", "just now"]);
  assert.equal(
    document
      .querySelector("[aria-live=polite] time")
      ?.getAttribute("aria-live"),
    "off",
  );
  assert.equal(
    document.querySelector("#plain time")?.hasAttribute("aria-live"),
    false,
  );
  // Behind another tab it waits, and is right as soon as it's looked at.
  hidden = true;
  t.mock.timers.tick(60 * 60_000);
  assert.equal(texts()[0], "3 minutes ago");
  hidden = false;
  document.dispatchEvent(
    new (document.defaultView?.Event ?? Event)("visibilitychange"),
  );
  assert.equal(texts()[0], "1 hour ago");
});

void test("how long something has run so far counts each second, never below zero", (t) => {
  const start = Date.UTC(2026, 11, 22, 20);
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start - 2_000 });
  const { window } = new JSDOM(
    `<time datetime="${new Date(start).toISOString()}" data-f="running" data-v="Started">4 s</time>`,
  );
  Object.assign(globalThis, { HTMLTimeElement: window.HTMLTimeElement });
  const { document } = window;
  Object.defineProperty(document, "hidden", { get: () => false });
  const text = (): string | undefined =>
    document.querySelector("time")?.textContent;
  keepTrue(document);
  // This browser's clock is behind githost's.
  t.mock.timers.tick(1_000);
  assert.equal(text(), "0 s");
  t.mock.timers.tick(10_000);
  assert.equal(text(), "9 s");
  t.mock.timers.tick(56_000);
  assert.equal(text(), "1 m 05 s");
});

void test("a list made in no zone has its rows put under the reader's own days", (t) => {
  // UTC's midnight is 4 PM the day before where this browser is.
  const now = Date.UTC(2026, 11, 23, 15);
  t.mock.timers.enable({ apis: ["Date"], now });
  const zone = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    Reflect.deleteProperty(globalThis, "document");
  });
  const row = (day: number, hour: number): string =>
    `<li><time datetime="${new Date(Date.UTC(2026, 11, day, hour)).toISOString()}" data-f="time"></time></li>`;
  const under = (day: number, hour: number): string =>
    `<li data-day><time datetime="${new Date(Date.UTC(2026, 11, day, hour)).toISOString()}" data-f="day"></time></li>`;
  const { window } = new JSDOM(
    `<ul>${under(23, 10)}${row(23, 10)}${row(23, 2)}${under(22, 23)}${row(22, 23)}${row(21, 20)}</ul>`,
  );
  const { document } = window;
  Object.assign(globalThis, {
    document,
    HTMLTimeElement: window.HTMLTimeElement,
    Element: document.defaultView?.Element,
  });
  regroup(document);
  localizeAll(document);
  const lines = [...document.querySelectorAll("li")].map((li) =>
    (li.textContent ?? "").replaceAll("\u202f", " "),
  );
  const want = [
    "Today",
    "2:00 AM",
    "Yesterday",
    "6:00 PM",
    "3:00 PM",
    "Dec 21",
    "12:00 PM",
  ];
  assert.deepEqual(lines, want);
  // Nothing moves the second time.
  regroup(document);
  assert.equal(document.querySelectorAll("li").length, want.length);
});
