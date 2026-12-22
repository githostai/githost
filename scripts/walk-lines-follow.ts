// A push outdates only the comments on lines it changed, and the others go with their lines (githost#849): suggestions
// on one file taken one after another by their buttons, one that only adds a line, a line added inside a range, one on
// the old side, and a force push that drops what was applied. Only made-up words.
import type { Walk } from "./look.ts";

const REPO = "harbor/tides";
const FILE = "gauge.md";
const OLD = "notes.md";

interface Line {
  readonly id: number;
  readonly line: number | null;
  readonly start_line: number | null;
  readonly applied_as?: string;
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const ask = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly text: string }> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, text: await r.text() };
  };
  const send = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const { status, text } = await ask(method, path, body);
    if (status >= 300)
      throw new Error(`${method} ${path}: ${String(status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  const text = (lines: readonly string[]): string =>
    Buffer.from(lines.join("\n") + "\n").toString("base64");
  const read = async (
    path: string,
  ): Promise<{ sha: string; lines: string[] }> => {
    const f = await send<{ sha: string; content: string }>(
      "GET",
      `/repos/${REPO}/contents/${path}?ref=south`,
    );
    return {
      sha: f.sha,
      lines: Buffer.from(f.content, "base64")
        .toString("utf8")
        .trimEnd()
        .split("\n"),
    };
  };
  const put = async (
    path: string,
    lines: readonly string[],
    branch: string,
    sha?: string,
  ): Promise<string> =>
    (
      await send<{ commit: { sha: string } }>(
        "PUT",
        `/repos/${REPO}/contents/${path}`,
        {
          message: `Write ${path}`,
          content: text(lines),
          branch,
          ...(sha === undefined ? {} : { sha }),
        },
      )
    ).commit.sha;

  await send("POST", "/orgs/harbor/repos", { name: "tides", private: true });
  const reading = (n: number): string => `Reading ${String(n)} at the gauge.`;
  const notes = Array.from({ length: 9 }, (_, i) => `Note ${String(i + 1)}.`);
  const first = await put(OLD, notes, "main");
  await send("POST", `/repos/${REPO}/git/refs`, {
    ref: "refs/heads/south",
    sha: first,
  });
  await put(
    FILE,
    Array.from({ length: 14 }, (_, i) => reading(i + 1)),
    "south",
  );
  await put(
    OLD,
    notes.map((l, i) => (i === 3 ? "Note 4, corrected." : l)),
    "south",
    (await read(OLD)).sha,
  );
  const { number } = await send<{ number: number }>(
    "POST",
    `/repos/${REPO}/pulls`,
    { title: "Read the south gauge", head: "south", base: "main" },
  );
  const headNow = async (): Promise<string> =>
    (
      await send<{ head: { sha: string } }>(
        "GET",
        `/repos/${REPO}/pulls/${String(number)}`,
      )
    ).head.sha;
  const start = await headNow();
  const comment = async (at: object, body: string): Promise<number> =>
    (
      await send<Line>(
        "POST",
        `/repos/${REPO}/pulls/${String(number)}/comments`,
        {
          commit_id: start,
          side: "RIGHT",
          path: FILE,
          ...at,
          body,
        },
      )
    ).id;
  const fence = (...lines: string[]): string =>
    ["```suggestion", ...lines, "```"].join("\n");
  const second = await comment(
    { line: 2 },
    `Say when.\n\n${fence("Reading 2 at the gauge,", "at low water.")}`,
  );
  const adds = await comment(
    { line: 5 },
    `Name the reader.\n\n${fence(reading(5), "Read by the south watch.")}`,
  );
  const eighth = await comment(
    { line: 8 },
    `Say which gauge.\n\n${fence("Reading 8 at the south gauge.")}`,
  );
  const range = await comment(
    { start_line: 11, start_side: "RIGHT", line: 12 },
    "Are these two the same reading?",
  );
  const old = await comment(
    { path: OLD, side: "LEFT", line: 4 },
    "What was wrong with this one?",
  );
  const where = async (id: number): Promise<Line> =>
    send<Line>("GET", `/repos/${REPO}/pulls/comments/${String(id)}`);
  const until = async (id: number, line: number | null): Promise<Line> => {
    let c = await where(id);
    for (let n = 0; n < 30 && c.line !== line; n++) {
      await page.waitForTimeout(1000);
      c = await where(id);
    }
    return c;
  };
  const stands = async (
    what: string,
    id: number,
    line: number | null,
  ): Promise<void> => {
    const c = await until(id, line);
    check(what, c.line === line, c);
  };

  const files = `${base}/${REPO}/pull/${String(number)}/files`;
  const thread = (id: number) => page.locator(`#thread-${String(id)}`);
  const button = (id: number) =>
    thread(id).getByRole("button", { name: "Apply suggestion" });
  /** The text of the diff's row right above the thread: the line it's drawn under. */
  const under = (id: number): Promise<string> =>
    page.evaluate<string>(
      `(() => { let r = document.querySelector("#thread-${String(id)}")?.closest("tr")?.previousElementSibling; while (r?.classList.contains("note")) r = r.previousElementSibling; return r?.textContent.replace(/\\s+/g, " ").trim() ?? "not in the diff"; })()`,
    );
  const looks = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(files);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const press = async (id: number): Promise<void> => {
    await button(id).click();
    await page.waitForLoadState("load");
  };

  await page.goto(files);
  for (const id of [second, adds, eighth])
    check(`${String(id)} can be applied`, await button(id).isVisible());
  await looks("before");

  // Three, one after another, with no wait between: the first adds a line above the others.
  await page.goto(files);
  await press(second);
  // The page the press answers with, whether or not pulls/lines has run yet.
  for (const [id, n] of [
    [adds, 5],
    [eighth, 8],
  ] as const) {
    check(
      `at once, ${String(n)} is under its own line`,
      (await under(id)).includes(reading(n)),
      await under(id),
    );
    check(
      `and its suggestion takes out that line`,
      (await thread(id).innerText()).includes(reading(n)),
      await thread(id).innerText(),
    );
  }
  await page.goto(files);
  check(
    "the one just applied has no button",
    (await button(second).count()) === 0 &&
      (await thread(second).innerText()).includes("Applied as"),
    await thread(second).innerText(),
  );
  await stands("the next went down a line", adds, 6);
  await stands("and the one after", eighth, 9);
  await page.goto(files);
  check(
    "drawn under its own line",
    (await under(eighth)).includes(reading(8)),
    await under(eighth),
  );
  const kept = await headNow();
  await press(adds);
  // At once, before anything is looked at again.
  await page.goto(files);
  check("it's not offered twice", (await button(adds).count()) === 0);
  if ((await button(eighth).count()) > 0) await press(eighth);
  else
    check(
      "the third can be applied at once",
      false,
      await thread(eighth).innerText(),
    );
  await page.goto(files);
  const all = (await read(FILE)).lines;
  check(
    "all three are in, each once, on their own lines",
    JSON.stringify(all.slice(0, 11)) ===
      JSON.stringify([
        reading(1),
        "Reading 2 at the gauge,",
        "at low water.",
        reading(3),
        reading(4),
        reading(5),
        "Read by the south watch.",
        reading(6),
        reading(7),
        "Reading 8 at the south gauge.",
        reading(9),
      ]),
    all,
  );
  await stands("the range went with them", range, 14);
  check("both its ends", (await where(range)).start_line === 13);
  await looks("applied");

  // Something else is pushed, and the one that only added a line is asked for again at once.
  const f = await read(FILE);
  await put(FILE, [...f.lines, "The last reading."], "south", f.sha);
  const again = await ask(
    "POST",
    `/repos/${REPO}/pulls/${String(number)}/suggestions`,
    { comments: [adds] },
  );
  check("applied again, it's refused", again.status === 409, again);
  const lines = (await read(FILE)).lines;
  check(
    "and its line is there once",
    lines.filter((l) => l === "Read by the south watch.").length === 1,
    lines,
  );
  await stands("it's outdated by then", adds, null);
  await page.goto(files);
  check(
    "and says it was applied",
    (await thread(adds).innerText()).includes("Applied as"),
    await thread(adds).innerText(),
  );

  // A line inside the range, and one above the old side's.
  const g = await read(FILE);
  const inside = g.lines.indexOf(reading(12));
  await put(
    FILE,
    [...g.lines.slice(0, inside), "Between them.", ...g.lines.slice(inside)],
    "south",
    g.sha,
  );
  const o = await read(OLD);
  await put(OLD, ["Notes on the gauge.", ...o.lines], "south", o.sha);
  await stands("a line inside a range outdates it", range, null);
  await page.waitForTimeout(3000);
  await stands("one on the old side stays", old, 4);
  await page.goto(files);
  check(
    "drawn under the old line",
    (await under(old)).includes("Note 4."),
    await under(old),
  );
  await looks("pushed");

  // Back to where only the first was applied: what the force push dropped can be applied again.
  await send("PATCH", `/repos/${REPO}/git/refs/heads/south`, {
    sha: kept,
    force: true,
  });
  await stands("dropped, the one that adds is current again", adds, 6);
  await stands("so is the third", eighth, 9);
  await stands("and the range", range, 13);
  await stands("the first is still in", second, null);
  await page.goto(files);
  check("the button is back", await button(adds).isVisible());
  check("not on the one still in", (await button(second).count()) === 0);
  await looks("dropped");
  await press(adds);
  await page.goto(files);
  const last = (await read(FILE)).lines;
  check(
    "and it goes in once",
    last.filter((l) => l === "Read by the south watch.").length === 1,
    last,
  );
  await page.goto(`${base}/${REPO}/pull/${String(number)}`);
  await shot("conversation-1440-light", true);
}
