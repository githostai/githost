// A changed SVG in a diff (githost#836): the changed lines first, and the drawing before and after once a reader asks,
// fetched only then. Only made-up pictures and words.
import type { Walk } from "./look.ts";

const REPO = "harbor/marks";
const mark = (color: string, more = ""): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120">
  <circle cx="60" cy="60" r="40" fill="none" stroke="${color}" stroke-width="12"/>
  <path d="M120 60h90" stroke="${color}" stroke-width="12"/>${more}
</svg>
`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const send = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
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
    return text === "" ? undefined : (JSON.parse(text) as unknown);
  };
  const put = async (
    path: string,
    content: string,
    branch: string,
    sha?: string,
  ): Promise<{ content: { sha: string }; commit: { sha: string } }> =>
    (await send("PUT", `/repos/${REPO}/contents/${path}`, {
      message: `Draw ${path}`,
      content: Buffer.from(content).toString("base64"),
      branch,
      ...(sha === undefined ? {} : { sha }),
    })) as { content: { sha: string }; commit: { sha: string } };
  const section = (path: string) =>
    page.locator("section.file").filter({
      has: page.locator(".fd-path", { hasText: path }),
    });
  /** The same section, for a script in the page. */
  const inPage = (path: string): string =>
    `[...document.querySelectorAll("section.file")].find((s) => s.querySelector(".fd-path")?.textContent.includes(${JSON.stringify(path)}))`;
  const fetched: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/raw?")) fetched.push(r.url());
  });
  const looks = async (name: string, path: string): Promise<void> => {
    for (const [width, colorScheme] of [
      [1440, "light"],
      [1440, "dark"],
      [390, "light"],
      [390, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.evaluate(
        `${inPage(path)}.scrollIntoView({ behavior: "instant" })`,
      );
      check(
        `${name} fits ${String(width)}`,
        await page.evaluate<boolean>(
          "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
        ),
      );
      await shot(`${name}-${String(width)}-${colorScheme}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  await send("POST", "/orgs/harbor/repos", { name: "marks", private: true });
  const old = await put("art/mark.svg", mark("#0969da"), "main");
  await send("POST", `/repos/${REPO}/git/refs`, {
    ref: "refs/heads/red",
    sha: old.commit.sha,
  });
  const changed = await put(
    "art/mark.svg",
    mark("#cf222e", '\n  <circle cx="60" cy="60" r="12" fill="#cf222e"/>'),
    "red",
    old.content.sha,
  );
  await put("art/new.svg", mark("#1a7f37"), "red");
  await put("art/torn.svg", "<svg><circle\n", "red");
  const pull = (await send("POST", `/repos/${REPO}/pulls`, {
    title: "The mark in red",
    head: "red",
    base: "main",
  })) as { readonly number: number };

  await page.goto(`${base}/${REPO}/pull/${String(pull.number)}/files`);
  await page.waitForTimeout(1500);
  check(
    "nothing is fetched to draw until it's asked for",
    fetched.length === 0,
    fetched,
  );
  const file = section("art/mark.svg");
  check(
    "the lines are there",
    (await file.locator("table.code").innerText()).includes("#cf222e"),
  );
  await looks("lines", "art/mark.svg");
  await file.locator("[data-pd-asked] > summary").focus();
  await page.keyboard.press("Enter");
  const drawn = async (path: string): Promise<string[]> => {
    await page.waitForTimeout(1500);
    return page.evaluate<string[]>(
      `[...${inPage(path)}.querySelectorAll("img[data-picture]")].map((i) => i.complete && i.naturalWidth > 0 ? "drawn" : "not")`,
    );
  };
  const two = await drawn("art/mark.svg");
  check("asked for, both are drawn", two.join() === "drawn,drawn", two);
  check("and only that file's were fetched", fetched.length === 2, fetched);
  check(
    "with the lines still under them",
    await file.locator("table.code").isVisible(),
  );
  check(
    "and what opened it now hides it",
    await file.getByText("Hide before and after").isVisible(),
  );
  await looks("drawn", "art/mark.svg");

  const added = section("art/new.svg");
  await added.getByText("Show the picture").click();
  check("one added is drawn alone", (await drawn("art/new.svg")).length === 1);
  const torn = section("art/torn.svg");
  await torn.getByText("Show the picture").click();
  await page.waitForTimeout(1500);
  check(
    "one that can't be drawn says so",
    (await torn.innerText()).includes("can't be shown as a picture"),
    await torn.innerText(),
  );
  await looks("torn", "art/torn.svg");

  await page.goto(`${base}/${REPO}/commit/${changed.commit.sha}`);
  await section("art/mark.svg").getByText("Show before and after").click();
  const there = await drawn("art/mark.svg");
  check("on a commit's page too", there.join() === "drawn,drawn", there);
  await looks("commit", "art/mark.svg");
}
