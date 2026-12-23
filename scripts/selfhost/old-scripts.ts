// The scripts and styles of the web UI's earlier versions, uploaded again beside the new ones (githost#867). A
// version of a Worker serves only the files uploaded with it, and a page that was open before a deploy still asks for
// its own as it needs them: a terminal, an editor, a diagram. Without them that part of the page can't load.
//
// Every build names its scripts and styles by what's in them, so an old one never stands in for a new one. Each upload
// carries a list of what it has (LIST). The next deploy reads it from the live site, and fetches from there what the
// new build doesn't have. Nothing is kept on the machine that deploys, which may be another one each time.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** Where the build's scripts and styles are, under the assets and in a page's address. */
const SCRIPTS = "_astro";
/** The list's file. It isn't under SCRIPTS, whose files a browser may keep for a year (apps/web's `_headers`). */
export const LIST = "scripts.json";
/** How long a script is served after the last version that used it. */
export const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const AT_ONCE = 8;
const TRIES = 3;

/** One file's name. Anything else in a list is left out: the names become paths on this machine. */
const NAME = /^[\w-][\w.-]*$/;

/** What one version serves: its own scripts, and those kept, each with when it was last a version's own (ms). */
interface Scripts {
  own: string[];
  kept: Record<string, number>;
}

/** The list a live site answered, or undefined when it isn't one. */
export function readList(text: string): Scripts | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof v !== "object" || v === null || !("own" in v) || !("kept" in v))
    return undefined;
  const { own, kept } = v;
  if (!Array.isArray(own) || typeof kept !== "object" || kept === null)
    return undefined;
  return {
    own: own.filter(
      (n: unknown): n is string => typeof n === "string" && NAME.test(n),
    ),
    kept: Object.fromEntries(
      Object.entries(kept).filter(
        (e: [string, unknown]): e is [string, number] =>
          NAME.test(e[0]) && typeof e[1] === "number",
      ),
    ),
  };
}

/** The earlier scripts to upload with a build that has `own`, each with when it was last a version's own. */
export function toKeep(
  live: Scripts,
  own: readonly string[],
  now: number,
): Map<string, number> {
  const has = new Set(own);
  const all = new Map([
    ...Object.entries(live.kept),
    ...live.own.map((name): [string, number] => [name, now]),
  ]);
  return new Map(
    [...all].filter(([name, at]) => !has.has(name) && now - at < KEEP_MS),
  );
}

type Get = (url: string) => Promise<Response>;

const getOnce: Get = (url) =>
  fetch(url, { signal: AbortSignal.timeout(20_000) });

/** An answer's bytes; undefined for a 404. Throws when it can't be read, after TRIES. */
async function bytesOf(get: Get, url: string): Promise<Buffer | undefined> {
  for (let tried = 1; ; tried++)
    try {
      const r = await get(url);
      if (r.status === 404) return undefined;
      if (r.status !== 200) throw new Error(`HTTP ${String(r.status)}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (error) {
      if (tried === TRIES) throw error;
    }
}

/**
 * Adds to `assets`, a build's files about to be uploaded, the scripts `host` serves now that the build doesn't have,
 * and the list for the next deploy. What can't be fetched is said and left out: an open page's missing script is no
 * reason to keep a new version from everybody. Run twice on one build, it adds nothing the second time.
 */
export async function keepOldScripts(
  assets: string,
  host: string,
  {
    say,
    now = Date.now(),
    get = getOnce,
  }: { say: (line: string) => void; now?: number; get?: Get },
): Promise<void> {
  const dir = join(assets, SCRIPTS);
  const listFile = join(assets, LIST);
  mkdirSync(dir, { recursive: true });
  // A list already there is this build's: what it kept isn't the build's own.
  const before = existsSync(listFile)
    ? readList(readFileSync(listFile, "utf8"))
    : undefined;
  const own = before?.own ?? readdirSync(dir).sort();
  let live: Scripts | undefined;
  try {
    // Asked for afresh: a copy some cache still has would name an earlier version's.
    const text = await bytesOf(
      get,
      `https://${host}/${LIST}?at=${String(now)}`,
    );
    if (text === undefined)
      say(
        "  web: the live version has no list of its scripts, so none are kept from it",
      );
    else {
      live = readList(text.toString("utf8"));
      if (live === undefined)
        say(
          `  !! web: https://${host}/${LIST} isn't a list of scripts, so none are kept: a page open now may need a reload`,
        );
    }
  } catch (error) {
    say(
      `  !! web: https://${host}/${LIST} can't be read (${String(error)}), so no earlier scripts are kept: a page open now may need a reload`,
    );
  }
  const kept: Record<string, number> = {};
  const missing: string[] = [];
  if (live !== undefined) {
    const waiting = [...toKeep(live, own, now)];
    const take = async (): Promise<void> => {
      for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
        const [name, at] = next;
        const file = join(dir, name);
        try {
          if (!existsSync(file)) {
            const bytes = await bytesOf(
              get,
              `https://${host}/${SCRIPTS}/${name}`,
            );
            if (bytes === undefined) throw new Error("HTTP 404");
            writeFileSync(file, bytes);
          }
          kept[name] = at;
        } catch {
          missing.push(name);
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, take));
    say(
      `  web: ${String(Object.keys(kept).length)} scripts and styles of earlier versions go up with it, for pages that are open`,
    );
    if (missing.length > 0)
      say(
        `  !! web: ${String(missing.length)} couldn't be fetched and are left out: ${missing.sort().join(", ")}`,
      );
  }
  const list: Scripts = {
    own,
    kept: Object.fromEntries(
      Object.entries(kept).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  };
  writeFileSync(listFile, JSON.stringify(list));
}
