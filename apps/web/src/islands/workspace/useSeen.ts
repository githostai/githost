// A phone's keyboard covers the page's foot rather than shortening the page, and the browser may slide the page up
// under it. A place to work in is the whole screen with its keys at the foot, so it takes the part that's still seen
// (workspace.css, .page-bare). Pinched larger, the seen part is somewhere the reader chose, and nothing moves.
import { useEffect } from "react";

export function useSeen(): void {
  useEffect(() => {
    const seen = window.visualViewport;
    if (seen === null) return;
    const root = document.documentElement;
    const clear = (): void => {
      root.style.removeProperty("--seen-height");
      root.style.removeProperty("--seen-top");
      root.removeAttribute("data-keyboard");
    };
    const fit = (): void => {
      // A few pixels are the browser's own bars, which 100dvh already follows.
      if (seen.scale !== 1 || window.innerHeight - seen.height < 120) {
        clear();
        return;
      }
      root.setAttribute("data-keyboard", "");
      root.style.setProperty("--seen-height", `${String(seen.height)}px`);
      root.style.setProperty(
        "--seen-top",
        `${String(seen.offsetTop + window.scrollY)}px`,
      );
    };
    fit();
    seen.addEventListener("resize", fit);
    seen.addEventListener("scroll", fit);
    return () => {
      seen.removeEventListener("resize", fit);
      seen.removeEventListener("scroll", fit);
      clear();
    };
  }, []);
}
