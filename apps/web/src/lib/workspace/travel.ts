// A face going from the file it was in to the next one (program#489). The page draws the face where it is now, and
// this shows the way there, so the eye goes along. Nothing waits for it: the face is in its new place already for
// somebody who can't see it, or who has asked for less motion.

/** Where the face is drawn now, on the screen: undefined when it isn't, or is scrolled or folded away. */
export function placeOf(root: Element, face: string): DOMRect | undefined {
  const el = root.querySelector(face);
  if (el === null) return undefined;
  const at = el.getBoundingClientRect();
  if (at.width === 0) return undefined;
  const seen = document.elementsFromPoint(
    at.left + at.width / 2,
    at.top + at.height / 2,
  );
  return seen.includes(el) || seen.some((s) => el.contains(s)) ? at : undefined;
}

/** How long a way takes: a near file is a step, a far one a leap, and none of them a wait. */
export const timeFor = (distance: number): number =>
  Math.round(Math.min(620, 260 + Math.sqrt(distance) * 14));

/**
 * Shows the face's way from `from` to where it's drawn now, a little arc and a landing. Resolves once it's
 * there. With nowhere to come from, it arrives where it is.
 */
export async function travel(
  root: Element,
  face: string,
  from: DOMRect | undefined,
): Promise<void> {
  const el = root.querySelector<HTMLElement>(face);
  if (
    el === null ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return;
  const to = el.getBoundingClientRect();
  if (to.width === 0) return;
  if (from === undefined) {
    await el.animate(
      [
        { transform: "scale(0)" },
        { transform: "scale(1.25)", offset: 0.6 },
        { transform: "none" },
      ],
      { duration: 280, easing: "ease-out" },
    ).finished;
    return;
  }
  const dx = from.left - to.left;
  const dy = from.top - to.top;
  const far = Math.hypot(dx, dy);
  if (far < 2) return;
  // Drawn above everything while it's on its way: the tree would clip it at its edge.
  const goer = el.cloneNode(true);
  if (!(goer instanceof HTMLElement)) return;
  goer.setAttribute("aria-hidden", "true");
  goer.style.cssText = `position:fixed;left:${to.left}px;top:${to.top}px;width:${to.width}px;height:${to.height}px;margin:0;pointer-events:none;z-index:50`;
  document.body.append(goer);
  el.style.visibility = "hidden";
  const bend = Math.min(36, far / 4);
  const tilt = Math.max(-14, Math.min(14, -dy / 12));
  try {
    await goer.animate(
      [
        { transform: `translate(${dx}px, ${dy}px)`, easing: "ease-in" },
        {
          transform: `translate(${dx - 3}px, ${dy}px) scale(1.12, .9)`,
          offset: 0.14,
          easing: "cubic-bezier(.4,0,.5,1)",
        },
        {
          transform: `translate(${dx / 2 + bend}px, ${dy / 2}px) scale(1.3) rotate(${tilt}deg)`,
          offset: 0.55,
          easing: "cubic-bezier(.3,.4,.4,1)",
        },
        {
          transform: "translate(0, 0) scale(1.15, .85)",
          offset: 0.88,
          easing: "ease-out",
        },
        { transform: "none" },
      ],
      { duration: timeFor(far), fill: "both" },
    ).finished;
  } finally {
    goer.remove();
    el.style.visibility = "";
  }
}
