// The image proxy's URLs: how an external image in rendered Markdown reaches a viewer without the
// viewer's browser ever asking the image's host (GitHub's Camo, in githost's shape).
//
// The engine's renderer writes every external `<img src>` and `srcset` candidate as an unsigned
// marker, `/-/img/-/<b64url(url)>`, so rendered HTML holds no MAC and can be cached for any time.
// Whoever serves the HTML (web its pages, api its `body_html`) signs each marker as it goes out:
//
//   /-/img/<kid>.<exp>.<mac>/<b64url(url)>
//
// where mac is the first 16 bytes of HMAC-SHA-256(key[kid], "<exp>.<b64url(url)>") and exp is when
// the URL stops being served, in seconds since the epoch. Only web's `/-/img/` verifies. A marker
// that nobody signed is refused, so this isn't an open proxy: a URL nobody's Markdown named gets a
// 403.
//
// exp is the end of the UTC day eight days on, so every page served on one day carries the same
// URL for an image (browsers and the edge cache keep it), and each URL lasts 7 to 8 days. Rotating
// the ring: prepend a new kid, deploy every holder, and drop the old kid 8 days later.
//
// This module has no Env and no I/O.

import { b64url, unb64url } from "./bytes.ts";

/** Where every proxied image lives on the page host. */
export const PROXY_PREFIX = "/-/img/";
/** The renderer's unsigned marker: the prefix and a kid of "-", which no ring may use. */
export const MARKER = "/-/img/-/";
/** The longest b64url URL a marker may carry (a 6 KB URL). */
export const MAX_URL_B64 = 8192;
const DAY_S = 86_400;
/** How many whole days past today a URL is served. */
const DAYS = 8;

/** An HMAC key as Web Crypto imports it (named from the function, so no runtime's types are needed). */
type HmacKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** One key of the ring: its id, and its HMAC key. */
export interface ImageProxyKey {
  kid: string;
  key: HmacKey;
}
/** The ring, first key signing; every key verifies. Empty: nothing is signed and nothing verifies. */
export type ImageProxyRing = readonly ImageProxyKey[];

const enc = new TextEncoder();
const KID = /^[A-Za-z0-9_]{1,32}$/;
const rings = new Map<string, Promise<ImageProxyRing>>();

/**
 * IMAGE_PROXY_KEYS, a JSON list of `{kid, key}` with key base64 or base64url of at least 32 bytes
 * (the shape of every symmetric ring), as a ring. Entries that aren't well formed are
 * left out, so a malformed secret signs nothing rather than signing with a weak key. Cached per
 * string.
 */
export function importImageProxyRing(
  json: string | undefined,
): Promise<ImageProxyRing> {
  const raw = json ?? "";
  let p = rings.get(raw);
  if (p === undefined) {
    p = readRing(raw);
    rings.set(raw, p);
  }
  return p;
}

async function readRing(raw: string): Promise<ImageProxyRing> {
  let list: unknown;
  try {
    list = raw !== "" ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out: ImageProxyKey[] = [];
  for (const e of list as unknown[]) {
    if (typeof e !== "object" || e === null) continue;
    const { kid, key } = e as { kid?: unknown; key?: unknown };
    if (typeof kid !== "string" || !KID.test(kid) || typeof key !== "string")
      continue;
    if (out.some((k) => k.kid === kid)) continue;
    const bytes = unb64url(
      key.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
    );
    if (bytes === undefined || bytes.length < 32) continue;
    out.push({
      kid,
      key: await crypto.subtle.importKey(
        "raw",
        bytes,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      ),
    });
  }
  return out;
}

/** When a URL signed at `now` (ms) stops being served, in seconds: the end of the day DAYS on. */
export function expiryFor(now: number): number {
  return (Math.floor(now / 1000 / DAY_S) + DAYS + 1) * DAY_S;
}

async function mac(key: HmacKey, exp: number, urlB64: string): Promise<string> {
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`${exp}.${urlB64}`),
  );
  return b64url(new Uint8Array(sig).slice(0, 16));
}

