// lib/live-page.ts: an open page written over with itself, read again.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  keptPlace,
  type HeldBack,
  heldWords,
  keepNewest,
  leadToNewest,
  LIVE_MS,
  movedOn,
  notLive,
  missedAsk,
  paceMs,
  REFUSED_MS,
  refusedMs,
  signedOutSince,
  SLOWEST_MS,
  standing,
  update,
} from "../src/lib/live-page.ts";

// The slice of jsdom this test uses (the package ships no types here).
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: { document: Document } };
};

const doc = (body: string): Document => new JSDOM(body).window.document;
const page = (inner: string, live = true): string =>
  `<div data-live-page${live ? " data-live" : ""}><p id="note">Canceling.</p><div data-live-part="run">${inner}</div></div>`;
const one = (d: Document, sel: string): Element => {
  const el = d.querySelector(sel);
  assert.ok(el !== null, sel);
  return el;
};

void test("a tab's title says how things stand, as the page does", () => {
  const d = doc(`<title>Copying</title>${page("Copying")}`);
  assert.equal(
    update(d, doc(`<title>Copied</title>${page("Copied", false)}`)),
    false,
  );
  assert.equal(d.title, "Copied");
  // Signed out meanwhile, another page came back: nothing of it is written.
  assert.equal(update(d, doc("<title>Sign in</title>")), null);
  assert.equal(d.title, "Copied");
});

void test("what changed is written; nodes that can stay do, and what isn't a part is left", () => {
  const d = doc(
    page(`<ul><li class="q"><a href="/1">build</a> queued</li></ul>`),
  );
  const link = one(d, "a");
  const read = doc(
    page(
      `<ul><li class="ok"><a href="/1">build</a> 4s</li><li><a href="/2">test</a> queued</li></ul>`,
    ).replace("Canceling.", "other"),
  );
  assert.equal(update(d, read), true);
  assert.equal(one(d, "a"), link);
  assert.equal(one(d, "li").className, "ok");
  assert.equal(one(d, "ul").textContent, "build 4stest queued");
  assert.equal(one(d, "#note").textContent, "Canceling.");
});

void test("what somebody is about to act on says when it has become about something else", () => {
  const box = (head: string): string =>
    page(
      `<form data-live-part="merge:${head}" data-live-gone="Pushed to."></form>`,
    );
  const d = doc(box("a1"));
  assert.equal(movedOn(d, doc(box("a1"))), undefined);
  assert.equal(movedOn(d, doc(box("b2"))), one(d, "form"));
  assert.equal(movedOn(d, doc("<p>Sign in</p>")), undefined);
});

void test("what's new leads to the newest push, and nowhere once it's back to what was read", () => {
  const box = (head: string): string =>
    `<div data-live-page data-live><form data-live-part="merge:${head}" data-live-now="${head}" data-live-gone="Pushed to."></form><a data-live-from="/compare?base=a1&head=" hidden>See what's new</a></div>`;
  const d = doc(box("a1"));
  const link = one(d, "a");
  const lead = (head: string): boolean =>
    leadToNewest(d, one(d, "form"), doc(box(head)));
  const shows = (): [string | null, boolean] => [
    link.getAttribute("href"),
    link.hasAttribute("hidden"),
  ];
  assert.equal(lead("b2"), true);
  assert.deepEqual(shows(), ["/compare?base=a1&head=b2", false]);
  assert.equal(lead("b2"), false);
  assert.equal(lead("c3"), true);
  assert.deepEqual(shows(), ["/compare?base=a1&head=c3", false]);
  assert.equal(leadToNewest(d, one(d, "form"), doc("<p>Sign in</p>")), false);
  assert.deepEqual(shows(), ["/compare?base=a1&head=c3", false]);
  lead("a1");
  assert.equal(shows()[1], true);
});

void test("a page that stays as it was read never goes on offering an older commit's site", () => {
  const shown = (head: string, site: string): string =>
    `<div data-live-page data-live><div data-live-part="site" data-live-newest>${site}</div><p data-live-part="words">${head}</p></div>`;
  const d = doc(shown("a1", '<a href="https://pr-7.example">Open</a>'));
  keepNewest(d, doc(shown("b2", "Not online yet")));
  assert.equal(d.querySelector("a"), null);
  assert.equal(one(d, "[data-live-newest]").textContent, "Not online yet");
  assert.equal(one(d, "[data-live-part=words]").textContent, "a1");
  keepNewest(d, doc(shown("b2", "")));
  assert.equal(one(d, "[data-live-newest]").textContent, "");
  // Signed out meanwhile, or gone: nothing is written.
  keepNewest(d, doc("<p>Sign in</p>"));
  assert.equal(d.querySelectorAll("[data-live-newest]").length, 1);
});

