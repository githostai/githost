// Writing to the agent beside its files (program#489, 1591): what its own page's box sends (lib/account/write-to.ts),
// from where somebody is looking. It reaches an agent that's asleep too, which wakes for it.
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { machineUrl } from "../../lib/machine-view";
import { newSendId } from "../../lib/sent.ts";
import { reason } from "./machine-calls.ts";

// A browser that keeps nothing for a page refuses these: then what's typed lasts as long as the page.
function readKept(key: string): string {
  try {
    return window.sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}
function keep(key: string, text: string): void {
  try {
    if (text === "") window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, text);
  } catch {
    /* Not kept. */
  }
}

export function WriteToIt({
  to,
  login,
  short,
  later,
  asked,
  proposed,
  onSent,
}: {
  /** The agent, `owner/name`. */
  to: string;
  /** Who writes. */
  login: string;
  short: string;
  /** What keeps it from reading this now, and when it will. */
  later: string | undefined;
  /** It waits for their answer to a question, wherever it asked: what they write here is one (auth's takeAnswers). */
  asked: boolean;
  /** Words put in the box from elsewhere on the page, to send or change. A new object each time they're asked for. */
  proposed: { readonly text: string } | undefined;
  /** What went, and what githost said of it: when it's read is the agent's. */
  onSent: (text: string, words: string) => void;
}): ReactNode {
  const id = useId();
  /** What's typed outlives the page, for as long as the tab does: its agent may be restarted under it. */
  const kept = `write-to:${login}:${to}`;
  const [text, setText] = useState("");
  const looked = useRef(false);
  useEffect(() => {
    if (looked.current) keep(kept, text);
  }, [kept, text]);
  // Read once in the browser: the page is drawn on the server first, where there's no sessionStorage.
  useEffect(() => {
    looked.current = true;
    const was = readKept(kept);
    if (was !== "") setText(was);
  }, [kept]);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | undefined>();
  const box = useRef<HTMLTextAreaElement>(null);
  // The same words sent again, as after no answer, go once (lib/sent.ts); other words are another message.
  const last = useRef({ text: "", id: "" });
  useEffect(() => {
    if (proposed === undefined) return;
    // What somebody has typed stays, and these go under it.
    setText((had) =>
      had.trim() === ""
        ? proposed.text
        : had.includes(proposed.text)
          ? had
          : `${had.trimEnd()}\n${proposed.text}`,
    );
    box.current?.focus();
  }, [proposed]);
  const send = async (): Promise<void> => {
    if (sending || text.trim() === "") return;
    if (last.current.text !== text) last.current = { text, id: newSendId() };
    setSending(true);
    setFailed(undefined);
    const res = await fetch(machineUrl({ agent: to }, "tell"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, sentId: last.current.id }),
    }).catch(() => null);
    setSending(false);
    if (res?.ok === true) {
      const { done } = (await res.json()) as { done: string };
      onSent(text, done);
      setText("");
      last.current = { text: "", id: "" };
      return;
    }
    // What was typed stays, to be sent again.
    setFailed(
      res === null
        ? "githost couldn't be reached, so it may not have been sent. Send it again: it goes only once."
        : await reason(res),
    );
  };
  return (
    <form
      className="fw-write"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        void send();
      }}
    >
      <label className="sr-only" htmlFor={id}>
        Your message to {short}
      </label>
      <textarea
        ref={box}
        id={id}
        rows={2}
        maxLength={16_384}
        value={text}
        placeholder={asked ? `Answer ${short}…` : `Write to ${short}…`}
        aria-describedby={`${id}-who`}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey)) return;
          e.preventDefault();
          void send();
        }}
      />
      <div className="fw-send">
        <span id={`${id}-who`}>
          {later !== undefined && `${later} `}If somebody else leads {short},
          they can read this too.
        </span>
        {/* Never disabled for being empty: a dead button says nothing of why. */}
        <button type="submit" className="btn btn-sm" disabled={sending}>
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
      <p role="alert" className="fw-failed">
        {failed}
      </p>
    </form>
  );
}
