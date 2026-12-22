// A Project view's writes as forms (lib/projects/moves.ts): a heading's key as the value a write
// sets and back, a posted form read, and the outcome its redirect carries, Undo included.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dayName,
  itemRefOf,
  keyOfValue,
  outcomeOf,
  outcomeParam,
  valueOfKey,
  writeFormOf,
  type Outcome,
} from "../src/lib/projects/moves.ts";

const form = (pairs: [string, string][]): FormData => {
  const f = new FormData();
  for (const [k, v] of pairs) f.append(k, v);
  return f;
};

void test("a key is the value a write sets, and a before value is its key again", () => {
  assert.deepEqual(valueOfKey("none"), null);
  assert.deepEqual(valueOfKey("f75ad846"), { raw: "f75ad846" });
  assert.deepEqual(valueOfKey("t:a: b"), { text: "a: b" });
  assert.deepEqual(valueOfKey("n:3.5"), { number: 3.5 });
  assert.deepEqual(valueOfKey("d:2027-01-04"), { date: "2027-01-04" });
  // From the issue itself: no Project write sets them.
  for (const k of [
    "u:7",
    "l:bug",
    "r:12",
    "m:v1",
    "y:Bug",
    "p:12#3",
    "all",
    "n:x",
  ])
    assert.equal(valueOfKey(k), undefined, k);
  // What a write's `before` holds, as Undo's form carries it: the same value again (an option's or
  // an iteration's id read by the field's kind).
  assert.deepEqual(valueOfKey(keyOfValue(null)), null);
  assert.deepEqual(valueOfKey(keyOfValue({ optionId: "ab12cd34" })), {
    raw: "ab12cd34",
  });
  assert.deepEqual(valueOfKey(keyOfValue({ iterationId: "0011aabb" })), {
    raw: "0011aabb",
  });
  assert.deepEqual(valueOfKey(keyOfValue({ text: "x:y" })), { text: "x:y" });
  assert.deepEqual(valueOfKey(keyOfValue({ number: 2 })), { number: 2 });
  assert.deepEqual(valueOfKey(keyOfValue({ date: "2027-01-04" })), {
    date: "2027-01-04",
  });
});

void test("op=move reads its place and values; one that says nowhere is refused", () => {
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "move"],
        ["item", "4"],
        ["expect", "1700"],
        ["field", "2"],
        ["after", ""],
      ]),
    ),
    {
      op: "move",
      item: 4,
      expect: 1700,
      place: { at: "top" },
      values: [],
      assign: undefined,
      reopen: undefined,
      holds: [],
      field: 2,
      undo: false,
      again: false,
    },
  );
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "move"],
        ["item", "4"],
        ["field", "2"],
        ["to", "ab12cd34"],
        ["laneField", "5"],
        ["lane", "t:x"],
      ]),
    ),
    {
      op: "move",
      item: 4,
      expect: undefined,
      place: undefined,
      values: [
        { fieldId: 2, key: "ab12cd34" },
        { fieldId: 5, key: "t:x" },
      ],
      assign: undefined,
      reopen: undefined,
      holds: [],
      field: 2,
      undo: false,
      again: false,
    },
  );
  const bottom = writeFormOf(
    form([
      ["op", "move"],
      ["item", "4"],
      ["bottom", "9"],
    ]),
  );
  assert.ok(
    "op" in bottom && bottom.op === "move" && bottom.place?.at === "bottom",
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "move"],
          ["item", "4"],
          ["field", "2"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "move"],
          ["item", "4"],
          ["after", "x"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "move"],
          ["item", "4"],
          ["expect", "soon"],
          ["after", ""],
        ]),
      ),
  );
});

void test("op=set reads value:<fieldId> fields; op=add needs a title", () => {
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "set"],
        ["item", "4"],
        ["expect", "9"],
        ["value:2", ""],
        ["value:3", "2027-01-04"],
      ]),
    ),
    {
      op: "set",
      item: 4,
      expect: 9,
      values: [
        { fieldId: 2, raw: null },
        { fieldId: 3, raw: "2027-01-04" },
      ],
      was: [],
      again: false,
    },
  );
  // clear=1 clears every field the form names.
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "set"],
        ["item", "4"],
        ["value:2", "2027-01-04"],
        ["value:3", "2027-02-01"],
        ["clear", "1"],
      ]),
    ),
    {
      op: "set",
      item: 4,
      expect: undefined,
      values: [
        { fieldId: 2, raw: null },
        { fieldId: 3, raw: null },
      ],
      was: [],
      again: false,
    },
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "set"],
          ["item", "4"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "set"],
          ["item", "4"],
          ["value:x", "1"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "add"],
          ["title", "  "],
        ]),
      ),
  );
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "add"],
        ["title", " Draft "],
        ["field", "2"],
        ["v", "2:ab12cd34"],
      ]),
    ),
    {
      op: "add",
      what: { draft: "Draft" },
      values: [{ fieldId: 2, key: "ab12cd34" }],
      field: 2,
    },
  );
});

