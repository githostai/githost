// In the browser: keeps a page that moves up to date by asking for it again (live-page.ts) until it says
// it's done. A background tab doesn't ask; it catches up as soon as it's looked at. While nothing changes it
// asks less and less often (paceMs), and often again once something does or its reader does something there.
import {
  filling,
  type HeldBack,
  heldWords,
  keptPlace,
  keepNewest,
  leadToNewest,
  LIVE_MS,
  missedAsk,
  movedOn,
  NOTHING_HELD,
  notLive,
  paceMs,
  REFUSED_MS,
  refusedMs,
  signedOutSince,
  standing,
  update,
  WRITTEN,
} from "./live-page";
import { tellsOfNew } from "./live-lines";
import { localizeAll } from "./local-times";
import { stampOf } from "./newer";
import { heardVersion } from "./renew";

/** A button that reads the page again: an app on a phone's home screen has none of its own. */
const reloads = (): HTMLButtonElement => {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn btn-sm";
  b.textContent = "Reload";
  b.addEventListener("click", () => {
    location.reload();
  });
  return b;
};

const SIGNED_OUT =
  "You're signed out, so this page isn't kept up to date anymore.";

/** The way back in, to this same page. */
const signsIn = (): HTMLAnchorElement => {
  const a = document.createElement("a");
  a.className = "btn btn-sm";
  a.href = `/signin?next=${encodeURIComponent(location.pathname + location.search)}`;
  a.textContent = "Sign in";
  return a;
};

/** What stands under everything that may grow or shrink above a list to press, with the room kept above it. */
const roomed = (): HTMLElement | null =>
  document.querySelector<HTMLElement>("[data-live-room]");
const roomOf = (e: HTMLElement): number => {
  const kept = Number.parseFloat(e.style.marginBlockStart);
  return Number.isNaN(kept) ? 0 : kept;
};

/**
 * What the reader is on: the field or button that has focus, while it's in view, else what's in the middle of their
 * screen. Never something that holds a whole part, whose top stays where it is whatever moves inside it.
 */
const readerOn = (): Element | null => {
  const on = document.activeElement;
  if (on !== null && on !== document.body) {
    const { top, bottom } = on.getBoundingClientRect();
    if (bottom > 0 && top < innerHeight) return on;
  }
  // Where the page keeps room above a list to press, that list, whatever of it is in view (githost#1098).
  const row =
    roomed() === null
      ? undefined
      : [
          ...document.querySelectorAll("[data-live-still] [data-live-row]"),
        ].find((r) => {
          const { top, bottom } = r.getBoundingClientRect();
          return bottom > 0 && top < innerHeight;
        });
  if (row !== undefined) return row;
  for (const y of [0.5, 0.45, 0.55, 0.4, 0.6]) {
    const at = document.elementFromPoint(innerWidth / 2, innerHeight * y);
    if (
      at !== null &&
      at.querySelector("[data-live-part], [data-live-adds]") === null
    )
      return at;
  }
  return null;
};

/**
 * What the reader is on stays where it is on their screen while what's above it changes. Some browsers see to that
 * themselves, by something at the top of the screen, and Safari doesn't; so theirs is off meanwhile, and it's done
 * here, at once, before anybody can scroll.
 */
const holdPlace = (): (() => void) => {
  const held = readerOn();
  if (held === null) return () => undefined;
  const part = held.closest("[data-live-part]");
  const tops = [held, part].map((e) => e?.getBoundingClientRect().top ?? 0);
  const root = document.documentElement;
  root.style.setProperty("overflow-anchor", "none");
  return () => {
    // Written afresh, it may have gone: then its part.
    const [still, top] = held.isConnected ? [held, tops[0]] : [part, tops[1]];
    if (still !== null && still.isConnected && top !== undefined) {
      const by = still.getBoundingClientRect().top - top;
      const under = roomed();
      if (Math.abs(by) >= 1 && under?.contains(still) === true) {
        const to = keptPlace(by, roomOf(under), window.scrollY);
        under.style.marginBlockStart =
          to.room === 0 ? "" : `${String(to.room)}px`;
        window.scrollBy({ top: to.scroll, behavior: "instant" });
      } else if (Math.abs(by) >= 1)
        window.scrollBy({ top: by, behavior: "instant" });
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        root.style.removeProperty("overflow-anchor");
      });
    });
  };
};

/** Shows `too`, a line about what moved on, with its Reload. */
const sayToo = (too: HTMLElement): void => {
  for (const b of too.querySelectorAll<HTMLButtonElement>("[data-live-reload]"))
    b.addEventListener("click", () => {
      location.reload();
    });
  too.hidden = false;
};

/** Away this long, the reader comes back to the list as it stands, unless they've touched the page first. */
const AWAY_MS = 60_000;

