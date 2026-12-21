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

/** The most an image may weigh, as the repository's images take it (lib/repo/images). */
const IMAGE_BYTES = 10 * 1024 * 1024;
/** The types they take, read there from the bytes: here only to say so before a wasted upload. */
const IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
/** The limits, said beside the button before anyone meets them. */
export const IMAGE_LIMIT_SAID = "10 MB · PNG, JPEG, GIF or WebP";
/** The types alone, for a file refused for its type: its size isn't what's wrong. */
const IMAGE_TYPES_SAID = "PNG, JPEG, GIF or WebP";

/** Where the caret is in `text`, brought into view: in the box, and the box on the page (a phone's box is short). */
function showCaret(text: HTMLTextAreaElement): void {
  // Lines wrap, so the caret's height is measured: a copy of the box, holding only what's before it.
  const copy = text.cloneNode() as HTMLTextAreaElement;
  copy.removeAttribute("id");
  copy.removeAttribute("name");
  copy.setAttribute("aria-hidden", "true");
  copy.tabIndex = -1;
  copy.value = text.value.slice(0, text.selectionEnd);
  copy.style.cssText = `position:absolute;visibility:hidden;height:0;min-height:0;width:${String(text.offsetWidth)}px`;
  text.after(copy);
  const caret = copy.scrollHeight;
  copy.remove();
  text.scrollTop = Math.max(0, caret - text.clientHeight / 2);
  text.scrollIntoView({ block: "nearest" });
}

/**
 * `words` in place of what's from `from` to `to`, with the writer's caret or selection left on the
 * words it was on. (setRangeText's own "preserve" selects what it put when the caret stood at `to`,
 * and the next key typed would take its place.)
 */
function swap(
  text: HTMLTextAreaElement,
  from: number,
  to: number,
  words: string,
): void {
  const moved = (n: number): number =>
    n <= from
      ? n
      : n >= to
        ? n + words.length - (to - from)
        : from + words.length;
  const start = moved(text.selectionStart);
  const end = moved(text.selectionEnd);
  const way = text.selectionDirection;
  text.setRangeText(words, from, to);
  text.setSelectionRange(start, end, way);
}

/** An upload's answer: the Markdown that shows it, or the server's words for why not. */
interface ImageAnswer {
  readonly markdown?: string | undefined;
  readonly message?: string | undefined;
}

/** The upload's JSON, read for the two strings the box uses and nothing else. */
function imageAnswer(json: unknown): ImageAnswer {
  if (typeof json !== "object" || json === null) return {};
  const markdown = "markdown" in json ? json.markdown : undefined;
  const message = "message" in json ? json.message : undefined;
  return {
    markdown: typeof markdown === "string" ? markdown : undefined,
    message:
      typeof message === "string" && message !== "" ? message : undefined,
  };
}

/** The newlines that leave a blank line between `words` and what's put at that edge of them. */
function parted(words: string, edge: "start" | "end"): string {
  if (words === "") return edge === "end" ? "" : "\n\n";
  const near = edge === "end" ? words.slice(-2) : words.slice(0, 2);
  if (near === "\n\n") return "";
  return (edge === "end" ? near.endsWith("\n") : near.startsWith("\n"))
    ? "\n"
    : "\n\n";
}

