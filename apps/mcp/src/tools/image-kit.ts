// Images an agent puts in what it writes, in the same call (githost/githost#482): `images` on a
// writing tool, each `{content_base64, alt}`. Each is uploaded to the repository before the text is
// written, through RepoService's stream (one call each, as REST's and web's uploads), and the text
// then shows it as plain Markdown, `![alt](url)`, so it reads the same through every surface.
//
// Where the text says `image:1` (in `![what it shows](image:1)`), the first image's address goes;
// an image the text doesn't place is added at its end. With githost's Claude Code plugin, an agent
// may give a file on its own disk as `path` instead, and the plugin sends its bytes: githost never
// reads anyone's disk, so here a `path` is refused with how to send it.
//
// Bounds: MAX_IMAGES subrequests at most, one an image. Memory: the request's body is at most
// MCP's MAX_BODY (4 MiB), so the images of one call are about 3 MiB together, decoded once each.
import { uploadImage } from "@githost/repo/images-service-client";
import type { ToolContext } from "./tool.ts";

/** The most images one call may carry; each is one subrequest of the tool's bound. */
const MAX_IMAGES = 4;

/** What a text without a description says in its place, so the gap reads as one. */
const NO_ALT = "Describe this image";

/**
 * The schema of a writing tool's `images`. A chat reads the first sentence of each description, within
 * 80 characters (tools.ts briefSchema), so the first says where an image goes.
 */
const IMAGES_SCHEMA = {
  type: "array",
  maxItems: MAX_IMAGES,
  description:
    "Each goes where the text says `![what it shows](image:1)`, or else at its end. Up to 4 (PNG, JPEG, GIF or WebP, about 3 MB together), seen only by those who may read the repository.",
  items: {
    type: "object",
    properties: {
      content_base64: {
        type: "string",
        description: "Its bytes, base64.",
      },
      path: {
        type: "string",
        description:
          "Or its file on your disk, with githost's Claude Code plugin.",
      },
      alt: {
        type: "string",
        description: "What it shows, for whoever can't see it.",
      },
    },
    additionalProperties: false,
  },
} as const;

/** An image as given, checked and decoded. */
interface GivenImage {
  readonly bytes: Uint8Array;
  readonly alt: string;
}

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** base64 → bytes; undefined when it isn't base64. */
function bytesOf(b64: string): Uint8Array | undefined {
  try {
    return Uint8Array.from(atob(b64.replace(/\s+/g, "")), (c) =>
      c.charCodeAt(0),
    );
  } catch {
    return undefined;
  }
}

/** The call's `images`, checked and decoded (none when absent), or the message saying what's wrong. */
function imagesOf(
  a: Readonly<Record<string, unknown>>,
): readonly GivenImage[] | string {
  const v = a["images"];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_IMAGES)
    return "images must list at most " + String(MAX_IMAGES) + " images";
  const out: GivenImage[] = [];
  for (const [i, raw] of v.entries()) {
    const at = "images[" + String(i) + "]";
    if (!isRecord(raw)) return at + " must be an object";
    const b64 = raw["content_base64"];
    if (typeof b64 !== "string") {
      return typeof raw["path"] === "string"
        ? at +
            ".path is read from your disk by githost's Claude Code plugin, which isn't sending it here: send the file's bytes as content_base64"
        : at + ".content_base64 is required";
    }
    const bytes = bytesOf(b64);
    if (bytes === undefined || bytes.length === 0)
      return at + ".content_base64 isn't base64";
    const alt = raw["alt"];
    if (alt !== undefined && typeof alt !== "string")
      return at + ".alt must be a string";
    out.push({ bytes, alt: alt ?? "" });
  }
  return out;
}

/**
 * The images of a call that changes a text already written, or the message saying what's wrong: without
 * the text, the images alone would take its place.
 */
function imagesForEdit(
  a: Readonly<Record<string, unknown>>,
  text: { readonly named: string; readonly body: string | undefined },
): readonly GivenImage[] | string {
  const images = imagesOf(a);
  if (typeof images === "string") return images;
  return images.length > 0 && text.body === undefined
    ? "images go in the text, which is replaced whole: give " +
        text.named +
        " too, with everything it should say"
    : images;
}

