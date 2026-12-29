// Has every person's and organization's object on an instance start once after the deploy that keeps a copy of whom each
// blocks in the directory (githost#1176). An object tells the directory of those it blocked before then when it next
// starts, and one nobody asks anything of wouldn't. This asks each for the events it refused, a read that changes
// nothing and tells nobody; that the object starts to answer it is the point.
//
//   GITHOST_URL=https://githost.ai GITHOST_TOKEN=<the instance admin's token> node scripts/ask-accounts-for-blocks.ts
//
// `--only <login>` asks that one account, to look at what it did before the rest are asked.
//
// Asking an account twice is harmless, so a round that stopped is run again from the start. One at a time, so nothing it
// asks grows with the instance.
//
// It prints counts and ids, never a login. `answered`: its object started, and tells the directory within moments, on
// its own queue, which tries again until the directory has it. `no_answer`: any other answer, by status and id. A 404 is
// an account whose object was never made, which blocks nobody. Anything else has to answer before the round is over, and
// the script exits 1.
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

/** A GET, tried again while githost is busy or failing, as long as it says to wait. */
async function ask(path: string): Promise<Response> {
  for (let tries = 1; ; tries++) {
    const r = await fetch(base + path, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(HANGS_MS),
    });
    const again =
      r.status === 429 ? tries < TRIES : r.status >= 500 && tries < 3;
    if (!again) return r;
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
const silent = new Map<string, number[]>();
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
      // One that hangs or can't be reached is named with the rest that didn't answer, and the round goes on.
      let said: string;
      try {
        const answer = await ask(
          `/api/admin/accounts/${encodeURIComponent(name)}/refused?limit=1`,
        );
        await answer.body?.cancel();
        said = String(answer.status);
      } catch {
        said = "none";
      }
      if (said === "200") seen.answered++;
      else silent.set(said, [...(silent.get(said) ?? []), id]);
    }
    if (page.length < PAGE) break;
  }
  // A login nobody has asked nobody.
  if (only !== undefined && seen.answered + silent.size === 0)
    throw new Error("no such person or organization");
  over = [...silent.keys()].every((status) => status === "404");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
}
console.log(
  JSON.stringify(
    { ...seen, no_answer: Object.fromEntries(silent), over },
    null,
    2,
  ),
);
if (!over) process.exitCode = 1;
