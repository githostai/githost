// The files beside an HTML file that runs (githost/githost#1054): the pictures, stylesheets and fonts it names, read by
// githost's own page around it and handed in (lib/running-page.ts), since the frame may load nothing. What's read comes
// from the committed file's own source, and never from what the page asks as it runs: the page's script can read what
// it's handed and might send it out, so it must not choose. Every address is made here, from the version shown.

/** The most files one page is handed, those its stylesheets name among them. */
export const FILES_MAX = 60;
/** The most bytes, all of them together. */
export const BYTES_MAX = 30_000_000;
/** The most of the page's own source that's looked through. */
const SOURCE_MAX = 5_000_000;
/** The most a stylesheet may grow to, with what it names written into it. */
const STYLE_MAX = 10_000_000;
const AT_ONCE = 4;
/** How far one stylesheet importing another is followed. */
const IMPORTS_DEEP = 4;

const PICTURES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
};
const FONTS: Readonly<Record<string, string>> = {
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
};
const STYLES: Readonly<Record<string, string>> = { css: "text/css" };

const typeIn = (
  types: Readonly<Record<string, string>>,
  path: string,
): string | undefined => {
  const end = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
  return Object.hasOwn(types, end) ? types[end] : undefined;
};

/**
 * The file `written` names in the file at `from`, as a path in the repository: counted from that file's folder, or from
 * the repository's top where it starts with `/`. Undefined for a whole address, and for one outside the repository.
 */
export function pathNamed(written: string, from: string): string | undefined {
  const name = written.trim();
  if (name === "" || /^(?:[a-z][a-z0-9+.-]*:|[/\\]{2}|[#?])/i.test(name))
    return undefined;
  let to: string;
  try {
    to = decodeURIComponent(name.split(/[?#]/)[0] ?? "");
  } catch {
    return undefined;
  }
  // A browser takes one for a slash, and no path in a repository should be reached by it.
  if (/[\\\0]/.test(to)) return undefined;
  const at = to.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of to.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") at.push(part);
    else if (at.pop() === undefined) return undefined;
  }
  return at.length === 0 || to.endsWith("/") ? undefined : at.join("/");
}

/** A `url()` in a stylesheet, by what stands in it. The frame's own script reads them with it too (page-frame.ts). */
export const CSS_URL = String.raw`url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)`;
const IMPORT =
  /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)|"([^"]*)"|'([^']*)')\s*([^;]*);/gi;
const first = (found: readonly (string | undefined)[]): string =>
  (found.find((x) => x !== undefined) ?? "").trim();
const plain = (css: string): string => css.replaceAll(/\/\*[^]*?\*\//g, "");

/** What `css` names in `url()`, as written, each once. */
export const urlsIn = (css: string): readonly string[] => [
  ...new Set(
    [...plain(css).matchAll(new RegExp(CSS_URL, "gi"))].map((m) =>
      first(m.slice(1, 4)),
    ),
  ),
];

/** The addresses in a `srcset`, as written. */
export const setIn = (srcset: string): readonly string[] =>
  srcset
    .split(/,\s+|\s+[\d.]+[wxh]\s*(?:,|$)/)
    .map((x) => x.trim().split(/\s+/)[0] ?? "")
    .filter((x) => x !== "");

/** What a page's source names: stylesheets, pictures its elements show, and pictures and fonts its styles use. */
export interface Named {
  readonly styles: readonly string[];
  readonly pictures: readonly string[];
  readonly inStyles: readonly string[];
}

/** What `source`, a page nothing in which has run, names. */
export function namedIn(source: Document): Named {
  const all = (at: string, attribute: string): string[] =>
    [...source.querySelectorAll(at)].map((e) =>
      (e.getAttribute(attribute) ?? "").trim(),
    );
  const once = (names: readonly string[]): readonly string[] => [
    ...new Set(names.filter((n) => n !== "")),
  ];
  return {
    styles: once(
      all('link[rel~="stylesheet" i]:not([rel~="alternate" i])', "href"),
    ),
    pictures: once([
      ...all("img[src], input[type=image][src]", "src"),
      ...all("img[srcset], source[srcset]", "srcset").flatMap(setIn),
    ]),
    inStyles: once([
      ...[...source.querySelectorAll("style")].flatMap((s) =>
        urlsIn(s.textContent),
      ),
      ...all("[style]", "style").flatMap(urlsIn),
      ...all("video[poster]", "poster"),
      ...all("svg image", "href"),
    ]),
  };
}

/** How a file was found. "over": it's past what one page is handed. */
type Got = Uint8Array<ArrayBuffer> | "missing" | "failed" | "over";
export type Outcome = "here" | "missing" | "failed" | "over";

/** What the frame is told (page-frame.ts). */
export type Handed =
  | { readonly names: number }
  | {
      readonly picture: string;
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly type: string;
    }
  | { readonly style: string; readonly css: string }
  | { readonly inside: string; readonly data: string }
  | { readonly done: true };

/** `bytes` as an address with them in it: what the copy for the printer may show too. */
export function dataOf(bytes: Uint8Array, type: string): string {
  const parts: string[] = [];
  // In pieces, since a call takes only so many arguments.
  for (let i = 0; i < bytes.length; i += 32_768)
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 32_768)));
  return `data:${type};base64,${btoa(parts.join(""))}`;
}

