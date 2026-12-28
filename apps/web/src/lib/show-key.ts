// "Show me the key" (pages/-/kept.astro, the release form): the line it's on, selected in the box. On a phone, a long line
// of letters is hard to find by its number. A button carries the box's id and the lines; pressed again, it goes to the next.

export function showsKeys(): void {
  const next = new WeakMap<Element, number>();
  document.addEventListener("click", (e) => {
    const button =
      e.target instanceof Element
        ? e.target.closest<HTMLElement>("[data-show-key]")
        : null;
    const box = document.getElementById(button?.dataset["showKey"] ?? "");
    if (button === null || !(box instanceof HTMLTextAreaElement)) return;
    const lines = (button.dataset["lines"] ?? "").split(",").map(Number);
    const turn = next.get(button) ?? 0;
    next.set(button, turn + 1);
    const line = lines[turn % lines.length] ?? 1;
    const before = box.value.split("\n").slice(0, line - 1);
    const from = before.reduce((n, l) => n + l.length + 1, 0);
    const end = box.value.indexOf("\n", from);
    box.focus();
    box.setSelectionRange(from, end === -1 ? box.value.length : end);
  });
}
