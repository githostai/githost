// The states the seeded team doesn't reach (scripts/look.ts --walk), made in a repository of their own,
// harbor/states, so the seed's pages stay as they are: a binary file (an image, and one that isn't),
// tags and a release, and on a main that needs a check and a merge queue, a pull request blocked by a
// failed required check, one that conflicts with main, and one in the queue. Each is looked at signed
// in as mara, at 1440 and 390, light and dark. Made-up words throughout.
import { crc32, deflateSync } from "node:zlib";
import type { Walk } from "./look.ts";

const REPO = "harbor/states";

/** A small PNG: a harbor-blue gradient with a light band, drawn here so it's a real image. */
function png(size: number): Buffer {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const band = Math.abs(y - size / 2) < size / 10;
      const at = row + 1 + x * 3;
      raw[at] = band ? 240 : 30 + Math.round((x / size) * 40);
      raw[at + 1] = band ? 200 : 80 + Math.round((y / size) * 60);
      raw[at + 2] = band ? 120 : 140 + Math.round((x / size) * 80);
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const api = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const res = await page.request.fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        accept: "application/vnd.github+json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { data: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok())
      throw new Error(
        `${method} ${path}: ${String(res.status())} ${text.slice(0, 300)}`,
      );
    return (text === "" ? {} : JSON.parse(text)) as T;
  };
  interface Put {
    commit: { sha: string };
  }
  const put = (
    path: string,
    content: Buffer | string,
    message: string,
    branch = "main",
    replaces?: string,
  ) =>
    api<Put>("PUT", `/repos/${REPO}/contents/${path}`, {
      message,
      branch,
      content: Buffer.from(content).toString("base64"),
      ...(replaces !== undefined ? { sha: replaces } : {}),
    });
  const sha = async (path: string, branch: string): Promise<string> =>
    (
      await api<{ sha: string }>(
        "GET",
        `/repos/${REPO}/contents/${path}?ref=${encodeURIComponent(branch)}`,
      )
    ).sha;
  const branchFrom = (name: string, at: string) =>
    api("POST", `/repos/${REPO}/git/refs`, {
      ref: `refs/heads/${name}`,
      sha: at,
    });
  interface Pull {
    number: number;
    head: { sha: string };
  }
  const pull = (head: string, title: string, body: string) =>
    api<Pull>("POST", `/repos/${REPO}/pulls`, {
      title,
      head,
      base: "main",
      body,
    });

  // The repository, with a README, an image and a file that's neither text nor image.
  await api("POST", "/orgs/harbor/repos", {
    name: "states",
    description: "Where the harbor's lights and signs are drawn and checked.",
  });
  await put(
    "README.md",
    "# states\n\nThe harbor's signal lights: which shows when, and why.\n\n- Green: the berth is free.\n- Amber: a ship is coming in.\n",
    "Start the signal notes",
  );
  await put("art/harbor-light.png", png(160), "Add the harbor light's drawing");
  await put(
    "data/tides.bin",
    Buffer.from(Array.from({ length: 2048 }, (_, i) => (i * 37 + 11) % 256)),
    "Add the tide table's packed form",
  );
  const first = await put(
    "lights.txt",
    "green: free\namber: arriving\nred: closed\n",
    "List the lights",
  );

  // Tags: one with a release, one bare.
  await api("POST", `/repos/${REPO}/git/refs`, {
    ref: "refs/tags/v0.9.0",
    sha: first.commit.sha,
  });
  await api("POST", `/repos/${REPO}/releases`, {
    tag_name: "v1.0.0",
    target_commitish: "main",
    name: "First lights",
    body: "The three lights, and the drawing of the harbor light.",
  });

  // Pull requests, before main is protected: each on a branch from main as it is now.
  const tip = first.commit.sha;
  await branchFrom("amber-blink", tip);
  await put(
    "lights.txt",
    "green: free\namber: arriving (blinks when the pilot is aboard)\nred: closed\n",
    "Amber blinks when the pilot is aboard",
    "amber-blink",
    await sha("lights.txt", "amber-blink"),
  );
  const conflicting = await pull(
    "amber-blink",
    "Amber blinks when the pilot is aboard",
    "So the berth crew knows the pilot is on.",
  );
  await branchFrom("red-storm", tip);
  await put(
    "storm.txt",
    "red, steady: closed for weather\n",
    "Red holds steady in a storm",
    "red-storm",
  );
  const blocked = await pull(
    "red-storm",
    "Red holds steady in a storm",
    "A steady red reads as weather, a flashing red as an incident.",
  );
  await branchFrom("green-dusk", tip);
  await put(
    "dusk.txt",
    "green dims at dusk\n",
    "Green dims at dusk",
    "green-dusk",
  );
  const queued = await pull(
    "green-dusk",
    "Green dims at dusk",
    "Bright green at night dazzles the deckhands.",
  );

  // main moves under amber-blink: the same line changed another way.
  await api("PUT", `/repos/${REPO}/contents/lights.txt`, {
    message: "Amber means a ship is moving",
    branch: "main",
    sha: await sha("lights.txt", "main"),
    content: Buffer.from(
      "green: free\namber: a ship is moving\nred: closed\n",
    ).toString("base64"),
  });

  // main needs the check "ci", through a merge queue.
  await api("PUT", `/repos/${REPO}/branches/main/protection`, {
    required_status_checks: { strict: false, contexts: ["ci"] },
    required_pull_request_reviews: null,
    enforce_admins: true,
    restrictions: null,
    merge_queue: {
      check_response_timeout_minutes: 60,
      grouping_strategy: "ALLGREEN",
      max_entries_to_build: 5,
      max_entries_to_merge: 5,
      min_entries_to_merge: 1,
      min_entries_to_merge_wait_minutes: 0,
      merge_method: "MERGE",
    },
  });
  await api("POST", `/repos/${REPO}/statuses/${blocked.head.sha}`, {
    state: "failure",
    context: "ci",
    description: "storm.txt: no rule for a flashing red",
  });
  await api("POST", `/repos/${REPO}/statuses/${queued.head.sha}`, {
    state: "success",
    context: "ci",
    description: "All lights checked",
  });
  for (const p of [conflicting, blocked, queued])
    await api("GET", `/repos/${REPO}/pulls/${String(p.number)}`);
  await api("PUT", `/repos/${REPO}/pulls/${String(queued.number)}/queue`, {});

  const four = async (
    name: string,
    at: string,
    sees: RegExp,
  ): Promise<void> => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(`${base}${at}`);
        const text = await page.locator("main").innerText();
        check(
          `${name} at ${String(width)} ${colorScheme}`,
          sees.test(text),
          text.slice(0, 300),
        );
        check(
          `${name} fits ${String(width)}`,
          await page.evaluate<boolean>(
            "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
          ),
        );
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
  };
  await four(
    "binary-image",
    `/${REPO}/blob/main/art/harbor-light.png`,
    /harbor-light\.png/,
  );
  await four("binary-file", `/${REPO}/blob/main/data/tides.bin`, /tides\.bin/);
  await four(
    "tags",
    `/${REPO}/tags`,
    /v1\.0\.0[\s\S]*v0\.9\.0|v0\.9\.0[\s\S]*v1\.0\.0/,
  );
  await four("pull-blocked", `/${REPO}/pull/${String(blocked.number)}`, /ci/);
  await four(
    "pull-conflicting",
    `/${REPO}/pull/${String(conflicting.number)}`,
    /onflict[\s\S]*Required check not reported yet/,
  );
  await four("pull-queued", `/${REPO}/pull/${String(queued.number)}`, /queue/i);

  // A review thread on the blocked one, resolved from its page and opened again (githost#358).
  await api("POST", `/repos/${REPO}/pulls/${String(blocked.number)}/comments`, {
    body: "Should a flashing red have its own line here?",
    commit_id: blocked.head.sha,
    path: "storm.txt",
    line: 1,
    side: "RIGHT",
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(`${base}/${REPO}/pull/${String(blocked.number)}`);
  await page.getByRole("button", { name: "Resolve conversation" }).click();
  await page.waitForURL(/done=Conversation/);
  const fold = page.locator("details.thread-fold").first();
  check(
    "a resolved thread says who resolved it",
    /Resolved by mara/.test(await fold.innerText()),
  );
  check("and folds", (await fold.getAttribute("open")) === null);
  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await fold.scrollIntoViewIfNeeded();
      await shot(`thread-resolved-${String(width)}-${colorScheme}`);
    }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await fold.locator("summary.thread-resolved").focus();
  await page.keyboard.press("Enter");
  check("Enter opens it", (await fold.getAttribute("open")) !== null);
  await fold.getByRole("button", { name: "Unresolve conversation" }).focus();
  await page.keyboard.press("Enter");
  await page.waitForURL(
    /done=Conversation\+unresolved|done=Conversation%20unresolved/,
  );
  check(
    "unresolved, it reads open again with Resolve offered",
    (await page.locator("details.thread-fold").count()) === 0 &&
      (await page
        .getByRole("button", { name: "Resolve conversation" })
        .count()) === 1,
  );
}