/** Reads files of one version, each once, a few at a time, and no further than a page's share. */
export function reader(
  read: (path: string) => Promise<Response>,
): (path: string) => Promise<Got> {
  const got = new Map<string, Promise<Got>>();
  const waiting: (() => void)[] = [];
  let [going, left] = [0, BYTES_MAX];
  const readOne = async (path: string): Promise<Got> => {
    if (going === AT_ONCE)
      await new Promise<void>((go) => {
        waiting.push(go);
      });
    else going++;
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      const res = await read(path);
      if (res.status === 404) return "missing";
      // Sent on is to a page of githost's, such as signing in, and no file.
      if (!res.ok || res.redirected || res.body === null) return "failed";
      const from = res.body.getReader();
      for (;;) {
        const part = await from.read();
        if (part.done) break;
        size += part.value.length;
        left -= part.value.length;
        if (left < 0) {
          left += size;
          await from.cancel();
          return "over";
        }
        parts.push(part.value);
      }
    } catch {
      return "failed";
    } finally {
      const next = waiting.shift();
      if (next === undefined) going--;
      else next();
    }
    const whole = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
      whole.set(part, at);
      at += part.length;
    }
    return whole;
  };
  return (path) => {
    const had = got.get(path);
    if (had !== undefined) return had;
    if (got.size === FILES_MAX) return Promise.resolve("over");
    const now = readOne(path);
    got.set(path, now);
    return now;
  };
}

/** A stylesheet with what it names written into it: those it imports, and its pictures and fonts. */
async function styleWith(
  css: string,
  at: string,
  file: (path: string) => Promise<Got>,
  deep = 0,
): Promise<string> {
  let text = plain(css);
  for (const m of [...text.matchAll(IMPORT)]) {
    const path = pathNamed(first(m.slice(1, 6)), at);
    const when = (m[6] ?? "").trim();
    // `layer` and `supports` say more than a rule around it could.
    if (
      deep === IMPORTS_DEEP ||
      path === undefined ||
      typeIn(STYLES, path) === undefined ||
      /^(?:layer|supports)\b/i.test(when)
    )
      continue;
    const got = await file(path);
    if (typeof got === "string") continue;
    const its = await styleWith(
      new TextDecoder().decode(got),
      path,
      file,
      deep + 1,
    );
    text = text.replace(m[0], () =>
      when === "" ? its : `@media ${when} {${its}}`,
    );
  }
  const data = new Map<string, string>();
  await Promise.all(
    urlsIn(text).map(async (written) => {
      const path = pathNamed(written, at);
      const type =
        path === undefined
          ? undefined
          : (typeIn(PICTURES, path) ?? typeIn(FONTS, path));
      if (path === undefined || type === undefined) return;
      const got = await file(path);
      if (typeof got !== "string") data.set(written, dataOf(got, type));
    }),
  );
  let size = text.length;
  return text.replaceAll(
    new RegExp(CSS_URL, "gi"),
    (was: string, ...found: (string | undefined)[]) => {
      const is = data.get(first(found.slice(0, 3)));
      if (is === undefined || size + is.length > STYLE_MAX) return was;
      size += is.length;
      return `url("${is}")`;
    },
  );
}

