// An HTML file, running (githost/githost#773): what the frame on its page loads. The page is code an agent or a
// stranger wrote, so the browser gives it an origin that's nobody's: no cookies, no storage, nothing of githost's in
// reach, and nothing loaded from outside. What it can still do is said on the page around it (components/RunningPage.astro):
// it can look like anything, so whose it is stays in sight above it. WebRTC gets past this policy in every browser
// (webkit.org/b/255651), so githost never says that what's typed stays in the page.

/** The policy of a page that runs. The page around it names this file's path alone as what it may frame. */
export const PAGE_CSP =
  "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data: blob:; media-src data: blob:; form-action 'none'; frame-src 'none'; " +
  "base-uri 'none'; frame-ancestors 'self'";

/**
 * The policy of a page's copy for the printer: nothing in it runs, and it's githost's own origin, so the page around it
 * can fill it and print it. A page that runs can't print for itself: a browser lets it only where it may also open
 * alert() and prompt(), which would be a stranger's words over githost (githost/githost#1024).
 */
export const COPY_CSP =
  "sandbox allow-same-origin allow-modals; default-src 'none'; style-src 'unsafe-inline'; img-src data:; " +
  "font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

/** The most characters a page's copy for the printer may have: a page made as one file has its pictures in it. */
export const COPY_MAX = 20_000_000;

/** The most characters one page may keep. A browser's own limit is about ten times this. */
export const KEEPS_MAX = 500_000;

/**
 * Runs ahead of the page. It has no storage of its own there, and a page asks for `localStorage` before any message
 * could reach it, so this stands in: it starts from what the page around it kept, handed over in the frame's name, and
 * says each change. It also says what the policy kept from loading, which link was pressed, since a frame can't go
 * anywhere else, and what to print: the page as it stands, with what's typed, ticked and drawn on it.
 */
