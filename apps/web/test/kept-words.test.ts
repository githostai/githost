// What a form's post keeps when it isn't saved (src/lib/kept-words.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import {
  NOT_PROSE,
  PROSE,
  keepable,
  onlyToCopy,
  refusalOf,
  showsWords,
  typedAgain,
  wordsOf,
} from "../src/lib/kept-words.ts";

void test("a comment's words are shown, and the rest of its form is carried", () => {
  assert.deepEqual(
    wordsOf([
      ["action", "comment"],
      ["body", "Seen in Lyon."],
      ["kept_as", "7"],
    ])?.fields,
    [
      { name: "action", value: "comment", as: "hidden" },
      { name: "body", value: "Seen in Lyon.", as: "prose" },
    ],
  );
});

void test("a form nobody wrote in, a reaction and a secret keep nothing", () => {
  assert.equal(
    wordsOf([
      ["action", "close"],
      ["body", " \r\n"],
    ]),
    null,
  );
  assert.equal(
    wordsOf([
      ["action", "react"],
      ["content", "heart"],
    ]),
    null,
  );
  assert.equal(
    wordsOf([
      ["name", "KEY"],
      ["value", "s3cret"],
    ]),
    null,
  );
  assert.equal(wordsOf([["title", "Only a title"]]), null);
});

const typed = (...fields: unknown[]): [string, string] => [
  "kept_typed",
  JSON.stringify(fields),
];

void test("what the page says was typed is kept with its labels, whatever it's named", () => {
  const kept = wordsOf([
    ["action", "add"],
    ["login", "hopper"],
    ["patterns", "refs/heads/agent/*"],
    ["until", "2027-01-31"],
    typed(
      ["login", "Login", "text"],
      ["patterns", "Limit pushes to refs", "textarea"],
      ["until", "", "date"],
    ),
  ]);
  assert.deepEqual(
    kept?.fields.map((f) => [f.name, f.as, f.label, f.type]),
    [
      ["action", "hidden", undefined, undefined],
      ["login", "line", "Login", "text"],
      ["patterns", "prose", "Limit pushes to refs", undefined],
      ["until", "line", undefined, "date"],
    ],
  );
  // Sent again from there, it says the same.
  assert.deepEqual(typedAgain(kept.fields), [
    ["login", "Login", "text"],
    ["patterns", "Limit pushes to refs", "textarea"],
    ["until", "", "date"],
  ]);
  // A button that carries a login nobody typed keeps nothing.
  assert.equal(
    wordsOf([
      ["action", "remove"],
      ["login", "hopper"],
    ]),
    null,
  );
});

void test("a field named as prose that the page says wasn't typed is carried unseen", () => {
  const kept = wordsOf([
    ["reason", "completed"],
    ["body", "Done in the last change"],
    typed(["body", "Comment", "textarea"]),
  ]);
  assert.deepEqual(
    kept?.fields.map((f) => [f.name, f.as]),
    [
      ["reason", "hidden"],
      ["body", "prose"],
    ],
  );
});

void test("a secret, a code, a name typed to confirm and a claim out of shape are never kept", () => {
  assert.equal(
    wordsOf([
      ["token", "s3cret"],
      ["verify", "acceptance/atlas"],
      ["code", "ABCD-1234"],
      typed(
        ["token", "Token", "text"],
        ["verify", "Type its name", "text"],
        ["code", "Code", "text"],
      ),
    ]),
    null,
  );
  for (const claim of [
    "{",
    "7",
    '{"login":1}',
    '[["login"]]',
    '[["login","L","password"]]',
    "[null]",
  ])
    assert.equal(
      wordsOf([
        ["login", "hopper"],
        ["kept_typed", claim],
      ]),
      null,
      claim,
    );
});

void test("a line counts as shown only in a field: its word is on many pages anyway", () => {
  const line =
    wordsOf([["limit", "5"], typed(["limit", "Limit", "number"])])?.fields ??
    [];
  assert.equal(line.length, 1);
  assert.equal(showsWords("<p>5 items</p>", line), false);
  assert.equal(showsWords('<input name="limit" value="5">', line), true);
});

void test("a form about its page as it stood, or money that may have been added, isn't offered again", () => {
  const form = (name: string) => [{ name, value: "5", as: "hidden" as const }];
  assert.equal(onlyToCopy(422, form("head")), true);
  assert.equal(onlyToCopy(422, form("was")), true);
  assert.equal(onlyToCopy(422, form("amount")), false);
  assert.equal(onlyToCopy(500, form("amount")), true);
  assert.equal(onlyToCopy(500, form("body")), false);
  // Whose review to ask for can be put right and sent again, whatever commit it was read at (githost#157).
  const asks = { name: "event", value: "ASK", as: "hidden" as const };
  assert.equal(onlyToCopy(422, [...form("head"), asks]), false);
  // Signed out, nothing was done: it can be.
  for (const name of ["head", "was", "amount"])
    assert.equal(onlyToCopy(401, form(name)), false);
});

void test("signing in and joining answer for themselves", () => {
  const at = (path: string) =>
    keepable(
      new Request(`https://githost.example${path}`, {
        method: "POST",
        headers: {
          "sec-fetch-dest": "document",
          "content-type": "application/x-www-form-urlencoded",
          "content-length": "20",
        },
      }),
    );
  assert.equal(at("/signin"), false);
  assert.equal(at("/join/claim"), false);
  assert.equal(at("/joiner/atlas/settings"), true);
});