/** A text's code, fenced or in a line: left as written, since it may be about the syntax itself. */
const CODE = /((?:```|~~~)[\s\S]*?(?:```|~~~|$)|`[^`\n]*`)/;

/** Where an image is, in Markdown or HTML: in Markdown to the bracket, as a path may have spaces. */
const IMAGE_AT =
  /!\[(?:\\.|[^\]\\])*\]\(([^)\n]*)\)|<img\b[^>]*?\bsrc=["']([^"']*)["']/gi;

/** An address starting with "/" that shows an image on githost: a stored one, a repository's file, the proxy. */
const ON_GITHOST =
  /^\/(?:\/|-\/img\/|avatars\/|[^/]+\/[^/]+\/(?:images\/[0-9a-f]{8}-[0-9a-f-]{27}$|raw[/?]))/i;

/** Where a text places one of the call's images, `(image:1)` or `src="image:1"`: what comes before, and which. */
const PLACE = /(\(\s*<?|\bsrc=["'])image:(\d{1,2})(?=[>)"'\s])/gi;

/** An address that can only be a file on the writer's own disk. */
function onDisk(address: string): boolean {
  if (address.startsWith("/")) return !ON_GITHOST.test(address);
  return /^(?:\.{1,2}[/\\]|~[/\\]|\\\\|[a-z]:[/\\]|file:)/i.test(address);
}

/** The addresses of the images a text shows, but for those written in code. */
const shownIn = (text: string): readonly string[] =>
  text
    .split(CODE)
    .flatMap((part, k) =>
      k % 2 === 1
        ? []
        : [...part.matchAll(IMAGE_AT)].map(([, markdown, html]) =>
            (markdown ?? html ?? "").trim().replace(/^</, ""),
          ),
    );

/** How to give an image to a tool, said to whoever wrote one that can't be shown. */
const howToGive = (taking: boolean): string =>
  taking
    ? 'Give the image itself in this call: images: [{"path": "/abs/shot.png", "alt": "what it shows"}] with ' +
      "githost's Claude Code plugin, or content_base64 in place of path, and `![what it shows](image:1)` " +
      "where it goes. A larger image is uploaded with REST's `POST /api/v3/repos/:owner/:repo/images`, " +
      "which answers the Markdown to use."
    : "This tool takes no `images`, as `comment` and `open_issue` do. Upload the image with REST's " +
      "`POST /api/v3/repos/:owner/:repo/images` and use the Markdown it answers.";

/**
 * Why a call can't be sent as written: a text of it shows an image that would be posted broken. One is a
 * path on the writer's own disk (githost/githost#676), which would be posted with it. The other is
 * `image:2` where the call gives no second image (githost/githost#980). Undefined when every image can
 * be shown. `taking` is whether the tool has `images`, and `given` how many the call gives.
 */
function brokenImage(
  texts: readonly string[],
  { taking, given }: { readonly taking: boolean; readonly given: number },
): string | undefined {
  for (const address of texts.flatMap(shownIn)) {
    if (onDisk(address))
      return (
        "an image in the text is a file on your disk (" +
        address +
        "), which nobody else can open, so nothing was posted. " +
        howToGive(taking) +
        " To write about the path itself, put it in code."
      );
    const n = /^image:([^\s>]*)/i.exec(address)?.[1];
    if (n === undefined) continue;
    if (/^\d{1,2}$/.test(n) && Number(n) >= 1 && Number(n) <= given) continue;
    return (
      "the text shows image:" +
      n +
      ", and this call gives " +
      (given === 0
        ? "no images"
        : given === 1
          ? "one image, image:1"
          : String(given) + " images, image:1 to image:" + String(given)) +
      ", so nothing was posted. " +
      howToGive(taking) +
      " To write about `image:" +
      n +
      "` itself, put it in code."
    );
  }
  return undefined;
}
/** `![alt](url)`, the alt on one line with Markdown's brackets and backslashes escaped. */
function imageMarkdown(alt: string, url: string): string {
  const said = alt.replace(/\s+/g, " ").trim();
  const text = (said === "" ? NO_ALT : said).replace(
    /[\\[\]]/g,
    (c) => "\\" + c,
  );
  return "![" + text + "](" + url + ")";
}

/**
 * `body` with each image shown: `image:N` replaced by the Nth image's address (but in code), and every
 * image it didn't place added at its end, in order. A number past the images stays as written, which only
 * a link's can be: brokenImage refuses an image's.
 */
function placeImages(
  body: string,
  placed: readonly { readonly url: string; readonly alt: string }[],
): string {
  const used = new Set<number>();
  const text = body
    .split(CODE)
    .map((part, k) =>
      k % 2 === 1
        ? part
        : part.replace(PLACE, (whole, before: string, n: string) => {
            const i = Number(n) - 1;
            const image = placed[i];
            if (image === undefined) return whole;
            used.add(i);
            return before + image.url;
          }),
    )
    .join("");
  const rest = placed
    .filter((_, i) => !used.has(i))
    .map((p) => imageMarkdown(p.alt, p.url));
  if (rest.length === 0) return text;
  return (
    (text.trimEnd() === "" ? "" : text.trimEnd() + "\n\n") + rest.join("\n\n")
  );
}

/**
 * Upload `images` to repository `repoId` (`full`, owner/name) as the caller, one call each, and
 * answer `body` with them shown. A refusal (403/404 where the caller can't comment, 413, 415, 429)
 * is the upload's, thrown before anything is written.
 */
async function withImages(
  ctx: ToolContext,
  repoId: number,
  full: string,
  body: string,
  images: readonly GivenImage[],
): Promise<string> {
  if (images.length === 0) return body;
  const placed: { url: string; alt: string }[] = [];
  for (const image of images) {
    const made = await ctx.call("repo", (token) =>
      uploadImage(
        { RepoService: ctx.bindings.RepoService, token },
        repoId,
        image.bytes.length,
        new Blob([image.bytes]).stream(),
      ),
    );
    placed.push({
      url: ctx.links + "/" + full + "/images/" + made.imageId,
      alt: image.alt,
    });
  }
  return placeImages(body, placed);
}

export type { GivenImage };
export {
  IMAGES_SCHEMA,
  MAX_IMAGES,
  brokenImage,
  imageMarkdown,
  imagesForEdit,
  imagesOf,
  placeImages,
  withImages,
};
