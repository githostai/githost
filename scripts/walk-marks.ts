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
    branch: string,
    text: string,
    message: string,
    sha?: string,
  ): Promise<{ content: { sha: string }; commit: { sha: string } }> =>
    call("PUT", `/repos/${REPO}/contents/src/tides.ts`, {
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
  const before = await write("tides-before", OLD, "Add the tides");
  await call("PATCH", `/repos/${REPO}/git/refs/heads/tides-after`, {
    sha: before.commit.sha,
  });
  const after = await write(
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
    body: "Name the limit's unit:\n\n```suggestion\n  const found = compare(port.base, port.head, { onto: port.onto, files: limit });\n```",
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
  await four("marks-unified", ".file");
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
  await four("marks-split", ".file");
  await page.evaluate(
    `document.querySelector("tr.note").scrollIntoView({ block: "center", behavior: "instant" })`,
  );
  await shot("marks-split-thread-1440-light");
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
  check("a comparison marks the same", (await marks()).join() === said.join());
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
  check("a commit marks the same", first.join() === said.join(), first);
  check(
    "and still does once its colors are in",
    (await marks()).join() === first.join(),
  );
}