void test("a secret beside the words is left out, and said to be", () => {
  const kept = wordsOf([
    ["value", "s3cret"],
    ["note", "For the importer"],
  ]);
  assert.equal(kept?.secret, true);
  assert.ok(!JSON.stringify(kept).includes("s3cret"));
});

const post = (headers: Record<string, string>, method = "POST") =>
  new Request("https://githost.example/a/b/issues/1", {
    method,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "content-length": "20",
      ...headers,
    },
  });

void test("only a browser's own form is read: not a script's fetch, an upload or a huge post", () => {
  const nav = { "sec-fetch-dest": "document" };
  assert.equal(keepable(post(nav)), true);
  assert.equal(keepable(post(nav, "GET")), false);
  assert.equal(keepable(post({ "sec-fetch-dest": "empty" })), false);
  assert.equal(keepable(post({})), false);
  assert.equal(
    keepable(
      post({ ...nav, "content-type": "multipart/form-data; boundary=x" }),
    ),
    false,
  );
  assert.equal(keepable(post({ ...nav, "content-length": "2000001" })), false);
});

const from = new URL("https://githost.example/a/b/issues/1");
const fields =
  wordsOf([["body", 'It\'s "late" in Lyon & beyond.']])?.fields ?? [];
const to = (location: string, status = 303) =>
  new Response(null, { status, headers: { location } });
const page = (html: string, status: number) =>
  new Response(html, { status, headers: { "content-type": "text/html" } });

void test("a refused redirect gives its reason, and the way back without it", async () => {
  const r = await refusalOf(
    to("/a/b/issues/1?page=2&failed=Too+long.#end"),
    undefined,
    from,
    fields,
  );
  assert.equal(r?.why, "Too long.");
  assert.equal(r.back, "/a/b/issues/1?page=2#end");
});

void test("a post sent to sign in is signed out", async () => {
  const r = await refusalOf(
    to("/signin?next=%2Fa&again=1"),
    undefined,
    from,
    fields,
  );
  assert.equal(r?.signedOut, true);
  assert.equal(r.status, 401);
});

void test("saved, part saved, or gone elsewhere: nothing to keep", async () => {
  for (const res of [
    to("/a/b/issues/1?done=Saved."),
    to("/a/b/issues/1?done=Commented.&failed=Not+closed."),
    to("https://elsewhere.example/?failed=x"),
    page("", 200),
  ])
    assert.equal(await refusalOf(res, undefined, from, fields), null);
});

void test("an error page drops the words; a form drawn again with them keeps them itself", async () => {
  for (const status of [403, 404, 429, 500])
    assert.equal(
      (await refusalOf(page("<h1>No</h1>", status), undefined, from, fields))
        ?.status,
      status,
    );
  const again =
    "<textarea>It&#39;s &quot;late&quot; in Lyon &amp; beyond.</textarea>";
  assert.ok(showsWords(again, fields));
  assert.equal(
    await refusalOf(page(again, 422), undefined, from, fields),
    null,
  );
  assert.equal(
    (await refusalOf(null, new Error("x"), from, fields))?.status,
    500,
  );
});

void test("only githost's own failure leaves it unknown whether it was saved", async () => {
  const unknown = async (res: Response | null, error?: unknown) =>
    (await refusalOf(res, error, from, fields))?.unknown;
  assert.equal(await unknown(page("", 500)), true);
  assert.equal(await unknown(null, new Error("x")), true);
  assert.equal(await unknown(page("", 403)), false);
  assert.equal(await unknown(to("/a/b/issues/1?failed=Too+long.")), false);
  assert.equal(
    (await refusalOf(page("", 503), undefined, from, fields, true))?.unknown,
    false,
  );
});

void test("words that are all quotes and brackets aren't taken as shown", () => {
  const marks = wordsOf([["body", '<>\n""']])?.fields ?? [];
  assert.equal(showsWords("<h1>No</h1>", marks), false);
});

void test("a deploy's changeover says it's updating; a service's refusal says which", async () => {
  const updating = await refusalOf(
    page("", 503),
    undefined,
    from,
    fields,
    true,
  );
  assert.equal(updating?.status, 503);
  assert.match(updating.why, /updating, so this wasn't saved/);
  for (const status of [403, 404])
    assert.equal(
      (await refusalOf(null, { status }, from, fields))?.status,
      status,
    );
});

void test("a description an edit didn't touch isn't something they wrote", () => {
  const edit = (body: string) =>
    wordsOf([
      ["title", "New"],
      ["title_was", "Old"],
      ["body", body],
      ["body_was", "As it\nwas"],
    ]);
  assert.equal(edit("As it\r\nwas"), null);
  assert.equal(
    edit("Changed")?.fields.find((f) => f.name === "body")?.as,
    "prose",
  );
});

void test("every text area's words are kept, or said here not to be prose", () => {
  const src = new URL("../src/", import.meta.url).pathname;
  const names = new Map<string, string>();
  for (const file of globSync("**/*.{astro,tsx}", { cwd: src }))
    for (const [area] of readFileSync(src + file, "utf8").matchAll(
      /<textarea[^>]*/g,
    )) {
      const name = /\sname="([^"]+)"/.exec(area)?.[1];
      if (name !== undefined) names.set(name, file);
    }
  assert.ok(names.size > 10, "found the text areas");
  for (const [name, file] of names)
    assert.ok(
      PROSE.has(name) !== NOT_PROSE.has(name),
      `${file}: a text area named ${name}. Add it to PROSE in lib/kept-words.ts if people write prose in it, or to NOT_PROSE if they don't`,
    );
});
