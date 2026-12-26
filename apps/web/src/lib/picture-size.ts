// How large a picture an agent looked at shows before it's pressed: whole, but for one too long for its width.

/** The tallest it shows for its width: a whole page's picture shows its top, not a sliver. */
const TALLEST = 2.5;

export interface Shown {
  readonly width: number;
  readonly height: number;
  /** The picture's own width and the height of it that shows, as the CSS `aspect-ratio`. */
  readonly ratio: string;
  /** It shows its top only. */
  readonly top: boolean;
}

/** At most `box` CSS pixels high and twice as wide, and never larger than it is. A size that isn't known is square. */
export function shownSize(
  size: { readonly width: number; readonly height: number } | null,
  box: number,
): Shown {
  const { width, height } = size ?? { width: box, height: box };
  const high = Math.min(height, width * TALLEST);
  const scale = Math.min(1, box / high, (2 * box) / width);
  return {
    width: Math.round(width * scale),
    height: Math.round(high * scale),
    ratio: `${String(width)} / ${String(high)}`,
    top: high < height,
  };
}