void test("a conversation gains what came at its end, once, and nothing that isn't marked as a line of it", () => {
  const talk = (...rows: string[]): string =>
    `<div data-live-page data-live><ol data-live-adds="timeline">${rows.join("")}</ol></div>`;
  const said = (n: number): string =>
    `<li data-live-line="scout commented"><div><span></span><article id="issuecomment-${String(n)}">comment ${String(n)}</article></div></li>`;
  const line = (n: number): string =>
    `<li id="event-${String(n)}" data-live-line>line ${String(n)}</li>`;
  const label = `<li id="event-9">labeled</li>`;
  const rows = (d: Document): (string | null)[] =>
    [...one(d, "ol").children].map((r) => r.textContent);
  const d = doc(talk(line(1), said(1)));
  const first = one(d, "#event-1");
  const read = (): Document =>
    doc(talk(line(1), said(1), line(2), said(2), label, line(3)));
  update(d, read());
  update(d, read());
  assert.deepEqual(rows(d), [
    "line 1",
    "comment 1",
    "line 2",
    "comment 2",
    "line 3",
  ]);
  assert.equal(d.querySelectorAll("[data-live-new]").length, 3);
  // Where they left off has moved down in the page as read again: what's shown isn't gained a second time.
  const left = `<li id="left-off">New</li>`;
  const back = doc(talk(left, said(1)));
  update(back, doc(talk(said(1), left, said(2))));
  assert.deepEqual(rows(back), ["New", "comment 1", "comment 2"]);
  assert.equal(one(d, "#event-1"), first);
  // An older line that wasn't shown stays so: it would be out of its place at the end.
  const cut = doc(talk(said(1)));
  update(cut, doc(talk(line(1), said(1))));
  assert.deepEqual(rows(cut), ["comment 1"]);
  // One that had nothing yet gains its first, and one with nothing in common is left alone.
  const none = doc(talk());
  update(none, doc(talk(line(1))));
  assert.deepEqual(rows(none), ["line 1"]);
  const far = doc(talk(said(1)));
  update(far, doc(talk(said(7), line(8))));
  assert.deepEqual(rows(far), ["comment 1"]);
});

void test("what went is removed", () => {
  const d = doc(page("<p>a</p><p>b</p>"));
  update(d, doc(page("<p>a</p>")));
  assert.equal(one(d, "[data-live-part]").innerHTML, "<p>a</p>");
});

void test("the focused control keeps focus while it stays the same control", () => {
  const form = (words: string): string =>
    `<form data-live-key="cancel"><button>${words}</button></form>`;
  const d = doc(page(form("Cancel run")));
  const button = one(d, "button") as HTMLButtonElement;
  button.focus();
  update(d, doc(page(form("Canceling…"))));
  assert.equal(d.activeElement, button);
  assert.equal(button.textContent, "Canceling…");
});

void test("Cancel never becomes Re-run in place: the old button is out of the page", () => {
  const form = (k: string): string =>
    `<form data-live-key="${k}"><input type="hidden" name="action" value="${k}"><button>${k}</button></form>`;
  const d = doc(page(form("cancel")));
  const cancel = one(d, "button");
  assert.equal(update(d, doc(page(form("rerun"), false))), false);
  assert.equal(cancel.isConnected, false);
  const was = cancel.closest("form");
  assert.equal(was?.querySelector("input")?.value, "cancel");
  assert.equal(one(d, "input").getAttribute("value"), "rerun");
});

void test("an answer that isn't the page writes nothing", () => {
  const d = doc(page("<p>a</p>"));
  assert.equal(update(d, doc("<h1>Sign in</h1>")), null);
  assert.equal(one(d, "[data-live-part]").innerHTML, "<p>a</p>");
});

const rows = (...keys: string[]): string =>
  `<ol>${keys.map((k) => `<li data-live-key="${k}"><details><summary>${k}</summary>more</details></li>`).join("")}</ol>`;

