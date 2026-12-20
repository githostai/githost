// Writing to an agent from its line, without leaving the place in the list (components/agents/
// AgentsSaid.astro). Without this every step is a link or a form and a load, and works the same.
//
// - The button opens the row's box where it is. The box is the page's own at ?write=, asked for when
//   it's opened, so the names of who can read it are as they stand then.
// - While words the viewer sent aren't heard yet, the page is asked again, less and less often, and
//   only their blocks are put in place: nothing the reader is reading moves otherwise.
import { bindWriteBox, forgetRow } from "./write-box";

/** The waits between asking whether an agent has heard: about 20 times in the first half hour. */
const ASK_MS = [3_000, 5_000, 10_000, 20_000, 40_000, 60_000, 120_000];

const parse = async (href: string): Promise<Document | null> => {
  const res = await fetch(href, {
    credentials: "same-origin",
    headers: { accept: "text/html" },
  });
  return res.ok && !res.redirected
    ? new DOMParser().parseFromString(await res.text(), "text/html")
    : null;
};
const named = (root: ParentNode, attribute: string, login: string) =>
  root.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(login)}"]`);

/** Close the open box, and put the way in back to closed. */
function close(): HTMLElement | null {
  const box = document.querySelector<HTMLElement>("[data-row-box]");
  const login = box?.dataset["rowBox"];
  box?.remove();
  if (login === undefined) return null;
  const way = named(document, "data-write-open", login);
  way?.setAttribute("aria-expanded", "false");
  return way;
}

/** Make the open box work: its tabs and keys, Cancel and Escape. */
function settle(): void {
  const box = document.querySelector<HTMLElement>("[data-row-box]");
  const write = box?.querySelector<HTMLElement>("[data-write-box]");
  if (box === null || write === null || write === undefined) return;
  bindWriteBox(write);
  const leave = () => close()?.focus();
  const cancel = box.querySelector<HTMLButtonElement>("[data-write-cancel]");
  if (cancel !== null) cancel.hidden = false;
  cancel?.addEventListener("click", leave);
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") leave();
  });
}

async function open(way: HTMLAnchorElement, login: string): Promise<void> {
  const doc = await parse(way.href).catch(() => null);
  const box = doc === null ? null : named(doc, "data-row-box", login);
  const steer = named(document, "data-steer", login);
  if (box === null || steer === null) {
    location.assign(way.href);
    return;
  }
  close();
  steer.after(document.importNode(box, true));
  named(document, "data-write-open", login)?.setAttribute(
    "aria-expanded",
    "true",
  );
  settle();
  document
    .querySelector<HTMLTextAreaElement>("[data-row-box] textarea")
    ?.focus();
}

/** Ask again for the blocks still waiting to be heard. */
function follow(): void {
  let asked = 0;
  const later = () => {
    if (document.querySelector("[data-steer-waits]") === null) return;
    const wait = ASK_MS[Math.min(asked++, ASK_MS.length - 1)]!;
    window.setTimeout(() => void ask(), wait);
  };
  const ask = async () => {
    if (!document.hidden) {
      const at = new URL(location.href);
      at.searchParams.delete("write");
      const doc = await parse(at.href).catch(() => null);
      for (const was of document.querySelectorAll("[data-steer-waits]")) {
        const place = was.closest<HTMLElement>("[data-steer]");
        const now =
          doc === null || place === null
            ? null
            : named(doc, "data-steer", place.dataset["steer"] ?? "");
        if (place !== null && now !== null && now.childElementCount > 0)
          place.replaceChildren(...document.importNode(now, true).childNodes);
      }
    }
    later();
  };
  later();
}

export function steerInPlace(): void {
  const sent = new URLSearchParams(location.search).get("sent");
  if (sent !== null) forgetRow(sent);
  settle();
  document.addEventListener("click", (e) => {
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey
    )
      return;
    const way =
      e.target instanceof Element
        ? e.target.closest<HTMLAnchorElement>("a[data-write-open]")
        : null;
    const login = way?.dataset["writeOpen"];
    if (way === null || login === undefined) return;
    e.preventDefault();
    if (named(document, "data-row-box", login) !== null) close()?.focus();
    else void open(way, login);
  });
  // It's a button, so Space presses it too.
  document.addEventListener("keydown", (e) => {
    if (e.key !== " " || !(e.target instanceof HTMLAnchorElement)) return;
    if (e.target.dataset["writeOpen"] === undefined) return;
    e.preventDefault();
    e.target.click();
  });
  follow();
}
