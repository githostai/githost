// A picture an agent looked at, from its runner's upload to the conversation its person reads (githost/githost#764):
// sent as githost-runner sends one, named by the line that follows, and drawn on the session's page. One that comes
// while the page is open, one githost never got, and who can't fetch one.
//
//   node scripts/look.ts --walk scripts/walk-pictures.ts
import type { Page } from "playwright-core";
import type { Walk } from "./look.ts";
import { stated } from "../tests/runner/stated.ts";

// tests/ui is checked under its own config, with the DOM lib: imported by a name tsc doesn't follow, as look.ts does.
interface Capture {
  capture: (page: Page) => Promise<Buffer>;
}
const captureModule = "../tests/ui/capture.ts";
const { capture } = (await import(captureModule)) as Capture;

/** Running, on the seeded computer, with no conversation sent yet. */
const NAME = "main-fix";

const hex = async (b: Uint8Array<ArrayBuffer>): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b)), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");

export default async function ({
  page,
  context,
  base,
  seed,
  shot,
  check,
}: Walk): Promise<void> {
  const { runner } = seed;
  const session = seed.sessions[NAME] ?? "";
  if (runner === undefined || session === "")
    throw new Error(`${NAME} has no session on a runner`);
  const send = async (
    path: string,
    body: Uint8Array<ArrayBuffer>,
  ): Promise<number> =>
    (
      await fetch(`${base}/api/runner/sessions/${session}/transcript${path}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${runner.token}`, ...stated(body) },
        body,
      })
    ).status;
  let offset = 0;
  const say = async (lines: readonly unknown[]): Promise<number> => {
    const bytes = new TextEncoder().encode(
      lines.map((l) => `${JSON.stringify(l)}\n`).join(""),
    );
    const status = await send(`?offset=${String(offset)}`, bytes);
    offset += bytes.length;
    return status;
  };
  const at = () => new Date().toISOString();
  /** The agent opens `file`, and what it saw there, as the transcript has it once githost-runner took the bytes out. */
  const looked = (id: string, file: string, picture: unknown) => [
    {
      type: "assistant",
      timestamp: at(),
      message: {
        content: [
          { type: "tool_use", id, name: "Read", input: { file_path: file } },
        ],
      },
    },
    {
      type: "user",
      timestamp: at(),
      message: {
        content: [{ type: "tool_result", tool_use_id: id, content: [picture] }],
      },
    },
  ];

  // What a real one is: a page as a phone shows it.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/agents`, { waitUntil: "load" });
  const phone = new Uint8Array(await capture(page));
  await page.setViewportSize({ width: 1440, height: 900 });
  const wide = new Uint8Array(await capture(page));
  const [phoneId, wideId] = [await hex(phone), await hex(wide)];
  const image = (picture: string, width: number, height: number) => ({
    type: "image",
    picture,
    media_type: "image/png",
    bytes: 1,
    width,
    height,
  });

  const took = await send(`/pictures/${phoneId}`, phone);
  check("githost takes the picture from its runner", took < 300, took);
  const told = await say([
    {
      type: "user",
      timestamp: at(),
      message: { content: "Show me the list, as it looks on a phone." },
    },
    ...looked("p1", "/tmp/phone.png", image(phoneId, 390, 844)),
    ...looked("p2", "/tmp/gone.png", image("0".repeat(64), 390, 844)),
    {
      type: "assistant",
      timestamp: at(),
      message: { content: [{ type: "text", text: "That's the list." }] },
    },
  ]);
  check("and the lines that name it", told < 300, told);

  const path = `/agents/harbor/${NAME}/sessions/${session}`;
  await page.goto(`${base}${path}`, { waitUntil: "load" });
  /** The widths the pictures drawn really have: 0 for one that didn't load. */
  const drawn = () =>
    page
      .locator('main img[src*="/-/read/picture"]')
      .evaluateAll((all) =>
        all.map((i) => Number(Reflect.get(i, "naturalWidth"))),
      );
  const until = async (ok: () => Promise<boolean>): Promise<boolean> => {
    for (let i = 0; i < 60; i++) {
      if (await ok().catch(() => false)) return true;
      await page.waitForTimeout(500);
    }
    return false;
  };
  check(
    "the page draws it",
    await until(async () => (await drawn()).some((w) => w > 0)),
    await drawn(),
  );
  check(
    "one githost never got is said to be missing",
    await until(async () =>
      (await page.locator("main").innerText()).includes("a picture, not kept"),
    ),
  );
  await shot("pictures-1440");

  await send(`/pictures/${wideId}`, wide);
  await say(looked("p3", "/tmp/wide.png", image(wideId, 1440, 900)));
  check(
    "one that comes while the page is open is drawn without a reload",
    await until(async () => (await drawn()).filter((w) => w > 0).length === 2),
    await drawn(),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.reload({ waitUntil: "load" });
  await until(async () => (await drawn()).filter((w) => w > 0).length === 2);
  await shot("pictures-390-dark");

  const url = `${base}/-/read/picture?${new URLSearchParams({ agent: `harbor/${NAME}`, session, picture: phoneId }).toString()}`;
  const mine = await context.request.get(url);
  check(
    "its bytes come back as they were sent, as an image",
    mine.status() === 200 &&
      (mine.headers()["content-type"] ?? "") === "image/png" &&
      (await hex(new Uint8Array(await mine.body()))) === phoneId,
    [mine.status(), mine.headers()["content-type"]],
  );
  const stranger = await fetch(url, { redirect: "manual" });
  check("nobody signed out gets it", stranger.status !== 200, stranger.status);
}
