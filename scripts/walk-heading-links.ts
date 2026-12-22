// A heading's link to itself (githost#728), in a README, a file, a wiki page and the docs: hidden until the
// heading is hovered or the link focused, moving nothing when it shows, named for a screen reader, always
// shown where nothing hovers (a phone), and leading to its own heading. In a repository of its own.
import type { Walk } from "./look.ts";

const REPO = "harbor/headings";
const LONG =
  "What the harbor's night crew checks before the first boat of the morning ties up";
const TEXT = [
  "# Harbor lights",
  "How the lights are run.",
  "## Dimming",
  "Green dims at dusk.",
  `### ${LONG}`,
  "The mooring lines, then the lamps.",
  "## Set `dusk` and `dawn`",
  "In the kiosk's settings.",
  "#### Who to call",
  "The harbor office.",
].join("\n\n");
/** The small levels, a heading that is itself a link, and headings ending all along a phone's line. */
const EDGES = [
  "# Edges",
  "##### Fifth level",
  "###### Sixth level",
  "## [1.2.0](https://example.com/1.2.0)",
  ...Array.from(
    { length: 12 },
    (_, i) => `### The quay lamps ${"a".repeat(i + 8)}`,
  ),
].join("\n\n");

/** The heading links that are hidden, under 24px, outside their heading, or off its last line; and no links at all. */
const ODD = `(() => {
  const all = [...document.querySelectorAll(".markdown .heading-link")];
  if (all.length === 0) return ["no links"];
  return all.flatMap((a) => {
    const h = a.parentElement, r = a.getBoundingClientRect(), box = h.getBoundingClientRect();
    const last = [...h.firstElementChild.getClientRects()].at(-1);
    const off = Math.abs((r.top + r.bottom) / 2 - (last.top + last.bottom) / 2);
    const why = [
      getComputedStyle(a).opacity !== "1" && "hidden",
      (r.width < 24 || r.height < 24) && "small " + r.width + "x" + r.height,
      (r.right > box.right + 0.5 || r.left < last.right) && "outside " + r.left + "-" + r.right + " of " + last.right + "-" + box.right,
      off > 4 && "off its line by " + off,
    ].filter(Boolean);
    return why.length === 0 ? [] : [h.textContent + ": " + why.join(", ")];
  });
})()`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const send = async (method: string, path: string, body: unknown) => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`${method} ${path}`, r.ok, r.status);
  };
  await send("POST", "/orgs/harbor/repos", { name: "headings", private: true });
  for (const [path, text] of [
    ["README.md", TEXT],
    ["guide.md", TEXT],
    ["edges.md", EDGES],
  ] as const)
    await send("PUT", `/repos/${REPO}/contents/${path}`, {
      message: `Add ${path}`,
      content: Buffer.from(text).toString("base64"),
    });
  const wiki = await w.context.request.post(`${base}/${REPO}/wiki/_new`, {
    headers: { origin: base },
    form: {
      name: "Home",
      content: TEXT,
      base: "",
      message: "",
      action: "save",
    },
  });
  check("the wiki page saves", wiki.ok(), wiki.status());

  /** The heading's and its next neighbor's boxes, to see that showing the link moves neither. */
  const boxes = `JSON.stringify([...document.querySelectorAll(".markdown :is(h2, h2 + *)")].map((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y + scrollY, r.width, r.height]; }))`;
  /** How visible the link of the heading `id` is. */
  const opacity = (id: string) =>
    page.evaluate<string>(
      `getComputedStyle(document.getElementById(${JSON.stringify(id)}).querySelector(".heading-link")).opacity`,
    );

  for (const [name, path, words] of [
    ["readme", `/${REPO}`, "Dimming"],
    ["file", `/${REPO}/blob/main/guide.md`, "Dimming"],
    ["wiki", `/${REPO}/wiki`, "Dimming"],
    ["docs", "/docs/using/markdown", "Related"],
  ] as const) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`${base}${path}`);
    const heading = page.getByRole("heading", { name: words, exact: true });
    check(
      `${name}: a heading is named by its words alone`,
      (await heading.count()) === 1,
    );
    const link = heading.getByRole("link", { name: `Link to ${words}` });
    check(`${name}: its link is named`, (await link.count()) === 1);
    await page.mouse.move(0, 0);
    const still = await page.evaluate<string>(boxes);
    const id = (await heading.getAttribute("id")) ?? "";
    const all = await page.evaluate<number>(
      `[...document.querySelectorAll(".markdown :is(h1, h2, h3, h4, h5, h6)[id]")].filter((h) => h.querySelector(".heading-link") === null).length`,
    );
    check(`${name}: every heading has one`, all === 0, all);
    check(`${name}: hidden at rest`, (await opacity(id)) === "0");
    await heading.hover();
    const shown = await opacity(id);
    check(`${name}: shown on hover`, shown === "1", shown);
    check(
      `${name}: and nothing moves`,
      (await page.evaluate<string>(boxes)) === still,
    );
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await heading.hover();
      await shot(`${name}-hover-1440-${scheme}`);
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.mouse.move(0, 0);
    await link.focus();
    check(`${name}: shown on focus`, (await opacity(id)) === "1");
    await shot(`${name}-focus-1440-light`);
    await page.keyboard.press("Enter");
    check(
      `${name}: it leads to its heading`,
      page.url().endsWith(`#${id}`),
      page.url(),
    );
    check(
      `${name}: which is in view, and nothing covers it`,
      await page.evaluate<boolean>(
        `(() => { const h = document.getElementById(${JSON.stringify(id)}); const r = h.getBoundingClientRect(); return h.contains(document.elementFromPoint(r.x + 5, r.y + r.height / 2)); })()`,
      ),
    );
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    check(
      `${name}: and Tab goes on from there`,
      await page.evaluate<boolean>(
        `(document.getElementById(${JSON.stringify(id)}).compareDocumentPosition(document.activeElement) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0`,
      ),
    );
  }

  // A phone: a touch screen, where nothing hovers. (Emulating the media feature alone changes nothing.)
  const browser = w.context.browser();
  if (browser === null) throw new Error("no browser to open a phone in");
  for (const scheme of ["light", "dark"] as const) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      colorScheme: scheme,
      storageState: await w.context.storageState(),
    });
    const phone = await context.newPage();
    for (const [name, path] of [
      ["readme", `/${REPO}`],
      ["file", `/${REPO}/blob/main/guide.md`],
      ["edges", `/${REPO}/blob/main/edges.md`],
      ["wiki", `/${REPO}/wiki`],
      ["docs", "/docs/using/markdown"],
    ] as const) {
      await phone.goto(`${base}${path}`);
      check(
        `${name} fits 390`,
        await phone.evaluate<boolean>(
          "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
        ),
      );
      const wrong = await phone.evaluate<string[]>(ODD);
      check(
        `${name}: on a phone each link shows, is 24px, and ends its heading's last line`,
        wrong.length === 0,
        wrong,
      );
      await shot(`${name}-390-${scheme}`, true, phone);
    }
    await context.close();
  }
}
