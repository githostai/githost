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

/** The schema of a writing tool's `images`. */
const IMAGES_SCHEMA = {
  type: "array",
  maxItems: MAX_IMAGES,
  description:
    "Up to 4 images to show in the text (PNG, JPEG, GIF or WebP; about 3 MB together through MCP; a larger one goes through REST's `POST /api/v3/repos/:owner/:repo/images`). Each is stored with the repository the text is written in, and seen only by those who may read it. Write `![what it shows](image:1)` where the first one goes; any you don't place is added at the end.",
  items: {
    type: "object",
    properties: {
      content_base64: {
        type: "string",
        description: "The image's bytes, base64.",
      },
      path: {
        type: "string",
        description:
          "Or, with githost's Claude Code plugin, the image's file on your disk: the plugin sends its bytes.",
      },
      alt: {
        type: "string",
        description: "What it shows, in a sentence, for whoever can't see it.",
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

/** A text's code, fenced or in a line: left as written, since it may be about the syntax itself. */
const CODE = /((?:```|~~~)[\s\S]*?(?:```|~~~|$)|`[^`\n]*`)/;

/** Where an image is, in Markdown or HTML: in Markdown to the bracket, as a path may have spaces. */
const IMAGE_AT =
  /!\[(?:\\.|[^\]\\])*\]\(([^)\n]*)\)|<img\b[^>]*?\bsrc=["']([^"']*)["']/gi;

/** An address starting with "/" that shows an image on githost: a stored one, a repository's file, the proxy. */
const ON_GITHOST =
  /^\/(?:\/|-\/img\/|avatars\/|[^/]+\/[^/]+\/(?:images\/[0-9a-f]{8}-[0-9a-f-]{27}$|raw[/?]))/i;

/** An address that can only be a file on the writer's own disk. */
function onDisk(address: string): boolean {
  if (address.startsWith("/")) return !ON_GITHOST.test(address);
  return /^(?:\.{1,2}[/\\]|~[/\\]|\\\\|[a-z]:[/\\]|file:)/i.test(address);
}

/**
 * Why a call can't be sent as written: a text of it shows an image by its path on the writer's disk
 * (githost/githost#676), which would post a broken picture, and the path with it. Undefined when none does.
 */
function diskImage(texts: readonly string[]): string | undefined {
  for (const text of texts)
    for (const [k, part] of text.split(CODE).entries()) {
      if (k % 2 === 1) continue;
      for (const [, markdown, html] of part.matchAll(IMAGE_AT)) {
        const address = (markdown ?? html ?? "").trim().replace(/^</, "");
        if (onDisk(address))
          return (
            "an image in the text is a file on your disk (" +
            address +
            "), which nobody else can open, so nothing was posted. `comment` takes the file itself: " +
            'images: [{"path": "/abs/shot.png", "alt": "what it shows"}] with githost\'s Claude Code plugin, or ' +
            "content_base64 in place of path, and `![what it shows](image:1)` where it goes. For another " +
            "text, or a larger image, upload it with REST's `POST /api/v3/repos/:owner/:repo/images` and use " +
            "the Markdown it answers. To write about the path itself, put it in code."
          );
      }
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
 * `body` with each image shown: `(image:N)` replaced by the Nth image's address (but in code), and
 * every image it didn't place added at its end, in order. A number past the images stays as written.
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
        : part.replace(/\(image:(\d{1,2})\)/g, (whole, n: string) => {
            const i = Number(n) - 1;
            const image = placed[i];
            if (image === undefined) return whole;
            used.add(i);
            return "(" + image.url + ")";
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
  diskImage,
  imageMarkdown,
  imagesOf,
  placeImages,
  withImages,
};
