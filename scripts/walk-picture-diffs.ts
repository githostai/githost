// A changed picture in a diff (githost#832): added, removed, before beside after, moved, too large for the diff to
// read, and one that isn't a picture at all, on Files changed, a commit's page and Compare, and from a fork.
// Only made-up pictures and words.
import { crc32, deflateSync } from "node:zlib";
import type { Walk } from "./look.ts";

const REPO = "harbor/gauges";
type Rgb = readonly [number, number, number];

/** A PNG drawn a pixel at a time; undefined is transparent. */
function png(
  width: number,
  height: number,
  at: (x: number, y: number) => Rgb | undefined,
): string {
  const rows = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const color = at(x, y);
      if (color !== undefined)
        rows.set([...color, 255], y * (1 + width * 4) + 1 + x * 4);
    }
  const part = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    part("IHDR", head),
    part("IDAT", deflateSync(rows)),
    part("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

/** The tide over a day, as an area under a curve; `marks` adds the high waters. */
const tide = (width: number, height: number, marks: boolean): string =>
  png(width, height, (x, y) => {
    const level = height * (0.5 - 0.3 * Math.sin((x / width) * Math.PI * 4));
    if (marks && Math.abs(x - width / 8) % (width / 2) < 3 && y > height * 0.1)
      return [207, 34, 46];
    if (Math.abs(y - level) < 3) return [9, 105, 218];
    if (y > level) return [200, 225, 255];
    return y % Math.round(height / 6) === 0 ? [225, 228, 232] : [255, 255, 255];
  });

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
  const shaOf = async (repo: string, path: string, ref: string) =>
    (
      (await send("GET", `/repos/${repo}/contents/${path}?ref=${ref}`)) as {
        readonly sha: string;
      }
    ).sha;
  /** Writes a file; the commit's id. */
  const put = async (
    repo: string,
    path: string,
    content: string,
    branch: string,
    sha?: string,
  ): Promise<string> =>
    (
      (await send("PUT", `/repos/${repo}/contents/${path}`, {
        message: `Draw ${path}`,
        content,
        branch,
        ...(sha === undefined ? {} : { sha }),
      })) as { readonly commit: { readonly sha: string } }
    ).commit.sha;
  const remove = async (path: string, branch: string) =>
    send("DELETE", `/repos/${REPO}/contents/${path}`, {
      message: `Remove ${path}`,
      branch,
      sha: await shaOf(REPO, path, branch),
    });
  const section = (path: string) =>
    page.locator("section.file").filter({
      has: page.locator(".fd-path", { hasText: path }),
    });
  /** What the pictures under a file's head say, once each has been scrolled to and answered. */
  const drawn = async (path: string): Promise<string> => {
    const views = section(path).locator("figure");
    const said: string[] = [];
    for (let i = 0; i < (await views.count()); i++) {
      const view = views.nth(i);
      await view.scrollIntoViewIfNeeded();
      await view
        .locator("[data-size]:not(:empty)")
        .waitFor({ state: "attached" })
        .catch(() => undefined);
      said.push(
        (await view.locator("figcaption").innerText())
          .replace(/\s+/g, " ")
          .trim(),
      );
    }
    return said.join(" | ");
  };
  const says = async (where: string, path: string, want: string) => {
    const got = await drawn(path);
    check(`${where}: ${path} says "${want}"`, got === want, got);
  };
  const looks = async (name: string, path: string): Promise<void> => {
    for (const [width, colorScheme] of [
      [1440, "light"],
      [1440, "dark"],
      [390, "light"],
      [390, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await drawn(path);
      await section(path).evaluate("(e) => e.scrollIntoView()");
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

  const OLD = tide(720, 360, false);
  const NEW = tide(960, 420, true);
  const TALL = tide(390, 3200, false);
  // A ring in dark ink and one in white, on nothing.
  const CLEAR = png(320, 160, (x, y) => {
    const ring = (cx: number) => Math.abs(Math.hypot(x - cx, y - 80) - 50) < 7;
    return ring(80) ? [13, 17, 23] : ring(240) ? [255, 255, 255] : undefined;
  });
  await send("POST", "/orgs/harbor/repos", { name: "gauges", private: true });
  await put(REPO, "art/tide.png", OLD, "main");
  await put(REPO, "art/old-pier.png", tide(480, 270, true), "main");
  await put(REPO, "lock.png", tide(300, 300, false), "main");
  const main = (await send("GET", `/repos/${REPO}/git/ref/heads/main`)) as {
    readonly object: { readonly sha: string };
  };
  await send("POST", `/repos/${REPO}/git/refs`, {
    ref: "refs/heads/high-water",
    sha: main.object.sha,
  });
  const changed = await put(
    REPO,
    "art/tide.png",
    NEW,
    "high-water",
    await shaOf(REPO, "art/tide.png", "main"),
  );
  await put(REPO, "art/phone.png", TALL, "high-water");
  await put(REPO, "art/mark.png", CLEAR, "high-water");
  await put(REPO, "art/lock.png", tide(300, 300, false), "high-water");
  await remove("lock.png", "high-water");
  await remove("art/old-pier.png", "high-water");
  await put(
    REPO,
    "art/not-one.png",
    Buffer.from([0, 1, 2, 0, 255, 7]).toString("base64"),
    "high-water",
  );
  let n = 1;
  const noise = (): number =>
    (n = (Math.imul(n, 1103515245) + 12345) >>> 0) >>> 24;
  await put(
    REPO,
    "art/survey.png",
    png(1300, 1100, () => [noise(), noise(), noise()]),
    "high-water",
  );
  const pull = (await send("POST", `/repos/${REPO}/pulls`, {
    title: "Mark the high waters",
    head: "high-water",
    base: "main",
  })) as { readonly number: number };

  await page.goto(`${base}/${REPO}/pull/${String(pull.number)}/files`);
  await says("files", "art/tide.png", "Before 720 × 360 | After 960 × 420");
  await says("files", "art/phone.png", "Added 390 × 3200");
  await says("files", "art/old-pier.png", "Deleted 480 × 270");
  await says("files", "art/lock.png", "Before 300 × 300 | After 300 × 300");
  await says("files", "art/not-one.png", "Added can't be shown as a picture");
  await says("files", "art/survey.png", "Added 1300 × 1100");
  await looks("changed", "art/tide.png");
  await looks("added-tall", "art/phone.png");
  await looks("transparent", "art/mark.png");
  const tall = section("art/phone.png");
  const height = async (): Promise<number> =>
    (await tall.locator(".pd-view").boundingBox())?.height ?? 0;
  await drawn("art/phone.png");
  const cut = await height();
  await tall.getByRole("button", { name: "Show the whole picture" }).click();
  const whole = await height();
  check("a tall picture shows its top", cut > 300 && cut < 700, cut);
  check("and all of it when asked", whole >= 3200, whole);
  check(
    "the focus goes to what it opened",
    await page.evaluate<boolean>(
      'document.activeElement?.matches(".pd-view") === true',
    ),
  );
  check(
    "a short one offers nothing more",
    !(await section("art/tide.png").locator("[data-whole]").isVisible()),
  );
  await looks("deleted", "art/old-pier.png");
  await looks("not-a-picture", "art/not-one.png");

  await page.goto(`${base}/${REPO}/commit/${changed}`);
  await says("commit", "art/tide.png", "Before 720 × 360 | After 960 × 420");
  await looks("commit", "art/tide.png");
  await page.goto(`${base}/${REPO}/compare?base=main&head=high-water`);
  await says("compare", "art/tide.png", "Before 720 × 360 | After 960 × 420");

  // From a fork, whose commits are only here through the pull request.
  const fork = (await send("POST", `/repos/${REPO}/forks`, {
    name: "gauges-fork",
  })) as {
    readonly full_name: string;
    readonly owner: { readonly login: string };
  };
  let sha = "";
  for (let i = 0; i < 60 && sha === ""; i++) {
    sha = await shaOf(fork.full_name, "art/tide.png", "main").catch(() => "");
    if (sha === "") await page.waitForTimeout(1000);
  }
  const forked = await put(fork.full_name, "art/tide.png", NEW, "main", sha);
  const from = (await send("POST", `/repos/${REPO}/pulls`, {
    title: "Mark the high waters, from a fork",
    head: `${fork.owner.login}:main`,
    ...(fork.owner.login === "harbor" ? { head_repo: "gauges-fork" } : {}),
    base: "main",
  })) as { readonly number: number };
  await page.goto(`${base}/${REPO}/pull/${String(from.number)}/files`);
  await says(
    "a fork's files",
    "art/tide.png",
    "Before 720 × 360 | After 960 × 420",
  );
  await page.goto(
    `${base}/${REPO}/commit/${forked}?pull=${String(from.number)}`,
  );
  await says(
    "a fork's commit",
    "art/tide.png",
    "Before 720 × 360 | After 960 × 420",
  );
}