function imageBox(box: HTMLElement): void {
  const text = box.querySelector("textarea");
  const at = box.dataset["mdImages"];
  const q = <T extends HTMLElement>(sel: string): T | null =>
    box.querySelector<T>(sel);
  const panel = q(".md-image");
  const pick = q<HTMLButtonElement>("[data-md-pick]");
  const file = q<HTMLInputElement>("[data-md-file]");
  const ask = q(".md-image-alt");
  const named = q("[data-md-name]");
  const alt = q<HTMLInputElement>("[data-md-alt]");
  const put = q<HTMLButtonElement>("[data-md-put]");
  const drop = q<HTMLButtonElement>("[data-md-drop]");
  const said = q(".md-image-said");
  if (
    text === null ||
    at === undefined ||
    panel === null ||
    pick === null ||
    file === null ||
    ask === null ||
    named === null ||
    alt === null ||
    put === null ||
    drop === null ||
    said === null
  )
    return;
  let waiting: File | undefined;
  let uploads = 0;

  const say = (words: string, refused = false): void => {
    said.textContent = words;
    said.classList.toggle("md-refused", refused);
  };
  const close = (): void => {
    waiting = undefined;
    alt.value = "";
    ask.hidden = true;
  };
  // A file chosen, pasted or dropped: what can't go up is said at once; what can asks for its sentence.
  const choose = (f: File): void => {
    if (f.type !== "" && !IMAGE_TYPES.has(f.type)) {
      say(`${f.name} isn't an image githost keeps: ${IMAGE_TYPES_SAID}.`, true);
      return;
    }
    if (f.size > IMAGE_BYTES) {
      say(
        `${f.name} is ${(f.size / 1024 / 1024).toFixed(1)} MB, past the 10 MB an image may be.`,
        true,
      );
      return;
    }
    waiting = f;
    named.textContent = f.name === "" ? "this image" : f.name;
    say("");
    // Back to Write first, so the writer sees where it will go while saying what it shows.
    if (text.hidden !== false) q("[data-md-view=write]")?.click();
    ask.hidden = false;
    alt.focus();
  };
  const imageFiles = (files: FileList | null | undefined): File[] =>
    Array.from(files ?? []).filter((f) => f.type.startsWith("image/"));

  // The sentence given, the image goes up while a line in the text holds its place.
  const upload = async (): Promise<void> => {
    const f = waiting;
    if (f === undefined) return;
    const sentence = alt.value.replace(/\s+/g, " ").trim();
    if (sentence === "") {
      say("Say in a sentence what the image shows, then add it.", true);
      alt.focus();
      return;
    }
    close();
    uploads++;
    const holder = `![Uploading ${f.name === "" ? "an image" : f.name} (${String(uploads)})…]()`;
    // A paragraph of its own, whatever is written around it: beside words, Markdown draws it in their line.
    // After any words selected, never in their place: a refused image would have lost them.
    const start = text.selectionEnd;
    const rest = text.value.slice(start);
    const lead = parted(text.value.slice(0, start), "end");
    // Writing goes on in a paragraph of its own too, apart from the picture and from what follows.
    const tail = rest === "" ? "" : parted(rest, "start");
    const before = `${lead}${holder}\n\n`;
    const whole = `${before}${tail}`;
    text.setRangeText(whole, start, start);
    const caret = start + before.length;
    text.setSelectionRange(caret, caret);
    // The box that asked is gone, so writing goes on below the picture, in view.
    if (text.hidden !== false) q("[data-md-view=write]")?.click();
    else text.focus();
    showCaret(text);
    text.dispatchEvent(new Event("input", { bubbles: true }));
    say(`Uploading ${f.name === "" ? "the image" : f.name}…`);
    let answer: ImageAnswer = {};
    let ok = false;
    try {
      const res = await fetch(`${at}?alt=${encodeURIComponent(sentence)}`, {
        method: "POST",
        body: f,
      });
      ok = res.status === 201;
      answer = /json/.test(res.headers.get("content-type") ?? "")
        ? imageAnswer(await res.json())
        : {};
    } catch {
      ok = false;
    }
    const markdown = ok ? answer.markdown : undefined;
    const placed = text.value.indexOf(holder);
    if (markdown !== undefined) {
      if (placed >= 0) swap(text, placed, placed + holder.length, markdown);
      else swap(text, text.value.length, text.value.length, `\n${markdown}\n`);
      say(`Added ${f.name === "" ? "the image" : f.name}.`);
    } else {
      // With the lines put around it, unless something has been written there since.
      const around = text.value.indexOf(whole);
      if (around >= 0) swap(text, around, around + whole.length, "");
      else if (placed >= 0) swap(text, placed, placed + holder.length, "");
      say(
        answer.message ??
          `${f.name === "" ? "The image" : f.name} wasn't added. Your text is still here.`,
        true,
      );
    }
    text.dispatchEvent(new Event("input", { bubbles: true }));
  };

  pick.addEventListener("click", () => file.click());
  file.addEventListener("change", () => {
    const [f] = imageFiles(file.files);
    if (f !== undefined) choose(f);
    else if ((file.files?.length ?? 0) > 0)
      say(`That isn't an image githost keeps: ${IMAGE_TYPES_SAID}.`, true);
    file.value = "";
  });
  put.addEventListener("click", () => void upload());
  drop.addEventListener("click", () => {
    close();
    say("");
    pick.focus();
  });
  // Enter in the sentence adds the image, and never sends the form the box is in.
  alt.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void upload();
    } else if (e.key === "Escape") {
      e.preventDefault();
      drop.click();
    }
  });
  text.addEventListener("paste", (e) => {
    const [f] = imageFiles(e.clipboardData?.files);
    if (f === undefined) return;
    e.preventDefault();
    choose(f);
  });
  text.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types.includes("Files") === true) e.preventDefault();
  });
  text.addEventListener("drop", (e) => {
    const [f] = imageFiles(e.dataTransfer?.files);
    if (f === undefined) return;
    e.preventDefault();
    choose(f);
  });
  panel.hidden = false;
}

/** Gives every box of Markdown on a repository's page in `root` its images. */
export function imageBoxes(root: ParentNode): void {
  for (const box of root.querySelectorAll<HTMLElement>("[data-md-images]"))
    imageBox(box);
}
