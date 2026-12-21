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
  for (const path of ["README.md", "guide.md"])
    await send("PUT", `/repos/${REPO}/contents/${path}`, {
      message: `Add ${path}`,
      content: Buffer.from(TEXT).toString("base64"),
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

  const cdp = await w.context.newCDPSession(page);
  const media = (scheme: string, hover: string) =>
    cdp.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: scheme },
        { name: "hover", value: hover },
      ],
    });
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
    await media("light", "hover");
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
      await media(scheme, "hover");
      await heading.hover();
      await shot(`${name}-hover-1440-${scheme}`);
    }
    await media("light", "hover");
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
    for (const scheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width: 390, height: 900 });
      await media(scheme, "none");
      await page.goto(`${base}${path}`);
      check(
        `${name} fits 390`,
        await page.evaluate<boolean>(
          "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
        ),
      );
      await shot(`${name}-390-${scheme}`, true);
    }
  }
}
