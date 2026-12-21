// The markers of a page signed as it streams: web alone streams what it renders, so this stays here,
// beside the proxy that verifies them (@githost/lib/image-sign).
import {
  safeCut,
  signImageMarkers,
  type ImageProxyRing,
  type OwnSite,
} from "@githost/lib/image-sign";

/**
 * A stream transform that signs the markers in text as it passes, holding back at most one
 * marker's worth of text at a chunk's end. For responses that stream (a page as Astro renders it).
 */
export function imageMarkerSigner(
  ring: ImageProxyRing,
  now: number,
  own?: OwnSite,
): TransformStream<string, string> {
  let carry = "";
  return new TransformStream<string, string>({
    async transform(chunk, out) {
      const text = carry + chunk;
      const cut = safeCut(text);
      carry = text.slice(cut);
      if (cut > 0)
        out.enqueue(await signImageMarkers(text.slice(0, cut), ring, now, own));
    },
    async flush(out) {
      if (carry !== "")
        out.enqueue(await signImageMarkers(carry, ring, now, own));
    },
  });
}
