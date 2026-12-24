// An app that runs in the codespace, beside the files that make it (program#489). It has no address of its own here,
// so a Chrome in the codespace opens it and this shows what that Chrome draws (crates/githostd/src/app_view.rs), and
// what's pressed and typed on the picture is done there. It's for looking at a change and trying it: a browser of
// one's own is still the better one to work in for long, and `gh` brings the app there.
//
// A picture says nothing to a screen reader, so the way to have the app in one's own browser is always under it.
//
// Nothing is sent while nobody can see it, and after a while its Chrome is let go. A connection that drops is joined
// again by itself, to the same Chrome with the app as it was, and that counts as nobody being there.
import { type FileChanged, shownSince } from "../../lib/workspace/app-stale";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { machineUrl, shutFor, type Whose } from "../../lib/machine-view";
import { RENEWING } from "../../lib/newer";
import {
  Doing,
  Pace,
  type FromView,
  keyFor,
  modsOf,
  sizeFor,
  type Width,
} from "../../lib/workspace/app-view";
import type { Reach } from "../TerminalView.tsx";
import { Ico } from "./Ico.tsx";
import { type AppHere, Forward } from "./Running.tsx";

/** Out of sight for this long, the connection is let go, and its Chrome a few minutes later. */
const AWAY_MS = 3 * 60_000;
/** The machine tells the time at least every 20 s. Hearing nothing for this long, the picture may be of long ago. */
const SILENT_MS = 45_000;
/** The longest between tries to join it again. */
const AGAIN_MS = 15_000;
/** A second press this soon, and this near, is a double one. */
const TWICE_MS = 400;
const NEAR = 6;

type State =
  | { readonly is: "opening" | "open" | "nothing" | "odd" | "lost" | "away" }
  /** It won't come by itself: why, and whether pressing for it again could help. */
  | { readonly is: "ended"; readonly why: string; readonly again: boolean };

const ENDED: Readonly<Record<string, readonly [string, boolean]>> = {
  "no-browser": [
    "This codespace's image has no browser in it, so the app can't be shown here.",
    false,
  ],
  githosts: ["That port is githost's own.", false],
  elsewhere: ["You opened it in another window, so it closed here.", true],
};

/** The place on the app's page that `e` is over. */
interface Place {
  readonly x: number;
  readonly y: number;
}

/** Tries, a second apart and then longer, before a view that never began is given up. */
const NEVER = 3;

/** How long an app has, after a file is saved, to show it. */
const CHANGES_MS = 3000;

/** Nothing drawn for this long, and nothing moves there any more. */
const STILL_MS = 2500;

const LATE: Readonly<Record<string, string>> = {
  press: "your press wasn't done",
  typed: "the last of what you typed didn't go in",
  scroll: "your scrolling wasn't done",
};

const onMac = (): boolean => /mac|iphone|ipad/i.test(navigator.platform);

