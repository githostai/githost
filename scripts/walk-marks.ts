// What changed within an edited line is marked (githost/githost#309), wherever a diff is drawn: a pull request's
// files, unified and split, a commit, a comparison, the lines above a comment, and a suggestion.
//
//   node scripts/look.ts --walk scripts/walk-marks.ts
import type { Walk } from "./look.ts";

const REPO = "harbor/host";
const OLD = `import { compare } from "./compare.ts";

export function tides(userName: string, port: Port): Tide[] {
  const user_name = userName.trim();
  // Reads the tide tables, and says when they're old.
  const found = compare(port.base, port.head);
  if (found.length === 0) {
    report("nothing changed", user_name);
    return [];
  }
  const a_b = found.map((t) => t.height);
  return found.filter((t) => t.height > 0 && t.harbor === port.name && t.station !== undefined);
}
`;
const NEW = `import { compare } from "./compare.ts";

export function tides(userId: string, port: Port): Tide[] {
  const user_names = userId.trim();
  // Reads the harbor's tables, and says when they're out of date.
  const limit = 3000;
  const found = compare(port.base, port.head, { onto: port.onto, limit });
  if (found.length > 0) {
    if (port.open) {
      report("nothing changed", user_name);
      return [];
    }
  }
  const a-b = found.map((t) => t.height);
  return found.filter((t) => t.height >= 0 && t.harbor === port.name && t.station !== undefined);
}
`;

