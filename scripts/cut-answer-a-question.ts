// The changelog's picture of a question an agent waits on (githost#841): Claude Code asks whether it may run a command,
// and its page has the answer's buttons. Nothing in the made-up team can ask, so it's web's review serve with its
// stand-ins (apps/web/test/review-serve.ts), beside the githost scripts/look.ts has built and started:
//
//   LOOK_OUT=<folder> node scripts/look.ts --walk scripts/cut-answer-a-question.ts
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  fileOf,
  logged,
  type Part,
  SCALE,
  takePart,
  webpOf,
  windowsOf,
} from "./cuts.ts";
import type { Walk } from "./look.ts";

const NAME = "answer-a-question";
const PART: Part = { el: "#question", window: 780 };

export default async function walk({ page, context }: Walk): Promise<void> {
  const browser = context.browser();
  if (browser === null) throw new Error("no browser of its own");
  const serve = spawn(
    process.execPath,
    [join(import.meta.dirname, "../apps/web/test/review-serve.ts"), "8793"],
    {
      env: { ...process.env, ASK: "run" },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  try {
    const { base, cookie } = await new Promise<{
      base: string;
      cookie: string;
    }>((ready, fail) => {
      let said = "";
      serve.on("exit", () => {
        fail(new Error("the review serve ended"));
      });
      serve.stdout.on("data", (d) => {
        said += String(d);
        const at = /^ready: (\S+)/m.exec(said)?.[1];
        const session = /githost_session=(\S+) on/.exec(said)?.[1];
        if (at !== undefined && session !== undefined)
          ready({ base: at, cookie: session });
      });
    });
    for (const width of windowsOf(PART))
      for (const colorScheme of ["light", "dark"] as const) {
        const own = await browser.newContext({
          viewport: { width, height: 900 },
          colorScheme,
          deviceScaleFactor: SCALE,
        });
        await own.addCookies([
          { name: "githost_session", value: cookie, url: base },
        ]);
        const asked = await own.newPage();
        await asked.goto(`${base}/agents/ada/builder-1`, {
          waitUntil: "load",
        });
        await asked.locator("#question").waitFor();
        await asked.waitForTimeout(500);
        const webp = await webpOf(page, await takePart(asked, PART, width));
        const file = fileOf(NAME, colorScheme, width);
        const out = process.env["LOOK_OUT"];
        if (out === undefined)
          for (const line of logged(file, webp)) console.log(line);
        else writeFileSync(join(out, file), webp);
        await own.close();
      }
  } finally {
    serve.removeAllListeners("exit");
    serve.kill("SIGTERM");
  }
}
