// A picture an agent looked at, small in its conversation and whole over the page when it's pressed (githost/program#474):
// a new tab leaves a phone's person hunting for the conversation, and opening it in place loses where they were in one.
// It stays a link to the picture, so a long press, a middle click or a page without its script opens the picture itself.
import {
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Ico } from "./workspace/Ico.tsx";

export function PictureOver({
  src,
  alt,
  className,
  style,
  children,
}: {
  src: string;
  /** What the picture shows, as its small one says. */
  alt: string;
  className: string;
  style?: CSSProperties | undefined;
  /** The small one. */
  children: ReactNode;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const link = useRef<HTMLAnchorElement>(null);
  const closed = (): void => {
    setOpen(false);
    // Safari gives a pressed link no focus, so closing would leave a keyboard at the page's start.
    link.current?.focus({ preventScroll: true });
  };
  const press = (e: MouseEvent): void => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    setOpen(true);
  };
  return (
    <>
      <a
        ref={link}
        className={className}
        style={style}
        href={src}
        onClick={press}
      >
        {children}
      </a>
      {open && <Over src={src} alt={alt} onClose={closed} />}
    </>
  );
}

/** The picture over the page, from when it's drawn until it's closed. */
export function Over({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt: string;
  onClose: () => void;
}): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  /** The picture is wider than the window, so fitting it made it smaller. */
  const [wider, setWider] = useState(false);
  const [full, setFull] = useState(false);
  /** Where in the picture was pressed, as a share of it: what comes to the middle at full size. */
  const at = useRef({ x: 0, y: 0 });
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const measure = useCallback((): void => {
    const width = picture.current?.naturalWidth ?? 0;
    setWider(width > (scroll.current?.clientWidth ?? width));
  }, []);
  // A phone turned on its side may fit the picture whole.
  useEffect(() => {
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);
  useLayoutEffect(() => {
    const el = scroll.current;
    const pic = picture.current;
    if (!full || el === null || pic === null) return;
    el.scrollLeft = at.current.x * pic.clientWidth - el.clientWidth / 2;
    el.scrollTop =
      pic.offsetTop + at.current.y * pic.clientHeight - el.clientHeight / 2;
  }, [full]);
  const close = (): void => dialog.current?.close();
  return (
    <dialog
      ref={dialog}
      className="pic-over"
      aria-label={alt}
      onClose={onClose}
    >
      <div className="pic-over-acts">
        {wider && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              at.current = { x: 0, y: 0 };
              setFull((f) => !f);
            }}
          >
            {full ? "Fit" : "Full size"}
          </button>
        )}
        <button
          type="button"
          className="icon-btn"
          aria-label="Close the picture"
          onClick={close}
        >
          <Ico name="x" />
        </button>
      </div>
      <div
        ref={scroll}
        className={full && wider ? "pic-over-in full" : "pic-over-in"}
        onClick={(e) => {
          const pic = picture.current;
          // Anywhere but on the picture closes it. On one that was made smaller, a press shows that part at full size.
          if (pic === null || e.target !== pic) close();
          else if (wider) {
            const box = pic.getBoundingClientRect();
            at.current = {
              x: (e.clientX - box.left) / box.width,
              y: (e.clientY - box.top) / box.height,
            };
            setFull((f) => !f);
          }
        }}
      >
        <img ref={picture} src={src} alt={alt} onLoad={measure} />
      </div>
    </dialog>
  );
}
