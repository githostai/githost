// What kind of image some bytes are, from the first of them: the kinds githost keeps and shows, in what
// people write (repo's images) and in an agent's conversation (auth's transcript pictures).

/** The kinds an image may be, recognized from its first bytes (sniffType), never from a name. No SVG: it can carry script. */
const IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

type ImageType = (typeof IMAGE_TYPES)[number];

/** The bytes sniffType needs: WebP's RIFF header and form. */
const SNIFF_BYTES = 12;

function isImageType(v: string): v is ImageType {
  return (IMAGE_TYPES as readonly string[]).includes(v);
}

const startsWith = (head: Uint8Array, at: number, bytes: readonly number[]) =>
  head.length >= at + bytes.length && bytes.every((b, i) => head[at + i] === b);

/** The bytes of an ASCII signature, as the bytes it begins a file with. */
const ascii = (s: string): number[] =>
  Array.from({ length: s.length }, (_, i) => s.charCodeAt(i));

/**
 * The image type `head` (a file's first bytes, SNIFF_BYTES or more) begins as, or undefined for
 * anything else. A client's Content-Type and a file's name are only claims; the bytes decide.
 */
function sniffType(head: Uint8Array): ImageType | undefined {
  if (startsWith(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return "image/png";
  if (startsWith(head, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (
    startsWith(head, 0, ascii("GIF87a")) ||
    startsWith(head, 0, ascii("GIF89a"))
  )
    return "image/gif";
  if (startsWith(head, 0, ascii("RIFF")) && startsWith(head, 8, ascii("WEBP")))
    return "image/webp";
  return undefined;
}

export type { ImageType };
export { SNIFF_BYTES, isImageType, sniffType };
