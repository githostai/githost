// The page's half of the sidebar's Status menus (components/collab/SideProjects.astro): a Status
// pressed fetches its field's options (the field page's `menu`) into a menu beside it, once, and opens
// it; pressed again, or Escape, or a press elsewhere, closes it. Any failure goes to the field's page,
// where the same choice is made without JavaScript. The section arrives after the page as a server
// island, so presses are listened for on the document.

const OPEN = "[data-field-menu][aria-expanded=true]";

function close(link: HTMLAnchorElement, focus: boolean): void {
  link.setAttribute("aria-expanded", "false");
  const menu = link.nextElementSibling;
  if (menu instanceof HTMLElement) menu.hidden = true;
  if (focus) link.focus();
}

async function open(link: HTMLAnchorElement): Promise<void> {
  const menu = link.nextElementSibling;
  if (!(menu instanceof HTMLElement)) {
    location.assign(link.href);
    return;
  }
  for (const other of document.querySelectorAll<HTMLAnchorElement>(OPEN))
    if (other !== link) close(other, false);
  if (menu.childElementCount === 0) {
    const url = new URL(link.href);
    url.pathname += "/menu";
    try {
      const res = await fetch(url, { headers: { accept: "text/html" } });
      if (!res.ok || res.redirected) throw new Error(String(res.status));
      menu.innerHTML = await res.text();
    } catch {
      location.assign(link.href);
      return;
    }
  }
  link.setAttribute("aria-expanded", "true");
  menu.hidden = false;
  const first =
    menu.querySelector<HTMLButtonElement>("button[aria-pressed=true]") ??
    menu.querySelector<HTMLButtonElement>("button");
  first?.focus();
}

/** Opens and closes the Status menus of every Projects section `root` holds, now or later. */
export function fieldMenus(root: Document): void {
  root.addEventListener("click", (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const link = target?.closest<HTMLAnchorElement>("a[data-field-menu]");
    if (link !== null && link !== undefined) {
      // A press with a modifier opens the page, as any link does.
      if (
        e instanceof MouseEvent &&
        (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0)
      )
        return;
      e.preventDefault();
      if (link.getAttribute("aria-expanded") === "true") close(link, false);
      else void open(link);
      return;
    }
    if (target?.closest(".sp-menu") === null || target === null)
      for (const l of root.querySelectorAll<HTMLAnchorElement>(OPEN))
        close(l, false);
  });
  root.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const within =
      e.target instanceof Element ? e.target.closest(".sp-field") : null;
    const link = within?.querySelector<HTMLAnchorElement>(OPEN);
    if (link !== null && link !== undefined) {
      e.preventDefault();
      close(link, true);
    }
  });
}

/**
 * Projects' Save, held to the most changes it makes at once (the form's `data-projects-save`, as
 * lib/projects/repo-projects.ts's savedProjects refuses past it): past that, a sentence in the box
 * says so and Save waits, rather than the page refusing after the press.
 */
export function projectsSaveLimit(root: Document): void {
  root.addEventListener("change", (e) => {
    const form =
      e.target instanceof Element
        ? e.target.closest<HTMLFormElement>("form[data-projects-save]")
        : null;
    if (form === null) return;
    const most = Number(form.dataset.projectsSave);
    const changed = [
      ...form.querySelectorAll<HTMLInputElement>("input[type=checkbox]"),
    ].filter((box) => box.checked !== box.defaultChecked).length;
    const over = changed > most;
    const said = form.querySelector<HTMLElement>("[data-projects-most]");
    if (said !== null)
      said.textContent = over
        ? `You can change up to ${String(most)} projects at a time. You've changed ${String(changed)}: undo ${String(changed - most)}, or save these in two goes.`
        : "";
    const save = form.querySelector<HTMLButtonElement>("button[type=submit]");
    if (save !== null) save.disabled = over;
  });
}
