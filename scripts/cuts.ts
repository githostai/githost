// A cut: a picture of one part of a page, for the public pages (/changelog, /features). It's taken twice, for a
// desktop and for a phone, in light and dark, at the size the part has on the page, so its words read at their own
// size wherever it's shown. scripts/look.ts's walks take them in mara's team (`cut`), scripts/ui-shots.ts --cuts in
// atlas, and components/Cut.astro shows them from apps/web/src/assets/cuts/:
//
//   <name>.light.webp       <name>.dark.webp        a desktop, at most MOST wide
//   <name>.light.390.webp   <name>.dark.390.webp    a phone
//
// Name whole things, such as three rows or one card: the picture is the box around them, so it ends at their edges.
import type { Page } from "playwright-core";

/** The widest a desktop's cut may be, in CSS pixels: the changelog's column. Past it, words would shrink. */
export const MOST = 760;
/** The phone a cut is taken on. */
export const PHONE = 390;
/** Device pixels to a CSS pixel in the files; Cut.astro halves their sizes. */
export const SCALE = 2;

export interface Part {
  /** What to show, as a selector: the picture is the box around every element it matches. */
  el: string;
  /** What a phone shows, where it isn't the same: one column of a board, say. */
  phone?: string | undefined;
  /** The desktop window's width, 1024 unless given: a narrower one lays the part out narrower. */
  window?: number | undefined;
  /** The page's own ground around the part, in CSS pixels, 12 unless given. */
  pad?: number | undefined;
  /** The part ends inside something that goes on, such as a list's third row: no ground below it. */
  goesOn?: boolean | undefined;
}

// tests/ui is checked under its own config, with the DOM lib: imported by a name tsc doesn't follow.
interface Capture {
  capture: (
    page: Page,
    opts?: {
      full?: boolean;
      clip?: { x: number; y: number; width: number; height: number };
    },
  ) => Promise<Buffer>;
}
const captureModule = "../tests/ui/capture.ts";
const { capture } = (await import(captureModule)) as Capture;

/** The windows a part is taken in: the desktop's, then the phone's. A `window` of PHONE takes only the phone's. */
export const windowsOf = (part: Part): number[] => [
  ...new Set([part.window ?? 1024, PHONE]),
];

export const fileOf = (name: string, theme: string, width: number): string =>
  `${name}.${theme}${width === PHONE ? `.${String(PHONE)}` : ""}.webp`;

/** The part on `page`, open and settled at `width` and SCALE, as a PNG. Fails when nothing matches or it's too wide. */
export async function takePart(
  page: Page,
  part: Part,
  width: number,
): Promise<Buffer> {
  const el = width === PHONE ? (part.phone ?? part.el) : part.el;
  // In page coordinates, of what's drawn: a hidden element has no box.
  const box = await page.evaluate<{
    left: number;
    top: number;
    right: number;
    bottom: number;
  } | null>(`(() => {
    const on = [...document.querySelectorAll(${JSON.stringify(el)})]
      .map((e) => e.getBoundingClientRect())
      .filter((b) => b.width > 0 && b.height > 0);
    if (on.length === 0) return null;
    return {
      left: Math.min(...on.map((b) => b.left)) + scrollX,
      top: Math.min(...on.map((b) => b.top)) + scrollY,
      right: Math.max(...on.map((b) => b.right)) + scrollX,
      bottom: Math.max(...on.map((b) => b.bottom)) + scrollY,
    };
  })()`);
  if (box === null) throw new Error(`nothing on the page matches ${el}`);
  // A board on a phone opens scrolled to one column, and the others lie past the window's edges.
  if (box.left < -1 || box.right > width + 1)
    throw new Error(
      `${el} runs past the window's edge at ${String(width)}: name what's in view there`,
    );
  const pad = part.pad ?? 12;
  const x = Math.max(0, Math.floor(box.left - pad));
  const y = Math.max(0, Math.floor(box.top - pad));
  const clip = {
    x,
    y,
    width: Math.min(width, Math.ceil(box.right + pad)) - x,
    height:
      (part.goesOn === true
        ? Math.floor(box.bottom) - 1
        : Math.ceil(box.bottom + pad)) - y,
  };
  if (width !== PHONE && clip.width > MOST)
    throw new Error(
      `${el} is ${String(clip.width)} wide with its ground, past ${String(MOST)}: name less of it, or a narrower window`,
    );
  return capture(page, { full: true, clip });
}

/** A PNG as WebP, through Chrome's canvas: no image library. `blank` is any page. */
export async function webpOf(blank: Page, png: Buffer): Promise<Buffer> {
  const url: unknown = await blank.evaluate(`(async () => {
    const img = new Image();
    img.src = "data:image/png;base64,${png.toString("base64")}";
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    c.getContext("2d").drawImage(img, 0, 0);
    return c.toDataURL("image/webp", 0.88);
  })()`);
  if (typeof url !== "string" || !url.startsWith("data:image/webp"))
    throw new Error("the browser made no WebP");
  return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
}

/** A picture as lines of a log, base64 in pieces: how a machine whose only way out is its log hands it over. */
export function logged(file: string, webp: Buffer): string[] {
  const b = webp.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b.length; i += 8000)
    lines.push(`LOOK ${file} ${b.slice(i, i + 8000)}`);
  return lines;
}
