// What changed within an edited line (lib/diff-marks.ts, githost/githost#309): which words are marked, and
// when nothing is.
import assert from "node:assert/strict";
import test from "node:test";
import { parsePatch } from "../src/lib/diff.ts";
import { editsOf } from "../src/lib/diff-marks.ts";

/** Each changed line of a patch with its marks in brackets. */
function marked(
  dels: readonly string[],
  adds: readonly string[],
  spaces = true,
): string[] {
  const lines = parsePatch(
    [
      "@@ -1 +1 @@",
      ...dels.map((l) => "-" + l),
      ...adds.map((l) => "+" + l),
      "",
    ].join("\n"),
  );
  const { marks } = editsOf(lines, { spaces });
  return lines.slice(1).map(({ text }, i) => {
    let out = "";
    let at = 0;
    for (const [from, to] of marks.get(i + 1) ?? []) {
      assert.ok(from >= at && to > from && to <= text.length);
      out += text.slice(at, from) + "[" + text.slice(from, to) + "]";
      at = to;
    }
    return out + text.slice(at);
  });
}

void test("a changed name is marked whole, on both sides", () => {
  assert.deepEqual(
    marked(["let userName = read();"], ["let userId = read();"]),
    ["let [userName] = read();", "let [userId] = read();"],
  );
  assert.deepEqual(marked(["a_b = 1;"], ["a-b = 1;"]), [
    "[a_b] = 1;",
    "[a-b] = 1;",
  ]);
  assert.deepEqual(marked(["it hasn't come"], ["it isn't come"]), [
    "it [hasn't] come",
    "it [isn't] come",
  ]);
  assert.deepEqual(
    marked(
      ["const user_name = userName.trim();"],
      ["const who = person.trim();"],
    ),
    [
      "const [user_name] = [userName].trim();",
      "const [who] = [person].trim();",
    ],
  );
});

void test("what was only added is marked on the new line alone, without the space beside it", () => {
  assert.deepEqual(
    marked(["call(first, second);"], ["call(first, second, third);"]),
    ["call(first, second);", "call(first, second[, third]);"],
  );
  assert.deepEqual(
    marked(["What they do there."], ["What they and others do there."]),
    ["What they do there.", "What they [and others] do there."],
  );
});

void test("a re-indent marks only the indentation that came or went", () => {
  assert.deepEqual(
    marked(["  go();", "  stop();"], ["    go();", "    stop();"]),
    ["  go();", "  stop();", "  [  ]go();", "  [  ]stop();"],
  );
  assert.deepEqual(marked(["\t\tgo();"], ["\tgo();"]), [
    "\t[\t]go();",
    "\tgo();",
  ]);
});

void test("of padding within a line, only the spaces that came or went are marked", () => {
  // A table lined up again around a longer cell: no box as wide as the column.
  assert.deepEqual(
    marked(
      ["| `name`      | what it is |"],
      ["| `name`, `id`      | what it is |"],
    ),
    ["| `name`      | what it is |", "| `name`[, `id`]      | what it is |"],
  );
  assert.deepEqual(marked(["| one     | two |"], ["| one   | two |"]), [
    "| one   [  ]| two |",
    "| one   | two |",
  ]);
  assert.deepEqual(marked(["let a = 1;"], ["let a = 1;  "]), [
    "let a = 1;",
    "let a = 1;[  ]",
  ]);
  assert.deepEqual(marked(["one\ttwo three"], ["one  two three"]), [
    "one[\t]two three",
    "one[  ]two three",
  ]);
});

void test("with whitespace hidden, a difference in spaces isn't marked", () => {
  assert.deepEqual(marked(["  let a = one;"], ["    let a  = two;"], false), [
    "  let a = [one];",
    "    let a  = [two];",
  ]);
});

void test("a single change is marked however much of the line it is, when a word outside it stayed", () => {
  assert.deepEqual(
    marked(["const key = `${need}/${cause}`;"], ["const key = keyOf(g);"]),
    ["const key = [`${need}/${cause}`];", "const key = [keyOf(g)];"],
  );
  // Only quotes and a comma stayed: a list's entry gone, and another come.
  assert.deepEqual(marked(['"apples",'], ['"pears",']), [
    '"apples",',
    '"pears",',
  ]);
});

