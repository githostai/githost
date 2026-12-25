// The page around an HTML file that runs (components/RunningPage.astro): it makes the frame, keeps what the page
// remembers, and says what the page can't. Whatever the frame sends is a stranger's: it's taken from that frame alone,
// and as text and nothing else.
import { COPY_MAX, KEEPS_MAX } from "./code/page-frame.ts";
import {
  filesBeside,
  HANDED_MAX,
  type Outcome,
  type Saved,
  savedPage,
} from "./page-files.ts";
import { LEFT, PAGES, keptBeside } from "./page-store.ts";
import { isWebPage } from "./repo/file-names.ts";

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

/** What's said of a file beside the page that isn't in it, by how it turned out. */
const NOT_HERE: Readonly<Record<Exclude<Outcome, "here">, string>> = {
  missing: "isn't in the repository at this version",
  failed: "couldn't be loaded just now. Reload to try again",
  over: "isn't shown: the page names more files than githost loads here",
};

/**
 * What the policy kept from loading, in words; undefined for what nobody needs to hear of. `beside`: how a file of the
 * repository's turned out that the page's own source names; undefined for any other.
 */
export function blockedWords(
  said: unknown,
  githost: string,
  beside?: Outcome,
): string | undefined {
  const [blocked, as] = [fieldOf(said, "blocked"), fieldOf(said, "as")];
  if (typeof blocked !== "string" || typeof as !== "string") return undefined;
  if (!/^https?:/.test(blocked) || !URL.canParse(blocked)) return undefined;
  const url = new URL(blocked);
  const what = KINDS[as] ?? "something";
  // Its own files are asked for beside it, at githost's address.
  if (url.origin === githost) {
    if (beside === "here") return undefined;
    const file = nameSaid(url.pathname.split("/").at(-1) ?? "");
    if (beside !== undefined)
      return `This page asks for ${file}, which ${NOT_HERE[beside]}.`;
    return what === "a script"
      ? `This page has a script in a file of its own, ${file}, which isn't run here, so parts of the page may not work.`
      : `This page asks for ${what} in another file, ${file}, which isn't loaded here.`;
  }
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

/**
 * Where a link to a file beside the page goes on githost: that file's own page, which runs if it's a web page. The
 * browser works such a link out from the frame's address, where no file is (githost/githost#1024). `src` is the frame's.
 * Undefined for a link that names a whole address, or a place outside the repository.
 */
export function besideIn(said: unknown, src: string): string | undefined {
  const as = fieldOf(said, "as");
  if (
    typeof as !== "string" ||
    /^(?:[a-z][a-z0-9+.-]*:|[/\\])/i.test(as.trim())
  )
    return undefined;
  const frame = new URL(src, "https://page.invalid");
  const from = (frame.searchParams.get("path") ?? "").split("/").slice(0, -1);
  let to: string;
  try {
    to = decodeURIComponent(as.trim().split(/[?#]/)[0] ?? "");
  } catch {
    return undefined;
  }
  // Nothing before a ? or #: the page itself.
  if (to === "")
    from.push((frame.searchParams.get("path") ?? "").split("/").at(-1) ?? "");
  for (const part of to.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") from.push(part);
    else if (from.pop() === undefined) return undefined;
  }
  // A folder of a site is its index.
  if (to !== "" && /(?:^|\/)\.{0,2}$/.test(to)) from.push("index.html");
  const path = from.join("/");
  frame.searchParams.set("path", path);
  // A commit that's only in a pull request's fork has no file's page here, so any other file is itself.
  const other = frame.searchParams.has("pull") ? "/raw" : "/blob";
  return `${frame.pathname.replace(/\/frame$/, isWebPage(path) ? "/open" : other)}${frame.search}`;
}

/** The page to print, as its own text; undefined when that isn't what was said, or is more than is copied. */
export function printIn(said: unknown): string | undefined {
  const print = fieldOf(said, "print");
  return typeof print === "string" && print.length <= COPY_MAX
    ? print
    : undefined;
}

/**
 * Nothing of a page's copy that could load, run or go anywhere: its policy refuses all of it too, but for what a <link>
 * asks a browser to look up or connect to ahead, which no policy covers. And no <noscript>, which shows only where
 * scripts don't run, as in the copy.
 */
export const NOT_PRINTED =
  "script, noscript, iframe, frame, object, embed, link, base, meta, template";
/** How long a copy stays for a printer that never says it's done. */
const COPY_STAYS_MS = 10 * 60_000;
/** How long the printer waits for a copy's pictures, which are in the page and seldom take any time. */
const PICTURES_MS = 3_000;
/** How soon after the printer has closed a page may open it again by itself: a press counts for about this long. */
const PRINTS_APART_MS = 5_000;

/** The copy at the printer, or the last one there. */
let printed: HTMLIFrameElement | undefined;
/** Whether the printer may open: "busy" from when a copy starts until its printer has closed, "soon" just after. */
let printer: "free" | "busy" | "soon" = "free";

/** Prints the page as it stood when it asked: a copy in a frame where nothing runs, out of sight. */
async function printCopy(
  html: string,
  src: string,
  picture: (written: string) => string | undefined,
): Promise<void> {
  const root = new DOMParser().parseFromString(
    html,
    "text/html",
  ).documentElement;
  for (const el of root.querySelectorAll(NOT_PRINTED)) el.remove();
  // The page's script says how often each is there, so they have a limit too.
  let left = HANDED_MAX;
  for (const img of root.querySelectorAll("img")) {
    const is = picture(img.getAttribute("src") ?? "");
    if (is === undefined || is.length > left) continue;
    left -= is.length;
    img.src = is;
  }
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin allow-modals");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  // Laid out, since a browser prints nothing of a frame that isn't.
  frame.className = "rp-copy";
  frame.src = `${src}&copy=1`;
  const loaded = new Promise((done) => {
    frame.addEventListener("load", done, { once: true });
  });
  printed?.remove();
  printed = frame;
  document.body.append(frame);
  try {
    await loaded;
    const [copy, view] = [frame.contentDocument, frame.contentWindow];
    if (copy === null || view === null) throw new Error("no copy to print");
    copy.replaceChild(copy.adoptNode(root), copy.documentElement);
    await Promise.race([
      Promise.all(
        [...root.querySelectorAll("img")].map((i) =>
          i.decode().catch(() => undefined),
        ),
      ),
      new Promise((late) => {
        setTimeout(late, PICTURES_MS);
      }),
    ]);
    view.addEventListener("afterprint", () => {
      // Once the browser is through with it: gone inside its own event, some print nothing.
      setTimeout(() => {
        frame.remove();
      });
    });
    setTimeout(() => {
      frame.remove();
    }, COPY_STAYS_MS);
    view.print();
  } catch (e) {
    frame.remove();
    throw e;
  }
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

/** Where this tab keeps where each page that ran in it was opened from, by the page's address. */
export const STARTS = "page-starts";
/** The most pages it's kept for: the newest. */
const STARTS_MAX = 50;

/** An address without the place in the page, as a browser's referrer is. */
const pageOf = (address: string): string => address.split("#")[0] ?? address;

/** What STARTS holds; nothing where that isn't what it was. */
export function startsIn(kept: string | null): ReadonlyMap<string, string> {
  try {
    const read: unknown = JSON.parse(kept ?? "[]");
    return new Map(
      (Array.isArray(read) ? read : []).flatMap((e: unknown) =>
        Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string"
          ? [[e[0], e[1]] as const]
          : [],
      ),
    );
  } catch {
    return new Map();
  }
}

/** `starts` with where `here` was opened from, as STARTS keeps it. */
export const withStart = (
  starts: ReadonlyMap<string, string>,
  here: string,
  start: string,
): string => {
  const others = [...starts].filter(([page]) => page !== pageOf(here));
  return JSON.stringify([...others, [pageOf(here), start]].slice(-STARTS_MAX));
};

/**
 * Where Back goes: the page of githost somebody started from, however many running pages they've followed links through
 * since (githost#1077). A site's own links, and the browser's Back, go between its pages; this leaves them.
 *
 * `starts` is where the pages before this one in the tab were opened from; undefined where the browser keeps nothing. A
 * running page it doesn't know, as in a tab of its own, is itself where they started. Undefined where they came from
 * somewhere else or nowhere, and where that would only send them here again: Back is then the repository's files.
 */
export function backTo(
  referrer: string,
  here: string,
  starts: ReadonlyMap<string, string> | undefined,
): string | undefined {
  if (!URL.canParse(referrer)) return undefined;
  const from = new URL(referrer);
  const at = new URL(here);
  if (from.origin !== at.origin) return undefined;
  // Signing in, a file's editor (empty once it has saved this one), or this page: from wherever it was opened before.
  const between =
    /^\/signin(?:\/|$)/.test(from.pathname) || from.pathname.endsWith("/edit");
  const known = starts?.get(pageOf(between ? here : referrer));
  const runs = from.pathname.endsWith("/open");
  const back =
    known ??
    (between || (runs && starts === undefined) ? undefined : from.href);
  if (back === undefined || pageOf(back) === pageOf(here)) return undefined;
  // This file's page in another shape would lead here again.
  return !runs && known === undefined && from.pathname === at.pathname
    ? undefined
    : back;
}

/** The most files named where a copy hasn't got them. */
const WITHOUT_SAID = 3;

/** What's said once a page has been saved to send: what the copy hasn't got too, so that nobody carries a broken one. */
export function savedWords(
  file: string,
  { without, links }: Pick<Saved, "without" | "links">,
  /** This browser holds what the reader did in the page. */
  filledIn: boolean,
): string {
  const named = without.slice(0, WITHOUT_SAID).map(nameSaid);
  const more = without.length - named.length;
  const all = more > 0 ? [...named, `${String(more)} more`] : named;
  const last = all.at(-1) ?? "";
  const list =
    all.length < 2 ? last : `${all.slice(0, -1).join(", ")} and ${last}`;
  return [
    `Saved a copy as ${nameSaid(file)}. You can send it to anybody, and it opens without githost.`,
    ...(without.length === 0
      ? []
      : [
          `${list} ${without.length === 1 ? "isn't" : "aren't"} in the copy, so it may not look or work as it should.`,
        ]),
    ...(links ? ["Its links to other files don't work in the copy."] : []),
    ...(filledIn ? ["What you've filled in here isn't in the copy."] : []),
  ].join(" ");
}

/** Closes the menu that `item` is in: it would cover what's said above the page. */
const closeMenu = (item: HTMLElement): void =>
  item.closest<HTMLElement>("[popover]")?.hidePopover();

/** Has the browser save `html` as `file`. */
function download(html: string, file: string): void {
  const href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  const a = document.createElement("a");
  a.href = href;
  a.download = file;
  a.click();
  // Some browsers read it only once somebody has said where to put it.
  setTimeout(() => {
    URL.revokeObjectURL(href);
  }, COPY_STAYS_MS);
}

function run(section: HTMLElement): void {
  const { running: src, remembers, title, source, frame: at } = section.dataset;
  const place = section.querySelector<HTMLElement>("[data-page]");
  const says = section.querySelector<HTMLElement>("[data-says]");
  const forget = section.querySelector<HTMLButtonElement>("[data-forget]");
  if (
    src === undefined ||
    at === undefined ||
    source === undefined ||
    remembers === undefined ||
    place === null
  )
    return;
  const files = filesBeside(source, at);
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
  const saved = section.querySelector<HTMLElement>("[data-saved]");
  // `kept`: this browser holds it, so it's there next time.
  const shown = (kept: boolean): void => {
    if (forget !== null) forget.hidden = held === null;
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
    frame.src = at;
    // How often it said it was up, and how often something loaded in it.
    let ups = 0;
    let loads = 0;
    /** How often it was handed the files: once for each time it loads, however often its script says it's up. */
    let handed = 0;
    const heard = (e: MessageEvent<unknown>): void => {
      if (e.source !== frame.contentWindow) return;
      if (fieldOf(e.data, "up") === true) {
        ups++;
        up = Date.now();
        if (handed > loads) return;
        handed++;
        // To any origin, since the page's is nobody's. The frame can go nowhere else: see its policy, and this page's.
        files.tell((m) => {
          frame.contentWindow?.postMessage(m, "*");
        });
        return;
      }
      const kept = keptIn(e.data);
      if (kept !== undefined) {
        save(kept);
        return;
      }
      const asked = fieldOf(e.data, "blocked");
      if (typeof asked === "string") {
        // Refused at first even where it's about to be handed over, so nothing is said until that's known.
        void files.outcome(asked.split("#")[0] ?? "").then((beside) => {
          const blocked = blockedWords(e.data, location.origin, beside);
          if (blocked !== undefined && frame.isConnected) say(blocked);
        });
        return;
      }
      const print = printIn(e.data);
      if (print !== undefined) {
        // One at a time: a page may ask fifty times on one press.
        if (printer === "busy") return;
        const go = (): void => {
          if (printer === "busy") return;
          printer = "busy";
          printCopy(print, src, files.picture)
            .catch(() => {
              say("This page couldn't be printed from here.");
            })
            .finally(() => {
              printer = "soon";
              setTimeout(() => {
                if (printer === "soon") printer = "free";
              }, PRINTS_APART_MS);
            });
        };
        // Only as somebody presses something: a page that asks by itself is offered, and never opens the printer,
        // nor one that asks again on the same press.
        if (printer === "free" && navigator.userActivation.isActive) {
          go();
          return;
        }
        const yes = document.createElement("button");
        yes.type = "button";
        yes.className = "btn btn-sm";
        yes.textContent = "Print";
        yes.addEventListener("click", () => {
          if (says !== null) says.hidden = true;
          go();
        });
        say("This page asks to be printed. ", yes);
        return;
      }
      if (typeof fieldOf(e.data, "print") === "string") {
        say("This page is too large to print from here.");
        return;
      }
      const to = linkIn(e.data);
      if (to === undefined) return;
      const beside = besideIn(e.data, src);
      if (beside !== undefined && navigator.userActivation.isActive) {
        if (fieldOf(e.data, "apart") === true)
          window.open(beside, "_blank", "noopener");
        else location.assign(beside);
        return;
      }
      const a = document.createElement("a");
      a.href = beside ?? to.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      const words = linkWords(
        beside === undefined ? to : new URL(beside, location.origin),
        location.origin,
      );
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
        if (up === 0)
          say(
            new URL(src, location.origin).searchParams.has("pull")
              ? "This page couldn't be loaded. If its pull request has changed since, go back there for the newest one."
              : "This page couldn't be loaded. Reload to try again.",
          );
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
    closeMenu(forget);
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
  const copy = section.querySelector<HTMLButtonElement>("[data-save]");
  if (copy !== null) copy.hidden = false;
  let saving = false;
  copy?.addEventListener("click", () => {
    closeMenu(copy);
    if (saving) return;
    saving = true;
    const from = new URL(source, location.origin);
    say("Making a copy of the page…");
    savedPage(
      (path) => {
        const beside = new URL(from);
        beside.searchParams.set("path", path);
        return fetch(beside);
      },
      from.searchParams.get("path") ?? "",
    )
      .then((page) => {
        if (page === undefined) throw new Error("the page wasn't read");
        const file = title ?? "page.html";
        download(page.html, file);
        say(savedWords(file, page, held !== null));
      })
      .catch(() => {
        say("The page couldn't be saved just now. Try again.");
      })
      .finally(() => {
        saving = false;
      });
  });
  shown(held !== null);
  const back = section.querySelector<HTMLAnchorElement>("[data-back]");
  let starts: ReadonlyMap<string, string> | undefined;
  try {
    starts = startsIn(sessionStorage.getItem(STARTS));
  } catch {}
  const from = backTo(document.referrer, location.href, starts);
  if (back !== null && from !== undefined) {
    back.href = from;
    back.setAttribute("aria-label", "Back to where you started");
    // Only where Back shows: beside a file's page on a wide screen, that page is where somebody starts from.
    if (starts !== undefined && back.getClientRects().length > 0)
      try {
        sessionStorage.setItem(STARTS, withStart(starts, location.href, from));
      } catch {}
  }
  // Where it shows, a keyboard and a screen reader start at it, as on any page a form leads to (Flash.astro).
  const done = section.querySelector<HTMLElement>("[data-done]");
  done?.focus();
  done?.querySelector("[data-done-close]")?.addEventListener("click", () => {
    done.hidden = true;
    back?.focus();
  });
  const line = section.querySelector<HTMLElement>("[data-line]");
  if (line !== null) keepInSight(section, line);
  start();
}

export function runPages(root: ParentNode): void {
  for (const s of root.querySelectorAll<HTMLElement>("[data-running]")) run(s);
}