export function AppView({
  whose,
  app,
  reach,
  started,
  saved,
  onClose,
}: {
  whose: Whose;
  app: AppHere;
  reach: Reach;
  /** When the app's program started, once the machine has said. */
  started: number | undefined;
  /** The last file this page knows to have changed, whoever changed it, and how many times one has. */
  saved: FileChanged;
  onClose: () => void;
}): ReactNode {
  const { port } = app;
  const [state, setState] = useState<State>({ is: "opening" });
  const [where, setWhere] = useState("/");
  const [said, setSaid] = useState<string>();
  /** What's said is that a change doesn't show, and loading it again may be all it takes. */
  const [staleBy, setStaleBy] = useState<string>();
  /** What to say of a file that changed while the app was out of sight, once it's seen again. */
  const unseen = useRef<string>(undefined);
  const [asks, setAsks] = useState<FromView["asks"]>();
  const [types, setTypes] = useState(false);
  const [width, setWidth] = useState<Width>("fit");
  /** What moves there by itself is shown twice a second now. */
  const [slowed, setSlowed] = useState(false);
  const still = useRef(0);
  const lastPicture = useRef(0);
  /** Counts up each time the person asks for it again. */
  const [pressed, setPressed] = useState(0);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const line = useRef<HTMLInputElement>(null);
  const sock = useRef<WebSocket | null>(null);
  const doing = useRef(new Doing());
  const pace = useRef(new Pace());
  /** Pictures drawn that the machine is to hear of later, by the timer that will say so. */
  const owed = useRef(new Map<number, () => void>());
  /** What's typed goes nowhere until they press in the app again, as `doing` has it. */
  const [stopped, setStopped] = useState(false);
  /** The app's page as the machine was last told it: its size, and how sharp. */
  const size = useRef<readonly [number, number, number]>([0, 0, 1]);
  const path = useRef("/");
  /** This view's name, for its page to find the same Chrome again. */
  const view = useRef("");
  const copying = useRef<((words: string) => void) | undefined>(undefined);
  const wants = useRef(width);
  wants.current = width;
  const name = app.program ?? "The app";
  const id = useId();

  const send = useCallback((what: object): boolean => {
    const ws = sock.current;
    if (ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(what));
    return true;
  }, []);
  /** They're doing something there, so it moves smoothly, and what comes of it shows at once. */
  const acted = useCallback((): void => {
    pace.current.acted(performance.now());
    setSlowed(false);
    for (const [timer, drawn] of owed.current) {
      window.clearTimeout(timer);
      drawn();
    }
    owed.current.clear();
  }, []);
  /** Something the person did, or typed, with when: the machine does nothing that comes late. */
  const does = useCallback(
    (what: object, how: "does" | "types" | "scrolls" = "does"): boolean => {
      const all = doing.current[how](what, performance.now());
      acted();
      // Going on is having read it. Scrolling isn't: a trackpad coasts on by itself.
      if (all.length > 0 && how !== "scrolls") setSaid(undefined);
      return all.length > 0 && all.every(send);
    },
    [acted, send],
  );
  const goesOn = useCallback((): void => {
    doing.current.goesOn();
    setStopped(false);
    keys.current?.focus({ preventScroll: true });
  }, []);

  // While it's here the page isn't read anew by itself for a newer githost: what they've done in the app would go.
  useEffect(() => {
    const stay = (e: Event): void => e.preventDefault();
    document.addEventListener(RENEWING, stay);
    return () => document.removeEventListener(RENEWING, stay);
  }, []);

  const measured = useCallback((): readonly [number, number, number] => {
    const el = stage.current;
    return el === null || el.clientWidth === 0
      ? size.current
      : sizeFor(
          { width: el.clientWidth, height: el.clientHeight },
          wants.current,
          window.devicePixelRatio,
        );
  }, []);

  // One connection at a time, joined again when it drops: another each time the person asks for it.
  useEffect(() => {
    if (reach === "stopped" || reach === "offline") {
      setState({
        is: "ended",
        why: "The codespace is asleep, and the app stopped with it.",
        again: false,
      });
      return;
    }
    let over = false;
    let tries = 0;
    /** Whether the machine has said anything yet. */
    let joined = false;
    let again = 0;
    let away = 0;
    let asked = true;
    let lastDrawn = 0;
    let silent = 0;
    view.current = crypto.randomUUID();
    const dark = matchMedia("(prefers-color-scheme: dark)");
    const seen = (): boolean =>
      !document.hidden && (stage.current?.clientWidth ?? 0) > 0;
    const connect = (): void => {
      again = 0;
      size.current = measured();
      const [w, h, scale] = size.current;
      const url = new URL(
        machineUrl(whose, "view", {
          view: view.current,
          port: String(port),
          path: path.current,
          width: String(w),
          height: String(h),
          scale: String(scale),
          dark: dark.matches ? "1" : "0",
          ...(asked ? { asked: "1" } : {}),
        }),
        location.href,
      );
      asked = false;
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      sock.current = ws;
      const draw = async (data: ArrayBuffer): Promise<void> => {
        const order = ++lastDrawn;
        try {
          const picture = await createImageBitmap(
            new Blob([data], { type: "image/jpeg" }),
          );
          const el = canvas.current;
          if (el !== null && order === lastDrawn) {
            if (el.width !== picture.width) el.width = picture.width;
            if (el.height !== picture.height) el.height = picture.height;
            el.getContext("2d")?.drawImage(picture, 0, 0);
            lastPicture.current = performance.now();
          }
          picture.close();
        } catch {
          // One that can't be read is passed over: the next is the whole view again.
        }
        const drawn = (): void => {
          if (ws.readyState === WebSocket.OPEN) ws.send('{"drawn":true}');
        };
        const later = pace.current.drawn(performance.now());
        setSlowed(later > 0);
        // It says so only while something moves: with nothing more to draw, nothing is slow.
        window.clearTimeout(still.current);
        if (later > 0)
          still.current = window.setTimeout(() => setSlowed(false), STILL_MS);
        if (later === 0) drawn();
        else {
          const timer = window.setTimeout(() => {
            owed.current.delete(timer);
            drawn();
          }, later);
          owed.current.set(timer, drawn);
        }
        if (sock.current === ws)
          setState((was) =>
            was.is === "opening" || was.is === "lost" || was.is === "away"
              ? { is: "open" }
              : was,
          );
      };
      // It's on its way once more. What's drawn may be of long ago until a picture comes (draw).
      const shows = (): void =>
        setState((was) =>
          was.is === "nothing" || was.is === "odd" ? { is: "opening" } : was,
        );
      /** The connection is gone: said at once, and another made in a while. */
      const lost = (): void => {
        sock.current = null;
        window.clearTimeout(silent);
        doing.current.dropped();
        setStopped(true);
        // A codespace that has run since before a deploy has the githostd of then, which may know no view.
        if (!joined && tries >= NEVER) {
          over = true;
          setState({
            is: "ended",
            why: "The codespace doesn't answer for this view. If your connection is fine, it's running an older githost: put it to sleep, then open it again.",
            again: true,
          });
          return;
        }
        setState({ is: joined ? "lost" : "opening" });
        again = window.setTimeout(
          () => {
            if (seen()) connect();
          },
          Math.min(AGAIN_MS, 1000 * 2 ** tries++),
        );
      };
      // From the start, so one that opens and says nothing is given up too. On a dead line the browser may wait long
      // for the other side to close, so this doesn't wait for `onclose`.
      const hears = (): void => {
        window.clearTimeout(silent);
        silent = window.setTimeout(() => {
          if (over || sock.current !== ws) return;
          lost();
          ws.close();
        }, SILENT_MS);
      };
      hears();
      ws.onmessage = (m) => {
        tries = 0;
        joined = true;
        hears();
        if (m.data instanceof ArrayBuffer) {
          void draw(m.data);
          return;
        }
        const told = JSON.parse(String(m.data)) as FromView;
        if (told.now !== undefined) {
          doing.current.heard(told.now, performance.now());
          send({ here: true });
        }
        if (told.at !== undefined) {
          path.current = told.at;
          setWhere(told.at);
          shows();
          setAsks(undefined);
        }
        if (told.away !== undefined) {
          setWhere(told.away);
          shows();
        }
        if (told.nothing === true) setState({ is: "nothing" });
        if (told.odd === true) setState({ is: "odd" });
        if (told.kept !== undefined)
          setSaid(
            `${told.kept} wasn't downloaded: files don't come through this view. See the app in your own browser for that.`,
          );
        if (told.said !== undefined)
          setSaid(`localhost:${String(port)} says: ${told.said}`);
        if (told.asks !== undefined) setAsks(told.asks);
        if (told.types !== undefined) setTypes(told.types);
        if (told.copied !== undefined) copying.current?.(told.copied);
        if (told.late !== undefined) {
          // The keyboard stays where it is: given back in the middle of a word, the rest would go to this page.
          doing.current.late(told.late);
          setStopped(true);
          setSaid(
            `The connection was slow, and ${LATE[told.what ?? ""] ?? "the last thing you did there wasn't done"}. Look at the app, then press where you want to go on.`,
          );
        }
        if (told.ended !== undefined) {
          over = true;
          const [why, could] = ENDED[told.ended] ?? [
            "The browser that shows the app stopped.",
            true,
          ];
          setState({ is: "ended", why, again: could });
        }
      };
      ws.onclose = (e) => {
        if (over || sock.current !== ws) return;
        lost();
        const shut = shutFor(e);
        if (shut === undefined) return;
        over = true;
        window.clearTimeout(again);
        setState({ is: "ended", why: shut, again: false });
      };
    };
    const looked = (): void => {
      if (over) return;
      if (!seen()) {
        send({ show: false });
        if (away === 0)
          away = window.setTimeout(() => {
            const ws = sock.current;
            sock.current = null;
            ws?.close();
            setState({ is: "away" });
          }, AWAY_MS);
        return;
      }
      window.clearTimeout(away);
      away = 0;
      const missed = unseen.current;
      unseen.current = undefined;
      if (missed !== undefined) setStaleBy(missed);
      if (send({ show: true })) return;
      if (sock.current?.readyState === WebSocket.CONNECTING) return;
      window.clearTimeout(again);
      tries = 0;
      connect();
    };
    let frame = 0;
    const fitted = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const next = measured();
        if (next.join() !== size.current.join()) {
          size.current = next;
          send({ size: next });
        }
      });
    });
    const scheme = (): void => void send({ dark: dark.matches });
    setState({ is: "opening" });
    connect();
    if (stage.current !== null) fitted.observe(stage.current);
    const sight = new IntersectionObserver(looked);
    if (stage.current !== null) sight.observe(stage.current);
    document.addEventListener("visibilitychange", looked);
    window.addEventListener("online", looked);
    dark.addEventListener("change", scheme);
    return () => {
      over = true;
      cancelAnimationFrame(frame);
      fitted.disconnect();
      sight.disconnect();
      window.clearTimeout(again);
      window.clearTimeout(away);
      window.clearTimeout(silent);
      window.clearTimeout(still.current);
      document.removeEventListener("visibilitychange", looked);
      window.removeEventListener("online", looked);
      dark.removeEventListener("change", scheme);
      // Closed on purpose: its Chrome needn't wait for this page.
      send({ bye: true });
      const ws = sock.current;
      sock.current = null;
      doing.current.dropped();
      ws?.close();
    };
  }, [whose, port, pressed, reach === "stopped" || reach === "offline"]);

  useEffect(() => {
    size.current = measured();
    send({ size: size.current });
  }, [width, measured, send]);

  // What's under the pointer, and how it moves: at most once a picture's time, and all scrolling added up.
  useEffect(() => {
    const el = canvas.current;
    if (el === null) return;
    const placeOf = (e: MouseEvent): Place => {
      const box = el.getBoundingClientRect();
      const [w, h] = size.current;
      const on = (v: number, of: number, to: number): number =>
        Math.round((Math.max(0, Math.min(v, of)) / of) * to * 10) / 10;
      return {
        x: on(e.clientX - box.left, box.width, w),
        y: on(e.clientY - box.top, box.height, h),
      };
    };
    const mac = onMac();
    let frame = 0;
    let moved: object | undefined;
    let wheel: (Place & { dx: number; dy: number; mods: number }) | undefined;
    const soon = (): void => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (moved !== undefined) {
          acted();
          send({ mouse: moved });
        }
        if (wheel !== undefined) does({ wheel }, "scrolls");
        moved = undefined;
        wheel = undefined;
      });
    };
    const scroll = (at: Place, dx: number, dy: number, mods: number): void => {
      wheel = {
        ...at,
        dx: (wheel?.dx ?? 0) + dx,
        dy: (wheel?.dy ?? 0) + dy,
        mods,
      };
      soon();
    };
    let last = { at: 0, x: 0, y: 0, clicks: 0 };
    const press = (e: PointerEvent, what: "down" | "up"): void => {
      // The pointer is where it's pressed, and a move still waiting would come after.
      moved = undefined;
      const { x, y } = placeOf(e);
      if (what === "down") {
        const near = Math.abs(x - last.x) < NEAR && Math.abs(y - last.y) < NEAR;
        const twice = near && e.timeStamp - last.at < TWICE_MS;
        last = { at: e.timeStamp, x, y, clicks: twice ? last.clicks + 1 : 1 };
      }
      const button = (["left", "middle", "right"] as const)[e.button] ?? "none";
      const mouse = {
        do: what,
        x,
        y,
        button,
        buttons: what === "down" ? 1 : 0,
        clicks: last.clicks,
        mods: modsOf(e, mac),
      };
      if (what === "down") does({ mouse });
      else send({ mouse });
    };
    /** A finger: it scrolls, or presses where it stayed. */
    let finger: { x: number; y: number; far: boolean } | undefined;
    const down = (e: PointerEvent): void => {
      if (e.pointerType === "touch") {
        finger = { x: e.clientX, y: e.clientY, far: false };
        return;
      }
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      goesOn();
      press(e, "down");
    };
    const move = (e: PointerEvent): void => {
      if (e.pointerType !== "touch") {
        moved = {
          do: "move",
          ...placeOf(e),
          button: e.buttons === 0 ? "none" : "left",
          buttons: e.buttons,
          mods: modsOf(e, mac),
        };
        soon();
        return;
      }
      if (finger === undefined) return;
      const dx = finger.x - e.clientX;
      const dy = finger.y - e.clientY;
      if (!finger.far && Math.hypot(dx, dy) < NEAR * 1.5) return;
      const scale = size.current[0] / Math.max(1, el.clientWidth);
      scroll(placeOf(e), dx * scale, dy * scale, 0);
      finger = { x: e.clientX, y: e.clientY, far: true };
    };
    const up = (e: PointerEvent): void => {
      if (e.pointerType !== "touch") {
        press(e, "up");
        return;
      }
      if (finger?.far === false) {
        doing.current.goesOn();
        setStopped(false);
        press(e, "down");
        press(e, "up");
      }
      finger = undefined;
    };
    const cancel = (): void => {
      finger = undefined;
    };
    const wheeled = (e: WheelEvent): void => {
      e.preventDefault();
      const line = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
      scroll(placeOf(e), e.deltaX * line, e.deltaY * line, modsOf(e, mac));
    };
    const menu = (e: Event): void => e.preventDefault();
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", cancel);
    el.addEventListener("wheel", wheeled, { passive: false });
    el.addEventListener("contextmenu", menu);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", cancel);
      el.removeEventListener("wheel", wheeled);
      el.removeEventListener("contextmenu", menu);
    };
  }, [acted, does, goesOn, send]);

  const isOpen = useRef(false);
  isOpen.current = state.is === "open";
  // Started again, it's another program, and what shows is the last one's.
  const wasStarted = useRef(started);
  const saidSo = useRef(false);
  useEffect(() => {
    if (started === undefined || started === wasStarted.current) return;
    const first = wasStarted.current === undefined;
    wasStarted.current = started;
    if (first) return;
    saidSo.current = false;
    unseen.current = undefined;
    setStaleBy(undefined);
    setSaid(undefined);
    if (isOpen.current) does({ reload: true });
  }, [started, does]);
  // A file changed and nothing in the app moves: a page waits to be loaded again, and many servers read their files only
  // as they start. Said once for each load, and never of a README. While the app is out of sight no picture comes whatever
  // it does, so what's said when it's seen again is only that a file changed.
  const savedBefore = useRef(saved.n);
  useEffect(() => {
    if (saved.n === savedBefore.current) return;
    savedBefore.current = saved.n;
    if (saidSo.current || /\.(md|markdown|txt)$/i.test(saved.path)) return;
    const name = saved.path.slice(saved.path.lastIndexOf("/") + 1);
    const outOfSight = (): boolean =>
      document.hidden || stage.current?.clientWidth === 0;
    if (outOfSight()) {
      saidSo.current = true;
      unseen.current = `${name} has changed since you last saw the app. If the app looks the same, load it again.`;
      return;
    }
    const from = shownSince(saved);
    const t = window.setTimeout(() => {
      if (!isOpen.current || lastPicture.current > from) return;
      if (outOfSight()) return;
      saidSo.current = true;
      setStaleBy(`${name} changed, and the app looks the same.`);
    }, CHANGES_MS);
    return () => window.clearTimeout(t);
  }, [saved]);

  /** The keys down in the app, let go of when the keyboard leaves it. */
  const held = useRef(new Map<string, object>());
  const copy = (): void => {
    // The browser lets a page write what's copied only as a key is pressed, so it's promised now and filled in.
    const words = new Promise<string>((ok) => {
      copying.current = ok;
    });
    does({ copy: true });
    void navigator.clipboard
      .write([
        new ClipboardItem({
          "text/plain": words.then(
            (w) => new Blob([w], { type: "text/plain" }),
          ),
        }),
      ])
      .catch(() => setSaid("Your browser didn't let that be copied."));
  };
  const written = (el: HTMLTextAreaElement): void => {
    if (el.value !== "") does({ text: el.value }, "types");
    el.value = "";
  };

  const showsPicture = state.is === "open";
  return (
    <section
      className="ws-appv"
      aria-label={`${name}, on port ${String(port)}`}
      data-width={width}
      data-is={state.is}
      data-stopped={stopped ? "" : undefined}
      data-slowed={slowed && showsPicture ? "" : undefined}
      onKeyDown={(e) => {
        // What's pressed here is the app's, and none of the workspace's own keys.
        if (e.target === keys.current) e.stopPropagation();
      }}
    >
      <div className="ws-appv-h">
        <button
          type="button"
          className="mc-ico"
          title="Back"
          disabled={!showsPicture}
          onClick={() => does({ back: true })}
        >
          <Ico name="arrow-left" />
        </button>
        <button
          type="button"
          className="mc-ico"
          title="Reload"
          disabled={!showsPicture && state.is !== "odd"}
          onClick={() =>
            does(showsPicture ? { reload: true } : { go: path.current })
          }
        >
          <Ico name="sync" />
        </button>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const to = where.startsWith("/") ? where : `/${where}`;
            setWhere(to);
            does({ go: to });
            goesOn();
          }}
        >
          <label className="sr-only" htmlFor={id}>
            Where in the app
          </label>
          <span aria-hidden="true">
            {where.startsWith("/") && (
              <>
                <span className="ws-appv-host">localhost</span>:{port}
              </>
            )}
          </span>
          <input
            id={id}
            ref={line}
            value={where}
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setWhere(e.currentTarget.value)}
          />
        </form>
        <button
          type="button"
          className="mc-ico ws-appv-phone"
          title="As wide as a phone"
          aria-pressed={width === "phone"}
          onClick={() => setWidth((w) => (w === "phone" ? "fit" : "phone"))}
        >
          <Ico name="device-mobile" />
        </button>
        <button
          type="button"
          className="mc-ico"
          title="As wide as a computer"
          aria-pressed={width === "desktop"}
          onClick={() => setWidth((w) => (w === "desktop" ? "fit" : "desktop"))}
        >
          <Ico name="device-desktop" />
        </button>
        <button
          type="button"
          className="mc-ico"
          title="Close the app's view"
          onClick={onClose}
        >
          <Ico name="x" />
        </button>
      </div>
      <div className="ws-appv-stage" ref={stage}>
        <canvas ref={canvas} data-dim={showsPicture ? undefined : ""} />
        <textarea
          ref={keys}
          className="ws-appv-keys"
          tabIndex={-1}
          aria-label={`Type in ${name}. It's shown as a picture, which a screen reader can't read. F6 leaves it.`}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(e) => {
            const key = keyFor(
              { ...pick(e), isComposing: e.nativeEvent.isComposing },
              onMac(),
            );
            if (key === undefined) return;
            e.preventDefault();
            if (key === "leave") {
              line.current?.focus();
              return;
            }
            if (key === "copy" || key === "cut") {
              if (doing.current.stopped) return;
              copy();
              if (key === "cut") does({ key: CUT }, "types");
              return;
            }
            if (does({ key }, "types")) held.current.set(e.code, key);
          }}
          onKeyUp={(e) => {
            const was = held.current.get(e.code);
            if (was === undefined) return;
            held.current.delete(e.code);
            send({ key: { ...was, down: false, text: "" } });
          }}
          onBlur={() => {
            for (const was of held.current.values())
              send({ key: { ...was, down: false, text: "" } });
            held.current.clear();
          }}
          onInput={(e) => {
            if (!e.nativeEvent.isComposing) written(e.currentTarget);
          }}
          onCompositionEnd={(e) => written(e.currentTarget)}
        />
        {state.is !== "open" && (
          <div className="ws-appv-say" role="status">
            {state.is === "opening" && <p>Opening {name}…</p>}
            {state.is === "lost" && (
              <p>The connection dropped. This joins it again by itself.</p>
            )}
            {state.is === "nothing" && (
              <p>
                Nothing answers on port {String(port)}. Once it's running, it
                shows here by itself.
              </p>
            )}
            {state.is === "odd" && (
              <p>
                Something runs on port {String(port)}, but it doesn't answer
                with a page. Reload to try it again.
              </p>
            )}
            {state.is === "ended" && (
              <>
                <p>{state.why}</p>
                {state.again && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setPressed((n) => n + 1)}
                  >
                    Show it here
                  </button>
                )}
              </>
            )}
          </div>
        )}
        {asks !== undefined && (
          <form
            className="ws-appv-asks"
            role="alertdialog"
            aria-label={`localhost:${String(port)} asks`}
            onSubmit={(e) => {
              e.preventDefault();
              const words = new FormData(e.currentTarget).get("words");
              does({
                answer: {
                  yes: true,
                  words: typeof words === "string" ? words : "",
                },
              });
              setAsks(undefined);
            }}
          >
            {/* As a browser does: its words aren't githost's. */}
            <p className="ws-appv-asker">localhost:{port} asks</p>
            <p>{asks.words}</p>
            {asks.kind === "prompt" && (
              <input
                name="words"
                aria-label={asks.words}
                autoFocus
                defaultValue={asks.with ?? ""}
              />
            )}
            <div>
              <button
                type="submit"
                className="btn btn-sm btn-primary"
                autoFocus={asks.kind === "confirm"}
              >
                OK
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  does({ answer: { yes: false } });
                  setAsks(undefined);
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        )}
        {/* Over the picture, and never beside it: a press that puts it away would move what it was meant for. */}
        {said === undefined && staleBy !== undefined && (
          <div className="ws-appv-said" role="status">
            <p>{staleBy}</p>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setStaleBy(undefined);
                saidSo.current = false;
                does({ reload: true });
                setSaid(
                  "Loaded again. If it still looks the same, start the app again: Ctrl C in its terminal, then run it once more.",
                );
              }}
            >
              Reload
            </button>
            <button
              type="button"
              className="mc-x"
              aria-label="Dismiss"
              onClick={() => setStaleBy(undefined)}
            >
              <Ico name="x" />
            </button>
          </div>
        )}
        {said !== undefined && (
          <div className="ws-appv-said" role="status">
            <p>{said}</p>
            <button
              type="button"
              className="mc-x"
              aria-label="Dismiss"
              onClick={() => setSaid(undefined)}
            >
              <Ico name="x" />
            </button>
          </div>
        )}
      </div>
      <div className="ws-appv-foot">
        {showsPicture && (
          <button
            type="button"
            className="btn btn-sm ws-appv-type"
            data-now={types ? "" : undefined}
            onClick={goesOn}
          >
            <span>Show the keyboard</span>
            <span>Type in the app</span>
          </button>
        )}
        <span className="ws-appv-out">
          <kbd>F6</kbd> gives the keyboard back
        </span>
        {slowed && showsPicture && (
          <span className="ws-appv-slowed">
            <span>
              Slowed down <span>to save data</span>
            </span>
            <button
              type="button"
              className="btn btn-sm"
              title="For a minute"
              // The app keeps the keyboard.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                pace.current.smooth(performance.now());
                acted();
              }}
            >
              Play smoothly
            </button>
          </span>
        )}
        <details open={state.is === "ended" && !state.again ? true : undefined}>
          <summary>See it in your own browser</summary>
          <Forward port={port} codespace={app.codespace} />
        </details>
      </div>
    </section>
  );
}

const CUT = {
  down: true,
  key: "x",
  code: "KeyX",
  number: 88,
  text: "",
  mods: 2,
} as const;

/** A key event's own fields, which React's event answers from its prototype. */
const pick = (e: {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}) => ({
  key: e.key,
  code: e.code,
  keyCode: e.keyCode,
  altKey: e.altKey,
  ctrlKey: e.ctrlKey,
  metaKey: e.metaKey,
  shiftKey: e.shiftKey,
});
