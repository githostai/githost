// An HTML file, running (githost/githost#773): what the frame on its page loads. The page is code an agent or a
// stranger wrote, so the browser gives it an origin that's nobody's: no cookies, no storage, and nothing it may load,
// from githost or anywhere. The pictures, stylesheets and fonts that its committed source names are handed to it by the
// page around it (lib/page-files.ts, githost/githost#1054), and its scripts can read those: nothing else of the
// repository, which its scripts can't ask for. What it can still do is said on the page around it (components/RunningPage.astro):
// it can look like anything, so whose it is stays in sight above it. Where a browser doesn't follow NO_CONNECTIONS, WebRTC
// gets past this policy (webkit.org/b/255651). In Safari, so does a connection made ahead of a link, and `history.back()`
// takes the tab to a page it has been on, which may be the page of whoever sent the link. So githost never says that what's
// typed stays in the page. In Chrome, NO_CONNECTIONS stops what the policy doesn't. test/page-wall.ts tries them all.
import { CSS_URL } from "../page-files.ts";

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

/**
 * No connection of any kind, whatever begins it: a policy says nothing of WebRTC, or of a page that a `prerender` link has
 * fetched ahead. Chrome's, since 152; other browsers pass over it. `data:` and `blob:` addresses connect to nothing.
 */
const NO_CONNECTIONS = "()";

/** The most characters a page's copy for the printer may have: a page made as one file has its pictures in it. */
export const COPY_MAX = 20_000_000;

/** The most characters one page may keep. A browser's own limit is about ten times this. */
export const KEEPS_MAX = 500_000;

/**
 * Runs ahead of the page. It has no storage of its own there, and a page asks for `localStorage` before any message
 * could reach it, so this stands in: it starts from what the page around it kept, handed over in the frame's name, and
 * says each change. It also says what the policy kept from loading, which link was pressed, since a frame can't go
 * anywhere else, and what to print: the page as it stands, with what's typed, ticked and drawn on it.
 *
 * The files it's handed (page-files.ts Handed) go in where the page names them, and again wherever its scripts name one
 * of the same. Until they've all come, a picture's refusal is kept from the page, which might take the picture away.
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
        // One of the repository's goes by its name, and githost's page puts it in: drawn, a photo would be many times its size.
        const written = names.get(from.currentSrc);
        if (written !== undefined) { el.setAttribute("src", written); el.removeAttribute("srcset"); return; }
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
    // What shows is in its <img>, and a copy would choose again among what it can't reach.
    copy.querySelectorAll("picture > source").forEach((s) => s.remove());
    for (const sheet of document.adoptedStyleSheets) {
      const style = document.createElement("style");
      style.textContent = rules(sheet);
      copy.append(style);
    }
    say({ print: copy.outerHTML });
    dispatchEvent(new Event("afterprint"));
  });
  const pictures = new Map(), names = new Map(), styles = new Map(), inside = new Map();
  const url = new RegExp(${JSON.stringify(CSS_URL)}, "gi");
  const dressed = (css) => css.replace(url, (was, a, b, c) => {
    const data = inside.get((a ?? b ?? c).trim());
    return data === undefined ? was : 'url("' + data + '")';
  });
  const put = new WeakSet(), refused = new Set();
  let all = false;
  const named = (el, k) => (el.getAttribute(k) ?? "").trim();
  const swap = (el, k, held) => { const to = held.get(named(el, k)); if (to !== undefined) el.setAttribute(k, to); };
  const dress = (el) => {
    if (el.matches("img, input[type=image]")) swap(el, "src", pictures);
    if (el.matches("video")) swap(el, "poster", inside);
    if (el.matches("svg image")) swap(el, "href", inside);
    // Which of them shows is the browser's choice, so it's given them all at once.
    if (all && el.matches("img[srcset], source[srcset]")) {
      const was = named(el, "srcset");
      const one = /(\\S*[^\\s,])(\\s+[\\d.]+[wxh])?\\s*(?:,|$)/g;
      const set = [...was.matchAll(one)].map(([, n, size]) => [/^[a-z]+:/i.test(n) ? n : pictures.get(n), size ?? ""]);
      const now = set.filter(([n]) => n !== undefined).map((s) => s.join("")).join(", ");
      if (now === "") el.removeAttribute("srcset"); else if (now !== was) el.setAttribute("srcset", now);
    }
    if (el.matches("link[rel~=stylesheet i]") && styles.has(named(el, "href")) && !put.has(el)) {
      put.add(el);
      const style = document.createElement("style");
      style.textContent = styles.get(named(el, "href"));
      if (el.media !== "") style.media = el.media;
      el.after(style);
    }
    if (inside.size > 0 && el.matches("style")) { const css = dressed(el.textContent); if (css !== el.textContent) el.textContent = css; }
    if (inside.size > 0 && el.matches("[style]")) { const was = el.getAttribute("style"), css = dressed(was); if (css !== was) el.setAttribute("style", css); }
  };
  const dressAll = (from) => { if (from.nodeType === 1) dress(from); from.querySelectorAll?.("img, source, input, video, svg image, link, style, [style]").forEach(dress); };
  addEventListener("error", (e) => {
    if (all || !(e.target instanceof HTMLImageElement) || /^(?:blob|data):/.test(e.target.currentSrc)) return;
    e.stopImmediatePropagation();
    refused.add(e.target);
  }, true);
  let bare;
  const show = () => { bare?.remove(); bare = undefined; };
  addEventListener("message", (e) => {
    if (e.source !== parent) return;
    const m = e.data;
    if (m.names !== undefined) {
      new MutationObserver((changes) => {
        for (const c of changes) if (c.type === "attributes") dress(c.target); else c.addedNodes.forEach((n) => { if (n.nodeType === 1) dressAll(n); });
      }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "srcset", "href", "poster", "style"] });
      if (m.names === 0) return;
      // Not shown bare first, unless its styles are long in coming.
      bare = document.createElement("style");
      bare.textContent = "html { visibility: hidden }";
      document.documentElement.append(bare);
      setTimeout(show, 3000);
      return;
    }
    if (m.picture !== undefined) {
      const to = URL.createObjectURL(new Blob([m.bytes], { type: m.type }));
      pictures.set(m.picture, to);
      names.set(to, m.picture);
    } else if (m.style !== undefined) styles.set(m.style, m.css);
    else if (m.inside !== undefined) inside.set(m.inside, m.data);
    else if (m.done === true) all = true;
    else return;
    dressAll(document);
    if (all) {
      for (const el of refused) if (!el.complete || el.naturalWidth === 0) { if (!/^(?:blob|data):/.test(el.src)) el.dispatchEvent(new Event("error")); }
      refused.clear();
    }
    if (all || document.querySelectorAll("link[rel~=stylesheet i]").length === styles.size) show();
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
    "connection-allowlist": NO_CONNECTIONS,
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
