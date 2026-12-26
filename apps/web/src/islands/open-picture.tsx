// A picture's link on a page that isn't an island, pressed: the same picture over the page as in the conversation
// (PictureOver.tsx). Its page loads this at the first press (components/agents/PicturesOpen.astro).
import { createRoot } from "react-dom/client";
import { Over } from "./PictureOver.tsx";

/** Shows what `link` leads to over the page, by the name of the picture in it, and gives the link its focus back after. */
export function openPicture(link: HTMLAnchorElement): void {
  const at = document.createElement("div");
  document.body.append(at);
  const root = createRoot(at);
  root.render(
    <Over
      src={link.href}
      alt={link.querySelector("img")?.alt ?? ""}
      onClose={() => {
        root.unmount();
        at.remove();
        link.focus({ preventScroll: true });
      }}
    />,
  );
}