const STAND_IN = `(() => {
  const say = (m) => parent.postMessage(m, "*");
  let kept = [];
  try { kept = Object.entries(JSON.parse(name)); } catch {}
  name = "";
  const storage = (from, changed) => {
    const held = new Map(from);
    const size = () => { let n = 0; for (const [k, v] of held) n += k.length + v.length; return n; };
    const area = {
      getItem: (k) => held.get(String(k)) ?? null,
      setItem(k, v) {
        k = String(k); v = String(v);
        const was = held.get(k);
        held.set(k, v);
        if (size() > ${String(KEEPS_MAX)}) {
          if (was === undefined) held.delete(k); else held.set(k, was);
          throw new DOMException("This page has kept as much as it can.", "QuotaExceededError");
        }
        changed(held);
      },
      removeItem(k) { if (held.delete(String(k))) changed(held); },
      clear() { held.clear(); changed(held); },
      key: (i) => [...held.keys()][i] ?? null,
      get length() { return held.size; },
    };
    // Kept by name too, as a browser's is: localStorage.staples = "rice".
    return new Proxy(area, {
      get: (t, k) => (k in t || typeof k === "symbol" ? t[k] : held.get(k)),
      set(t, k, v) { t.setItem(k, v); return true; },
      has: (t, k) => k in t || held.has(k),
      deleteProperty(t, k) { t.removeItem(k); return true; },
      ownKeys: () => [...held.keys()],
      getOwnPropertyDescriptor: (t, k) =>
        held.has(k) ? { value: held.get(k), writable: true, enumerable: true, configurable: true } : undefined,
    });
  };
  const own = (key, value) => Object.defineProperty(window, key, { value, configurable: true });
  own("localStorage", storage(kept, (held) => say({ kept: Object.fromEntries(held) })));
  own("sessionStorage", storage([], () => {}));
  addEventListener("securitypolicyviolation", (e) => say({ blocked: e.blockedURI, as: e.effectiveDirective }));
  addEventListener("click", (e) => {
    const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (a === null || e.defaultPrevented || !/^https?:$/.test(a.protocol)) return;
    if (a.getAttribute("href").startsWith("#")) return;
    e.preventDefault();
    const apart = e.metaKey || e.ctrlKey || e.shiftKey || a.target === "_blank";
    say({ link: a.href, as: a.getAttribute("href"), apart });
  });
  own("print", () => {
    dispatchEvent(new Event("beforeprint"));
    const copy = document.documentElement.cloneNode(true);
    const theirs = "input, textarea, option, canvas, img, style";
    const rules = (sheet) => { try { return [...sheet.cssRules].map((r) => r.cssText).join("\\n"); } catch { return ""; } };
    const live = document.querySelectorAll(theirs);
    copy.querySelectorAll(theirs).forEach((el, i) => {
      const from = live[i];
      if (from instanceof HTMLCanvasElement) {
        const img = document.createElement("img");
        for (const { name, value } of from.attributes) img.setAttribute(name, value);
        try { img.src = from.toDataURL(); } catch {}
        el.replaceWith(img);
      } else if (from instanceof HTMLImageElement) {
        // A picture just chosen on the page is in the page's own memory, where its copy can't reach.
        if (!from.currentSrc.startsWith("blob:") || from.naturalWidth === 0) return;
        const drawn = document.createElement("canvas");
        drawn.width = from.naturalWidth; drawn.height = from.naturalHeight;
        try { drawn.getContext("2d").drawImage(from, 0, 0); el.src = drawn.toDataURL(); el.removeAttribute("srcset"); } catch {}
      } else if (from instanceof HTMLStyleElement) {
        // Styles a script put in aren't in its text.
        if (from.textContent.trim() === "" && from.sheet !== null) el.textContent = rules(from.sheet);
      } else if (from instanceof HTMLTextAreaElement) el.textContent = from.value;
      else if (from instanceof HTMLOptionElement) el.toggleAttribute("selected", from.selected);
      else {
        if (from.type !== "file" && from.type !== "password") el.setAttribute("value", from.value);
        el.toggleAttribute("checked", from.checked);
      }
    });
    for (const sheet of document.adoptedStyleSheets) {
      const style = document.createElement("style");
      style.textContent = rules(sheet);
      copy.append(style);
    }
    say({ print: copy.outerHTML });
    dispatchEvent(new Event("afterprint"));
  });
  say({ up: true });
  document.currentScript.remove();
})();`;

/**
 * What goes ahead of the file's own bytes. The doctype is here, since the script comes before the file's: HTML's
 * parser passes over a second one, and reads the file's <html> and <head> as it would have.
 */
const AHEAD = `<!doctype html><script>${STAND_IN}</script>`;

const headersOf = (policy: string): Headers =>
  new Headers({
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": policy,
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
    "cache-control": "private, no-store",
  });

/** The empty page the page around a running one fills with its copy, to print (lib/running-page.ts printCopy). */
export const copyResponse = (): Response =>
  new Response("<!doctype html><title></title>", {
    headers: headersOf(COPY_CSP),
  });

/** The file as raw answers it, as a page that runs in githost's frame and nowhere else. */
export function pageResponse(raw: Response): Response {
  const headers = headersOf(PAGE_CSP);
  if (raw.body === null) return new Response(AHEAD, { headers });
  let first = true;
  const body = raw.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(to) {
        to.enqueue(new TextEncoder().encode(AHEAD));
      },
      transform(bytes, to) {
        // A byte order mark counts only as the first thing in a file: after the script it would be text.
        const marked =
          first && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
        first = false;
        to.enqueue(marked ? bytes.subarray(3) : bytes);
      },
    }),
  );
  return new Response(body, { headers });
}

/** Whether the browser asked for this as the frame on one of githost's own pages. Opened any other way it would run
 * under githost's address with nothing to say whose it is. */
export function asksAsFrame(request: Request): boolean {
  return (
    request.headers.get("sec-fetch-dest") === "iframe" &&
    request.headers.get("sec-fetch-site") === "same-origin"
  );
}
