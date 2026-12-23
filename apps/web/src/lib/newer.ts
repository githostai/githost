// An open page finds out that githost has been updated (githost/githost#867). An answer it gets anyway carries
// githost's version: the page itself, asked for again (lib/live-ask.ts), or a machine's ports (VERSION_HEADER).
// Once a version other than its own has been the answer for SETTLED_MS, the page reads itself afresh and compares
// the files it runs. An update that changed none of them is let go, so most are never noticed.
//
// A page that did change takes the new version while its tab is in the background, if nothing on it would be lost
// (free). It says so in words only where the update fixes something harmful in a page that's open: raise FIXES in the
// commit that fixes it. A page that asks for nothing is new at the next link, as every page is.
//
// What a page holds that this can't see says so itself: it cancels RENEWING, as a terminal does with a key its
// machine hasn't answered.

import { changedByReader } from "./live-page.ts";

/**
 * Raise this by one in a commit that fixes something harmful in a page that stays open, such as a command typed in
 * a terminal running as another. Every page opened before it then says so, once, with Reload. Never for a new
 * feature or a better look: a page that speaks at every update is soon ignored.
 */
export const FIXES = 0;

/** On an answer an open page asks for that isn't a page. */
export const VERSION_HEADER = "x-githost-version";
/** Told to the document before the page is read again by itself: what's in use cancels it. */
export const RENEWING = "githost:renewing";
/** Old and new both answer for some minutes of an update: a page read again then could be the old one. */
export const SETTLED_MS = 5 * 60_000;
/** How long its tab is in the background first: somebody who looks away for a moment comes back to what they left. */
export const AWAY_MS = 30_000;

const META = 'meta[name="githost-version"]';

export interface Stamp {
  readonly version: string;
  readonly fixes: number;
}

/** Which githost drew this page; undefined for one that doesn't say, such as a page of the docs. */
export function stampOf(doc: Document): Stamp | undefined {
  const meta = doc.querySelector(META);
  const version = meta?.getAttribute("content") ?? "";
  if (version === "") return undefined;
  return { version, fixes: Number(meta?.getAttribute("data-fixes") ?? "0") };
}

/** The scripts and styles a page runs, each by its name without the hash of what's in it, with that hash. */
export function filesOf(doc: Document): ReadonlyMap<string, Set<string>> {
  const files = new Map<string, Set<string>>();
  for (const e of doc.querySelectorAll(
    'script[src], link[rel="stylesheet"], astro-island',
  ))
    for (const name of ["src", "href", "component-url", "renderer-url"]) {
      const [, stem, hash, kind] =
        /\/_astro\/(.+)\.([\w-]{8})\.(js|css)$/.exec(
          e.getAttribute(name) ?? "",
        ) ?? [];
      if (stem === undefined || hash === undefined || kind === undefined)
        continue;
      const key = `${stem}.${kind}`;
      files.set(key, (files.get(key) ?? new Set()).add(hash));
    }
  return files;
}

/**
 * Whether a file both have is another one now. One that only one of them has says nothing: a page shows other parts
 * as what it's about changes.
 */
export function changed(
  mine: ReadonlyMap<string, ReadonlySet<string>>,
  now: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  return [...mine].some(([name, had]) => {
    const has = now.get(name);
    return has !== undefined && [...has].some((hash) => !had.has(hash));
  });
}

/** Which version answers, and since when it's another than the page's own. */
export class Heard {
  #mine: string;
  #told: { readonly version: string; readonly since: number } | undefined;
  constructor(mine: string) {
    this.#mine = mine;
  }
  /** The one it's told of, while that isn't its own. */
  get version(): string | undefined {
    return this.#told?.version;
  }
  hear(version: string, now: number): void {
    if (version === this.#mine) this.#told = undefined;
    else if (this.#told?.version !== version)
      this.#told = { version, since: now };
  }
  /** How long until it has been the same one for SETTLED_MS; undefined while there's none. */
  dueIn(now: number): number | undefined {
    return this.#told === undefined
      ? undefined
      : Math.max(0, this.#told.since + SETTLED_MS - now);
  }
  /** Nothing the page runs changed in it: the page is as good as new. */
  same(): void {
    if (this.#told !== undefined) this.#mine = this.#told.version;
    this.#told = undefined;
  }
}

/** Whether anything is typed, ticked or chosen that the page didn't come with. */
export const written = (doc: ParentNode): boolean =>
  [
    ...doc.querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >("input:not([type=hidden]), textarea, select"),
  ].some(changedByReader);
