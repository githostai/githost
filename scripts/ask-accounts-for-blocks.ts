// Has every person's and organization's object on an instance start once after the deploy that keeps a copy of whom each
// blocks in the directory (githost#1176). An object tells the directory of those it blocked before then when it next
// starts, and one nobody asks anything of wouldn't. This asks each for the events it refused, a read that changes
// nothing and tells nobody; that the object starts to answer it is the point.
//
//   GITHOST_URL=https://githost.ai GITHOST_TOKEN=<the instance admin's token> node scripts/ask-accounts-for-blocks.ts
//
// `--only <login>` asks that one account, to look at what it did before the rest are asked.
//
// One at a time, and it stops at the first account that hangs or that githost fails to answer for, without asking again:
// that may be a sign of something wrong, which the next ones would add to. Once somebody has looked, it's run again from
// the start, since asking an account twice changes nothing. A deleted organization isn't listed, so none is started: its
// own object tells the directory if it's restored.
//
// It prints counts and ids, never a login. `answered`: its object started, and tells the directory within moments, on
// its own queue, which tries again until the directory has it. `never_made`: a 404, an account with no object, which
// blocks nobody. Stopped, it exits 1, with the account it was asking (`stopped_at`) and the last one that answered.
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { env } from "./env.ts";

const PAGE = 500;
const TRIES = 6;
/** A call this long hangs. */
const HANGS_MS = 60_000;

const need = (name: string): string => {
  const v = env(name);
  if (v === undefined) {
    console.error(`set ${name}`);
    process.exit(2);
  }
  return v;
};
const base = need("GITHOST_URL").replace(/\/$/, "");
const token = need("GITHOST_TOKEN");
const { values } = parseArgs({ options: { only: { type: "string" } } });
const only = values.only?.toLowerCase();

/** A GET, tried again only where githost says to wait. */
async function ask(path: string): Promise<Response> {
  for (let tries = 1; ; tries++) {
    const r = await fetch(base + path, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(HANGS_MS),
    });
    if (r.status !== 429 || tries === TRIES) return r;
    await r.body?.cancel();
    await sleep(1000 * Number(r.headers.get("retry-after") ?? 2 ** tries));
  }
}

interface Listed {
  readonly id: number;
  readonly name: string;
  readonly type: string;
}

const seen = { answered: 0, agents: 0, others: 0 };
const neverMade: number[] = [];
/** The account being asked, and the last that answered. */
let asking: number | undefined;
let last: number | undefined;
let over = false;

try {
  for (let after = ""; ;) {
    const r = await ask(
      `/api/admin/export/accounts?limit=${String(PAGE)}&after=${encodeURIComponent(after)}`,
    );
    if (r.status !== 200)
      throw new Error(
        `listing accounts answered ${String(r.status)}: is the token the instance admin's?`,
      );
    const page = (await r.json()) as readonly Listed[];
    for (const { id, name } of page) {
      after = name;
      // An agent keeps no list of its own: whom it's kept from is its owner's to say.
      if (name.includes("/")) {
        seen.agents++;
        continue;
      }
      if (only !== undefined && name.toLowerCase() !== only) {
        seen.others++;
        continue;
      }
      asking = id;
      const answer = await ask(
        `/api/admin/accounts/${encodeURIComponent(name)}/refused?limit=1`,
      );
      await answer.body?.cancel();
      if (answer.status === 200) seen.answered++;
      else if (answer.status === 404) neverMade.push(id);
      else throw new Error(`githost answered ${String(answer.status)}`);
      last = id;
      asking = undefined;
    }
    if (page.length < PAGE) break;
  }
  // A login nobody has asked nobody.
  if (only !== undefined && last === undefined)
    throw new Error("no such person or organization");
  over = true;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
}
console.log(
  JSON.stringify(
    { ...seen, never_made: neverMade, stopped_at: asking, last, over },
    null,
    2,
  ),
);
if (!over) process.exitCode = 1;
