// Has every repository on an instance say what it keeps for its owner's pages, once, after a deploy that brought something
// new to say: how many keys are saved in it (`keys-count.ts`, githost#902), and every name it saves a key or a secret under
// (`saved-names`, githost#1058), with when its value was last saved and by whom (githost#1072). A repository says so after any request, so one that nobody has touched since hasn't
// said: its owner's Keys page misses its keys, or names it as not heard from, and the list of every key and secret has no dates for it. This asks each for its keys' asks.
// It changes no key and no ask. A repository whose keys nobody has ever asked about gets the storage they'd be kept in,
// empty, as it does when somebody opens its Settings › Keys.
//
//   GITHOST_URL=https://githost.ai GITHOST_TOKEN=<the instance admin's token> node scripts/ask-repos-for-keys.ts
//
// Stopped, or failing, it says how to carry on: `--after <id>`, the last repository it asked. Asking one twice is
// harmless. One at a time, so nothing it asks grows with the instance. It stops at the first call that takes longer than
// HANGS_MS, and names the repository. `--most <n>` stops after asking n, to look at a page before the rest go, and
// `--except <id>`, as often as needed, leaves a repository alone. `--owner <login>` asks only that account's.
//
// It prints counts and ids. `asked_not_readable` answered 404: the token's account isn't a member there, so it can't be
// shown the keys, but the request reached the repository, which tells its owner's home after any request. This count
// can't show that it did: the home's own rows do. `no_answer` is any other answer that isn't 200, and is worth
// looking into. One that's deleted answers nobody. If it's restored, it says how
// many it has at the first request about its keys. Never a name, or anything about a key.
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { env } from "./env.ts";

const PAGE = 100;
const TRIES = 6;
/** A call this long isn't slow, it hangs: asked again, it would only be held up again. */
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
const { values } = parseArgs({
  options: {
    after: { type: "string" },
    most: { type: "string" },
    owner: { type: "string" },
    except: { type: "string", multiple: true },
  },
});

/** An option's whole number, or a stop: one misread would ask what was to be left alone. */
function whole(name: string, value: string): number {
  if (/^\d+$/.test(value)) return Number(value);
  console.error(`--${name} takes a whole number, not "${value}"`);
  process.exit(2);
}
const most = values.most === undefined ? Infinity : whole("most", values.most);
const except = new Set((values.except ?? []).map((v) => whole("except", v)));

/** A GET, tried again while githost is busy, as long as it says to wait; one that fails is tried once more. */
async function ask(path: string): Promise<Response> {
  for (let tries = 1; ; tries++) {
    const r = await fetch(base + path, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(HANGS_MS),
    });
    const again =
      r.status === 429 ? tries < TRIES : r.status >= 500 && tries < 2;
    if (!again) return r;
    await r.body?.cancel();
    await sleep(1000 * Number(r.headers.get("retry-after") ?? 2 ** tries));
  }
}

interface Listed {
  readonly id: number;
  readonly full_name: string;
  readonly deletedAt: number | null;
}

let after = whole("after", values.after ?? "0");
const seen = { asked: 0, answered: 0, deleted: 0, left_alone: 0, others: 0 };
const silent: number[] = [];
const unreadable: number[] = [];

/** What it did, and how to go on from here when it isn't over. */
function say(over: boolean): void {
  console.log(
    JSON.stringify(
      {
        ...seen,
        asked_not_readable: unreadable.length,
        no_answer: silent.length,
        asked_not_readable_ids: unreadable,
        no_answer_ids: silent,
        over,
      },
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

/** The repository being asked, for whoever reads why it stopped. */
let asking: number | undefined;

try {
  walk: for (;;) {
    const r = await ask(
      `/api/admin/repos?limit=${String(PAGE)}&after=${String(after)}`,
    );
    if (r.status !== 200)
      throw new Error(
        `listing repositories answered ${String(r.status)}: is the token the instance admin's?`,
      );
    const page = (await r.json()) as readonly Listed[];
    for (const repo of page) {
      const theirs =
        values.owner === undefined ||
        repo.full_name
          .toLowerCase()
          .startsWith(values.owner.toLowerCase() + "/");
      if (except.has(repo.id)) seen.left_alone++;
      else if (!theirs) seen.others++;
      else if (repo.deletedAt === null) {
        if (seen.asked >= most) break walk;
        asking = repo.id;
        const answer = await ask(`/api/repos/${repo.full_name}/keys/asks`);
        await answer.body?.cancel();
        asking = undefined;
        if (answer.status === 429 || answer.status >= 500)
          throw new Error(`githost kept answering ${String(answer.status)}`);
        seen.asked++;
        if (answer.status === 200) seen.answered++;
        else if (answer.status === 404) unreadable.push(repo.id);
        else silent.push(repo.id);
      } else seen.deleted++;
      after = repo.id;
    }
    if (page.length < PAGE) break;
    console.error(`… ${String(seen.asked)} asked so far`);
  }
  say(seen.asked < most);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  if (asking !== undefined)
    console.error(`it stopped while asking repository ${String(asking)}`);
  say(false);
  process.exitCode = 1;
}
