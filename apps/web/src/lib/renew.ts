// In the browser: what an open page does once it hears that githost has been updated (lib/newer.ts says when and why).
import {
  AWAY_MS,
  changed,
  filesOf,
  Heard,
  RENEWING,
  stampOf,
  written,
} from "./newer";
import { signedOutSince } from "./live-page";

/** The version this tab was last read again for: never twice for the same one, whatever answers then. */
const READ_FOR = "githost:renewed";

interface Open {
  readonly heard: Heard;
  readonly fixes: number;
  readonly files: ReturnType<typeof filesOf>;
  /** The sections its reader has opened or shut since. */
  readonly sections: ReadonlyMap<HTMLDetailsElement, boolean>;
}

const begin = (): Open | undefined => {
  const stamp = stampOf(document);
  return stamp === undefined
    ? undefined
    : {
        heard: new Heard(stamp.version),
        fixes: stamp.fixes,
        files: filesOf(document),
        sections: new Map(
          [...document.querySelectorAll("details")].map((d) => [d, d.open]),
        ),
      };
};

/** Read as the script starts, before anything is written into the page. */
const open = typeof document === "undefined" ? undefined : begin();

let timer = 0;
let said = false;
/** The version it has read itself afresh for and found changed, with nothing to say. */
let quiet: string | undefined;
let listening = false;
let reading = false;

/** Whether reading the page again loses nothing a person would miss. */
const free = (page: Open): boolean =>
  // The answer to a post, which a reload would send again.
  document.body.dataset["answered"] === undefined &&
  // What they read before it moved on, kept as they read it.
  document.querySelector("[data-live-past], dialog[open]") === null &&
  !written(document) &&
  (getSelection()?.isCollapsed ?? true) &&
  [...page.sections].every(([d, was]) => !d.isConnected || d.open === was) &&
  document.dispatchEvent(new Event(RENEWING, { cancelable: true }));

const readFor = (): string | null => {
  try {
    return sessionStorage.getItem(READ_FOR);
  } catch {
    return null;
  }
};

/** Says it, once, at the page's top, with Reload and what to do about what's typed. */
const say = (): void => {
  if (said) return;
  said = true;
  const line = document.createElement("div");
  line.className = "flash flash-attention live-off";
  line.setAttribute("role", "status");
  const keeps = document
    .querySelector("[data-renew-keeps]")
    ?.getAttribute("data-renew-keeps");
  const typed = written(document)
    ? "Send or copy what you've typed first."
    : undefined;
  const words = document.createElement("span");
  words.className = "flash-body";
  words.textContent = [
    "githost was updated to fix a problem in this page. Reload to get the fix.",
    keeps ??
      (typed === undefined ? "You won't lose anything here." : undefined),
    typed,
  ]
    .filter((s) => s !== undefined)
    .join(" ");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn btn-sm";
  button.textContent = "Reload";
  button.addEventListener("click", () => {
    location.reload();
  });
  line.append(words, button);
  (
    document.querySelector("main > .page, main > .page-bare") ?? document.body
  ).prepend(line);
};

const wait = (ms: number): void => {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void look(), ms);
};

/** The page read afresh, where it still is this page. */
const afresh = async (): Promise<Document | undefined> => {
  const res = await fetch(location.href, {
    credentials: "same-origin",
    headers: { accept: "text/html" },
  }).catch(() => undefined);
  return res?.ok === true && !res.redirected
    ? new DOMParser().parseFromString(await res.text(), "text/html")
    : undefined;
};

const look = async (): Promise<void> => {
  if (open === undefined || reading) return;
  const { heard } = open;
  const due = heard.dueIn(Date.now());
  if (due === undefined) return;
  if (due > 0) return wait(due);
  if (heard.version === readFor()) return;
  const away = document.hidden;
  if (away ? !free(open) : said || quiet === heard.version) return;
  reading = true;
  const now = await afresh();
  reading = false;
  // Not answered: it's looked at again the next time the tab is left.
  const stamp = now === undefined ? undefined : stampOf(now);
  if (now === undefined || stamp === undefined || signedOutSince(document, now))
    return;
  if (stamp.version !== heard.version) {
    heard.hear(stamp.version, Date.now());
    return look();
  }
  const worse = stamp.fixes > open.fixes;
  quiet = worse ? undefined : stamp.version;
  if (!worse && !changed(open.files, filesOf(now))) {
    heard.same();
    return;
  }
  if (document.hidden && away && free(open)) {
    try {
      sessionStorage.setItem(READ_FOR, stamp.version);
    } catch {
      // It couldn't be told from the next one: left to its reader.
      return;
    }
    location.reload();
  } else if (worse && !document.hidden) say();
};

/** An answer this page asked for came from this version of githost. */
export function heardVersion(version: string | null | undefined): void {
  if (open === undefined || version === null || version === undefined) return;
  if (version === "") return;
  open.heard.hear(version, Date.now());
  const due = open.heard.dueIn(Date.now());
  if (due === undefined || listening) return;
  listening = true;
  wait(due);
  document.addEventListener("visibilitychange", () => {
    wait(document.hidden ? AWAY_MS : 0);
  });
}
