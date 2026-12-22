// The page around an HTML file that runs (components/RunningPage.astro): it makes the frame, keeps what the page
// remembers, and says what the page can't. Whatever the frame sends is a stranger's: it's taken from that frame alone,
// and as text and nothing else.
import { KEEPS_MAX } from "./code/page-frame.ts";
import { LEFT, PAGES, keptBeside } from "./page-store.ts";

/** What this browser keeps for these pages, all of them together. A browser's own limit is about 5 million. */
const KEEPS_ALL_MAX = 3_000_000;
/** How soon after it came up a page that went away is given up on, rather than brought back for ever. */
const AGAIN_MS = 5_000;
/** How long after a frame has loaded its page may take to say it's up: the two come from different processes, in
 * either order. */
const SAYS_UP_MS = 2_000;

const fieldOf = (v: unknown, key: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined;

/** What a page asked to keep, as text by name; undefined when it isn't that, or is more than a page may keep. */
export function keptIn(said: unknown): Record<string, string> | undefined {
  const kept = fieldOf(said, "kept");
  if (typeof kept !== "object" || kept === null || Array.isArray(kept))
    return undefined;
  let size = 0;
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(kept)) {
    if (typeof v !== "string") return undefined;
    size += k.length + v.length;
    if (size > KEEPS_MAX) return undefined;
    out.push([k, v]);
  }
  return Object.fromEntries(out);
}

const KINDS: Readonly<Record<string, string>> = {
  "script-src": "a script",
  "script-src-elem": "a script",
  "style-src": "a stylesheet",
  "style-src-elem": "a stylesheet",
  "img-src": "a picture",
  "font-src": "a font",
  "media-src": "a sound or a video",
  "frame-src": "another page",
};

/** The most of a page's own text said in githost's line above it: more could fill the space with the page's words. */
const SAID_MAX = 60;
/** A name cut at its end, and a host at its start, since who a host belongs to is at its end. */
const nameSaid = (s: string): string =>
  s.length > SAID_MAX ? `${s.slice(0, SAID_MAX - 1)}…` : s;
const hostSaid = (s: string): string =>
  s.length > SAID_MAX ? `…${s.slice(1 - SAID_MAX)}` : s;

/** What the policy kept from loading, in words; undefined for what nobody needs to hear of. */
export function blockedWords(
  said: unknown,
  githost: string,
): string | undefined {
  const [blocked, as] = [fieldOf(said, "blocked"), fieldOf(said, "as")];
  if (typeof blocked !== "string" || typeof as !== "string") return undefined;
  if (!/^https?:/.test(blocked) || !URL.canParse(blocked)) return undefined;
  const url = new URL(blocked);
  const what = KINDS[as] ?? "something";
  // Its own files are asked for beside it, at githost's address.
  if (url.origin === githost)
    return `This page asks for another file, ${nameSaid(url.pathname.split("/").at(-1) ?? "")}, which isn't loaded here. A page made as one file works.`;
  return `This page asks for ${what} from ${hostSaid(url.host)}, which isn't loaded here.`;
}

/** Where a link pressed in the page goes; undefined when that's nowhere a browser should be sent. */
export function linkIn(said: unknown): URL | undefined {
  const link = fieldOf(said, "link");
  if (typeof link !== "string" || !URL.canParse(link)) return undefined;
  const url = new URL(link);
  return url.protocol === "https:" || url.protocol === "http:"
    ? url
    : undefined;
}

/** What's said of a link pressed in the page, and on the one that opens it. */
export function linkWords(
  to: URL,
  githost: string,
): { readonly says: string; readonly open: string } {
  return to.origin === githost
    ? {
        says: `This link goes to githost, at ${nameSaid(to.pathname)}. `,
        open: "Open it",
      }
    : {
        says: "This link leaves githost. ",
        open: `Open ${hostSaid(to.host)}`,
      };
}

/**
 * How far down the line goes from where it lies to be at the top of what's seen, within the `room` it has: a phone's
 * keyboard, or a pinch, moves what's seen away from the top of the window, and a fixed or sticky line stays behind.
 */
export const lineShift = (seen: number, lies: number, room: number): number =>
  Math.max(0, Math.min(seen - lies, room));

/** Keeps the line at the top of what's seen, whatever moves that. */
function keepInSight(section: HTMLElement, line: HTMLElement): void {
  const seen = window.visualViewport;
  if (seen === null) return;
  let shift = 0;
  const follow = (): void => {
    const at = line.getBoundingClientRect();
    const lies = at.top - shift;
    const fixed = getComputedStyle(section).position === "fixed";
    shift = lineShift(
      seen.offsetTop,
      lies,
      section.getBoundingClientRect().bottom - lies - at.height,
    );
    // Sideways only where the page fills the window: elsewhere it would widen the page around it.
    const aside = fixed ? seen.offsetLeft : 0;
    line.style.transform =
      shift === 0 && aside === 0
        ? ""
        : `translate(${String(aside)}px, ${String(shift)}px)`;
  };
  seen.addEventListener("resize", follow);
  seen.addEventListener("scroll", follow);
  addEventListener("scroll", follow, { passive: true });
}

/**
 * Where Back goes: the page of githost somebody came here from, where the browser says which. Undefined where it was
 * somewhere else, or a page that would only send them here again (signing in, or this one), and Back is then the
 * repository's files.
 */