const PROSE_OLD = `# Tides

The harbor reads its tide tables once a day, early in the morning, and tells every boat that asked when it's safe to leave.
A boat that didn't ask hears nothing, so ask before you sail and check the board by the gate.

- Boats are moored in order: ferries, tugs, sailboats and then whoever comes last to the quay
- The gate closes at nine
`;
const PROSE_NEW = `# Tides

The harbor reads its tide tables twice a day, at dawn and at noon, and tells every boat in port when it's safe to leave.
A boat that's away hears nothing, so ask before you
sail and check the board by the gate.

- Boats are moored in order: ferries, tugs, sailboats, and then whoever comes last to the quay
- The gate closes at ten
`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const call = async <T>(method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return JSON.parse(text) as T;
  };
  const write = (
    path: string,
    branch: string,
    text: string,
    message: string,
    sha?: string,
  ): Promise<{ content: { sha: string }; commit: { sha: string } }> =>
    call("PUT", `/repos/${REPO}/contents/${path}`, {
      message,
      branch,
      content: Buffer.from(text).toString("base64"),
      ...(sha === undefined ? {} : { sha }),
    });
  const main = await call<{ object: { sha: string } }>(
    "GET",
    `/repos/${REPO}/git/ref/heads/main`,
  );
  for (const b of ["tides-before", "tides-after"])
    await call("POST", `/repos/${REPO}/git/refs`, {
      ref: `refs/heads/${b}`,
      sha: main.object.sha,
    });
  const before = await write(
    "src/tides.ts",
    "tides-before",
    OLD,
    "Add the tides",
  );
  const prose = await write(
    "docs/tides.md",
    "tides-before",
    PROSE_OLD,
    "Say how the tides are read",
  );
  await call("PATCH", `/repos/${REPO}/git/refs/heads/tides-after`, {
    sha: prose.commit.sha,
  });
  await write(
    "docs/tides.md",
    "tides-after",
    PROSE_NEW,
    "Read them twice a day",
    prose.content.sha,
  );
  const after = await write(
    "src/tides.ts",
    "tides-after",
    NEW,
    "Read the harbor's tables",
    before.content.sha,
  );
  const pull = await call<{ number: number }>("POST", `/repos/${REPO}/pulls`, {
    title: "Read the harbor's tables",
    head: "tides-after",
    base: "tides-before",
  });
  await call("POST", `/repos/${REPO}/pulls/${String(pull.number)}/comments`, {
    commit_id: after.commit.sha,
    path: "src/tides.ts",
    side: "RIGHT",
    line: 7,
    body: "Name the limit's unit:\n\n```suggestion\n  const found = compare(port.base, port.head, { onto: port.onto, files: limit });\n```\n\n| Port | Limit |\n|---|---|\n| tide | 3000 |\n| gate | 100 |",
  });
  const marks = (): Promise<string[]> =>
    page.evaluate<string[]>(
      `[...document.querySelectorAll("table.code u")].filter((u) => u.closest(".note") === null).map((u) => u.textContent)`,
    );
  const four = async (name: string, part: string): Promise<void> => {
    for (const [width, colorScheme] of [
      [390, "light"],
      [390, "dark"],
      [1440, "light"],
      [1440, "dark"],
    ] as const) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(
        `document.querySelector(${JSON.stringify(part)}).scrollIntoView({ block: "start", behavior: "instant" })`,
      );
      const wide = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`${name} fits ${String(width)}`, wide <= 0, wide);
      await shot(`${name}-${String(width)}-${colorScheme}`);
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1440, height: 900 });
  };

  const files = `${base}/${REPO}/pull/${String(pull.number)}/files`;
  await page.goto(`${files}?diff=unified&w=0`);
  const said = await marks();
  check("an edited name is marked whole", said.includes("userName"), said);
  check("a comma put in is marked alone", said.includes(","), said);
  await four("marks-prose", '.file[id="f0"]');
  await four("marks-unified", '.file[id="f1"]');
  const text = await page.evaluate<string>(
    `[...document.querySelectorAll("table.code tr.add > td:last-child")].map((c) => c.textContent).join("\\n")`,
  );
  check("the lines read as they were written", text.includes("a-b = found"), {
    text,
  });
  await page.emulateMedia({ forcedColors: "active" });
  await shot("marks-forced-colors");
  await page.emulateMedia({ forcedColors: "none" });
  await page.goto(`${files}?diff=split&w=0`);
  await four("marks-split", '.file[id="f1"]');
  await page.evaluate(
    `document.querySelector("tr.note").scrollIntoView({ block: "center", behavior: "instant" })`,
  );
  await shot("marks-split-thread-1440-light");
  await page.setViewportSize({ width: 390, height: 900 });
  await page.evaluate(
    `document.querySelector("tr.note").scrollIntoView({ block: "start", behavior: "instant" })`,
  );
  // A suggestion's table is its own: its sign stands beside its line on a phone too.
  check(
    "a suggestion's sign stands beside its line",
    await page.evaluate<boolean>(
      `[...document.querySelectorAll(".suggestion tr")].every((r) => r.cells[0].getBoundingClientRect().top === r.cells[1].getBoundingClientRect().top)`,
    ),
  );
  await shot("marks-split-thread-390-light");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${files}?diff=unified&w=1`);
  const hidden = await marks();
  check(
    "with whitespace hidden, no mark is only spaces",
    hidden.every((m) => m.trim() !== ""),
    hidden,
  );
  await page.goto(
    `${base}/${REPO}/compare?base=tides-before&head=tides-after&w=0&diff=unified`,
  );
  const compared = await marks();
  check("a comparison marks the same", compared.join() === said.join(), {
    compared,
    said,
  });
  await page.goto(`${base}/${REPO}/pull/${String(pull.number)}`);
  await page.locator(".thread-hunk").first().waitFor();
  check(
    "the lines above a comment are marked",
    (await page.locator(".thread-hunk u").count()) > 0,
  );
  check(
    "so is what a suggestion changes",
    (await page.locator(".suggestion u").count()) > 0,
  );
  await four("marks-thread", ".thread-hunk");

  // A commit's page may show its lines before their colors: the marks are there with the text, and stay.
  const commit = `${base}/${REPO}/commit/${after.commit.sha}?w=0&diff=unified`;
  await page.goto(commit, { waitUntil: "commit" });
  await page.locator("table.code u").first().waitFor();
  const first = await marks();
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1_000);
  check(
    "a commit marks its own file the same",
    first.length > 0 && said.join().endsWith(first.join()),
    first,
  );
  check(
    "and still does once its colors are in",
    (await marks()).join() === first.join(),
  );
}