void test("a drop in another person's lane says who to assign, and other lanes set their field", () => {
  const move = (pairs: [string, string][]) => {
    const f = writeFormOf(form([["op", "move"], ["item", "4"], ...pairs]));
    assert.ok("op" in f && f.op === "move", JSON.stringify(f));
    return { assign: f.assign, values: f.values };
  };
  const lane = (was: string, to: string) =>
    move([
      ["laneField", "5"],
      ["laneWas", was],
      ["lane", to],
    ]);
  assert.deepEqual(lane("u:7", "u:8"), {
    assign: { add: [8], remove: [7] },
    values: [],
  });
  assert.deepEqual(lane("none", "u:8").assign, { add: [8], remove: [] });
  // To "No one" it's taken off whose lane it was in, and the field isn't sent a value.
  assert.deepEqual(lane("u:7", "none"), {
    assign: { add: [], remove: [7] },
    values: [],
  });
  assert.deepEqual(lane("ab12cd34", "none"), {
    assign: undefined,
    values: [{ fieldId: 5, key: "none" }],
  });
  // The menu posts the lane it's in whatever it moves: to a column, no one is reassigned.
  assert.deepEqual(
    move([
      ["field", "2"],
      ["to", "ab12cd34"],
      ["laneField", "5"],
      ["laneWas", "u:7"],
    ]),
    { assign: undefined, values: [{ fieldId: 2, key: "ab12cd34" }] },
  );
  // Undo names them itself.
  assert.deepEqual(
    move([
      ["undo", "1"],
      ["after", ""],
      ["assign", "7"],
      ["unassign", "8"],
    ]).assign,
    { add: [7], remove: [8] },
  );
  // And when the move it takes back closed the issue.
  const back = writeFormOf(
    form([
      ["op", "move"],
      ["item", "4"],
      ["undo", "1"],
      ["after", ""],
      ["reopen", "1690"],
    ]),
  );
  assert.ok("op" in back && back.op === "move" && back.reopen === 1690);
});

void test("an outcome survives its redirect's address, Undo and all", () => {
  const o: Outcome = {
    kind: "moved",
    item: 4,
    said: "Moved “A & B” to Done.",
    undo: {
      after: null,
      expect: 1700,
      values: [{ fieldId: 2, key: "t:a=b&c" }],
      assign: { add: [7], remove: [8, 9] },
      reopen: 1690,
      holds: [{ fieldId: 2, key: "o:done" }],
    },
  };
  const q = new URLSearchParams({ done: outcomeParam(o) });
  assert.deepEqual(outcomeOf(new URLSearchParams(q.toString())), o);
  assert.equal(outcomeOf(new URLSearchParams("done=Saved")), undefined);
  assert.equal(outcomeOf(new URLSearchParams("")), undefined);
});

void test("a set refused for someone's change carries what was typed, and what it holds now", () => {
  const o: Outcome = {
    kind: "conflict",
    item: 4,
    said: "“Anchor” wasn't changed. Its Notes is theirs now.",
    undo: undefined,
    yours: {
      said: "mine & all",
      sets: [
        { fieldId: 2, raw: "mine & all", was: "theirs" },
        { fieldId: 3, raw: "", was: "" },
      ],
    },
  };
  const q = new URLSearchParams({ done: outcomeParam(o) });
  assert.deepEqual(outcomeOf(new URLSearchParams(q.toString())), o);
});

void test("a write sent again after a lost answer is read as one, and its outcome survives the address", () => {
  const read = writeFormOf(
    form([
      ["op", "move"],
      ["item", "4"],
      ["expect", "1700"],
      ["after", ""],
      ["again", "1"],
    ]),
  );
  assert.ok("op" in read && read.op === "move" && read.again);
  const o: Outcome = {
    kind: "stood",
    item: 4,
    said: "“A” was changed by your first try, or by someone else.",
    undo: undefined,
  };
  assert.deepEqual(
    outcomeOf(new URLSearchParams({ done: outcomeParam(o) })),
    o,
  );
});

