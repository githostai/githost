// In the browser: ticking a box in a description, beside the merge button (components/collab/TickForm.astro) or on Home (components/home/LedAgents.astro) without a load, so whoever is
// working through the list stays where they are. Without this each tick is a form and a load, and does the same.
import { become } from "./live-page";

/** The parts of the page a tick changes: the list by the merge button and the line over it, and the description. */
const LIST = "#merge .asks";
const PARTS = [LIST, "#merge .mb-sub", "#issue-body .body-text"];

/** Home's first line, which says that finished work left something to do. */
const ANSWER = '[data-live-part="answer"]';

/** `now` as the page just read has it, where both have it. */
function renew(part: string, read: Document): void {
  const now = document.querySelector(part);
  const next = read.querySelector(part);
  if (now !== null && next !== null) become(now, next);
}

async function send(form: HTMLFormElement, box: HTMLElement): Promise<void> {
  const fields = new FormData(form);
  fields.append("tick", box.getAttribute("value") ?? "");
  // Its address by the attribute: `form.action` is the field of that name.
  const res = await fetch(form.getAttribute("action") ?? location.href, {
    method: "POST",
    body: fields,
    credentials: "same-origin",
    headers: { accept: "text/html" },
  });
  // Refused, the page it answers with says why.
  if (!res.ok || new URL(res.url).searchParams.has("failed")) {
    location.assign(res.url);
    return;
  }
  const read = new DOMParser().parseFromString(await res.text(), "text/html");
  // Home drops a row once its box is ticked. Here it stays, ticked, until the next load, so a slip can be taken back.
  if (form.dataset["tick"] === "home") {
    const said = box.getAttribute("value") ?? "";
    box.setAttribute(
      "value",
      said.startsWith("on:")
        ? said.replace(/^on:/, "off:")
        : said.replace(/^off:/, "on:"),
    );
    // Nor does the open page's own refresh, which leaves out what isn't a part of it.
    form.closest("[data-live-part]")?.removeAttribute("data-live-part");
    renew(ANSWER, read);
    return;
  }
  for (const part of PARTS) {
    const now = document.querySelector(part);
    const next = read.querySelector(part);
    if (now !== null && next !== null) become(now, next);
    else if (now !== null && part === LIST) {
      // The last one left on a merged card, done: its list goes, and the reader's place with it.
      const card = now.closest<HTMLElement>("#merge");
      now.remove();
      card?.setAttribute("tabindex", "-1");
      card?.focus({ preventScroll: true });
    }
  }
}

export function tickInPlace(): void {
  // One at a time: each is an edit of the text the one before it left.
  let last: Promise<void> = Promise.resolve();
  document.addEventListener("submit", (e) => {
    const box = e.submitter;
    if (
      !(e.target instanceof HTMLFormElement) ||
      e.target.dataset["tick"] === undefined ||
      !(box instanceof HTMLElement)
    )
      return;
    e.preventDefault();
    const form = e.target;
    if (box.getAttribute("aria-busy") === "true") return;
    box.setAttribute("aria-busy", "true");
    box.setAttribute(
      "aria-checked",
      box.getAttribute("aria-checked") === "true" ? "false" : "true",
    );
    last = last
      .then(() => send(form, box))
      .catch(() => {
        // Nothing heard: the page as it stands says whether it was ticked.
        location.reload();
      })
      .finally(() => {
        box.removeAttribute("aria-busy");
      });
  });
  // Its words tick it too, as a label's do, but for a link among them.
  document.addEventListener("click", (e) => {
    if (!(e.target instanceof Element) || e.target.closest("a") !== null)
      return;
    const words = e.target.closest(".asks-t");
    if (words === null || getSelection()?.isCollapsed === false) return;
    words.parentElement
      ?.querySelector<HTMLButtonElement>("button.asks-b")
      ?.click();
  });
}