/** The files beside a page, as they come. */
export interface Beside {
  /** Tells `to` of each that has come, and of each that comes, in place of whoever was told before. */
  readonly tell: (to: (m: Handed) => void) => void;
  /** How the file the page asked for by this whole address turned out; undefined for one its source doesn't name. */
  readonly outcome: (asked: string) => Promise<Outcome | undefined>;
  /** A picture its elements show, by the name written, as an address with it inside, for the page's copy. */
  readonly picture: (written: string) => string | undefined;
}

/** Reads what the page at `source` names. `source`: the raw file's address, and `frame` the running one's. */
export function filesBeside(source: string, frame: string): Beside {
  const from = new URL(source, location.origin);
  const page = from.searchParams.get("path") ?? "";
  const read = (path: string): Promise<Response> => {
    const at = new URL(from);
    at.searchParams.set("path", path);
    return fetch(at);
  };
  const file = reader(read);
  const told: Handed[] = [];
  let hears: (m: Handed) => void = () => {};
  const say = (m: Handed): void => {
    told.push(m);
    hears(m);
  };
  const outcomes = new Map<string, Promise<Outcome>>();
  const pictures = new Map<
    string,
    { readonly bytes: Uint8Array<ArrayBuffer>; readonly type: string }
  >();
  const whole = (written: string): string =>
    new URL(written, new URL(frame, location.origin)).href.split("#")[0] ?? "";

  const one = (
    written: string,
    types: readonly Readonly<Record<string, string>>[],
    hand: (
      got: Uint8Array<ArrayBuffer>,
      type: string,
      path: string,
    ) => Promise<void> | void,
  ): Promise<void> => {
    const path = pathNamed(written, page);
    const type =
      path === undefined
        ? undefined
        : types.map((t) => typeIn(t, path)).find((t) => t !== undefined);
    if (path === undefined || type === undefined) return Promise.resolve();
    const got = file(path);
    outcomes.set(
      whole(written),
      got.then((g) => (typeof g === "string" ? g : "here")),
    );
    return got.then((g) =>
      typeof g === "string" ? undefined : hand(g, type, path),
    );
  };

  const begin = async (): Promise<void> => {
    // The page itself isn't one of its files, nor of their share.
    const html = await reader(read)(page);
    if (typeof html === "string" || html.length > SOURCE_MAX) return;
    const named = namedIn(
      new DOMParser().parseFromString(
        new TextDecoder().decode(html),
        "text/html",
      ),
    );
    say({ names: named.styles.length });
    // The styles first: a page without them is another page, and one without a picture is the same with a gap.
    const styles = named.styles.map((written) =>
      one(written, [STYLES], async (got, _, path) => {
        const css = await styleWith(new TextDecoder().decode(got), path, file);
        say({ style: written, css });
      }),
    );
    const others = named.pictures.map((written) =>
      one(written, [PICTURES], (bytes, type) => {
        pictures.set(written, { bytes, type });
        say({ picture: written, bytes, type });
      }),
    );
    const inside = named.inStyles.map((written) =>
      one(written, [PICTURES, FONTS], (got, type) => {
        say({ inside: written, data: dataOf(got, type) });
      }),
    );
    await Promise.all([...styles, ...others, ...inside]);
  };
  const begun = begin().then(
    () => {
      say({ done: true });
    },
    () => {
      say({ done: true });
    },
  );
  return {
    tell: (to) => {
      hears = to;
      for (const m of told) to(m);
    },
    outcome: async (asked) => {
      await begun;
      return outcomes.get(asked);
    },
    picture: (written) => {
      const is = pictures.get(written);
      return is === undefined ? undefined : dataOf(is.bytes, is.type);
    },
  };
}