void test("a view's write is read from its form, and a bad one says why", () => {
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "view-new"],
        ["layout", "roadmap"],
      ]),
    ),
    { op: "view-new", layout: "roadmap" },
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "view-new"],
          ["layout", "gantt"],
        ]),
      ),
  );
  assert.deepEqual(writeFormOf(form([["op", "view-save"]])), {
    op: "view-save",
  });
  const move = (view: string, after: string) =>
    writeFormOf(
      form([
        ["op", "view-move"],
        ["view", view],
        ["after", after],
      ]),
    );
  assert.deepEqual(move("3", "1"), { op: "view-move", view: 3, after: 1 });
  assert.deepEqual(move("3", "0"), { op: "view-move", view: 3, after: null });
  for (const [view, after] of [
    ["0", "1"],
    ["3", ""],
    ["3", "3"],
    ["x", "1"],
  ])
    assert.ok("bad" in move(view ?? "", after ?? ""), `${view} ${after}`);
  assert.deepEqual(writeFormOf(form([["op", "view-delete"]])), {
    op: "view-delete",
  });
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "view-rename"],
        ["name", "  Triage "],
      ]),
    ),
    { op: "view-rename", name: "Triage" },
  );
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "view-copy"],
        ["name", "Mine, changed"],
        ["changes", "1"],
      ]),
    ),
    {
      op: "view-copy",
      name: "Mine, changed",
      changes: true,
    },
  );
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "view-copy"],
        ["name", "Copy of Board"],
      ]),
    ),
    { op: "view-copy", name: "Copy of Board", changes: false },
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "view-rename"],
          ["name", "   "],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "view-rename"],
          ["name", "x".repeat(257)],
        ]),
      ),
  );
  assert.ok("bad" in writeFormOf(form([["op", "view-move"]])));
});

void test("a view's outcome rides the address back", () => {
  const o: Outcome = {
    kind: "view",
    item: undefined,
    said: "Made “View 5”.",
    undo: undefined,
  };
  assert.deepEqual(
    outcomeOf(new URLSearchParams({ done: outcomeParam(o) })),
    o,
  );
});

void test("a roadmap's date fields are made together: a start and a target, or the one that's named", () => {
  const names = (...given: string[]) =>
    writeFormOf(
      form([
        ["op", "field"],
        ...given.map((n): [string, string] => ["name", n]),
      ]),
    );
  assert.deepEqual(names("Start date", " Target date "), {
    op: "field",
    names: ["Start date", "Target date"],
  });
  assert.deepEqual(names("", "Target date"), {
    op: "field",
    names: ["Target date"],
  });
  assert.deepEqual(names("", " "), { bad: "a field needs a name" });
  assert.deepEqual(names("Due", "due"), {
    bad: "the two fields need different names",
  });
  assert.ok("bad" in names("One", "Two", "Three"));
});

void test("Add item names an issue or pull request by owner/repo#n or its address, else it's a draft", () => {
  assert.deepEqual(itemRefOf("harbor/host#12"), {
    owner: "harbor",
    repo: "host",
    number: 12,
  });
  assert.deepEqual(itemRefOf("https://githost.ai/harbor/host/pull/7/files"), {
    owner: "harbor",
    repo: "host",
    number: 7,
  });
  assert.deepEqual(itemRefOf("http://127.0.0.1:8787/harbor/host.js/issues/3"), {
    owner: "harbor",
    repo: "host.js",
    number: 3,
  });
  assert.equal(itemRefOf("Fix #12 in the docs"), undefined);
  assert.equal(itemRefOf("#12"), undefined);
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "add"],
        ["title", "harbor/host#4"],
      ]),
    ),
    {
      op: "add",
      what: { ref: { owner: "harbor", repo: "host", number: 4 } },
      values: [],
      field: undefined,
    },
  );
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "add"],
        ["title", "Write the pricing page"],
      ]),
    ),
    {
      op: "add",
      what: { draft: "Write the pricing page" },
      values: [],
      field: undefined,
    },
  );
});

void test("Add selected items names one repository and its numbers, each once, at most 50", () => {
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "add-batch"],
        ["repo", "rhea/harbor"],
        ["n", "3"],
        ["n", "5"],
        ["n", "3"],
        ["v", "2:f75ad846"],
      ]),
    ),
    {
      op: "add-batch",
      owner: "rhea",
      repo: "harbor",
      numbers: [3, 5],
      values: [{ fieldId: 2, key: "f75ad846" }],
    },
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "add-batch"],
          ["repo", "harbor"],
          ["n", "1"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "add-batch"],
          ["repo", "rhea/harbor"],
        ]),
      ),
  );
  assert.ok(
    "bad" in
      writeFormOf(
        form([
          ["op", "add-batch"],
          ["repo", "rhea/harbor"],
          ["n", "x"],
        ]),
      ),
  );
  const many = Array.from({ length: 51 }, (_, i): [string, string] => [
    "n",
    String(i + 1),
  ]);
  assert.ok(
    "bad" in
      writeFormOf(
        form([["op", "add-batch"], ["repo", "rhea/harbor"], ...many]),
      ),
  );
});

