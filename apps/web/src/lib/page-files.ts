// The files beside an HTML file that runs (githost/githost#1054): the pictures, stylesheets and fonts it names, read by
// githost's own page around it and handed in (lib/running-page.ts), since the frame may load nothing. What's read comes
// from the committed file's own source, and never from what the page asks as it runs: the page's script can read what
// it's handed and might send it out, so it must not choose. Every address is made here, from the version shown.
// The source is a stranger's and this runs in githost's own page, so nothing here may take longer or hold more than a
// limit below says, however the source is written: each pattern stops after so many characters, too.

/** The most files one page is handed, those its stylesheets name among them. */
export const FILES_MAX = 60;
/** The most bytes, all of them together. */
export const BYTES_MAX = 30_000_000;
/** The most of the page's own source that's looked through. */
const SOURCE_MAX = 5_000_000;
/** The most that's handed over, in bytes and characters: a picture that several stylesheets use is in each of them. */
export const HANDED_MAX = 40_000_000;
/** The most names a page's source is followed for: one file may be named in many ways, "a.png?1" and "a.png?2". */
export const NAMES_MAX = 1_000;
/** The longest name that's followed. */
const NAME_MAX = 2_000;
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
  const name = written.length > NAME_MAX ? "" : written.trim();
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
export const CSS_URL = String.raw`url\(\s{0,99}(?:"([^"]{0,2000})"|'([^']{0,2000})'|([^"'()\s]{1,2000}))\s{0,99}\)`;
const IMPORT = new RegExp(
  String.raw`@import\s{1,99}(?:${CSS_URL}|"([^"]{0,2000})"|'([^']{0,2000})')([^;{}]{0,500});`,
  "gi",
);
const first = (found: readonly (string | undefined)[]): string =>
  (found.find((x) => x !== undefined) ?? "").trim();

/** `css` without its comments. One that never ends goes on to the end, as a browser reads it. */
function plain(css: string): string {
  const kept: string[] = [];
  let at = 0;
  for (;;) {
    const from = css.indexOf("/*", at);
    if (from === -1) return kept.join("") + css.slice(at);
    kept.push(css.slice(at, from));
    const to = css.indexOf("*/", from + 2);
    if (to === -1) return kept.join("");
    at = to + 2;
  }
}

/** What `css` names in `url()`, as written, each once. */
export const urlsIn = (css: string): readonly string[] => [
  ...new Set(
    [...plain(css).matchAll(new RegExp(CSS_URL, "gi"))].map((m) =>
      first(m.slice(1, 4)),
    ),
  ),
];

/** The addresses in a `srcset`, as written: each goes on to a space, and what follows it, to a comma, is its size. */
export function setIn(srcset: string): readonly string[] {
  const found: string[] = [];
  let sized = false;
  for (const word of srcset.split(/\s/)) {
    const comma = word.indexOf(",");
    if (sized && comma === -1) continue;
    const name: string = (sized ? word.slice(comma + 1) : word).replace(
      /^,+/,
      "",
    );
    sized = name === "" ? false : !name.endsWith(",");
    const written = name.endsWith(",") ? name.slice(0, -1) : name;
    if (written !== "") found.push(written);
  }
  return found;
}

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

