// The viewer's organizations, by name, in the menu that opens on a phone (AppHeader). Newcomers sent to an organization
// opened that menu first and came away without it (githost#902). The names are asked for as the menu opens, so that no
// page makes the calls for them, and they come last in it, so that nothing moves when they arrive. Without them, or
// without JavaScript, "Organizations" above them leads to the whole list.
import { identityHue, orgPath } from "./format.ts";

/** How many the menu names; the rest are on the page its line leads to. */
const NAMED = 8;

export interface MenuOrgs {
  readonly orgs: readonly {
    readonly name: string;
    readonly href: string;
    /** Its mark's (IdentityMark). */
    readonly hue: number;
  }[];
  /** How many it's in beyond those named. */
  readonly more: number;
}

export const menuOrgs = (
  all: readonly { readonly org: string }[],
): MenuOrgs => ({
  orgs: all.slice(0, NAMED).map(({ org }) => ({
    name: org,
    href: orgPath(org),
    hue: identityHue(org),
  })),
  more: Math.max(0, all.length - NAMED),
});

/** Whether a page is one of an organization's own: its front page, or one under /orgs/<name>. */
export const isOf = (path: string, href: string): boolean => {
  const at = path.toLowerCase();
  const org = href.toLowerCase();
  return at === org || `${at}/`.startsWith(`/orgs${org}/`);
};

const row = (href: string, words: string): HTMLLIElement => {
  const li = document.createElement("li");
  const a = document.createElement("a");
  a.href = href;
  a.textContent = words;
  li.append(a);
  return li;
};

/** Fills in a menu's `[data-menu-orgs]` list the first time that menu is opened. */
export function nameOrgs(): void {
  const asked = new WeakSet<Element>();
  // From the document, since the docs' header comes later than its page.
  document.addEventListener("click", (e) => {
    const button =
      e.target instanceof Element ? e.target.closest(".drawer-btn") : null;
    const list = button?.parentElement?.querySelector("[data-menu-orgs]");
    if (!(list instanceof HTMLUListElement) || asked.has(list)) return;
    asked.add(list);
    void (async () => {
      const res = await fetch("/-/read/orgs", {
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });
      if (!res.ok) throw new Error(String(res.status));
      const { orgs, more } = (await res.json()) as MenuOrgs;
      if (orgs.length === 0) return;
      list.replaceChildren(
        ...orgs.map((o) => {
          const li = row(o.href, o.name);
          const mark = document.createElement("span");
          mark.className = "mark org";
          mark.style.cssText = `--size:20px;--hue:${String(o.hue)}`;
          mark.ariaHidden = "true";
          mark.textContent = o.name.slice(0, 1);
          const a = li.querySelector("a");
          a?.prepend(mark);
          if (isOf(location.pathname, o.href))
            a?.setAttribute("aria-current", "page");
          return li;
        }),
        ...(more > 0 ? [row("/orgs", `${String(more)} more`)] : []),
      );
      list.hidden = false;
    })().catch(() => {
      // Asked again the next time it's opened.
      asked.delete(list);
    });
  });
}