void test("a row that moves down is the same row: what the reader opened in it stays open", () => {
  const d = doc(page(rows("b", "a")));
  const b = one(d, `[data-live-key="b"]`);
  one(d, `[data-live-key="b"] details`).setAttribute("open", "");
  update(d, doc(page(rows("c", "b"))));
  assert.equal(one(d, `[data-live-key="b"]`), b);
  assert.ok(one(d, `[data-live-key="b"] details`).hasAttribute("open"));
  assert.equal(one(d, "ol").textContent, "cmorebmore");
  update(d, doc(page(rows("b", "c"))));
  assert.equal(one(d, `[data-live-key="b"]`), b);
  assert.equal(one(d, "ol").textContent, "bmorecmore");
});

const card = (notes: string, when: string): string =>
  `<h2>Status</h2>${notes}<div data-live-keep="write"><textarea></textarea><p data-live-part="when">${when}</p></div>`;

void test("a box somebody writes in keeps its words and its focus, whatever comes and goes around it", () => {
  const d = doc(page(card("", "")));
  const box = one(d, "textarea") as HTMLTextAreaElement;
  box.value = "Half a thought";
  box.focus();
  update(d, doc(page(card("<ul><li>Heard</li></ul><p>x</p>", "It waits."))));
  assert.equal(one(d, "textarea"), box);
  assert.equal(box.value, "Half a thought");
  assert.equal(d.activeElement, box);
  assert.equal(one(d, "li").textContent, "Heard");
  assert.equal(one(d, `[data-live-part="when"]`).textContent, "It waits.");
  update(d, doc(page(card("", ""))));
  assert.equal(d.querySelector("li"), null);
  assert.equal(one(d, "textarea"), box);
  // The new page has no box: what was typed isn't thrown away.
  update(d, doc(page("<h2>Status</h2>")));
  assert.equal(one(d, "textarea"), box);
});

void test("a part whose form is being filled in waits; one untouched is written", () => {
  const form = (words: string): string =>
    `<p>${words}</p><form><input name="why" value=""><input type="hidden" name="v" value="1"></form>`;
  const d = doc(page(form("one")));
  const why = one(d, "input") as HTMLInputElement;
  update(d, doc(page(form("two"))));
  assert.equal(one(d, "[data-live-part] p").textContent, "two");
  why.value = "not yet";
  update(d, doc(page(form("three"))));
  assert.equal(one(d, "[data-live-part] p").textContent, "two");
  assert.equal(why.value, "not yet");
});

void test("a popover's made-up address isn't a change", () => {
  const menu = (id: string): string =>
    `<button popovertarget="${id}">More</button><div popover id="${id}">x</div>`;
  const d = doc(page(menu("pop-1")));
  update(d, doc(page(menu("pop-2"))));
  assert.equal(one(d, "button").getAttribute("popovertarget"), "pop-1");
  assert.equal(one(d, "[popover]").id, "pop-1");
});

void test("a page where nothing changes asks less and less, and spends few of the asks its reader's open pages have", () => {
  assert.equal(paceMs(0), LIVE_MS);
  assert.equal(paceMs(5 * 60_000), 30_000);
  assert.equal(paceMs(60 * 60_000), SLOWEST_MS);
  let asks = 0;
  for (let at = LIVE_MS; at < 60 * 60_000; at += paceMs(at)) asks++;
  assert.ok(asks < 100, String(asks));
});

void test("what moved is told by how things stand, not by how long ago they were", () => {
  const at = (when: string, how: string): string =>
    standing(
      one(
        doc(page(`<p data-standing="${how}">Last used ${when}</p>`)),
        "[data-live-page]",
      ),
    );
  assert.equal(at("1 minute ago", "sign_in"), at("2 minutes ago", "sign_in"));
  assert.notEqual(at("1 minute ago", "sign_in"), at("1 minute ago", "working"));
});

void test("refused, a page waits as long as it's told", () => {
  assert.equal(refusedMs("1800"), 1_800_000);
  assert.equal(refusedMs("2"), REFUSED_MS);
  assert.equal(refusedMs(null), REFUSED_MS);
  assert.equal(refusedMs("Tue, 22 Dec 2026 01:47:00 GMT"), REFUSED_MS);
});

