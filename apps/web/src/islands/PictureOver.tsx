// A picture an agent looked at, small in its conversation and whole over the page when it's pressed (githost/program#474):
// a new tab leaves a phone's person hunting for the conversation, and opening it in place loses where they were in one.
// It stays a link to the picture, so a long press, a middle click or a page without its script opens the picture itself.
import {
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  useEffect,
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

function Over({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt: string;
  onClose: () => void;
}): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const close = (): void => dialog.current?.close();
  return (
    <dialog
      ref={dialog}
      className="pic-over"
      aria-label={alt}
      onClose={onClose}
      onClick={(e) => {
        // Anywhere but on the picture.
        if (!(e.target instanceof HTMLImageElement)) close();
      }}
    >
      <button
        type="button"
        className="icon-btn pic-over-x"
        aria-label="Close the picture"
        onClick={close}
      >
        <Ico name="x" />
      </button>
      <img src={src} alt={alt} />
    </dialog>
  );
}
