// End accounts' live credentials of a kind made before a time, each with githost's notice to its
// holder (apps/auth/src/credential/leaked-ops.ts, endBefore), for each line of a file.
//
//   GITHOST=https://git.example.com GITHOST_TOKEN=<a site administrator's token> node scripts/end-credentials-before.ts <file> --before <ISO time> [--dry-run] [--where <words>]
//
// Each line of the file is `login kind`: a person's login or an agent's `owner/name`, and a kind
// letter (p personal tokens, o web sessions, a agent session tokens, u or r connections). Blank lines
// and lines starting with `#` are skipped. For each, POST /api/admin/accounts/:login/credentials/
// end-before {kind, before, where}, asked again while it answers `more`. With --dry-run it only checks
// the file and prints what it would ask. It prints logins and counts only, never a token.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const KINDS = new Set(["p", "o", "a", "u", "r"]);

/** The words each holder's notice gives for where: "… was found <where>, so githost ended it." */
const WHERE = "in an agent's session transcript on githost";

/** Most calls for one line, so a route that keeps answering `more` can't loop forever. */
const MAX_CALLS = 1000;

/** How many 429s one account's ending waits out before it gives up. */
const MAX_WAITS = 30;

interface Ended {
  readonly ended: number;
  readonly more?: boolean;
}

function env(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") {
    console.error(
      "set GITHOST (the instance's URL) and GITHOST_TOKEN (a site administrator's token)",
    );
    process.exit(2);
  }
  return v;
}

function usage(message: string): never {
  console.error(message);
  console.error(
    "usage: node scripts/end-credentials-before.ts <file> --before <ISO time> [--dry-run] [--where <words>]",
  );
  process.exit(2);
}

/** The file's `login kind` lines; exits on one that isn't. */
async function linesOf(
  file: string,
): Promise<{ readonly login: string; readonly kind: string }[]> {
  const out: { login: string; kind: string }[] = [];
  for (const [i, raw] of (await readFile(file, "utf8")).split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [login, kind, ...rest] = line.split(/\s+/);
    if (
      login === undefined ||
      kind === undefined ||
      rest.length > 0 ||
      !KINDS.has(kind)
    )
      usage(
        file +
          ":" +
          String(i + 1) +
          ": expected `login kind`, kind one of p, o, a, u, r",
      );
    out.push({ login, kind });
  }
  return out;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      before: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      where: { type: "string", default: WHERE },
    },
  });
  const [file] = positionals;
  if (file === undefined || positionals.length !== 1)
    usage("give one file of `login kind` lines");
  if (values.before === undefined) usage("give --before <ISO time>");
  const before = Date.parse(values.before);
  if (Number.isNaN(before)) usage("--before isn't a time: " + values.before);
  const lines = await linesOf(file);
  console.log(
    String(lines.length) +
      " lines; credentials made before " +
      new Date(before).toISOString(),
  );
  if (values["dry-run"]) {
    for (const { login, kind } of lines)
      console.log(login + " " + kind + ": would end");
    return;
  }
  const base = env("GITHOST");
  const token = env("GITHOST_TOKEN");
  let total = 0;
  let failed = 0;
  for (const { login, kind } of lines) {
    const path =
      "/api/admin/accounts/" +
      encodeURIComponent(login) +
      "/credentials/end-before";
    let ended = 0;
    let more = true;
    let status: number | undefined;
    let waits = 0;
    for (let calls = 0; more && calls < MAX_CALLS; calls++) {
      const r = await fetch(new URL(path, base), {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ kind, before, where: values.where }),
      });
      // githost's rate limits: wait as long as Retry-After says, and ask again (not a call).
      if (r.status === 429 && waits < MAX_WAITS) {
        await r.body?.cancel();
        const after = Number(r.headers.get("Retry-After") ?? "1");
        const s = Number.isFinite(after) ? Math.min(60, Math.max(1, after)) : 1;
        await new Promise((done) => setTimeout(done, s * 1000));
        waits++;
        calls--;
        continue;
      }
      if (!r.ok) {
        await r.body?.cancel();
        status = r.status;
        break;
      }
      const answer = (await r.json()) as Ended;
      ended += answer.ended;
      more = answer.more === true;
    }
    total += ended;
    if (status !== undefined) {
      failed++;
      console.log(
        login +
          " " +
          kind +
          ": failed (" +
          String(status) +
          ") after ending " +
          String(ended),
      );
    } else
      console.log(
        login +
          " " +
          kind +
          ": ended " +
          String(ended) +
          (more ? " (more left)" : ""),
      );
  }
  console.log(
    "ended " +
      String(total) +
      " across " +
      String(lines.length) +
      " lines; " +
      String(failed) +
      " failed",
  );
  if (failed > 0) process.exitCode = 1;
}

await main();