/** The renderer's marker for `url` (tests and tools; the engine writes the same). */
export function markerFor(url: string): string {
  return `${MARKER}${b64url(enc.encode(url))}`;
}

/** The signed path for a marker's b64url URL, or undefined without a key. */
export async function signedPath(
  ring: ImageProxyRing,
  urlB64: string,
  now: number,
): Promise<string | undefined> {
  const first = ring[0];
  if (first === undefined) return undefined;
  const exp = expiryFor(now);
  return `${PROXY_PREFIX}${first.kid}.${exp}.${await mac(first.key, exp, urlB64)}/${urlB64}`;
}

const MARKERS = new RegExp(
  `${MARKER.replace(/[/-]/g, "\\$&")}([A-Za-z0-9_-]{1,${MAX_URL_B64}})`,
  "g",
);

/** An owner's login, then a repository's name, as a path's first two segments. */
export const REPO_PATH = "/[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+";
const OWN_IMAGE = new RegExp(
  `^${REPO_PATH}/images/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
);
const OWN_RAW = new RegExp(`^${REPO_PATH}/raw$`);

/** This instance, as the link pass knows it: its origin, and the first path segments that are its own pages, not an owner's. */
export interface OwnSite {
  readonly origin: string;
  readonly reserved: ReadonlySet<string>;
}

/**
 * The path a page loads an image `url` by directly, when it's one of this instance's (`own`) that
 * its own reader may read: an image stored with a repository (`/<o>/<r>/images/<id>`)
 * or a repository's raw file (`/<o>/<r>/raw?ref=&path=`). The reader's browser then fetches it with
 * their own access, so a private repository's image shows to whoever may see it, and a deleted one
 * is gone at once. Any other URL on this instance stays on the proxy, which fetches as nobody: a
 * GET that changes something (signing out, marking a notification read) never runs with the
 * reader's cookie because someone wrote it in `![](…)`.
 *
 * The answer is rebuilt from what was checked, so it holds no character that could leave an
 * attribute or a JSON string: `&` is written `&amp;`, as HTML wants it, which JSON carries as is.
 */
export function ownImagePath(url: string, own: OwnSite): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.origin !== own.origin || u.username !== "" || u.password !== "")
    return undefined;
  // A reserved first segment is githost's own page (/settings, /api), never an owner's repository.
  if (own.reserved.has(u.pathname.split("/")[1] ?? "")) return undefined;
  if (OWN_IMAGE.test(u.pathname))
    return u.search === "" ? u.pathname : undefined;
  if (!OWN_RAW.test(u.pathname)) return undefined;
  const q = new URLSearchParams();
  for (const [k, v] of u.searchParams) {
    if (k !== "ref" && k !== "path") return undefined;
    q.append(k, v);
  }
  const query = q.toString().replaceAll("&", "&amp;");
  return query === "" ? u.pathname : u.pathname + "?" + query;
}

/**
 * `html` with every image marker signed, but this instance's own images (ownImagePath, when `own`
 * is given), which become their plain paths. Without a key the rest are returned as they
 * are: the markers then get the proxy's 403 placeholder, never an outside fetch. Each distinct URL
 * is worked out once.
 */
export async function signImageMarkers(
  html: string,
  ring: ImageProxyRing,
  now: number,
  own?: OwnSite,
): Promise<string> {
  if (!html.includes(MARKER)) return html;
  const signed = new Map<string, string>();
  for (const m of html.matchAll(MARKERS)) {
    const b = m[1];
    if (b === undefined || signed.has(b)) continue;
    const bytes = own === undefined ? undefined : unb64url(b);
    const direct =
      own === undefined || bytes === undefined
        ? undefined
        : ownImagePath(new TextDecoder().decode(bytes), own);
    const path = direct ?? (await signedPath(ring, b, now));
    if (path !== undefined) signed.set(b, path);
  }
  return html.replace(MARKERS, (whole, b: string) => signed.get(b) ?? whole);
}

/** An `<img>` or `<source>` tag as the renderer writes it: every attribute's value in double quotes. */
const IMAGE_TAG = /<(?:img|source)\b(?:[^>"]|"[^"]*")*>/gi;
/** One attribute of such a tag, read in order, so a value that looks like an attribute isn't one. */
const ATTRIBUTE = /([a-z-]+)="([^"]*)"/gi;

/**
 * Rendered `html` as a client outside the site can show it (the API's `body_html`): every image
 * signed as signImageMarkers does, and its address whole, on `own.origin`, as GitHub's carries
 * them. Only `src` and `srcset` of `<img>` and `<source>` change, so text that looks like a marker
 * stays as written.
 */
export async function wholeImages(
  html: string,
  ring: ImageProxyRing,
  now: number,
  own: OwnSite,
): Promise<string> {
  const tags = html.match(IMAGE_TAG);
  if (tags === null) return html;
  // Signed together, so an image shown twice is worked out once. HTML can hold no "\0", so it parts
  // the tags.
  const signed = (
    await signImageMarkers(tags.join("\0"), ring, now, own)
  ).split("\0");
  let at = 0;
  return html.replace(IMAGE_TAG, (tag) =>
    (signed[at++] ?? tag).replace(
      ATTRIBUTE,
      (whole, name: string, value: string) => {
        const attribute = name.toLowerCase();
        if (attribute === "src")
          return /^\/(?!\/)/.test(value)
            ? `${name}="${own.origin}${value}"`
            : whole;
        if (attribute !== "srcset") return whole;
        const candidates = value.replace(
          /(^|,\s+)\/(?!\/)/g,
          (_m, before: string) => `${before}${own.origin}/`,
        );
        return `${name}="${candidates}"`;
      },
    ),
  );
}

/**
 * How much of `text` can be signed now without cutting a marker in two: up to the start of a
 * marker (or of what may become one) that runs to the end of the text.
 */
export function safeCut(text: string): number {
  // A marker whose URL may go on in the next chunk: keep it back, unless it's already too long to be one.
  const at = text.lastIndexOf(MARKER);
  if (at >= 0) {
    const tail = text.slice(at + MARKER.length);
    if (/^[A-Za-z0-9_-]*$/.test(tail) && tail.length <= MAX_URL_B64) return at;
  }
  // A marker's head cut off at the end ("…/-/im").
  for (let k = Math.min(text.length, MARKER.length - 1); k > 0; k--)
    if (text.endsWith(MARKER.slice(0, k))) return text.length - k;
  return text.length;
}

/** Constant-time comparison of two strings of the same alphabet. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const SIGNED = new RegExp(
  `^/-/img/([A-Za-z0-9_]{1,32})\\.(\\d{1,12})\\.([A-Za-z0-9_-]{22})/([A-Za-z0-9_-]{1,${MAX_URL_B64}})$`,
);

/** Why a proxy path isn't served. */
export type PathRefusal = "unsigned" | "expired";

/** The URL a signed proxy path names, or why it isn't served (web's `/-/img/` only). */
export async function verifyProxyPath(
  ring: ImageProxyRing,
  path: string,
  now: number,
): Promise<{ url: string } | { refused: PathRefusal }> {
  const m = SIGNED.exec(path);
  if (m === null) return { refused: "unsigned" };
  const [, kid, expText, macText, urlB64] = m;
  if (
    kid === undefined ||
    expText === undefined ||
    macText === undefined ||
    urlB64 === undefined
  )
    return { refused: "unsigned" };
  const key = ring.find((k) => k.kid === kid);
  if (key === undefined) return { refused: "unsigned" };
  const exp = Number(expText);
  if (!same(macText, await mac(key.key, exp, urlB64)))
    return { refused: "unsigned" };
  // Past its day, or further off than any URL is ever signed for.
  if (exp * 1000 <= now || exp > expiryFor(now)) return { refused: "expired" };
  const bytes = unb64url(urlB64);
  if (bytes === undefined) return { refused: "unsigned" };
  return { url: new TextDecoder().decode(bytes) };
}