void test("a set names only what changed (was:<fieldId>), and a date reads as people say it", () => {
  const set = (pairs: [string, string][]) =>
    writeFormOf(form([["op", "set"], ["item", "4"], ...pairs]));
  // The popover posts Start unchanged and Target moved: only Target is set.
  assert.deepEqual(
    set([
      ["value:2", "2026-12-17"],
      ["was:2", "2026-12-17"],
      ["value:3", "2027-01-08"],
      ["was:3", "2027-01-04"],
    ]),
    {
      op: "set",
      item: 4,
      expect: undefined,
      values: [{ fieldId: 3, raw: "2027-01-08" }],
      was: [{ fieldId: 3, raw: "2027-01-04" }],
      again: false,
    },
  );
  // Nothing changed: every value stays, so the write still says what it holds.
  assert.deepEqual(
    set([
      ["value:2", "2026-12-17"],
      ["was:2", "2026-12-17"],
    ]),
    {
      op: "set",
      item: 4,
      expect: undefined,
      values: [{ fieldId: 2, raw: "2026-12-17" }],
      was: [{ fieldId: 2, raw: "2026-12-17" }],
      again: false,
    },
  );
  const now = new Date("2026-12-17T12:00:00Z");
  assert.equal(dayName("2026-12-17", now), "Dec 17");
  assert.equal(dayName("2027-01-04", now), "Jan 4, 2027");
});

void test("New column names the field, and its option's name, color and description", () => {
  const made = (pairs: [string, string][]) =>
    writeFormOf(form([["op", "view-column-new"], ...pairs]));
  assert.deepEqual(
    made([
      ["field", "3"],
      ["name", "  Blocked "],
      ["color", "RED"],
      ["description", "Waiting on someone else"],
    ]),
    {
      op: "view-column-new",
      fieldId: 3,
      name: "Blocked",
      color: "RED",
      description: "Waiting on someone else",
    },
  );
  assert.deepEqual(
    made([
      ["field", "3"],
      ["name", " "],
      ["color", "RED"],
    ]),
    {
      bad: "a column needs a name",
    },
  );
  assert.deepEqual(
    made([
      ["field", "3"],
      ["name", "Blocked"],
      ["color", "TEAL"],
    ]),
    {
      bad: "choose one of the colors",
    },
  );
  assert.deepEqual(
    made([
      ["name", "Blocked"],
      ["color", "RED"],
    ]),
    {
      bad: "the form names no column",
    },
  );
});

void test("A column's Archive all and Delete name the field and the column", () => {
  const made = (op: string, pairs: [string, string][]) =>
    writeFormOf(form([["op", op], ...pairs]));
  for (const op of ["view-column-archive", "view-column-delete"] as const)
    assert.deepEqual(
      made(op, [
        ["field", "3"],
        ["key", "47fc9ee4"],
        ["name", " Todo "],
      ]),
      { op, fieldId: 3, key: "47fc9ee4", name: "Todo" },
    );
  assert.deepEqual(made("view-column-delete", [["field", "3"]]), {
    bad: "the form names no column",
  });
  assert.deepEqual(made("view-column-archive", [["key", "none"]]), {
    bad: "the form names no column",
  });
});