void test("a page that isn't live says so, and when it goes on where it knows", () => {
  const at = new Date(2026, 11, 21, 17, 47).getTime();
  assert.match(
    notLive(at),
    /isn't live just now: your open pages have asked .*by itself at .*47/,
  );
  assert.match(notLive(undefined), /isn't live just now.*tries again/);
});

void test("one ask without an answer is asked again soon and not told; two in a row are (githost#1130)", () => {
  assert.deepEqual(missedAsk(1), { wait: LIVE_MS, say: false });
  assert.deepEqual(missedAsk(2), { wait: REFUSED_MS, say: true });
  assert.deepEqual(missedAsk(9), { wait: REFUSED_MS, say: true });
});

void test("a box the reader opened holds its part as it is, though nothing is typed in it yet", () => {
  const d = doc(
    page(`<p class="says">Waiting</p><div data-live-hold><form></form></div>`),
  );
  const read = doc(page(`<p class="says">Working</p>`));
  update(d, read);
  assert.equal(one(d, ".says").textContent, "Waiting");
  one(d, "[data-live-hold]").remove();
  update(d, read);
  assert.equal(one(d, ".says").textContent, "Working");
});

void test("signed out since the page was read is told from a page they may not read anymore", () => {
  const mine = doc("<body><p>Mine</p></body>");
  const stranger = doc("<body data-stranger><p>Sign in</p></body>");
  const none = doc("<body><p>404</p></body>");
  assert.equal(signedOutSince(mine, stranger), true);
  assert.equal(signedOutSince(mine, none), false);
  assert.equal(signedOutSince(stranger, stranger), false);
  assert.equal(signedOutSince(stranger, mine), false);
});

const row = (name: string, says: string, waits = false): string =>
  `<li data-live-key="${name}" data-live-row="${name}"${waits ? " data-live-waits" : ""}>${says}</li>`;
const list = (asking: string, today: string): string =>
  `<div data-live-page data-live><div data-live-part="agents" data-live-still>${asking === "" ? "" : `<section data-live-key="asking"><ol>${asking}</ol></section>`}<section data-live-key="today"><ol>${today}</ol></section></div></div>`;
const read = (d: Document): string[] =>
  [...d.querySelectorAll("li")].map((r) => r.textContent);

void test("a list that stays put: each row says what's so now where it was, and what moved is counted", () => {
  const d = doc(
    list(row("pack", "asked", true), row("a", "one") + row("b", "two")),
  );
  let held: HeldBack | undefined;
  const hold = (h: HeldBack): void => {
    held = h;
  };
  const kept = one(d, "li");
  // Answered, it belongs under Today now; and b has spoken since, so it's before a.
  const next = doc(
    list(
      "",
      row("pack", "You, just now") + row("b", "three") + row("a", "one"),
    ),
  );
  update(d, next, hold);
  assert.deepEqual(read(d), ["You, just now", "one", "three"]);
  assert.equal(one(d, "li"), kept);
  assert.deepEqual(held, { changed: 2, waiting: [], first: "pack" });
  assert.equal(heldWords({ changed: 2, waiting: [] }), "2 changed");
  // Pressed: in order, and nothing's held anymore.
  update(d, next);
  assert.deepEqual(read(d), ["You, just now", "three", "one"]);
  update(d, next, hold);
  assert.deepEqual(held, { changed: 0, waiting: [], first: undefined });
});

void test("a row that's gone keeps its room, marked as over unless what it offers is still there (githost#981)", () => {
  const offers = (name: string, href: string): string =>
    row(name, `<a data-live-key="act" href="${href}">Look</a>`, true);
  const d = doc(list("", offers("a", "/a") + offers("b", "/b")));
  const over = (next: string): readonly boolean[] => {
    update(d, doc(next), () => undefined);
    return [...d.querySelectorAll("li")].map((r) =>
      r.hasAttribute("data-live-over"),
    );
  };
  assert.deepEqual(over(list("", offers("b", "/b"))), [true, false]);
  // Asked again, it's as it was.
  assert.deepEqual(over(list("", offers("b", "/b") + offers("a", "/a"))), [
    false,
    false,
  ]);
  // Said in another's row now, or not known, since the list couldn't be read whole.
  const both = row("b", '<a href="/b">b</a> <a href="/a">a</a>', true);
  assert.deepEqual(over(list("", both)), [false, false]);
  assert.deepEqual(over(list("", "<li data-live-unread></li>")), [
    false,
    false,
  ]);
});

void test("one that begins to wait for the reader is named, for as long as it's held back", () => {
  const d = doc(
    list(row("pack", "asked", true), row("a", "one") + row("b", "two")),
  );
  const next = doc(
    list(row("a", "asks", true) + row("pack", "asked", true), row("b", "two")),
  );
  const said: string[] = [];
  const hold = (h: HeldBack): void => {
    said.push(heldWords(h));
  };
  update(d, next, hold);
  update(d, next, hold);
  assert.deepEqual(said, ["a is waiting for you", "a is waiting for you"]);
  assert.deepEqual(read(d), ["asked", "asks", "two"]);
  update(
    d,
    doc(
      list(
        row("b", "asks", true) +
          row("a", "asks", true) +
          row("new", "asks", true),
        "",
      ),
    ),
    hold,
  );
  assert.equal(said.at(-1), "3 more are waiting for you");
});

void test("rows that only come after the last are written at once, since nothing moves for them", () => {
  const d = doc(list("", ""));
  const said: string[] = [];
  const hold = (h: HeldBack): void => {
    said.push(heldWords(h));
  };
  update(d, doc(list("", row("a", "asks", true))), hold);
  const first = one(d, "li");
  update(
    d,
    doc(list("", row("a", "asks", true) + row("b", "asks too", true))),
    hold,
  );
  assert.deepEqual(read(d), ["asks", "asks too"]);
  assert.equal(one(d, "li"), first);
  // One that comes before them would push them down, and one that goes would pull them up.
  update(
    d,
    doc(
      list(
        "",
        row("c", "first", true) +
          row("a", "asks", true) +
          row("b", "asks too", true),
      ),
    ),
    hold,
  );
  assert.deepEqual(read(d), ["asks", "asks too"]);
  update(d, doc(list("", row("b", "asks too", true))), hold);
  assert.deepEqual(read(d), ["asks", "asks too"]);
  assert.deepEqual(said, ["", "", "c is waiting for you", "1 changed"]);
});

void test("a row somebody writes in is left, and the others still say what's so", () => {
  const d = doc(
    list(
      "",
      row("a", "<textarea data-live-hold></textarea>") + row("b", "two"),
    ),
  );
  update(
    d,
    doc(list("", row("b", "three") + row("a", "one"))),
    () => undefined,
  );
  assert.ok(d.querySelector("textarea") !== null);
  assert.deepEqual(read(d), ["", "three"]);
});

void test("one that already waited under the rows isn't said to begin when it moves up into them", () => {
  const under = (...keys: readonly string[]): string =>
    `<li data-live-key="also" data-live-also='${JSON.stringify(keys)}'>Also waiting</li>`;
  const d = doc(
    list(
      "",
      row("a", "asks", true) +
        row("b", "asks too", true) +
        under("review /ada/tides/pull/5", "c"),
    ),
  );
  const said: string[] = [];
  const hold = (h: HeldBack): void => {
    said.push(heldWords(h));
  };
  // a was seen to, so there's room for c; then d begins to wait.
  const moved = row("b", "asks too", true) + row("c", "asks as well", true);
  update(d, doc(list("", moved)), hold);
  assert.deepEqual(read(d), ["asks", "asks too", "Also waiting"]);
  update(d, doc(list("", row("d", "new", true) + moved)), hold);
  assert.deepEqual(said, ["2 changed", "d is waiting for you"]);
});

void test("one only named under the rows is marked as over too, once it is, while a row above is held (githost#1160)", () => {
  const under = (...keys: readonly string[]): string =>
    `<li data-live-key="also" data-live-also='${JSON.stringify(keys)}'>${keys.map((k) => `<p data-live-line="${k}">${k}</p>`).join("")}</li>`;
  const d = doc(
    list("", row("a", "asks", true) + row("b", "too", true) + under("c", "d")),
  );
  const over = (next: string): readonly (string | null)[] => {
    update(d, doc(next), () => undefined);
    return [...d.querySelectorAll("[data-live-line][data-live-over]")].map(
      (l) => l.textContent,
    );
  };
  // One answer settled a and c. d has moved up into the rows, and still waits.
  const left = row("b", "too", true) + row("d", "still", true);
  assert.deepEqual(over(list("", left)), ["c"]);
  // Not known, since the list couldn't be read whole.
  assert.deepEqual(over(list("", `<li data-live-unread></li>${left}`)), []);
});

void test("a list to press stays put as what's above it changes, at the top of the page too (githost#1098)", () => {
  // Scrolled down, the page scrolls with it; at the top there's nothing to scroll, so room is kept.
  assert.deepEqual(keptPlace(-28, 0, 300), { room: 0, scroll: -28 });
  assert.deepEqual(keptPlace(-28, 0, 0), { room: 28, scroll: 0 });
  assert.deepEqual(keptPlace(-28, 0, 10), { room: 18, scroll: -10 });
  // Taller again, it takes that room first.
  assert.deepEqual(keptPlace(28, 28, 0), { room: 0, scroll: 0 });
  assert.deepEqual(keptPlace(40, 28, 0), { room: 0, scroll: 12 });
});
