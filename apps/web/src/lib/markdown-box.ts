// The page's half of components/MarkdownBox.astro: Write and Preview over a box of Markdown.

/** What a preview that didn't come says: the server's own words for a refusal, else that it failed. */
async function refusal(res: Response): Promise<string> {
  const said = /^text\/plain/.test(res.headers.get("content-type") ?? "")
    ? (await res.text()).trim()
    : "";
  return said !== ""
    ? said
    : "The preview didn't load. Your text is still here.";
}

function previewBox(box: HTMLElement): void {
  const text = box.querySelector("textarea");
  const tabs = box.querySelector<HTMLElement>(".md-tabs");
  const shown = box.querySelector<HTMLElement>(".md-preview");
  const write = box.querySelector<HTMLButtonElement>("[data-md-view=write]");
  const look = box.querySelector<HTMLButtonElement>("[data-md-view=preview]");
  const at = box.dataset["mdBox"];
  if (
    text === null ||
    tabs === null ||
    shown === null ||
    write === null ||
    look === null ||
    at === undefined
  )
    return;
  // Each press is numbered, so an answer that comes after Write, or after a later press, is dropped.
  let press = 0;
  let looking = false;
  const view = (previewing: boolean): void => {
    press++;
    looking = previewing;
    text.hidden = previewing;
    shown.hidden = !previewing;
    write.setAttribute("aria-pressed", String(!previewing));
    look.setAttribute("aria-pressed", String(previewing));
  };
  const preview = async (): Promise<void> => {
    // As tall as the box it stands in for, so what's under it doesn't jump.
    shown.style.minHeight = `${String(text.offsetHeight)}px`;
    view(true);
    const mine = press;
    const body = new FormData();
    body.set("text", text.value);
    const { original } = box.dataset;
    if (original !== undefined)
      body.set("original", decodeURIComponent(original));
    shown.textContent = "Loading the preview…";
    try {
      const res = await fetch(at, { method: "POST", body });
      const ok = res.ok && !res.redirected;
      const answer = ok ? await res.text() : await refusal(res);
      if (mine !== press) return;
      if (ok) shown.innerHTML = answer;
      else shown.textContent = answer;
    } catch {
      if (mine === press)
        shown.textContent = "The preview didn't load. Your text is still here.";
    }
  };
  write.addEventListener("click", () => {
    view(false);
    text.focus();
  });
  look.addEventListener("click", () => {
    if (!looking) void preview();
  });
  // A browser can't point at a box that isn't shown: sent empty from Preview, it would do nothing.
  text.addEventListener("invalid", () => {
    if (looking) view(false);
  });
  tabs.hidden = false;
}

/** Gives every box of Markdown in `root` its Write and Preview. */
export function previewBoxes(root: ParentNode): void {
  for (const box of root.querySelectorAll<HTMLElement>("[data-md-box]"))
    previewBox(box);
}