/**
 * The button over the foot of the screen that says what a list holds back, and puts it in order when it's pressed. It
 * takes no room of its own, so it never pushes what somebody is about to press.
 */
const pill = (
  page: HTMLElement,
  order: () => boolean,
): ((held: HeldBack) => void) => {
  const box = document.createElement("div");
  box.className = "live-held";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn";
  button.hidden = true;
  box.append(button);
  let now = NOTHING_HELD;
  button.addEventListener("click", () => {
    const first = now.waiting[0]?.key ?? now.first;
    if (!order()) return;
    const row =
      first === undefined
        ? null
        : page.querySelector(`[data-live-key="${CSS.escape(first)}"]`);
    const to = row ?? page.querySelector("[data-live-still]");
    if (!(to instanceof HTMLElement)) return;
    to.setAttribute("tabindex", "-1");
    to.focus({ preventScroll: true });
    to.scrollIntoView({ block: row === null ? "start" : "center" });
  });
  return (held) => {
    now = held;
    const words = heldWords(held);
    // Read out only where somebody waits: in a busy team the count changes every few seconds.
    box.setAttribute("aria-live", held.waiting.length > 0 ? "polite" : "off");
    if (words !== "" && !box.isConnected) page.append(box);
    if (button.textContent !== words) button.textContent = words;
    button.hidden = words === "";
  };
};

