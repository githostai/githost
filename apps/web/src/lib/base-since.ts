// In the browser: the review form says that a pull request's base changed since its reader reviewed it, and asks what
// merging it does now that it didn't (pages/-/read/base-since.ts), which is worked out apart since it can take a while.
import * as BaseDiffers from "@githost/repo/pulls-base-differs";

/** What each has answered while the page is open: a page that keeps up writes the line again, empty. */
const had = new Map<string, BaseDiffers.Differs>();
const asking = new Set<string>();

const WAITING = "Working out what's different\u2026";

function write(at: HTMLElement, said: BaseDiffers.Differs): void {
  at.textContent = said.text;
  // No difference to show: the link goes to the whole change instead.
  const link =
    at.parentElement?.querySelector<HTMLAnchorElement>("a[data-base-whole]") ??
    null;
  if (said.whole && link !== null) {
    link.href = link.dataset["baseWhole"] ?? link.href;
    link.textContent = "Read the whole change";
  }
}

async function ask(url: string): Promise<void> {
  asking.add(url);
  const onto =
    new URL(url, location.href).searchParams.get("onto") ?? "its base";
  const res = await fetch(url, { credentials: "same-origin" }).catch(
    () => undefined,
  );
  const said =
    res?.ok === true
      ? ((await res.json()) as BaseDiffers.Differs)
      : BaseDiffers.cantTell("unanswered", onto);
  had.set(url, said);
  asking.delete(url);
  fillBaseSince();
}

/** Write what's known where the page asks for it, and ask for the rest. */
export function fillBaseSince(): void {
  for (const at of document.querySelectorAll<HTMLElement>(
    "[data-base-differs]",
  )) {
    const url = at.dataset["baseDiffers"] ?? "";
    const said = had.get(url);
    if (said !== undefined) {
      if (at.textContent !== said.text) write(at, said);
      continue;
    }
    if (at.textContent !== WAITING) at.textContent = WAITING;
    if (!asking.has(url)) void ask(url);
  }
}
