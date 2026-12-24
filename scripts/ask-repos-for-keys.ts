// Has every repository on an instance say what it keeps for its owner's pages, once, after a deploy that brought something
// new to say: how many keys are saved in it (`keys-count.ts`, githost#902), and every name it saves a key or a secret under
// (`saved-names`, githost#1058). A repository says so after any request, so one that nobody has touched since hasn't
// said: its owner's Keys page misses its keys, or names it as not heard from. This asks each for its keys' asks.
// It changes no key and no ask. A repository whose keys nobody has ever asked about gets the storage they'd be kept in,
// empty, as it does when somebody opens its Settings › Keys.
//
//   GITHOST_URL=https://githost.ai GITHOST_TOKEN=<the instance admin's token> node scripts/ask-repos-for-keys.ts
//
// Stopped, or failing, it says how to carry on: `--after <id>`, the last repository it asked. Asking one twice is
// harmless. One at a time, so nothing it asks grows with the instance.
//
// It prints counts, and the ids of those that didn't answer: a repository the token can't manage keys in, which its own
// people reach by opening its Settings › Keys. One that's deleted answers nobody. If it's restored, it says how
// many it has at the first request about its keys. Never a name, or anything about a key.
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { env } from "./env.ts";

const PAGE = 100;
const TRIES = 6;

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
const { values } = parseArgs({ options: { after: { type: "string" } } });

/** A GET, tried again while githost is busy, as long as it says to wait. */
async function ask(path: string): Promise<Response> {
  for (let tries = 1; ; tries++) {
    const r = await fetch(base + path, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    const busy = r.status === 429 || r.status >= 500;
    if (!busy || tries === TRIES) return r;
    await r.body?.cancel();
    await sleep(1000 * Number(r.headers.get("retry-after") ?? 2 ** tries));
  }
}

interface Listed {
  readonly id: number;
  readonly full_name: string;
  readonly deletedAt: number | null;
}

let after = Number(values.after ?? 0);
const seen = { asked: 0, answered: 0, deleted: 0 };
const silent: number[] = [];

/** What it did, and how to go on from here when it isn't over. */
function say(over: boolean): void {
  console.log(
    JSON.stringify(
      { ...seen, no_answer: silent.length, no_answer_ids: silent, over },
      null,
      2,
    ),
  );
  if (!over) console.error(`to carry on: --after ${String(after)}`);
}

process.on("SIGINT", () => {
  say(false);
  process.exit(130);
});

try {
  for (;;) {
    const r = await ask(
      `/api/admin/repos?limit=${String(PAGE)}&after=${String(after)}`,
    );
    if (r.status !== 200)
      throw new Error(
        `listing repositories answered ${String(r.status)}: is the token the instance admin's?`,
      );
    const page = (await r.json()) as readonly Listed[];
    for (const repo of page) {
      if (repo.deletedAt === null) {
        const answer = await ask(`/api/repos/${repo.full_name}/keys/asks`);
        await answer.body?.cancel();
        if (answer.status === 429 || answer.status >= 500)
          throw new Error(`githost kept answering ${String(answer.status)}`);
        seen.asked++;
        if (answer.status === 200) seen.answered++;
        else silent.push(repo.id);
      } else seen.deleted++;
      after = repo.id;
    }
    if (page.length < PAGE) break;
    console.error(`… ${String(seen.asked)} asked so far`);
  }
  say(true);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  say(false);
  process.exitCode = 1;
}