export function backTo(referrer: string, here: string): string | undefined {
  if (!URL.canParse(referrer)) return undefined;
  const from = new URL(referrer);
  const at = new URL(here);
  const again =
    from.pathname === at.pathname ||
    /^\/signin(?:\/|$)/.test(from.pathname) ||
    from.pathname.endsWith("/open");
  return from.origin !== at.origin || again ? undefined : from.href;
}

function run(section: HTMLElement): void {
  const { running: src, remembers, title } = section.dataset;
  const place = section.querySelector<HTMLElement>("[data-page]");
  const says = section.querySelector<HTMLElement>("[data-says]");
  const forget = section.querySelector<HTMLButtonElement>("[data-forget]");
  if (src === undefined || remembers === undefined || place === null) return;
  const key = PAGES + remembers;
  // This browser may keep nothing at all; the page still runs, and remembers until it's closed.
  let held: string | null = null;
  let left: string | null = null;
  try {
    held = localStorage.getItem(key);
    left = localStorage.getItem(LEFT);
  } catch {}
  // Kept for somebody signed in: once they've signed out, in this tab or another, nothing more is.
  const theirs = !remembers.startsWith("0:");

  const say = (...words: (string | Node)[]): void => {
    if (says === null) return;
    says.replaceChildren(...words);
    says.hidden = false;
  };
  const menu = section.querySelector<HTMLElement>("[data-kept]");
  const saved = section.querySelector<HTMLElement>("[data-saved]");
  // `kept`: this browser holds it, so it's there next time.
  const shown = (kept: boolean): void => {
    menu?.toggleAttribute("data-on", held !== null);
    if (saved !== null) saved.hidden = !kept;
  };
  const save = (kept: Readonly<Record<string, string>>): void => {
    held = Object.keys(kept).length === 0 ? null : JSON.stringify(kept);
    shown(false);
    try {
      if (theirs && localStorage.getItem(LEFT) !== left) {
        say(
          "Somebody signed out in this browser, so nothing more you do here is saved. Reload the page to go on.",
        );
        return;
      }
      if (held === null) localStorage.removeItem(key);
      else if (keptBeside(localStorage, key) + held.length > KEEPS_ALL_MAX)
        throw new Error("full");
      else localStorage.setItem(key, held);
      shown(held !== null);
    } catch {
      say(
        "This browser couldn't save what you've done here, so it will be gone when you close the page.",
      );
    }
  };

  let stop = (): void => {};
  let up = 0;
  const start = (): void => {
    const frame = document.createElement("iframe");
    frame.title = title ?? "The page";
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    // Copying and sharing, each only as somebody presses for it. The star, since the page's origin is nobody's.
    frame.allow = "clipboard-write *; web-share *";
    // Before it's in the document: a name set later isn't there when the page starts.
    frame.name = held ?? "{}";
    frame.src = src;
    // How often it said it was up, and how often something loaded in it.
    let ups = 0;
    let loads = 0;
    const heard = (e: MessageEvent<unknown>): void => {
      if (e.source !== frame.contentWindow) return;
      if (fieldOf(e.data, "up") === true) {
        ups++;
        up = Date.now();
        return;
      }
      const kept = keptIn(e.data);
      if (kept !== undefined) {
        save(kept);
        return;
      }
      const blocked = blockedWords(e.data, location.origin);
      if (blocked !== undefined) {
        say(blocked);
        return;
      }
      const to = linkIn(e.data);
      if (to === undefined) return;
      const a = document.createElement("a");
      a.href = to.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      const words = linkWords(to, location.origin);
      a.textContent = words.open;
      say(words.says, a);
    };
    addEventListener("message", heard);
    stop = () => {
      removeEventListener("message", heard);
      frame.remove();
    };
    frame.addEventListener("load", () => {
      // Each time the page itself loads, it says so. A load with no word from it is the page gone somewhere, even to
      // itself, which a frame like this can't do: it's started again from what it kept, unless it goes as soon as
      // it's up.
      loads++;
      const loaded = Date.now();
      setTimeout(() => {
        if (ups >= loads || !frame.isConnected) return;
        stop();
        if (up === 0) say("This page couldn't be loaded. Reload to try again.");
        else if (loaded - up < AGAIN_MS)
          say(
            "This page went somewhere it can't go from here, so it was stopped.",
          );
        else start();
      }, SAYS_UP_MS);
    });
    place.append(frame);
  };
  forget?.addEventListener("click", () => {
    const yes = document.createElement("button");
    yes.type = "button";
    yes.className = "btn btn-sm btn-danger";
    yes.textContent = "Forget it all";
    yes.addEventListener("click", () => {
      stop();
      save({});
      if (says !== null) says.hidden = true;
      start();
    });
    say("Everything this page has saved in this browser will be gone. ", yes);
    yes.focus();
  });
  shown(held !== null);
  const back = section.querySelector<HTMLAnchorElement>("[data-back]");
  const from = backTo(document.referrer, location.href);
  if (back !== null && from !== undefined) {
    back.href = from;
    back.setAttribute("aria-label", "Back");
  }
  const line = section.querySelector<HTMLElement>("[data-line]");
  if (line !== null) keepInSight(section, line);
  start();
}

export function runPages(root: ParentNode): void {
  for (const s of root.querySelectorAll<HTMLElement>("[data-running]")) run(s);
}