/** Reads files of one version, each once, a few at a time, and no further than `most` bytes of all of them. */
export function reader(
  read: (path: string) => Promise<Response>,
  most = BYTES_MAX,
): (path: string) => Promise<Got> {
  const got = new Map<string, Promise<Got>>();
  const waiting: (() => void)[] = [];
  let [going, left] = [0, most];
  const readOne = async (path: string): Promise<Got> => {
    if (going === AT_ONCE)
      await new Promise<void>((go) => {
        waiting.push(go);
      });
    else going++;
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      if (left <= 0) return "over";
      const res = await read(path);
      if (res.status === 404) return "missing";
      // Sent on is to a page of githost's, such as signing in, and no file.
      if (!res.ok || res.redirected || res.body === null) return "failed";
      if (Number(res.headers.get("content-length") ?? 0) > left) {
        await res.body.cancel();
        return "over";
      }
      const from = res.body.getReader();
      for (;;) {
        const part = await from.read();
        if (part.done) break;
        size += part.value.length;
        left -= part.value.length;
        // What it took stays taken: given back, many too large would each be read as far.
        if (left < 0) {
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

/** What's left of a page's share as it's handed over: false once `size` more would be past it. */
type Takes = (size: number) => boolean;
const share = (): Takes => {
  let left = HANDED_MAX;
  return (size) => {
    if (size > left) return false;
    left -= size;
    return true;
  };
};

/** What the stylesheets of one page are written with. */
export interface Writing {
  readonly file: (path: string) => Promise<Got>;
  readonly takes: Takes;
  /** The stylesheets written into others so far. Each is once for a page: one that imports itself has no end. */
  readonly imported: Set<string>;
  /** Pictures and fonts as addresses with them inside, by path. */
  readonly data: Map<string, string>;
}
export const writing = (
  file: (path: string) => Promise<Got>,
  takes: Takes = share(),
): Writing => ({ file, takes, imported: new Set(), data: new Map() });

/** A file as an address with it inside, made once however many names it has. */
function dataFor(
  data: Map<string, string>,
  path: string,
  bytes: Uint8Array,
  type: string,
): string {
  const is = data.get(path) ?? dataOf(bytes, type);
  data.set(path, is);
  return is;
}

/** A stylesheet with what it names written into it: those it imports, and its pictures and fonts. */
export async function styleWith(
  css: string,
  at: string,
  page: Writing,
  deep = 0,
): Promise<string> {
  const text = plain(css);
  // In order, and what's imported before what follows it, as a browser takes them.
  const parts: string[] = [];
  let from = 0;
  for (const m of text.matchAll(IMPORT)) {
    const path = pathNamed(first(m.slice(1, 6)), at);
    const when = (m[6] ?? "").trim();
    // `layer` and `supports` say more than a rule around it could.
    if (
      deep === IMPORTS_DEEP ||
      path === undefined ||
      typeIn(STYLES, path) === undefined ||
      page.imported.has(path) ||
      /^(?:layer|supports)\b/i.test(when)
    )
      continue;
    page.imported.add(path);
    const got = await page.file(path);
    if (typeof got === "string") continue;
    const its = await styleWith(
      new TextDecoder().decode(got),
      path,
      page,
      deep + 1,
    );
    parts.push(
      await dressed(text.slice(from, m.index), at, page),
      when === "" ? its : `@media ${when} {${its}}`,
    );
    from = m.index + m[0].length;
  }
  parts.push(await dressed(text.slice(from), at, page));
  return parts.join("");
}

/** `css` with its pictures and fonts written into it, or nothing where even its own text is past the page's share. */
async function dressed(
  css: string,
  at: string,
  { file, takes, data }: Writing,
): Promise<string> {
  if (!takes(css.length)) return "";
  const paths = new Map<string, string>();
  await Promise.all(
    urlsIn(css)
      .slice(0, NAMES_MAX)
      .map(async (written) => {
        const path = pathNamed(written, at);
        const type =
          path === undefined
            ? undefined
            : (typeIn(PICTURES, path) ?? typeIn(FONTS, path));
        if (path === undefined || type === undefined) return;
        const got = await file(path);
        if (typeof got === "string") return;
        paths.set(written, path);
        dataFor(data, path, got, type);
      }),
  );
  return css.replaceAll(
    new RegExp(CSS_URL, "gi"),
    (was: string, ...found: (string | undefined)[]) => {
      const is = data.get(paths.get(first(found.slice(0, 3))) ?? "");
      return is === undefined || !takes(is.length) ? was : `url("${is}")`;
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
  const takes = share();
  const styling = writing(file, takes);
  const told: Handed[] = [];
  let hears: (m: Handed) => void = () => {};
  const say = (m: Handed): void => {
    told.push(m);
    hears(m);
  };
  const outcomes = new Map<string, Promise<Outcome>>();
  const pictures = new Map<
    string,
    {
      readonly bytes: Uint8Array<ArrayBuffer>;
      readonly type: string;
      readonly path: string;
    }
  >();
  const whole = (written: string): string =>
    new URL(written, new URL(frame, location.origin)).href.split("#")[0] ?? "";

  let names = 0;
  const one = (
    written: string,
    types: readonly Readonly<Record<string, string>>[],
    hand: (
      got: Uint8Array<ArrayBuffer>,
      type: string,
      path: string,
    ) => Promise<boolean> | boolean,
  ): Promise<void> => {
    const path = pathNamed(written, page);
    const type =
      path === undefined
        ? undefined
        : types.map((t) => typeIn(t, path)).find((t) => t !== undefined);
    if (path === undefined || type === undefined) return Promise.resolve();
    if (names === NAMES_MAX) {
      outcomes.set(whole(written), Promise.resolve("over"));
      return Promise.resolve();
    }
    names++;
    const how = file(path).then(async (g): Promise<Outcome> =>
      typeof g === "string" ? g : (await hand(g, type, path)) ? "here" : "over",
    );
    outcomes.set(whole(written), how);
    return how.then(() => undefined);
  };

  const begin = async (): Promise<void> => {
    // The page itself isn't one of its files, nor of their share.
    const html = await reader(read, SOURCE_MAX)(page);
    if (typeof html === "string") return;
    const named = namedIn(
      new DOMParser().parseFromString(
        new TextDecoder().decode(html),
        "text/html",
      ),
    );
    say({ names: named.styles.length });
    // The styles first: a page without them is another page, and one without a picture is the same with a gap.
    // Written one after another, so which of two that import the same one has it doesn't hang on which came first.
    let before: Promise<unknown> = Promise.resolve();
    const styles = named.styles.map((written) =>
      one(written, [STYLES], (got, _, path) => {
        const now = before.then(async () => {
          const css = await styleWith(
            new TextDecoder().decode(got),
            path,
            styling,
          );
          say({ style: written, css });
          return true;
        });
        before = now;
        return now;
      }),
    );
    const others = named.pictures.map((written) =>
      one(written, [PICTURES], (bytes, type, path) => {
        if (!takes(bytes.length)) return false;
        pictures.set(written, { bytes, type, path });
        say({ picture: written, bytes, type });
        return true;
      }),
    );
    const inside = named.inStyles.map((written) =>
      one(written, [PICTURES, FONTS], (got, type, path) => {
        const data = dataFor(styling.data, path, got, type);
        if (!takes(data.length)) return false;
        say({ inside: written, data });
        return true;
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
      return is === undefined
        ? undefined
        : dataFor(styling.data, is.path, is.bytes, is.type);
    },
  };
}

/** A page's doctype as it's written: an old one has a browser lay the page out in its older way. */
function doctypeOf(is: DocumentType | null): string {
  if (is === null) return "";
  const { name, publicId, systemId } = is;
  const ids = [publicId, systemId]
    .filter((id) => id !== "")
    .map((id) => (id.includes('"') ? `'${id}'` : `"${id}"`));
  const kind = publicId !== "" ? " PUBLIC" : systemId !== "" ? " SYSTEM" : "";
  return `<!doctype ${name}${kind}${ids.map((id) => ` ${id}`).join("")}>\n`;
}

/** One file that holds a page and what it shows from beside it (githost/githost#1068). */
export interface Saved {
  readonly html: string;
  /** The files it asks for that aren't in it, by their names: a script beside it, or a picture past a limit. */
  readonly without: readonly string[];
  /** It links to other files of the repository, which nothing that's sent has with it. */
  readonly links: boolean;
}

/**
 * The page at `page` as one file to send to somebody: its stylesheets, pictures and fonts are written into it, as it's
 * committed, with nothing the reader did in it. `read` reads a file of its version. Undefined where the page itself
 * couldn't be read, or is too large.
 */
export async function savedPage(
  read: (path: string) => Promise<Response>,
  page: string,
): Promise<Saved | undefined> {
  const html = await reader(read, SOURCE_MAX)(page);
  if (typeof html === "string") return undefined;
  const root = new DOMParser().parseFromString(
    new TextDecoder().decode(html),
    "text/html",
  );
  const without = new Set<string>();
  const miss = (path: string): void => {
    without.add(path.split("/").at(-1) ?? path);
  };
  const files = reader(read);
  const file = async (path: string): Promise<Got> => {
    const got = await files(path);
    if (typeof got === "string") miss(path);
    return got;
  };
  const takes = share();
  const styling = writing(file, takes);
  /** `css`, written in the file at `at`, with what it names in it. What had no room keeps its name, and is told of. */
  const styled = async (css: string, at: string): Promise<string> => {
    const is = await styleWith(css, at, styling);
    if (is === "" && css.trim() !== "") miss(at);
    for (const written of urlsIn(is)) {
      const path = pathNamed(written, at);
      if (path !== undefined && typeIn(STYLES, path) === undefined) miss(path);
    }
    // One that's imported by a layer, or too deep, is still only named.
    for (const m of plain(is).matchAll(IMPORT)) {
      const path = pathNamed(first(m.slice(1, 6)), at);
      if (path !== undefined && !styling.imported.has(path)) miss(path);
    }
    // Its text ends at the first of these, even inside a string.
    return is.replaceAll(/<\/(?=style)/gi, String.raw`<\/`);
  };
  /** A picture as an address with it inside, or undefined where it isn't one of the repository's, or isn't to be had. */
  const picture = async (written: string): Promise<string | undefined> => {
    const path = pathNamed(written, page);
    const type = path === undefined ? undefined : typeIn(PICTURES, path);
    if (path === undefined || type === undefined) return undefined;
    const got = await file(path);
    if (typeof got === "string") return undefined;
    const is = dataFor(styling.data, path, got, type);
    if (takes(is.length)) return is;
    miss(path);
    return undefined;
  };

  // However many elements name them, each file is read once, and what's written in has the one share (`takes`).
  const all = (at: string): readonly Element[] => [
    ...root.querySelectorAll(at),
  ];
  // In the page's order, since of two styles that say the same thing the later one holds.
  for (const el of all(
    'link[rel~="stylesheet" i][href]:not([rel~="alternate" i]), style',
  )) {
    if (el.localName === "style") {
      el.textContent = await styled(el.textContent, page);
      continue;
    }
    const path = pathNamed(el.getAttribute("href") ?? "", page);
    if (path === undefined || typeIn(STYLES, path) === undefined) continue;
    const got = await file(path);
    if (typeof got === "string") continue;
    const style = root.createElement("style");
    const media = el.getAttribute("media");
    if (media !== null) style.setAttribute("media", media);
    style.textContent = await styled(new TextDecoder().decode(got), path);
    el.replaceWith(style);
  }
  for (const el of all('[style*="url(" i]'))
    el.setAttribute(
      "style",
      await styled(el.getAttribute("style") ?? "", page),
    );
  for (const [at, attribute] of [
    ["img[src], input[type=image][src]", "src"],
    ["video[poster]", "poster"],
    ["svg image[href]", "href"],
    ['link[rel~="icon" i][href]', "href"],
  ] as const)
    for (const el of all(at)) {
      const is = await picture(el.getAttribute(attribute) ?? "");
      if (is !== undefined) el.setAttribute(attribute, is);
    }
  for (const el of all("img[srcset], source[srcset]")) {
    const set = el.getAttribute("srcset") ?? "";
    const made = new Map<string, string>();
    for (const written of new Set(setIn(set))) {
      const is = await picture(written);
      if (is !== undefined) made.set(written, is);
    }
    // "1x,b.png" is a size, and the next one's name.
    const put = (part: string): string => {
      const comma = part.indexOf(",");
      return (
        made.get(part) ??
        (comma === -1 || !made.has(part.slice(comma + 1))
          ? part
          : `${part.slice(0, comma)}, ${made.get(part.slice(comma + 1)) ?? ""}`)
      );
    };
    el.setAttribute(
      "srcset",
      set
        .split(/(\s+|,(?=\s|$))/)
        .map(put)
        .join(""),
    );
  }
  // What it runs, plays or shows inside it from a file of its own is never written in.
  for (const el of root.querySelectorAll(
    "script[src], iframe[src], video[src], audio[src], source[src], track[src], embed[src]",
  )) {
    const path = pathNamed(el.getAttribute("src") ?? "", page);
    if (path !== undefined) miss(path);
  }
  const links = [...root.querySelectorAll("a[href]")].some(
    (a) => pathNamed(a.getAttribute("href") ?? "", page) !== undefined,
  );
  return {
    // The mark at its start says how it's written, whatever the page says of itself or forgets to.
    html: `\uFEFF${doctypeOf(root.doctype)}${root.documentElement.outerHTML}\n`,
    without: [...without],
    links,
  };
}
