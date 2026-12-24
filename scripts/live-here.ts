// `node scripts/live-here.ts <walk.ts>...`: runs walks of a deployed githost (scripts/live.ts) on one served here, as a
// test account made for them, so a walk's own mistakes are found before it's run on githost.ai. It needs no token of
// anybody's. What the walks read from the environment goes to them.
//
// - LOOK_OUT=<folder> is where pictures go, as with live.ts, and what the githost keeps; without it, a new folder,
//   named at the end.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSystem } from "../tests/api/system.ts";
import { servePort } from "../tests/port.ts";

const walks = process.argv.slice(2);
if (walks.length === 0) {
  console.error("usage: node scripts/live-here.ts <walk.ts>...");
  process.exit(2);
}
const LOGIN = "live-stand-in";
const out =
  process.env["LOOK_OUT"] ?? mkdtempSync(join(tmpdir(), "live-here-"));
mkdirSync(out, { recursive: true });
const system = await startSystem({
  tmp: out,
  port: await servePort(),
  token: randomUUID(),
});
let code = 1;
try {
  const made = await fetch(`${system.base}/api/admin/accounts/${LOGIN}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${system.admin.token}` },
    body: JSON.stringify({ stand_in: true }),
  });
  if (made.status !== 201)
    throw new Error(`the test account wasn't made: ${String(made.status)}`);
  const run = spawn(
    process.execPath,
    [join(import.meta.dirname, "live.ts"), "--stand-in", LOGIN, ...walks],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        GITHOST_WALK_TOKEN: system.admin.token,
        GITHOST_WALK_ORIGIN: system.base,
        LOOK_OUT: out,
      },
    },
  );
  code = await new Promise<number>((ended) =>
    run.on("exit", (n) => ended(n ?? 1)),
  );
} finally {
  await system.stop();
}
console.log(`pictures and logs: ${out}`);
process.exit(code);