void test("lines that share little are one gone and one come: nothing is marked", () => {
  for (const [a, b] of [
    ["  repoId: number,", "  names: Resolved,"],
    ["return true;", "refused(context, agent, live.id, now);"],
    ["counts[agent.need]++;", "groups.push(alone(row, agent, person));"],
    ["  );", "  ]);"],
  ] as const)
    assert.deepEqual(marked([a], [b]), [a, b]);
});

void test("many scraps on one line are noise: nothing is marked", () => {
  const a = "one of two or three in four by five at six";
  const b = "uno of dos or tres in cuatro by cinco at seis";
  assert.deepEqual(marked([a], [b]), [a, b]);
});

void test("an edited line is found under one put in above it, which isn't marked", () => {
  assert.deepEqual(
    marked(
      ["const total = sum(rows);"],
      ["// Rows nobody owns count too.", "const total = sum(all);"],
    ),
    [
      "const total = sum([rows]);",
      "// Rows nobody owns count too.",
      "const total = sum([all]);",
    ],
  );
});

void test("a line split over several marks what's new, not what moved to the next line", () => {
  assert.deepEqual(
    marked(
      [
        "const seal = async (caller: Caller): Promise<Record<string, string>> => {",
      ],
      [
        "const seal = async (",
        "  caller: Caller,",
        "  session: string | null = null,",
        "): Promise<Record<string, string>> => {",
      ],
    ),
    [
      "const seal = async (caller: Caller): Promise<Record<string, string>> => {",
      "const seal = async (",
      "  caller: Caller[,]",
      "  session: string | null = null,",
      "): Promise<Record<string, string>> => {",
    ],
  );
});

void test("a paragraph wrapped again marks the words put in", () => {
  assert.deepEqual(
    marked(
      [
        "The owners get a notice, and the list says",
        "which of the agents stopped.",
      ],
      [
        "The owners get a notice by mail, and the",
        "list says which of the agents stopped.",
      ],
    ),
    [
      "The owners get a notice, and the list says",
      "which of the agents stopped.",
      "The owners get a notice [by mail], and the",
      "list says which of the agents stopped.",
    ],
  );
});

void test("a word dropped while a paragraph was wrapped again is marked", () => {
  assert.deepEqual(
    marked(
      [
        "The owners always get a notice, and the list",
        "says which of the agents stopped.",
      ],
      [
        "The owners get a notice, and the list says",
        "which of the agents stopped.",
      ],
    ),
    [
      "The owners [always] get a notice, and the list",
      "says which of the agents stopped.",
      "The owners get a notice, and the list says",
      "which of the agents stopped.",
    ],
  );
});

void test("a line of data, and a block past its limits, cost little and say nothing wrong", () => {
  const long = "x ".repeat(6_000);
  assert.deepEqual(marked([long + "a"], [long + "b"]), [
    long + "a",
    long + "b",
  ]);
  const block = (name: string) =>
    Array.from(
      { length: 400 },
      (_, i) => `${name}(${String(i)}, ${"y z ".repeat(40)});`,
    );
  const [dels, adds] = [block("before"), block("after")];
  const said = marked(dels, adds);
  assert.deepEqual(
    said.map((l) => l.replace(/[[\]]/g, "")),
    [...dels, ...adds],
  );
  assert.equal(said[0]?.startsWith("[before]("), true);
});

void test("a note that a file has no last newline doesn't part a line from what it became", () => {
  const lines = parsePatch(
    "@@ -1 +1 @@\n-export const a = 1;\n\\ No newline at end of file\n+export const b = 1;\n",
  );
  const { marks, became } = editsOf(lines, { spaces: true });
  assert.deepEqual([...became], [[1, 3]]);
  assert.deepEqual(
    [...marks],
    [
      [1, [[13, 14]]],
      [3, [[13, 14]]],
    ],
  );
});