void test("a paste pairs each cell with its value and what it held, and its Undo rides the outcome", () => {
  const paste = (pairs: [string, string][]) =>
    writeFormOf(form([["op", "paste"], ...pairs]));
  assert.deepEqual(
    paste([
      ["field", "7"],
      ["cell", "11"],
      ["raw", "opt-a"],
      ["was", "opt-b"],
      ["cell", "12"],
      ["raw", " "],
      ["was", " as it was "],
    ]),
    {
      op: "paste",
      fieldId: 7,
      sets: [
        {
          item: 11,
          raw: "opt-a",
          was: "opt-b",
          reopen: null,
          after: undefined,
        },
        // What it takes is trimmed, as op=set's is; what it held is compared, so it stays whole.
        {
          item: 12,
          raw: null,
          was: " as it was ",
          reopen: null,
          after: undefined,
        },
      ],
      undo: false,
      moved: false,
    },
  );
  const bad = (pairs: [string, string][]) => {
    const f = paste(pairs);
    return "bad" in f ? f.bad : "read";
  };
  const cell = (n: number): [string, string][] => [
    ["cell", String(n)],
    ["raw", "x"],
    ["was", ""],
  ];
  assert.equal(bad(cell(1)), "the form names no field");
  assert.equal(
    bad([
      ["field", "7"],
      ["cell", "1"],
      ["raw", "x"],
    ]),
    "the form's cells and values don't pair",
  );
  assert.equal(
    bad([["field", "7"], ...cell(1), ...cell(1)]),
    "the form names a cell twice",
  );
  // One value for every cell (a group's "Move items to…", a chosen card's menu), each with what it held: a move.
  assert.deepEqual(
    paste([
      ["field", "7"],
      ["raw", "it-2"],
      ...[1, 2, 3].flatMap((n): [string, string][] => [
        ["cell", String(n)],
        ["was", "it-1"],
      ]),
    ]),
    {
      op: "paste",
      fieldId: 7,
      sets: [1, 2, 3].map((item) => ({
        item,
        raw: "it-2",
        was: "it-1",
        reopen: null,
        after: undefined,
      })),
      undo: false,
      moved: true, // said as a move
    },
  );
  assert.equal(
    bad([
      ["field", "7"],
      ...[1, 2, 3].flatMap((n): [string, string][] => [
        ["cell", String(n)],
        ["was", ""],
      ]),
      ["raw", "a"],
      ["raw", "b"],
    ]),
    "the form's cells and values don't pair",
  );
  assert.equal(
    bad([
      ["field", "7"],
      ...Array.from({ length: 51 }, (_, i) => cell(i + 1)).flat(),
    ]),
    "paste into at most 50 cells at a time",
  );
  // The outcome carries what Undo posts: what each cell held, what it holds now, and a close to take back.
  const o: Outcome = {
    kind: "set",
    item: undefined,
    said: "Set Status to Done on 2 items.",
    undo: undefined,
    pasted: {
      op: "paste",
      fieldId: 7,
      sets: [
        {
          item: 11,
          raw: "opt-b",
          was: "opt-a",
          reopen: 1_797_000_000_000,
          after: undefined,
        },
        { item: 12, raw: null, was: "opt-a", reopen: null, after: undefined },
      ],
    },
  };
  assert.deepEqual(
    outcomeOf(new URLSearchParams({ done: outcomeParam(o) })),
    o,
  );
  const plain: Outcome = {
    kind: "set",
    item: 3,
    said: "Set Status to Done on “X”.",
    undo: undefined,
  };
  assert.deepEqual(
    outcomeOf(new URLSearchParams({ done: outcomeParam(plain) })),
    plain,
  );
});

void test("several cards dragged together are a paste that places each, and its Undo carries where they were", () => {
  const card = (n: number, after: string): [string, string][] => [
    ["cell", String(n)],
    ["was", "todo"],
    ["after", after],
  ];
  const read = (...cards: [string, string][][]) =>
    writeFormOf(
      form([["op", "paste"], ["field", "7"], ["raw", "done"], ...cards.flat()]),
    );
  const got = read(card(11, ""), card(12, "11"), card(13, "-"));
  assert.ok("op" in got && got.op === "paste");
  assert.deepEqual(
    got.sets.map((x) => x.after),
    [null, 11, undefined],
  );
  assert.deepEqual(read(card(11, "x")), {
    bad: "the form's places aren't items",
  });
  assert.deepEqual(read(card(11, ""), card(12, "11").slice(0, 2)), {
    bad: "the form's cells and values don't pair",
  });
  const o: Outcome = {
    kind: "set",
    item: undefined,
    said: "Moved 3 items to Done.",
    undo: undefined,
    pasted: { op: "paste", fieldId: 7, sets: got.sets },
  };
  assert.deepEqual(
    outcomeOf(new URLSearchParams({ done: outcomeParam(o) })),
    o,
  );
});

void test("Check other owners posts only its op, and its outcome rides the redirect", () => {
  // Nothing posted picks whom to ask: the Project chooses the owners.
  assert.deepEqual(
    writeFormOf(
      form([
        ["op", "check-owners"],
        ["owner", "7"],
      ]),
    ),
    { op: "check-owners" },
  );
  const checked: Outcome = {
    kind: "checked",
    item: undefined,
    said: "Checked three more owners. 2 more to check: check again to see their items.",
    undo: undefined,
  };
  assert.deepEqual(
    outcomeOf(new URLSearchParams({ done: outcomeParam(checked) })),
    checked,
  );
});