/** Keep `[data-live-page][data-live]` current, saying its `data-state` in `[data-live-say]` as it changes. */
export function keepAsking(saying: (state: string) => string): void {
  const page = document.querySelector<HTMLElement>(
    "[data-live-page][data-live]",
  );
  if (page === null) return;
  const state = (): string =>
    page.querySelector<HTMLElement>("[data-state]")?.dataset["state"] ?? "";
  const say = page.querySelector<HTMLElement>("[data-live-say]");
  let timer = 0;
  let asking = false;
  /** When something last changed, or the reader last did something here. */
  let moved = Date.now();
  let due = moved + LIVE_MS;
  /** What somebody acts on that has moved on since they read it: nothing's written then but where what came since leads. */
  let past: Element | null = null;
  /** Told to wait until then, it does, whatever its reader does meanwhile. */
  let until = 0;
  /** How many asks in a row got no answer. */
  let missed = 0;
  /** The line that says what's shown may be old, while it's there. */
  let off: HTMLElement | null = null;
  const sayNotLive = (
    words: string | undefined,
    before: Element | null = page.firstElementChild,
  ): void => {
    if (words === undefined) {
      off?.remove();
      off = null;
      return;
    }
    if (off === null) {
      off = document.createElement("div");
      off.className = "flash flash-attention live-off";
      off.setAttribute("role", "status");
      if (before === null) page.prepend(off);
      else before.before(off);
    }
    if (off.textContent !== words) off.textContent = words;
  };
  /** The page as last read, for a list to be put in order from without asking again. */
  let latest: Document | undefined;
  /** While they write in one of its rows, nothing asks them to look elsewhere. */
  const writing = (): boolean =>
    [...page.querySelectorAll("[data-live-still]")].some(filling);
  const holdsBack = pill(page, () => {
    if (latest === undefined || writing()) return false;
    roomed()?.style.removeProperty("margin-block-start");
    update(document, latest);
    localizeAll(page);
    document.dispatchEvent(new Event(WRITTEN));
    holdsBack(NOTHING_HELD);
    return true;
  });
  const gained = tellsOfNew(page);
  /** Since when nobody has been looking; and whether they've come back after long enough to have lost their place. */
  let left = 0;
  let back = false;
  const askIn = (wait: number): void => {
    window.clearTimeout(timer);
    due = Date.now() + wait;
    timer = window.setTimeout(() => void ask(), wait);
  };
  const ask = async (): Promise<void> => {
    if (document.hidden || asking) return;
    asking = true;
    let wait: number | undefined;
    try {
      const res = await fetch(location.href, {
        credentials: "same-origin",
        headers: { accept: "text/html" },
      });
      const was = state();
      const stood = standing(page);
      const answer = new DOMParser().parseFromString(
        await res.text(),
        "text/html",
      );
      missed = 0;
      // Where githost itself has trouble its page knows no reader, so only its own answers say it.
      // Signing in again, in this tab or another, is what it waits for: asked again meanwhile, now and then.
      if ((res.ok || res.status === 404) && signedOutSince(document, answer)) {
        wait = REFUSED_MS;
        // Said once: written again, it would be read aloud again, and take the focus from its link.
        if (past === null && (off?.querySelector("a") ?? null) === null) {
          const inPlace = holdPlace();
          sayNotLive(SIGNED_OUT);
          off?.append(signsIn());
          inPlace();
        }
        askIn(wait);
        return;
      }
      const read = res.ok ? answer : null;
      if (read !== null) heardVersion(stampOf(read)?.version);
      if (past !== null) {
        if (read === null) {
          wait = refusedMs(res.headers.get("retry-after"));
          if (res.status === 429) until = Date.now() + wait;
        } else {
          const inPlace = holdPlace();
          keepNewest(page, read);
          inPlace();
          if (leadToNewest(page, past, read)) moved = Date.now();
        }
        // Closed, merged, or not this page anymore: nothing more comes.
        if (
          read !== null &&
          read.querySelector("[data-live-page][data-live]") === null
        ) {
          page.removeAttribute("data-live");
          return;
        }
        askIn(wait ?? paceMs(Date.now() - moved));
        return;
      }
      const held = document.activeElement;
      const inPlace = holdPlace();
      const gone = read === null ? undefined : movedOn(document, read);
      if (gone !== undefined) {
        sayNotLive(undefined);
        sayNotLive(gone.getAttribute("data-live-gone") ?? "", gone);
        const again = reloads();
        off?.append(again);
        // What it says is past, and what it offers would be refused.
        gone.setAttribute("data-live-past", "");
        // Said again where somebody further down is about to act on what they read.
        for (const too of page.querySelectorAll<HTMLElement>(
          "[data-live-gone-too]",
        ))
          sayToo(too);
        if (read !== null) {
          leadToNewest(page, gone, read);
          keepNewest(page, read);
        }
        for (const b of gone.querySelectorAll<HTMLButtonElement>(
          "button[type=submit]",
        )) {
          if (b === held) again.focus({ preventScroll: true });
          b.disabled = true;
        }
        delete page.dataset["asking"];
        inPlace();
        // More may come while they read: it goes on asking, for the link alone.
        past = gone;
        moved = Date.now();
        askIn(LIVE_MS);
        return;
      }
      latest = read ?? latest;
      const inOrder = back;
      back = false;
      const moving =
        read === null
          ? null
          : inOrder
            ? update(document, read)
            : update(document, read, (held) => {
                holdsBack(writing() ? NOTHING_HELD : held);
              });
      if (inOrder && read !== null) {
        holdsBack(NOTHING_HELD);
        roomed()?.style.removeProperty("margin-block-start");
      }
      if (moving === null) {
        wait = refusedMs(res.headers.get("retry-after"));
        if (res.status === 429) until = Date.now() + wait;
        sayNotLive(notLive(res.status === 429 ? until : undefined));
        inPlace();
      } else {
        sayNotLive(undefined);
        if (standing(page) !== stood) moved = Date.now();
        localizeAll(page);
        document.dispatchEvent(new Event(WRITTEN));
        inPlace();
        // The control that had focus went: focus goes to the page's title.
        if (held instanceof HTMLElement && !held.isConnected) {
          const h1 = document.querySelector<HTMLElement>("h1");
          h1?.setAttribute("tabindex", "-1");
          h1?.focus({ preventScroll: true });
        }
        const news = read === null ? "" : gained(read);
        if (news !== "") moved = Date.now();
        const says = [
          ...(state() === was ? [] : [saying(state())]),
          ...(news === "" ? [] : [`${news}.`]),
        ].join(" ");
        if (say !== null && says !== "") say.textContent = says;
        if (!moving) {
          page.removeAttribute("data-live");
          delete page.dataset["asking"];
          return;
        }
      }
    } catch {
      // Offline for a moment: the next ask catches up.
      const after = missedAsk(++missed);
      wait = after.wait;
      if (after.say && past === null) {
        const inPlace = holdPlace();
        sayNotLive(notLive(undefined));
        inPlace();
      }
    } finally {
      asking = false;
    }
    askIn(wait ?? paceMs(Date.now() - moved));
  };
  page.dataset["asking"] = "";
  askIn(LIVE_MS);
  // What they do here may be what it's waiting for, such as a code pasted into a terminal.
  const touched = (): void => {
    moved = Date.now();
    back = false;
    if (
      page.hasAttribute("data-live") &&
      !asking &&
      moved >= until &&
      due - moved > LIVE_MS
    )
      askIn(LIVE_MS);
  };
  document.addEventListener("pointerdown", touched, { capture: true });
  // Reading on is being here too, though nothing's pressed.
  document.addEventListener(
    "scroll",
    () => {
      back = false;
    },
    { capture: true, passive: true },
  );
  // Enter, not every key: somebody typing all afternoon would keep it asking at its quickest.
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Enter") touched();
    },
    { capture: true },
  );
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) left = Date.now();
    if (document.hidden || !page.hasAttribute("data-live")) return;
    moved = Date.now();
    back = moved - left >= AWAY_MS;
    // A timer that ran out while it was hidden asked nothing, so it's set again here.
    if (moved < until) {
      askIn(until - moved);
      return;
    }
    window.clearTimeout(timer);
    void ask();
  });
}
